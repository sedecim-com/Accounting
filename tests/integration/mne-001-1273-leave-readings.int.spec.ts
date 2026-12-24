import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { approvePayRun, calculatePayRun, createPayRun, type PayRunInput } from '../../src/services/payroll/common/pay-run-service.js';
import { generateSuaFile } from '../../src/services/payroll/mx/sua-generator.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { basesIsnDeCorrida } from '../../src/services/payroll/mx/isn-calculator.js';
import { MAINTENANCE_ORDER_TYPE } from '../../src/services/payroll/mx/maintenance-orders.js';
import { recordGarnishment } from '../../src/services/payroll/common/garnishment-service.js';
import { validateAgainstPayrollComplementXsd } from '../../src/services/sat/cfdi40/official-xsd.js';
import type { ValidationError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1273 (#1769), against Postgres: the five readings of a disability
// leave, from the run to the quotas, the ISR, the receipt and the quota sheet.
//
// THE ISR, BY HAND. 1 to 15 December 2026, 8 250.00 a fortnight (550.00 a day),
// fortnightly tariff of Annex 8 for 2026, no contractual salary on file.
//   No leave: (8 250.00 − 7 225.96) × 17.92 % + 660.75          844.26
//     8 250.00 × 2 = 16 500.00 a month, over 11 492.66: no subsidy.
//     Withheld                                                  844.26
//   Five days discounted (006), 2 750.00: 5 500.00 earned.
//     (5 500.00 − 3 537.16) × 10.88 % + 207.75                  421.31
//     5 500.00 × 2 = 11 000.00 a month (11 146.67 by days), under the limit:
//     3 566.22 × 15.02 % = 535.65 a month, × 15 / 30.4          264.30
//     Withheld                                                  157.01
//
// THE QUOTAS (SBC 330.00) are worked in
// tests/payroll/mx/mne-001-1258-disability-leave.spec.ts: 78.38 and 703.61
// with five days out, 117.56 and 1 005.91 with none.
//
// THE YEARLY ROOM of social welfare with 600 000.00 of salary is one annual
// UMA, 42 794.64. Synthetic data; the PAC is a spy and is never reached.
// ============================================================

apartarCatalogos('mx_isn_tasas_estatales');

type Line = Record<string, unknown>;
const salary = (amount: number): Line => ({ earning_type: 'salary', amount, cfdi_clave_sat: '001' });
const leave = (more: Line = {}): Line => ({
  earning_type: 'social_welfare', amount: 1650, cfdi_clave_sat: '014',
  days: 5, disability_type: '02', disability_from: '2026-12-04', disability_imss_certified: true, ...more,
});
const discount = (more: Line = {}): Line => ({
  deduction_type: 'disability_leave', is_pre_tax: false, amount: 2750, cfdi_clave_sat: '006',
  days: 5, disability_type: '02', disability_from: '2026-12-04', disability_imss_certified: true, ...more,
});

describe('MNE-001-1273 · the five readings of a disability leave', () => {
  let f: Fixture;
  let hired = 0;
  const pac = vi.spyOn(pacRouter, 'stamp');
  const scope = () => entityScope(f.tenantId, f.entityId);

  /** One period and its own schedule: a period takes one regular run, and a schedule one period a start. */
  async function newPeriod(start = '2026-12-01', end = '2026-12-15'): Promise<string> {
    const [id, scheduleId] = [uuidv4(), uuidv4()];
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $4, 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId, `fortnight ${scheduleId}`]
    );
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
      [id, f.tenantId, scheduleId, start, end]
    );
    return id;
  }

  async function newEmployee(annualSalary: string | null = null): Promise<string> {
    const id = uuidv4();
    hired += 1;
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, second_last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_contrato_sat, tipo_regimen_sat,
         work_state, salary_type, currency_code, postal_code, annual_salary)
       VALUES ($1, $2, $3, $4, 'INGRID', 'XODAR', 'JIMENEZ', '2025-01-06', 'active', 'MX',
         'XOJI740919U48', 'XOJI740919MQTDMN01', $5, '330.0000', '01', '01', '02',
         'QUE', 'salary', 'MXN', '76028', $6)`,
      [id, f.tenantId, f.entityId, `R-${hired}`, nssOf(hired), annualSalary]
    );
    return id;
  }
  const nssOf = (n: number): string => String(n).padStart(11, '7');

  async function calculated(periodId: string, employeeId: string, earnings: Line[], deductions: Line[] = []) {
    const input: PayRunInput = {
      tenant_id: f.tenantId, pay_period_id: periodId, created_by: f.userId, run_type: 'regular',
      employee_inputs: [{ employee_id: employeeId, earnings: earnings as never, deductions: deductions as never }],
    };
    const runId = await createPayRun(input, scope());
    const { warnings } = await calculatePayRun(runId, input, scope());
    const paycheck = (await query<Record<string, string>>(
      `SELECT id, imss_employee::numeric(14,2)::text AS worker, imss_employer::numeric(14,2)::text AS employer,
              infonavit_employer::numeric(14,2)::text AS housing, taxable_wages_isr::numeric(14,2)::text AS base,
              isr_withheld::numeric(14,2)::text AS isr, subsidio_empleo::numeric(14,2)::text AS subsidy,
              net_pay::numeric(14,2)::text AS net
         FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`,
      [runId, f.tenantId]
    )).rows[0];
    return { runId, paycheck, notices: warnings.filter((w) => 'reason' in w) as unknown as Line[] };
  }

  /** The exempt part of each line of a paycheck, by amount. */
  const exempt = async (paycheckId: string): Promise<string[]> => (await query<{ exempt: string }>(
    `SELECT isr_exempt_amount::numeric(14,2)::text AS exempt FROM paycheck_earnings WHERE paycheck_id = $1 ORDER BY amount`,
    [paycheckId]
  )).rows.map((r) => r.exempt);

  async function stamped(r: { runId: string; paycheck: Record<string, string> }): Promise<string> {
    await approvePayRun(r.runId, f.userId, scope());
    return (await generateAndStampCfdiNomina(r.paycheck.id, { tenantId: f.tenantId, userId: f.userId }, scope())).xml;
  }
  const paidDays = (xml: string): string => /NumDiasPagados="([^"]*)"/.exec(xml)![1];
  const complement = (xml: string): string =>
    /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml)![0]
      .replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ');

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1273 · leave readings');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
    await query(
      `UPDATE legal_entities SET tax_id = 'EKU9003173C9', tax_regime = '601', tax_postal_code = '42501',
              imss_registro_patronal = 'B5510768100' WHERE id = $1 AND tenant_id = $2`,
      [f.entityId, f.tenantId]
    );
    await loadClassOneRiskPremium(f.tenantId, f.entityId);
    await query(
      `INSERT INTO mx_isn_tasas_estatales (estado, vigencia_desde, vigencia_hasta, tasa, regimen, exencion_mensual, fundamento)
       VALUES ('QUE', '2026-01-01', NULL, 0.03, 'tasa_plana', NULL, 'synthetic rate of this spec')`
    );
    pac.mockResolvedValue({
      uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(),
      no_certificado_sat: '0000', sello_sat: '', provider_used: 'prueba', simulado: true,
    });
  }, 180_000);

  afterAll(() => pac.mockRestore());

  it('ACCEPTANCE: a fortnight of 8 250.00 withholds 844.26, and 157.01 with five of its days discounted; the receipt pays 15 and 10 days', async () => {
    const whole = await calculated(await newPeriod(), await newEmployee(), [salary(8250)]);
    expect(whole.paycheck).toMatchObject({ base: '8250.00', isr: '844.26', subsidy: '0.00' });
    expect(paidDays(await stamped(whole))).toBe('15');

    const less = await calculated(await newPeriod(), await newEmployee(), [salary(8250)], [discount()]);
    // 8 250.00 − 2 750.00 − (421.31 − 264.30) of ISR − 78.38 of quotas.
    expect(less.paycheck).toMatchObject({ base: '5500.00', isr: '421.31', subsidy: '264.30', worker: '78.38', net: '5264.61' });
    expect(less.notices).toEqual([]);
    const { rows } = await query<{ discounted: string }>(
      `SELECT calculation_details ->> 'isr_base_leave_discount' AS discounted FROM paychecks WHERE id = $1 AND tenant_id = $2`,
      [less.paycheck.id, f.tenantId]
    );
    expect(rows[0].discounted).toBe('2750.00');
    const xml = await stamped(less);
    expect(paidDays(xml)).toBe('10');
    expect(validateAgainstPayrollComplementXsd(complement(xml)).errors).toEqual([]);
  });

  it('a leave the employer pays (014) keeps its days in the receipt: 15', async () => {
    expect(paidDays(await stamped(await calculated(await newPeriod(), await newEmployee(), [salary(5500), leave({ amount: 2750 })])))).toBe('15');
  });

  // The state taxes the payments made (3 % here): 8 250.00 × 3 % = 247.50, and (8 250.00 − 2 750.00) × 3 % = 165.00.
  it('the state payroll tax reads what was paid: 5 500.00 and 165.00 with five days discounted, 8 250.00 and 247.50 when the leave is paid', async () => {
    const accrued = async (r: { runId: string }) => {
      const { bases } = await basesIsnDeCorrida({ tenantId: f.tenantId, entityId: f.entityId, payRunId: r.runId, payDate: '2026-12-15' });
      await approvePayRun(r.runId, f.userId, scope());
      const { rows } = await query<{ tax: string }>(
        `SELECT amount::numeric(14,2)::text AS tax FROM employer_tax_liabilities
          WHERE pay_run_id = $1 AND tenant_id = $2 AND tax_type = 'isn'`,
        [r.runId, f.tenantId]
      );
      return { base: Number(bases[0].base).toFixed(2), tax: rows[0]?.tax };
    };
    const less = await calculated(await newPeriod(), await newEmployee(), [salary(8250)], [discount()]);
    expect(await accrued(less)).toEqual({ base: '5500.00', tax: '165.00' });
    const paid = await calculated(await newPeriod(), await newEmployee(), [salary(5500), leave({ amount: 2750 })]);
    expect(await accrued(paid)).toEqual({ base: '8250.00', tax: '247.50' });
  });

  // 30 % of 5 500.00 earned = 1 650.00, and not of 8 250.00 (2 475.00).
  it('a maintenance order by percentage reads the wages earned, without the discounted ones', async () => {
    const employeeId = await newEmployee();
    await recordGarnishment({
      employee_id: `R-${hired}`, type: MAINTENANCE_ORDER_TYPE, percent_gross: '30', case_number: '30/2026',
      issuing_authority: 'Juzgado Primero de lo Familiar', payee_name: 'Acreedora alimentaria', start_date: '2026-01-01',
    } as never, scope());
    const { paycheck } = await calculated(await newPeriod(), employeeId, [salary(8250)], [discount()]);
    const { rows } = await query<{ base: string; amount: string }>(
      `SELECT o ->> 'base' AS base, o ->> 'amount' AS amount
         FROM paychecks p, jsonb_array_elements(p.calculation_details -> 'maintenance_orders') o
        WHERE p.id = $1 AND p.tenant_id = $2`,
      [paycheck.id, f.tenantId]
    );
    expect(rows).toEqual([{ base: '5500.00', amount: '1650.00' }]);
  });

  it('ACCEPTANCE: a whole fortnight discounted: 1 day when something is still paid, and no receipt when nothing is', async () => {
    const whole = { amount: 8250, days: 15, disability_from: '2026-12-01' };
    const some = await calculated(await newPeriod(), await newEmployee(), [salary(8250), { earning_type: 'commission', amount: 800 }], [discount(whole)]);
    expect(some.paycheck.base).toBe('800.00');
    expect(paidDays(await stamped(some))).toBe('1');

    const none = await calculated(await newPeriod(), await newEmployee(), [salary(8250)], [discount(whole)]);
    expect(none.paycheck).toMatchObject({ base: '0.00', isr: '0.00', worker: '0.00', net: '0.00' });
    const sent = pac.mock.calls.length;
    const err = await stamped(none).then(() => null, (e: unknown) => e as ValidationError);
    expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.cfdi_nothing_paid');
    expect(pac.mock.calls).toHaveLength(sent);
    const { rows } = await query<{ status: string | null }>(
      'SELECT cfdi_status AS status FROM paychecks WHERE id = $1 AND tenant_id = $2', [none.paycheck.id, f.tenantId]
    );
    expect(rows[0].status).not.toBe('stamped');
  });

  it('ACCEPTANCE: a type 04 the IMSS certified charges 78.38 and 703.61 by default, 117.56 and 1 005.91 with charge_every_day', async () => {
    const licence = [salary(3300), leave({ disability_type: '04' })];
    const byDefault = await calculated(await newPeriod(), await newEmployee(), licence);
    expect(byDefault.paycheck).toMatchObject({ worker: '78.38', employer: '703.61', housing: '247.50' });
    expect(byDefault.notices).toEqual([expect.objectContaining({ reason: 'child_care_licence', days: 5, quotas: 'as_a_disability_leave' })]);

    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'child_cancer_licence_quotas', 'charge_every_day', f.userId);
    const charged = await calculated(await newPeriod(), await newEmployee(), licence);
    expect(charged.paycheck).toMatchObject({ worker: '117.56', employer: '1005.91', housing: '247.50' });
    expect(charged.notices).toEqual([expect.objectContaining({ reason: 'child_care_licence', quotas: 'charge_every_day' })]);
    // The run already calculated keeps its figure.
    const { rows } = await query<{ worker: string }>(
      'SELECT imss_employee::numeric(14,2)::text AS worker FROM paychecks WHERE id = $1 AND tenant_id = $2', [byDefault.paycheck.id, f.tenantId]
    );
    expect(rows[0].worker).toBe('78.38');
  });

  it('ACCEPTANCE: an indemnity of 50 000.00 is exempt whole over a room of 42 794.64, and a later run finds that room untouched', async () => {
    const employee = await newEmployee('600000.00');
    const indemnity = leave({ amount: 50000, disability_type: '01', disability_indemnity_due_by: 'law' });
    const first = await calculated(await newPeriod('2026-11-01', '2026-11-15'), employee, [salary(6000), { ...indemnity, disability_from: '2026-11-04' }]);
    expect(first.paycheck.base).toBe('6000.00');
    expect(await exempt(first.paycheck.id)).toEqual(['0.00', '50000.00']);
    // 45 000.00 of other social welfare: 42 794.64 exempt and 2 205.36 taxed.
    const later = await calculated(await newPeriod(), employee, [salary(6000), { earning_type: 'social_welfare', amount: 45000 }]);
    expect(later.paycheck.base).toBe('8205.36');
    expect(await exempt(later.paycheck.id)).toEqual(['0.00', '42794.64']);

    // The same payment with no statement is a subsidy, under the limit: 7 205.36 taxed.
    const subsidy = await calculated(await newPeriod(), await newEmployee('600000.00'), [salary(6000), { ...indemnity, disability_indemnity_due_by: undefined }]);
    expect(subsidy.paycheck.base).toBe('13205.36');
  });

  it('wages discounted in an earlier run of the year are not income of the social-welfare limit', async () => {
    const employee = await newEmployee();
    const october = await newPeriod('2026-10-01', '2026-10-15');
    await calculated(october, employee, [salary(260000)], [discount({ amount: 20000, days: 2, disability_from: '2026-10-05' })]);
    // Income 240 000.00: 299 562.48 − 240 000.00 = 59 562.48 of room. With the
    // 260 000.00 it would be 42 794.64.
    const later = await calculated(await newPeriod('2026-10-16', '2026-10-31'), employee, [{ earning_type: 'social_welfare', amount: 50000 }]);
    expect(await exempt(later.paycheck.id)).toEqual(['50000.00']);
    expect(later.paycheck.base).toBe('0.00');
  });

  it('the database holds the statement to a 014 line of type 01 or 02', async () => {
    const { paycheck } = await calculated(await newPeriod(), await newEmployee(), [salary(3300), leave()]);
    const set = (value: string, more = '') => query(
      `UPDATE paycheck_earnings SET disability_indemnity_due_by = $2${more} WHERE paycheck_id = $1 AND cfdi_clave_sat = '014'`, [paycheck.id, value]
    );
    await set('collective_contract');
    await expect(set('custom')).rejects.toThrow(/paycheck_earnings_indemnity_of_a_leave/);
    await expect(set('law', ", disability_type = '03'")).rejects.toThrow(/paycheck_earnings_indemnity_of_a_leave/);
    await expect(set('law', ', disability_type = NULL, disability_from = NULL, disability_imss_certified = NULL')).rejects.toThrow(/paycheck_earnings_indemnity_of_a_leave/);
    await expect(set('law', ', cfdi_clave_sat = NULL')).rejects.toThrow(/paycheck_earnings_indemnity_of_a_leave/);
  });

  it('ACCEPTANCE: the quota sheet of a month with five leave days says 10 quoted and 05 on leave, at the end of the record', async () => {
    // September has no other run of this entity.
    const r = await calculated(await newPeriod('2026-09-01', '2026-09-15'), await newEmployee(), [salary(3300), leave({ disability_from: '2026-09-04' })]);
    const nss = nssOf(hired);
    await approvePayRun(r.runId, f.userId, scope());
    const { content } = await generateSuaFile(f.tenantId, f.entityId, 2026, 9, { record: false });
    const line = content.split('\r\n').find((l) => l.startsWith(nss))!;
    expect(line.slice(131, 133)).toBe('10');
    expect(line.slice(173)).toBe('05');
    expect(line).toHaveLength(175);
    // 703.61 and 78.38 stay where they were.
    expect(line.slice(133, 153)).toBe('00000703610000007838');
    const idle = content.split('\r\n').find((l) => l.startsWith(nssOf(1)))!;
    expect(idle.slice(131, 133) + idle.slice(173)).toBe('0000');
  });
});
