import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import pg from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase, query, withTenant } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { registerAnnualExemptPayCommand } from '../../src/cli/annual-exempt-pay-command.js';
import { workpaperLines } from '../../src/cli/annual-income-tax-workpaper-command.js';
import { buildAnnualIncomeTaxWorkpaper, recordWorkpaperItem } from '../../src/services/fiscal/annual-income-tax.js';
import { readAnnualExemptPay } from '../../src/services/payroll/mx/annual-exempt-pay.js';
import { readAnnualIsr } from '../../src/services/payroll/mx/annual-isr.js';
import { addOpeningYtd } from '../../src/services/payroll/usa/opening-ytd.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { t } from '../../src/i18n/index.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-944 (#1422) · THE EXEMPT PAY OF 2026 AND ITS NON-DEDUCTIBLE PART
//
// The company of the SAT's own example, a thousand times larger: benefits of
// 150,000.00 in 650,000.00 in 2025, and of 159,000.00 in 689,000.00 in 2026,
// 0.2307 both years. In 2026 its benefits are a year-end bonus of 100,000.00
// (80,000.00 exempt), a vacation premium of 40,000.00 all exempt and a PTU of
// 19,000.00 (10,000.00 exempt). The exempt PTU is no part of the amount:
// 120,000.00 x 0.47 = 56,400.00. A sister that paid 1,000.00 less of bonus
// goes down to 0.2296: 120,000.00 x 0.53 = 63,600.00.
// ============================================================

let f: Fixture;
let other: Fixture;
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };
const scope = (fx: Fixture) => entityScope(fx.tenantId, fx.entityId);

async function cli(fx: Fixture, ...argv: string[]): Promise<{ exitCode?: number; out: string; err: string }> {
  const r: { exitCode?: number; out: string; err: string } = { out: '', err: '' };
  const [write, writeErr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerAnnualExemptPayCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    await p.parseAsync(['node', 'mnemosine', 'annual', 'exempt-pay', 'calculate', ...argv, '-e', fx.entityId, '-t', fx.tenantId]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

type Country = 'MX' | 'US';
async function hire(fx: Fixture, country: Country = 'MX'): Promise<string> {
  const employee = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, status, country_code, rfc, ssn_encrypted, salary_type, currency_code)
     VALUES ($1, $2, $3, $4, 'Worker', 'Invented', '2020-01-01', 'active', $5, 'XAXX010101000', 'x', 'salary', 'MXN')`,
    [employee, fx.tenantId, fx.entityId, employee.slice(0, 8), country]
  );
  return employee;
}

/** A line of a paycheck: its earning type, its stored key, what was paid and how much of it was exempt. */
type Line = [type: string, key: string | null, paid: number, exempt?: number];
/** The country a paycheck was calculated for, and where it says so: the detail of its calculation or its tax lines. Nothing for a paycheck that says none. */
type Trace = [country: Country, where: 'detail' | 'tax line'];
interface Run { status?: string; start?: string; paidOn?: string; leave?: number; calendar?: Country; traces?: Trace[] }

/** One run that covers the year from `start` and is paid on 31 December unless told otherwise. Gives back its id. */
async function run(fx: Fixture, employee: string, year: number, lines: Line[], r: Run = {}): Promise<string> {
  const [schedule, period, payRun, check] = [uuidv4(), uuidv4(), uuidv4(), uuidv4()];
  const paidOn = r.paidOn ?? `${year}-12-31`;
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, $4, 'monthly', $5, '2024-01-01', true)`, [schedule, fx.tenantId, fx.entityId, schedule.slice(0, 8), r.calendar ?? 'MX']);
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $5, $6, 'draft')`, [period, fx.tenantId, schedule, r.start ?? `${year}-01-01`, paidOn, year]);
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', $4, $5, $6)`, [payRun, fx.tenantId, period, r.status ?? 'paid', year, fx.userId]);
  const gross = lines.reduce((s, [, , paid]) => s + paid, 0);
  const said = (r.traces ?? []).filter(([, where]) => where === 'detail').map(([country]) => [country === 'MX' ? 'isr' : 'fit', 0]);
  await query(
    `INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, taxable_wages_isr, net_pay, calculation_details) VALUES ($1, $2, $3, $4, $5, $5, $5, $6)`,
    [check, fx.tenantId, payRun, employee, gross, said.length > 0 ? JSON.stringify(Object.fromEntries(said)) : null]);
  for (const [country] of (r.traces ?? []).filter(([, where]) => where === 'tax line')) {
    await query(
      `INSERT INTO paycheck_taxes (paycheck_id, tax_type, jurisdiction, employee_employer, taxable_wages, tax_amount) VALUES ($1, $2, $3, 'EE', 0, 0)`,
      [check, ...(country === 'MX' ? ['isr', 'MX'] : ['sit', 'US-CA'])]);
  }
  for (const [type, key, paid, exempt = 0] of lines) {
    await query(
      `INSERT INTO paycheck_earnings (paycheck_id, earning_type, amount, is_taxable_isr, isr_exempt_amount, isr_taxable_amount, cfdi_clave_sat)
       VALUES ($1, $2, $3, true, $4, $5, $6)`, [check, type, paid, exempt, paid - exempt, key]);
  }
  if (r.leave) {
    await query(
      `INSERT INTO paycheck_deductions (paycheck_id, tenant_id, deduction_type, amount, cfdi_clave_sat, days, disability_type, disability_from, disability_imss_certified)
       VALUES ($1, $2, 'leave', $3, '006', 2, '02', $4, true)`, [check, fx.tenantId, r.leave, `${year}-01-01`]);
  }
  return payRun;
}

