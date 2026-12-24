import Decimal from 'decimal.js';
import type pg from 'pg';
import type { EntityScope } from '../../database/scope.js';
import type { KeyedText } from '../../utils/errors.js';
import { queryEntriesNetOnAccounts, type EntryNetRow } from '../reporting/report-service.js';
import {
  APPLICATION_CREDIT_DATE, APPLIED_ON, CREDIT_DATE, hechosDelMes, rangoDelMes, readVendorUndoIvaMonth, UNDONE_ON, withheldVatStanding,
  type Hallazgo, type HechoPagado, type RangoDelMes, type VendorUndoIvaMonth,
} from '../sat/diot/index.js';
import { withholdingsRemittedIn } from './filed-returns.js';
import { withheldInRange } from './provisional-income-tax.js';

// ============================================================
// THE IVA WITHHELD TO VENDORS IS OWED FOR THE MONTH THAT PAYS (#1778, MNE-001-910)
//
// LIVA art. 1o.-A: the payer withholds at the moment it pays the price, on the
// amount effectively paid, and remits it with the tax of the month in which it
// withholds; nothing may be credited, offset or taken off that remittance
// (paragraph reformed DOF 11-12-2013, in the law as last reformed on
// 12-11-2021; read 2026-12-24, and quoted in src/ai/docs/payables.md). There is
// no panel key: the law leaves no choice of month.
//
// NO FIGURE IS COMPUTED HERE THAT THE DIOT DOES NOT DECLARE. What a month
// withheld is what the DIOT's own facts carry as withheld, the one reading of
// what was paid: field 48 of the DIOT and the IVA paper cannot differ, but for
// the third parties' bills that `diot_third_party_vat` leaves out of the file.
//
// THE ENTRY DOES NOT CHANGE. The ledger credits the withheld-VAT payable with
// the bill, so the account and the paper differ whenever a bill is booked in one
// month and paid in another. The reconciliation names each such bill with its
// amount, and the amounts it names add up to the difference.
//
// AN UNDO LOWERS NO REMITTANCE. `vendor_undo_iva_month = undo_month` takes an
// undone payment out in the month of the undo, and the DIOT is net of it. The
// remittance is not: a bill whose payments were undone counts zero in it, and
// what was remitted over belongs in a complementary return of the month that
// paid.
//
// The same reading serves `obligation list`, which compares it with the return
// recorded. A month filed with the figure of the entries is named there and in
// the paper; nothing here moves it.
// ============================================================

/** One bill whose payments the month counted, with the IVA they withheld. */
export interface WithheldOnPayment {
  documentId: string;
  documentNumber: string;
  /** Net of what the month undid, as the DIOT declares it. */
  paid: string;
  /** The same, never under zero. */
  toRemit: string;
  /** The bill's own entry, which credited the account. */
  entryId: string | null;
}

export interface WithheldVatToRemit {
  /** What the DIOT of the month declares as withheld. Four decimals. */
  paidInMonth: string;
  /** What the month's return remits. */
  toRemit: string;
  documents: WithheldOnPayment[];
  findings: Hallazgo[];
}

const q4 = (d: Decimal.Value): string => new Decimal(d).toFixed(4);
const ZERO = new Decimal(0);
/** Amounts of four decimals against entries of two. */
const MATCHES = '0.01';

const PREFIX = 'filing.workpaper.withheld_to_remit';

interface BillRow {
  id: string;
  bill_number: string;
  total_amount: string;
  exchange_rate: string;
  entry_id: string | null;
  posted_on: string | null;
  /** The month's entries that are this bill's own, or the reversal of it. */
  moved_by: string[];
}

