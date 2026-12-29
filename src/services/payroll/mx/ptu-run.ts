import Decimal from 'decimal.js';
import type pg from 'pg';
import type { EntityScope } from '../../../database/scope.js';
import { ConflictError, NotFoundError, ValidationError } from '../../../utils/errors.js';
import { toCalendarDate } from '../../../utils/calendar-date.js';
import { queryAccumulatedBalances } from '../../reporting/report-service.js';
import type { ProvisionCharge } from '../common/benefit-payment.js';
import { PTU_EARNING } from './isr-exemption.js';
import { liveClose, positionAverageMissing, readPtuDistribution, type PtuRole } from './ptu-distribution.js';

// ============================================================
// THE PTU RUN: WHAT TIES IT TO ITS SHEET — MNE-001-943 (#1419), part 2
//
// `ptu run` pays the PTU of a year in a run of type `bonus`. Its amounts are
// never typed: they are the `paid` column of the distribution sheet
// (ptu-distribution.ts), and each paycheck keeps, under PTU_DETAIL of
// `calculation_details`, the year, the close entry and the roles the sheet was
// read with. With them the sheet is read AGAIN when the run is approved and
// when it is posted, and a run that no longer ties to it is refused by key.
// A run already PAID is not: it cannot be calculated or voided any more, so
// its entry records what it paid, whatever the sheet says since.
//
//   · WHO IS PAID: every worker the sheet gives a share, employed today or
//     not. LFT art. 123 shares by the days worked in the YEAR, and no
//     fraction of art. 127 takes the share from who left since.
//   · ONCE PER WORKER AND YEAR: a PTU in any calculated, approved or paid run
//     of the year counts, and so does a `ptu` line typed before this command
//     existed and paid in the calendar year after it. A lock per entity and
//     year puts two runs in line.
//   · WHAT IS NOT COLLECTED stays in the provision: `unclaimed` leaves a
//     worker out, and a later run of the same year pays whoever is left. LFT
//     art. 122, last paragraph, adds what nobody claims to the next year's
//     distributable PTU; that step is still by hand, as the sheet says.
//   · LESS THAN THREE YEARS OF SERVICE (MNE-001-1352): a worker cut by a cap
//     that lacks the average of their position is not paid short in silence;
//     the run is refused, naming them, until the average is stated. What was
//     stated is kept in PTU_DETAIL and read again with the sheet. Two runs of a
//     year may state different ones: an average moves only that worker's cap.
//     Their position is the one held on the PAY DATE of the run, the day the
//     distribution is applied (MNE-001-1375): the sheet is read with it when
//     the run is calculated and each time it is read again.
//   · THE ENTRY debits the PTU provision for the whole PTU, never expense:
//     `ptu close` already expensed it. A provision that does not hold it is
//     refused instead of charging the difference to wages.
//   · NO IMSS OR INFONAVIT on a paycheck of PTU alone (`paysOnlyPtu`): LSS
//     art. 27 fr. IV leaves profit sharing out of the contribution base (its
//     text is in payroll.md). The days of the period are charged by its
//     ordinary paycheck, and a former worker has none.
// ============================================================

/** The key of `paychecks.calculation_details` that ties a paycheck to its sheet. Persisted: never rename it. */
export const PTU_DETAIL = 'ptu_distribution';

/** Run statuses whose PTU counts as paid to the worker. */
const LIVE = ['calculated', 'approved', 'paid'];

export type NamedRoles = Record<string, Exclude<PtuRole, 'ordinary'>>;

/** What a paycheck of the run keeps of its sheet. */
export interface PtuDetail {
  year: number;
  close_entry: string;
  /** Every worker the caller named, with the role: the sheet is read again with them. */
  roles: NamedRoles;
  /** The position averages the caller stated (MNE-001-1352); absent when none was. */
  position_averages?: Record<string, string>;
  share: string;
  cap: string;
  paid: string;
}

/** What `ptu run` asks of the calculation. */
export interface PtuRunRequest {
  scope: EntityScope;
  year: number;
  roles: ReadonlyMap<string, Exclude<PtuRole, 'ordinary'>>;
  /** Employee number to the three-year average PTU of their position. */
  positionAverages?: ReadonlyMap<string, string>;
  /** Employee numbers whose share is left in the provision by this run. */
  unclaimed: readonly string[];
}

