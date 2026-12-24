import Decimal from 'decimal.js';
import type pg from 'pg';
import { query, withTransaction } from '../../database/connection.js';
import { JournalEntryType, type JournalEntry } from '../../types/index.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { AccountingError, ConflictError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { attestEntryAsync, createJournalEntry } from '../accounting/posting.js';
import {
  RELEASE_DECIMALS, entityUsesCashBasisIva, ivaToReclassify, placementOfUncreditedBill, receivedVatStillParked, reclassRoles, vatNotCredited,
} from '../accounting/iva-cash-basis.js';
import { getPolicy } from '../policy/policy-service.js';
import { purchaseTaxIsCost } from '../accounting/purchase-tax-cost.js';
import { VENDOR_CREDIT_METHOD, openVendorCredit } from '../ap/vendor-credit-balance.js';
import { writtenOffOf } from '../payments/payment-service.js';
import { CFDIParser } from './cfdi-parser.js';
import { extractFacts, relatedUuids } from './cfdi-facts.js';
import { FIXED_ASSET_ACCOUNT_SQL } from './expense-line-account.js';
import {
  PAYABLE, SPREAD_KEY, VENDOR_CREDIT_NOTE_SOURCE, planOf, splitNoteVat, spreadCost,
  type CostCredit, type NoteShare, type ReceivedCreditNoteCost, type ReceivedCreditNoteSpread, type RelatedBill,
} from './received-credit-note.js';

// NOTE: its own file, not received-credit-note.ts: the lists of AP and of parked
// VAT import that module's source type, and these imports would close a cycle
// that leaves the lists without it.

/**
 * Posts the note of a pre-registration against the bill it names, in one
 * transaction: the entry (source `vendor_credit_note`, the bill as its
 * `source_id`, the note's UUID as its `reference`) and the bill's balance.
 * A note over several bills is spread as `received_credit_note_spread` says
 * (MNE-001-898), one entry per bill, so every reader of a bill's notes
 * (its balance as of a day, its parked VAT, a payment's release) reads its
 * share by `source_id` as it reads a note of its own. It returns the first.
 * On a bill already paid, what the note has above the balance due is a debit to
 * the advances to vendors and a vendor credit of its own (MNE-001-898, part 2).
 * Run again, it returns the entry it already posted and writes nothing, also
 * when a person undid that entry: only `postUndoneCreditNote`, with `again`,
 * posts what was undone.
 */
