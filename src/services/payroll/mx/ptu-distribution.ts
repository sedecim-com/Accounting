import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../../database/connection.js';
import type { EntityScope } from '../../../database/scope.js';
import { NotFoundError, ValidationError, type KeyedText } from '../../../utils/errors.js';
import { PTU_SOURCE_TYPE } from '../../accruals/ptu.js';
import { YEAR_END_PERIOD_NUMBER } from '../../accounting/fiscal-calendar-service.js';
import { queryAccumulatedBalances } from '../../reporting/report-service.js';
import { todayFor } from '../../policy/today.js';
import { positionOn, positionTrail } from '../common/employee-service.js';
import { PTU_EARNING } from './isr-exemption.js';

// ============================================================
// THE PTU OF THE YEAR, SPLIT PER WORKER — MNE-001-943 (#1419), part 1
//
// A READING: nothing is written. It takes the gross PTU of the live
// `ptu close` entry of the year (MNE-001-298) and splits it among the workers
// with a right to it, as LFT arts. 123, 124 and 127 say (quoted in the corpus,
// payroll.md, «PTU distribution per worker»):
//
//   · Art. 123: half by the days each worked in the year, half in proportion
//     to the wages earned by the work done in the year.
//   · Art. 124: wages are the cash paid by daily quota, without the art. 84
//     items or overtime. Here: the earning lines of SALARY_EARNINGS only.
//   · Art. 127: fr. I and VI (directors, administrators, general managers,
//     domestic workers) take no share; fr. VII, an eventual worker needs sixty
//     days in the year; fr. II, a confidence worker counts at most the daily
//     wage of the best-paid ordinary worker plus 20 %; fr. VIII caps each share
//     at three months of salary or the average received in the last three
//     years, whichever favours the worker. Who has less than three years of
//     service also has the average of the position (below).
//   · Who is a director, eventual or of confidence the ledger does not know:
//     the caller names them (`role`).
//
// READINGS, each the one LFT art. 18 picks when the text admits two (in doubt,
// the reading more favourable to the worker prevails; quoted in payroll.md),
// except the two of the position (MNE-001-1375), which say where they come from:
//   · Days: the calendar days of each pay period in which the worker was paid
//     salary by an approved or paid run, within the year and the employment.
//     Art. 127 fr. IV counts leave for maternity or a work risk as service, and
//     those periods are paid periods. Absences are not recorded, so not taken off.
//   · Wages: a period that straddles the year counts the part of its salary
//     that falls in the year, by days.
//   · Three months of salary: the daily wage of the year (wages ÷ days) × 90.
//   · The three-year average: the PTU lines (earning `ptu`) paid in the
//     calendar years Y-2 to Y, averaged over the years in which some was paid.
//     PTU paid before the system is not in the ledger: PTU-HISTORY-INCOMPLETE.
//   · LESS THAN THREE YEARS OF SERVICE (at 31 December of the year, or on
//     leaving): the STPS guide of 25 March 2022 takes the three-year average of
//     the category or position the worker holds (quoted in payroll.md,
//     MNE-001-1352). The caller states it per worker (`positionAverages`), or
//     it is the average the ledger holds for the workers of the same
//     position in the employee file: per year the mean of what each received, then the
//     mean of the years. Each position is the one held that day (MNE-001-1375):
//       - THE WORKER'S, on the day the distribution is applied: the guide speaks
//         of the position held at that moment, and the Court (AR 633/2023) of
//         the one the person who benefits holds now; both are quoted in
//         payroll.md. That day is the pay date of the run when the sheet is
//         read for one (`appliedOn`), the day of the reading otherwise, and the
//         day of leaving for who left before it.
//       - THE PTU PAID, in the position its worker held on each pay date, or on
//         leaving when it was paid later (neither text says which): the rows
//         are by worker, year and position, so a year paid in two positions
//         counts in each. PTU given back (a negative line) is no PTU paid in
//         the position held that day: it comes off the last PTU the worker was
//         paid in the year before it, or the first after it when there was
//         none, up to what was paid in that position that year: a give-back
//         larger than that leaves the rest off no other position. The
//         worker's own average still adds up the whole year.
//     A position that matches none that was paid PTU gives NO figure, and so
//     does a ledger with no PTU at all: that nobody in a position was paid PTU
//     is for the employer to state (`--position-average <number>=0`), never
//     for the sheet to assume. Nor does the ledger give the average of ANY
//     position while somebody was paid PTU in those years with no position on
//     file that day: the guide averages the PTU paid to the workers of the
//     category, and the figure would leave them out without a word. The cap is
//     the largest of the three figures.
//     When the cap cuts such a worker and the average is not stated, nor in a
//     ledger that covers the three years, the sheet names them with the
//     position the file gives them, the positions that do have PTU on file and
//     who was paid PTU with none (PTU-POSITION-AVERAGE-MISSING), and `ptu run`
//     refuses to pay them.
//   · The confidence reference is the best-paid worker named `ordinary` (fr. II:
//     the unionised worker, or failing one, the permanent worker); the ledger
//     does not know who is unionised, so the sheet names the reference.
//
// The shares are taken to the cent by largest remainder, so before the caps
// they add up to the PTU exactly. What the caps take off is NOT shared out
// again: the text does not say so, and the sheet shows it as `undistributed`.
// The capped total is what `ptu close --capped-amount` takes (MNE-001-889).
// ============================================================

