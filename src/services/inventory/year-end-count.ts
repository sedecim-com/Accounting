import Decimal from 'decimal.js';
import type pg from 'pg';
import { createDraft, type DraftPayload } from '../../ai/draft-service.js';
import { withTransaction } from '../../database/connection.js';
import type { EntityScope } from '../../database/scope.js';
import type { TranslationKey } from '../../i18n/index.js';
import { NotFoundError, ValidationError, type KeyedText } from '../../utils/errors.js';
import { YEAR_END_PERIOD_NUMBER } from '../accounting/fiscal-calendar-service.js';
import { getPolicy } from '../policy/policy-service.js';
import { queryTrialBalanceRows } from '../reporting/report-service.js';
import {
  YEAR_END_COUNT_PRODUCER,
  assertNoItemMovements,
  balanceAt,
  yearEndCountReference,
  type YearEndCountCalculation,
} from './year-end-count-link.js';

// ============================================================
// THE INVENTORY COUNTED AT YEAR END, PROPOSED AS A DRAFT — MNE-001-884
// (#1464)
//
// For an entity that does not keep its inventory by item, no sale posts its
// cost: under `perpetuos` the year's purchases stay in the inventory account
// and the cost of sales is 0.00; under `periodico` and `directo` they are all
// cost, although goods are left. NIF C-4, as the registry manual summarises
// it, charges cost of sales and credits the inventory for what is sold. The
// count at year end gives that cost as a whole: opening inventory plus
// purchases less what is left.
//
// So the inventory account (role `inventario`) goes to the counted total
// against cost of sales (role `costo_ventas`), by one rule under every
// inventory method:
//
//   · count BELOW the books: Dr cost of sales · Cr inventory;
//   · count ABOVE the books: Dr inventory · Cr cost of sales. It is the
//     ordinary case when purchases are booked to cost. Under `perpetuos` it
//     means goods whose purchase the inventory does not hold, and when the
//     year's cost would end below zero there is no such purchase in cost
//     either: each is said in a finding, for the person who reviews it;
//   · count EQUAL to the books: nothing is proposed.
//
// The result is ONE DRAFT for `mnemosine review`, never an entry. Approved,
// it posts into period 13 (year-end-count-link.ts). Never twice: while a
// draft waits, the same count over the same books finds it and anything else
// is refused naming it; once posted, the books are at the count.
//
// NOT HERE: items, layers, a cost formula or the monthly cost (the engine of
// #1464), net realizable value, the VAT of missing goods and the cost of
// goods sold for the income tax.
// ============================================================

export const INVENTORY_PERIOD_END_KEY = 'inventory_period_end_method';
const NO_ADJUSTMENT = 'no_adjustment';
const ROLE_INVENTORY = 'inventario';
const ROLE_COST = 'costo_ventas';

export interface YearEndCountProposal {
  outcome: 'proposed' | 'exists' | 'nothing_to_propose' | 'dry_run';
  calculation: YearEndCountCalculation;
  draft: { id: string; status: string } | null;
  findings: Array<{ code: string; text: KeyedText }>;
}

const refuse = (key: TranslationKey, params?: Record<string, string | number>): ValidationError =>
  new ValidationError({ key, params });