export async function postReceivedCreditNote(
  preReg: { entity_id: string; xml_document_id: string; document_date: Date | string },
  userId: string,
  again?: { reason: string; preRegistrationId: string }
): Promise<JournalEntry> {
  const entityId = preReg.entity_id;
  const { rows: [source] } = await query<{
    xml_content: string | null; tax_id: string; tenant_id: string; currency: string; incorporation_country: string; accounting_standard: string;
  }>(
    `SELECT x.xml_content, e.tax_id, e.tenant_id, e.functional_currency AS currency, e.incorporation_country, e.accounting_standard
       FROM xml_documents x JOIN legal_entities e ON e.id = x.entity_id
      WHERE x.id = $1 AND x.entity_id = $2`,
    [preReg.xml_document_id, entityId]
  );
  if (!source?.xml_content) throw new NotFoundError('XML of the credit note', preReg.xml_document_id);
  const note = extractFacts(new CFDIParser().parse(source.xml_content), source.tax_id);
  const ctx = { tenantId: source.tenant_id, entityId };

  const { entry, posted } = await withTransaction(async (client) => {
    // NOTE: an entity that does not keep Mexican books parks nothing, so its whole VAT leaves the creditable role.
    const cashBasis = await entityUsesCashBasisIva(client, entityId);
    // The lock serialises two runs of the same note: the second finds the entry of the first.
    // MNE-001-1191: a line on a fixed-asset account that has none (1220) reads as the role of fixed assets.
    // MNE-001-1056: `vatInCost` says the bill's own entry put no line on a VAT account: on an entity
    // whose purchase tax is cost, the inbox and `bill approve` put the VAT in the cost of the lines.
    const { rows: bills } = await client.query<RelatedBill & { id: string; vendorId: string; vatInCost: boolean }>(
      `SELECT b.id, b.vendor_id AS "vendorId", b.bill_number AS "billNumber", v.tax_id AS "vendorRfc", b.status, b.currency_code AS currency,
              b.currency_code <> $3 AS "foreignCurrency", b.amount_due::text AS "amountDue", b.bill_date::text AS "billDate",
              b.tax_amount::text AS "taxAmount", b.total_amount::text AS "totalAmount", b.amount_paid::text AS "amountPaid",
              (SELECT COALESCE(SUM(vc.payment_amount), 0)::text FROM vendor_payments vc
                WHERE vc.entity_id = b.entity_id AND vc.credit_note_bill_id = b.id
                  AND vc.payment_method = $5 AND vc.status = 'completed') AS "creditedOfPaid",
              (SELECT MIN(vp.payment_number COLLATE "C") FROM payment_applications pa
                 JOIN vendor_payments vp ON vp.id = pa.payment_id AND vp.entity_id = b.entity_id
                WHERE $6::boolean AND pa.bill_id = b.id AND pa.unapplied_at IS NULL AND vp.status = 'completed'
                  AND vp.payment_method = 'check' AND vp.check_cleared_date IS NULL) AS "unclearedCheck",
              EXISTS (SELECT 1 FROM payment_applications pa WHERE pa.bill_id = b.id AND pa.unapplied_at IS NULL
                         AND pa.iva_reclass_amount IS NULL) AS "hasApplicationWithoutRelease",
              NOT EXISTS (SELECT 1 FROM journal_entry_lines l
                            JOIN account_roles ar ON ar.account_id = l.account_id AND ar.entity_id = b.entity_id
                           WHERE l.journal_entry_id = b.journal_entry_id AND ar.role = ANY($4::text[])) AS "vatInCost",
              (SELECT COALESCE(json_agg(json_build_object('accountId', bl.account_id, 'amount', bl.line_amount::text, 'tax', bl.tax_amount::text,
                        'roles', ARRAY(SELECT ar.role FROM account_roles ar
                                        WHERE ar.entity_id = b.entity_id AND ar.account_id = bl.account_id
                                        UNION SELECT 'activo_fijo' FROM accounts a
                                        WHERE a.id = bl.account_id AND a.entity_id = b.entity_id AND ${FIXED_ASSET_ACCOUNT_SQL}))), '[]'::json)
                 FROM bill_lines bl WHERE bl.bill_id = b.id) AS lines
         FROM bills b JOIN vendors v ON v.id = b.vendor_id AND v.entity_id = b.entity_id
        WHERE b.entity_id = $1 AND upper(b.cfdi_uuid) = ANY($2::text[])
        ORDER BY b.bill_date, b.bill_number COLLATE "C" FOR UPDATE OF b`,
      [entityId, relatedUuids(note).map((uuid) => uuid.toUpperCase()), source.currency, Object.values(reclassRoles('received')),
       VENDOR_CREDIT_METHOD, cashBasis]
    );
    const { rows: past } = bills.length === 0 ? { rows: [] } : await client.query<JournalEntry & { undone_on: string | null; share: string }>(
      `SELECT je.*, m.entry_date::text AS undone_on,
              (SELECT SUM(l.debit_amount) FROM journal_entry_lines l WHERE l.journal_entry_id = je.id)::text AS share
         FROM journal_entries je LEFT JOIN journal_entries m ON m.id = je.reversed_by_entry_id AND m.entity_id = $1
        WHERE je.entity_id = $1 AND je.source_type = $2 AND je.source_id = ANY($3::uuid[]) AND lower(je.reference) = lower($4) AND je.status = 'posted'
        ORDER BY je.created_at, je.entry_number COLLATE "C"`,
      [entityId, VENDOR_CREDIT_NOTE_SOURCE, bills.map((bill) => bill.id), note.uuid]
    );
    if (past.length > 0 && !again) return { entry: past[0], posted: [] as JournalEntry[] };
    // MNE-001-1271: the last entry of the note on each bill, in the order the bills were first posted.
    const last = new Map(past.map((entry) => [entry.source_id!, entry]));
    const undone = [...last.values()].filter((entry) => entry.reversed_by_entry_id !== null);
    if (again && undone.length === 0) {
      throw new ConflictError({ key: 'inbox.note_again.nothing_undone', params: { id: again.preRegistrationId } });
    }
    for (const bill of again ? bills.filter(({ id }) => undone.some((entry) => entry.source_id === id)) : []) {
      // An entry reversed by hand before MNE-001-952 left its bill lowered: posted again, the note would lower it twice.
      const unexplained = await writtenOffOf(client, entityId, { id: bill.id, total_amount: bill.totalAmount, amount_due: bill.amountDue });
      if (unexplained.abs().greaterThanOrEqualTo('0.01')) {
        throw new ConflictError({ key: 'inbox.note_again.balance_unexplained', params: { bill: bill.billNumber, amount: unexplained.toFixed(2) } });
      }
    }
    const before = undone.length === last.size ? [] : [...last].map(([id, entry]) => ({
      bill: bills.find((bill) => bill.id === id)!, total: entry.share, stands: entry.reversed_by_entry_id === null,
    }));
    // NOTE: only a note over several bills asks the key: on one bill it posts as before, whatever the answer.
    const spread = bills.length > 1 && before.length === 0
      ? (await getPolicy(ctx, 'received_credit_note_spread', client)).value as ReceivedCreditNoteSpread
      : 'hold';
    const plan = planOf(note, bills, spread, before);
    if ('refusal' in plan) throw new AccountingError('CFDI_REQUIERE_DECISION', plan.refusal);

    // A note of a closed month reads the same key a bill does: only `periodo_actual` dates the entry today.
    // MNE-001-1271: posted again, it takes the day it was undone: dated before it, both entries would lower the bill until then.
    const noteDay = undone.reduce((day, { undone_on: on }) => (on !== null && on > day ? on : day), toCalendarDate(preReg.document_date));
    const open = await client.query(
      `SELECT 1 FROM fiscal_periods
        WHERE entity_id = $1 AND start_date <= $2 AND end_date >= $2 AND status NOT IN ('hard_close', 'locked')`,
      [entityId, noteDay]
    );
    const today = open.rows.length === 0;
    if (today && (await getPolicy(ctx, 'cfdi_periodo_cerrado', client)).value !== 'periodo_actual') {
      throw new AccountingError('CFDI_REQUIERE_DECISION', {
        key: 'credit_note.received.closed_period', params: { note: note.uuid, date: noteDay },
      });
    }

    const policy = (await getPolicy(ctx, 'received_credit_note_cost', client)).value as ReceivedCreditNoteCost;
    const { from: pending, to: creditable } = reclassRoles('received');
    const roles = await client.query<{ role: string; account_id: string }>(
      `SELECT role, account_id FROM account_roles WHERE entity_id = $1 AND qualifier IS NULL AND role = ANY($2::text[])`,
      [entityId, ['cxp', pending, creditable, 'devolucion_compras', 'anticipo_proveedores']]
    );
    const accountOf = (role: string): string => {
      const account = roles.rows.find((row) => row.role === role);
      if (!account) throw new AccountingError('MISSING_ROLE_ACCOUNT', `The entity has no account with the role ${role}.`);
      return account.account_id;
    };
    const notCredited = await vatNotCredited(client, entityId, plan.shares.map(({ bill }) => bill.id));
    const entries: JournalEntry[] = [];
    for (const { bill, total: share, vat, credit } of plan.shares) {
      // MNE-001-1056: the note's VAT leaves where its bill's entry put it. On an entity whose purchase tax
      // is cost, a bill whose VAT went into the cost of its lines gets it back out of them, with the rest
      // of the note; a bill of such an entity that holds its VAT on an account (posted before) keeps the rule below.
      const vatInCost = purchaseTaxIsCost(source) && bill.vatInCost;
      // MNE-001-1219: and a bill whose VAT was not credited, or only its deductible share, gets it back out of the
      // accounts that took it: 1130 never held it, so nothing of it lowers the creditable VAT (LIVA arts. 5o. fr. I and 7o.).
      const uncredited = !vatInCost && (notCredited.whole.has(bill.id) || notCredited.part.has(bill.id))
        ? await uncreditedSplit(client, entityId, { bill, total: share, vat, credit }, notCredited.thirdParty.has(bill.id) ? 'bill_accounts' : policy)
        : null;
      const creditedVat = uncredited?.creditable ?? vat;
      const split = vatInCost
        ? splitNoteVat(0, 0)
        : splitNoteVat(creditedVat, cashBasis ? await receivedVatStillParked(client, entityId, bill.id) : 0);
      const description = `Credit note ${note.uuid} on bill ${bill.billNumber}` +
        (bills.length > 1 ? ` (${share} of ${new Decimal(note.total).toFixed(2)}${before.length > 0 ? '' : `, ${SPREAD_KEY}=${spread}`})` : '') +
        (again ? ` posted again: ${again.reason}` : '') +
        (today ? ` (note of ${noteDay}, posted today under cfdi_periodo_cerrado=periodo_actual)` : '');
      const credits = [
        { role: pending, amount: split.fromPending },
        { role: creditable, amount: split.fromCreditable },
        ...(vatInCost
          ? spreadCost(share, bill.lines.map((l) => ({ ...l, amount: new Decimal(l.amount).plus(l.tax ?? 0).toFixed(4) })), policy)
          : uncredited?.cost ?? spreadCost(new Decimal(share).minus(vat), bill.lines, policy)),
      ].filter((credit) => new Decimal(credit.amount).greaterThan(0));
      const owed = new Decimal(share).minus(credit).toFixed(4);
      const debits = [{ role: 'cxp', amount: owed }, { role: 'anticipo_proveedores', amount: new Decimal(credit).toFixed(4) }]
        .filter((debit) => new Decimal(debit.amount).greaterThan(0));
      const entry = await createJournalEntry(
        entityId, today ? new Date() : noteDay, JournalEntryType.AUTO_BILL, description,
        [
          ...debits.map((debit) => ({ account_id: accountOf(debit.role), debit_amount: debit.amount, credit_amount: null, description })),
          ...credits.map((credit) => ({
            account_id: 'accountId' in credit ? credit.accountId : accountOf(credit.role),
            debit_amount: null, credit_amount: credit.amount, description,
          })),
        ],
        userId,
        { sourceType: VENDOR_CREDIT_NOTE_SOURCE, sourceId: bill.id, reference: note.uuid, autoPost: true, client }
      );
      entries.push(entry);
      if (new Decimal(credit).greaterThan(0)) {
        await openVendorCredit(client, {
          ...ctx, vendorId: bill.vendorId, billId: bill.id, billNumber: bill.billNumber, note: note.uuid,
          amount: credit, currency: source.currency, date: toCalendarDate(entry.entry_date), journalEntryId: entry.id,
        }, userId);
      }
      if (again) await recordPostedAgain(client, { ...ctx, userId, ...again }, bill, last.get(bill.id), entry, { owed, credit });
      if (new Decimal(owed).isZero()) continue;
      // No cash was paid, so amount_paid stays; the guard is the WHERE (the row is locked, so it holds).
      const lowered = await client.query(
        `UPDATE bills SET amount_due = amount_due - $1, updated_at = NOW(),
                status = CASE WHEN amount_due - $1 <= 0 THEN 'paid' ELSE status END
          WHERE id = $2 AND entity_id = $3 AND status = ANY($4::text[]) AND amount_due >= $1`,
        [owed, bill.id, entityId, PAYABLE]
      );
      if (lowered.rowCount !== 1) throw new AccountingError('BILL_CHANGED', `Bill ${bill.billNumber} changed under its credit note; nothing was written.`);
    }
    return { entry: entries[0], posted: entries };
  });
  // The transaction is this function's, so the attestation is too: only after the commit is the entry there.
  for (const written of posted) attestEntryAsync(source.tenant_id, entityId, written.id);
  return entry;
}