const LAST_YEAR: Line[] = [['salary', '001', 500000], ['aguinaldo', '002', 150000, 50000]];
const thisYear = (bonus: number): Line[] => [
  ['salary', '001', 500000], ['overtime', '019', 20000], ['commission', null, 10000],
  ['aguinaldo', null, bonus, 80000], ['prima_vacacional', '021', 40000, 40000], ['ptu', '003', 19000, 10000],
];
/** 400.00 of wages and a benefit of 100.00, all exempt. */
const SMALL: Line[] = [['salary', '001', 400], ['aguinaldo', '002', 100, 100]];
const company = async (name: string): Promise<{ fx: Fixture; worker: string }> => {
  const fx = await crearEntidadHermana(f, name);
  return { fx, worker: await hire(fx) };
};
const codes = (s: { findings: Array<{ code: string }> }): string[] => s.findings.map((x) => x.code);

beforeAll(async () => {
  other = await crearInquilino('MNE-001-944 · the other tenant');
  f = await crearInquilino('MNE-001-944 · exempt pay', { taxRegime: '601' });
  await seedPolicies({ tenantId: f.tenantId });
  const worker = await hire(f);
  await run(f, worker, 2025, LAST_YEAR);
  await run(f, worker, 2026, [...thisYear(100000), ['per_diem', '050', 5000, 5000], ['fees', '046', 7000]]);
}, 180_000);

afterAll(() => closeDatabase());

