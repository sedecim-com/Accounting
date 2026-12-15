import Decimal from 'decimal.js';
import type pg from 'pg';
import { query } from '../../database/connection.js';
import { convertirAFuncional } from '../accounting/moneda-origen.js';

// ============================================================
// MNE-001-1015 (#1073) · THE RECEIVED CFDIs IN ANOTHER CURRENCY POSTED AT FACE
// VALUE BEFORE MNE-001-894. A census: it reads and writes nothing.
//
// Before 894's part 1 (#1117) the inbox turned a received CFDI in USD into a
// bill and posted the CFDI's own figures as if they were the entity's
// currency: USD 1,000.00 + 160.00 at 18.50 stayed DR 6100 1,000.00 / DR 1135
// 160.00 / CR 2110 1,160.00, where the books owe 18,500.00 / 2,960.00 /
// 21,460.00 (NIF B-15). The doors now refuse or convert; what was posted
// stays. This names it, per entity, with what a correction at the bill's rate
// would move. How it is corrected is a person's decision.
//
// A BILL IS NAMED BY FACTS, all in the one statement:
//   · a received CFDI became it: a pre-registration of type `bill` points to
//     it, which both doors that post one set (`processToAccounting` and the
//     approval of a draft); an opening bill also carries a UUID, and is not;
//   · its currency is not the entity's own (not compared with MXN);
//   · its own entry is posted and not reversed;
//   · no line of that entry carries any of the four FX columns
//     (`traeCamposFx`): a converted entry carries them on every line of the
//     document.
//
// THE RATE is the bill's: the CFDI's TipoCambio as the pre-registration
// stored it, which is 1 for a CFDI that states none. A rate of 1 between two
// currencies, or none, gives no figure at a rate: the bill is named, and the
// rate is the person's to find (894's `document_rate` refuses it as well).
//
// No account balance is read: the figures are the lines of each named entry,
// summed here, so nothing duplicates the reporting layer's balance SQL.
// ============================================================

/** One line of an entry posted at face value, as the census statement reads it. */
export interface FaceValueRow {
  bill_id: string;
  bill_number: string;
  cfdi_uuid: string | null;
  vendor: string | null;
  /** YYYY-MM-DD. */
  bill_date: string;
  bill_status: string;
  amount_paid: string;
  currency: string;
  rate: string | null;
  entry_id: string;
  entry_number: string;
  /** YYYY-MM-DD. */
  entry_date: string;
  account_code: string;
  account_name: string;
  debit: string | null;
  credit: string | null;
}

export interface FaceValueLine {
  accountCode: string;
  accountName: string;
  side: 'debit' | 'credit';
  /** As posted, the CFDI's own figure. */
  posted: string;
  /** That figure at the bill's rate, at the minor unit; null with no rate. */
  atRate: string | null;
}

export interface FaceValueFinding {
  billId: string;
  billNumber: string;
  cfdiUuid: string | null;
  vendor: string | null;
  billDate: string;
  billStatus: string;
  /** What payments already applied, at face value too: the correction weighs them. */
  amountPaid: string;
  entryId: string;
  entryNumber: string;
  entryDate: string;
  /** YYYY-MM of the entry: the ledger month a correction touches. */
  month: string;
  currency: string;
  /** The CFDI's TipoCambio; null when the bill holds none, or 1. */
  rate: string | null;
  lines: FaceValueLine[];
  /** The debits as posted. */
  posted: string;
  /** The debits at the rate; null with no rate. */
  atRate: string | null;
  /** atRate − posted: what a correction at that rate would move. */
  moves: string | null;
  /** Converted debits − converted credits: the cent a correction places where `fx_conversion_cent_difference` says. */
  cent: string | null;
}

export interface FaceValueMonth {
  month: string;
  bills: number;
  posted: string;
  /** Only the bills with a rate. */
  moves: string;
  withoutRate: number;
}

export interface FaceValueCensus {
  functionalCurrency: string;
  findings: FaceValueFinding[];
  byMonth: FaceValueMonth[];
}

/** The ledger's scale: DECIMAL(19,4). */
const SCALE = 4;
const fixed = (d: Decimal): string => d.toFixed(SCALE);

/** A rate a correction can use: above zero and not the 1 stored for a CFDI that states none. */
function usableRate(rate: string | null): string | null {
  if (rate === null) return null;
  const r = new Decimal(rate);
  return r.greaterThan(0) && !r.equals(1) ? r.toString() : null;
}