/** The audit row of a share posted again, and the inbox row and the classifier's trail that named the undone entry. */
async function recordPostedAgain(
  client: pg.PoolClient,
  act: { tenantId: string; entityId: string; userId: string; reason: string; preRegistrationId: string },
  bill: { id: string; billNumber: string; amountDue: string }, old: JournalEntry | undefined, entry: JournalEntry,
  share: { owed: string; credit: string }
): Promise<void> {
  const due = new Decimal(bill.amountDue);
  await registrarAuditoria(client, {
    tenantId: act.tenantId, legalEntityId: act.entityId, userId: act.userId,
    action: 'update', entityType: 'bills', entityId: bill.id,
    oldValues: { amount_due: due.toFixed(2), undone_entry: old?.entry_number ?? null },
    newValues: {
      evento: 'credit_note_posted_again', note: entry.reference, bill_number: bill.billNumber, entry: entry.entry_number,
      amount_due: due.minus(share.owed).toFixed(2), credit_amount: new Decimal(share.credit).toFixed(2),
    },
    reason: act.reason,
  });
  if (!old) return;
  // NOTE: no rowCount check: of a note over several bills, both name only the first entry it posted.
  await client.query(
    `UPDATE pre_registrations SET journal_entry_id = $1, result_id = $1, updated_at = NOW()
      WHERE id = $2 AND entity_id = $3 AND status = 'completed' AND journal_entry_id = $4`,
    [entry.id, act.preRegistrationId, act.entityId, old.id]
  );
  await client.query(
    `UPDATE cfdi_classifications SET journal_entry_id = $1, updated_at = NOW() WHERE entity_id = $2 AND journal_entry_id = $3`,
    [entry.id, act.entityId, old.id]
  );
}

