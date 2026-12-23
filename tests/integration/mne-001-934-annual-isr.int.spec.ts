import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { registerIsrCommand } from '../../src/cli/isr-command.js';
import { addOpeningYtd } from '../../src/services/payroll/usa/opening-ytd.js';
import { readAnnualIsr, type AnnualIsrRow } from '../../src/services/payroll/mx/annual-isr.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { encrypt } from '../../src/utils/encryption.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-934 (#1402), part 1 · THE ANNUAL ISR OF 2026, FROM THE PAYCHECKS
//
// Twelve approved monthly runs paid in 2026, one paycheck per worker, and the
// 2026 tariff as migration 423 loads it. Each paycheck states what the engine
// stores: gross, ISR base, tariff ISR and subsidy. By hand:
//
//   A  15,000.00 a month, 1,375.00 withheld → 180,000.00: tax 16,069.64 + 17.92 %
//      x 4,264.33 = 16,833.81; withheld 16,500.00; owes 333.81.
//   B  9,000.00 a month, ISR 621.00 and subsidy 535.65, and in December a bonus
//      of 3,000.00 all exempt → base 108,000.00: tax 7,442.56, subsidy
//      6,427.80, leaves 1,014.76; withheld 85.35 x 12 = 1,024.20; 9.44 in favor.
//   C  A's pay, with 1,000.00 of a leave discounted in March (deduction 006),
//      its base already without it → income and base 179,000.00: tax 16,069.64 +
//      17.92 % x 3,264.33 = 16,654.61; withheld 16,500.00; owes 154.61.
//   M  A's pay with no ISR withheld in January for earning only the minimum
//      wage: withheld 15,125.00; owes 1,708.81, and the sheet warns of it.
//   O  A's pay from July only, with four opening figures for January to June
//      (90,000.00, 90,000.00, 8,000.00 and 0.00): 180,000.00, withheld
//      16,250.00; owes 583.81.
//
// Then who art. 97 leaves out, one per reason.
// ============================================================

let f: Fixture;
let sister: Fixture;
let schedule: string;
const id: Record<string, string> = {};
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };
const scope = () => entityScope(f.tenantId, f.entityId);

