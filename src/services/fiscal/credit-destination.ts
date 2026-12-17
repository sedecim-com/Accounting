import Decimal from 'decimal.js';
import type pg from 'pg';
import { porcionDelDocumento, type PorcionPagada } from '../sat/diot/index.js';

// ============================================================
// DECISION REVIEW #1516 · WHICH VAT PAID GOES BY THE PROPORTION, AND OF WHICH ACTS
//
// LIVA art. 5o. fr. V (the review's copy, decisions/laws/LIVA.txt lines
// 636-672, as the Chamber of Deputies publishes it, last reform of 12 Nov
// 2021): the VAT on what is used only for taxed or 0 % acts is creditable in
// full (inc. a), on what is used only for acts that pay no VAT it is not
// creditable (inc. b), and only what is used for both goes by the proportion
// of the taxed acts (inc. c). Which acts an expense serves is a fact the
// entity knows: its administrator states it per expense account (`account
// set <code> iva-credit=...`, migration 383). An account nobody classified
// reads as mixed, the figure the paper gave before.
//
// Art. 5o.-C (same copy, lines 1063-1088) leaves out of the values of the
// proportion, among others, the sale of shares, partnership interests,
// receivables and credit instruments (fr. IV) and the interest earned and the
// exchange gain (fr. VI). On the charged side they arrive as invoice lines,
// and the SAT grouping code of the revenue account a line posts to (annex 24,
// the grouping catalogue) says what they are: 702.01 to 702.09 are the
// exchange gain and the interest earned, 704.19 and 704.20 the gain on shares
// and partnership interests. Receivables and credit instruments have no code
// of their own and are not recognised here. The sales of fixed assets (fr. II)
// are kept apart by `asset-sales.ts` (MNE-001-1028).
// ============================================================

/** The share of a bill's VAT each destination takes, by the VAT of its lines. */
export interface DestinationShares {
  taxedOnly: Decimal;
  exemptOnly: Decimal;
}

/**
 * The destination shares of each bill, weighted by the VAT of its lines: a
 * line takes its account's destination, and a bill with no line VAT is mixed
 * (no entry). Entity-scoped in the SQL, both ends.
 */
export async function destinationSharesOfBills(
  client: pg.PoolClient,
  entityId: string,
  billIds: readonly string[]
): Promise<Map<string, DestinationShares>> {
  const out = new Map<string, DestinationShares>();
  if (billIds.length === 0) return out;
  const { rows } = await client.query<{ bill_id: string; taxed: string; exempt: string; total: string }>(
    `SELECT bl.bill_id::text,
            COALESCE(SUM(bl.tax_amount) FILTER (WHERE a.iva_credit_destination = 'taxed_only'), 0)::text AS taxed,
            COALESCE(SUM(bl.tax_amount) FILTER (WHERE a.iva_credit_destination = 'exempt_only'), 0)::text AS exempt,
            COALESCE(SUM(bl.tax_amount), 0)::text AS total
       FROM bill_lines bl
       JOIN bills b ON b.id = bl.bill_id
       JOIN accounts a ON a.id = bl.account_id AND a.entity_id = b.entity_id
      WHERE b.entity_id = $1 AND bl.bill_id = ANY($2::uuid[])
      GROUP BY bl.bill_id`,
    [entityId, [...new Set(billIds)]]
  );
  for (const r of rows) {
    const total = new Decimal(r.total);
    if (total.isZero()) continue;
    const shares = { taxedOnly: new Decimal(r.taxed).dividedBy(total), exemptOnly: new Decimal(r.exempt).dividedBy(total) };
    if (!shares.taxedOnly.isZero() || !shares.exemptOnly.isZero()) out.set(r.bill_id, shares);
  }
  return out;
}

/** The art. 5o.-C fr. IV and VI grouping codes of a revenue account (see the header). */
export const ART_5C_GROUPING_CODES: readonly string[] = [
  '702.01', '702.02', '702.03', '702.04', '702.05', '702.06', '702.07', '702.08', '702.09', '704.19', '704.20',
];

/** A sale of the month's charged side, as the paper picked it. */
export interface PickedSale {
  invoiceId: string;
  share: PorcionPagada;
  sign: 1 | -1;
  /** Whether the paper split it by its CFDI, and the CFDI's base not subject to VAT (ObjetoImp 01). */
  fromCfdi: boolean;
  notSubject: string;
}

/**
 * The values of art. 5o.-C fr. IV and VI the month's sales carried: the base
 * of each invoice line on a revenue account with one of those grouping codes,
 * in the share of the document the month collected. A line that says exempt
 * is a non-taxed act; one with no VAT on a CFDI sale that has a base not
 * subject to VAT is that base; any other is a taxed act. One statement.
 */
export async function art5cValuesOfSales(
  client: pg.PoolClient,
  entityId: string,
  sales: readonly PickedSale[]
): Promise<{ taxed: Decimal; notTaxed: Decimal }> {
  const out = { taxed: new Decimal(0), notTaxed: new Decimal(0) };
  if (sales.length === 0) return out;
  const { rows } = await client.query<{ invoice_id: string; tax_code: string | null; line_amount: string; tax_amount: string }>(
    `SELECT il.invoice_id::text, il.tax_code, il.line_amount::text, il.tax_amount::text
       FROM invoice_lines il
       JOIN invoices i ON i.id = il.invoice_id
       JOIN accounts a ON a.id = il.revenue_account_id AND a.entity_id = i.entity_id
      WHERE i.entity_id = $1 AND il.invoice_id = ANY($2::uuid[]) AND a.codigo_agrupador_sat = ANY($3::text[])`,
    [entityId, [...new Set(sales.map((s) => s.invoiceId))], [...ART_5C_GROUPING_CODES]]
  );
  for (const sale of sales) {
    for (const line of rows.filter((r) => r.invoice_id === sale.invoiceId)) {
      const base = new Decimal(porcionDelDocumento(line.line_amount, sale.share)).times(sale.sign);
      const exempt = (line.tax_code ?? '').trim().toLowerCase() === 'exento';
      const notSubject = sale.fromCfdi && new Decimal(line.tax_amount).isZero() && new Decimal(sale.notSubject).greaterThan(0);
      if (exempt || notSubject) out.notTaxed = out.notTaxed.plus(base);
      else out.taxed = out.taxed.plus(base);
    }
  }
  return out;
}