/** Earning types that are art. 124 salary. Persisted in `paycheck_earnings`: never rename one. */
export const SALARY_EARNINGS: readonly string[] = ['salary', 'regular', 'vacaciones'];
/** LFT art. 127 fr. VII. */
export const EVENTUAL_MIN_DAYS = 60;
/** Three months of a daily salary, in days. */
const THREE_MONTHS_DAYS = 90;
/** LFT art. 127 fr. II: the reference salary increased by twenty per cent. */
const CONFIDENCE_MARGIN = new Decimal('1.2');

export type PtuRole = 'ordinary' | 'excluded' | 'eventual' | 'confidence';

export interface PtuWorkerFacts {
  employeeId: string;
  number: string;
  name: string;
  days: number;
  /** Art. 124 wages of the year. */
  wages: string;
  /** The PTU received in each of the last three years in which some was paid. */
  priorPtu: string[];
  /** Less than three years of service: the average of the position counts too. */
  underThreeYears?: boolean;
  /** The three-year average of the position; null when nobody stated it and the ledger has none. */
  positionAverage?: { amount: string; source: 'stated' | 'ledger' } | null;
  role: PtuRole;
}

export interface PtuShare {
  employee_id: string;
  employee_number: string;
  name: string;
  role: PtuRole;
  status: 'participates' | 'excluded' | 'under_sixty_days';
  days: number;
  wages: string;
  /** The wages in the wage half: lowered only for a confidence worker (fr. II). */
  wages_counted: string;
  day_share: string;
  wage_share: string;
  /** Before the cap, to the cent. */
  share: string;
  three_months_salary: string;
  prior_average: string;
  /** Only for less than three years of service: the average of the position, and where it comes from. */
  position_average: string | null;
  position_average_source: 'stated' | 'ledger' | null;
  under_three_years: boolean;
  cap: string;
  paid: string;
  over_cap: string;
}

export interface PtuDistribution {
  amount: string;
  half: string;
  total_days: number;
  total_wages: string;
  confidence_reference: { employee_number: string; daily_salary: string; max_daily_salary: string } | null;
  distributed: string;
  undistributed: string;
  workers: PtuShare[];
}

const ZERO = new Decimal(0);
const cents = (d: Decimal): string => d.toFixed(2);
const four = (d: Decimal): string => d.toFixed(4);

