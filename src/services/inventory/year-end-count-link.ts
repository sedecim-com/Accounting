import Decimal from 'decimal.js';
import type pg from 'pg';
import { query } from '../../database/connection.js';
import type { EntityScope } from '../../database/scope.js';
import { ConflictError, ValidationError } from '../../utils/errors.js';
import { YEAR_END_PERIOD_NUMBER } from '../accounting/fiscal-calendar-service.js';
import { queryAccumulatedBalances, queryTrialBalanceRows } from '../reporting/report-service.js';

// ============================================================
// THE YEAR-END COUNT DRAFT, ITS APPROVAL AND THE CLOSE BOX — MNE-001-884
// (#1464)
//
// `annual inventory close` (year-end-count.ts) leaves a draft that takes the
// inventory account to the counted total. What the proposal, `draft-service`
// and the close checklist must agree on lives here, so none of them imports
// the service that imports it (the income-tax-provision-link.ts pattern).
//
// THE BORDER WITH THE COST ENGINE. The inventory cost engine of #1464 keeps
// the inventory by item (`inventory_movements`). One total cannot be posted
// against an item subledger, so once an item of the entity has a movement
// this draft is refused, at the proposal and at the approval, and the count
// is taken item by item with `inventory count record`.
// ============================================================

type Scope = Pick<EntityScope, 'tenantId' | 'entityId'>;

/** What `ai_drafts.ai_model` says produced the draft. The agent cannot set it. */
export const YEAR_END_COUNT_PRODUCER = 'mnemosine/inventory-year-end';

/** The reference that ties the draft, and its entry, to the year. Persisted: never rename it. */
export const yearEndCountReference = (year: number | string): string => `inventory-year-end:${year}`;

const REFERENCE_RE = /^inventory-year-end:(\d{4})$/;

/** What the draft stores beside its lines, in `calculation_metadata`. Amounts are two-decimal strings. */
export interface YearEndCountCalculation {
  year: number;
  /** The count and where it was read: the count sheet. */
  figures: { counted: string; source: string };
  /** The inventory account by its role, and its balance at year end before the draft. */
  inventory_account: string;
  books: string;
  /** counted − books: below zero, goods sold or missing leave the inventory. */
  adjustment: string;
  /** The cost of sales account by its role, and the year's charge before and after the draft. */
  cost_account: string;
  cost_before: string;
  cost_after: string;
}

/** Refuses when an item of the entity has a movement: the cost engine keeps that inventory by item. */
export async function assertNoItemMovements(client: pg.PoolClient, scope: Scope): Promise<void> {
  const { rows } = await client.query<{ code: string }>(
    `SELECT i.item_code AS code FROM inventory_movements m JOIN inventory_items i ON i.id = m.item_id AND i.entity_id = m.entity_id
      WHERE m.entity_id = $1 AND m.tenant_id = $2 LIMIT 1`,
    [scope.entityId, scope.tenantId]
  );
  if (rows[0]) throw new ConflictError({ key: 'error.RESOURCE_ALREADY_EXISTS.inventory_year_end.kept_by_item', params: { item: rows[0].code } });
}

/** An account's balance at the end of `date`, debit-positive, every posted entry counted. */
export async function balanceAt(client: pg.PoolClient, entityId: string, accountId: string, date: string): Promise<Decimal> {
  const [row] = await queryAccumulatedBalances(entityId, { date, inclusive: true }, { accountId, ignoreClosingPolicy: true, client });
  return new Decimal(row?.balance ?? 0);
}

/**
 * Called by draft-service when a person approves a draft: undefined, with no
 * query, for any draft that is not a year-end count. For one, the period 13
 * its entry posts into, once the approval still leaves the inventory account
 * at the count. It would not when an entry touched the account after the
 * draft, or when a correction changed its amount; both are refused and the
 * approval rolls back. The cost side of a correction may move. Producer,
 * reference and figures are read from the STORED draft.
 */
