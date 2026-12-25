import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { registerEmployeeCommand } from '../../src/cli/employee-command.js';
import { readEmployeeDraft } from '../../src/cli/employee-create-command.js';
import { statusFilter } from '../../src/cli/employee-list-command.js';
import { maskIdentifier } from '../../src/cli/employee-show-command.js';
import { auditProgram } from '../../src/cli/kernel/audit.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { CliError } from '../../src/cli/kernel/cli-error.js';
import { ExitCode } from '../../src/cli/kernel/exit.js';

// ============================================================
// MNE-001-066 (#306) · employee create|show|list.
//
// What these defend: tax identifiers never leave `show` whole, every leaf
// hands the service the entity scope (the predicate itself lives in the SQL
// and is proven against Postgres in
// tests/integration/mne-001-066-employee-roll.int.spec.ts), and `create`
// cannot be pointed at another entity by its input file.
// ============================================================

const getEmployee = vi.fn();
const listEmployees = vi.fn();
const createEmployee = vi.fn();
const setEmployeeFiscalData = vi.fn();

vi.mock('../../src/services/payroll/common/employee-service.js', () => ({
  getEmployee: (...a: unknown[]) => getEmployee(...a) as unknown,
  listEmployees: (...a: unknown[]) => listEmployees(...a) as unknown,
  createEmployee: (...a: unknown[]) => createEmployee(...a) as unknown,
  setEmployeeFiscalData: (...a: unknown[]) => setEmployeeFiscalData(...a) as unknown,
}));

const addOpeningYtd = vi.fn();
const listOpeningYtd = vi.fn();
vi.mock('../../src/services/payroll/usa/opening-ytd.js', () => ({
  OPENING_YTD_BASES: ['social_security', 'medicare', 'futa', 'suta'],
  addOpeningYtd: (...a: unknown[]) => addOpeningYtd(...a) as unknown,
  listOpeningYtd: (...a: unknown[]) => listOpeningYtd(...a) as unknown,
}));

const setEmployeeBenefitTerms = vi.fn();
const listEmployeeBenefitTerms = vi.fn();
vi.mock('../../src/services/payroll/mx/employee-benefit-terms-service.js', () => ({
  setEmployeeBenefitTerms: (...a: unknown[]) => setEmployeeBenefitTerms(...a) as unknown,
  listEmployeeBenefitTerms: (...a: unknown[]) => listEmployeeBenefitTerms(...a) as unknown,
}));

let rolledBack = false;
vi.mock('../../src/database/connection.js', () => ({
  withTransaction: async (fn: (client: unknown) => Promise<unknown>) => {
    try {
      return await fn({ fake: 'client' });
    } catch (err) {
      rolledBack = true;
      throw err;
    }
  },
  query: () => Promise.resolve({ rows: [], rowCount: 0 }),
}));

vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: () => undefined,
  resolveEntity: () => Promise.resolve({ tenantId: 'T1', entityId: 'E1', entityName: 'Acme SA' }),
  listEntities: () => Promise.resolve([{ id: 'E1', name: 'Acme SA' }]),
}));

vi.mock('../../src/ai/draft-service.js', () => ({
  resolveReviewer: () => Promise.resolve({ userId: 'U1', email: 'a@b.c' }),
}));

const SCOPE = { kind: 'entity', tenantId: 'T1', entityId: 'E1' };
const RECORD = {
  id: '3b2f6f0e-1c1d-4f5e-9a0b-7d6c5e4f3a21',
  employee_number: 'E-0042',
  first_name: 'Ana',
  last_name: 'Ruiz',
  status: 'active',
  country_code: 'MX',
  hire_date: '2026-01-15',
  rfc: 'RUAA900101AB1',
  curp: 'RUAA900101MDFZNN09',
  nss: '12345678901',
  infonavit_credit_number: '1506123456',
  email: 'ana@example.test',
  phone: '5555555555',
  salary_type: 'salary',
  currency_code: 'MXN',
};