describe('the exempt pay of the year', () => {
  it('ACCEPTANCE: the SAT\'s example gives 0.2307 both years, and 120,000.00 exempt leave 56,400.00 not deductible', async () => {
    const s = await readAnnualExemptPay(scope(f), 2026);
    expect(s).toMatchObject({
      quotient: '0.2307', previous_quotient: '0.2307', factor: '0.47', exempt: '135000.00', counted: '120000.00', non_deductible: '56400.00',
      opening: null,
    });
    expect(s.lines.map((l) => [l.earning_type, l.key, l.treatment, l.paid, l.exempt, l.counted])).toEqual([
      ['aguinaldo', '002', 'benefit', '100000.00', '80000.00', '80000.00'],
      ['commission', '028', 'pay', '10000.00', '0.00', '0.00'],
      ['fees', '046', 'assimilated', '7000.00', '0.00', '0.00'],
      ['overtime', '019', 'pay', '20000.00', '0.00', '0.00'],
      ['per_diem', '050', 'travel_expenses', '5000.00', '5000.00', '0.00'],
      ['prima_vacacional', '021', 'benefit', '40000.00', '40000.00', '40000.00'],
      ['ptu', '003', 'profit_sharing', '19000.00', '10000.00', '0.00'],
      ['salary', '001', 'pay', '500000.00', '0.00', '0.00'],
    ]);
    expect(codes(s)).toEqual(['TRAVEL-EXPENSES']);
  });

  it('ACCEPTANCE: a sister whose benefits went down is at 0.53, 63,600.00, and neither counts the other', async () => {
    const { fx, worker } = await company('MNE-001-944 · lower benefits');
    await run(fx, worker, 2025, LAST_YEAR);
    await run(fx, worker, 2026, thisYear(99000));
    expect(await readAnnualExemptPay(scope(fx), 2026)).toMatchObject({
      quotient: '0.2296', previous_quotient: '0.2307', factor: '0.53', counted: '120000.00', non_deductible: '63600.00', findings: [],
    });
    expect((await readAnnualExemptPay(scope(f), 2026)).non_deductible).toBe('56400.00');
  });

  it('with no year before in the system the factor is 0.53, and a draft run is named and not counted', async () => {
    const { fx, worker } = await company('MNE-001-944 · first year');
    await run(fx, worker, 2026, thisYear(100000));
    await run(fx, worker, 2026, [['aguinaldo', '002', 99999, 99999]], { status: 'calculated' });
    await run(fx, worker, 2026, [['aguinaldo', '002', 88888, 88888]], { status: 'voided' });
    const s = await readAnnualExemptPay(scope(fx), 2026);
    expect(s).toMatchObject({ quotient: '0.2307', previous_quotient: null, factor: '0.53', non_deductible: '63600.00' });
    expect(s.findings.map((x) => [x.code, x.text.params?.year])).toEqual([['RUNS-NOT-APPROVED', 2026], ['NO-PAY', 2025]]);
  });

  it('opening figures go on their own line, their year has no quotient, and one that does not say what was exempt is named', async () => {
    const { fx, worker } = await company('MNE-001-944 · payroll moved in July');
    await run(fx, worker, 2025, LAST_YEAR);
    await run(fx, worker, 2026, thisYear(100000), { start: '2026-07-01' });
    const opening = (employee: string, base: string, wages: string) => addOpeningYtd(employee,
      { year: 2026, base, wages, source: 'Register of the previous provider', reason: 'Payroll moved here on 1 July' }, scope(fx), { userId: fx.userId });
    await opening(worker, 'isr_total_income', '90000.00');
    await opening(worker, 'isr_taxable_income', '80000.00');
    await opening(await hire(fx), 'isr_total_income', '70000.00');
    const s = await readAnnualExemptPay(scope(fx), 2026);
    expect(s).toMatchObject({
      opening: { paid: '90000.00', exempt: '10000.00' }, quotient: null, previous_quotient: '0.2307', factor: '0.53',
      counted: '130000.00', non_deductible: '68900.00',
    });
    expect(codes(s)).toEqual(['OPENING-FIGURES', 'OPENING-FIGURES-INCOMPLETE']);
  });

  it('a line with no SAT key, a worker paid somewhere else first and a year without December are named', async () => {
    const { fx, worker } = await company('MNE-001-944 · doubts');
    await run(fx, worker, 2025, LAST_YEAR, { start: '2025-07-01' });
    await run(fx, worker, 2026, [['salary', '001', 500000], ['bonus', null, 10000, 1000]], { paidOn: '2026-11-30' });
    const s = await readAnnualExemptPay(scope(fx), 2026);
    expect(s).toMatchObject({ quotient: null, previous_quotient: null, factor: '0.53', counted: '1000.00', non_deductible: '530.00' });
    expect(s.findings.map((x) => [x.code, x.text.params?.year])).toEqual([
      ['LINES-WITHOUT-KEY', 2026], ['DECEMBER-NOT-PAID', 2026], ['PAID-ELSEWHERE-FIRST', 2025],
    ]);
  });

  it('the leave discounted is not pay: 150,000.00 of 640,000.00 is 0.2343', async () => {
    const { fx, worker } = await company('MNE-001-944 · leave');
    await run(fx, worker, 2026, [['salary', '001', 500000], ['aguinaldo', '002', 150000, 50000]], { leave: 10000 });
    expect((await readAnnualExemptPay(scope(fx), 2026)).quotient).toBe('0.2343');
  });

  it('another tenant reads nothing of it, and a company without Mexican books is refused by key', async () => {
    await withTenant(other.tenantId, async () => {
      await expect(readAnnualExemptPay(entityScope(other.tenantId, f.entityId), 2026)).rejects.toMatchObject({ statusCode: 404 });
    });
    const { fx } = await company('MNE-001-944 · United States');
    await query(`UPDATE legal_entities SET incorporation_country = 'US', accounting_standard = 'us_gaap' WHERE id = $1`, [fx.entityId]);
    await expect(readAnnualExemptPay(scope(fx), 2026)).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.annual_exempt_pay.not_mexican' },
    });
  });
});

describe('annual exempt-pay calculate', () => {
  it('prints the lines, the quotients, the factor and the amount, and says what is not in the sheet', async () => {
    const json = await cli(f, '--year', '2026', '--json');
    expect(json.exitCode, json.err).toBe(0);
    const rows = (JSON.parse(json.out) as { rows: Array<Record<string, string | null>> }).rows;
    expect(rows.slice(-6).map((r) => [r.line, r.exempt, r.counted, r.value])).toEqual([
      ['total', '135000.00', '120000.00', null], ['benefit_quotient', null, null, '0.2307'], ['previous_benefit_quotient', null, null, '0.2307'],
      ['factor', null, null, '0.47'], ['non_deductible', null, null, '56400.00'], ['findings', null, null, null],
    ]);
    expect(rows.at(-1)?.source).toBe('TRAVEL-EXPENSES');
    const table = await cli(f, '--year', '2026');
    expect(table.err).toContain('56400.00 is not deductible');
    expect(table.err).toContain('did not go down');
    expect(table.err).toContain('outside the payroll');
  });
});