export async function yearEndCountPeriodOfDraft(
  client: pg.PoolClient,
  scope: Scope,
  draft: { ai_model: string; payload: { reference?: string } },
  approved: { lines: ReadonlyArray<{ account_code: string; debit?: number | null; credit?: number | null }> }
): Promise<string | undefined> {
  if (draft.ai_model !== YEAR_END_COUNT_PRODUCER) return undefined;
  const year = Number(REFERENCE_RE.exec(draft.payload.reference ?? '')?.[1]);
  const stored = (draft.payload as { calculation_metadata?: YearEndCountCalculation }).calculation_metadata;
  const { rows: [found] } = await client.query<{ period_id: string; end_date: string; account_id: string }>(
    `SELECT fp.id AS period_id, to_char(fp.end_date, 'YYYY-MM-DD') AS end_date, a.id AS account_id
       FROM fiscal_years fy
       JOIN legal_entities le ON le.id = fy.entity_id AND le.tenant_id = $2
       JOIN fiscal_periods fp ON fp.fiscal_year_id = fy.id AND fp.entity_id = fy.entity_id AND fp.period_number = $4
       JOIN accounts a ON a.entity_id = fy.entity_id AND a.code = $5
      WHERE fy.entity_id = $1 AND fy.year_number = $3`,
    [scope.entityId, scope.tenantId, year || 0, YEAR_END_PERIOD_NUMBER, stored?.inventory_account ?? '']
  );
  if (!found || !stored) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.inventory_year_end.no_adjustment_period', params: { year: year || '?' } });
  }
  await assertNoItemMovements(client, scope);
  const after = approved.lines
    .filter((l) => l.account_code === stored.inventory_account)
    .reduce((s, l) => s.plus(l.debit ?? 0).minus(l.credit ?? 0), await balanceAt(client, scope.entityId, found.account_id, found.end_date));
  // Below a cent: a balance may carry four decimals and the draft carries two.
  if (after.minus(stored.figures.counted).abs().gte('0.01')) {
    throw new ConflictError({
      key: 'error.RESOURCE_ALREADY_EXISTS.inventory_year_end.not_the_count',
      params: { account: stored.inventory_account, after: after.toFixed(2), counted: stored.figures.counted, year },
    });
  }
  return found.period_id;
}

/** The inventory account with purchases in the year and nothing out of it. */
export interface InventoryWithoutOutflow {
  account: string;
  /** The year's debits, two decimals. */
  debits: string;
}

/**
 * What the box `inventory-outflow-recorded` reads: the account that plays the
 * inventory role, when the fiscal year of `periodId` charged it and credited
 * nothing, so no cost of what was sold left it. A reversed entry and its
 * mirror count on neither side: a purchase voided is no sale. Null when it
 * had a credit or no charge, when no account plays the role, and when an
 * approved year-end count of the year stands: a count that adds to the
 * inventory (purchases booked to cost) is itself a charge, and the account is
 * already at the count.
 */
export async function inventoryWithoutOutflow(
  scope: Scope,
  periodId: string,
  client?: pg.PoolClient
): Promise<InventoryWithoutOutflow | null> {
  const sql =
    `SELECT a.id, to_char(fy.start_date, 'YYYY-MM-DD') AS since, to_char(fy.end_date, 'YYYY-MM-DD') AS until,
            EXISTS (SELECT 1 FROM ai_drafts d
                      JOIN journal_entries je ON je.id = d.journal_entry_id AND je.entity_id = d.entity_id
                     WHERE d.entity_id = $1 AND d.tenant_id = $2 AND d.ai_model = $4
                       AND d.payload->>'reference' = $5::text || fy.year_number::text
                       AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL) AS counted
       FROM fiscal_periods fp
       JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id AND fy.entity_id = fp.entity_id
       JOIN account_roles r ON r.entity_id = fp.entity_id AND r.tenant_id = $2 AND r.role = 'inventario' AND r.qualifier IS NULL
       JOIN accounts a ON a.id = r.account_id AND a.entity_id = r.entity_id
      WHERE fp.id = $3 AND fp.entity_id = $1`;
  const params = [scope.entityId, scope.tenantId, periodId, YEAR_END_COUNT_PRODUCER, yearEndCountReference('')];
  type Row = { id: string; since: string; until: string; counted: boolean };
  const { rows: [row] } = client ? await client.query<Row>(sql, params) : await query<Row>(sql, params);
  if (!row || row.counted) return null;
  const activity = (await queryTrialBalanceRows(
    scope.entityId, { sinceDate: row.since, untilDate: row.until, ignoreClosingPolicy: true, excludeReversedPairs: true }, client
  )).find((b) => b.account_id === row.id);
  if (!activity || !new Decimal(activity.debit_total).gt(0) || !new Decimal(activity.credit_total).isZero()) return null;
  return { account: activity.account_code, debits: new Decimal(activity.debit_total).toFixed(2) };
}