export interface PtuRunInputs {
  inputs: Array<{ employee_id: string; earnings: Array<{ earning_type: string; amount: number; description: string }> }>;
  details: Map<string, PtuDetail>;
}

/** A paycheck whose every earning is PTU: it is no part of the IMSS base (LSS art. 27 fr. IV). */
export function paysOnlyPtu(earnings: ReadonlyArray<{ earning_type: string }>): boolean {
  return earnings.length > 0 && earnings.every((e) => e.earning_type === PTU_EARNING);
}

const sameRoles = (a: NamedRoles, b: NamedRoles): boolean =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([n, role]) => b[n] === role);

/** Two runs of one entity and year wait for each other, whether they calculate, approve, post or void. */
export async function lockPtuYear(client: pg.PoolClient, entityId: string, year: number): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`ptu_run:${entityId}:${year}`]);
}

interface OtherPtu {
  employee_id: string;
  pay_run_id: string;
  paid: string;
  /** Null: a `ptu` line typed without a sheet. */
  roles: NamedRoles | null;
  /** The run has an entry in the ledger that nobody reversed. */
  booked: boolean;
}

/** The PTU of `year` that the entity's other live runs pay, one row per paycheck. */
async function otherPtuOfYear(
  client: pg.PoolClient,
  { tenantId, entityId }: EntityScope,
  year: number,
  payRunId: string
): Promise<OtherPtu[]> {
  const { rows } = await client.query<OtherPtu>(
    `SELECT p.employee_id, p.pay_run_id, SUM(pe.amount)::text AS paid,
            p.calculation_details -> $5 -> 'roles' AS roles,
            EXISTS (SELECT 1 FROM journal_entries je
                     WHERE je.id = pr.journal_entry_id AND je.entity_id = $2
                       AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL) AS booked
       FROM paychecks p
       JOIN employees e ON e.id = p.employee_id AND e.tenant_id = $1 AND e.entity_id = $2
       JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = $1 AND pr.status = ANY($6) AND pr.id <> $4
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = $1
       JOIN paycheck_earnings pe ON pe.paycheck_id = p.id AND pe.earning_type = $7
      WHERE p.tenant_id = $1
        AND CASE WHEN p.calculation_details ? $5
                 THEN (p.calculation_details -> $5 ->> 'year')::int = $3
                 ELSE EXTRACT(YEAR FROM pp.pay_date) = $3 + 1 END
      GROUP BY p.id, p.employee_id, p.pay_run_id, pr.journal_entry_id
     HAVING SUM(pe.amount) > 0`,
    [tenantId, entityId, year, payRunId, PTU_DETAIL, LIVE, PTU_EARNING]
  );
  return rows;
}