describe('the annual ISR paper', () => {
  const paper = () => buildAnnualIncomeTaxWorkpaper(scope(f), 2026);
  const capture = (amount: string) => recordWorkpaperItem(scope(f),
    { year: 2026, kind: 'non_deductible_exempt_pay', amount, source: 'Schedule of the accountant', recordedBy: f.userId });
  const exemptCodes = (p: { findings: Array<{ code: string }> }): string[] => codes(p).filter((c) => c.includes('EXEMPT-PAY'));

  it('takes the calculated amount while nobody captured one; a capture rules, and the difference is named', async () => {
    const calculated = await paper();
    expect(calculated.items).toEqual([expect.objectContaining({
      kind: 'non_deductible_exempt_pay', amount: '56400.0000', source: 'mnemosine annual exempt-pay calculate', recorded_at: null,
    })]);
    expect(calculated).toMatchObject({ authorized_deductions: '-56400.00', fiscal_profit: '56400.00', ptu_base: '0.00' });
    expect(calculated.not_captured).not.toContain('non_deductible_exempt_pay');
    expect(exemptCodes(calculated)).toEqual(['ISR-ANNUAL-EXEMPT-PAY-CALCULATED', 'ISR-ANNUAL-EXEMPT-PAY-REVIEW']);

    await capture('50000.0000');
    const captured = await paper();
    expect(captured).toMatchObject({ authorized_deductions: '-50000.00', exempt_pay: { non_deductible: '56400.00', factor: '0.47' } });
    expect(captured.findings.find((x) => x.code === 'ISR-ANNUAL-EXEMPT-PAY-DIFFERS')?.text.params)
      .toEqual({ year: 2026, captured: '50000.00', amount: '56400.00', factor: '0.47' });
    expect(workpaperLines(captured).filter((l) => l.line?.includes('exempt_pay')).map((l) => [l.line, l.amount])).toEqual([
      ['non_deductible_exempt_pay', '50000.0000'], ['exempt_pay_calculated', '56400.00'],
    ]);

    await capture('56400.0000');
    expect(exemptCodes(await paper())).toEqual(['ISR-ANNUAL-EXEMPT-PAY-REVIEW']);
  });

  // 1,000.0150 - 1,000.00 + the captured amount, at 30 %: 47.0150 is 14.1045,
  // 47.0199 is 14.10597 and 47.0200 is 14.106. The figure of the paychecks is 47.00.
  it.each([
    ['47.0000', '14.10', null], ['47.0049', '14.11', { captured: '47.0049', amount: '47.0000' }],
    ['47.0050', '14.11', { captured: '47.0050', amount: '47.0000' }], ['46.9951', '14.10', { captured: '46.9951', amount: '47.0000' }],
    ['47.0100', '14.11', { captured: '47.01', amount: '47.00' }],
  ])('a capture of %s rules, gives %s of tax, and is named when it is not the 47.00 of the paychecks', async (amount, tax, params) => {
    const { fx, worker } = await company(`MNE-001-944 · capture of ${amount}`);
    for (const year of [2025, 2026]) await run(fx, worker, year, SMALL);
    const record = (kind: 'inflation_adjustment_accumulable' | 'inflation_adjustment_deductible' | 'non_deductible_exempt_pay', value: string) =>
      recordWorkpaperItem(scope(fx), { year: 2026, kind, amount: value, source: 'Schedule', recordedBy: fx.userId });
    await record('inflation_adjustment_accumulable', '1000.0150');
    await record('inflation_adjustment_deductible', '1000.0000');
    await record('non_deductible_exempt_pay', amount);
    const p = await buildAnnualIncomeTaxWorkpaper(scope(fx), 2026);
    expect(p.items.find((i) => i.kind === 'non_deductible_exempt_pay')?.amount).toBe(amount);
    expect(p.current_tax).toBe(tax);
    const differs = p.findings.find((x) => x.code === 'ISR-ANNUAL-EXEMPT-PAY-DIFFERS');
    if (params === null) {
      expect(differs).toBeUndefined();
      return;
    }
    expect(differs?.text.params).toEqual({ year: 2026, factor: '0.47', ...params });
    for (const language of ['en', 'es'] as const) {
      const text = t(differs!.text.key, differs!.text.params, language);
      expect(text).toContain(params.captured);
      expect(text).toContain(params.amount);
    }
  });

  it('a year with no pay in the system is as before: the item is one nobody captured', async () => {
    const p = await buildAnnualIncomeTaxWorkpaper(scope(f), 2027);
    expect(p.exempt_pay).toBeNull();
    expect(p.not_captured).toContain('non_deductible_exempt_pay');
    expect(exemptCodes(p)).toEqual([]);
  });

  it('a company without Mexican books takes no item from its paychecks, and is not sent to a command that refuses it', async () => {
    const { fx, worker } = await company('MNE-001-944 · other books');
    for (const year of [2025, 2026]) await run(fx, worker, year, SMALL);
    const under = async (country: string, standard: string) => {
      await query('UPDATE legal_entities SET incorporation_country = $2, accounting_standard = $3, tax_regime = NULL WHERE id = $1',
        [fx.entityId, country, standard]);
      return buildAnnualIncomeTaxWorkpaper(scope(fx), 2026);
    };
    const abroad = await under('US', 'us_gaap');
    expect(abroad).toMatchObject({ exempt_pay: null, items: [], authorized_deductions: '0.00', ptu_base: '0.00' });
    expect(abroad.not_captured).toContain('non_deductible_exempt_pay');
    expect(exemptCodes(abroad)).toEqual([]);
    // The same paychecks on Mexican books, by the country or by the standard: 100.00 x 0.47.
    for (const [country, standard] of [['US', 'mx_nif'], ['MX', 'us_gaap']]) {
      const mexican = await under(country, standard);
      expect(mexican.items.map((i) => [i.kind, i.amount]), `${country} ${standard}`).toEqual([['non_deductible_exempt_pay', '47.0000']]);
      expect(exemptCodes(mexican)).toEqual(['ISR-ANNUAL-EXEMPT-PAY-CALCULATED']);
      expect((await readAnnualExemptPay(scope(fx), 2026)).non_deductible).toBe('47.00');
    }
  });
});

