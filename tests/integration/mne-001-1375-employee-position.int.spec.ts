import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase, query } from '../../src/database/connection.js';
import { registerEmployeeCommand } from '../../src/cli/employee-command.js';
import { registerPtuCommand } from '../../src/cli/ptu-command.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import { auditLogMiddleware } from '../../src/api/rest/middleware/audit.js';
import { proposePtuAtClose } from '../../src/services/accruals/ptu.js';
import { drainAttestations, postJournalEntry } from '../../src/services/accounting/posting.js';
import { addCalendarDays } from '../../src/utils/calendar-date.js';
import { todayFor } from '../../src/services/policy/today.js';
import { entityScope } from '../../src/database/scope.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { setEmployeeFiscalData, terminateEmployee } from '../../src/services/payroll/common/employee-service.js';
import type { AppError } from '../../src/utils/errors.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';

// ============================================================
// MNE-001-1375 (#1379) · THE POSITION OF AN EMPLOYEE HAS A WRITER
//
// N, hired on 1 January 2025 at 500 a day, is the only worker of 2025, so the
// whole PTU, 10 % of 600,000.00, is their share: 60,000.00. Three months of
// salary are 45,000.00. S, a cashier with more than three years, received
// 50,000.00, 55,000.00 and 60,000.00 of PTU in 2023, 2024 and 2025: 55,000.00
// on average, which is the cap of N once N is a cashier (LFT art. 127 fr. VIII).
// ============================================================

let f: Fixture;
let srv: Servidor;
let email: string;
let schedule: string;
let dir: string;
const plain = Object.fromEntries(['dim', 'bold', 'cyan', 'red', 'green', 'yellow'].map((k) => [k, (x: string) => x])) as never;

interface CliResult { exitCode?: number; out: string; err: string }
async function cli(...argv: string[]): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const out = vi.spyOn(process.stdout, 'write').mockImplementation((c) => { r.out += String(c); return true; });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation((c) => { r.err += String(c); return true; });
  try {
    const p = new Command('mnemosine').exitOverride();
    const deps = {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    };
    registerEmployeeCommand(p, deps);
    registerPtuCommand(p, deps);
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', f.entityId, '-t', f.tenantId, '-u', email]).catch((e: unknown) => {
      r.err += (e as Error).message;
    });
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
  return r;
}
const rowOf = (r: CliResult): Record<string, unknown> => (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows[0];

function record(name: string, fields: Record<string, unknown>): string {
  const file = path.join(dir, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(fields));
  return file;
}
const person = (number: string, more: Record<string, unknown> = {}) => ({
  employee_number: number, first_name: 'Worker', last_name: number, country_code: 'MX', rfc: 'RUAA900101AB1', ...more,
});

const idOf = async (number: string): Promise<string> =>
  (await query<{ id: string }>('SELECT id FROM employees WHERE entity_id = $1 AND employee_number = $2', [f.entityId, number])).rows[0].id;

/** What the trail keeps of the position of an employee, oldest first. */
async function history(number: string): Promise<unknown[]> {
  const { rows } = await query<{ action: string; before: string | null; position: string; since: string; who: string }>(
    `SELECT action, old_values->>'puesto' AS before, new_values->>'puesto' AS position, new_values->>'position_from' AS since, user_id AS who
       FROM audit_log WHERE entity_type = 'employees' AND entity_id = $1 AND legal_entity_id = $2 ORDER BY "timestamp"`,
    [await idOf(number), f.entityId]
  );
  for (const row of rows) expect(row.who).toBe(f.userId);
  return rows.map((r) => [r.action, r.before, r.position, r.since]);
}

/** A paid run of the past, written as it stands: the sheet reads its earnings. */
async function pastRun(start: string, end: string, number: string, type: string, amount: number): Promise<void> {
  const [periodId, runId, paycheck] = [uuidv4(), uuidv4(), uuidv4()];
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $5, EXTRACT(YEAR FROM $5::date), 'draft')`,
    [periodId, f.tenantId, schedule, start, end]
  );
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by) VALUES ($1, $2, $3, 'regular', 'paid', 2025, $4)`,
    [runId, f.tenantId, periodId, f.userId]
  );
  await query('INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, net_pay) VALUES ($1, $2, $3, $4, $5, $5)',
    [paycheck, f.tenantId, runId, await idOf(number), amount]);
  await query('INSERT INTO paycheck_earnings (paycheck_id, earning_type, amount) VALUES ($1, $2, $3)', [paycheck, type, amount]);
}