/** Pure: from the census rows, ordered by entry, to the bills it names and the totals by month. */
export function buildFaceValueCensus(rows: readonly FaceValueRow[], functional: string): FaceValueCensus {
  const byBill = new Map<string, FaceValueRow[]>();
  for (const r of rows) {
    const own = byBill.get(r.bill_id);
    if (own) own.push(r);
    else byBill.set(r.bill_id, [r]);
  }

  const findings: FaceValueFinding[] = [];
  for (const own of byBill.values()) {
    const head = own[0];
    const rate = usableRate(head.rate);
    let posted = new Decimal(0);
    let debitsAtRate = new Decimal(0);
    let creditsAtRate = new Decimal(0);
    const lines = own.map((r): FaceValueLine => {
      const side = r.debit !== null ? 'debit' : 'credit';
      const amount = new Decimal((side === 'debit' ? r.debit : r.credit) ?? 0);
      const atRate = rate === null ? null : new Decimal(convertirAFuncional(fixed(amount), rate, functional));
      if (side === 'debit') {
        posted = posted.plus(amount);
        if (atRate) debitsAtRate = debitsAtRate.plus(atRate);
      } else if (atRate) {
        creditsAtRate = creditsAtRate.plus(atRate);
      }
      return { accountCode: r.account_code, accountName: r.account_name, side, posted: fixed(amount), atRate: atRate && fixed(atRate) };
    });
    findings.push({
      billId: head.bill_id,
      billNumber: head.bill_number,
      cfdiUuid: head.cfdi_uuid,
      vendor: head.vendor,
      billDate: head.bill_date,
      billStatus: head.bill_status,
      amountPaid: fixed(new Decimal(head.amount_paid)),
      entryId: head.entry_id,
      entryNumber: head.entry_number,
      entryDate: head.entry_date,
      month: head.entry_date.slice(0, 7),
      currency: head.currency,
      rate,
      lines,
      posted: fixed(posted),
      atRate: rate === null ? null : fixed(debitsAtRate),
      moves: rate === null ? null : fixed(debitsAtRate.minus(posted)),
      cent: rate === null ? null : fixed(debitsAtRate.minus(creditsAtRate)),
    });
  }

  const months = new Map<string, { bills: number; posted: Decimal; moves: Decimal; withoutRate: number }>();
  for (const x of findings) {
    const m = months.get(x.month) ?? { bills: 0, posted: new Decimal(0), moves: new Decimal(0), withoutRate: 0 };
    m.bills += 1;
    m.posted = m.posted.plus(x.posted);
    if (x.moves === null) m.withoutRate += 1;
    else m.moves = m.moves.plus(x.moves);
    months.set(x.month, m);
  }
  const byMonth = [...months]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([month, m]) => ({ month, bills: m.bills, posted: fixed(m.posted), moves: fixed(m.moves), withoutRate: m.withoutRate }));

  return { functionalCurrency: functional, findings, byMonth };
}

/**
 * THE CENSUS. One statement per entity, whatever the number of bills: the
 * lines of each entry posted at face value, scoped by entity and tenant in the
 * SQL. With no such bill it still returns the entity's currency (the LEFT
 * JOIN); an entity outside the tenant returns no row and an empty census.
 */
export async function censusReceivedFxAtFaceValue(
  scope: { tenantId: string; entityId: string },
  client?: pg.PoolClient
): Promise<FaceValueCensus & { entityId: string }> {
  const sql = `
    WITH e AS (
      SELECT id, functional_currency FROM legal_entities WHERE id = $1 AND tenant_id = $2
    ), named AS (
      SELECT b.id AS bill_id, b.bill_number, b.cfdi_uuid, v.company_name AS vendor,
             b.bill_date::text AS bill_date, b.status AS bill_status, b.amount_paid::text AS amount_paid,
             trim(b.currency_code) AS currency, b.exchange_rate::text AS rate,
             je.id AS entry_id, je.entry_number, je.entry_date::text AS entry_date,
             a.code AS account_code, a.name AS account_name,
             l.debit_amount::text AS debit, l.credit_amount::text AS credit, l.line_number
        FROM e
        JOIN bills b ON b.entity_id = e.id AND upper(trim(b.currency_code)) <> upper(trim(e.functional_currency))
        JOIN journal_entries je ON je.id = b.journal_entry_id AND je.entity_id = e.id
                               AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
        JOIN journal_entry_lines l ON l.journal_entry_id = je.id
        JOIN accounts a ON a.id = l.account_id AND a.entity_id = e.id
        LEFT JOIN vendors v ON v.id = b.vendor_id AND v.entity_id = e.id
       WHERE EXISTS (SELECT 1 FROM pre_registrations pr
                      WHERE pr.entity_id = e.id AND pr.bill_id = b.id AND pr.document_type = 'bill')
         AND NOT EXISTS (SELECT 1 FROM journal_entry_lines fx
                          WHERE fx.journal_entry_id = je.id
                            AND (fx.currency_code IS NOT NULL OR fx.foreign_debit IS NOT NULL
                                 OR fx.foreign_credit IS NOT NULL OR fx.exchange_rate IS NOT NULL))
    )
    SELECT trim(e.functional_currency) AS functional_currency, n.*
      FROM e LEFT JOIN named n ON true
     ORDER BY n.entry_date COLLATE "C", n.bill_number COLLATE "C", n.bill_id, n.line_number`;
  type Row = FaceValueRow & { functional_currency: string; bill_id: string | null };
  const params = [scope.entityId, scope.tenantId];
  const r = client ? await client.query<Row>(sql, params) : await query<Row>(sql, params);
  if (r.rows.length === 0) return { entityId: scope.entityId, functionalCurrency: '', findings: [], byMonth: [] };
  const rows = r.rows.filter((x): x is Row & { bill_id: string } => x.bill_id !== null);
  return { entityId: scope.entityId, ...buildFaceValueCensus(rows, r.rows[0].functional_currency) };
}