// The deduction is of the company that paid. The worker of A goes to B by the
// assignment alone, and A's runs stay A's: 100.00 exempt at 0.2000 both years,
// 47.00. B has a worker of its own: 200.00 exempt, 0.3333 both years, 94.00.
describe('a worker who moves to a sister company', () => {
  const EXEMPT = 'non_deductible_exempt_pay';
  const move = (employee: string, to: Fixture) => query('UPDATE employees SET entity_id = $2 WHERE id = $1', [employee, to.entityId]);
  const pair = async (name: string) => {
    const [a, b] = [await company(`MNE-001-944 · ${name}, A`), await company(`MNE-001-944 · ${name}, B`)];
    return { a: a.fx, b: b.fx, worker: a.worker, ofB: b.worker };
  };
  const both = async (fx: Fixture) => ({
    sheet: await readAnnualExemptPay(scope(fx), 2026), paper: await buildAnnualIncomeTaxWorkpaper(scope(fx), 2026),
  });
  const amounts = ({ sheet, paper }: Awaited<ReturnType<typeof both>>) => ({
    exempt: sheet.exempt, quotients: [sheet.quotient, sheet.previous_quotient], factor: sheet.factor, sheet: sheet.non_deductible,
    paper: paper.items.map((i) => [i.kind, i.amount]), deductions: paper.authorized_deductions, profit: paper.fiscal_profit,
  });

  it('moves no pay: both companies keep their sheet and their annual paper, and the one that paid says it', async () => {
    const { a, b, worker, ofB } = await pair('two payrolls');
    for (const year of [2025, 2026]) {
      await run(a, worker, year, SMALL);
      await run(b, ofB, year, [['salary', '001', 400], ['aguinaldo', '002', 200, 200]]);
    }
    const [beforeA, beforeB] = [await both(a), await both(b)];
    expect(amounts(beforeA)).toEqual({
      exempt: '100.00', quotients: ['0.2000', '0.2000'], factor: '0.47', sheet: '47.00', paper: [[EXEMPT, '47.0000']], deductions: '-47.00', profit: '47.00',
    });
    expect(amounts(beforeB)).toEqual({
      exempt: '200.00', quotients: ['0.3333', '0.3333'], factor: '0.47', sheet: '94.00', paper: [[EXEMPT, '94.0000']], deductions: '-94.00', profit: '94.00',
    });
    expect(codes(beforeA.sheet)).toEqual([]);

    await move(worker, b);
    const [afterA, afterB] = [await both(a), await both(b)];
    expect(amounts(afterA)).toEqual(amounts(beforeA));
    expect(afterA.sheet.findings.map((x) => [x.code, x.text.params])).toEqual([
      ['WORKERS-NOW-IN-ANOTHER-COMPANY', { year: 2026, workers: 1 }], ['WORKERS-NOW-IN-ANOTHER-COMPANY', { year: 2025, workers: 1 }],
    ]);
    expect(afterA.paper.findings.find((x) => x.code === 'ISR-ANNUAL-EXEMPT-PAY-REVIEW')?.text.params).toMatchObject({ count: 2 });
    expect(afterB).toEqual(beforeB);

    const table = await cli(a, '--year', '2026');
    expect(table.err).toContain('2026: 1 worker paid by this entity is assigned to another company today');
  });

  it('gives nothing to a company that paid nobody', async () => {
    const { a, b, worker } = await pair('no payroll');
    await run(a, worker, 2026, SMALL);
    const before = await both(b);
    expect(before).toMatchObject({ sheet: { has_pay: false, exempt: '0.00' }, paper: { exempt_pay: null, items: [] } });
    await move(worker, b);
    expect(await both(b)).toEqual(before);
    expect((await both(a)).sheet).toMatchObject({ has_pay: true, exempt: '100.00' });
  });

  it('in the middle of the year, each company has what it paid, and the second is not sent to capture what the first paid', async () => {
    const { a, b, worker } = await pair('mid-year');
    await run(a, worker, 2026, [...SMALL], { paidOn: '2026-06-30' });
    await move(worker, b);
    await run(b, worker, 2026, [['salary', '001', 400], ['aguinaldo', '002', 50, 50]], { start: '2026-07-01' });
    const [first, second] = [(await both(a)).sheet, (await both(b)).sheet];
    expect(first).toMatchObject({ exempt: '100.00', quotient: '0.2000' });
    expect(codes(first)).toEqual(['WORKERS-NOW-IN-ANOTHER-COMPANY', 'DECEMBER-NOT-PAID', 'NO-PAY']);
    expect(second).toMatchObject({ exempt: '50.00', quotient: '0.1111' });
    expect(codes(second)).toEqual(['NO-PAY']);
  });

  it('leaves the opening figures and the leave in the company that has them', async () => {
    const { a, b, worker } = await pair('opening figures');
    for (const [base, wages] of [['isr_total_income', '90000.00'], ['isr_taxable_income', '80000.00']]) {
      await addOpeningYtd(worker, { year: 2026, base, wages, source: 'Register', reason: 'Payroll moved here' }, scope(a), { userId: a.userId });
    }
    const hired = await hire(a);
    await run(a, hired, 2026, [['salary', '001', 500], ['aguinaldo', '002', 100, 100]], { leave: 100 });
    const [beforeA, beforeB] = [await both(a), await both(b)];
    expect(beforeA.sheet).toMatchObject({ opening: { paid: '90000.00', exempt: '10000.00' }, exempt: '10100.00', non_deductible: '5353.00' });
    for (const employee of [worker, hired]) await move(employee, b);
    expect(amounts(await both(a))).toEqual(amounts(beforeA));
    expect(await both(b)).toEqual(beforeB);

    // B pays him from July: what came before is in A's opening figures, not missing from B.
    await run(b, worker, 2026, SMALL, { start: '2026-07-01' });
    expect((await both(b)).sheet).toMatchObject({ opening: null, exempt: '100.00', quotient: '0.2000' });
    expect(codes((await both(b)).sheet)).toEqual(['NO-PAY']);
    await run(a, hired, 2025, [['salary', '001', 500], ['aguinaldo', '002', 100, 100]], { leave: 100 });
    expect((await both(a)).sheet.previous_quotient).toBe('0.2000');
  });

  it('a worker the Mexican payroll paid under the law of another country is named and not counted, and the factor is the one that needs no comparison', async () => {
    const { a, worker } = await pair('another country');
    const stays = await hire(a);
    for (const year of [2025, 2026]) {
      await run(a, worker, year, SMALL, { traces: [['US', 'detail']] });
      await run(a, stays, year, SMALL);
    }
    const { sheet, paper } = await both(a);
    expect(sheet).toMatchObject({ exempt: '100.00', quotient: null, previous_quotient: null, factor: '0.53', non_deductible: '53.00' });
    expect(codes(sheet)).toEqual(['WORKERS-OF-ANOTHER-COUNTRY', 'WORKERS-OF-ANOTHER-COUNTRY']);
    expect(exemptReview(paper)).toMatchObject({ count: 2 });
    // With nobody else, the paper still says it: the pay of the year is not nothing.
    const { a: alone, worker: only } = await pair('another country, nobody else');
    for (const year of [2025, 2026]) await run(alone, only, year, SMALL, { traces: [['US', 'tax line']] });
    expect(exemptReview((await both(alone)).paper)).toMatchObject({ count: 2 });
  });
  const exemptReview = (p: { findings: Array<{ code: string; text: { params?: unknown } }> }) =>
    p.findings.find((x) => x.code === 'ISR-ANNUAL-EXEMPT-PAY-REVIEW')?.text.params;
});