/** The bills on which the processed credit note of a pre-registration was undone and does not stand, by number. */
export async function undoneBillsOfNote(entityId: string, preRegistrationId: string): Promise<string[]> {
  const { rows } = await query<{ bill: string }>(
    `SELECT b.bill_number AS bill
       FROM pre_registrations p
       JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = p.entity_id
       JOIN journal_entries je ON je.entity_id = p.entity_id AND je.source_type = $3 AND je.status = 'posted'
                              AND lower(je.reference) = lower(x.cfdi_uuid)
       JOIN bills b ON b.id = je.source_id AND b.entity_id = p.entity_id
      WHERE p.id = $1 AND p.entity_id = $2 AND p.document_type = 'credit_note' AND p.status = 'completed'
      GROUP BY b.id, b.bill_number HAVING bool_and(je.reversed_by_entry_id IS NOT NULL)
      ORDER BY b.bill_number COLLATE "C"`,
    [preRegistrationId, entityId, VENDOR_CREDIT_NOTE_SOURCE]
  );
  return rows.map((row) => row.bill);
}

/**
 * MNE-001-1271 (#1690) · A person posts again, with a reason, the shares of a
 * received note that `vendor-credit unapply` undid: a new entry each, by the
 * rules in force, dated the day of the undo. Refused, with nothing written,
 * without a reason, when nothing of it is undone (so a second request posts
 * nothing: the bills are locked first), when the SAT reports the note
 * cancelled, and on a bill whose balance its payments and standing notes do not explain.
 */
