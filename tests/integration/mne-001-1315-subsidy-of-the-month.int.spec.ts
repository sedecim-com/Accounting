import { describe, it, expect, beforeAll, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { declarePayrollCfdiParties } from './helpers/payroll-cfdi-parties.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { previewPayRunEntry } from '../../src/services/payroll/common/gl-posting-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { validateAgainstPayrollComplementXsd } from '../../src/services/sat/cfdi40/official-xsd.js';

// ============================================================
// MNE-001-1315 (#1776) · THE LAST PAYCHECK OF THE MONTH SETTLES THE EMPLOYMENT
// SUBSIDY: IT TAKES BACK WHAT WAS NOT DUE AND GIVES WHAT WAS MISSING
//
// Decree DOF 31-12-2025, second article, first paragraph: the subsidy is for
// whoever's income of the CALENDAR MONTH does not exceed 11,492.66. The SAT's
// payroll guide, appendix 7: the adjustment goes in the last CFDI of the month,
// keyed 107, with the ISR not withheld as 002 and as OtroPago 007.
//
// THE FIGURES, BY HAND (Anexo 8 RMF 2026, tariff of 15 days; UMA 3,566.22):
//   subsidy of a month 3,566.22 x 15.02 % = 535.65; of a fortnight
//   535.65 x 15 / 30.4 = 264.30; of a week 535.65 x 7 / 30.4 = 123.34.
//   ISR of 5,500.00 = 207.75 + (5,500.00 - 3,537.16) x 10.88 % = 421.31.
//   ISR of 6,500.00 = 499.20 + (6,500.00 - 6,216.16) x 16 % = 544.61.
//   July: 5,500.00 + 6,500.00 = 12,000.00, over the cap. The second paycheck
//   withholds 544.61 + 264.30 = 808.91.
//   ISR of 5,700.00 = 207.75 + (5,700.00 - 3,537.16) x 10.88 % = 443.07. Two of
//   them make 11,400.00, under the cap, though each one alone is 11,552.00 a
//   month (x 30.4 / 15) and gets none: the month is due 2 x 264.30 = 528.60.
// ============================================================

interface Paycheck {
  id: string;
  isr: string;
  subsidy: string;
  imss: string;
  net: string;
  details: Record<string, unknown>;
}

let f: Fixture;
let employees = 0;
/** Each worker has a schedule of their own: a period holds one regular run. */
const scheduleOf = new Map<string, string>();

async function newPeriod(worker: string, start: string, end: string): Promise<string> {
  const { rows } = await query<{ id: string }>(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')
     ON CONFLICT (pay_schedule_id, period_start) DO UPDATE SET period_end = EXCLUDED.period_end RETURNING id`,
    [uuidv4(), f.tenantId, scheduleOf.get(worker), start, end]
  );
  return rows[0].id;
}

async function newEmployee(
  frequency: 'weekly' | 'quincenal' | 'monthly', terminated: string | null = null, hired = '2024-01-01'
): Promise<string> {
  const id = uuidv4();
  const scheduleId = uuidv4();
  employees += 1;
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, $4, $5, 'MX', '2026-01-01', true)`,
    [scheduleId, f.tenantId, f.entityId, `${frequency} ${employees}`, frequency]
  );
  scheduleOf.set(id, scheduleId);
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, termination_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
       tipo_regimen_sat, pay_schedule_id, salary_type, currency_code)
     VALUES ($1, $2, $3, $4, 'INGRID', 'XODAR', $7, $6, 'active', 'MX',
       'XOJI740919U48', 'XOJI740919MQTDMN01', '12345678901', '330.0000', '01', '02', $5, 'salary', 'MXN')`,
    [id, f.tenantId, f.entityId, `MX-1315-${employees}`, scheduleId, terminated, hired]
  );
  return id;
}

type Earning = { earning_type: string; amount: number; cfdi_clave_sat?: string };
const salary = (amount: number): Earning => ({ earning_type: 'salary', amount, cfdi_clave_sat: '001' });
const bonusLine = (amount: number): Earning => ({ earning_type: 'bonus', amount, cfdi_clave_sat: '038' });

async function readPaycheck(runId: string): Promise<Paycheck> {
  return (await query<Paycheck>(
    `SELECT id, isr_withheld::text AS isr, subsidio_empleo::text AS subsidy, imss_employee::text AS imss,
            net_pay::text AS net, calculation_details AS details
       FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`,
    [runId, f.tenantId]
  )).rows[0];
}

const approve = (runId: string): Promise<unknown> =>
  query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);

/** A run calculated by the real service; `again` recalculates it. */
async function run(
  periodId: string, employeeId: string, earnings: Earning[], type: 'regular' | 'bonus' | 'final' = 'regular'
): Promise<{ runId: string; paycheck: Paycheck; again: () => Promise<Paycheck> }> {
  const scope = entityScope(f.tenantId, f.entityId);
  const input = {
    tenant_id: f.tenantId, pay_period_id: periodId, run_type: type, created_by: f.userId,
    employee_inputs: [{ employee_id: employeeId, earnings }],
  };
  const runId = await createPayRun(input, scope);
  await calculatePayRun(runId, input, scope);
  return {
    runId,
    paycheck: await readPaycheck(runId),
    again: async () => {
      await calculatePayRun(runId, input, scope);
      return readPaycheck(runId);
    },
  };
}

const firstOfJuly = (worker: string): Promise<string> => newPeriod(worker, '2026-07-01', '2026-07-15');
const secondOfJuly = (worker: string): Promise<string> => newPeriod(worker, '2026-07-16', '2026-07-31');

const cents = (...amounts: (string | number)[]): string =>
  (amounts.reduce<number>((sum, a) => sum + Math.round(Number(a) * 100), 0) / 100).toFixed(2);

async function stampedXml(paycheckId: string): Promise<string> {
  const spy = vi.spyOn(pacRouter, 'stamp').mockResolvedValue({
    uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(),
    no_certificado_sat: '0000', sello_sat: '', provider_used: 'test', simulado: true,
  });
  try {
    await declarePayrollCfdiParties(f.tenantId, f.entityId);
    return (await generateAndStampCfdiNomina(
      paycheckId, { tenantId: f.tenantId, userId: f.userId }, entityScope(f.tenantId, f.entityId)
    )).xml;
  } finally {
    spy.mockRestore();
  }
}

/** The deductions or the other payments of a receipt, as `key amount`. */
const keyed = (xml: string, node: 'Deduccion' | 'OtroPago'): string[] =>
  [...xml.matchAll(new RegExp(`<nomina12:${node} Tipo${node}="(\\d+)"[^>]* Importe="([0-9.]+)"`, 'g'))].map((m) => `${m[1]} ${m[2]}`);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1315 · the subsidy of the month');
  await loadClassOneRiskPremium(f.tenantId, f.entityId);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
});

describe('fortnights of 5,500.00 and 6,500.00 paid in July 2026: the month is over the cap', () => {
  let first: Awaited<ReturnType<typeof run>>;
  let second: Awaited<ReturnType<typeof run>>;

  beforeAll(async () => {
    const worker = await newEmployee('quincenal');
    first = await run(await firstOfJuly(worker), worker, [salary(5500)]);
    await approve(first.runId);
    second = await run(await secondOfJuly(worker), worker, [salary(6500)]);
  });

  it('ACCEPTANCE: the second takes back the 264.30 of the first, in its ISR and in its net', async () => {
    expect([first.paycheck.isr, first.paycheck.subsidy]).toEqual(['421.31', '264.30']);
    expect([second.paycheck.isr, second.paycheck.subsidy]).toEqual(['544.61', '-264.30']);
    expect(second.paycheck.net).toBe(cents(6500, `-${second.paycheck.imss}`, '-808.91'));
    expect(second.paycheck.details.employment_subsidy_recovery).toEqual({
      month: '2026-07', income_of_month: '12000.00', monthly_income_cap: '11492.66',
      not_withheld_isr: '264.30', in_cash: '0.00', total: '264.30',
    });
    // A row of its own in the breakdown a person reads; the subsidy of this paycheck is zero.
    const { rows } = await query<{ line: string }>(
      `SELECT tax_type || ' ' || tax_amount || ' ' || is_credit AS line FROM paycheck_taxes
        WHERE paycheck_id = $1 AND (tax_type = 'isr' OR tax_type LIKE '%subsid%') ORDER BY 1`,
      [second.paycheck.id]
    );
    expect(rows.map((r) => r.line).sort()).toEqual([
      'employment_subsidy_recovered 264.30 false', 'isr 544.61 false', 'subsidio_empleo 0.00 true',
    ]);
  });

  it('recalculating the last run gives the same, and the approved first paycheck is not touched', async () => {
    const again = await second.again();
    expect([again.isr, again.subsidy, again.net]).toEqual([second.paycheck.isr, second.paycheck.subsidy, second.paycheck.net]);
    expect(await readPaycheck(first.runId)).toEqual(first.paycheck);
    second.paycheck = again;
    await approve(second.runId);
  });

  it('the entry owes the SAT the 808.91 and balances', async () => {
    const entry = await previewPayRunEntry(second.runId, f.tenantId, f.entityId);
    expect(entry.totalDebits).toBe(entry.totalCredits);
    expect(entry.lines.filter((l) => /ISR/.test(l.description)).map((l) => l.credit_amount)).toEqual(['808.91']);
  });

  it('the CFDI states 107, the ISR of the first as 002 and as OtroPago 007, no payment 002, and passes the schema', async () => {
    const xml = await stampedXml(second.paycheck.id);
    expect(keyed(xml, 'Deduccion')).toEqual([`001 ${second.paycheck.imss}`, '002 544.61', '002 264.30', '107 264.30']);
    expect(keyed(xml, 'OtroPago')).toEqual(['007 264.30']);
    expect(xml).toContain('TotalImpuestosRetenidos="808.91"');
    expect(xml).toContain('SubTotal="6764.30"');
    expect(xml).toContain(` Total="${second.paycheck.net}"`);
    const node = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml)![0];
    expect(validateAgainstPayrollComplementXsd(
      node.replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ')
    ).errors).toEqual([]);
  });
});

it('a month of 11,000.00 keeps its two subsidies', async () => {
  const worker = await newEmployee('quincenal');
  const a = await run(await firstOfJuly(worker), worker, [salary(5500)]);
  const b = await run(await secondOfJuly(worker), worker, [salary(5500)]);
  expect([a.paycheck.subsidy, b.paycheck.subsidy]).toEqual(['264.30', '264.30']);
  expect(b.paycheck.details).not.toHaveProperty('employment_subsidy_recovery');
});

it('the first fortnight recalculated after the second keeps what the second took back', async () => {
  const worker = await newEmployee('quincenal');
  const a = await run(await firstOfJuly(worker), worker, [salary(5500)]);
  const b = await run(await secondOfJuly(worker), worker, [salary(6500)]);
  expect(b.paycheck.subsidy).toBe('-264.30');
  expect((await a.again()).subsidy).toBe('264.30');
  await approve(b.runId);
  expect((await a.again()).subsidy).toBe('264.30');
});

it('a later month already generated does not make the first fortnight the last of its own', async () => {
  const worker = await newEmployee('quincenal');
  await newPeriod(worker, '2026-09-01', '2026-09-15');
  await run(await firstOfJuly(worker), worker, [salary(5500)]);
  const bonus = await run(await firstOfJuly(worker), worker, [bonusLine(6500)], 'bonus');
  // Over the cap already, and the fortnight of 31 July is still to come: it takes nothing back yet.
  expect(bonus.paycheck.subsidy).toBe('0.00');
  expect((await run(await secondOfJuly(worker), worker, [salary(5500)])).paycheck.subsidy).toBe('-264.30');
});

it('the first fortnight over the cap alone: the second gets no subsidy and nothing is recovered', async () => {
  const worker = await newEmployee('quincenal');
  await run(await firstOfJuly(worker), worker, [salary(7000)]);
  const b = await run(await secondOfJuly(worker), worker, [salary(5000)]);
  expect(b.paycheck.subsidy).toBe('0.00');
  expect(b.paycheck.details).not.toHaveProperty('employment_subsidy_recovery');
});

describe('weekly pay, October 2026 (2, 9, 16, 23 and 30)', () => {
  const weeks: [string, string][] = [
    ['2026-09-26', '2026-10-02'], ['2026-10-03', '2026-10-09'], ['2026-10-10', '2026-10-16'],
    ['2026-10-17', '2026-10-23'], ['2026-10-24', '2026-10-30'],
  ];
  async function paid(worker: string, wages: number[], lastType: 'regular' | 'final' = 'regular'): Promise<string[]> {
    const subsidies: string[] = [];
    for (const [i, wage] of wages.entries()) {
      const type = i === wages.length - 1 ? lastType : 'regular';
      subsidies.push((await run(await newPeriod(worker, ...weeks[i]), worker, [salary(wage)], type)).paycheck.subsidy);
    }
    return subsidies;
  }

  it('over the cap from the third week: no more is given, and the last week of the month recovers', async () => {
    expect(await paid(await newEmployee('weekly'), [2000, 2000, 8000, 2000, 2000]))
      .toEqual(['123.34', '123.34', '0.00', '0.00', '-246.68']);
  });

  it('with every week of the month generated ahead, the first ones do not recover', async () => {
    const worker = await newEmployee('weekly');
    for (const week of weeks) await newPeriod(worker, ...week);
    expect(await paid(worker, [2000, 2000, 8000, 2000, 2000])).toEqual(['123.34', '123.34', '0.00', '0.00', '-246.68']);
  });

  it('four weeks of 2,000.00 and a fifth of 4,000.00: the fifth recovers 4 x 123.34', async () => {
    expect(await paid(await newEmployee('weekly'), [2000, 2000, 2000, 2000, 4000]))
      .toEqual(['123.34', '123.34', '123.34', '123.34', '-493.36']);
  });

  it('a worker who left, or a final run, has no later paycheck: it recovers in the one that is', async () => {
    expect(await paid(await newEmployee('weekly', '2026-10-14'), [2000, 2000, 8000])).toEqual(['123.34', '123.34', '-246.68']);
    expect(await paid(await newEmployee('weekly'), [2000, 2000, 8000], 'final')).toEqual(['123.34', '123.34', '-246.68']);
  });
});

it('a separate run on the last pay date recovers what both fortnights got, once', async () => {
  const worker = await newEmployee('quincenal');
  await run(await firstOfJuly(worker), worker, [salary(5000)]);
  const regular = await run(await secondOfJuly(worker), worker, [salary(5000)]);
  const bonus = await run(await secondOfJuly(worker), worker, [bonusLine(2000)], 'bonus');
  expect([regular.paycheck.subsidy, bonus.paycheck.subsidy]).toEqual(['264.30', '-528.60']);
  expect((await regular.again()).subsidy).toBe('264.30');
  expect((await bonus.again()).subsidy).toBe('-528.60');
});

it('an indemnity is not income of the month the decree measures', async () => {
  const worker = await newEmployee('quincenal');
  await run(await firstOfJuly(worker), worker, [salary(5500)]);
  const b = await run(
    await secondOfJuly(worker), worker, [salary(5500), { earning_type: 'severance', amount: 3000, cfdi_clave_sat: '025' }]
  );
  // 11,000.00 of wages: nothing is taken back, and the month is due its two subsidies.
  expect(b.paycheck.subsidy).toBe('264.30');
});

describe('a month under the cap whose paychecks did not get the subsidy: the last one gives it', () => {
  it('ACCEPTANCE: two fortnights of 5,700.00 are 11,400.00, and the second causes the 528.60 of both', async () => {
    const worker = await newEmployee('quincenal');
    const a = await run(await firstOfJuly(worker), worker, [salary(5700)]);
    const b = await run(await secondOfJuly(worker), worker, [salary(5700)]);
    expect([a.paycheck.isr, a.paycheck.subsidy]).toEqual(['443.07', '0.00']);
    expect([b.paycheck.isr, b.paycheck.subsidy]).toEqual(['443.07', '528.60']);
    // Nothing is withheld. The 85.53 above its ISR are neither paid nor carried (DOF 01-05-2024).
    expect(b.paycheck.net).toBe(cents(5700, `-${b.paycheck.imss}`));
    expect(b.paycheck.details.employment_subsidy_month_settlement).toEqual({
      month: '2026-07', income_of_month: '11400.00', monthly_income_cap: '11492.66',
      due: '528.60', caused_by_other_paychecks_of_month: '0.00', before_settlement: '0.00', caused: '528.60',
    });
    expect((await a.again()).subsidy).toBe('0.00');
    b.paycheck = await b.again();
    expect(b.paycheck.subsidy).toBe('528.60');
    await approve(b.runId);
    const entry = await previewPayRunEntry(b.runId, f.tenantId, f.entityId);
    expect(entry.totalDebits).toBe(entry.totalCredits);
    const xml = await stampedXml(b.paycheck.id);
    expect(keyed(xml, 'OtroPago')).toEqual(['002 0.00']);
    expect(xml).toContain('SubsidioCausado="528.60"');
  });

  it('4,900.00 and 6,500.00: the second is given the 264.30 its own wage denied', async () => {
    const worker = await newEmployee('quincenal');
    const a = await run(await firstOfJuly(worker), worker, [salary(4900)]);
    const b = await run(await secondOfJuly(worker), worker, [salary(6500)]);
    expect([a.paycheck.subsidy, b.paycheck.subsidy]).toEqual(['264.30', '264.30']);
    // 544.61 - 264.30 = 280.31.
    expect(b.paycheck.net).toBe(cents(6500, `-${b.paycheck.imss}`, '-280.31'));
  });

  it('it never passes the monthly amount: weeks of 2,000.00 and a fifth of 3,000.00 leave it 42.29', async () => {
    const worker = await newEmployee('weekly');
    const weeks: [string, string][] = [['2026-09-26', '2026-10-02'], ['2026-10-03', '2026-10-09'], ['2026-10-10', '2026-10-16'],
      ['2026-10-17', '2026-10-23'], ['2026-10-24', '2026-10-30']];
    const subsidies: string[] = [];
    for (const [i, week] of weeks.entries()) {
      subsidies.push((await run(await newPeriod(worker, ...week), worker, [salary(i === 4 ? 3000 : 2000)])).paycheck.subsidy);
    }
    // 535.65 - 4 x 123.34.
    expect(subsidies).toEqual(['123.34', '123.34', '123.34', '123.34', '42.29']);
  });

  it('a single paycheck is the month of a new hire, and is not when the earlier ones are not on file', async () => {
    const hired = await newEmployee('quincenal', null, '2026-07-16');
    expect((await run(await secondOfJuly(hired), hired, [salary(8000)])).paycheck.subsidy).toBe('264.30');
    const before = await newEmployee('quincenal');
    expect((await run(await secondOfJuly(before), before, [salary(8000)])).paycheck.subsidy).toBe('0.00');
  });
});

it('only the ISR the subsidy covered is taken back, never an excess the worker did not get', async () => {
  // ISR of 1,500.00 = 7.95 + (1,500.00 - 416.71) x 6.40 % = 77.28, under the 264.30 caused.
  const worker = await newEmployee('quincenal');
  const a = await run(await firstOfJuly(worker), worker, [salary(1500)]);
  const b = await run(await secondOfJuly(worker), worker, [salary(11000)]);
  expect([a.paycheck.isr, a.paycheck.subsidy]).toEqual(['77.28', '264.30']);
  expect(b.paycheck.subsidy).toBe('-77.28');
});

it('cash a paycheck handed over before that rule was read is taken back too, each part with its key', async () => {
  // As the code before #600 stored it: 264.30 caused, 77.28 against the ISR and 187.02 in cash.
  const worker = await newEmployee('quincenal');
  const a = await run(await firstOfJuly(worker), worker, [salary(1500)]);
  await query(
    `UPDATE paychecks SET subsidio_entregado_efectivo = 187.02, net_pay = net_pay + 187.02 WHERE id = $1 AND tenant_id = $2`,
    [a.paycheck.id, f.tenantId]
  );
  await approve(a.runId);
  const b = await run(await secondOfJuly(worker), worker, [salary(11000)]);
  expect(b.paycheck.subsidy).toBe('-264.30');
  expect(b.paycheck.net).toBe(cents(11000, `-${b.paycheck.isr}`, `-${b.paycheck.imss}`, '-264.30'));
  await approve(b.runId);
  const entry = await previewPayRunEntry(b.runId, f.tenantId, f.entityId);
  expect(entry.totalDebits).toBe(entry.totalCredits);
  expect(entry.lines.find((l) => /ISR/.test(l.description))?.credit_amount).toBe(cents(b.paycheck.isr, '264.30'));
  const xml = await stampedXml(b.paycheck.id);
  expect(keyed(xml, 'Deduccion').slice(1)).toEqual([`002 ${b.paycheck.isr}`, '002 77.28', '107 264.30', '071 187.02']);
  expect(keyed(xml, 'OtroPago')).toEqual(['007 77.28', '008 187.02']);
  expect(xml).toContain(` Total="${b.paycheck.net}"`);
});

it('a net the recovery takes below zero is refused naming it, as any other deduction', async () => {
  // 5,000.00 + 6,400.00 = 11,400.00 earn 528.60; with 200.00 more the month is
  // 11,600.00, and the 200.00 cannot give them back.
  const worker = await newEmployee('quincenal');
  await run(await firstOfJuly(worker), worker, [salary(5000)]);
  await run(await secondOfJuly(worker), worker, [salary(6400)]);
  await expect(run(await secondOfJuly(worker), worker, [bonusLine(200)], 'bonus')).rejects.toThrow(/employment subsidy of the month taken back 528\.60/);
});

it('a monthly worker is untouched: a separate run credits nothing and recovers nothing', async () => {
  const worker = await newEmployee('monthly');
  const july = await newPeriod(worker, '2026-07-01', '2026-07-31');
  const a = await run(july, worker, [salary(11000)]);
  const b = await run(july, worker, [bonusLine(2000)], 'bonus');
  expect([a.paycheck.subsidy, b.paycheck.subsidy]).toEqual(['535.65', '0.00']);
});