/** Splits `amount` among the workers (LFT arts. 123, 124 and 127). Pure: same facts, same sheet. */
export function distributePtu(amount: Decimal.Value, facts: readonly PtuWorkerFacts[]): PtuDistribution {
  const ptu = new Decimal(amount);
  const half = ptu.div(2);
  const statusOf = (w: PtuWorkerFacts): PtuShare['status'] =>
    w.role === 'excluded' || w.days <= 0 ? 'excluded'
      : w.role === 'eventual' && w.days < EVENTUAL_MIN_DAYS ? 'under_sixty_days' : 'participates';
  const daily = (w: PtuWorkerFacts): Decimal => (w.days > 0 ? new Decimal(w.wages).div(w.days) : ZERO);
  const takers = facts.filter((w) => statusOf(w) === 'participates');

  const reference = takers
    .filter((w) => w.role === 'ordinary')
    .reduce<PtuWorkerFacts | null>((best, w) => (best === null || daily(w).gt(daily(best)) ? w : best), null);
  const maxDaily = reference ? daily(reference).times(CONFIDENCE_MARGIN) : null;
  const counted = (w: PtuWorkerFacts): Decimal => {
    const wages = new Decimal(w.wages);
    return w.role === 'confidence' && maxDaily ? Decimal.min(wages, maxDaily.times(w.days)) : wages;
  };

  const totalDays = takers.reduce((s, w) => s + w.days, 0);
  const totalWages = takers.reduce((s, w) => s.plus(counted(w)), ZERO);
  const raw = new Map(takers.map((w) => {
    const byDays = totalDays > 0 ? half.times(w.days).div(totalDays) : ZERO;
    const byWages = totalWages.gt(0) ? half.times(counted(w)).div(totalWages) : ZERO;
    return [w.employeeId, { byDays, byWages }];
  }));
  const shares = toCents(ptu, takers.map((w) => {
    const r = raw.get(w.employeeId) as { byDays: Decimal; byWages: Decimal };
    return { id: w.employeeId, number: w.number, value: r.byDays.plus(r.byWages) };
  }));

  let distributed = ZERO;
  const workers = facts.map((w): PtuShare => {
    const r = raw.get(w.employeeId);
    const share = shares.get(w.employeeId) ?? ZERO;
    const threeMonths = daily(w).times(THREE_MONTHS_DAYS).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const prior = w.priorPtu.length > 0
      ? Decimal.sum(...w.priorPtu).div(w.priorPtu.length).toDecimalPlaces(2, Decimal.ROUND_HALF_UP) : ZERO;
    const position = w.underThreeYears ? (w.positionAverage ?? null) : null;
    const cap = Decimal.max(threeMonths, prior, position?.amount ?? 0);
    const paid = Decimal.min(share, cap);
    distributed = distributed.plus(paid);
    return {
      employee_id: w.employeeId, employee_number: w.number, name: w.name, role: w.role, status: statusOf(w),
      days: w.days, wages: four(new Decimal(w.wages)), wages_counted: four(r ? counted(w) : ZERO),
      day_share: four(r?.byDays ?? ZERO), wage_share: four(r?.byWages ?? ZERO), share: cents(share),
      three_months_salary: cents(threeMonths), prior_average: cents(prior),
      position_average: position && cents(new Decimal(position.amount)), position_average_source: position?.source ?? null,
      under_three_years: w.underThreeYears ?? false, cap: cents(cap),
      paid: cents(paid), over_cap: cents(share.minus(paid)),
    };
  });
  return {
    amount: cents(ptu), half: four(half), total_days: totalDays, total_wages: four(totalWages),
    confidence_reference: reference && maxDaily
      ? { employee_number: reference.number, daily_salary: four(daily(reference)), max_daily_salary: four(maxDaily) } : null,
    distributed: cents(distributed), undistributed: cents(ptu.minus(distributed)), workers,
  };
}

/**
 * Each value to the cent so that they add up to `total` (when they add up to it
 * unrounded): floors, then one cent each to the largest remainders, ties by
 * employee number, then id.
 */
function toCents(total: Decimal, values: Array<{ id: string; number: string; value: Decimal }>): Map<string, Decimal> {
  const out = new Map(values.map((v) => [v.id, v.value.toDecimalPlaces(2, Decimal.ROUND_FLOOR)]));
  if (values.length === 0) return out;
  let left = total.minus(Decimal.sum(...out.values())).times(100).round().toNumber();
  const order = [...values].sort((a, b) => {
    const ra = a.value.minus(out.get(a.id) as Decimal);
    const rb = b.value.minus(out.get(b.id) as Decimal);
    if (!ra.eq(rb)) return rb.comparedTo(ra);
    if (a.number !== b.number) return a.number < b.number ? -1 : 1;
    return a.id < b.id ? -1 : 1;
  });
  for (let i = 0; left > 0 && i < order.length; i++, left--) {
    out.set(order[i].id, (out.get(order[i].id) as Decimal).plus('0.01'));
  }
  return out;
}

export interface PtuDistributionSheet extends PtuDistribution {
  year: number;
  close_entry: { number: string; status: string };
  /** The PTU provision's credit balance at 31 December, posted entries only. */
  provisioned: string;
  /** Workers with less than three years cut by a cap that lacks the average of their position. */
  position_average_missing: PtuShare[];
  /** What the employee file holds about positions; null when no worker lacks the average of theirs. */
  positions_on_file: PtuPositionsOnFile | null;
  findings: Array<{ code: string; text: KeyedText }>;
}

