import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Command } from 'commander';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import type { CliError } from '../../src/cli/kernel/cli-error.js';
import { registerFilingListCommand } from '../../src/cli/filing-list-command.js';
import { registerFilingRecordCommand } from '../../src/cli/filing-record-command.js';
import { filedRecordLines } from '../../src/cli/period-command.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { periodFiledRecord } from '../../src/services/accounting/period-filed-record.js';
import {
  balancesInFavorBefore, filedChainOf, filedReturnInForce, provisionalPaymentsBefore, recordFiledReturn, withholdingsRemittedIn,
  type FiledReturnFiling,
} from '../../src/services/fiscal/filed-returns.js';
import { monthlyObligations } from '../../src/services/fiscal/monthly-obligations.js';
import type { AppError } from '../../src/utils/errors.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1266 (#1331) · EACH FILED RETURN WITH ITS OWN PERIOD
//
// One employer files its IVA of July 2026 and pays the IMSS of August, the
// retirement fees and the INFONAVIT of July and August, the payroll tax of
// Jalisco and of Mexico City of August, and files its annual ISR of 2026.
// Each stays once with its period, `filing list` shows them together, a second
// original of a period is refused, and no reader of one month takes a return
// of two months or of a year for its own. Every number is synthetic.
// ============================================================

// The annual return of 2026 is filed in 2027: the leaf reads the entity's day here.
vi.mock('../../src/services/policy/today.js', async (original) => ({
  ...(await original<typeof import('../../src/services/policy/today.js')>()), todayFor: async () => '2027-06-30',
}));

let a: Fixture;
let b: Fixture;
let email: string;
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };

interface CliResult { exitCode?: number; out: string; err: string; error?: CliError }

async function cli(argv: string[], fx: Fixture | null = a): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    const deps = {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.error = e as CliError; r.err += `${(e as Error).message}\n`; },
    };
    registerFilingRecordCommand(p, deps);
    registerFilingListCommand(p, deps);
    await p.parseAsync(['node', 'mnemosine', 'filing', ...argv, ...(fx ? ['-e', fx.entityId] : []), '-t', a.tenantId, '-u', email]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}
type Row = Record<string, string | null>;
const rowsOf = (r: CliResult): Row[] => {
  expect(r.exitCode, r.err).toBe(0);
  return (JSON.parse(r.out) as { rows: Row[] }).rows;
};
const record = (flags: Record<string, string>, extra: string[] = []): string[] =>
  ['record', ...Object.entries(flags).map(([k, v]) => `--${k}=${v}`), ...extra];

const SOCIAL = { 'filed-on': '2026-09-17', acuse: 'SUA-SYN-0901', 'capture-line': 'LC-SYN-0901', 'paid-on': '2026-09-17' };
const JALISCO = { form: 'isn', state: 'JAL', period: '2026-08', 'filed-on': '2026-09-11', acuse: 'ST-SYN-01', payable: '3000.00' };
const FILINGS: Array<[Record<string, string>, string[]]> = [
  [{ form: 'iva', period: '2026-07', 'filed-on': '2026-08-14', acuse: 'OP-SYN-0701', 'in-favor': '5000.00' }, []],
  [{ ...SOCIAL, form: 'imss', period: '2026-08', payable: '4000.00', paid: '4000.00' }, []],
  [{ ...SOCIAL, form: 'rcv', period: '2026-B4', payable: '6000.00', paid: '6000.00' }, ['--same-submission']],
  [{ ...SOCIAL, form: 'infonavit', period: '2026-B4', payable: '9800.00', paid: '9800.00' }, ['--same-submission']],
  [JALISCO, []],
  // Another state numbers its receipts on its own: the same number is another return.
  [{ ...JALISCO, state: 'cmx', payable: '1500.00' }, []],
  [{ form: 'isr-annual', period: 'FY2026', 'filed-on': '2027-03-30', acuse: 'OP-SYN-AN26', payable: '12000.00' }, []],
];

