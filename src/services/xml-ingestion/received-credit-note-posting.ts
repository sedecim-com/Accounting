import Decimal from 'decimal.js';
import type pg from 'pg';
import { query, withTransaction } from '../../database/connection.js';
import { JournalEntryType, type JournalEntry } from '../../types/index.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { AccountingError, NotFoundError } from '../../utils/errors.js';
import { attestEntryAsync, createJournalEntry } from '../accounting/posting.js';
import {
  RELEASE_DECIMALS, entityUsesCashBasisIva, ivaToReclassify, placementOfUncreditedBill, receivedVatStillParked, reclassRoles, vatNotCredited,
} from '../accounting/iva-cash-basis.js';
import { getPolicy } from '../policy/policy-service.js';
import { purchaseTaxIsCost } from '../accounting/purchase-tax-cost.js';
import { VENDOR_CREDIT_METHOD, openVendorCredit } from '../ap/vendor-credit-balance.js';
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
 * Run again, it returns the entry it already posted and writes nothing.
 */
export async function postReceivedCreditNote(
  preReg: { entity_id: string; xml_document_id: string; document_date: Date | string },
  userId: string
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
    const already = bills.length === 0 ? null : await client.query<JournalEntry>(
      `SELECT * FROM journal_entries
        WHERE entity_id = $1 AND source_type = $2 AND source_id = ANY($3::uuid[]) AND lower(reference) = lower($4) AND status = 'posted'
        ORDER BY entry_number COLLATE "C" LIMIT 1`,
      [entityId, VENDOR_CREDIT_NOTE_SOURCE, bills.map((bill) => bill.id), note.uuid]
    );
    if (already?.rows[0]) return { entry: already.rows[0], posted: [] as JournalEntry[] };
    // NOTE: only a note over several bills asks the key: on one bill it posts as before, whatever the answer.
    const spread = bills.length > 1
      ? (await getPolicy(ctx, 'received_credit_note_spread', client)).value as ReceivedCreditNoteSpread
      : 'hold';
    const plan = planOf(note, bills, spread);
    if ('refusal' in plan) throw new AccountingError('CFDI_REQUIERE_DECISION', plan.refusal);

    // A note of a closed month reads the same key a bill does: only `periodo_actual` dates the entry today.
    const noteDay = toCalendarDate(preReg.document_date);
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
        (bills.length > 1 ? ` (${share} of ${new Decimal(note.total).toFixed(2)}, ${SPREAD_KEY}=${spread})` : '') +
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