/** What takes the inventory account from its books to the count, at the cent. */
export function yearEndAdjustment(counted: Decimal.Value, books: Decimal.Value): Decimal {
  return new Decimal(counted).minus(books).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/** What a person should look at before approving. */
export function yearEndCountFindings(c: YearEndCountCalculation, inventoryMethod: string): YearEndCountProposal['findings'] {
  const findings: YearEndCountProposal['findings'] = [];
  if (inventoryMethod === 'perpetuos' && new Decimal(c.adjustment).gt(0)) {
    findings.push({
      code: 'INVENTORY-YEAR-END-ABOVE-BOOKS',
      text: { key: 'annual.inventory.finding.above_books', params: { counted: c.figures.counted, account: c.inventory_account, books: c.books } },
    });
  }
  if (new Decimal(c.cost_after).lt(0)) {
    findings.push({
      code: 'INVENTORY-YEAR-END-NEGATIVE-COST',
      text: { key: 'annual.inventory.finding.negative_cost', params: { account: c.cost_account, cost: c.cost_after } },
    });
  }
  return findings;
}

/**
 * Proposes the year-end adjustment to the counted inventory as a draft for
 * review. `counted` is a two-decimal string at cost. The reads are bounded by
 * the entity and its tenant, and none is per row.
 */
export async function proposeYearEndCount(
  scope: EntityScope,
  input: { year: number; counted: string; source: string; dryRun?: boolean }
): Promise<YearEndCountProposal> {
  const { tenantId, entityId } = scope;
  const { year, counted, source } = input;
  const reference = yearEndCountReference(year);

  return withTransaction(async (client: pg.PoolClient) => {
    // Two requests of the same year wait for each other instead of both drafting.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${reference}:${entityId}`]);
    const { rows: [entity] } = await client.query<{ since: string | null; until: string | null }>(
      `SELECT to_char(fy.start_date, 'YYYY-MM-DD') AS since, to_char(fp.end_date, 'YYYY-MM-DD') AS until
         FROM legal_entities le
         LEFT JOIN fiscal_years fy ON fy.entity_id = le.id AND fy.year_number = $3
         LEFT JOIN fiscal_periods fp ON fp.fiscal_year_id = fy.id AND fp.entity_id = le.id AND fp.period_number = $4
                                    AND fp.status NOT IN ('hard_close', 'locked')
        WHERE le.id = $1 AND le.tenant_id = $2`,
      [entityId, tenantId, year, YEAR_END_PERIOD_NUMBER]
    );
    if (!entity) throw new NotFoundError('Legal entity', entityId);
    if ((await getPolicy(scope, INVENTORY_PERIOD_END_KEY, client)).value === NO_ADJUSTMENT) {
      throw refuse('error.VALIDATION_ERROR.inventory_year_end.no_adjustment', { year });
    }
    await assertNoItemMovements(client, scope);
    if (!entity.since || !entity.until) throw refuse('error.VALIDATION_ERROR.inventory_year_end.no_adjustment_period', { year });

    const { rows: roleRows } = await client.query<{ role: string; account_id: string; code: string }>(
      `SELECT r.role, r.account_id, a.code
         FROM account_roles r JOIN accounts a ON a.id = r.account_id AND a.entity_id = r.entity_id
        WHERE r.entity_id = $1 AND r.tenant_id = $2 AND r.role = ANY($3) AND r.qualifier IS NULL`,
      [entityId, tenantId, [ROLE_INVENTORY, ROLE_COST]]
    );
    const roles = new Map(roleRows.map((r) => [r.role, r]));
    const inventory = roles.get(ROLE_INVENTORY);
    const cost = roles.get(ROLE_COST);
    if (!inventory || !cost) {
      const missing = [ROLE_INVENTORY, ROLE_COST].filter((r) => !roles.has(r));
      throw refuse('error.VALIDATION_ERROR.inventory_year_end.roles_missing', { roles: missing.join(', ') });
    }

    const books = await balanceAt(client, entityId, inventory.account_id, entity.until);
    const charged = (await queryTrialBalanceRows(
      entityId, { sinceDate: entity.since, untilDate: entity.until, excludeClosingEntries: true }, client
    )).find((b) => b.account_id === cost.account_id);
    const costBefore = new Decimal(charged?.debit_total ?? 0).minus(charged?.credit_total ?? 0);
    const adjustment = yearEndAdjustment(counted, books);
    const calculation: YearEndCountCalculation = {
      year, figures: { counted, source },
      inventory_account: inventory.code, books: books.toFixed(2), adjustment: adjustment.toFixed(2),
      cost_account: cost.code, cost_before: costBefore.toFixed(2), cost_after: costBefore.minus(adjustment).toFixed(2),
    };
    const findings = yearEndCountFindings(calculation, (await getPolicy(scope, 'lleva_inventarios', client)).value);

    // This engine's own draft, by producer and reference: never by a line's text.
    const { rows: [pending] } = await client.query<{ id: string; metadata: YearEndCountCalculation | null }>(
      `SELECT id, payload->'calculation_metadata' AS metadata FROM ai_drafts
        WHERE tenant_id = $1 AND entity_id = $2 AND ai_model = $3 AND payload->>'reference' = $4
          AND status = 'pending_review'
        ORDER BY created_at DESC LIMIT 1`,
      [tenantId, entityId, YEAR_END_COUNT_PRODUCER, reference]
    );
    if (pending) {
      const held = pending.metadata;
      if (held?.figures.counted !== counted || held.books !== calculation.books || held.inventory_account !== inventory.code) {
        throw refuse('error.VALIDATION_ERROR.inventory_year_end.other_figures_pending', {
          draft: pending.id, year, held_count: held?.figures.counted ?? '?', held_books: held?.books ?? '?',
          account: inventory.code, books: calculation.books,
        });
      }
      return { outcome: 'exists', calculation: held, draft: { id: pending.id, status: 'pending_review' }, findings };
    }
    if (adjustment.isZero()) return { outcome: 'nothing_to_propose', calculation, draft: null, findings };
    if (input.dryRun) return { outcome: 'dry_run', calculation, draft: null, findings };

    const amount = adjustment.abs().toNumber();
    const [debit, credit] = adjustment.isPositive() ? [inventory, cost] : [cost, inventory];
    const description = `Inventory counted at the end of ${year}: ${inventory.code} to ${counted}`;
    const payload: DraftPayload & { calculation_metadata: YearEndCountCalculation } = {
      entry_date: entity.until,
      description,
      reference,
      lines: [
        { account_code: debit.code, debit: amount, description },
        { account_code: credit.code, credit: amount, description },
      ],
      calculation_metadata: calculation,
    };
    const draft = await createDraft(
      scope,
      {
        payload,
        // The count is a person's and the rest is arithmetic over the books: nothing here is a guess.
        confidence: 1,
        reasoning:
          `The inventory counted at the end of ${year} is ${counted}, at cost, and ${inventory.code} holds ${calculation.books}: ` +
          `this draft books ${calculation.adjustment} on ${inventory.code} against ${cost.code}. The cost of sales of the year goes from ` +
          `${calculation.cost_before} to ${calculation.cost_after}. NIF C-4, as nif-registro.md summarises it, takes to cost of sales what left ` +
          'the inventory; no sale posted it. Goods that are missing are inside that cost: the VAT (IVA) they may cause is not computed here. ' +
          'Net realizable value and the cost of goods sold for the income tax are not in this draft either. ' +
          `It is refused at approval if ${inventory.code} changes before then. Source of the count: ${source}`,
        model: YEAR_END_COUNT_PRODUCER,
        userRequest: source,
      },
      client
    );
    return { outcome: 'proposed', calculation, draft: { id: draft.id, status: 'pending_review' }, findings };
  });
}
