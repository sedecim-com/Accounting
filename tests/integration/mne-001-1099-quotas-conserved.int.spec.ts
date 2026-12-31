import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { closeDatabase, query } from '../../src/database/connection.js';
import { entityScope, type EntityScope } from '../../src/database/scope.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import {
  acumularPasivoPatronal, QuotasUndetermined, resplitStraddlingLiabilities,
} from '../../src/services/payroll/common/employer-liability-service.js';
import { approvePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { voidPayRun } from '../../src/services/payroll/common/pay-run-void.js';
import { ConflictError } from '../../src/utils/errors.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1099 · BOOKING A RUN AGAIN CHANGES NO QUOTA OF ANYBODY
//
// Of each worker, run and month, what is deposited and what is pending add up
// to the quota once, or to nothing: never twice, and never less because the run
// was booked again. Reviewed one sequence at a time it kept failing at the next
// one, so here the sequences are made: approve, deposit any row, change the
// panel, move a worker, book again (once and twice, by the service and by the
// backfill) and void, in any order.
//
// THE ROW OF A MONTH IS READ BACK PAYSLIP BY PAYSLIP. Each payslip has a quota
// sixteen times the one before, for 7 days of a week, so the digits of a sum
// say which ones are in it and how many times. The amounts are not of a real payroll.
// ============================================================

const TAXES = ['imss_employer', 'infonavit_employer'] as const;
/** Four weeks: across February and March, inside March, across March and April, and inside April. Days of each month. */
const WEEKS = [
  { start: '2026-02-25', end: '2026-03-03', days: { '2026-02': 4, '2026-03': 3 } },
  { start: '2026-03-09', end: '2026-03-15', days: { '2026-03': 7 } },
  { start: '2026-03-28', end: '2026-04-03', days: { '2026-03': 4, '2026-04': 3 } },
  { start: '2026-04-06', end: '2026-04-12', days: { '2026-04': 7 } },
] as Array<{ start: string; end: string; days: Record<string, number> }>;
const WORKERS = 2;

let f: Fixture;
let scope: EntityScope;
let sister: string;
const workers: string[] = [];
const runs: string[] = [];
const place = (run: number, worker: number) => run * WORKERS + worker;

const setMode = (value: string) => query(
  `UPDATE policy_decisions SET resolved_value = $2 WHERE tenant_id = $1 AND key = 'provision_cuotas_patronales'`, [f.tenantId, value]);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1099 · conserved');
  scope = entityScope(f.tenantId, f.entityId);
  sister = (await crearEntidadHermana(f, 'MNE-001-1099 · conserved, the sister')).entityId;
  await seedPolicies(scope);
  await resolvePolicy(scope, 'provision_cuotas_patronales', 'mensual_al_cierre', f.userId, 'test');
  const schedule = randomUUID();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start)
     VALUES ($1, $2, $3, 'Weekly', 'weekly', 'MX', '2026-01-01')`, [schedule, f.tenantId, f.entityId]);
  for (let w = 0; w < WORKERS; w++) {
    workers.push(randomUUID());
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, status, country_code, rfc, curp, nss, sbc, ssn_encrypted)
       VALUES ($1, $2, $3, $4, 'Worker', $4, '2024-01-01', 'active', 'MX', 'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901', 500, 'none')`,
      [workers[w], f.tenantId, f.entityId, `C-${w}`]);
  }
  for (const [r, week] of WEEKS.entries()) {
    const period = randomUUID();
    runs.push(randomUUID());
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year)
       VALUES ($1, $2, $3, $4, $5, $5, 2026)`, [period, f.tenantId, schedule, week.start, week.end]);
    await query(
      `INSERT INTO pay_runs (id, tenant_id, pay_period_id, status, tax_year_used, run_type) VALUES ($1, $2, $3, 'calculated', 2026, 'regular')`,
      [runs[r], f.tenantId, period]);
    for (const worker of workers) {
      await query(
        `INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, net_pay) VALUES ($1, $2, $3, $4, 10000, 8500)`,
        [randomUUID(), f.tenantId, runs[r], worker]);
    }
  }
}, 180_000);
afterAll(() => closeDatabase());

/** Nothing booked, every run calculated, everybody here, and the quotas of the case. */
async function reset(cents: (run: number, worker: number) => number): Promise<void> {
  await query('DELETE FROM employer_tax_liabilities WHERE tenant_id = $1', [f.tenantId]);
  await query(`UPDATE pay_runs SET status = 'calculated', voided_at = NULL, void_reason = NULL WHERE tenant_id = $1`, [f.tenantId]);
  await query(`UPDATE employees SET entity_id = $2, country_code = 'MX' WHERE tenant_id = $1`, [f.tenantId, f.entityId]);
  for (const [r, run] of runs.entries()) for (const [w, worker] of workers.entries()) {
    await query('UPDATE paychecks SET imss_employer = $3, infonavit_employer = $3 WHERE pay_run_id = $1 AND employee_id = $2',
      [run, worker, (cents(r, w) / 100).toFixed(2)]);
  }
}

const rowsNow = async (): Promise<string[]> => (await query<{ row: string }>(
  `SELECT concat_ws(' ', tax_type, COALESCE(pay_run_id::text, 'month'), period_start::text, period_end::text, amount::text, status) AS row
     FROM employer_tax_liabilities WHERE tenant_id = $1 ORDER BY 1`, [f.tenantId])).rows.map((r) => r.row);

/** Cents of each tax and month, deposited and pending together. */
async function totals(): Promise<Record<string, number>> {
  const { rows } = await query<{ key: string; cents: string }>(
    `SELECT concat_ws(' ', tax_type, to_char(period_start, 'YYYY-MM')) AS key, (SUM(amount) * 100)::bigint::text AS cents
       FROM employer_tax_liabilities WHERE tenant_id = $1 GROUP BY 1`, [f.tenantId]);
  return Object.fromEntries(rows.map((r) => [r.key, Number(r.cents)]));
}

/** How many times each payslip is in what each month owes: `tax month run worker`. */
async function counted(): Promise<Map<string, number>> {
  const sums = await totals();
  const found = new Map<string, number>();
  for (const tax of TAXES) for (const month of ['2026-02', '2026-03', '2026-04']) {
    let rest = sums[`${tax} ${month}`] ?? 0;
    for (let p = 0; p < runs.length * WORKERS; p++) {
      const digit = rest % 16;
      rest = (rest - digit) / 16;
      const days = WEEKS[Math.floor(p / WORKERS)].days[month] ?? 0;
      const times = digit === 0 ? 0 : digit / days;
      expect([0, 1], `${tax} ${month}: run ${Math.floor(p / WORKERS)} worker ${p % WORKERS} is there ${times} times`).toContain(times);
      if (days > 0) found.set(`${tax} ${month} ${Math.floor(p / WORKERS)} ${p % WORKERS}`, times);
    }
    expect(rest, `${tax} ${month}: more than all the payslips`).toBe(0);
  }
  return found;
}

/** A generator with a seed: the case that fails is the case that runs again. */
function dice(seed: number): (n: number) => number {
  let a = seed;
  return (n) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

const bookAgain = (run: number) => acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: runs[run] });
const backfill = (apply: boolean) => resplitStraddlingLiabilities(f.tenantId, { apply });
const depositOne = async (roll: (n: number) => number): Promise<string> => {
  const { rows } = await query<{ id: string; row: string }>(
    `SELECT id, concat_ws(' ', CASE WHEN pay_run_id IS NULL THEN 'month' ELSE 'run' END, tax_type, period_start::text) AS row
       FROM employer_tax_liabilities WHERE tenant_id = $1 AND status = 'pending' ORDER BY tax_type, period_start, pay_run_id NULLS FIRST`, [f.tenantId]);
  if (rows.length === 0) return 'deposit nothing';
  const { id, row } = rows[roll(rows.length)];
  await query(`UPDATE employer_tax_liabilities SET status = 'deposited' WHERE id = $1`, [id]);
  return `deposit ${row}`;
};

/** Runs one sequence of `acts` acts and checks each one. `distinct`: each payslip can be told in the sums. */
async function sequence(seed: number, acts: number, distinct: boolean, seen: Record<string, number>): Promise<void> {
  const roll = dice(seed);
  // With 16 ** place each payslip has a digit of its own; 7 days, so that no share is rounded.
  await reset((r, w) => 7 * (distinct ? 16 ** place(r, w) : 1000));
  const status = runs.map(() => 'calculated');
  const here = workers.map(() => true);
  let mode = roll(2) === 0 ? 'por_corrida' : 'mensual_al_cierre';
  await setMode(mode);
  const said: string[] = [`seed ${seed}: ${mode}`];
  /** A quota nobody had booked, of a worker who was elsewhere at the approval and is here now: adding the month again books it, once. */
  const atLast = (key: string, before: Map<string, number>, times: number) =>
    times === 1 && before.get(key) === 0 && here[Number(key.split(' ')[3])] && status[Number(key.split(' ')[2])] === 'approved';
  const tally = (what: string) => { seen[what] = (seen[what] ?? 0) + 1; };
  const what = () => said.join(' · ');

  /** One act of booking again: nothing of anybody goes, nothing is there twice, and a refusal writes nothing. */
  const again = async (act: () => Promise<boolean>) => {
    const [rows, before, sums] = [await rowsNow(), distinct ? await counted() : null, await totals()];
    const refused = await act();
    if (refused) expect(await rowsNow(), what()).toEqual(rows);
    tally(refused ? 'refused' : 'booked');
    if (before) {
      for (const [key, times] of await counted()) {
        if (!atLast(key, before, times)) expect(times, `${what()}: ${key}`).toBe(before.get(key));
      }
    } else {
      const after = await totals();
      for (const [key, cents] of Object.entries(after)) {
        const all = WEEKS.reduce((sum, week, r) => sum + (status[r] === 'approved' ? 1000 * WORKERS * (week.days[key.split(' ')[1]] ?? 0) : 0), 0);
        expect(cents, `${what()}: ${key}`).toBeLessThanOrEqual(all);
      }
      for (const [key, cents] of Object.entries(sums)) expect(after[key] ?? 0, `${what()}: ${key}`).toBeGreaterThanOrEqual(cents);
    }
  };
  const byService = (run: number) => async () => {
    try {
      await bookAgain(run);
      return false;
    } catch (err) {
      if (!(err instanceof QuotasUndetermined)) throw err;
      return true;
    }
  };

  for (let i = 0; i < acts; i++) {
    const act = roll(12);
    const run = roll(runs.length);
    if (act < 3) {
      const next = status.indexOf('calculated');
      if (next < 0) continue;
      said.push(`approve ${next}`);
      const [before, settled] = [distinct ? await counted() : null, new Set((await rowsNow()).filter((r) => r.includes(' month ') && !r.endsWith('pending')).map((r) => `${r.split(' ')[0]} ${r.split(' ')[2].slice(0, 7)}`))];
      await approvePayRun(runs[next], f.userId, scope);
      status[next] = 'approved';
      if (!before) continue;
      for (const [key, times] of await counted()) {
        const [tax, month, r, w] = key.split(' ');
        const owed = Number(r) === next ? Number(here[Number(w)] && !(mode === 'mensual_al_cierre' && settled.has(`${tax} ${month}`))) : before.get(key)!;
        if (Number(r) === next || !atLast(key, before, times)) expect(times, `${what()}: ${key}`).toBe(owed);
      }
    } else if (act < 5) said.push(await depositOne(roll));
    else if (act === 5) await setMode(said[said.push(mode = mode === 'por_corrida' ? 'mensual_al_cierre' : 'por_corrida') - 1]);
    else if (act < 8) {
      const w = roll(WORKERS);
      here[w] = !here[w];
      said.push(`worker ${w} ${here[w] ? 'comes back' : 'leaves'}`);
      // The first one goes to a company abroad: the record says another country too.
      await query('UPDATE employees SET entity_id = $2, country_code = $3 WHERE id = $1',
        [workers[w], here[w] ? f.entityId : sister, here[w] || w > 0 ? 'MX' : 'US']);
    } else if (act < 10) {
      if (status[run] !== 'approved') continue;
      said.push(`book ${run} again, twice`);
      await again(byService(run));
      const once = await rowsNow();
      await again(byService(run));
      expect(await rowsNow(), what()).toEqual(once);
    } else if (act === 10) {
      said.push('backfill, rehearsed and applied twice');
      const before = await rowsNow();
      const census = await backfill(false);
      expect(await rowsNow(), what()).toEqual(before);
      let applied: Awaited<ReturnType<typeof backfill>> = [];
      await again(async () => { applied = await backfill(true); return applied.length > 0 && applied.every((r) => r.outcome === 'undetermined'); });
      // The rehearsal does not see what the runs before it would have written.
      expect(applied[0]?.outcome, what()).toBe(census[0]?.outcome);
      const once = await rowsNow();
      const second = await backfill(true);
      expect(await rowsNow(), what()).toEqual(once);
      expect(second.filter((r) => r.outcome === 'resplit'), what()).toEqual([]);
    } else {
      if (status[run] !== 'approved') continue;
      said.push(`void ${run}`);
      const [rows, before] = [await rowsNow(), distinct ? await counted() : null];
      try {
        await voidPayRun(scope, runs[run], { userId: f.userId, reason: 'test' });
      } catch (err) {
        if (!(err instanceof ConflictError)) throw err;
        expect(await rowsNow(), what()).toEqual(rows);
        tally('void refused');
        continue;
      }
      status[run] = 'voided';
      tally('voided');
      if (!before) continue;
      for (const [key, times] of await counted()) {
        if (!atLast(key, before, times)) expect(times, `${what()}: ${key}`).toBe(Number(key.split(' ')[2]) === run ? 0 : before.get(key));
      }
    }
  }
}

describe('what is deposited plus what is pending, by worker and month', () => {
  // Before the split each run was booked whole, in the month it ends in: 7 days of each payslip, in its row or in the month's.
  it.each(['por_corrida', 'mensual_al_cierre'])('of what an earlier version booked whole (%s): each payslip is there once after the backfill, whatever was paid and whoever left', async (mode) => {
    const outcomes = new Set<string>();
    for (const paid of ['nothing', '2026-03', '2026-04']) for (const left of [[], [0], [1], [0, 1]]) for (const late of [[0, 1, 2, 3], [0, 2, 3], [0, 1], [2]]) for (const only of [0, 3]) for (const same of [false, true]) {
      // The second worker is paid from the run `only` on: from the fourth, none of the runs across two months has them.
      // `same`: every payslip of 500.00, where a total that adds up says the least of whom and what it counted.
      const cents = (r: number, w: number) => (w === 1 && r < only ? 0 : same ? 500_00 : 7 * 16 ** place(r, w));
      await reset(cents);
      await setMode(mode);
      await query(`UPDATE pay_runs SET status = 'approved' WHERE id = ANY($1::uuid[])`, [late.map((r) => runs[r])]);
      const whole = late.map((r) => ({ run: runs[r], ...WEEKS[r], cents: cents(r, 0) + cents(r, 1) }));
      for (const tax of TAXES) {
        if (mode === 'por_corrida') {
          for (const x of whole) await query(
            `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, pay_run_id, tax_type, jurisdiction, period_start, period_end, amount, status)
             VALUES ($1, $2, $3, $4, 'MX', $5, $6, $7, 'pending')`, [f.tenantId, f.entityId, x.run, tax, x.start, x.end, (x.cents / 100).toFixed(2)]);
        } else {
          for (const [month, end] of [['2026-03', '2026-03-31'], ['2026-04', '2026-04-30']]) {
            const cents = whole.filter((x) => x.end.startsWith(month)).reduce((sum, x) => sum + x.cents, 0);
            if (cents > 0) await query(
              `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, pay_run_id, tax_type, jurisdiction, period_start, period_end, amount, status)
               VALUES ($1, $2, NULL, $3, 'MX', $4, $5, $6, 'pending')`, [f.tenantId, f.entityId, tax, `${month}-01`, end, (cents / 100).toFixed(2)]);
          }
        }
      }
      await query(`UPDATE employer_tax_liabilities SET status = 'deposited' WHERE tenant_id = $1 AND to_char(period_end, 'YYYY-MM') = $2`, [f.tenantId, paid]);
      for (const w of left) await query('UPDATE employees SET entity_id = $2 WHERE id = $1', [workers[w], sister]);
      const what = `paid ${paid}, left ${left.join(' and ')}, runs ${late.join(', ')}, the second worker from ${only}${same ? ', all of 500.00' : ''}`;
      const owed = async () => Object.entries(await totals()).reduce<Record<string, number>>((sum, [key, cents]) => {
        const [tax] = key.split(' ');
        return { ...sum, [tax]: (sum[tax] ?? 0) + cents };
      }, {});
      const before = await owed();
      const results = await backfill(true);
      for (const r of results) outcomes.add(r.outcome);
      expect(await owed(), what).toEqual(before);
      if (!same && paid === 'nothing' && left.length === 0) for (const [key, times] of await counted()) expect(times, `${what}: ${key}`).toBe(Number(late.includes(Number(key.split(' ')[2])) && cents(Number(key.split(' ')[2]), Number(key.split(' ')[3])) > 0));
      const once = await rowsNow();
      await backfill(true);
      expect(await rowsNow(), what).toEqual(once);
    }
    expect([...outcomes]).toEqual(expect.arrayContaining(['resplit', mode === 'por_corrida' ? 'skipped_settled' : 'undetermined']));
  }, 180_000);

  it.each([[true, 'each payslip with a quota of its own', 90], [false, 'every payslip with the same quota', 40]])(
    'is the same after a run is booked again, in sequences made at random (distinct: %s, %s)', async (distinct, _how, sequences) => {
      const seen: Record<string, number> = {};
      for (let seed = 1; seed <= sequences; seed++) await sequence(seed, 16, distinct, seen);
      // The sequences reach every outcome: none of the checks above passed for want of a case.
      for (const what of ['booked', 'refused', 'voided', 'void refused']) expect(seen[what] ?? 0, JSON.stringify(seen)).toBeGreaterThan(5);
    }, 600_000);
});