const scopeOf = (f: Fixture) => entityScope(f.tenantId, f.entityId);
const save = (f: Fixture, x: Partial<FiledReturnFiling>) =>
  recordFiledReturn(scopeOf(f), { obligation: 'state_payroll_tax', filedOn: '2027-06-30', amountPayable: '1.00', ...x } as FiledReturnFiling);
const refused = async (f: Fixture, x: Partial<FiledReturnFiling>): Promise<string | undefined> =>
  (await save(f, x).then(() => { throw new Error('it was recorded'); }, (e: AppError) => e)).messageKey?.key;

beforeAll(async () => {
  setLanguage('en');
  a = await crearInquilino('MNE-001-1266 A');
  b = await crearEntidadHermana(a, 'MNE-001-1266 B');
  email = `periods-${randomUUID().slice(0, 8)}@example.test`;
  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, roles, permissions, accessible_entities, is_active)
     VALUES ($1, $2, $3, 'x', '["admin"]'::jsonb, '["*"]'::jsonb, $4::jsonb, true)`,
    [randomUUID(), a.tenantId, email, JSON.stringify([a.entityId, b.entityId])]
  );
  for (const [flags, extra] of FILINGS) {
    const r = await cli(record(flags, extra));
    expect(r.exitCode, `${flags.form}: ${r.err}`).toBe(0);
  }
}, 180_000);

afterAll(async () => {
  resetLanguage();
  await closeDatabase();
});

describe('filing record keeps each return with its own period', () => {
  it('filing list shows them together, each once, with its period and its state', async () => {
    const rows = rowsOf(await cli(['list', '--year', '2026', '--json']));
    expect(rows.map((x) => [x.form, x.period, x.state, x.status, x.acuse, x.payable])).toEqual([
      ['imss', '2026-08', null, 'filed', 'SUA-SYN-0901', '4000.00'],
      ['rcv', '2026-B4', null, 'filed', 'SUA-SYN-0901', '6000.00'],
      ['infonavit', '2026-B4', null, 'filed', 'SUA-SYN-0901', '9800.00'],
      ['isr-annual', 'FY2026', null, 'filed', 'OP-SYN-AN26', '12000.00'],
      ['iva', '2026-07', null, 'filed', 'OP-SYN-0701', '0.00'],
      ['isn', '2026-08', 'CMX', 'filed', 'ST-SYN-01', '1500.00'],
      ['isn', '2026-08', 'JAL', 'filed', 'ST-SYN-01', '3000.00'],
    ]);
    const states = rowsOf(await cli(['list', '--year', '2026', '--form', 'isn', '--json']));
    expect(states.map((x) => x.state)).toEqual(['CMX', 'JAL']);
  });

  it('for the whole firm, every client\'s are there with the rest', async () => {
    expect((await cli(record({ ...JALISCO, acuse: 'ST-SYN-B' }), b)).exitCode).toBe(0);
    const rows = rowsOf(await cli(['list', '--year', '2026', '--all-entities', '--json'], null));
    expect(rows.map((x) => x.entity)).toEqual([...Array<string>(7).fill('MNE-001-1266 A'), 'MNE-001-1266 B']);
  });

  it.each(FILINGS)('a second original of %o is refused, and an amendment of it is not', async (flags, extra) => {
    const second = { ...flags, acuse: `${flags.acuse}-BIS-${flags.form}` };
    const r = await cli(record(second, ['--dry-run']));
    expect([r.exitCode, r.error?.message]).toEqual([6, expect.stringMatching(/already recorded: another return for that period is an amendment/)]);
    const again = await cli(record(flags, [...extra, '--dry-run']));
    expect(again.error?.message).toMatch(/is already recorded for this tax/);
    const fixed = await cli(['correct', ...record({ ...second, replaces: flags.acuse, 'filed-on': '2027-05-04', ...(flags['paid-on'] ? { 'paid-on': '2027-05-04' } : {}) }, ['--dry-run', '--json']).slice(1)]);
    expect(rowsOf(fixed)[0]).toMatchObject({ form: flags.form, period: flags.period, return_type: 'amended', replaces: flags.acuse });
  });

  it.each([
    ['a payroll tax without its state', { ...JALISCO, state: '' }, 'filing.record.state_invalid'],
    ['a state that does not exist', { ...JALISCO, state: 'JLA' }, 'filing.record.state_invalid'],
    ['a state on another return', { ...JALISCO, form: 'infonavit', period: '2026-B5' }, 'filing.record.state_only_isn'],
    ['an INFONAVIT of one month', { ...SOCIAL, form: 'infonavit', period: '2026-09', payable: '1' }, 'filing.record.period_invalid'],
    ['an annual return of a month', { ...SOCIAL, form: 'isr-annual', period: '2026-12', payable: '1' }, 'filing.record.period_invalid'],
    ['an IVA of two months', { ...SOCIAL, form: 'iva', period: '2026-B4', payable: '1' }, 'filing.record.period_invalid'],
    ['a seventh period of two months', { ...SOCIAL, form: 'infonavit', period: '2026-B7', payable: '1' }, 'filing.record.period_invalid'],
  ])('refuses %s by key, before any query', async (_, flags, key) => {
    const r = await cli(record(flags));
    expect([r.exitCode, r.error?.key]).toEqual([2, key]);
  });
});

describe('the rules of the record, for the new returns', () => {
  it('a state\'s periods of different lengths do not cover the same month twice', async () => {
    const tax = { stateCode: 'GUA' };
    await save(b, { ...tax, period: '2026-B1', acknowledgementNumber: 'GTO-1' });
    await save(b, { ...tax, period: '2026-03', acknowledgementNumber: 'GTO-2' });
    for (const [period, key] of [
      ['2026-01', 'filed_return.period_overlaps'], ['2026-02', 'filed_return.period_overlaps'],
      ['2026-Q1', 'filed_return.period_overlaps'], ['2026-B2', 'filed_return.period_overlaps'],
      ['2026-B1', 'filed_return.original_exists'],
    ] as const) {
      expect(await refused(b, { ...tax, period, acknowledgementNumber: 'GTO-3' }), period).toBe(key);
    }
    // Next to them, and in another state, there is room.
    await save(b, { ...tax, period: '2026-Q2', acknowledgementNumber: 'GTO-3' });
    await save(b, { stateCode: 'NLE', period: '2026-Q1', acknowledgementNumber: 'GTO-1' });
  });

  it('an amendment keeps the period and the state of what it replaces', async () => {
    const amended = { filedOn: '2027-07-01', acknowledgementNumber: 'GTO-9', replacesAcknowledgement: 'GTO-2' };
    expect(await refused(b, { ...amended, stateCode: 'NLE', period: '2026-03' })).toBe('filed_return.replaced_unknown');
    expect(await refused(b, { ...amended, stateCode: 'GUA', period: '2026-Q1' })).toBe('filed_return.replaced_other_period');
  });

  it('one payment to the IMSS serves periods that end together, and a number is compared within its issuer', async () => {
    const social = { stateCode: undefined, filedOn: '2026-11-17' };
    await save(b, { ...social, obligation: 'imss_fees', period: '2026-10', acknowledgementNumber: 'N-1' });
    const infonavit = { ...social, obligation: 'infonavit' as const, period: '2026-B5', acknowledgementNumber: 'N-1' };
    expect(await refused(b, infonavit)).toBe('filed_return.number_held_by_another');
    expect(await refused(b, { ...infonavit, period: '2026-B4', sameSubmission: true })).toBe('filed_return.submission_differs');
    await save(b, { ...infonavit, sameSubmission: true });
    // The SAT's numbers are another series; its annual return is always a submission of its own.
    await save(b, { ...social, obligation: 'iva_monthly', period: '2026-10', acknowledgementNumber: 'N-1' });
    expect(await refused(b, { ...social, obligation: 'isr_annual', period: 'FY2025', acknowledgementNumber: 'N-1', sameSubmission: true }))
      .toBe('filed_return.number_of_another_submission');
  });

  it.each<[string, Partial<FiledReturnFiling>, string]>([
    ['before its two months end', { obligation: 'infonavit', period: '2026-B6', filedOn: '2026-12-31' }, 'filed_return.filed_before_period_ends'],
    ['before its year ends', { obligation: 'isr_annual', period: 'FY2027', filedOn: '2027-12-31' }, 'filed_return.filed_before_period_ends'],
    ['with a period of another length', { obligation: 'isr_annual', period: '2026-Q1' }, 'filed_return.period_not_of_obligation'],
    ['crediting a balance', { obligation: 'isr_annual', period: 'FY2025', credits: [{ sourceAcknowledgement: 'x', amount: '1' }] }, 'filed_return.credits_not_for_obligation'],
    ['with a state it does not have', { obligation: 'isr_annual', period: 'FY2025', stateCode: 'JAL' }, 'filed_return.state_not_for_obligation'],
    ['without the state it has', { period: '2026-05' }, 'filed_return.state_invalid'],
  ])('refuses one %s', async (_, x, key) => {
    expect(await refused(a, { acknowledgementNumber: 'N-X', ...x })).toBe(key);
  });
});

describe('no reader of one month takes them for its own', () => {
  it('the balances, the payments, the chain and the month\'s obligations are the monthly returns\' alone', async () => {
    const scope = scopeOf(a);
    // January is the first month of the annual return, and July of the two-month ones.
    for (const period of ['2026-01', '2026-07']) {
      expect(await filedReturnInForce(scope, 'isr_provisional', period)).toBeNull();
      expect(await filedChainOf(scope, 'isr_provisional', period)).toBeNull();
      expect(await withholdingsRemittedIn(scope, period)).toBeNull();
    }
    expect(await provisionalPaymentsBefore(scope, '2026-12')).toEqual([]);
    expect((await balancesInFavorBefore(scope, 'iva_monthly', '2026-12')).map((x) => x.acknowledgementNumber)).toEqual(['OP-SYN-0701']);
    const refusal = await filedReturnInForce(scope, 'infonavit' as never, '2026-07').catch((e: AppError) => e);
    expect((refusal as AppError).messageKey?.key).toBe('filed_return.obligation_invalid');
    const { obligations } = await monthlyObligations({ tenantId: a.tenantId, entityId: a.entityId }, { period: '2026-07', today: '2026-09-01' });
    expect(obligations.filter((o) => o.filed).map((o) => [o.obligation, o.filed!.acknowledgementNumber])).toEqual([['iva_monthly', 'OP-SYN-0701']]);
    expect(obligations).toHaveLength(6);
  });

  it('a fiscal period names every return that covers it, and the year end only the annual one', async () => {
    const named = async (month: number) =>
      (await periodFiledRecord(scopeOf(a), a.periodos[month])).filed_returns.map((x) => [x.obligation, x.period, x.state]);
    const annual = ['isr_annual', 'FY2026', null];
    expect(await named(3)).toEqual([annual]);
    expect(await named(7)).toEqual([
      annual, ['imss_retirement_fees', '2026-B4', null], ['infonavit', '2026-B4', null], ['iva_monthly', '2026-07', null],
    ]);
    expect(await named(8)).toEqual([
      annual, ['imss_retirement_fees', '2026-B4', null], ['infonavit', '2026-B4', null],
      ['imss_fees', '2026-08', null], ['state_payroll_tax', '2026-08', 'CMX'], ['state_payroll_tax', '2026-08', 'JAL'],
    ]);
    const lines = filedRecordLines('August', await periodFiledRecord(scopeOf(a), a.periodos[8])).join('\n');
    expect(lines).toMatch(/State payroll tax \(ISN\) JAL return \(original\) for 2026-08/);
    expect(lines).toMatch(/INFONAVIT contributions return \(original\) for 2026-B4/);

    const p13 = randomUUID();
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, period_type, start_date, end_date, status)
       VALUES ($1, $2, $3, 13, 'Year-end adjustments 2026', 'adjustment', '2026-12-31', '2026-12-31', 'hard_close')`,
      [p13, a.fiscalYearId, a.entityId]
    );
    expect((await periodFiledRecord(scopeOf(a), p13)).filed_returns.map((x) => x.period)).toEqual(['FY2026']);
  });
});
