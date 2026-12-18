import type pg from 'pg';
import { query } from '../../database/connection.js';
import { AccountingError } from '../../utils/errors.js';
import { getPolicy, type PolicyContext } from '../policy/policy-service.js';
import { jurisdictionOf, type AccountingStandard } from '../jurisdiction/jurisdiction.js';

// ============================================================
// MNE-001-1204 (#1464, part 3 of 14) · THE COST FORMULA OF AN ITEM
//
// Which formula an interchangeable item is costed by is the firm's: NIF C-4,
// as the registry manual of this system summarises it (its section on C-4),
// accepts identified cost, average and FIFO and does not permit LIFO; IAS 2,
// as the IFRS manual carries it (the IAS 2 section of the manual of
// non-financial assets), admits FIFO or weighted average for interchangeable
// items and prohibits LIFO. So the panel key `inventory_cost_formula` offers
// the two formulas and LIFO is refused BY KEY wherever it could get in: the answer
// (`resolvePolicy`), a value already stored (this reader) and the CHECK of
// migration 377. On US GAAP books the refusal names release 1.2, where the
// United States work brings it.
//
// The reader is called once for each `inventory item create`, which fixes the
// item's formula when it is born (plan v2 of #1464, §6, PR 3).
// ============================================================

export const INVENTORY_COST_FORMULA_KEY = 'inventory_cost_formula';

/** The formulas the panel offers, the default first. */
export const INVENTORY_COST_FORMULAS = ['weighted_average', 'fifo'] as const;
export type InventoryFormula = (typeof INVENTORY_COST_FORMULAS)[number];

/** The refusal of LIFO, in the words of the books it was asked on. */
export function lifoRefusal(books: AccountingStandard): AccountingError {
  return new AccountingError('INVENTORY_LIFO_NOT_ADMITTED', {
    key: books === 'us_gaap' ? 'error.INVENTORY_LIFO_NOT_ADMITTED.us_gaap' : 'error.INVENTORY_LIFO_NOT_ADMITTED.nif_ias',
    params: { books },
  });
}

/**
 * The answer as a formula, or its refusal: LIFO (UEPS in Spanish) by key, any
 * other value outside the panel's options as unknown. Never a fallback: a
 * misspelt formula would cost every sale of the item by another one.
 */
export function assertInventoryCostFormula(value: string, books: AccountingStandard): InventoryFormula {
  const answer = value.trim().toLowerCase();
  if (answer === 'lifo' || answer === 'ueps') throw lifoRefusal(books);
  if (!(INVENTORY_COST_FORMULAS as readonly string[]).includes(value)) {
    throw new AccountingError('INVENTORY_COST_FORMULA_UNKNOWN', {
      key: 'error.INVENTORY_COST_FORMULA_UNKNOWN',
      params: { value, options: INVENTORY_COST_FORMULAS.join(', ') },
    });
  }
  return value as InventoryFormula;
}

/**
 * The books an answer is given for. An entity's are its own; a tenant answer
 * governs every entity of the tenant (of the jurisdiction it names), so it
 * reads as US GAAP only when every one of them keeps US GAAP books.
 */
export async function booksOfScope(ctx: PolicyContext, client?: pg.PoolClient): Promise<AccountingStandard> {
  const sql =
    `SELECT incorporation_country, accounting_standard FROM legal_entities
      WHERE tenant_id = $1 AND ($2::uuid IS NULL OR id = $2::uuid) AND ($2::uuid IS NOT NULL OR is_active)`;
  const params = [ctx.tenantId, ctx.entityId ?? null];
  const books = (client ? await client.query<EntityBooks>(sql, params) : await query<EntityBooks>(sql, params)).rows
    .map((e) => jurisdictionOf(e))
    .filter((j) => ctx.entityId || !ctx.jurisdiction || j.fiscal === ctx.jurisdiction)
    .map((j) => j.books);
  for (const only of ['us_gaap', 'ifrs'] as const) {
    if (books.length > 0 && books.every((b) => b === only)) return only;
  }
  return 'mx_nif';
}

interface EntityBooks {
  incorporation_country: string | null;
  accounting_standard: string | null;
}

/** The formula in force for an entity, read once for each item it creates. */
export async function readInventoryCostFormula(
  ctx: PolicyContext & { entityId: string },
  books: AccountingStandard,
  client?: pg.PoolClient
): Promise<InventoryFormula> {
  const answer = await getPolicy(ctx, INVENTORY_COST_FORMULA_KEY, client);
  return assertInventoryCostFormula(answer.value, books);
}