/** The inputs of a PTU run, read from the sheet of the year on the calculation's own transaction. */
export async function ptuRunInputs(client: pg.PoolClient, payRunId: string, request: PtuRunRequest): Promise<PtuRunInputs> {
  const { scope, year } = request;
  const { rows: [run] } = await client.query<{ run_type: string; pay_date: string }>(
    `SELECT pr.run_type, pp.pay_date
       FROM pay_runs pr
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = $2
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.entity_id = $3
      WHERE pr.id = $1 AND pr.tenant_id = $2`,
    [payRunId, scope.tenantId, scope.entityId]
  );
  if (!run) throw new NotFoundError('Pay run', payRunId);
  const payDate = toCalendarDate(run.pay_date);
  if (run.run_type !== 'bonus') {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.ptu.run.not_a_bonus_run', params: { run: payRunId, type: run.run_type } });
  }
  if (payDate <= `${year}-12-31`) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.ptu.run.paid_within_the_year', params: { year, date: payDate } });
  }

  await lockPtuYear(client, scope.entityId, year);
  const roles: NamedRoles = Object.fromEntries(request.roles);
  const others = await otherPtuOfYear(client, scope, year, payRunId);
  // A second run of the year pays what the first left, so it must read the same sheet.
  const differs = others.find((o) => o.roles !== null && !sameRoles(o.roles, roles));
  if (differs) {
    throw new ConflictError({ key: 'error.VALIDATION_ERROR.ptu.run.other_roles', params: { year, run: differs.pay_run_id } });
  }
  const sheet = await readPtuDistribution(
    scope, { year, roles: request.roles, positionAverages: request.positionAverages, appliedOn: payDate }, client);
  const withShare = sheet.workers.filter((w) => new Decimal(w.paid).greaterThan(0));
  const unknown = request.unclaimed.filter((n) => !withShare.some((w) => w.employee_number === n));
  if (unknown.length > 0) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.ptu.run.unclaimed_without_share', params: { workers: unknown.join(', '), year } });
  }
  const settled = new Set(others.map((o) => o.employee_id));
  const payees = withShare.filter((w) => !settled.has(w.employee_id) && !request.unclaimed.includes(w.employee_number));
  if (payees.length === 0) {
    throw new ConflictError({ key: 'error.VALIDATION_ERROR.ptu.run.nobody_left', params: { year } });
  }
  const short = sheet.position_average_missing.filter((m) => payees.some((w) => w.employee_id === m.employee_id));
  if (short.length > 0) {
    throw new ValidationError(positionAverageMissing('error.VALIDATION_ERROR.ptu.run.position_average_missing', sheet, short));
  }
  return {
    inputs: payees.map((w) => ({
      employee_id: w.employee_id,
      earnings: [{ earning_type: PTU_EARNING, amount: Number(w.paid), description: `PTU ${year}` }],
    })),
    details: new Map(payees.map((w) => [w.employee_id, {
      year, close_entry: sheet.close_entry.number, roles, ...(request.positionAverages?.size ? { position_averages: Object.fromEntries(request.positionAverages) } : {}), share: w.share, cap: w.cap, paid: w.paid,
    }])),
  };
}

/**
 * A `ptu` line typed by hand is refused when the year before the payment has
 * its `ptu close`: that PTU is on a sheet, and a typed figure is one nobody
 * checks. Without a close (a regime `ptu close` does not take, a PTU of before
 * the system) the line is calculated as before.
 */
export async function refuseTypedPtu(
  client: pg.PoolClient,
  tenantId: string,
  payRunId: string,
  inputs: ReadonlyArray<{ earnings: ReadonlyArray<{ earning_type: string }> }>
): Promise<void> {
  if (!inputs.some((i) => i.earnings.some((e) => e.earning_type === PTU_EARNING))) return;
  const { rows: [run] } = await client.query<{ entity_id: string; year: number }>(
    `SELECT ps.entity_id, EXTRACT(YEAR FROM pp.pay_date)::int - 1 AS year
       FROM pay_runs pr
       JOIN pay_periods pp ON pp.id = pr.pay_period_id
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id
      WHERE pr.id = $1 AND pr.tenant_id = $2`,
    [payRunId, tenantId]
  );
  if (run && (await liveClose(client, run.entity_id, run.year))) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.ptu.run.typed_line', params: { year: run.year, run: payRunId } }, 'earnings');
  }
}

/**
 * The `ptu` lines a run holds without a sheet, when the year before its
 * payment has a live `ptu close`: typed before that close existed. Null for
 * any other run. Approval refuses it (it can still be calculated again), and
 * an approved one is charged to the provision, since the close expensed it.
 */
async function typedPtuUnderClose(
  client: pg.PoolClient,
  tenantId: string,
  payRunId: string
): Promise<{ scope: EntityScope; year: number; amount: Decimal } | null> {
  const { rows: [typed] } = await client.query<{ entity_id: string; year: number; amount: string }>(
    `SELECT ps.entity_id, EXTRACT(YEAR FROM pp.pay_date)::int - 1 AS year, SUM(pe.amount)::text AS amount
       FROM paychecks p
       JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id
       JOIN pay_periods pp ON pp.id = pr.pay_period_id
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id
       JOIN paycheck_earnings pe ON pe.paycheck_id = p.id AND pe.earning_type = $3
      WHERE p.pay_run_id = $1 AND p.tenant_id = $2 AND NOT COALESCE(p.calculation_details ? $4, false)
      GROUP BY ps.entity_id, pp.pay_date
     HAVING SUM(pe.amount) > 0`,
    [payRunId, tenantId, PTU_EARNING, PTU_DETAIL]
  );
  if (!typed || !(await liveClose(client, typed.entity_id, typed.year))) return null;
  return { scope: { kind: 'entity', tenantId, entityId: typed.entity_id }, year: typed.year, amount: new Decimal(typed.amount) };
}

