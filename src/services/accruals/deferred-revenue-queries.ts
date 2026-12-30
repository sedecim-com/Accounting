import type pg from 'pg';
import Decimal from 'decimal.js';
import { query } from '../../database/connection.js';
import { inReadOnlySnapshot } from '../../database/read-snapshot.js';
import { queryEntryMovementsOnAccount } from '../reporting/report-service.js';
import {
  DEVENGADO_VIGENTE,
  ROLES_OF_KIND,
  inquilinoDeLaEntidad,
  respaldoDisponible,
  type PrepaidExpenseRow,
} from './prepaid-service.js';
import { MINOR_UNIT, SMALLEST_POSTABLE } from './amortization-math.js';
import { cancelsSchedule } from './schedule-cancellation-link.js';

// ============================================================
// MNE-001-852 (#1320) · DEFERRED REVENUE, READ: ITS SCHEDULES AND ITS GAP
//
// Two readers, `readDeferredRevenue` for both at once, and nothing else, so the
// terminal and the agent's tool read the same figures and neither reaches a
// writer through here:
//
//   listDeferredRevenueSchedules — every schedule of the entity with its
//     status. Not `anticiposActivos`, which keeps the active ones: a person
//     asks for a cancelled or finished contract too.
//   deferredRevenueGap — what the ledger credits to the contract liability
//     (2158) that no schedule will take to revenue (NIF D-1), and the entries
//     it came in on.
//
// THE TOTAL AND THE LIST ANSWER TWO QUESTIONS. The total is the balance of the
// account less what its schedules still have to recognize, the same figure
// that lets `deferred-revenue create` adopt a credit. The list names, entry by
// entry, the credit no schedule claims. A schedule registered with no source
// entry, or a debit posted by hand, lowers the total and no entry of the list:
// when they differ the reader says so (`listed`), and with no gap in the total
// the list is empty, whatever the entries say.
//
// ONE SNAPSHOT. A month posts between two statements of a reader: the balance
// from before it and the remainder from after it make a gap that never was. The
// balance, the remainder and the entries are read in one transaction that sees
// one moment of the ledger.
// ============================================================

export interface DeferredRevenueSchedule
  extends Pick<
    PrepaidExpenseRow,
    | 'id' | 'description' | 'reference' | 'status' | 'total_amount' | 'coverage_start_date' | 'coverage_end_date'
    | 'amortization_convention' | 'origin' | 'source_journal_entry_id'
  > {
  /** What its months took to revenue, read from the ledger, as `status` is: the stored one waits for the next run. */
  recognized: string;
  /** What it still has to take: zero once cancelled, since the cancellation's entry took the rest out. */
  liability_left: string;
}

export async function listDeferredRevenueSchedules(entityId: string, client?: pg.PoolClient): Promise<DeferredRevenueSchedule[]> {
  const sql =
    `SELECT pe.id, pe.description, pe.reference, pe.total_amount,
            -- The rule of the run (amortization-run.ts): done when not a cent is left to post. A month taken back opens it again.
            CASE WHEN pe.status = 'cancelled' THEN 'cancelled'
                 WHEN pe.total_amount - ${DEVENGADO_VIGENTE} < $2::numeric THEN 'fully_amortized'
                 ELSE 'active' END AS status,
            pe.coverage_start_date, pe.coverage_end_date, pe.amortization_convention,
            pe.origin, pe.source_journal_entry_id,
            ${DEVENGADO_VIGENTE}::numeric(19,4)::text AS recognized,
            (CASE WHEN pe.status = 'cancelled' THEN 0
                  ELSE pe.total_amount - ${DEVENGADO_VIGENTE} END)::numeric(19,4)::text AS liability_left
       FROM prepaid_expenses pe
      WHERE pe.entity_id = $1 AND pe.kind = 'deferred_revenue'
      ORDER BY pe.coverage_start_date ASC, pe.created_at ASC, pe.id ASC`;
  const params = [entityId, SMALLEST_POSTABLE];
  const r = await (client ? client.query<DeferredRevenueSchedule>(sql, params) : query<DeferredRevenueSchedule>(sql, params));
  return r.rows;
}

export interface UnscheduledEntry {
  journal_entry_id: string;
  entry_number: string;
  entry_date: Date;
  description: string | null;
  /** The entry's net credit on the contract liability. */
  credited: string;
  /** The totals of the schedules that name it as their source, cancelled ones included. */
  scheduled: string;
  unscheduled: string;
}

