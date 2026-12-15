import Decimal from 'decimal.js';
import type pg from 'pg';
import { query } from '../../database/connection.js';
import { AccountingError } from '../../utils/errors.js';
import { fiscalStratumOf, keepsMexicanBooks, type EntityWithJurisdiction } from '../jurisdiction/jurisdiction.js';
import { minorUnitDecimals } from '../fx/conversion.js';

// ============================================================
// MNE-001-988 (#124) · SALES TAX PAID ON A PURCHASE IS COST
//
// A buyer in the United States recovers none of the sales tax a vendor
// charges: «Treat any sales tax you pay on a service or on the purchase or
// use of property as part of the cost of the service or property» (IRS Pub.
// 334, 2025, «Taxes»; Pub. 551, «Cost Basis»; quoted with their source in
// src/ai/docs/payables.md). So the tax goes into the cost of each line of the
// bill — the expense, the inventory or the asset — and never to a creditable
// account: 1136 had no reader that ever credited it. Not a choice, so no key.
// ============================================================

/**
 * Whether a purchase's tax is part of its cost: an entity of the United
 * States that does not keep Mexican books. One that keeps them (NIF) is
 * seeded with the Mexican chart and IVA, and keeps them here too.
 */
export function purchaseTaxIsCost(e: EntityWithJurisdiction): boolean {
  return fiscalStratumOf(e) === 'US';
}

export interface PurchaseTaxPosture {
  /** Mexican books: IVA on a cash basis (`entityUsesCashBasisIva`). */
  cashBasis: boolean;
  /** United States books: the tax is cost of the lines. */
  taxIsCost: boolean;
}

/** Both answers in one read. A missing row answers neither, as `entityUsesCashBasisIva` does. */
export async function purchaseTaxPostureOf(client: pg.PoolClient, entityId: string): Promise<PurchaseTaxPosture> {
  const { rows } = await client.query<{ incorporation_country: string; accounting_standard: string }>(
    'SELECT incorporation_country, accounting_standard FROM legal_entities WHERE id = $1',
    [entityId]
  );
  const row = rows[0];
  if (!row) return { cashBasis: false, taxIsCost: false };
  return { cashBasis: keepsMexicanBooks(row.incorporation_country, row.accounting_standard), taxIsCost: purchaseTaxIsCost(row) };
}

/**
 * Each line's share of a document's tax, half-up at `decimals`, and the cent
 * the rounding leaves on the line that weighs most (the first of equals), so
 * the shares add up to the tax exactly. MNE-001-1057: a line weighs by its own
 * tax (`lineTaxes`) when the lines state one, so on a bill that mixes taxed
 * and untaxed lines the tax lands on the lines that caused it; only when no
 * line states a tax does a line weigh by its amount. A document whose lines
 * add up to zero or less has no base to carry it: refused.
 */
export function spreadTaxOverLines(
  amounts: Decimal.Value[],
  tax: Decimal.Value,
  decimals: number,
  document: string,
  lineTaxes: Decimal.Value[] = []
): string[] {
  const sum = (list: Decimal.Value[]): Decimal => list.reduce<Decimal>((s, a) => s.plus(a), new Decimal(0));
  const base = sum(amounts);
  if (!base.greaterThan(0)) {
    throw new AccountingError('PURCHASE_TAX_WITHOUT_BASE', {
      key: 'error.PURCHASE_TAX_WITHOUT_BASE',
      params: { document, tax: new Decimal(tax).toFixed(decimals) },
    });
  }
  const byTax = lineTaxes.length === amounts.length && sum(lineTaxes).greaterThan(0);
  const weights = byTax ? lineTaxes : amounts;
  const weight = byTax ? sum(lineTaxes) : base;
  const shares = weights.map((w) => new Decimal(tax).times(w).div(weight).toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP));
  const left = new Decimal(tax).minus(sum(shares));
  const largest = weights.reduce<number>((at, w, i) => (new Decimal(w).greaterThan(weights[at]) ? i : at), 0);
  shares[largest] = shares[largest].plus(left);
  return shares.map((s) => s.toFixed(4));
}

export interface TaxHeldByBill {
  billNumber: string;
  billDate: string;
  account: string;
  held: string;
}

export interface PurchaseTaxCensus {
  /** False on an entity whose purchase tax is not cost: nothing to list. */
  applies: boolean;
  bills: TaxHeldByBill[];
  /** The tax accounts' balance, by code: what the bills hold and whatever else reached them. */
  balances: Array<{ account: string; balance: string; fromBills: string }>;
  /** ONE reclassification, never posted: DR each line's account its share, CR the tax account. */
  draft: Array<{ account: string; name: string; debit: string | null; credit: string | null }>;
}

/**
 * MNE-001-988 · Writes nothing. For an entity whose purchase tax is cost, what
 * each live bill entry left on 1136, or on the account either creditable-VAT
 * role maps to, and the one draft that would move it
 * into the cost of the bill's lines, by the same split `bill approve` uses now.
 * Three reads, each scoped by entity and tenant.
 */
