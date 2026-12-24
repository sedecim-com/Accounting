import type pg from 'pg';
import Decimal from 'decimal.js';
import { AccountingError, ValidationError } from '../../utils/errors.js';
import { JournalEntryType, type JournalEntry } from '../../types/index.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { ivaRoleFor, type MetodoPago } from '../accounting/iva-cash-basis.js';
import { ORIGEN_RECLASIFICACION } from '../accounting/iva-ppd-reclass.js';
import { createJournalEntry, voidJournalEntryInTx } from '../accounting/posting.js';
import { todayFor } from '../policy/today.js';
import type { InvoiceToStamp } from './invoice-stamp.js';

// ============================================================
// THE VAT OF AN INVOICE WHOSE CFDI SAYS PPD (MNE-001-501, #1391)
//
// An invoice issued before its method was asked for was posted as PUE: its VAT
// went to 2120, owed in the month of issue. If its CFDI is stamped PPD, that
// VAT is owed when it is collected (LIVA art. 1o.-B; RMF 2026 rule 2.7.1.32),
// so the stamp moves it to 2125, dated the day of the stamp, and each
// collection releases its share. Nothing else is posted: the amount was right
// and the account was not, the reclass that iva-ppd-reclass.ts makes for a
// bill, marked the same way (`iva_reclass`, on the invoice's entry).
//
// What decides is the ledger, not the method the invoice had: an invoice
// captured as PPD has nothing in 2120 and is never touched.
// ============================================================

/** What the entry of the invoice charged on issue and its CFDI says is not owed yet. */
export interface VatToPark {
  tenantId: string;
  entityId: string;
  invoice: InvoiceToStamp;
  entryId: string;
  /** The day of the stamp on the entity's clock: the date of the reclass. */
  date: string;
  amount: string;
  lines: ChargedLine[];
  /** The account of VAT not yet collected (2125 in the seeded chart). */
  pendingAccount: string;
}

interface ChargedLine {
  account_id: string;
  credit_amount: string;
  currency_code: string | null;
  foreign_credit: string | null;
  exchange_rate: string | null;
}

/**
 * What a real stamp with this method has to move, or null. Refuses by key,
 * before the PAC is called, the three cases a move dated today would misstate:
 * the VAT of cash already collected, which is owed; VAT a credit note already
 * took out of 2120; and VAT charged in another month, whose paper would keep it
 * while this month's lost it.
 */
export async function vatToPark(
  client: pg.PoolClient, ctx: { tenantId: string; entityId: string }, invoice: InvoiceToStamp, method: MetodoPago
): Promise<VatToPark | null> {
  if (method !== 'PPD' || invoice.entry_id === null) return null;
  const { rows: lines } = await client.query<ChargedLine>(
    `SELECT jel.account_id, jel.credit_amount::text, jel.currency_code, jel.foreign_credit::text, jel.exchange_rate::text
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id AND je.entity_id = $1
       JOIN account_roles ar ON ar.account_id = jel.account_id AND ar.entity_id = $1
                            AND ar.role = $3 AND ar.qualifier IS NULL
      WHERE je.id = $2 AND jel.credit_amount > 0
        AND NOT EXISTS (SELECT 1 FROM journal_entries r
                         WHERE r.entity_id = $1 AND r.source_type = $4 AND r.source_id = $2
                           AND r.status = 'posted' AND r.reversed_by_entry_id IS NULL)
      ORDER BY jel.line_number`,
    [ctx.entityId, invoice.entry_id, ivaRoleFor('issued', 'PUE'), ORIGEN_RECLASIFICACION]
  );
  if (lines.length === 0) return null;
  const amount = lines.reduce((sum, l) => sum.plus(l.credit_amount), new Decimal(0)).toFixed(2);

  const pendingRole = ivaRoleFor('issued', 'PPD');
  const { rows: [met] } = await client.query<{ collected: boolean; credited: boolean; month: string; pending: string | null }>(
    `SELECT EXISTS (SELECT 1 FROM payment_allocations pa
                     WHERE pa.invoice_id = i.id AND pa.unapplied_at IS NULL) AS collected,
            EXISTS (SELECT 1 FROM credit_notes cn
                     WHERE cn.entity_id = i.entity_id AND cn.invoice_id = i.id AND cn.status IN ('issued', 'applied'))
              OR EXISTS (SELECT 1 FROM credit_note_applications cna
                          WHERE cna.invoice_id = i.id AND cna.unapplied_on IS NULL) AS credited,
            to_char(je.entry_date, 'YYYY-MM') AS month,
            (SELECT ar.account_id FROM account_roles ar
              WHERE ar.entity_id = i.entity_id AND ar.role = $3 AND ar.qualifier IS NULL LIMIT 1) AS pending
       FROM invoices i JOIN journal_entries je ON je.id = i.journal_entry_id
      WHERE i.id = $1 AND i.entity_id = $2`,
    [invoice.id, ctx.entityId, pendingRole]
  );
  const date = await todayFor(ctx, { client });
  const params = { number: invoice.invoice_number, amount, month: met.month, today: date };
  if (met.collected) throw new ValidationError({ key: 'ar.invoice.cfdi.vat_collected', params });
  if (met.credited) throw new ValidationError({ key: 'ar.invoice.cfdi.vat_credited', params });
  if (met.month !== date.slice(0, 7)) throw new ValidationError({ key: 'ar.invoice.cfdi.vat_other_month', params });
  if (met.pending === null) {
    throw new AccountingError('MISSING_ROLE_ACCOUNT', { key: 'error.MISSING_ROLE_ACCOUNT.unmapped', params: { role: pendingRole } });
  }
  return { ...ctx, invoice, entryId: invoice.entry_id, date, amount, lines, pendingAccount: met.pending };
}

