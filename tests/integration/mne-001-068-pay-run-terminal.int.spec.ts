import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { registerPayRunCommand } from '../../src/cli/pay-run-command.js';
import { registerPayCalendarCommand } from '../../src/cli/pay-schedule-command.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';

// ============================================================
// MNE-001-068 (#306, part 2/4) · A FORTNIGHT RUN FROM THE TERMINAL
//
// create → calculate → approve, driven through the CLI leaves against a
// migrated Postgres. The figures are the engine's (061/063/064/067 on main);
// what this pins is that the terminal reaches them through the same services
// as REST, inside the entity scope, and that a sealed run stays sealed.
// ============================================================

// State payroll tax rates are a GLOBAL catalog; this file seeds one.
apartarCatalogos('mx_isn_tasas_estatales');

let f: Fixture;
let sibling: Fixture;
let email: string;
let periodId: string;
let siblingPeriodId: string;
let employees: string[];
let runId: string;
let inputsFile: string;
let ownSchedule: string;

const plain = {
  dim: (x: string) => x, bold: (x: string) => x, cyan: (x: string) => x,
  red: (x: string) => x, green: (x: string) => x, yellow: (x: string) => x,
};

interface CliResult { exitCode?: number; out: string; err: string; errs: unknown[] }

async function cli(argv: string[], fx: Fixture = f, family = 'pay-run'): Promise<CliResult> {
  let exitCode: number | undefined;
  const out: string[] = [];
  const err: string[] = [];
  const errs: unknown[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    const deps = {
      palette: plain,
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { errs.push(e); },
      confirm: async () => true,
    };
    registerPayRunCommand(p, deps);
    registerPayCalendarCommand(p, deps);
    await p.parseAsync(['node', 'mnemosine', family, ...argv, '-e', fx.entityId, '-t', fx.tenantId, '-u', email]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return { exitCode, out: out.join(''), err: err.join(''), errs };
}

const rowsOf = (r: CliResult): Array<Record<string, unknown>> =>
  (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows;

// #587, #613: the calendar is created with the terminal leaves, not with SQL, so
// this spec runs a fortnight with nothing but the commands an accountant has.
async function schedule(fx: Fixture): Promise<string> {
  const r = await cli(['create', '--name', 'Quincenal', '--frequency', 'quincenal', '--country', 'MX',
    '--first-start', '2026-07-01', '--json'], fx, 'pay-schedule');
  expect(r.exitCode, String(r.errs[0])).toBe(0);
  return String(rowsOf(r)[0].id);
}

/** The next fortnight of the schedule: July 1-15 first, then July 16-31. */
async function period(fx: Fixture, scheduleId: string): Promise<string> {
  const r = await cli(['create', '--schedule', scheduleId, '--count', '1', '--json'], fx, 'pay-period');
  expect(r.exitCode, String(r.errs[0])).toBe(0);
  return String(rowsOf(r)[0].id);
}

async function employee(scheduleId: string, number: string, sbc: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat,
       work_state, pay_schedule_id, salary_type, currency_code)
     VALUES ($1, $2, $3, $4, 'Trabajador', $4, '2024-01-01', 'active', 'MX', 'XAXX010101000',
       'XAXX010101HDFXXX01', '12345678901', $5, '01', '02', 'JA', $6, 'salary', 'MXN')`,
    [id, f.tenantId, f.entityId, number, sbc, scheduleId]
  );
  return id;
}

const runStatus = async (id: string): Promise<string> =>
  (await query<{ status: string }>('SELECT status FROM pay_runs WHERE id = $1', [id])).rows[0].status;

const liabilities = async (id: string) =>
  (await query<{ tax_type: string; amount: string }>(
    'SELECT tax_type, amount::text AS amount FROM employer_tax_liabilities WHERE pay_run_id = $1 ORDER BY tax_type',
    [id]
  )).rows;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-068 · pay run from the terminal');
  await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927
  sibling = await crearEntidadHermana(f, 'MNE-001-068 · sibling');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await query(
    `INSERT INTO mx_isn_tasas_estatales (estado, vigencia_desde, vigencia_hasta, tasa, regimen, exencion_mensual, fundamento)
     VALUES ('JA', '2026-01-01', NULL, 0.03, 'tasa_plana', NULL, 'Ley de Hacienda del Estado de Jalisco, art. 39')`
  );
  const own = await schedule(f);
  ownSchedule = own;
  periodId = await period(f, own);
  siblingPeriodId = await period(sibling, await schedule(sibling));
  employees = [await employee(own, 'Q-001', '400.0000'), await employee(own, 'Q-002', '650.0000')];
  inputsFile = join(mkdtempSync(join(tmpdir(), 'mne068-')), 'inputs.json');
  writeFileSync(
    inputsFile,
    JSON.stringify({
      employee_inputs: [
        { employee_id: employees[0], earnings: [{ earning_type: 'salary', amount: 6000, cfdi_clave_sat: '001' }] },
        { employee_id: employees[1], earnings: [{ earning_type: 'salary', amount: 9750, cfdi_clave_sat: '001' }] },
      ],
    })
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('pay-run create · calculate · approve from the terminal', () => {
  it('create over a sibling company period answers not found and writes no run', async () => {
    const r = await cli(['create', '--period', siblingPeriodId, '--json']);
    expect(r.exitCode, String(r.errs[0])).toBe(3);
    const { rows } = await query('SELECT 1 FROM pay_runs WHERE pay_period_id = $1', [siblingPeriodId]);
    expect(rows).toEqual([]);
  });

  it('create writes a draft run over the own period, with the tax year of the period', async () => {
    const r = await cli(['create', '--period', periodId, '--json']);
    expect(r.exitCode, String(r.errs[0])).toBe(0);
    const [row] = rowsOf(r);
    runId = String(row.id);
    expect(row.status).toBe('draft');
    expect(row.tax_year).toBe(2026);
  });

  // MNE-001-659: a period holds one regular run, and the terminal says which.
  it('a second regular create over the same period is blocked, names the run and writes none', async () => {
    const r = await cli(['create', '--period', periodId, '--json']);
    expect(r.exitCode).toBe(5);
    expect(r.errs[0]).toMatchObject({
      key: 'payrun.create.regular_run_exists',
      params: { period: periodId, run: runId, status: 'draft' },
    });
    const { rows } = await query<{ id: string }>('SELECT id FROM pay_runs WHERE pay_period_id = $1', [periodId]);
    expect(rows).toEqual([{ id: runId }]);
  });

  it('calculate writes one paycheck per employee, with the employer IMSS quota, and totals the run', async () => {
    const r = await cli(['calculate', runId, '--file', inputsFile, '--json']);
    expect(r.exitCode, String(r.errs[0])).toBe(0);
    const [row] = rowsOf(r);
    expect(row.status).toBe('calculated');
    expect(row.employees).toBe(2);
    const { rows } = await query<{ imss_employer: string; net_pay: string }>(
      'SELECT imss_employer::text AS imss_employer, net_pay::text AS net_pay FROM paychecks WHERE pay_run_id = $1',
      [runId]
    );
    expect(rows).toHaveLength(2);
    for (const p of rows) expect(new Decimal(p.imss_employer).gt(0)).toBe(true);
    const net = rows.reduce((s, p) => s.plus(p.net_pay), new Decimal(0));
    expect(new Decimal(String(row.net_pay)).equals(net)).toBe(true);
  });

  it('approve --dry-run shows the liability and writes nothing', async () => {
    const r = await cli(['approve', runId, '--dry-run', '--json']);
    expect(r.exitCode, String(r.errs[0])).toBe(0);
    const [row] = rowsOf(r);
    expect(row.dry_run).toBe(true);
    expect((row.liabilities as unknown[]).length).toBeGreaterThan(0);
    expect(await runStatus(runId)).toBe('calculated');
    expect(await liabilities(runId)).toEqual([]);
  });

  it('approve seals the run, and the employer IMSS liability is the sum of its paychecks', async () => {
    const r = await cli(['approve', runId, '--yes', '--idempotency-key', `k-${runId}`, '--json']);
    expect(r.exitCode, String(r.errs[0])).toBe(0);
    expect(await runStatus(runId)).toBe('approved');
    const { rows } = await query<{ total: string }>(
      'SELECT SUM(imss_employer)::text AS total FROM paychecks WHERE pay_run_id = $1',
      [runId]
    );
    const imss = (await liabilities(runId)).filter((l) => l.tax_type === 'imss_employer');
    expect(imss).toHaveLength(1);
    expect(new Decimal(imss[0].amount).equals(rows[0].total)).toBe(true);
    expect((await liabilities(runId)).map((l) => l.tax_type)).toContain('isn');
  });

  it('a retry with the same key returns the recorded result instead of refusing', async () => {
    const r = await cli(['approve', runId, '--yes', '--idempotency-key', `k-${runId}`, '--json']);
    expect(r.exitCode, String(r.errs[0])).toBe(0);
    expect(rowsOf(r)[0].repeated).toBe(true);
  });

  it('an approved run is not calculated again: blocked, and it stays approved', async () => {
    const r = await cli(['calculate', runId, '--file', inputsFile, '--json']);
    expect(r.exitCode).toBe(5);
    expect(await runStatus(runId)).toBe('approved');
  });

  // #586: the leaves above run in this process, whose module graph is the
  // spec's. Only a spawned binary proves that `mnemosine` itself loads the
  // calculators: before the fix this exited with `No tax calculator
  // registered for MX:isr`.
  it('the real binary calculates a second fortnight, with ISR, IMSS and INFONAVIT', async () => {
    const second = await period(f, ownSchedule);
    const created = await cli(['create', '--period', second, '--json']);
    expect(created.exitCode, String(created.errs[0])).toBe(0);
    const secondRun = String(rowsOf(created)[0].id);

    const root = resolve(__dirname, '..', '..');
    // The source entry, not dist/cli/mnemosine.js: the package bin is compiled
    // from this same module, and a spec must not depend on a prior build.
    const r = spawnSync('npx', ['tsx', join(root, 'src', 'cli', 'mnemosine.ts'),
      'pay-run', 'calculate', secondRun, '--file', inputsFile, '--json',
      '-e', f.entityId, '-t', f.tenantId, '-u', email], {
      cwd: root,
      encoding: 'utf-8',
      timeout: 120_000,
      env: { ...process.env, HOME: mkdtempSync(join(tmpdir(), 'mne068-home-')), NO_COLOR: '1', MNEMOSINE_LOCALE: 'en-US' },
    });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(await runStatus(secondRun)).toBe('calculated');

    const { rows } = await query<{ tax_type: string }>(
      `SELECT DISTINCT t.tax_type FROM paycheck_taxes t
         JOIN paychecks p ON p.id = t.paycheck_id
        WHERE p.pay_run_id = $1`,
      [secondRun]
    );
    const taxes = rows.map((x) => x.tax_type);
    for (const tax of ['isr', 'imss', 'infonavit']) expect(taxes).toContain(tax);
  }, 180_000);
});
