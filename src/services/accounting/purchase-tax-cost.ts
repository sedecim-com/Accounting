import Decimal from 'decimal.js';
import type pg from 'pg';
import { AccountingError } from '../../utils/errors.js';
import { jurisdictionOf, keepsMexicanBooks, type EntityWithJurisdiction } from '../jurisdiction/jurisdiction.js';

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
  return jurisdictionOf(e).fiscal === 'US' && !keepsMexicanBooks(e.incorporation_country, e.accounting_standard);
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
 * Each line's share of a document's tax: proportional to the line's amount,
 * half-up at `decimals`, and the cent the rounding leaves on the largest line
 * (the first of equals), so the shares add up to the tax exactly. A document
 * whose lines add up to zero or less has no base to carry it: refused.
 */
export function spreadTaxOverLines(amounts: Decimal.Value[], tax: Decimal.Value, decimals: number, document: string): string[] {
  const base = amounts.reduce<Decimal>((s, a) => s.plus(a), new Decimal(0));
  if (!base.greaterThan(0)) {
    throw new AccountingError('PURCHASE_TAX_WITHOUT_BASE', {
      key: 'error.PURCHASE_TAX_WITHOUT_BASE',
      params: { document, tax: new Decimal(tax).toFixed(decimals) },
    });
  }
  const shares = amounts.map((a) => new Decimal(tax).times(a).div(base).toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP));
  const left = new Decimal(tax).minus(shares.reduce<Decimal>((s, a) => s.plus(a), new Decimal(0)));
  const largest = amounts.reduce<number>((at, a, i) => (new Decimal(a).greaterThan(amounts[at]) ? i : at), 0);
  shares[largest] = shares[largest].plus(left);
  return shares.map((s) => s.toFixed(4));
}