export async function postUndoneCreditNote(
  entityId: string, preRegistrationId: string, reason: string, userId: string
): Promise<JournalEntry> {
  if (!reason.trim()) throw new ValidationError({ key: 'inbox.note_again.reason_required' }, 'reason');
  const { rows: [preReg] } = await query<{
    entity_id: string; xml_document_id: string; document_date: Date | string; uuid: string | null; cancelled: boolean; processed: boolean;
  }>(
    `SELECT p.entity_id, p.xml_document_id, p.document_date, x.cfdi_uuid AS uuid,
            p.document_type = 'credit_note' AND p.status = 'completed' AS processed,
            x.sat_validation_status IS NOT DISTINCT FROM 'cancelled'
              OR EXISTS (SELECT 1 FROM sat_cfdi_census c
                          WHERE c.entity_id = p.entity_id AND c.cfdi_uuid::text = lower(x.cfdi_uuid) AND c.sat_status = 'cancelled') AS cancelled
       FROM pre_registrations p LEFT JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = p.entity_id
      WHERE p.id = $1 AND p.entity_id = $2`,
    [preRegistrationId, entityId]
  );
  if (!preReg) throw new NotFoundError('Pre-Registration', preRegistrationId);
  if (!preReg.processed) throw new ConflictError({ key: 'inbox.note_again.nothing_undone', params: { id: preRegistrationId } });
  if (preReg.cancelled) throw new ConflictError({ key: 'inbox.note_again.cancelled_at_sat', params: { uuid: String(preReg.uuid) } });
  return postReceivedCreditNote(preReg, userId, { reason: reason.trim(), preRegistrationId });
}