async function cli(...argv: string[]): Promise<{ exitCode?: number; out: string; err: string }> {
  const r: { exitCode?: number; out: string; err: string } = { out: '', err: '' };
  const [write, writeErr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerIsrCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    await p.parseAsync(['node', 'mnemosine', 'isr', 'annual-adjustment', 'calculate', ...argv, '-e', f.entityId, '-t', f.tenantId]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

interface Hire { from?: string; to?: string; contract?: string; regime?: string; country?: 'MX' | 'US' }
async function hire(fx: Fixture, number: string, h: Hire = {}): Promise<string> {
  const employee = uuidv4();
  const us = h.country === 'US';
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, termination_date, status,
       country_code, rfc, ssn_encrypted, tipo_contrato_sat, tipo_regimen_sat, salary_type, currency_code)
     VALUES ($1, $2, $3, $4, 'Worker', $4, $5, $6, $7, $8, $9, $10, $11, $12, 'salary', $13)`,
    [employee, fx.tenantId, fx.entityId, number, h.from ?? '2020-01-01', h.to ?? null, h.to ? 'terminated' : 'active',
     h.country ?? 'MX', us ? null : 'XAXX010101000', us ? encrypt('000-00-0934') : null, h.contract ?? null, h.regime ?? null, us ? 'USD' : 'MXN']
  );
  return employee;
}

interface Pay {
  gross: number; exempt?: number; isr?: number; subsidy?: number; leave?: number; key?: string; notWithheld?: boolean;
}
const month = (m: number, y = 2026): [string, string] => {
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return [`${y}-${String(m).padStart(2, '0')}-01`, `${y}-${String(m).padStart(2, '0')}-${last}`];
};

/** One run of a month, paid on its last day, with the figures the engine stores on each paycheck. */
async function run(fx: Fixture, onSchedule: string, [start, end]: [string, string], status: string, pays: Record<string, Pay>): Promise<void> {
  const [period, payRun] = [uuidv4(), uuidv4()];
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $5, EXTRACT(YEAR FROM $5::date), 'draft')`,
    [period, fx.tenantId, onSchedule, start, end]
  );
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', $4, 2026, $5)`,
    [payRun, fx.tenantId, period, status, fx.userId]
  );
  for (const [employee, p] of Object.entries(pays)) {
    const check = uuidv4();
    const exempt = p.exempt ?? 0;
    await query(
      `INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, taxable_wages_isr, isr_withheld, subsidio_empleo,
         net_pay, calculation_details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $5, $9)`,
      [check, fx.tenantId, payRun, employee, p.gross, p.gross - exempt - (p.leave ?? 0), p.isr ?? 0, p.subsidy ?? 0,
       p.notWithheld ? { minimum_wage_isr_exemption: { treatment: 'not_withheld' } } : null]
    );
    await query(
      `INSERT INTO paycheck_earnings (paycheck_id, earning_type, amount, is_taxable_isr, isr_exempt_amount, isr_taxable_amount, cfdi_clave_sat)
       VALUES ($1, 'salary', $2, true, 0, $2, $3)`,
      [check, p.gross - exempt, p.key ?? '001']
    );
    // A line from before the parts were stored: its flag says it was exempt.
    if (exempt > 0) {
      await query(
        `INSERT INTO paycheck_earnings (paycheck_id, earning_type, amount, is_taxable_isr) VALUES ($1, 'aguinaldo', $2, false)`,
        [check, exempt]
      );
    }
    if (p.leave) {
      await query(
        `INSERT INTO paycheck_deductions (paycheck_id, tenant_id, deduction_type, amount, cfdi_clave_sat, days, disability_type,
           disability_from, disability_imss_certified) VALUES ($1, $2, 'leave', $3, '006', 2, '02', $4, true)`,
        [check, fx.tenantId, p.leave, start]
      );
    }
  }
}