async function withheldAccounts(client: pg.PoolClient, scope: EntityScope): Promise<{ ids: string[]; shared: boolean }> {
  const { rows } = await client.query<{ account_id: string; shared: boolean }>(
    `SELECT v.account_id, bool_or(o.account_id IS NOT NULL) AS shared
       FROM account_roles v
       LEFT JOIN account_roles o ON o.tenant_id = v.tenant_id AND o.entity_id = v.entity_id AND o.account_id = v.account_id
                                AND o.role IN ('isr_retenido_por_pagar', 'isr_nomina_por_pagar')
      WHERE v.tenant_id = $1 AND v.entity_id = $2 AND v.role = 'iva_retenido_por_pagar'
      GROUP BY v.account_id`,
    [scope.tenantId, scope.entityId]
  );
  return { ids: rows.map((r) => r.account_id), shared: rows.some((r) => r.shared) };
}

/**
 * The month's entries that credited a withholding to the account, read as the ISR paper reads its own (a remittance is
 * a debit and no withholding), with the reversals of a bill booked in an earlier month, which that reading leaves out.
 */
async function bookedInMonth(client: pg.PoolClient, entityId: string, accountIds: string[], range: RangoDelMes): Promise<EntryNetRow[]> {
  if (accountIds.length === 0) return [];
  const { entryIds } = await withheldInRange(client, entityId, accountIds, range.desde, range.hasta, 'payable');
  const { rows } = await client.query<{ id: string }>(
    `SELECT m.id FROM journal_entries m
       JOIN journal_entries o ON o.id = m.reverses_entry_id AND o.entity_id = m.entity_id AND o.source_type IS DISTINCT FROM 'opening_balance'
      WHERE m.entity_id = $1 AND m.status = 'posted' AND m.entry_date BETWEEN $2::date AND $3::date
        AND EXISTS (SELECT 1 FROM bills b WHERE b.journal_entry_id = o.id AND b.entity_id = o.entity_id)`,
    [entityId, range.desde, range.hasta]
  );
  const ids = [...new Set([...entryIds, ...rows.map((r) => r.id)])];
  if (ids.length === 0) return [];
  return (await queryEntriesNetOnAccounts(entityId, ids, accountIds, client)).filter((e) => !new Decimal(e.net).isZero());
}

/** The bills the month paid, and those whose entry it booked or reversed. */
async function billsOf(client: pg.PoolClient, entityId: string, paid: readonly string[], entries: readonly string[]): Promise<BillRow[]> {
  const { rows } = await client.query<BillRow>(
    `SELECT b.id, b.bill_number, b.total_amount::text, b.exchange_rate::text, b.journal_entry_id::text AS entry_id,
            to_char(je.entry_date, 'YYYY-MM-DD') AS posted_on,
            ARRAY(SELECT m.id::text FROM journal_entries m
                   WHERE m.entity_id = b.entity_id AND m.id = ANY($3::uuid[])
                     AND b.journal_entry_id IN (m.id, m.reverses_entry_id)) AS moved_by
       FROM bills b
       LEFT JOIN journal_entries je ON je.id = b.journal_entry_id AND je.entity_id = b.entity_id
      WHERE b.entity_id = $1
        AND (b.id = ANY($2::uuid[])
             OR b.journal_entry_id IN (SELECT COALESCE(m.reverses_entry_id, m.id) FROM journal_entries m
                                        WHERE m.entity_id = $1 AND m.id = ANY($3::uuid[])))
      ORDER BY b.bill_number`,
    [entityId, [...paid], [...entries]]
  );
  return rows;
}

/** The bills the month settled with cash that had left in an earlier one: the DIOT counts them on the day of the application. */
async function advancesApplied(
  client: pg.PoolClient, entityId: string, billIds: readonly string[], range: RangoDelMes
): Promise<Array<{ bill: string; paid_on: string; applied_on: string }>> {
  if (billIds.length === 0) return [];
  const { rows } = await client.query<{ bill: string; paid_on: string; applied_on: string }>(
    `SELECT b.bill_number AS bill, to_char(MIN(${CREDIT_DATE}), 'YYYY-MM-DD') AS paid_on, to_char(MIN(${APPLIED_ON}), 'YYYY-MM-DD') AS applied_on
       FROM payment_applications pa
       JOIN bills b ON b.id = pa.bill_id
       JOIN vendor_payments vp ON vp.id = pa.payment_id
      WHERE b.entity_id = $1 AND vp.entity_id = $1 AND pa.bill_id = ANY($2::uuid[])
        AND vp.journal_entry_id IS NOT NULL AND vp.status <> 'void' AND vp.payment_method <> 'vendor_credit'
        AND ${APPLICATION_CREDIT_DATE} BETWEEN $3::date AND $4::date AND ${CREDIT_DATE} < $3::date
        AND (${UNDONE_ON} IS NULL OR ${UNDONE_ON} > $4::date)
      GROUP BY b.id, b.bill_number
      ORDER BY b.bill_number`,
    [entityId, [...billIds], range.desde, range.hasta]
  );
  return rows;
}