const sheet = async () => {
  const read = ['ptu', 'allocate', '--year', '2025'];
  // The findings are for a person: `--json` leaves them out of stderr.
  return { asks: (await cli(...read)).err.includes('--position-average'), row: rowOf(await cli(...read, '--json')) };
};

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-1375-'));
  f = await crearInquilino('MNE-001-1375 position');
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  srv = await levantar([['/v1/payroll', express.Router().use(negotiateLocale, auditLogMiddleware, payrollRouter)]], {
    ...sesionDe(f), permissions: ['payroll:read', 'payroll:update', 'payroll:create'],
  });
  const year = uuidv4();
  await query(
    `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
     VALUES ($1, $2, 2025, '2025-01-01', '2025-12-31', true, 'open')`, [year, f.entityId]);
  await query(
    `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, period_type, status)
     VALUES ($1, $3, $4, 12, 'December 2025', '2025-12-01', '2025-12-31', 'regular', 'open'),
            ($2, $3, $4, 13, 'Year-end adjustments 2025', '2025-12-31', '2025-12-31', 'adjustment', 'open')`,
    [uuidv4(), uuidv4(), year, f.entityId]);
  schedule = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'MX', '2023-01-01', true)`, [schedule, f.tenantId, f.entityId]);
}, 120_000);

afterAll(async () => {
  await srv?.cerrar();
  fs.rmSync(dir, { recursive: true, force: true });
  await drainAttestations();
  await closeDatabase();
});

describe('MNE-001-1375 · the position is set with its date and stays in the history', () => {
  it('ACCEPTANCE: hiring sets it from the hire date, and a rehearsal leaves nothing', async () => {
    const file = record('S', person('S', { position: '  Cajera   de piso ' }));
    const rehearsed = await cli('employee', 'create', '--file', file, '--hire-date', '2020-01-01', '--dry-run');
    expect(rehearsed.exitCode).toBe(0);
    expect((await query(`SELECT 1 FROM audit_log WHERE tenant_id = $1 AND entity_type = 'employees'`, [f.tenantId])).rows).toEqual([]);

    expect((await cli('employee', 'create', '--file', file, '--hire-date', '2020-01-01')).exitCode).toBe(0);
    expect(await history('S')).toEqual([['create', null, 'Cajera de piso', '2020-01-01']]);
    expect(rowOf(await cli('employee', 'show', 'S', '--json'))).toMatchObject({ position: 'Cajera de piso' });
  });

  it('ACCEPTANCE: editing sets it from the date given, and the trail keeps the one before', async () => {
    await cli('employee', 'create', '--file', record('N', person('N')), '--hire-date', '2025-01-01');
    expect(await history('N')).toEqual([]);
    const edited = await cli('employee', 'edit', 'S', '--position', 'Cajera', '--position-from', '2021-03-01', '--reason', 'Name of the position', '--json');
    expect(edited.exitCode).toBe(0);
    expect(rowOf(edited)).toMatchObject({ puesto: 'Cajera', position_from: '2021-03-01' });
    expect(await history('S')).toEqual([
      ['create', null, 'Cajera de piso', '2020-01-01'], ['update', 'Cajera de piso', 'Cajera', '2021-03-01'],
    ]);
  });

  it('a position that begins before one already on file stays on the trail and does not replace the later one', async () => {
    // S has been 'Cajera' since 1 March 2021. What S did for some months of 2020 is recorded afterwards.
    const edited = await cli('employee', 'edit', 'S', '--position', 'Cajera de mostrador', '--position-from', '2020-06-01', '--json');
    expect(edited.exitCode, edited.err).toBe(0);
    expect(rowOf(edited)).toMatchObject({ puesto: 'Cajera de mostrador', position_from: '2020-06-01' });
    // The position on file is still the one that begins last, and the trail keeps the three with their days.
    expect(rowOf(await cli('employee', 'show', 'S', '--json'))).toMatchObject({ position: 'Cajera' });
    expect(await history('S')).toEqual([
      ['create', null, 'Cajera de piso', '2020-01-01'], ['update', 'Cajera de piso', 'Cajera', '2021-03-01'],
      ['update', null, 'Cajera de mostrador', '2020-06-01'],
    ]);
  });

  it('refuses a position that begins after the day the worker left, by key and in both languages', async () => {
    const scope = entityScope(f.tenantId, f.entityId);
    await cli('employee', 'create', '--file', record('L', person('L')), '--hire-date', '2024-01-01');
    await terminateEmployee(await idOf('L'), '2025-06-30', 'Resignation', scope);
    const refused = await cli('employee', 'edit', 'L', '--position', 'Cajera', '--position-from', '2025-07-01');
    expect(refused.exitCode).not.toBe(0);
    expect(refused.err).toContain('2025-06-30');
    const error = await setEmployeeFiscalData('L', { position: 'Cajera', position_from: '2025-07-01' }, scope, { userId: f.userId })
      .then(() => null, (e: unknown) => e as AppError);
    expect(error?.messageKey).toEqual({ key: 'payroll.employee.edit.position_from_after_leaving', params: { value: '2025-07-01', left: '2025-06-30' } });
    expect(error?.localized('en')).toBe('--position-from 2025-07-01 is after the leaving date of the employee (2025-06-30): a position is held while the job lasts. Nothing was written.');
    expect(error?.localized('es')).toBe('--position-from 2025-07-01 es posterior a la fecha de baja del empleado (2025-06-30): un puesto se ocupa mientras dura la relación de trabajo. No se escribió nada.');
    expect(await history('L')).toEqual([]);
    // The day of leaving is still a day of the job.
    expect((await cli('employee', 'edit', 'L', '--position', 'Cajera', '--position-from', '2025-06-30')).exitCode).toBe(0);
    expect(await history('L')).toEqual([['update', null, 'Cajera', '2025-06-30']]);
  });

  it('refuses a position without its date, a date without it, a day the job did not exist or has not come, and a text the CFDI does not take', async () => {
    const today = await todayFor({ tenantId: f.tenantId, entityId: f.entityId });
    const cases: Array<[string[], string]> = [
      [['--position', 'Cajera'], '--position-from'],
      [['--position-from', '2025-01-01'], '--position'],
      [['--position', 'Cajera', '--position-from', '2025-02-30'], '2025-02-30'],
      [['--position', 'Cajera', '--position-from', '2024-12-31'], '2025-01-01'],
      [['--position', 'Cajera', '--position-from', addCalendarDays(today, 1)], today],
      [['--position', 'Caja | piso', '--position-from', '2025-01-01'], 'Caja | piso'],
      [['--position', ' ', '--position-from', '2025-01-01'], '1 to 100 characters'],
      [['--position', 'x'.repeat(101), '--position-from', '2025-01-01'], 'x'.repeat(101)],
    ];
    for (const [flags, said] of cases) {
      const r = await cli('employee', 'edit', 'N', ...flags);
      expect(r.exitCode, flags.join(' ')).not.toBe(0);
      expect(r.err, flags.join(' ')).toContain(said);
    }
    expect(await history('N')).toEqual([]);
  });

  it('REST registers it with the same history, and refuses what the terminal refuses', async () => {
    const post = (more: Record<string, unknown>) => pedir(srv, 'POST', '/v1/payroll/employees', {
      entity_id: f.entityId, hire_date: '2026-02-01', ...person('R'), ...more,
    });
    expect((await post({ position: 'Caja | piso' })).status).toBe(422);
    expect((await post({ position: 'Almacenista' })).status).toBe(201);
    expect(await history('R')).toEqual([['create', null, 'Almacenista', '2026-02-01']]);
  });
});

describe('MNE-001-1375 · the PTU distribution takes it from the employee file', () => {
  beforeAll(async () => {
    for (let m = 1; m <= 12; m++) {
      const days = new Date(Date.UTC(2025, m, 0)).getUTCDate();
      const mm = String(m).padStart(2, '0');
      await pastRun(`2025-${mm}-01`, `2025-${mm}-${days}`, 'N', 'salary', 500 * days);
    }
    // The ledger covers 2023 to 2025.
    await pastRun('2023-01-01', '2023-01-01', 'S', 'salary', 1);
    for (const [y, amount] of [[2023, 50000], [2024, 55000], [2025, 60000]]) await pastRun(`${y}-05-02`, `${y}-05-02`, 'S', 'ptu', amount);
    const closed = await proposePtuAtClose(entityScope(f.tenantId, f.entityId), {
      year: 2025, userId: f.userId,
      figures: { accumulableIncome: '600000', authorizedDeductions: '0', nonDeductibleExemptPay: '0', source: 'Annual computation 2025' },
    });
    const { rows: [entry] } = await query<{ id: string }>(
      'SELECT id FROM journal_entries WHERE entity_id = $1 AND entry_number = $2', [f.entityId, closed.entry?.number]);
    await postJournalEntry(entry.id, f.userId);
  }, 120_000);

  const position = async (number: string, text: string, from: string) =>
    expect((await cli('employee', 'edit', number, '--position', text, '--position-from', from)).err).toBe('');

  it('without it, the sheet asks for the average and names the command that records the position', async () => {
    const r = await cli('ptu', 'allocate', '--year', '2025');
    expect(r.err).toContain('--position-average');
    expect(r.err).toContain('mnemosine employee edit <number> --position');
  });

  it('ACCEPTANCE: with it, the average of the position comes from the ledger and nothing is asked', async () => {
    await position('N', 'cajera', '2025-01-01');
    expect(await sheet()).toMatchObject({ asks: false, row: { position_average: '55000.00', cap: '55000.00', paid: '55000.00' } });
  });

  it('a position held from a later year does not move the distribution of 2025', async () => {
    await position('N', 'Supervisora', '2026-02-01');
    expect(await sheet()).toMatchObject({ asks: false, row: { position_average: '55000.00' } });
    // Nor does one that S, who sets the average, took after the payments.
    await position('S', 'Gerente', '2026-02-01');
    expect(await sheet()).toMatchObject({ asks: false, row: { position_average: '55000.00' } });
  });

  it('two payments of one year count as that year once, though the position changed between them', async () => {
    // S was paid 60,000.00 as a cashier in May 2025 and 6,000.00 as a manager in December: 66,000.00 for 2025.
    await position('S', 'Gerente', '2025-11-01');
    await pastRun('2025-12-05', '2025-12-05', 'S', 'ptu', 6000);
    await position('N', 'Gerente', '2025-01-01');
    expect(await sheet()).toMatchObject({ row: { position_average: '66000.00' } });
  });

  it('a position nobody was paid PTU in averages 0.00 without asking, while the file knows the position of all who were', async () => {
    await position('N', 'Almacenista', '2025-06-01');
    expect(await sheet()).toMatchObject({ asks: false, row: { position_average: '0.00', cap: '45000.00', paid: '45000.00' } });
    // Someone paid PTU has no position on file: they could be of this one, so it is asked.
    await cli('employee', 'create', '--file', record('U', person('U')), '--hire-date', '2020-01-01');
    await pastRun('2024-05-03', '2024-05-03', 'U', 'ptu', 58000);
    expect(await sheet()).toMatchObject({ asks: true, row: { position_average: null } });
  });
});