/**
 * MNE-001-1219 · A note's share on a bill whose VAT the ledger did not credit, or only in part (`vatNotCredited`).
 *
 * `creditable` is the part of the note's VAT that lowers the creditable VAT: the share the bill put on a VAT account,
 * by the cumulative target its payments release by (MNE-001-1031), so notes and payments add up to it. A paid bill has no
 * balance left to advance: its credits advance a target of their own, over what earlier ones gave back. The rest leaves
 * the accounts the bill was booked to, with the cost under `bill_accounts`; under `purchase_returns` the cost goes
 * where the key says and the VAT still leaves the account that took it. What a third party owes is no cost of the
 * entity, so its caller passes `bill_accounts` whatever the key says. Null when the bill credited all its VAT.
 */
async function uncreditedSplit(
  client: pg.PoolClient, entityId: string, { bill, total, vat, credit }: NoteShare<RelatedBill & { id: string }>, policy: ReceivedCreditNoteCost
): Promise<{ creditable: string; cost: CostCredit[] } | null> {
  const placed = await placementOfUncreditedBill(client, entityId, bill.id);
  if (new Decimal(placed.creditable).greaterThanOrEqualTo(bill.taxAmount)) return null;
  const target = (priorApplied: Decimal.Value, appliedNow: Decimal.Value): string => ivaToReclassify({
    ivaTotal: placed.creditable, documentTotal: bill.totalAmount,
    priorApplied: new Decimal(priorApplied).toFixed(4), appliedNow: new Decimal(appliedNow).toFixed(4),
  }, RELEASE_DECIMALS);
  const creditable = Decimal.min(
    new Decimal(target(new Decimal(bill.totalAmount).minus(bill.amountDue), new Decimal(total).minus(credit)))
      .plus(target(bill.creditedOfPaid ?? 0, credit)),
    vat
  );
  const accounts = placed.accounts.map((account) => ({ ...account, roles: [] }));
  const cost = policy === 'bill_accounts'
    ? spreadCost(new Decimal(total).minus(creditable), accounts, policy)
    : [
        ...spreadCost(new Decimal(total).minus(vat), accounts, policy),
        ...spreadCost(new Decimal(vat).minus(creditable), accounts.filter((account) => account.notCredited), 'bill_accounts'),
      ];
  return { creditable: creditable.toFixed(4), cost };
}
