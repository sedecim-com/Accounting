import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { registerPtuCommand } from '../../src/cli/ptu-command.js';
import { proposePtuAtClose } from '../../src/services/accruals/ptu.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-943 (#1419) · THE PTU OF 2026 SPLIT PER WORKER, FROM THE PAYCHECKS
//
// The hand case of the unit spec, read from a migrated Postgres: `ptu close`
// proposes 110,600.00 (base 1,106,000.00 at the 10 % of migration 353), and
// twelve approved monthly runs pay salary to A (500 a day all year), B (300 a
// day all year) and C (200 a day from 3 September: 120 days), and to D, the
// general manager, named --excluded. A's overtime is not salary (LFT art.
// 124), and neither is a run that was calculated but never approved. B was
// paid PTU of 30,000, 33,000 and 36,000 in May 2024, 2025 and 2026, so its cap
// is that average, 33,000.00, above its 27,000.00 of three months. The draft
// is not posted, so the provision holds nothing and the sheet says so; once
// a posted entry credits it with the distributed total, the sheet ties.
// ============================================================

let f: Fixture;
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };
interface CliResult { exitCode?: number; out: string; err: string }

async function cli(argv: string[], fx: Fixture): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerPtuCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', fx.entityId, '-t', fx.tenantId]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

const ymd = (y: number, m: number, d: number): string => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const lastDay = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();

async function employee(fx: Fixture, number: string, hired: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, status,
       country_code, rfc, tipo_regimen_sat, salary_type, currency_code)
     VALUES ($1, $2, $3, $4, 'Worker', $4, $5, 'active', 'MX', 'XAXX010101000', '02', 'salary', 'MXN')`,
    [id, fx.tenantId, fx.entityId, number, hired]
  );
  return id;
}

/** One run over a period of `schedule`, with one paycheck per worker and its earning lines. */
async function run(
  fx: Fixture, schedule: string, period: [string, string, string], status: string,
  pay: Array<{ employee: string; lines: Array<[string, number]> }>
): Promise<void> {
  const periodId = uuidv4();
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $6, EXTRACT(YEAR FROM $6::date), 'draft')`,
    [periodId, fx.tenantId, schedule, ...period]
  );
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', $4, 2026, $5)`,
    [runId, fx.tenantId, periodId, status, fx.userId]
  );
  for (const p of pay) {
    const paycheck = uuidv4();
    const gross = p.lines.reduce((s, [, a]) => s + a, 0);
    await query(
      `INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, net_pay) VALUES ($1, $2, $3, $4, $5, $5)`,
      [paycheck, fx.tenantId, runId, p.employee, gross]
    );
    for (const [type, amount] of p.lines) {
      await query('INSERT INTO paycheck_earnings (paycheck_id, earning_type, amount) VALUES ($1, $2, $3)', [paycheck, type, amount]);
    }
  }
}

interface Row {
  employee_number: string | null; status: string; days: number; wages: string; share: string;
  three_months_salary: string; prior_average: string; cap: string; paid: string; over_cap: string;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-943 · ptu allocate');
  await seedPolicies({ tenantId: f.tenantId });
  await query(
    `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, period_type, status)
     VALUES ($1, $2, $3, 13, 'Year-end adjustments 2026', '2026-12-31', '2026-12-31', 'adjustment', 'open')`,
    [uuidv4(), f.fiscalYearId, f.entityId]
  );
  await proposePtuAtClose(entityScope(f.tenantId, f.entityId), {
    year: 2026, userId: f.userId,
    figures: { accumulableIncome: '5000000', authorizedDeductions: '3800000', nonDeductibleExemptPay: '94000', source: 'Annual computation 2026' },
  });