// The company pays 400.00 and 100.00 exempt both years: 0.2000 and 47.00. In
// 2026 it also pays another worker 500.00 of wages, 100.00 of them discounted by
// a leave. What the paycheck and its calendar say decides, by hand:
//   Mexican   100.00 of 500.00 + 400.00 = 0.1111, so 53.00
//   not       0.2000 as before, 47.00 and nothing to say
//   both ways 0.2000 is not known, so 53.00, and it is named
// The country in the worker's file, today, appears nowhere in it.
describe('a worker whose country changes in the file', () => {
  const HERE = { quotient: '0.1111', non_deductible: '53.00', codes: [] };
  const ABROAD = { quotient: '0.2000', non_deductible: '47.00', codes: [] };
  const NAMED = { quotient: null, non_deductible: '53.00', codes: ['WORKERS-OF-ANOTHER-COUNTRY'] };
  const become = (employee: string, country: Country) => query('UPDATE employees SET country_code = $2 WHERE id = $1', [employee, country]);
  const read = async (fx: Fixture) => {
    const [sheet, paper] = [await readAnnualExemptPay(scope(fx), 2026), await buildAnnualIncomeTaxWorkpaper(scope(fx), 2026)];
    return { sheet, paper };
  };
  const told = ({ sheet, paper }: Awaited<ReturnType<typeof read>>) => {
    expect(paper.items.map((i) => i.amount)).toEqual([`${sheet.non_deductible}00`]);
    expect(paper.exempt_pay).toMatchObject({ quotient: sheet.quotient, non_deductible: sheet.non_deductible });
    return { quotient: sheet.quotient, non_deductible: sheet.non_deductible, codes: codes(sheet) };
  };

  const [MX, US]: Trace[][] = [[['MX', 'detail'], ['MX', 'tax line']], [['US', 'detail'], ['US', 'tax line']]];
  const cases: Array<[string, Country, Trace[], typeof HERE | typeof NAMED]> = [
    ['says nothing, Mexican calendar', 'MX', [], HERE],
    ['says nothing, calendar of the United States', 'US', [], ABROAD],
    ...[MX, [MX[0]], [MX[1]]].flatMap((traces): typeof cases => [
      [`was calculated for Mexico (${traces.map((x) => x[1]).join(', ')}), Mexican calendar`, 'MX', traces, HERE],
      [`was calculated for Mexico (${traces.map((x) => x[1]).join(', ')}), calendar of the United States`, 'US', traces, HERE],
    ]),
    ...[US, [US[0]], [US[1]]].flatMap((traces): typeof cases => [
      [`was calculated for the United States (${traces.map((x) => x[1]).join(', ')}), its calendar`, 'US', traces, ABROAD],
      [`was calculated for the United States (${traces.map((x) => x[1]).join(', ')}), Mexican calendar`, 'MX', traces, NAMED],
    ]),
    ...(['MX', 'US'] as const).flatMap((calendar): typeof cases => [
      [`says both in its detail, calendar ${calendar}`, calendar, [MX[0], US[0]], NAMED],
      [`has a detail of one and a tax line of the other, calendar ${calendar}`, calendar, [MX[0], US[1]], NAMED],
    ]),
  ];
  it.each(cases)('a paycheck that %s: the file does not move it, either way', async (name, calendar, traces, expected) => {
    const { fx, worker } = await company(`MNE-001-944 · ${name}`.slice(0, 120));
    for (const year of [2025, 2026]) await run(fx, worker, year, SMALL);
    const second = await hire(fx, 'US');
    await run(fx, second, 2026, [['salary', '001', 500]], { calendar, traces, leave: 100 });
    const first = await read(fx);
    expect(told(first)).toEqual(expected);
    for (const country of ['MX', 'US'] as const) {
      await become(second, country);
      expect(await read(fx), `registered in ${country}`).toEqual(first);
    }
  });

  it('the year before is read the same way', async () => {
    const { fx, worker } = await company('MNE-001-944 · the year before');
    for (const year of [2025, 2026]) await run(fx, worker, year, SMALL);
    const second = await hire(fx, 'US');
    await run(fx, second, 2025, [['salary', '001', 500]], { calendar: 'US', leave: 100 });
    const first = await read(fx);
    expect(first.sheet).toMatchObject({ previous_quotient: '0.2000', factor: '0.47' });
    await become(second, 'MX');
    expect(await read(fx)).toEqual(first);
  });

  it('the paychecks the payroll itself calculates say it, for one country and for the other', async () => {
    const { fx } = await company('MNE-001-944 · calculated');
    await loadClassOneRiskPremium(fx.tenantId, fx.entityId);
    const [mexican, american] = [await hire(fx), await hire(fx, 'US')];
    await query(`UPDATE employees SET hire_date = '2026-12-01', sbc = 330, riesgo_puesto = '1', tipo_contrato_sat = '01', tipo_regimen_sat = '02', work_state = 'QUE' WHERE id = $1`, [mexican]);
    await query(`UPDATE employees SET hire_date = '2026-12-01', work_state = 'TX', currency_code = 'USD' WHERE id = $1`, [american]);
    const pay = async (employee: string, calendar: Country, earnings: Array<{ earning_type: string; amount: number; cfdi_clave_sat?: string }>) => {
      // The run is emptied of the paycheck written by hand, and the payroll calculates its own.
      const payRun = await run(fx, employee, 2026, [], { calendar, status: 'calculating', start: '2026-12-01', paidOn: '2026-12-31' });
      await query('DELETE FROM paychecks WHERE pay_run_id = $1', [payRun]);
      await calculatePayRun(payRun, {
        tenant_id: fx.tenantId, pay_period_id: '', created_by: fx.userId, employee_inputs: [{ employee_id: employee, earnings }],
      }, scope(fx));
      await query(`UPDATE pay_runs SET status = 'paid' WHERE id = $1`, [payRun]);
    };
    await pay(mexican, 'MX', [{ earning_type: 'salary', amount: 9000, cfdi_clave_sat: '001' }, { earning_type: 'aguinaldo', amount: 1000, cfdi_clave_sat: '002' }]);
    await pay(american, 'US', [{ earning_type: 'salary', amount: 5000 }]);
    const first = await read(fx);
    // 1,000.00 of bonus, under 30 UMA and so all exempt, of 10,000.00.
    expect(first.sheet).toMatchObject({ quotient: '0.1000', exempt: '1000.00' });
    expect(first.sheet.lines.map((l) => l.paid)).toEqual(['1000.00', '9000.00']);
    await become(mexican, 'US');
    await become(american, 'MX');
    expect(await read(fx)).toEqual(first);
  });
});