export async function censusPurchaseTaxHeld(ctx: { tenantId: string; entityId: string }): Promise<PurchaseTaxCensus> {
  const entity = await query<{ incorporation_country: string; accounting_standard: string; functional_currency: string }>(
    `SELECT incorporation_country, accounting_standard, functional_currency
       FROM legal_entities WHERE id = $1 AND tenant_id = $2`,
    [ctx.entityId, ctx.tenantId]
  );
  const row = entity.rows[0];
  if (!row || !purchaseTaxIsCost(row)) return { applies: false, bills: [], balances: [], draft: [] };
  const decimals = minorUnitDecimals(row.functional_currency);

  const taxAccounts = `SELECT a.id, a.code, a.name FROM accounts a
     WHERE a.entity_id = $1
       AND (a.code = '1136' OR a.id IN (SELECT ar.account_id FROM account_roles ar
             WHERE ar.entity_id = $1 AND ar.tenant_id = $2 AND ar.qualifier IS NULL
               AND ar.role IN ('iva_acreditable', 'iva_pendiente_acreditar')))`;

  const held = await query<{
    bill_number: string; bill_date: string; code: string; held: string;
    lines: Array<{ account: string; name: string; amount: string; tax: string }>;
  }>(
    `WITH tax AS (${taxAccounts})
     SELECT b.bill_number, b.bill_date::text AS bill_date, t.code,
            SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS held,
            (SELECT json_agg(json_build_object('account', a.code, 'name', a.name, 'amount', bl.line_amount::text,
                                               'tax', bl.tax_amount::text)
                             ORDER BY bl.line_number)
               FROM bill_lines bl JOIN accounts a ON a.id = bl.account_id AND a.entity_id = b.entity_id
              WHERE bl.bill_id = b.id) AS lines
       FROM bills b
       JOIN journal_entries je ON je.id = b.journal_entry_id AND je.entity_id = b.entity_id
                              AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
       JOIN journal_entry_lines l ON l.journal_entry_id = je.id
       JOIN tax t ON t.id = l.account_id
      WHERE b.entity_id = $1
      GROUP BY b.id, b.bill_number, b.bill_date, t.code
     HAVING SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)) <> 0
      ORDER BY b.bill_date, b.bill_number COLLATE "C", t.code COLLATE "C"`,
    [ctx.entityId, ctx.tenantId]
  );

  const balances = await query<{ code: string; name: string; balance: string }>(
    `WITH tax AS (${taxAccounts})
     SELECT t.code, t.name, COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::text AS balance
       FROM tax t
       LEFT JOIN journal_entry_lines l ON l.account_id = t.id
        AND EXISTS (SELECT 1 FROM journal_entries je WHERE je.id = l.journal_entry_id AND je.entity_id = $1 AND je.status = 'posted')
      GROUP BY t.code, t.name
      ORDER BY t.code COLLATE "C"`,
    [ctx.entityId, ctx.tenantId]
  );

  const sum = (list: Decimal.Value[]): Decimal => list.reduce<Decimal>((s, a) => s.plus(a), new Decimal(0));
  const debits = new Map<string, { name: string; amount: Decimal }>();
  for (const b of held.rows) {
    const lines = b.lines ?? [];
    const shares = spreadTaxOverLines(lines.map((l) => l.amount), b.held, decimals, b.bill_number, lines.map((l) => l.tax));
    lines.forEach((l, i) => {
      // MNE-001-1057: a line that caused no tax takes none, and the draft does not name its account for nothing.
      if (new Decimal(shares[i]).isZero()) return;
      const at = debits.get(l.account) ?? { name: l.name, amount: new Decimal(0) };
      debits.set(l.account, { name: at.name, amount: at.amount.plus(shares[i]) });
    });
  }
  const names = new Map(balances.rows.map((r) => [r.code, r.name]));
  const credits = new Map<string, Decimal>();
  for (const b of held.rows) credits.set(b.code, (credits.get(b.code) ?? new Decimal(0)).plus(b.held));

  const money = (d: Decimal.Value): string => new Decimal(d).toFixed(decimals);
  return {
    applies: true,
    bills: held.rows.map((b) => ({ billNumber: b.bill_number, billDate: b.bill_date, account: b.code, held: money(b.held) })),
    balances: balances.rows.map((r) => ({
      account: r.code,
      balance: money(r.balance),
      fromBills: money(sum(held.rows.filter((b) => b.code === r.code).map((b) => b.held))),
    })),
    draft: [
      ...[...debits].sort(([a], [b]) => (a < b ? -1 : 1)).map(([account, d]) => ({ account, name: d.name, debit: money(d.amount), credit: null })),
      ...[...credits].sort(([a], [b]) => (a < b ? -1 : 1)).map(([account, c]) => ({ account, name: names.get(account) ?? '', debit: null, credit: money(c) })),
    ],
  };
}