type CauseKind = 'cause_undone' | 'cause_reversed' | 'cause_booked_elsewhere' | 'cause_not_paid' | 'cause_paid_elsewhere' | 'cause_amount';

/** Why a bill weighs differently on the payments and on the account. The first that holds is the one said. */
function causeOf(b: { paid: Decimal; booked: Decimal; left: Decimal; whole: Decimal; postedInMonth: boolean }): CauseKind {
  if (b.paid.isNegative()) return 'cause_undone';
  if (b.booked.isNegative()) return 'cause_reversed';
  if (b.booked.isZero()) return b.postedInMonth ? 'cause_amount' : 'cause_booked_elsewhere';
  if (b.left.greaterThan(MATCHES)) return 'cause_not_paid';
  // Paid whole by the end of the month: some of it before, or the entry says another amount than the CFDI.
  return b.booked.minus(b.whole).abs().greaterThan(MATCHES) ? 'cause_amount' : 'cause_paid_elsewhere';
}

/**
 * What the month's payments withheld, from the facts its caller already read,
 * with what differs from the account and from the return recorded.
 */
export async function withheldVatToRemit(
  client: pg.PoolClient,
  scope: EntityScope,
  range: RangoDelMes,
  facts: readonly HechoPagado[],
  undoMonth: VendorUndoIvaMonth
): Promise<WithheldVatToRemit> {
  const { entityId } = scope;
  const withheld = facts.filter((h) => !new Decimal(h.ivaRetenido).isZero());
  const paidBy = new Map<string, Decimal>();
  for (const h of withheld) paidBy.set(h.billId, (paidBy.get(h.billId) ?? ZERO).plus(h.ivaRetenido));

  const accounts = await withheldAccounts(client, scope);
  const entries = await bookedInMonth(client, entityId, accounts.ids, range);
  const bills = paidBy.size + entries.length === 0 ? [] : await billsOf(client, entityId, [...paidBy.keys()], entries.map((e) => e.id));
  const standing = await withheldVatStanding(client, entityId, bills, range.hasta, undoMonth);
  const creditOf = new Map(entries.map((e) => [e.id, new Decimal(e.net).negated()]));

  const documents: WithheldOnPayment[] = [];
  const causes: KeyedText[] = [];
  const say = (kind: CauseKind | 'cause_entry', params: NonNullable<KeyedText['params']>): void => {
    causes.push({ key: `${PREFIX}.${kind}`, params });
  };
  let booking = ZERO;
  const ofBills = new Set<string>();
  for (const b of bills) {
    const { whole, withheld: soFar } = standing.get(b.id)!;
    const paid = paidBy.get(b.id) ?? ZERO;
    const moved = b.moved_by.reduce((s, id) => s.plus(creditOf.get(id) ?? 0), ZERO);
    // On an account that also holds the ISR, the bill's part is what its CFDI withholds of IVA.
    const booked = accounts.shared ? new Decimal(whole).times(moved.isZero() ? 0 : moved.isNegative() ? -1 : 1) : moved;
    b.moved_by.forEach((id) => ofBills.add(id));
    booking = booking.plus(booked);
    if (paidBy.has(b.id)) {
      documents.push({
        documentId: b.id, documentNumber: b.bill_number, paid: q4(paid), toRemit: q4(Decimal.max(paid, 0)), entryId: b.entry_id,
      });
    }
    const difference = paid.minus(booked);
    if (difference.abs().lessThanOrEqualTo(MATCHES)) continue;
    const left = new Decimal(whole).minus(soFar);
    const postedInMonth = b.posted_on !== null && b.posted_on >= range.desde && b.posted_on <= range.hasta;
    say(causeOf({ paid, booked, left, whole: new Decimal(whole), postedInMonth }), {
      bill: b.bill_number, difference: q4(difference), left: q4(left), booked: q4(booked), stated: whole, posted: b.posted_on ?? '',
    });
  }
  if (!accounts.shared) {
    for (const e of entries.filter((x) => !ofBills.has(x.id))) {
      const credit = creditOf.get(e.id)!;
      booking = booking.plus(credit);
      say('cause_entry', { entry: e.entry_number, date: e.entry_date, difference: q4(credit.negated()) });
    }
  }

  const sum = (field: 'paid' | 'toRemit'): Decimal => documents.reduce((s, d) => s.plus(d[field]), ZERO);
  const paidInMonth = sum('paid');
  const toRemit = sum('toRemit');
  const period = range.desde.slice(0, 7);
  const findings: Hallazgo[] = [];
  const find = (code: string, message: KeyedText): void => {
    findings.push({ codigo: `IVA-WP-WITHHELD-TO-REMIT-${code}`, severidad: 'aviso', mensaje: message });
  };
  if (causes.length > 0) {
    find('VS-LEDGER', {
      key: accounts.shared ? `${PREFIX}.finding_vs_ledger_shared` : `${PREFIX}.finding_vs_ledger`,
      params: { period, paid: q4(paidInMonth), booked: q4(booking), difference: q4(paidInMonth.minus(booking)) },
      lists: { causes: { join: '; ', items: causes } },
    });
  }
  if (!toRemit.equals(paidInMonth)) {
    find('UNDONE', { key: `${PREFIX}.finding_undone`, params: {
      amount: q4(toRemit.minus(paidInMonth)), paid: q4(paidInMonth), remit: q4(toRemit),
      bills: documents.filter((d) => new Decimal(d.paid).isNegative()).map((d) => d.documentNumber).join(', '),
    } });
  }
  const advances = await advancesApplied(client, entityId, documents.filter((d) => new Decimal(d.toRemit).greaterThan(0)).map((d) => d.documentId), range);
  if (advances.length > 0) {
    find('ADVANCE', { key: `${PREFIX}.finding_advance`, params: { period }, lists: { bills: { join: '; ', items: advances.map((a): KeyedText => ({
      key: `${PREFIX}.advance_bill`, params: { bill: a.bill, paidOn: a.paid_on, appliedOn: a.applied_on },
    })) } } });
  }
  const filed = await withholdingsRemittedIn(scope, period, client);
  // A return is filed in whole units (CFF art. 20): under one is rounding.
  if (filed && new Decimal(filed.withheldVatPayable).minus(toRemit).abs().greaterThanOrEqualTo(1)) {
    find('FILED-DIFFERS', { key: `${PREFIX}.finding_filed_differs`, params: {
      period, acknowledgement: filed.acknowledgementNumber, declared: filed.withheldVatPayable, remit: q4(toRemit), booked: q4(booking),
    } });
  }
  return { paidInMonth: q4(paidInMonth), toRemit: q4(toRemit), documents, findings };
}

/** The same for a caller with no facts at hand: it reads the bills whose CFDI withheld IVA and no other. */
export async function withheldVatToRemitOfMonth(
  client: pg.PoolClient, scope: EntityScope, year: number, month: number
): Promise<WithheldVatToRemit> {
  const undoMonth = await readVendorUndoIvaMonth({ tenantId: scope.tenantId, entityId: scope.entityId }, client);
  const { hechos: facts } = await hechosDelMes(client, scope.entityId, year, month, undoMonth.value, 'withheld');
  return withheldVatToRemit(client, scope, rangoDelMes(year, month), facts, undoMonth.value);
}