/** What the employee file holds about positions, read when the sheet lacks the average of one. */
export interface PtuPositionsOnFile {
  /** Employee id to the position held on the day the distribution is applied, as recorded, and that day. */
  held: ReadonlyMap<string, { position: string | null; on: string }>;
  /** The positions some worker was paid PTU in from Y-2 to Y, as recorded. */
  paid: readonly string[];
  /** Who was paid PTU in those years with no position on file on the pay date: with one of them, no position has an average. */
  unplaced: readonly string[];
}

function refuse(key: KeyedText['key'], params?: Record<string, string | number>): ValidationError {
  return new ValidationError({ key, params });
}

/**
 * What the sheet's finding and the refusal of `ptu run` say of `workers`, cut
 * without the average of their position: each with the share, the cap and the
 * position the file gives them on its day, then the positions that do have PTU
 * on file, so one written differently is seen at once, and who was paid PTU
 * with none on file, whom an average would leave out.
 */
export function positionAverageMissing(
  key: 'ptu.allocate.finding.position_average_missing' | 'error.VALIDATION_ERROR.ptu.run.position_average_missing' | 'error.VALIDATION_ERROR.ptu.run.position_average_lost',
  sheet: Pick<PtuDistributionSheet, 'year' | 'positions_on_file'>,
  workers: readonly PtuShare[],
  run = ''
): KeyedText {
  const file = sheet.positions_on_file;
  const positions = (file?.paid ?? []).map((p) => `"${p}"`);
  const unplaced = file?.unplaced ?? [];
  return {
    key,
    params: {
      year: sheet.year, from: sheet.year - 2, to: sheet.year,
      paid_positions: positions.length, positions: positions.join(', '),
      unplaced_workers: unplaced.length, unplaced: unplaced.join('; '), run,
    },
    lists: { workers: { join: '; ', items: workers.map((w): KeyedText => {
      const held = file?.held.get(w.employee_id);
      const who = { number: w.employee_number, name: w.name, share: w.share, cap: w.cap, day: held?.on ?? '' };
      return held?.position
        ? { key: 'ptu.allocate.finding.position_average_missing.worker', params: { ...who, position: held.position } }
        : { key: 'ptu.allocate.finding.position_average_missing.worker_no_position', params: who };
    }) } },
  };
}

// THE PTU PAID FROM Y-2 TO Y, IN THREE CTEs. Each statement that reads it
// declares them in its own text, `held AS (...)`, `paid AS (...)` and
// `ptu AS (...)`, with the bodies below: a statement names what it reads from,
// and that is where the schema contract
// (tests/integration/schema-contract.int.spec.ts) tells a CTE from a table.

/** The body of `held`: the trail of positions of the entity ($1) of the tenant ($2), which `positionOn` reads. */
const ENTITY_TRAIL = positionTrail({ tenant: '$2', entity: '$1' });

/**
 * The body of `paid`: a line per PTU earning paid from Y-2 to Y, with the `day`
 * whose position it counts in. That is its pay date; for PTU given back, a
 * negative line, it is the last one of the year up to then on which the worker
 * was paid some, or else the first after it, whose PTU it comes off. Reads $1
 * the entity, $2 the tenant, $3 and $4 the first and last day of the year, and
 * `earning`, the placeholder of the PTU earning.
 */
const paidPtu = (earning: string): string =>
  `SELECT p.employee_id, EXTRACT(YEAR FROM pp.pay_date) AS yr, pe.amount,
          COALESCE(MAX(pp.pay_date) FILTER (WHERE pe.amount > 0) OVER (same_year ORDER BY pp.pay_date),
                   MIN(pp.pay_date) FILTER (WHERE pe.amount > 0) OVER same_year, pp.pay_date) AS day
     FROM paychecks p
     JOIN employees e ON e.id = p.employee_id AND e.entity_id = $1 AND e.tenant_id = $2
     JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = $2 AND pr.status IN ('approved', 'paid')
     JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = $2
     JOIN paycheck_earnings pe ON pe.paycheck_id = p.id AND pe.earning_type = ${earning}
    WHERE p.tenant_id = $2 AND pp.pay_date BETWEEN ($3::date - INTERVAL '2 years')::date AND $4::date
   WINDOW same_year AS (PARTITION BY p.employee_id, EXTRACT(YEAR FROM pp.pay_date))`;