export interface DeferredRevenueGap {
  /** The posted credit balance of the contract liability. */
  ledger: string;
  /** What its schedules still have to recognize. */
  scheduled: string;
  /** `ledger` less `scheduled`; below zero when the schedules ask for more than the account holds. */
  gap: string;
  hasGap: boolean;
  /** Σ `unscheduled` of `entries`. */
  listed: string;
  entries: UnscheduledEntry[];
}

/** What a schedule can take of a credit: whole cents and never one more than it holds (a schedule at four decimals leaves 59.9960 of 100). */
const downToTheCent = (amount: Decimal.Value): Decimal => new Decimal(amount).toDecimalPlaces(MINOR_UNIT, Decimal.ROUND_DOWN);
export const centsWithoutSchedule = (amount: Decimal.Value): string => downToTheCent(amount).toFixed(MINOR_UNIT);

/**
 * The gap of the entity, or null when no account is mapped to the role of the
 * contract liability: there is no balance to read. Only that role is asked
 * for, since a read runs no schedule and needs no revenue account.
 */
export async function deferredRevenueGap(entityId: string): Promise<DeferredRevenueGap | null> {
  return inReadOnlySnapshot(await inquilinoDeLaEntidad(entityId), (client) => gapIn(client, entityId));
}

/** The schedules and the gap of one moment: a schedule registered between the two would be in neither. */
export async function readDeferredRevenue(
  entityId: string
): Promise<{ schedules: DeferredRevenueSchedule[]; gap: DeferredRevenueGap | null }> {
  return inReadOnlySnapshot(await inquilinoDeLaEntidad(entityId), async (client) => ({
    schedules: await listDeferredRevenueSchedules(entityId, client),
    gap: await gapIn(client, entityId),
  }));
}

async function gapIn(client: pg.PoolClient, entityId: string): Promise<DeferredRevenueGap | null> {
  const mapped = await client.query<{ account_id: string }>(
    'SELECT account_id FROM account_roles WHERE entity_id = $1 AND role = $2 AND qualifier IS NULL',
    [entityId, ROLES_OF_KIND.deferred_revenue[0]]
  );
  const accountId = mapped.rows[0]?.account_id;
  if (accountId === undefined) return null;
  const backing = await respaldoDisponible(entityId, accountId, client, 'deferred_revenue');
  const gap = new Decimal(backing.disponible);
  const hasGap = downToTheCent(gap).greaterThan(0);
  const found = hasGap ? await unscheduledEntries(client, entityId, accountId) : [];
  return {
    ledger: backing.saldoPosteado,
    scheduled: backing.yaAdoptado,
    gap: gap.toFixed(4),
    hasGap,
    listed: found.reduce((sum, e) => sum.plus(e.unscheduled), new Decimal(0)).toFixed(4),
    entries: found,
  };
}

interface CreditFacts {
  id: string;
  /** Whether its chain of reversals starts at a credit, which the entry is or gives back. */
  restores: boolean;
  /** The totals of the schedules that name an entry of the chain as their source, cancelled ones included. */
  scheduled: string;
  /** Set when the chain starts at the approved cancellation of a schedule of this account. */
  of_cancellation: boolean;
  /** Set when the chain starts at a month of a cancelled schedule: the schedule, and what neither its live months nor its cancellation took. */
  cancelled_schedule: string | null;
  left_by_schedule: string | null;
}

/**
 * Per entry, its net credit less the schedules that name it. An entry reversed
 * left nothing. A mirror is judged by the entry its chain starts at:
 *
 *   a credit         — the reversal of its reversal puts it back, once, with the
 *                      schedules that name either of the two;
 *   a cancellation   — its mirror puts back what no schedule will take;
 *   a month that ran — its schedule takes it again, unless it was cancelled. Of a
 *                      cancelled one the months taken back AFTER the cancellation
 *                      stay on the liability: the cancellation already took out
 *                      the ones taken back before it. What they add up to is known
 *                      (`left_by_schedule`) and it goes to the newest mirrors;
 *   any other debit  — its mirror only undoes a mistake.
 */
