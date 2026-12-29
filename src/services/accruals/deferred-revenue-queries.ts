import Decimal from 'decimal.js';
import { query } from '../../database/connection.js';
import { queryEntryMovementsOnAccount } from '../reporting/report-service.js';
import {
  DEVENGADO_VIGENTE,
  ROLES_OF_KIND,
  respaldoDisponible,
  type PrepaidExpenseRow,
} from './prepaid-service.js';
import { cancellationReference } from './schedule-cancellation-link.js';

// ============================================================
// MNE-001-852 (#1320) · DEFERRED REVENUE, READ: ITS SCHEDULES AND ITS GAP
//
// Two readers and nothing else, so the terminal and the agent's tool read the
// same figures and neither reaches a writer through here:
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
// ============================================================

export interface DeferredRevenueSchedule
  extends Pick<
    PrepaidExpenseRow,
    | 'id' | 'description' | 'reference' | 'status' | 'total_amount' | 'coverage_start_date' | 'coverage_end_date'
    | 'amortization_convention' | 'origin' | 'source_journal_entry_id'
  > {
  /** What its months took to revenue, read from the ledger. */
  recognized: string;
  /** What it still has to take: zero once cancelled, since the cancellation's entry took the rest out. */
  liability_left: string;
}

export async function listDeferredRevenueSchedules(entityId: string): Promise<DeferredRevenueSchedule[]> {
  const r = await query<DeferredRevenueSchedule>(
    `SELECT pe.id, pe.description, pe.reference, pe.status, pe.total_amount,
            pe.coverage_start_date, pe.coverage_end_date, pe.amortization_convention,
            pe.origin, pe.source_journal_entry_id,
            ${DEVENGADO_VIGENTE}::numeric(19,4)::text AS recognized,
            (CASE WHEN pe.status = 'cancelled' THEN 0
                  ELSE pe.total_amount - ${DEVENGADO_VIGENTE} END)::numeric(19,4)::text AS liability_left
       FROM prepaid_expenses pe
      WHERE pe.entity_id = $1 AND pe.kind = 'deferred_revenue'
      ORDER BY pe.coverage_start_date ASC, pe.created_at ASC, pe.id ASC`,
    [entityId]
  );
  return r.rows;
}

/** The entries of the monthly recognition (SOURCE_TYPE_OF_KIND in amortization-run.ts, which posts and is not imported here). */
export const RECOGNITION_SOURCE_TYPE = 'deferred_revenue_recognition';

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

const atTheCent = (d: Decimal): Decimal => new Decimal(d.toFixed(2));

/**
 * The gap of the entity, or null when no account is mapped to the role of the
 * contract liability: there is no balance to read. Only that role is asked
 * for, since a read runs no schedule and needs no revenue account.
 */
export async function deferredRevenueGap(entityId: string): Promise<DeferredRevenueGap | null> {
  const mapped = await query<{ account_id: string }>(
    'SELECT account_id FROM account_roles WHERE entity_id = $1 AND role = $2 AND qualifier IS NULL',
    [entityId, ROLES_OF_KIND.deferred_revenue[0]]
  );
  const accountId = mapped.rows[0]?.account_id;
  if (accountId === undefined) return null;
  const backing = await respaldoDisponible(entityId, accountId, undefined, 'deferred_revenue');
  const gap = new Decimal(backing.disponible);
  const hasGap = atTheCent(gap).greaterThan(0);
  const found = hasGap ? await unscheduledEntries(entityId, accountId) : [];
  return {
    ledger: backing.saldoPosteado,
    scheduled: backing.yaAdoptado,
    gap: gap.toFixed(4),
    hasGap,
    listed: found.reduce((sum, e) => sum.plus(e.unscheduled), new Decimal(0)).toFixed(4),
    entries: found,
  };
}

/**
 * Per entry, its net credit less the schedules that name it. Cancelled
 * schedules count: the entry of the cancellation already took the rest out of
 * the account, and when THAT entry is reversed its mirror is the credit listed
 * here. Neither side of any other reversed pair left anything: the entry
 * reversed, or the mirror of a debit posted by mistake or of a month that ran.
 */
async function unscheduledEntries(entityId: string, accountId: string): Promise<UnscheduledEntry[]> {
  const credits = await queryEntryMovementsOnAccount(entityId, accountId, {
    excludeSourceTypes: [RECOGNITION_SOURCE_TYPE],
    netCreditsOnly: true,
    order: 'oldest',
  });
  if (credits.length === 0) return [];
  const facts = await query<{ id: string; undone: boolean; scheduled: string }>(
    `SELECT je.id,
            (je.reversed_by_entry_id IS NOT NULL
             OR EXISTS (SELECT 1 FROM journal_entries o
                         WHERE o.id = je.reverses_entry_id AND o.entity_id = je.entity_id
                           AND NOT starts_with(COALESCE(o.reference, ''), $4))) AS undone,
            COALESCE((SELECT SUM(pe.total_amount) FROM prepaid_expenses pe
                       WHERE pe.source_journal_entry_id = je.id AND pe.entity_id = je.entity_id
                         AND pe.kind = 'deferred_revenue' AND pe.prepaid_account_id = $2), 0)::text AS scheduled
       FROM journal_entries je
      WHERE je.entity_id = $1 AND je.id = ANY($3::uuid[])`,
    [entityId, accountId, credits.map((c) => c.journal_entry_id), cancellationReference('')]
  );
  const factsOf = new Map(facts.rows.map((f) => [f.id, f]));
  return credits.flatMap((c) => {
    const fact = factsOf.get(c.journal_entry_id);
    if (!fact || fact.undone) return [];
    const credited = new Decimal(c.amount).negated();
    const unscheduled = credited.minus(fact.scheduled);
    if (!atTheCent(unscheduled).greaterThan(0)) return [];
    return [{
      journal_entry_id: c.journal_entry_id,
      entry_number: c.entry_number,
      entry_date: c.entry_date,
      description: c.description,
      credited: credited.toFixed(4),
      scheduled: new Decimal(fact.scheduled).toFixed(4),
      unscheduled: unscheduled.toFixed(4),
    }];
  });
}

/**
 * The command a person runs to give an entry of the gap its schedule. The
 * dates and the description are left to fill in: the service window is in the
 * contract, not in the ledger, and the entry's own text is a third party's.
 * Never more than the gap, which is all `deferred-revenue create` accepts.
 */
export function scheduleCommandFor(entry: UnscheduledEntry, gap: string): string {
  const amount = Decimal.min(entry.unscheduled, gap).toFixed(2);
  return (
    `mnemosine deferred-revenue create "<description>" --amount ${amount} --start <YYYY-MM-DD> --end <YYYY-MM-DD> ` +
    `--origin saldo_preexistente --source-entry ${entry.journal_entry_id}`
  );
}