async function monthly(fx: Fixture, country = 'MX'): Promise<string> {
  const s = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, $4, 'monthly', $4, '2024-01-01', true)`,
    [s, fx.tenantId, fx.entityId, country]
  );
  return s;
}

const opening = (employee: string, base: string, wages: string) =>
  addOpeningYtd(id[employee], { year: 2026, base, wages, source: 'Register of the previous provider', reason: 'Payroll moved here on 1 July' },
    scope(), { userId: f.userId });

const sheet = async (over: Partial<Parameters<typeof readAnnualIsr>[1]> = {}) => {
  const s = await readAnnualIsr(scope(), { year: 2026, ...over });
  return { ...s, of: (n: string) => s.workers.find((w) => w.employee_number === n) as AnnualIsrRow };
};

beforeAll(async () => {
  f = await crearInquilino('annual-isr');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  sister = await crearEntidadHermana(f);
  schedule = await monthly(f);
  for (const [n, h] of Object.entries({
    A: {}, B: {}, C: {}, M: {}, O: {},
    LATE: { from: '2026-01-02' }, LEFT: { to: '2026-11-30' }, STAYED: { to: '2026-12-01' }, RICH: {}, FEES: { contract: '09', regime: '09' },
    SEPARATED: { to: '2026-12-31' }, HALF: {}, US: { country: 'US' },
  } satisfies Record<string, Hire>)) id[n] = await hire(f, n, h);

  const plainPay: Pay = { gross: 15000, isr: 1375 };
  for (let m = 1; m <= 12; m++) {
    await run(f, schedule, month(m), m % 2 ? 'paid' : 'approved', {
      [id.A]: plainPay,
      [id.B]: { gross: m === 12 ? 12000 : 9000, exempt: m === 12 ? 3000 : 0, isr: 621, subsidy: 535.65 },
      [id.C]: m === 3 ? { ...plainPay, leave: 1000 } : plainPay,
      [id.M]: m === 1 ? { gross: 15000, notWithheld: true } : plainPay,
      ...(m >= 7 ? { [id.O]: plainPay, [id.HALF]: plainPay } : {}),
      [id.LATE]: plainPay,
      ...(m <= 11 ? { [id.LEFT]: plainPay, [id.STAYED]: plainPay } : {}),
      // 410,000.00 in the year, 20,000.00 of it exempt.
      [id.RICH]: { gross: m === 12 ? 52500 : 32500, exempt: m === 12 ? 20000 : 0, isr: 5000 },
      [id.FEES]: plainPay,
      [id.SEPARATED]: m === 12 ? { gross: 60000, key: '025', isr: 9000 } : plainPay,
      [id.US]: { gross: 5000 },
    });
  }
  // Neither counts: a run nobody approved, and one paid in the next year.
  await run(f, schedule, ['2026-12-31', '2026-12-31'], 'calculated', { [id.A]: { gross: 99999, isr: 99 } });
  await run(f, schedule, month(1, 2027), 'paid', { [id.A]: { gross: 88888, isr: 88 } });
  const theirs = await hire(sister, 'SISTER');
  await run(sister, await monthly(sister), month(5), 'paid', { [theirs]: { gross: 77777 } });
});

afterAll(async () => {
  await closeDatabase();
});

describe('the annual ISR of each worker', () => {
  it('ACCEPTANCE: taxable income, annual tax, withheld and difference, to the cent', async () => {
    const s = await sheet();
    expect(s.of('A')).toEqual({
      employee_id: id.A, employee_number: 'A', name: 'Worker A', status: 'calculated', reasons: [], paid_through: '2026-12-31',
      total_income: '180000.00', taxable_income: '180000.00', annual_tax: '16833.81', subsidy: '0.00', withheld: '16500.00', difference: '333.81',
    });
    expect(s.of('B')).toMatchObject({
      status: 'calculated', total_income: '111000.00', taxable_income: '108000.00', annual_tax: '7442.56', subsidy: '6427.80',
      withheld: '1024.20', difference: '-9.44',
    });
  });

  it('a leave discounted from the pay is not income, and the base is the one the paycheck stored', async () => {
    expect((await sheet()).of('C')).toMatchObject({
      total_income: '179000.00', taxable_income: '179000.00', annual_tax: '16654.61', difference: '154.61',
    });
  });

  it('warns of a worker who owes after pay not withheld for the minimum wage, and of the run not approved', async () => {
    const s = await sheet();
    expect(s.of('M')).toMatchObject({ withheld: '15125.00', difference: '1708.81' });
    expect(s.findings.map((x) => [x.code, x.text.params])).toEqual([
      ['RUNS-NOT-APPROVED', { runs: 1, year: 2026 }],
      ['DECEMBER-NOT-PAID', { workers: 1, year: 2026 }],
      ['MINIMUM-WAGE-CHARGE', { workers: 1 }],
    ]);
  });

  it('two readings give the same sheet and leave the paychecks alone', async () => {
    const count = async () => (await query('SELECT COUNT(*)::int AS n, SUM(isr_withheld) AS isr FROM paychecks WHERE tenant_id = $1', [f.tenantId])).rows;
    const before = await count();
    expect(await readAnnualIsr(scope(), { year: 2026 })).toEqual(await readAnnualIsr(scope(), { year: 2026 }));
    expect(await count()).toEqual(before);
  });
});

describe('who is left out, and why', () => {
  it.each([
    ['LATE', ['started_after_january_1']],
    ['LEFT', ['left_before_december_1']],
    ['RICH', ['income_over_limit']],
    ['FEES', ['not_wage_earner']],
    ['SEPARATED', ['separation_payments']],
    ['HALF', ['year_incomplete']],
  ])('ACCEPTANCE: %s is excluded with its reason and no tax', async (number, reasons) => {
    expect((await sheet()).of(number)).toMatchObject({ status: 'excluded', reasons, annual_tax: null, difference: null });
  });

  it('who left on 1 December is calculated: the law says before that day', async () => {
    expect((await sheet()).of('STAYED').status).toBe('calculated');
  });

  it('who gave written notice is named by the caller; a number with no pay of the year is refused', async () => {
    expect((await sheet({ ownReturn: new Set(['A']) })).of('A')).toMatchObject({ status: 'excluded', reasons: ['files_own_return'] });
    await expect(sheet({ ownReturn: new Set(['A', 'NOBODY']) })).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.isr.annual.unknown_worker', params: { workers: 'NOBODY', year: 2026 } },
    });
  });

  it('a US worker is not on the sheet, and neither is the worker of a sister entity', async () => {
    const s = await sheet();
    expect(s.workers.map((w) => w.employee_number)).toEqual(
      ['A', 'B', 'C', 'FEES', 'HALF', 'LATE', 'LEFT', 'M', 'O', 'RICH', 'SEPARATED', 'STAYED']);
    const theirs = await readAnnualIsr(entityScope(sister.tenantId, sister.entityId), { year: 2026 });
    expect(theirs.workers.map((w) => [w.employee_number, w.total_income])).toEqual([['SISTER', '77777.00']]);
  });

  it('annual_isr_income_limit_basis: with the taxable part, 390,000.00 is under the limit and is calculated', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'annual_isr_income_limit_basis', 'taxable_income', f.userId, 'test');
    const s = await sheet();
    // 22,282.14 + 21.36 % x 179,596.30 = 60,643.91; withheld 60,000.00.
    expect(s.of('RICH')).toMatchObject({ status: 'calculated', total_income: '410000.00', annual_tax: '60643.91', difference: '643.91' });
  });

  it('a year whose tariff is not loaded is refused by key', async () => {
    await expect(readAnnualIsr(scope(), { year: 2025 })).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.isr.annual.no_tariff', params: { year: 2025 } },
    });
  });
});

describe('what was paid before the system counts', () => {
  it('three figures are not enough, the fourth completes the year, and a correction is the one in force', async () => {
    expect((await sheet()).of('O').reasons).toEqual(['year_incomplete']);
    await opening('O', 'isr_total_income', '90000');
    await opening('O', 'isr_taxable_income', '90000');
    await opening('O', 'isr_withheld', '1');
    expect((await sheet()).of('O').reasons).toEqual(['opening_figures_incomplete']);
    await opening('O', 'employment_subsidy', '0');
    await opening('O', 'isr_withheld', '8000');
    expect((await sheet()).of('O')).toMatchObject({
      status: 'calculated', total_income: '180000.00', taxable_income: '180000.00', withheld: '16250.00', difference: '583.81',
    });
  });

  it('a base is recorded only for a worker of its country', async () => {
    const refused = (country: string) => ({
      messageKey: { key: 'error.VALIDATION_ERROR.payroll.opening_ytd.base_of_another_country', params: { country } },
    });
    await expect(opening('A', 'futa', '7000')).rejects.toMatchObject(refused('MX'));
    await expect(opening('US', 'isr_withheld', '7000')).rejects.toMatchObject(refused('US'));
  });
});

describe('mnemosine isr annual-adjustment calculate', () => {
  it('prints one row per worker as JSON, narrowed by --employee', async () => {
    const r = await cli('--year', '2026', '--employee', 'LATE', '--json');
    expect(r.exitCode).toBe(0);
    const { rows: [row] } = JSON.parse(r.out) as { rows: Array<Record<string, unknown>> };
    expect(row).toMatchObject({ employee_number: 'LATE', status: 'excluded', reasons: 'started_after_january_1', difference: null });
    expect(row).not.toHaveProperty('employee_id');
  });

  it('says in words what each reason and finding is', async () => {
    const r = await cli('--year', '2026');
    expect(r.exitCode).toBe(0);
    expect(r.err).toContain('left before 1 December 2026 (LISR art. 97 a)');
    expect(r.err).toContain('Nothing was withheld.');
    expect(r.err).toContain('1 pay run paid in 2026 not approved yet');
  });

  it('a year with no tariff ends in an error and prints no row', async () => {
    const r = await cli('--year', '2025', '--json');
    expect([r.exitCode === 0, r.out]).toEqual([false, '']);
    expect(r.err).toContain('The annual tariff of LISR art. 152 for 2025 is not loaded');
  });
});