/** What the approval of any run asks of its PTU: a sheet's ties to it, and none is typed over a close. */
export async function checkPtuAtApproval(client: pg.PoolClient, tenantId: string, payRunId: string): Promise<void> {
  if (await requirePtuRunTies(client, tenantId, payRunId)) return;
  const typed = await typedPtuUnderClose(client, tenantId, payRunId);
  if (typed) {
    throw new ConflictError({ key: 'error.VALIDATION_ERROR.ptu.run.typed_line', params: { year: typed.year, run: payRunId } });
  }
}

/** A PTU run as its paychecks say it, or null for any other run. */
export interface PtuRunFacts {
  scope: EntityScope;
  year: number;
  roles: NamedRoles;
  positionAverages: Record<string, string>;
  /** The day the run pays: the day its sheet is applied. */
  payDate: string;
  /** The run is marked as paid: its approval tied it to the sheet, and the money left. */
  isPaid: boolean;
  workers: Array<{ employee_id: string; employee_number: string; paid: string }>;
}

export async function ptuRunFacts(client: pg.PoolClient, tenantId: string, payRunId: string): Promise<PtuRunFacts | null> {
  const { rows } = await client.query<{
    entity_id: string; employee_id: string; employee_number: string; detail: PtuDetail; paid: string; pay_date: string; is_paid: boolean;
  }>(
    `SELECT e.entity_id, p.employee_id, e.employee_number, p.calculation_details -> $3 AS detail,
            (SELECT COALESCE(SUM(pe.amount), 0) FROM paycheck_earnings pe
              WHERE pe.paycheck_id = p.id AND pe.earning_type = $4)::text AS paid,
            pp.pay_date::text AS pay_date, pr.status = 'paid' AS is_paid
       FROM paychecks p
       JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
       JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = p.tenant_id
      WHERE p.pay_run_id = $1 AND p.tenant_id = $2 AND p.calculation_details ? $3
      ORDER BY e.employee_number COLLATE "C"`,
    [payRunId, tenantId, PTU_DETAIL, PTU_EARNING]
  );
  if (rows.length === 0) return null;
  return {
    scope: { kind: 'entity', tenantId, entityId: rows[0].entity_id },
    year: rows[0].detail.year,
    roles: rows[0].detail.roles,
    positionAverages: rows[0].detail.position_averages ?? {},
    payDate: rows[0].pay_date,
    isPaid: rows[0].is_paid,
    workers: rows.map(({ employee_id, employee_number, paid }) => ({ employee_id, employee_number, paid })),
  };
}

/**
 * Reads the sheet of a PTU run again and refuses the run when a worker's
 * figure is no longer the sheet's, when the sheet no longer has the average of
 * their position (the amount can be the same, and calculating it again would be
 * refused), or when another run pays them the same year. A run marked as paid is not held against the sheet: nothing calculates
 * or voids it again, and refused here the money that left would never reach the
 * books, which RCFF art. 33 apartado B fr. I wants within five days. Null, and
 * one statement, for any other run.
 */