  const schedule = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'MX', '2024-01-01', true)`,
    [schedule, f.tenantId, f.entityId]
  );
  const [a, b, c, d] = [
    await employee(f, 'A', '2020-01-01'), await employee(f, 'B', '2020-01-01'),
    await employee(f, 'C', '2026-09-03'), await employee(f, 'D', '2018-01-01'),
  ];
  for (let m = 1; m <= 12; m++) {
    const days = lastDay(2026, m);
    const pay = [
      { employee: a, lines: [['salary', 500 * days], ...(m === 3 ? [['overtime', 5000]] : [])] as Array<[string, number]> },
      { employee: b, lines: [['salary', 300 * days]] as Array<[string, number]> },
      { employee: d, lines: [['salary', 2000 * days]] as Array<[string, number]> },
      ...(m >= 9 ? [{ employee: c, lines: [['salary', 200 * (m === 9 ? 28 : days)]] as Array<[string, number]> }] : []),
    ];
    await run(f, schedule, [ymd(2026, m, 1), ymd(2026, m, days), ymd(2026, m, days)], m === 12 ? 'paid' : 'approved', pay);
  }
  // A run calculated and never approved: its salary is not earned for the sheet.
  await run(f, schedule, ['2026-12-20', '2026-12-31', '2026-12-31'], 'calculated', [{ employee: a, lines: [['salary', 99999]] }]);
  for (const [y, amount] of [[2024, 30000], [2025, 33000], [2026, 36000]]) {
    await run(f, schedule, [ymd(y, 5, 2), ymd(y, 5, 2), ymd(y, 5, 29)], 'paid', [{ employee: b, lines: [['ptu', amount]] }]);
  }
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('ptu allocate, the PTU of 2026 per worker', () => {
  it('splits the 110,600.00 of the close by days and salary, caps each share and shows what is left', async () => {
    const r = await cli(['ptu', 'allocate', '--year', '2026', '--excluded', 'D', '--eventual', 'C', '--json'], f);
    expect(r.err).toBe('');
    expect(r.exitCode).toBe(0);
    const rows = (JSON.parse(r.out) as { rows: Row[] }).rows;
    const pick = (row: Row) => [row.employee_number, row.status, row.days, row.wages, row.share, row.cap, row.paid, row.over_cap];
    expect(rows.map(pick)).toEqual([
      ['A', 'participates', 365, '182500.0000', '55683.97', '45000.00', '45000.00', '10683.97'],
      ['B', 'participates', 365, '109500.0000', '42908.97', '33000.00', '33000.00', '9908.97'],
      ['C', 'participates', 120, '24000.0000', '12007.06', '18000.00', '12007.06', '0.00'],
      ['D', 'excluded', 365, '730000.0000', '0.00', '180000.00', '0.00', '0.00'],
      [null, 'total', 850, null, '110600.00', null, '90007.06', '20592.94'],
    ]);
    expect(rows[1]).toMatchObject({ three_months_salary: '27000.00', prior_average: '33000.00' });
  });

  it('says the provision does not hold what the sheet distributes, and that the PTU history starts in 2024', async () => {
    const r = await cli(['ptu', 'allocate', '--year', '2026', '--excluded', 'D', '--eventual', 'C'], f);
    expect(r.exitCode).toBe(0);
    expect(r.err).toContain('distributed 90007.06, left by the caps 20592.94; the PTU provision holds 0.00');
    expect(r.err).toContain('The PTU provision holds 0.00 at the end of 2026 and the sheet distributes 90007.06');
    expect(r.err).toContain('The ledger holds no paid run from 2024');
  });

  it('refuses a worker it does not find, and a year without its close', async () => {
    const unknown = await cli(['ptu', 'allocate', '--year', '2026', '--excluded', 'Z9'], f);
    expect(unknown.exitCode).not.toBe(0);
    expect(unknown.err).toContain('Z9: no worker with that number was paid salary in 2026');
    const sister = await crearEntidadHermana(f, 'MNE-001-943 · no close');
    const none = await cli(['ptu', 'allocate', '--year', '2026'], sister);
    expect(none.exitCode).not.toBe(0);
    expect(none.err).toContain('The PTU of 2026 has no live entry: run `mnemosine ptu close --year 2026` first');
  });

  it('ties to the provision once it holds the distributed 90,007.06, and says nothing of it then', async () => {
    await createJournalEntry(f.entityId, '2026-12-31', JournalEntryType.ADJUSTING, 'PTU provision, capped', [
      { account_id: f.cuentas['6117'], debit_amount: '90007.0600', credit_amount: null, description: 'PTU' },
      { account_id: f.cuentas['2205'], debit_amount: null, credit_amount: '90007.0600', description: 'PTU' },
    ], f.userId, { autoPost: true });
    const r = await cli(['ptu', 'allocate', '--year', '2026', '--excluded', 'D', '--eventual', 'C'], f);
    expect(r.exitCode).toBe(0);
    expect(r.err).toContain('the PTU provision holds 90007.06');
    expect(r.err).not.toContain('and the sheet distributes');
  });
});