/**
 * The body of `ptu`: the lines of `paid` (named by who declares it) by worker,
 * year and position held on the line's day, or on leaving for who left before
 * it, read from `held`. `position` is what two positions are compared by (case
 * and outer blanks apart, '' for none on file) and `label` one of its spellings
 * as recorded, the first by its bytes: a person reads it, and what they read must
 * not depend on how the database sorts text.
 */
const ptuByPosition = (paid: string): string =>
  `SELECT employee_id, yr, lower(label) AS position, MIN(label COLLATE "C") AS label,
          MIN(employee_number) AS employee_number, MIN(name) AS name, SUM(amount) AS amount
     FROM (SELECT l.employee_id, l.yr, l.amount, e.employee_number,
                  concat_ws(' ', e.first_name, e.last_name, e.second_last_name) AS name,
                  COALESCE(btrim(${positionOn('LEAST(e.termination_date, l.day)')}), '') AS label
             FROM ${paid} l JOIN employees e ON e.id = l.employee_id) x
    GROUP BY 1, 2, 3 HAVING SUM(amount) > 0`;

/** The live `ptu close` entry of a year, as `ptu close` finds it. One statement. */
export async function liveClose(
  client: pg.PoolClient,
  entityId: string,
  year: number
): Promise<{ entry_number: string; status: string; ptu: string | null } | undefined> {
  const { rows: [close] } = await client.query<{ entry_number: string; status: string; ptu: string | null }>(
    `SELECT je.entry_number, je.status,
            (SELECT jel.tags->'calculation_metadata'->>'ptu' FROM journal_entry_lines jel
              WHERE jel.journal_entry_id = je.id ORDER BY jel.line_number LIMIT 1) AS ptu
       FROM journal_entries je
       JOIN fiscal_periods fp ON fp.id = je.source_id AND fp.entity_id = je.entity_id
      WHERE je.entity_id = $1 AND je.source_type = $2 AND fp.period_number = $3 AND fp.end_date = $4::date
        AND je.status <> 'void' AND je.reversed_by_entry_id IS NULL AND NOT je.is_reversal
      ORDER BY je.created_at DESC LIMIT 1`,
    [entityId, PTU_SOURCE_TYPE, YEAR_END_PERIOD_NUMBER, `${year}-12-31`]
  );
  return close;
}

/**
 * Reads the sheet of `year`. `roles` maps an employee number to its role; a
 * number not among the entity's paid workers of the year is refused, and
 * so is a position average stated for who has three years of service. Five
 * statements, one more for what the file holds about positions when a worker
 * lacks the average of theirs, and the house clock's when no day is given; all
 * bounded by the entity, none per worker. On `tx` when given.
 */