/** DR 2120 · CR 2125, dated the stamp. The caller attests the entry after its commit. */
export async function parkStampedVat(client: pg.PoolClient, vat: VatToPark, userId: string): Promise<JournalEntry> {
  const { invoice_number: number, id } = vat.invoice;
  const origin = (l: ChargedLine, side: 'foreign_debit' | 'foreign_credit') =>
    l.currency_code && l.foreign_credit && l.exchange_rate
      ? { currency_code: l.currency_code, [side]: l.foreign_credit, exchange_rate: l.exchange_rate }
      : {};
  const entry = await createJournalEntry(
    vat.entityId, vat.date, JournalEntryType.CORRECTION,
    `VAT reclass, invoice ${number} stamped PPD`,
    vat.lines.flatMap((l) => [
      {
        account_id: l.account_id, debit_amount: l.credit_amount, credit_amount: null,
        description: `VAT not owed until collected - Invoice ${number}`, ...origin(l, 'foreign_debit'),
      },
      {
        account_id: vat.pendingAccount, debit_amount: null, credit_amount: l.credit_amount,
        description: `IVA not yet due - Invoice ${number}, its CFDI states PPD`, ...origin(l, 'foreign_credit'),
      },
    ]),
    userId,
    { autoPost: true, client, sourceType: ORIGEN_RECLASIFICACION, sourceId: vat.entryId, reference: number }
  );
  await registrarAuditoria(client, {
    tenantId: vat.tenantId, legalEntityId: vat.entityId, userId, action: 'update', entityType: 'invoices', entityId: id,
    newValues: { cfdi_metodo_pago: 'PPD', iva_reclass_entry_id: entry.id, amount: vat.amount, date: vat.date },
    reason: `The CFDI of invoice ${number} states PPD; its VAT is owed when it is collected (LIVA art. 1o.-B).`,
  });
  return entry;
}

/**
 * Posts it and takes it back, before the PAC is called: a closed period, a
 * missing account or anything else the ledger refuses is refused while no CFDI
 * exists. The savepoint gives back the numbers and rows the rehearsal took, and
 * the period is held apart from it, so that nobody closes it before the write.
 */
export async function rehearseParking(client: pg.PoolClient, vat: VatToPark, userId: string): Promise<void> {
  await client.query(
    'SELECT 1 FROM fiscal_periods WHERE entity_id = $1 AND $2::date BETWEEN start_date AND end_date FOR SHARE',
    [vat.entityId, vat.date]
  );
  await client.query('SAVEPOINT stamped_vat');
  await parkStampedVat(client, vat, userId);
  await client.query('ROLLBACK TO SAVEPOINT stamped_vat');
}

/** Reverses the reclass that stands on an entry being voided with its invoice, or answers null when there is none. */
export async function reverseParkedVat(
  client: pg.PoolClient, entityId: string, entryId: string, userId: string, reason: string
): Promise<{ tenantId: string; entityId: string; entryId: string } | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM journal_entries
      WHERE entity_id = $1 AND source_type = $2 AND source_id = $3 AND status = 'posted'
        AND reversed_by_entry_id IS NULL AND is_reversal = false`,
    [entityId, ORIGEN_RECLASIFICACION, entryId]
  );
  if (rows.length === 0) return null;
  const { reversal } = await voidJournalEntryInTx(client, rows[0].id, userId, reason);
  return reversal && { tenantId: await tenantDe(client, entityId), entityId, entryId: reversal.id };
}