async function unscheduledEntries(client: pg.PoolClient, entityId: string, accountId: string): Promise<UnscheduledEntry[]> {
  const credits = await queryEntryMovementsOnAccount(entityId, accountId, { netCreditsOnly: true, order: 'oldest', client });
  if (credits.length === 0) return [];
  const facts = await client.query<CreditFacts>(
    `WITH RECURSIVE chain AS (
       SELECT je.id, je.id AS link, je.reverses_entry_id AS previous, 0 AS depth
         FROM journal_entries je
        WHERE je.entity_id = $1 AND je.id = ANY($3::uuid[]) AND je.reversed_by_entry_id IS NULL
       UNION ALL
       SELECT c.id, o.id, o.reverses_entry_id, c.depth + 1
         FROM chain c JOIN journal_entries o ON o.id = c.previous AND o.entity_id = $1
     ), origin AS (
       SELECT DISTINCT ON (id) id, link AS root_id, depth % 2 = 0 AS restores FROM chain ORDER BY id, depth DESC
     )
     SELECT je.id, origin.restores,
            NOT origin.restores AND EXISTS (
              SELECT 1 FROM prepaid_expenses pe
               WHERE pe.entity_id = $1 AND pe.kind = 'deferred_revenue' AND pe.prepaid_account_id = $2 AND pe.status = 'cancelled'
                 AND ${cancelsSchedule('root', 'pe')}) AS of_cancellation,
            COALESCE((SELECT SUM(pe.total_amount) FROM prepaid_expenses pe
                       WHERE pe.source_journal_entry_id IN (SELECT c.link FROM chain c WHERE c.id = je.id)
                         AND pe.entity_id = $1 AND pe.kind = 'deferred_revenue' AND pe.prepaid_account_id = $2), 0)::text AS scheduled,
            ended.id AS cancelled_schedule, ended.left_by_schedule
       FROM origin
       JOIN journal_entries je ON je.id = origin.id AND je.entity_id = $1
       JOIN journal_entries root ON root.id = origin.root_id AND root.entity_id = $1
       LEFT JOIN LATERAL (
              SELECT pe.id, (pe.total_amount - ${DEVENGADO_VIGENTE} - COALESCE((
                              SELECT SUM(l.debit_amount) FROM journal_entries x JOIN journal_entry_lines l ON l.journal_entry_id = x.id
                               WHERE x.entity_id = $1 AND x.status = 'posted' AND l.account_id = $2
                                 AND ${cancelsSchedule('x', 'pe')}), 0))::text AS left_by_schedule
                FROM prepaid_amortization_schedules m
                JOIN prepaid_expenses pe ON pe.id = m.prepaid_expense_id AND pe.entity_id = m.entity_id
               WHERE NOT origin.restores AND m.entity_id = $1 AND m.journal_entry_id = root.id
                 AND pe.status = 'cancelled' AND pe.kind = 'deferred_revenue' AND pe.prepaid_account_id = $2) ended ON true
      ORDER BY je.created_at DESC, je.id`,
    [entityId, accountId, credits.map((c) => c.journal_entry_id)]
  );
  const creditOf = new Map(credits.map((c) => [c.journal_entry_id, c]));
  const leftOf = new Map<string, Decimal>();
  const found = facts.rows.flatMap((f) => {
    const c = creditOf.get(f.id);
    if (!c) return [];
    const credited = new Decimal(c.amount).negated();
    let left = f.restores || f.of_cancellation ? credited : new Decimal(0);
    if (f.cancelled_schedule !== null) {
      const ofSchedule = leftOf.get(f.cancelled_schedule) ?? new Decimal(f.left_by_schedule ?? 0);
      left = Decimal.max(Decimal.min(credited, ofSchedule), 0);
      leftOf.set(f.cancelled_schedule, ofSchedule.minus(left));
    }
    const unscheduled = left.minus(f.scheduled);
    if (!downToTheCent(unscheduled).greaterThan(0)) return [];
    return [{
      journal_entry_id: c.journal_entry_id,
      entry_number: c.entry_number,
      entry_date: c.entry_date,
      description: c.description,
      credited: credited.toFixed(4),
      scheduled: new Decimal(f.scheduled).toFixed(4),
      unscheduled: unscheduled.toFixed(4),
    }];
  });
  // By code point, whatever the collation of the database: `F-20` goes before `F05`.
  return found.sort((a, b) => a.entry_date.getTime() - b.entry_date.getTime() || (a.entry_number < b.entry_number ? -1 : 1));
}

/**
 * The command a person runs to give an entry of the gap its schedule. The
 * dates and the description are left to fill in: the service window is in the
 * contract, not in the ledger, and the entry's own text is a third party's.
 * Never more than the gap, which is all `deferred-revenue create` accepts, nor
 * than the entry has left.
 */
export function scheduleCommandFor(entry: UnscheduledEntry, gap: string): string {
  const amount = centsWithoutSchedule(Decimal.min(entry.unscheduled, gap));
  return (
    `mnemosine deferred-revenue create "<description>" --amount ${amount} --start <YYYY-MM-DD> --end <YYYY-MM-DD> ` +
    `--origin saldo_preexistente --source-entry ${entry.journal_entry_id}`
  );
}