let exitCode: number | undefined;
let errors: unknown[] = [];
let out = '';
const deps = {
  palette: {
    dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
    red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
  },
  shutdown: (c: number) => { exitCode = c; },
  reportError: (e: unknown) => { errors.push(e); },
};

function build(): Command {
  const program = new Command('mnemosine').exitOverride();
  registerEmployeeCommand(program, deps as never);
  return program;
}

async function run(argv: string[]): Promise<void> {
  exitCode = undefined;
  errors = [];
  out = '';
  await build().parseAsync(['node', 'mnemosine', ...argv]);
}

function rowsOf(): Array<Record<string, string>> {
  return (JSON.parse(out) as { rows: Array<Record<string, string>> }).rows;
}

function leaf(name: string): Command {
  const family = build().commands.find((c) => c.name() === 'employee')!;
  return family.commands.find((c) => c.name() === name)!;
}

let tmp: string;
function file(content: unknown): string {
  const p = path.join(tmp, `e-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
  return p;
}

const DRAFT = {
  employee_number: 'E-0042', first_name: 'Ana', last_name: 'Ruiz',
  rfc: 'RUAA900101AB1', curp: 'RUAA900101MDFZNN09', nss: '12345678901',
};

beforeEach(() => {
  process.env.MNEMOSINE_ENTITY = 'E1';
  getEmployee.mockReset();
  listEmployees.mockReset();
  createEmployee.mockReset();
  setEmployeeFiscalData.mockReset();
  rolledBack = false;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'employee-cli-'));
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.MNEMOSINE_ENTITY;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('the employee family obeys the rulebook', () => {
  it('has create, show, list and edit with their Spanish aliases and no audit violation', () => {
    const program = build();
    const family = program.commands.find((c) => c.name() === 'employee')!;
    expect(family.aliases()).toEqual(['empleado']);
    expect(family.commands.map((c) => [c.name(), c.aliases()[0]])).toEqual([
      ['create', 'crear'],
      ['show', 'ver'],
      ['list', 'listar'],
      ['edit', 'editar'],
      ['opening-ytd', 'acumulado-inicial'],
      ['benefit-terms', 'prestaciones'],
    ]);
    expect(auditProgram(program)).toEqual([]);
  });

  it('create is a write the agent may not call; show and list are reads it may', () => {
    expect(riskOf(leaf('create'))).toMatchObject({ risk: 'escritura', agent: false });
    expect(riskOf(leaf('show'))).toMatchObject({ risk: 'lectura', agent: true });
    expect(riskOf(leaf('list'))).toMatchObject({ risk: 'lectura', agent: true });
    expect(riskOf(leaf('edit'))).toMatchObject({ risk: 'escritura', agent: false });
  });

  it('no leaf takes a tax identifier as a flag', () => {
    for (const name of ['create', 'show', 'list', 'edit']) {
      const longs = leaf(name).options.map((o) => o.long);
      for (const pii of ['--rfc', '--curp', '--nss', '--ssn', '--clabe']) expect(longs).not.toContain(pii);
    }
  });
});

// Decision review #1515: the wages paid before the system, per base, that the yearly caps count.
describe('employee opening-ytd', () => {
  const group = (): Command => leaf('opening-ytd');
  const sub = (name: string): Command => group().commands.find((c) => c.name() === name)!;

  it('add is a write the agent may not call, with its source and reason mandatory; list is a read', () => {
    expect(group().commands.map((c) => [c.name(), c.aliases()[0]])).toEqual([['add', 'agregar'], ['list', 'listar']]);
    expect(riskOf(sub('add'))).toMatchObject({ risk: 'escritura', agent: false, remote: 'server' });
    expect(riskOf(sub('list'))).toMatchObject({ risk: 'lectura', agent: true });
    const mandatory = sub('add').options.filter((o) => o.mandatory).map((o) => o.long);
    expect(mandatory).toEqual(['--year', '--base', '--wages', '--source', '--reason']);
  });

  it('add hands the reference, the figure, the entity scope and the user to the writer', async () => {
    addOpeningYtd.mockResolvedValue({ id: 'o-1', employee_number: 'US-0007', calendar_year: 2026, base: 'futa', state: null, wages: '7000.00' });
    await run([
      'employee', 'opening-ytd', 'add', 'US-0007', '--year', '2026', '--base', 'futa', '--wages', '7000.00',
      '--source', 'YTD register', '--reason', 'moved here in July', '--json',
    ]);
    expect(errors).toEqual([]);
    expect(exitCode).toBe(ExitCode.OK);
    expect(addOpeningYtd).toHaveBeenCalledWith(
      'US-0007',
      { year: '2026', base: 'futa', state: undefined, wages: '7000.00', source: 'YTD register', reason: 'moved here in July' },
      SCOPE,
      { userId: 'U1' }
    );
    expect(rowsOf()[0]).toMatchObject({ id: 'o-1', base: 'futa', wages: '7000.00' });
  });

  it('list reads through the entity scope', async () => {
    listOpeningYtd.mockResolvedValue([]);
    await run(['employee', 'opening-ytd', 'list', 'US-0007', '--json']);
    expect(errors).toEqual([]);
    expect(listOpeningYtd).toHaveBeenCalledWith('US-0007', SCOPE);
  });
});

// Decision review #1502: the setting employee_benefit_terms, a worker's own aguinaldo, premium and vacation days.
describe('employee benefit-terms', () => {
  const group = (): Command => leaf('benefit-terms');
  const sub = (name: string): Command => group().commands.find((c) => c.name() === name)!;

  it('set is a write the agent may not call, with its terms, date and source mandatory; list is a read', () => {
    expect(group().commands.map((c) => [c.name(), c.aliases()[0]])).toEqual([['set', 'fijar'], ['list', 'listar']]);
    expect(riskOf(sub('set'))).toMatchObject({ risk: 'escritura', agent: false, remote: 'server' });
    expect(riskOf(sub('list'))).toMatchObject({ risk: 'lectura', agent: true });
    const mandatory = sub('set').options.filter((o) => o.mandatory).map((o) => o.long);
    expect(mandatory).toEqual(['--terms', '--effective-from', '--source']);
  });

  it('set hands the reference, the terms, the entity scope and the user to the writer', async () => {
    setEmployeeBenefitTerms.mockResolvedValue({ id: 'bt-1', employee_number: 'E-0042', terms: 'employee_override', aguinaldo_days: 30 });
    await run([
      'employee', 'benefit-terms', 'set', 'E-0042', '--terms', 'employee_override', '--effective-from', '2026-01-01',
      '--year-end-bonus-days', '30', '--source', 'Individual contract, clause 7', '--json',
    ]);
    expect(errors).toEqual([]);
    expect(exitCode).toBe(ExitCode.OK);
    expect(setEmployeeBenefitTerms).toHaveBeenCalledWith(
      'E-0042',
      {
        terms: 'employee_override',
        effectiveFrom: '2026-01-01',
        yearEndBonusDays: '30',
        vacationPremium: undefined,
        extraVacationDays: undefined,
        source: 'Individual contract, clause 7',
      },
      SCOPE,
      { userId: 'U1' }
    );
    expect(rowsOf()[0]).toMatchObject({ id: 'bt-1', aguinaldo_days: 30 });
  });

  it('list reads through the entity scope', async () => {
    listEmployeeBenefitTerms.mockResolvedValue([]);
    await run(['employee', 'benefit-terms', 'list', 'E-0042', '--json']);
    expect(errors).toEqual([]);
    expect(listEmployeeBenefitTerms).toHaveBeenCalledWith('E-0042', SCOPE);
  });
});

describe('employee show masks tax identifiers', () => {
  it('keeps only the last three characters of RFC, CURP, NSS and the INFONAVIT credit', async () => {
    getEmployee.mockResolvedValue(RECORD);
    await run(['employee', 'show', 'E-0042', '--json']);
    expect(exitCode).toBe(ExitCode.OK);
    expect(getEmployee).toHaveBeenCalledWith('E-0042', SCOPE);
    for (const whole of [RECORD.rfc, RECORD.curp, RECORD.nss, RECORD.infonavit_credit_number]) {
      expect(out).not.toContain(whole);
    }
    const [row] = rowsOf();
    expect(row.rfc).toBe('••••AB1');
    expect(row.curp).toBe('••••N09');
    expect(row.nss).toBe('••••901');
    expect(row.infonavit_credit).toBe('••••456');
    expect(row.email).toBe(RECORD.email);
  });

  it('--redacted hides the identifiers, e-mail and phone entirely', async () => {
    getEmployee.mockResolvedValue(RECORD);
    await run(['employee', 'show', 'E-0042', '--redacted', '--json']);
    const [row] = rowsOf();
    expect([row.rfc, row.curp, row.nss, row.email, row.phone]).toEqual(Array(5).fill('(redacted)'));
    expect(out).not.toContain('AB1');
  });

  it('an absent identifier prints empty, never as a mask of nothing', () => {
    expect(maskIdentifier(null, false)).toBe('');
    expect(maskIdentifier('', true)).toBe('');
    expect(maskIdentifier('AB', false)).toBe('••••');
  });

  it('an employee outside the scope surfaces the service 404 as a failure', async () => {
    getEmployee.mockRejectedValue(Object.assign(new Error('Employee not found'), { statusCode: 404 }));
    await run(['employee', 'show', 'E-9999']);
    expect(errors).toHaveLength(1);
    expect(exitCode).not.toBe(ExitCode.OK);
  });
});

describe('employee list', () => {
  it('always passes the entity to the service and prints no identifier', async () => {
    listEmployees.mockResolvedValue([{ ...RECORD }]);
    await run(['employee', 'list', '--json', '-n', '5']);
    expect(exitCode).toBe(ExitCode.OK);
    expect(listEmployees).toHaveBeenCalledWith('T1', {
      entity_id: 'E1', status: 'active', country: undefined, limit: 5, offset: undefined,
    });
    expect(out).not.toContain(RECORD.rfc);
    expect(out).not.toContain(RECORD.email);
  });

  it('--all drops the status filter and --country is normalized', async () => {
    listEmployees.mockResolvedValue([]);
    await run(['employee', 'list', '--all', '--country', 'mx']);
    expect(listEmployees.mock.calls[0][1]).toMatchObject({ entity_id: 'E1', status: undefined, country: 'MX' });
  });

  it('refuses a state the schema does not have, and more than one state', () => {
    expect(() => statusFilter({ status: ['fired'] })).toThrow(CliError);
    expect(() => statusFilter({ status: ['active', 'terminated'] })).toThrow(/one state/);
    expect(statusFilter({ status: ['Terminated'] })).toBe('terminated');
  });
});

describe('employee create', () => {
  it('reads the record from the file, stamps the scope and the user, and masks the echo', async () => {
    createEmployee.mockResolvedValue('new-id');
    await run(['employee', 'create', '--file', file(DRAFT), '--country', 'mx', '--hire-date', '2026-10-01', '--json']);
    expect(errors).toEqual([]);
    expect(exitCode).toBe(ExitCode.OK);
    expect(createEmployee).toHaveBeenCalledWith({
      ...DRAFT, country_code: 'MX', hire_date: '2026-10-01',
      tenant_id: 'T1', entity_id: 'E1', created_by: 'U1',
    });
    expect(out).not.toContain(DRAFT.rfc);
    expect(rowsOf()[0]).toMatchObject({ id: 'new-id', rfc: '••••AB1', status: 'active' });
  });

  it('--dry-run runs the real writer on a transaction and rolls it back', async () => {
    createEmployee.mockResolvedValue('rehearsed-id');
    await run(['employee', 'create', '--file', file(DRAFT), '--country', 'MX', '--hire-date', '2026-10-01', '--dry-run', '--json']);
    expect(errors).toEqual([]);
    expect(createEmployee.mock.calls[0][1]).toEqual({ client: { fake: 'client' } });
    expect(rolledBack).toBe(true);
    expect(rowsOf()[0]).toMatchObject({ id: 'rehearsed-id', status: 'rehearsed' });
  });

  it('without --file it refuses before touching the database', async () => {
    await run(['employee', 'create', '--country', 'MX']);
    expect((errors[0] as CliError).exitCode).toBe(ExitCode.USAGE);
    expect(createEmployee).not.toHaveBeenCalled();
  });

  it('the file cannot choose the entity, the tenant or the author', () => {
    for (const k of ['entity_id', 'tenant_id', 'created_by']) {
      expect(() => readEmployeeDraft(JSON.stringify({ ...DRAFT, [k]: 'x' }), {})).toThrow(/may not set/);
    }
  });

  it('refuses unknown fields, missing ones, a bad country, a bad date and a non-object', () => {
    const ok = { ...DRAFT, country_code: 'MX', hire_date: '2026-10-01' };
    expect(() => readEmployeeDraft(JSON.stringify({ ...ok, frist_name: 'A' }), {})).toThrow(/unknown fields: frist_name/);
    expect(() => readEmployeeDraft(JSON.stringify(DRAFT), {})).toThrow(/Missing hire_date, country_code/);
    expect(() => readEmployeeDraft(JSON.stringify({ ...ok, country_code: 'CA' }), {})).toThrow(/use MX or US/);
    expect(() => readEmployeeDraft(JSON.stringify({ ...ok, hire_date: '01/10/2026' }), {})).toThrow(/YYYY-MM-DD/);
    expect(() => readEmployeeDraft('[]', {})).toThrow(/ONE employee/);
    expect(() => readEmployeeDraft('{', {})).toThrow(/not valid JSON/);
    expect(readEmployeeDraft(JSON.stringify(ok), { paySchedule: 'PS1' })).toMatchObject({ pay_schedule_id: 'PS1' });
  });
});

// MNE-001-278 and MNE-001-928 (#92): the data the payroll CFDI's refusal names a command for.
describe('employee edit', () => {
  it('hands the reference, the code, the entity scope, the user and the reason to the writer', async () => {
    setEmployeeFiscalData.mockResolvedValue({ id: RECORD.id, employee_number: 'E-0042', values: { postal_code: '76028' } });
    await run(['employee', 'edit', 'E-0042', '--postal-code', '76028', '--reason', 'constancia', '--json']);
    expect(errors).toEqual([]);
    expect(exitCode).toBe(ExitCode.OK);
    expect(setEmployeeFiscalData).toHaveBeenCalledWith('E-0042', { postal_code: '76028' }, SCOPE, { userId: 'U1', reason: 'constancia' });
    expect(rowsOf()).toEqual([{ number: 'E-0042', postal_code: '76028', id: RECORD.id }]);
  });

  it('with nothing to set it refuses by key before touching the database', async () => {
    await run(['employee', 'edit', 'E-0042']);
    expect((errors[0] as CliError).exitCode).toBe(ExitCode.USAGE);
    expect((errors[0] as CliError).message).toMatch(/^Nothing to set: pass --postal-code, --risk-class, --work-state, --sbc, --minimum-wage-zone, --sat-contract, --sat-regime, --number, --position with --position-from, or --file/);
    expect(setEmployeeFiscalData).not.toHaveBeenCalled();
  });

  it('MNE-001-1039: --sat-contract, --sat-regime and --number reach the writer as the columns they set', async () => {
    setEmployeeFiscalData.mockResolvedValueOnce({
      id: RECORD.id, employee_number: 'E-43', values: { tipo_contrato_sat: '09', tipo_regimen_sat: '09', employee_number: 'E-43' },
    });
    await run(['employee', 'edit', 'E-0042', '--sat-contract', '09', '--sat-regime', '09', '--number', 'E-43', '--json']);
    expect(exitCode).toBe(ExitCode.OK);
    expect(setEmployeeFiscalData).toHaveBeenCalledWith(
      'E-0042', { tipo_contrato_sat: '09', tipo_regimen_sat: '09', employee_number: 'E-43' }, SCOPE, { userId: 'U1', reason: undefined }
    );
    expect(rowsOf()[0]).toMatchObject({ number: 'E-43', tipo_contrato_sat: '09', tipo_regimen_sat: '09' });
  });

  it('MNE-001-1375: --position and --position-from reach the writer together, and hiring takes the position in its file', async () => {
    setEmployeeFiscalData.mockResolvedValueOnce({
      id: RECORD.id, employee_number: 'E-0042', values: { position: 'Cajera', position_from: '2026-03-01' },
    });
    await run(['employee', 'edit', 'E-0042', '--position', 'Cajera', '--position-from', '2026-03-01', '--json']);
    expect(errors).toEqual([]);
    expect(rowsOf()[0]).toEqual({ number: 'E-0042', position: 'Cajera', position_from: '2026-03-01', id: RECORD.id });
    expect(setEmployeeFiscalData).toHaveBeenCalledWith(
      'E-0042', { position: 'Cajera', position_from: '2026-03-01' }, SCOPE, { userId: 'U1', reason: undefined }
    );
    const hire = { employee_number: 'E-1', first_name: 'Ana', last_name: 'Ruiz', hire_date: '2026-03-01', country_code: 'MX', position: 'Cajera' };
    expect(readEmployeeDraft(JSON.stringify(hire), {})).toMatchObject({ position: 'Cajera' });
  });

  // MNE-001-1029: the integrated daily wage the payroll CFDI states and the IMSS quotas are computed on.
  it('--sbc hands the integrated daily wage to the writer as typed', async () => {
    setEmployeeFiscalData.mockResolvedValue({ id: RECORD.id, employee_number: 'E-0042', values: { sbc: '524.6575' } });
    await run(['employee', 'edit', 'E-0042', '--sbc', '524.6575', '--json']);
    expect(errors).toEqual([]);
    expect(setEmployeeFiscalData).toHaveBeenCalledWith('E-0042', { sbc: '524.6575' }, SCOPE, { userId: 'U1', reason: undefined });
    expect(rowsOf()).toEqual([{ number: 'E-0042', sbc: '524.6575', id: RECORD.id }]);
    expect(leaf('edit').helpInformation()).toContain('--sbc <amount>');
  });

  // Decision review #1509: the worker's own zone measures their IMSS old-age band.
  it('--minimum-wage-zone hands the employee\'s zone to the writer, and the help names the zones', async () => {
    setEmployeeFiscalData.mockResolvedValue({ id: RECORD.id, employee_number: 'E-0042', values: { minimum_wage_zone: 'general' } });
    await run(['employee', 'edit', 'E-0042', '--minimum-wage-zone', 'general', '--json']);
    expect(errors).toEqual([]);
    expect(setEmployeeFiscalData).toHaveBeenCalledWith('E-0042', { minimum_wage_zone: 'general' }, SCOPE, { userId: 'U1', reason: undefined });
    expect(rowsOf()).toEqual([{ number: 'E-0042', minimum_wage_zone: 'general', id: RECORD.id }]);
    expect(leaf('edit').helpInformation()).toContain('general | northern_border');
  });

  it('takes RFC, CURP and NSS from --file and the class and the state from flags, and prints what the writer masked', async () => {
    const file = path.join(tmp, 'ids.json');
    fs.writeFileSync(file, JSON.stringify({ rfc: RECORD.rfc, curp: RECORD.curp, nss: 12345678901 }));
    setEmployeeFiscalData.mockResolvedValue({
      id: RECORD.id, employee_number: 'E-0042',
      values: { rfc: '••••AB1', curp: '••••N09', nss: '••••901', riesgo_puesto: '02', work_state: 'QUE' },
    });
    await run(['employee', 'edit', 'E-0042', '--file', file, '--risk-class', '2', '--work-state', 'QUE', '--json']);
    expect(errors).toEqual([]);
    expect(setEmployeeFiscalData).toHaveBeenCalledWith(
      'E-0042',
      { rfc: RECORD.rfc, curp: RECORD.curp, nss: '12345678901', riesgo_puesto: '2', work_state: 'QUE' },
      SCOPE, { userId: 'U1', reason: undefined }
    );
    for (const whole of [RECORD.rfc, RECORD.curp, RECORD.nss]) expect(out).not.toContain(whole);
    expect(rowsOf()).toEqual([
      { number: 'E-0042', rfc: '••••AB1', curp: '••••N09', nss: '••••901', riesgo_puesto: '02', work_state: 'QUE', id: RECORD.id },
    ]);
  });

  it('--file carries the identifiers only: any other field is refused before the database', async () => {
    const file = path.join(tmp, 'more.json');
    fs.writeFileSync(file, JSON.stringify({ rfc: RECORD.rfc, postal_code: '76028' }));
    await run(['employee', 'edit', 'E-0042', '--file', file]);
    expect((errors[0] as CliError).exitCode).toBe(ExitCode.USAGE);
    expect((errors[0] as CliError).message).toBe('--file has unknown fields: postal_code.');
    expect(setEmployeeFiscalData).not.toHaveBeenCalled();
  });

  // MNE-001-976 (#91): a US employee's new Form W-4, read by the writer's parseW4.
  it('--w4 hands the form as written to the writer, and a file that is not JSON is refused by key first', async () => {
    const w4 = { form_year: 2026, filing_status: 'single', multiple_jobs_box: true, effective_from: '2026-08-01' };
    setEmployeeFiscalData.mockResolvedValue({ id: RECORD.id, employee_number: 'US-0007', values: { w4_data: w4, is_exempt_fit: false } });
    await run(['employee', 'edit', 'US-0007', '--w4', file(w4), '--reason', 'W-4 of August', '--json']);
    expect(errors).toEqual([]);
    expect(setEmployeeFiscalData).toHaveBeenCalledWith('US-0007', { w4_data: w4 }, SCOPE, { userId: 'U1', reason: 'W-4 of August' });
    expect(rowsOf()).toEqual([{ number: 'US-0007', w4_data: w4, is_exempt_fit: false, id: RECORD.id }]);

    setEmployeeFiscalData.mockClear();
    await run(['employee', 'edit', 'US-0007', '--w4', file('{"form_year": 2026,')]);
    expect((errors[0] as CliError).exitCode).toBe(ExitCode.USAGE);
    expect((errors[0] as CliError).message).toBe('--w4 is not valid JSON: write the Form W-4 as one JSON object. Nothing was saved.');
    expect(setEmployeeFiscalData).not.toHaveBeenCalled();
    expect(leaf('edit').helpInformation()).toContain('--w4 <path>');
  });

  it('the help is the catalogue text, in English and in Spanish', async () => {
    const { t } = await import('../../src/i18n/index.js');
    const help = leaf('edit').helpInformation();
    expect(help).toContain(t('help.employee.edit.option.postal_code', {}, 'en'));
    expect(t('help.employee.edit.option.postal_code', {}, 'es')).toMatch(/constancia de situación fiscal/);
    expect(t('help.employee.edit.description', {}, 'es')).toMatch(/CFDI de nómina/);
  });
});