// Wages of 400.00 and an exempt benefit of 100.00 both years: 0.2000. The run
// that moves in the middle carries 150.00 of wages, 12.50 of taxed benefit and
// 100.00 of leave: with it, 112.50 of 562.50 is 0.2000 too. Its pay without its
// leave would be 112.50 of 662.50, 0.1698, and 53.00 instead of 47.00.
describe('a run that is approved or voided while the year is read', () => {
  /** Runs `read` with `commit` done by another session right after the reader's nth statement. */
  async function crossed<T>(nth: number, commit: () => Promise<unknown>, read: () => Promise<T>): Promise<{ value: T; reached: boolean }> {
    const real = pg.Client.prototype.query as (...a: unknown[]) => unknown;
    let seen = 0;
    let committing = false;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const answer = real.apply(this, args);
      // A statement sent through the pool answers by callback: the reader's own come back as promises.
      if (committing || !(answer instanceof Promise) || ++seen !== nth) return answer as never;
      committing = true;
      return answer.then(async (rows: unknown) => { await commit(); return rows; }) as never;
    });
    try {
      return { value: await read(), reached: committing };
    } finally {
      spy.mockRestore();
    }
  }

  const readers: Array<[string, (fx: Fixture) => Promise<unknown>]> = [
    ['the sheet', (fx) => readAnnualExemptPay(scope(fx), 2026)],
    ['the annual ISR paper', (fx) => buildAnnualIncomeTaxWorkpaper(scope(fx), 2026)],
    ['the annual ISR of each worker', (fx) => readAnnualIsr(scope(fx), { year: 2026 })],
  ];
  const moves: Array<[string, string, string]> = [['approved', 'calculated', 'approved'], ['voided', 'approved', 'voided']];

  it.each(readers.flatMap(([name, read]) => moves.map(([move, from, to]) => ({ name, move, from, to, read }))))(
    '$name is the one before or the one after a run is $move, never a mix', async ({ name, move, from, to, read }) => {
      const { fx, worker } = await company(`MNE-001-944 · ${name}, ${move}`);
      await run(fx, worker, 2025, SMALL);
      await run(fx, worker, 2026, SMALL);
      const moving = await run(fx, worker, 2026, [['salary', '001', 150], ['aguinaldo', '002', 12.5]], { status: from, leave: 100 });
      const become = (status: string) => query('UPDATE pay_runs SET status = $2 WHERE id = $1', [moving, status]);
      const before = await read(fx);
      await become(to);
      const after = await read(fx);

      let crossings = 0;
      for (let nth = 1; ; nth += 1) {
        await become(from);
        const { value, reached } = await crossed(nth, () => become(to), () => read(fx));
        if (!reached) break;
        crossings += 1;
        expect([before, after], `another session committed after statement ${nth}`).toContainEqual(value);
      }
      expect(crossings).toBeGreaterThan(3);
    }, 120_000);

  it('by hand: 0.2000 and 47.00 before and after it', async () => {
    const { fx, worker } = await company('MNE-001-944 · by hand');
    await run(fx, worker, 2025, SMALL);
    await run(fx, worker, 2026, SMALL);
    const expected = { quotient: '0.2000', previous_quotient: '0.2000', factor: '0.47', non_deductible: '47.00' };
    expect(await readAnnualExemptPay(scope(fx), 2026)).toMatchObject(expected);
    await run(fx, worker, 2026, [['salary', '001', 150], ['aguinaldo', '002', 12.5]], { leave: 100 });
    expect(await readAnnualExemptPay(scope(fx), 2026)).toMatchObject(expected);
  });
});
