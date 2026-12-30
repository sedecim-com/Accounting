import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import express from 'express';
import pg from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase, query, withTransaction } from '../../src/database/connection.js';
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
import { readPtuDistribution } from '../../src/services/payroll/mx/ptu-distribution.js';
import { textIn, type AppError } from '../../src/utils/errors.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';

// ============================================================
// MNE-001-1375 (#1379) · THE POSITION OF AN EMPLOYEE HAS A WRITER
//
// N, hired on 1 January 2025 at 500 a day, is the only worker of 2025, so the
// whole PTU, 10 % of 600,000.00, is their share: 60,000.00. Three months of
// salary are 45,000.00. S, a cashier with more than three years, received
// 50,000.00, 55,000.00 and 60,000.00 of PTU in 2023, 2024 and 2025: 55,000.00
// on average, which is the cap of N while N is a cashier (LFT art. 127 fr. VIII).
//
// The readings (the sources are quoted in src/ai/docs/payroll.md):
//   · N's position is the one held on the day the distribution is applied:
//     the day the sheet is read, or the pay date of the run that pays it.
//   · The PTU a worker was paid counts in the position held on each pay date.
//   · A position that matches none that was paid PTU gives no figure: the
//     sheet asks, and only the employer states a 0.
// ============================================================

/** The address of another database of the server of the suite, with the role that may create one. */
const at = (database: string): string => {
  const url = new URL((process.env.TEST_ADMIN_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL) as string);
  url.pathname = `/${database}`;
  return url.toString();
};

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
    // Every JSON surface names the datum `position`; `puesto` is the name of the column and of the audit row.
    expect(rowOf(edited)).toMatchObject({ position: 'Cajera', position_from: '2021-03-01' });
    expect(rowOf(edited)).not.toHaveProperty('puesto');
    expect(await history('S')).toEqual([
      ['create', null, 'Cajera de piso', '2020-01-01'], ['update', 'Cajera de piso', 'Cajera', '2021-03-01'],
    ]);
  });

  it('a position that begins before one already on file stays on the trail and does not replace the later one', async () => {
    // S has been 'Cajera' since 1 March 2021. What S did for some months of 2020 is recorded afterwards.
    const edited = await cli('employee', 'edit', 'S', '--position', 'Cajera de mostrador', '--position-from', '2020-06-01', '--json');
    expect(edited.exitCode, edited.err).toBe(0);
    expect(rowOf(edited)).toMatchObject({ position: 'Cajera de mostrador', position_from: '2020-06-01' });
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

  it('a position recorded to begin after the day the worker left never began: the file keeps the one held that day, and a correction replaces it', async () => {
    /** The position on file, which the terminal and REST answer alike. */
    const onFile = async () => {
      const shown = rowOf(await cli('employee', 'show', 'G', '--json')).position;
      const read = await pedir(srv, 'GET', `/v1/payroll/employees/${await idOf('G')}`);
      expect(read.body.data).toMatchObject({ position: shown });
      return shown;
    };
    // G, a cashier from the hire, was recorded as a manager from September before anyone recorded that G had left in June.
    await cli('employee', 'create', '--file', record('G', person('G', { position: 'Cajera' })), '--hire-date', '2020-01-01');
    await cli('employee', 'edit', 'G', '--position', 'Gerente', '--position-from', '2025-09-01');
    expect(await onFile()).toBe('Gerente');
    await terminateEmployee(await idOf('G'), '2025-06-30', 'Resignation', entityScope(f.tenantId, f.entityId));
    expect(await onFile()).toBe('Cajera');
    // What G did from March to the leaving is recorded afterwards: of the positions G held, it is the one that begins last.
    expect((await cli('employee', 'edit', 'G', '--position', 'Supervisora', '--position-from', '2025-03-01')).err).toBe('');
    expect(await onFile()).toBe('Supervisora');
    // The trail keeps everything recorded, the manager who never was included.
    expect(await history('G')).toEqual([
      ['create', null, 'Cajera', '2020-01-01'], ['update', 'Cajera', 'Gerente', '2025-09-01'], ['update', 'Cajera', 'Supervisora', '2025-03-01'],
    ]);
  });

  it('a leaving recorded while a position is being recorded waits for it, and puts on file the one held that day', async () => {
    await cli('employee', 'create', '--file', record('W', person('W', { position: 'Cajera' })), '--hire-date', '2020-01-01');
    const id = await idOf('W');
    const scope = entityScope(f.tenantId, f.entityId);
    /** Waits until `n` sessions of this database are held by a lock. */
    const queued = async (n: number) => {
      await expect.poll(async () => (await query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rows.length,
      { timeout: 30_000, interval: 50 }).toBe(n);
    };
    let both!: Promise<unknown[]>;
    // The row is held until the two writers queue on it, the position first and the leaving behind.
    await withTransaction(async (client) => {
      await client.query('SELECT 1 FROM employees WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [id, f.tenantId]);
      const recorded = setEmployeeFiscalData('W', { position: 'Supervisora', position_from: '2026-03-01' }, scope, { userId: f.userId });
      both = Promise.all([recorded]);
      await queued(1);
      both = Promise.all([recorded, terminateEmployee(id, '2026-03-31', 'Resignation', scope)]);
      await queued(2);
    });
    await both;
    expect(await history('W')).toEqual([['create', null, 'Cajera', '2020-01-01'], ['update', 'Cajera', 'Supervisora', '2026-03-01']]);
    expect(rowOf(await cli('employee', 'show', 'W', '--json'))).toMatchObject({ position: 'Supervisora' });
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

  it('both doors take a text for the position: any other JSON value, null included, is refused by its type, never repeated, and writes nothing', async () => {
    const mark = 'SYNTHETIC-MARK';
    const cases: Array<[unknown, string]> = [
      [{ name: { inner: mark } }, 'an object'], [[mark], 'a list'], [7, 'a number'], [true, 'true or false'], [null, 'is null'],
    ];
    for (const [position, said] of cases) {
      const r = await cli('employee', 'create', '--file', record('X', person('X', { position })), '--hire-date', '2026-02-01');
      expect(r.exitCode, said).not.toBe(0);
      expect(r.err).toContain('"position"');
      expect(r.err).toContain(said);
      expect(r.err + r.out).not.toContain(mark);
      const rest = await pedir(srv, 'POST', '/v1/payroll/employees', { entity_id: f.entityId, hire_date: '2026-02-01', ...person('X'), position });
      expect(rest.status, said).toBe(422);
      expect(JSON.stringify(rest.body)).not.toContain(mark);
    }
    expect((await query(`SELECT 1 FROM employees WHERE entity_id = $1 AND employee_number = 'X'`, [f.entityId])).rows).toEqual([]);
  });

  it('both doors measure the position once its spaces are single, and take a hire without one', async () => {
    // 101 characters as typed, 100 as kept.
    const typed = `${'a'.repeat(98)}  b`;
    const kept = `${'a'.repeat(98)} b`;
    const over = `${'a'.repeat(99)}  b`;
    const hired = { entity_id: f.entityId, hire_date: '2026-02-01' };
    expect((await cli('employee', 'create', '--file', record('L1', person('L1', { position: typed })), '--hire-date', '2026-02-01')).err).toBe('');
    expect((await pedir(srv, 'POST', '/v1/payroll/employees', { ...hired, ...person('L2'), position: typed })).status).toBe(201);
    expect((await cli('employee', 'create', '--file', record('L3', person('L3')), '--hire-date', '2026-02-01')).err).toBe('');
    expect((await pedir(srv, 'POST', '/v1/payroll/employees', { ...hired, ...person('L4') })).status).toBe(201);
    expect((await cli('employee', 'create', '--file', record('L5', person('L5', { position: over })), '--hire-date', '2026-02-01')).exitCode).not.toBe(0);
    expect((await pedir(srv, 'POST', '/v1/payroll/employees', { ...hired, ...person('L6'), position: over })).status).toBe(422);
    const { rows } = await query(`SELECT employee_number, puesto FROM employees WHERE entity_id = $1 AND employee_number LIKE 'L_' ORDER BY 1`, [f.entityId]);
    expect(rows).toEqual([
      { employee_number: 'L1', puesto: kept }, { employee_number: 'L2', puesto: kept },
      { employee_number: 'L3', puesto: null }, { employee_number: 'L4', puesto: null },
    ]);
  });

  it.each<[string, (n: number) => string, ((kept: string) => string)?]>([
    ['one of them outside the basic plane', (n: number) => `${'a'.repeat(n - 1)}\u{1D7DA}`],
    ['all of them outside it', (n: number) => '\u{1D7DA}'.repeat(n)],
    ['words of one such character typed with spare spaces', (n: number) => `${[...'\u{1D7DA} '.repeat(n)].slice(0, n - 2).join('')}ab`, (kept: string) => `  ${kept.replaceAll(' ', '   ')} `],
  ])('REST, the file and the edit count characters, not UTF-16 units, %s: 99 and 100 are kept whole, 101 is refused', async (_what, text, typedAs = (kept: string) => kept) => {
    await cli('employee', 'create', '--file', record('E1', person('E1')), '--hire-date', '2024-01-01');
    for (const n of [99, 100, 101]) {
      const kept = text(n);
      expect([...kept]).toHaveLength(n);
      const position = typedAs(kept);
      const fits = n <= 100;
      const rest = await pedir(srv, 'POST', '/v1/payroll/employees', { entity_id: f.entityId, hire_date: '2026-02-01', ...person('E2'), position });
      expect(rest.status, `REST ${n}`).toBe(fits ? 201 : 422);
      const file = await cli('employee', 'create', '--file', record('E3', person('E3', { position })), '--hire-date', '2026-02-01');
      expect(file.exitCode === 0, `file ${n}`).toBe(fits);
      const edit = await cli('employee', 'edit', 'E1', '--position', position, '--position-from', '2025-01-01');
      expect(edit.exitCode === 0, `edit ${n}`).toBe(fits);
      const { rows } = await query(`SELECT puesto FROM employees WHERE entity_id = $1 AND employee_number IN ('E2', 'E3') OR id = $2`, [f.entityId, await idOf('E1')]);
      if (fits) expect(rows).toEqual([{ puesto: kept }, { puesto: kept }, { puesto: kept }]);
      else expect(rows).toEqual([{ puesto: text(100) }]);
      await query(`DELETE FROM employees WHERE entity_id = $1 AND employee_number IN ('E2', 'E3')`, [f.entityId]);
    }
    await query(`DELETE FROM employees WHERE entity_id = $1 AND employee_number = 'E1'`, [f.entityId]);
  });

  it('REST registers it with the same history, and refuses what the terminal refuses', async () => {
    const post = (more: Record<string, unknown>) => pedir(srv, 'POST', '/v1/payroll/employees', {
      entity_id: f.entityId, hire_date: '2026-02-01', ...person('R'), ...more,
    });
    expect((await post({ position: 'Caja | piso' })).status).toBe(422);
    expect((await post({ position: 'Almacenista' })).status).toBe(201);
    expect(await history('R')).toEqual([['create', null, 'Almacenista', '2026-02-01']]);
  });

  it('REST names it `position` in what it takes and in what it answers, and refuses the name of the column instead of dropping it', async () => {
    const one = await pedir(srv, 'GET', `/v1/payroll/employees/${await idOf('R')}`);
    expect(one.status).toBe(200);
    expect(one.body.data).toMatchObject({ employee_number: 'R', position: 'Almacenista' });
    expect(one.body.data).not.toHaveProperty('puesto');
    const list = await pedir(srv, 'GET', '/v1/payroll/employees');
    const listed = (list.body.data as Array<Record<string, unknown>>).find((e) => e.employee_number === 'R');
    expect(listed).toMatchObject({ position: 'Almacenista' });
    expect(listed).not.toHaveProperty('puesto');

    // A body that names it as the column was a 201 that lost the position.
    const body = { entity_id: f.entityId, hire_date: '2026-02-01', ...person('Q'), puesto: 'Almacenista' };
    const refused = await pedir(srv, 'POST', '/v1/payroll/employees', body);
    const said = (r: { body: Record<string, unknown> }) => (r.body.errors as Array<{ message: string }>)[0].message;
    expect(refused.status).toBe(422);
    expect(said(refused)).toBe(
      'Invalid request body: puesto: The position of an employee travels in the field "position"; "puesto" is not a field of this request. Nothing was written.');
    const inSpanish = await pedir(srv, 'POST', '/v1/payroll/employees', body, { 'accept-language': 'es' });
    expect(inSpanish.status).toBe(422);
    expect(said(inSpanish)).toBe(
      'Cuerpo de la petición inválido: puesto: El puesto de un empleado viaja en el campo "position"; "puesto" no es un campo de esta petición. No se escribió nada.');
    expect((await query(`SELECT 1 FROM employees WHERE tenant_id = $1 AND employee_number = 'Q'`, [f.tenantId])).rows).toEqual([]);
  });

  it('REST refuses the day a position begins, which a hire does not take, instead of recording it from the hire date', async () => {
    // It was a 201 that recorded «Gerente» from 2020-01-01, six years before the day the body names.
    const body = { entity_id: f.entityId, hire_date: '2020-01-01', ...person('Z'), position: 'Gerente', position_from: '2026-03-01' };
    const said = (r: { body: Record<string, unknown> }) => (r.body.errors as Array<{ message: string }>)[0].message;
    const refused = await pedir(srv, 'POST', '/v1/payroll/employees', body);
    expect(refused.status).toBe(422);
    expect(said(refused)).toBe(
      'Invalid request body: position_from: A hire holds its position from "hire_date"; "position_from" is not a field of this request. ' +
      'Record a position that begins later with `mnemosine employee edit <number> --position <text> --position-from <date>`. Nothing was written.');
    const inSpanish = await pedir(srv, 'POST', '/v1/payroll/employees', body, { 'accept-language': 'es' });
    expect(inSpanish.status).toBe(422);
    expect(said(inSpanish)).toBe(
      'Cuerpo de la petición inválido: position_from: El puesto de un alta se ocupa desde "hire_date"; "position_from" no es un campo de esta petición. ' +
      'Un puesto que empieza después se registra con `mnemosine employee edit <número> --position <texto> --position-from <fecha>`. No se escribió nada.');
    expect((await query(`SELECT 1 FROM employees WHERE tenant_id = $1 AND employee_number = 'Z'`, [f.tenantId])).rows).toEqual([]);
  });
});

describe('MNE-001-1375 · the PTU distribution takes it from the employee file', () => {
  let today: string;

  beforeAll(async () => {
    for (let m = 1; m <= 12; m++) {
      const days = new Date(Date.UTC(2025, m, 0)).getUTCDate();
      const mm = String(m).padStart(2, '0');
      await pastRun(`2025-${mm}-01`, `2025-${mm}-${days}`, 'N', 'salary', 500 * days);
    }
    // The ledger covers 2023 to 2025, and holds no PTU yet.
    await pastRun('2023-01-01', '2023-01-01', 'S', 'salary', 1);
    const closed = await proposePtuAtClose(entityScope(f.tenantId, f.entityId), {
      year: 2025, userId: f.userId,
      figures: { accumulableIncome: '600000', authorizedDeductions: '0', nonDeductibleExemptPay: '0', source: 'Annual computation 2025' },
    });
    const { rows: [entry] } = await query<{ id: string }>(
      'SELECT id FROM journal_entries WHERE entity_id = $1 AND entry_number = $2', [f.entityId, closed.entry?.number]);
    await postJournalEntry(entry.id, f.userId);
    today = await todayFor({ tenantId: f.tenantId, entityId: f.entityId });
  }, 120_000);

  const position = async (number: string, text: string, from: string) =>
    expect((await cli('employee', 'edit', number, '--position', text, '--position-from', from)).err).toBe('');

  /** The sheet of 2025 as `ptu allocate` gives it: what it says to a person, and the row of one worker. */
  const sheet = async (number = 'N', ...flags: string[]) => {
    const read = ['ptu', 'allocate', '--year', '2025', ...flags];
    // The findings are for a person: `--json` leaves them out of stderr.
    const said = (await cli(...read)).err;
    const { rows } = JSON.parse((await cli(...read, '--json')).out) as { rows: Array<Record<string, unknown>> };
    return { asks: said.includes('--position-average <number>=<amount>'), said, row: rows.find((r) => r.employee_number === number) };
  };
  /** The same sheet read on `day`: only the house clock is fixed. */
  const sheetOn = async (day: string, number = 'N') => {
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(new Date(`${day}T18:00:00Z`));
    try {
      return await sheet(number);
    } finally {
      vi.useRealTimers();
    }
  };

  /** Takes back every run that paid one worker, so that the cases after it keep their figures. */
  const takeBack = async (number: string) => query(
    `UPDATE pay_runs SET status = 'voided' WHERE tenant_id = $1 AND id IN (SELECT pay_run_id FROM paychecks WHERE employee_id = $2)`,
    [f.tenantId, await idOf(number)]);

  it('without it, the sheet asks for the average, names the worker and the command that records the position', async () => {
    const { said, row } = await sheet();
    expect(row).toMatchObject({ share: '60000.00', position_average: null, cap: '45000.00', paid: '45000.00' });
    expect(said).toContain('--position-average');
    expect(said).toContain('mnemosine employee edit <number> --position');
    expect(said).toContain(`N Worker N (60000.00 > 45000.00), with no position on file on ${today}`);
  });

  it('a ledger that covers the three years and holds no PTU gives no figure: the sheet asks, naming the worker and the position', async () => {
    await position('N', 'Cajero', '2025-01-01');
    const { asks, said, row } = await sheet();
    // Never a silent 0.00: three months of salary, 45,000.00, cut the share of 60,000.00 and the sheet says what it lacks.
    expect(row).toMatchObject({ position_average: null, cap: '45000.00', paid: '45000.00' });
    expect(asks).toBe(true);
    expect(said).toContain(`N Worker N (60000.00 > 45000.00), whose position on ${today} is "Cajero"`);
    expect(said).toContain('No position on file was paid PTU from 2023 to 2025.');
  });

  it('a position written differently from the one that was paid PTU gives no figure either: the finding shows both, and 0 can be stated', async () => {
    // S, «Cajera» since 2021, was paid PTU on 2 May of the three years.
    for (const [y, amount] of [[2023, 50000], [2024, 55000], [2025, 60000]]) await pastRun(`${y}-05-02`, `${y}-05-02`, 'S', 'ptu', amount);
    const { asks, said, row } = await sheet();
    expect(row).toMatchObject({ position_average: null, cap: '45000.00', paid: '45000.00' });
    expect(asks).toBe(true);
    expect(said).toContain(`whose position on ${today} is "Cajero". Positions with PTU on file from 2023 to 2025: "Cajera".`);
    const read = await readPtuDistribution(entityScope(f.tenantId, f.entityId), { year: 2025, roles: new Map() });
    const finding = read.findings.find((x) => x.code === 'PTU-POSITION-AVERAGE-MISSING');
    expect(finding && textIn(finding.text, 'es')).toContain(
      `N Worker N (60000.00 > 45000.00), con puesto "Cajero" al ${today}. Puestos con PTU registrada de 2023 a 2025: "Cajera".`);
    // That nobody in the position «Cajero» was paid PTU is the employer's to state, and 0 states it.
    expect(await sheet('N', '--position-average', 'N=0')).toMatchObject({
      asks: false, row: { position_average: '0.00', cap: '45000.00', paid: '45000.00' },
    });
  });

  it('ACCEPTANCE: with it, the average of the position comes from the ledger and nothing is asked', async () => {
    // The same day recorded again corrects the spelling. S, a cashier: (50,000 + 55,000 + 60,000) / 3 = 55,000.00.
    await position('N', 'cajera', '2025-01-01');
    expect(rowOf(await cli('employee', 'show', 'N', '--json'))).toMatchObject({ position: 'cajera' });
    expect(await sheet()).toMatchObject({ asks: false, row: { position_average: '55000.00', cap: '55000.00', paid: '55000.00' } });
  });

  it('an average that would leave out a worker paid PTU with no position on file is no figure: the sheet asks and names them', async () => {
    // STPS guide of 25 March 2022: «el promedio del PTU pagado por la empresa a los trabajadores según su categoría».
    // M was a cashier too, which nobody recorded, and was paid 90,000.00 on 5 May of the three years.
    await cli('employee', 'create', '--file', record('M', person('M')), '--hire-date', '2020-01-01');
    for (const y of [2023, 2024, 2025]) await pastRun(`${y}-05-05`, `${y}-05-05`, 'M', 'ptu', 90000);
    const { asks, said, row } = await sheet();
    // What S was paid averages 55,000.00, and that is not what the cashiers were paid.
    expect(row).toMatchObject({ position_average: null, cap: '45000.00', paid: '45000.00' });
    expect(asks).toBe(true);
    expect(said).toContain(`N Worker N (60000.00 > 45000.00), whose position on ${today} is "cajera"`);
    expect(said).toContain(
      'Paid PTU in those years with no position on file on the pay date: M Worker M. ' +
      'An average would leave them out, so the ledger gives none until their position is recorded.');
    const read = await readPtuDistribution(entityScope(f.tenantId, f.entityId), { year: 2025, roles: new Map() });
    const finding = read.findings.find((x) => x.code === 'PTU-POSITION-AVERAGE-MISSING');
    expect(finding && textIn(finding.text, 'es')).toContain(
      'Recibieron PTU en esos años sin puesto en el expediente a la fecha de pago: M Worker M. ' +
      'Un promedio los dejaría fuera, así que el mayor no da ninguno hasta que se registre su puesto.');
    // With M a cashier since the hire, the cashiers were paid (50,000 + 90,000) / 2, (55,000 + 90,000) / 2 and
    // (60,000 + 90,000) / 2: 70,000, 72,500 and 75,000, on average 72,500.00, which cuts nothing off the 60,000.00.
    await position('M', 'Cajera', '2020-01-01');
    expect(await sheet()).toMatchObject({ asks: false, row: { position_average: '72500.00', cap: '72500.00', paid: '60000.00' } });
    await takeBack('M');
  });

  it('PTU given back lowers what was paid in the position it was paid in, whatever the one held when it is given back', async () => {
    // K, a cashier, was paid 90,000.00 on 6 May of the three years: with S, 72,500.00 on average (the case above).
    await cli('employee', 'create', '--file', record('K', person('K', { position: 'Cajera' })), '--hire-date', '2020-01-01');
    for (const y of [2023, 2024, 2025]) await pastRun(`${y}-05-06`, `${y}-05-06`, 'K', 'ptu', 90000);
    // «Encargada» from November, K gives back in December 6,000.00 of what K was paid in May as a cashier: 84,000.00.
    // (70,000 + 72,500 + (60,000 + 84,000) / 2) / 3 = 71,500.00.
    await position('K', 'Encargada', '2025-11-01');
    await pastRun('2025-12-06', '2025-12-06', 'K', 'ptu', -6000);
    expect((await sheet()).row).toMatchObject({ position_average: '71500.00' });
    // Given back in January 2024, when K was an assistant for a month, 3,000.00 come off the first PTU of that year, of May:
    // (55,000 + 87,000) / 2 = 71,000 in 2024, and (70,000 + 71,000 + 72,000) / 3 = 71,000.00.
    await position('K', 'Auxiliar', '2024-01-01');
    await position('K', 'Cajera', '2024-02-01');
    await pastRun('2024-01-10', '2024-01-10', 'K', 'ptu', -3000);
    expect((await sheet()).row).toMatchObject({ position_average: '71000.00' });
    await takeBack('K');
  });

  it('a position on file only from a later day does not cover the PTU paid before it: that average is no figure either', async () => {
    // P was paid 20,000.00, 20,000.00 and 90,000.00, and is an assistant by the file only from 1 June 2024. The year 2025
    // alone would give the assistants 90,000.00, over the share of N, an assistant too: nothing cut, and nothing asked.
    await cli('employee', 'create', '--file', record('P', person('P')), '--hire-date', '2020-01-01');
    for (const [y, amount] of [[2023, 20000], [2024, 20000], [2025, 90000]]) await pastRun(`${y}-05-04`, `${y}-05-04`, 'P', 'ptu', amount);
    await position('P', 'Auxiliar', '2024-06-01');
    await position('N', 'Auxiliar', '2025-01-01');
    const { asks, said, row } = await sheet();
    expect(row).toMatchObject({ position_average: null, cap: '45000.00', paid: '45000.00' });
    expect(asks).toBe(true);
    expect(said).toContain('with no position on file on the pay date: P Worker P.');
    // An assistant since the hire: (20,000 + 20,000 + 90,000) / 3 = 43,333.33, under three months of salary.
    await position('P', 'Auxiliar', '2020-01-01');
    expect(await sheet()).toMatchObject({ asks: false, row: { position_average: '43333.33', cap: '45000.00', paid: '45000.00' } });
    await takeBack('P');
    await position('N', 'cajera', '2025-01-01');
  });

  it('the position that counts is the one held on the day the distribution is applied, not at the end of the year', async () => {
    // STPS guide of 25 March 2022: «que ocupan en ese momento». SCJN, AR 633/2023: «que actualmente ocupa la persona que se beneficiará».
    await position('N', 'Supervisora', '2026-02-01');
    // Read on 31 January 2026, N is still a cashier: 55,000.00.
    expect(await sheetOn('2026-01-31')).toMatchObject({ asks: false, row: { position_average: '55000.00', cap: '55000.00', paid: '55000.00' } });
    // Read on 1 February, N is a supervisor, a position nobody was paid PTU in: no figure, three months of salary cut, and the sheet asks.
    const later = await sheetOn('2026-02-01');
    expect(later).toMatchObject({ asks: true, row: { position_average: null, cap: '45000.00', paid: '45000.00' } });
    expect(later.said).toContain('N Worker N (60000.00 > 45000.00), whose position on 2026-02-01 is "Supervisora"');
    // The position S took after the payments does not move what a cashier was paid.
    await position('S', 'Gerente', '2026-02-01');
    expect(await sheetOn('2026-01-31')).toMatchObject({ asks: false, row: { position_average: '55000.00' } });
  });

  it('the PTU of a year counts in the position held on each pay date', async () => {
    // S was paid 60,000.00 as a cashier in May 2025 and, a manager from November, 6,000.00 in December.
    await position('S', 'Gerente', '2025-11-01');
    await pastRun('2025-12-05', '2025-12-05', 'S', 'ptu', 6000);
    // The cashier's average keeps its three years: (50,000 + 55,000 + 60,000) / 3 = 55,000.00.
    expect(await sheetOn('2026-01-31')).toMatchObject({ asks: false, row: { position_average: '55000.00', cap: '55000.00', paid: '55000.00' } });
    // The manager's is what a manager was paid in the one year one was: 6,000.00 / 1 = 6,000.00.
    // It is under three months of salary, 45,000.00, which stay the cap.
    await position('N', 'Gerente', '2026-03-01');
    expect(await sheet()).toMatchObject({ asks: false, row: { position_average: '6000.00', cap: '45000.00', paid: '45000.00' } });
  });

  it('a position nobody was paid PTU in is asked, showing the positions that were and who was paid PTU with none on file', async () => {
    await position('N', 'Almacenista', '2026-04-01');
    await cli('employee', 'create', '--file', record('U', person('U')), '--hire-date', '2020-01-01');
    await pastRun('2024-05-03', '2024-05-03', 'U', 'ptu', 58000);
    const { asks, said, row } = await sheet();
    expect(row).toMatchObject({ position_average: null, cap: '45000.00', paid: '45000.00' });
    expect(asks).toBe(true);
    expect(said).toContain(`N Worker N (60000.00 > 45000.00), whose position on ${today} is "Almacenista"`);
    expect(said).toContain(
      'Positions with PTU on file from 2023 to 2025: "Cajera", "Gerente". Paid PTU in those years with no position on file on the pay date: U Worker U.');
    // With U's position on file nobody is left out, and the averages of the cases below are figures again.
    await position('U', 'Vigilante', '2020-01-01');
    expect((await sheet()).said).not.toContain('with no position on file on the pay date');
  });

  it('the positions it shows are written and sorted the same in every database: by their bytes, not by its collation', async () => {
    // A linguistic collation picks «cajera» among the two spellings, and puts F05 before F-20.
    for (const [number, text, day] of [['O1', 'cajera', '2025-05-12'], ['O2', 'F05', '2025-05-13'], ['O3', 'F-20', '2025-05-14']]) {
      await cli('employee', 'create', '--file', record(number, person(number, { position: text })), '--hire-date', '2020-01-01');
      await pastRun(day, day, number, 'ptu', 1000);
    }
    // Two spellings of one worker in one year: by its bytes the capital goes first.
    await position('O2', 'f05', '2025-05-15');
    await pastRun('2025-05-20', '2025-05-20', 'O2', 'ptu', 1000);
    expect((await sheet()).said).toContain('Positions with PTU on file from 2023 to 2025: "Cajera", "F-20", "F05", "Gerente", "Vigilante".');

    // The same books in a database that sorts by its bytes give the same sheet, the amounts included.
    const admin = new pg.Client({ connectionString: at('postgres') });
    await admin.connect();
    const here = new URL(process.env.DATABASE_URL as string).pathname.slice(1);
    const byByte = `mnem_1375_c_${randomBytes(4).toString('hex')}`;
    const copy = path.join(dir, 'books.sql');
    const clients: pg.Client[] = [];
    try {
      await admin.query(`CREATE DATABASE ${byByte} TEMPLATE template0 LOCALE_PROVIDER libc LOCALE 'C'`);
      // A client newer than the server, as in CI, sets a time limit the server does not know. That line alone is left out;
      // any other error still stops the copy.
      execFileSync('pg_dump', ['--no-owner', '--no-privileges', '--file', copy, '--dbname', at(here)]);
      fs.writeFileSync(copy, fs.readFileSync(copy, 'utf8').replace(/^SET transaction_timeout = 0;$/m, ''));
      execFileSync('psql', ['--no-psqlrc', '--quiet', '--set', 'ON_ERROR_STOP=1', '--dbname', at(byByte), '--file', copy], { stdio: ['ignore', 'ignore', 'pipe'] });
      const seen: Array<{ order: unknown; missing: unknown; served: unknown }> = [];
      for (const database of [here, byByte]) {
        const client = new pg.Client({ connectionString: at(database) });
        await client.connect();
        clients.push(client);
        const read = (appliedOn: string) =>
          readPtuDistribution(entityScope(f.tenantId, f.entityId), { year: 2025, roles: new Map(), appliedOn }, client as unknown as pg.PoolClient);
        seen.push({
          order: (await client.query(`SELECT array_agg(x ORDER BY x) AS o, min(x) AS first FROM unnest(ARRAY['cajera', 'Cajera', 'F05', 'F-20']) x`)).rows,
          missing: await read('2026-04-30'),
          served: await read('2026-01-31'),
        });
      }
      const [linguistic, bytes] = seen;
      // Without this the comparison would prove nothing: the two databases do sort these positions differently.
      expect(linguistic.order).not.toEqual(bytes.order);
      expect(bytes).toMatchObject({ missing: linguistic.missing, served: linguistic.served });
      const cashier = { employee_number: 'N', share: '60000.00', cap: '45000.00', paid: '45000.00' };
      expect(linguistic.missing).toMatchObject({
        positions_on_file: { paid: ['Cajera', 'F-20', 'F05', 'Gerente', 'Vigilante'] },
        workers: expect.arrayContaining([expect.objectContaining({ ...cashier, position_average_source: null })]) as unknown,
      });
      // On 31 January N was a cashier: in 2025 the cashiers S and O1 were paid 60,000.00 and 1,000.00, 30,500.00 on
      // average, so the three years give (50,000 + 55,000 + 30,500) / 3 = 45,166.67.
      expect(linguistic.served).toMatchObject({
        workers: expect.arrayContaining([expect.objectContaining({ ...cashier, position_average: '45166.67', cap: '45166.67', paid: '45166.67' })]) as unknown,
      });
    } finally {
      for (const client of clients) await client.end();
      await admin.query(`DROP DATABASE IF EXISTS ${byByte}`);
      await admin.end();
    }
    for (const number of ['O1', 'O2', 'O3']) await takeBack(number);
  }, 180_000);

  it('who left is read in the position held on the day of leaving', async () => {
    // X, a cashier from the hire, was recorded as a manager from September before anyone recorded that X had left in June.
    await cli('employee', 'create', '--file', record('X', person('X', { position: 'Cajera' })), '--hire-date', '2025-01-01');
    await position('X', 'Gerente', '2025-09-01');
    await terminateEmployee(await idOf('X'), '2025-06-30', 'Resignation', entityScope(f.tenantId, f.entityId));
    await pastRun('2025-06-02', '2025-06-30', 'X', 'salary', 14500);
    // On 30 June 2025 X was a cashier: the cashier's 55,000.00, not the manager's 6,000.00.
    expect((await sheet('X')).row).toMatchObject({ position_average: '55000.00' });
  });

  it('before the first position with a day, the worker held the one that was on file until then', async () => {
    // B's file said «Cajera» before positions had days; B is a supervisor from 1 March 2026.
    await cli('employee', 'create', '--file', record('B', person('B')), '--hire-date', '2025-01-01');
    await query(`UPDATE employees SET puesto = 'Cajera' WHERE id = $1`, [await idOf('B')]);
    await position('B', 'Supervisora', '2026-03-01');
    await pastRun('2025-07-02', '2025-07-31', 'B', 'salary', 15000);
    expect((await sheetOn('2026-02-15', 'B')).row).toMatchObject({ position_average: '55000.00' });
    expect((await sheetOn('2026-03-01', 'B')).row).toMatchObject({ position_average: null });
  });

  it("the worker's own three-year average still adds up the whole year, whatever the positions held in it", async () => {
    // S, with one day of salary in 2025, is on the sheet. 2023: 50,000.00. 2024: 55,000.00.
    // 2025: 60,000.00 as a cashier + 6,000.00 as a manager = 66,000.00. (50,000 + 55,000 + 66,000) / 3 = 57,000.00.
    await pastRun('2025-12-31', '2025-12-31', 'S', 'salary', 1);
    expect((await sheet('S')).row).toMatchObject({ prior_average: '57000.00', position_average: null });
  });

  it('PTU paid to who had already left counts in the position held on leaving, not in one recorded to begin later', async () => {
    // X left on 30 June 2025, a cashier, with «Gerente» recorded from September, and was paid 30,000.00 on 9 December.
    await pastRun('2025-12-09', '2025-12-09', 'X', 'ptu', 30000);
    // The managers' average is S's alone, 6,000.00.
    await position('N', 'Gerente', '2026-05-01');
    expect((await sheet('N')).row).toMatchObject({ position_average: '6000.00' });
    // The cashiers': 50,000, 55,000 and (60,000 + 30,000) / 2 = 45,000, on average 50,000.00.
    expect((await sheet('X')).row).toMatchObject({ position_average: '50000.00' });
  });
});