export async function readPtuDistribution(
  scope: EntityScope,
  input: {
    year: number;
    roles: ReadonlyMap<string, Exclude<PtuRole, 'ordinary'>>;
    /** Employee number to the three-year average PTU of their position, stated by the caller. */
    positionAverages?: ReadonlyMap<string, string>;
    /**
     * The day the distribution is applied, on which each worker's own position is
     * read: the pay date of the run that pays it. Without one, the entity's today.
     */
    appliedOn?: string;
  },
  tx?: pg.PoolClient
): Promise<PtuDistributionSheet> {
  const { tenantId, entityId } = scope;
  const { year } = input;
  const stated = input.positionAverages ?? new Map<string, string>();
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const read = async (client: pg.PoolClient): Promise<PtuDistributionSheet> => {
    const appliedOn = input.appliedOn ?? (await todayFor({ tenantId, entityId }, { client }));
    const { rows: [entity] } = await client.query<{ provision_id: string | null }>(
      `SELECT (SELECT r.account_id FROM account_roles r
                WHERE r.entity_id = le.id AND r.tenant_id = le.tenant_id AND r.role = 'provision_ptu' AND r.qualifier IS NULL) AS provision_id
         FROM legal_entities le WHERE le.id = $1 AND le.tenant_id = $2`,
      [entityId, tenantId]
    );
    if (!entity) throw new NotFoundError('Legal entity', entityId);

    const close = await liveClose(client, entityId, year);
    if (!close?.ptu) throw refuse('error.VALIDATION_ERROR.ptu.allocate.no_close', { year });

    // Per worker: the days of the periods paid with salary, the salary in the
    // year, and the PTU paid in each of the calendar years Y-2 to Y, to the
    // worker and, on average, to the workers of the position the worker holds
    // on the day the distribution is applied ($7), or held on leaving. `prior`,
    // the worker's own, adds up each whole year whatever the positions held in it.
    // `by_position` is empty while some of that PTU has no position (''): no
    // average that leaves somebody out is given.
    const { rows } = await client.query<{
      employee_id: string; employee_number: string; name: string; days: number; wages: string; prior: string[] | null;
      under_three: boolean; position_average: string | null; position: string | null; position_on: string;
    }>(
      `WITH held AS (
         ${ENTITY_TRAIL}
       ), paid AS (
         ${paidPtu('$6')}
       ), ptu AS (
         ${ptuByPosition('paid')}
       ), lines AS (
         SELECT p.employee_id, pp.id AS period_id, pp.period_start, pp.period_end, pe.amount,
                GREATEST(e.hire_date, pp.period_start, $3::date) AS d0,
                LEAST(COALESCE(e.termination_date, pp.period_end), pp.period_end, $4::date) AS d1
           FROM paychecks p
           JOIN employees e ON e.id = p.employee_id AND e.entity_id = $1 AND e.tenant_id = $2 AND e.country_code = 'MX'
           JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = $2 AND pr.status IN ('approved', 'paid')
           JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = $2
           JOIN paycheck_earnings pe ON pe.paycheck_id = p.id AND pe.earning_type = ANY($5)
          WHERE p.tenant_id = $2 AND pp.period_start <= $4::date AND pp.period_end >= $3::date
       ), days AS (
         SELECT employee_id, SUM(GREATEST(d1 - d0 + 1, 0))::int AS days
           FROM (SELECT DISTINCT employee_id, period_id, d0, d1 FROM lines) x GROUP BY employee_id
       ), wages AS (
         SELECT employee_id,
                SUM(amount * (LEAST(period_end, $4::date) - GREATEST(period_start, $3::date) + 1)
                           / (period_end - period_start + 1))::text AS wages
           FROM lines GROUP BY employee_id
       ), prior AS (
         SELECT employee_id, array_agg(amount::text ORDER BY yr) AS prior
           FROM (SELECT employee_id, yr, SUM(amount) AS amount FROM paid GROUP BY 1, 2 HAVING SUM(amount) > 0) y
          GROUP BY employee_id
       ), by_position AS (
         SELECT position, ROUND(AVG(amount), 2)::text AS average
           FROM (SELECT position, yr, AVG(amount) AS amount FROM ptu GROUP BY 1, 2) y
          WHERE NOT EXISTS (SELECT 1 FROM ptu WHERE position = '')
          GROUP BY position
       )
       SELECT e.id AS employee_id, e.employee_number,
              concat_ws(' ', e.first_name, e.last_name, e.second_last_name) AS name,
              d.days, w.wages, py.prior,
              e.hire_date + INTERVAL '3 years' > LEAST(e.termination_date, $4::date) + INTERVAL '1 day' AS under_three,
              bp.average AS position_average, NULLIF(own.label, '') AS position, own.day::text AS position_on
         FROM days d JOIN wages w USING (employee_id)
         JOIN employees e ON e.id = d.employee_id
        CROSS JOIN LATERAL (SELECT LEAST(e.termination_date, $7::date) AS day) applied
        CROSS JOIN LATERAL (SELECT applied.day, COALESCE(btrim(${positionOn('applied.day')}), '') AS label) own
         LEFT JOIN prior py ON py.employee_id = d.employee_id
         LEFT JOIN by_position bp ON bp.position = lower(own.label)
        ORDER BY e.employee_number COLLATE "C"`,
      [entityId, tenantId, from, to, SALARY_EARNINGS, PTU_EARNING, appliedOn]
    );

    const known = new Set(rows.map((r) => r.employee_number));
    const unknown = [...new Set([...input.roles.keys(), ...stated.keys()])].filter((n) => !known.has(n));
    if (unknown.length > 0) throw refuse('error.VALIDATION_ERROR.ptu.allocate.unknown_worker', { workers: unknown.join(', '), year });

    const senior = rows.filter((r) => stated.has(r.employee_number) && !r.under_three).map((r) => r.employee_number);
    if (senior.length > 0) throw refuse('error.VALIDATION_ERROR.ptu.allocate.position_average_three_years', { workers: senior.join(', '), year });

    const averageOf = (r: (typeof rows)[number]): PtuWorkerFacts['positionAverage'] => {
      const amount = stated.get(r.employee_number);
      if (amount !== undefined) return { amount, source: 'stated' };
      return r.position_average === null ? null : { amount: r.position_average, source: 'ledger' };
    };
    const sheet = distributePtu(close.ptu, rows.map((r) => ({
      employeeId: r.employee_id, number: r.employee_number, name: r.name, days: r.days, wages: r.wages,
      priorPtu: r.prior ?? [], underThreeYears: r.under_three, positionAverage: averageOf(r), role: input.roles.get(r.employee_number) ?? 'ordinary',
    })));

    let provisioned = ZERO;
    if (entity.provision_id) {
      const [b] = await queryAccumulatedBalances(entityId, { date: to, inclusive: true },
        { ignoreClosingPolicy: true, accountIds: [entity.provision_id], client });
      provisioned = new Decimal(b?.balance ?? 0).negated();
    }
    const { rows: [first] } = await client.query<{ earliest: string | null }>(
      `SELECT MIN(pp.pay_date)::text AS earliest
         FROM pay_periods pp JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id AND ps.entity_id = $1
        WHERE pp.tenant_id = $2 AND EXISTS (SELECT 1 FROM pay_runs pr WHERE pr.pay_period_id = pp.id AND pr.status IN ('approved', 'paid'))`,
      [entityId, tenantId]
    );

    const findings: PtuDistributionSheet['findings'] = [];
    if (!provisioned.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).eq(sheet.distributed)) {
      findings.push({ code: 'PTU-PROVISION-DIFFERS', text: {
        key: 'ptu.allocate.finding.provision_differs',
        params: { provisioned: cents(provisioned), distributed: sheet.distributed, year },
      } });
    }
    const historyIncomplete = !first?.earliest || first.earliest > `${year - 2}-01-01`;
    if (historyIncomplete) {
      findings.push({ code: 'PTU-HISTORY-INCOMPLETE', text: { key: 'ptu.allocate.finding.history_incomplete', params: { from: year - 2 } } });
    }
    const missing = sheet.workers.filter((w) => w.under_three_years && new Decimal(w.over_cap).greaterThan(0)
      && (w.position_average_source === null || (w.position_average_source === 'ledger' && historyIncomplete)));
    let positionsOnFile: PtuPositionsOnFile | null = null;
    if (missing.length > 0) {
      const { rows: [file] } = await client.query<{ paid: string[]; unplaced: string[] }>(
        `WITH held AS (
           ${ENTITY_TRAIL}
         ), paid AS (
           ${paidPtu('$5')}
         ), ptu AS (
           ${ptuByPosition('paid')}
         )
         SELECT COALESCE((SELECT array_agg(label ORDER BY position COLLATE "C")
                            FROM (SELECT position, MIN(label COLLATE "C") AS label FROM ptu WHERE position <> '' GROUP BY position) p), '{}') AS paid,
                COALESCE((SELECT array_agg(employee_number || ' ' || name ORDER BY employee_number COLLATE "C")
                            FROM (SELECT employee_number, MIN(name) AS name FROM ptu WHERE position = ''
                                   GROUP BY employee_id, employee_number) u), '{}') AS unplaced`,
        [entityId, tenantId, from, to, PTU_EARNING]
      );
      positionsOnFile = {
        held: new Map(rows.map((r) => [r.employee_id, { position: r.position, on: r.position_on }])),
        paid: file.paid, unplaced: file.unplaced,
      };
      findings.push({
        code: 'PTU-POSITION-AVERAGE-MISSING',
        text: positionAverageMissing('ptu.allocate.finding.position_average_missing', { year, positions_on_file: positionsOnFile }, missing),
      });
    }
    return {
      year, close_entry: { number: close.entry_number, status: close.status },
      ...sheet, provisioned: cents(provisioned), position_average_missing: missing, positions_on_file: positionsOnFile, findings,
    };
  };
  return tx ? read(tx) : withTransaction(read);
}