export async function requirePtuRunTies(
  client: pg.PoolClient,
  tenantId: string,
  payRunId: string
): Promise<{ facts: PtuRunFacts; others: OtherPtu[] } | null> {
  const facts = await ptuRunFacts(client, tenantId, payRunId);
  if (!facts) return null;
  const { scope, year } = facts;
  await lockPtuYear(client, scope.entityId, year);
  const others = await otherPtuOfYear(client, scope, year, payRunId);
  const twice = facts.workers.filter((w) => others.some((o) => o.employee_id === w.employee_id));
  if (twice.length > 0) {
    throw new ConflictError({
      key: 'error.VALIDATION_ERROR.ptu.run.paid_twice',
      params: { run: payRunId, year, workers: twice.map((w) => w.employee_number).join(', ') },
    });
  }
  if (facts.isPaid) return { facts, others };
  const sheet = await readPtuDistribution(scope, {
    year, roles: new Map(Object.entries(facts.roles)), positionAverages: new Map(Object.entries(facts.positionAverages)),
    appliedOn: facts.payDate,
  }, client);
  const bySheet = new Map(sheet.workers.map((w) => [w.employee_id, w.paid]));
  const off = facts.workers.filter((w) => !new Decimal(w.paid).equals(bySheet.get(w.employee_id) ?? 0));
  if (off.length > 0) {
    throw new ConflictError({
      key: 'error.VALIDATION_ERROR.ptu.run.not_the_sheet',
      params: {
        run: payRunId, year,
        workers: off.map((w) => `${w.employee_number} ${new Decimal(w.paid).toFixed(2)} ≠ ${bySheet.get(w.employee_id) ?? '0.00'}`).join('; '),
      },
    });
  }
  const short = sheet.position_average_missing.filter((m) => facts.workers.some((w) => w.employee_id === m.employee_id));
  if (short.length > 0) {
    throw new ConflictError(positionAverageMissing('error.VALIDATION_ERROR.ptu.run.position_average_lost', sheet, short, payRunId));
  }
  return { facts, others };
}

/**
 * The debit of a PTU run's entry: the whole PTU against its provision. Empty
 * for a run with no PTU, or with a typed one whose year has no `ptu close`.
 *
 * What the provision holds for the year is the LESSER of two readings: its
 * posted balance of 31 December less what the year's other PTU runs take of
 * it, and its balance today less what those runs have not posted yet. The
 * first keeps the monthly accruals of the year after out of it; the second
 * sees a provision someone already cleared by hand.
 */
export async function ptuChargeOfRun(client: pg.PoolClient, tenantId: string, payRunId: string): Promise<ProvisionCharge[]> {
  const sum = (rows: ReadonlyArray<{ paid: string }>): Decimal => rows.reduce((s, r) => s.plus(r.paid), new Decimal(0));
  const tied = await requirePtuRunTies(client, tenantId, payRunId);
  const run = tied ? { ...tied.facts, amount: sum(tied.facts.workers) } : await typedPtuUnderClose(client, tenantId, payRunId);
  if (!run) return [];
  const { scope, year, amount } = run;
  if (!tied) await lockPtuYear(client, scope.entityId, year);
  const others = tied?.others ?? (await otherPtuOfYear(client, scope, year, payRunId));
  const { rows: [account] } = await client.query<{ id: string; code: string }>(
    `SELECT a.id, a.code FROM account_roles r
       JOIN accounts a ON a.id = r.account_id AND a.entity_id = r.entity_id
      WHERE r.entity_id = $1 AND r.tenant_id = $2 AND r.role = 'provision_ptu' AND r.qualifier IS NULL
        FOR UPDATE OF a`,
    [scope.entityId, tenantId]
  );
  if (!account) throw new ValidationError({ key: 'error.VALIDATION_ERROR.ptu.roles_missing', params: { roles: 'provision_ptu' } });
  const balance = async (date?: string): Promise<Decimal> => {
    const [b] = await queryAccumulatedBalances(scope.entityId, { ...(date ? { date } : {}), inclusive: true },
      { ignoreClosingPolicy: true, accountIds: [account.id], client });
    return new Decimal(b?.balance ?? 0).negated();
  };
  // A typed line of before the close went to wages; one of after it shows in today's balance.
  const ofSheet = others.filter((o) => o.roles !== null);
  const held = Decimal.max(0, Decimal.min(
    (await balance(`${year}-12-31`)).minus(sum(ofSheet)),
    (await balance()).minus(sum(ofSheet.filter((o) => !o.booked)))
  ));
  if (held.lessThan(amount)) {
    throw new ConflictError({
      key: 'error.VALIDATION_ERROR.ptu.run.provision_short',
      params: { run: payRunId, year, account: account.code, held: held.toFixed(2), amount: amount.toFixed(2) },
    });
  }
  return [{ accountId: account.id, accountCode: account.code, amount, description: `PTU ${year} paid against its provision` }];
}
