import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { setEmployeeFiscalData } from '../../src/services/payroll/common/employee-service.js';
import { calculatePayRun, createPayRun, type PayRunInput } from '../../src/services/payroll/common/pay-run-service.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { validateAgainstPayrollComplementXsd } from '../../src/services/sat/cfdi40/official-xsd.js';
import * as doctor from '../../src/ai/doctor-service.js';
import type { ValidationError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1322 (#1526), against Postgres: from the run to the receipt.
//
// A worker with no contract and no regime on file and a deduction with no key
// used to get a receipt that stated 01, 02 and 004. Now the calculation says
// which deduction lacks its key while it can still be calculated again, doctor
// names the workers before the next run, and the stamp names all of it in one
// refusal. And the days a year-end bonus pays, a fraction included, reach the
// receipt. Synthetic data; the PAC is a spy and is never reached.
// ============================================================

type Line = Record<string, unknown>;

describe('MNE-001-1322 · the payroll CFDI asks for what is missing', () => {
  let f: Fixture;
  let sister: Fixture;
  let hired = 0;
  const pac = vi.spyOn(pacRouter, 'stamp');
  const scope = (x: Fixture = f) => entityScope(x.tenantId, x.entityId);

  async function newPeriod(x: Fixture, end = '2026-12-15'): Promise<string> {
    const [id, scheduleId] = [uuidv4(), uuidv4()];
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $4, 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, x.tenantId, x.entityId, `fortnight ${scheduleId}`]
    );
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-12-01', $4, $4, 2026, 'draft')`,
      [id, x.tenantId, scheduleId, end]
    );
    return id;
  }

  async function hire(x: Fixture, number: string, over: { contract?: string | null; regime?: string | null; status?: string; country?: string } = {}) {
    const id = uuidv4();
    hired += 1;
    const { contract = '01', regime = '02', status = 'active', country = 'MX' } = over;
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, second_last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_contrato_sat, tipo_regimen_sat,
         work_state, salary_type, currency_code, postal_code, ssn_encrypted)
       VALUES ($1, $2, $3, $4, 'INGRID', 'XODAR', 'JIMENEZ', '2025-01-06', $8, $9::varchar, 'XOJI740919U48', 'XOJI740919MQTDMN01',
         $5, '400.0000', '01', $6, $7, 'QUE', 'salary', 'MXN', '76028', CASE WHEN $9::varchar = 'US' THEN 'synthetic, no number' END)`,
      [id, x.tenantId, x.entityId, number, String(hired).padStart(11, '3'), contract, regime, status, country]
    );
    return id;
  }

  async function calculated(x: Fixture, employeeId: string, run_type: 'regular' | 'bonus' | 'final', earnings: Line[], deductions: Line[] = []) {
    const input: PayRunInput = {
      tenant_id: x.tenantId, pay_period_id: await newPeriod(x), created_by: x.userId, run_type,
      employee_inputs: [{ employee_id: employeeId, earnings: earnings as never, deductions: deductions as never }],
    };
    const runId = await createPayRun(input, scope(x));
    const { warnings } = await calculatePayRun(runId, input, scope(x));
    return { runId, input, warnings: warnings.filter((w) => 'reason' in w), paycheckId: await paycheckOf(runId) };
  }
  const paycheckOf = async (runId: string): Promise<string> =>
    (await query<{ id: string }>('SELECT id FROM paychecks WHERE pay_run_id = $1', [runId])).rows[0].id;
  const seal = (runId: string) => query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1`, [runId]);

  const stamp = async (paycheckId: string): Promise<string> =>
    (await generateAndStampCfdiNomina(paycheckId, { tenantId: f.tenantId, userId: f.userId }, scope())).xml;
  const refusal = (paycheckId: string): Promise<ValidationError> =>
    stamp(paycheckId).then(() => { throw new Error('it was stamped'); }, (e: unknown) => e as ValidationError);
  const attribute = (xml: string, name: string): string | undefined => new RegExp(` ${name}="([^"]*)"`).exec(xml)?.[1];
  const complaints = (xml: string): string[] => validateAgainstPayrollComplementXsd(
    /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml)![0]
      .replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ')
  ).errors;
  const check = () => doctor.checkPayrollCfdiData({ tenantId: f.tenantId });

  const SALARY: Line = { earning_type: 'salary', amount: 8250, cfdi_clave_sat: '001' };
  const SAVINGS: Line = { deduction_type: 'savings_bank', is_pre_tax: false, amount: 100, description: 'Caja de ahorro' };

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1322 · payroll CFDI facts');
    sister = await crearEntidadHermana(f, 'MNE-001-1322 · sister');
    await query(
      `UPDATE legal_entities SET name = 'Facts 1322', tax_id = 'EKU9003173C9', tax_regime = '601', tax_postal_code = '42501',
              imss_registro_patronal = 'B5510768100' WHERE id = $1`,
      [f.entityId]
    );
    await query(`UPDATE legal_entities SET name = 'Sister 1322' WHERE id = $1`, [sister.entityId]);
    // After the registration: the premium is recorded for the registration in force.
    for (const x of [f, sister]) {
      await seedPolicies({ tenantId: x.tenantId, entityId: x.entityId });
      await loadClassOneRiskPremium(x.tenantId, x.entityId);
    }
  });
  beforeEach(() => {
    pac.mockReset();
    pac.mockResolvedValue({
      uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(), no_certificado_sat: '0000', sello_sat: '',
      provider_used: 'test', simulado: false,
    } as never);
  });
  afterAll(() => pac.mockRestore());

  it('ACCEPTANCE: the run warns, the stamp names all of it at once, and once it is recorded the receipt is valid', async () => {
    const worker = await hire(f, 'F-1', { contract: null, regime: null });
    const first = await calculated(f, worker, 'regular', [SALARY], [SAVINGS]);
    expect(first.warnings).toEqual([{ reason: 'deduction_without_sat_key', employee: 'F-1', deductions: 'savings_bank' }]);

    // Doctor names both facts while the run can still be calculated again.
    expect(await check()).toMatchObject({ level: 'warn', detail: expect.stringMatching(/Facts 1322 F-1 .*savings_bank/) as string });

    await seal(first.runId);
    const err = await refusal(first.paycheckId);
    expect(err.details).toEqual({
      missing: ['payroll.cfdi.party.employee_sat_contract', 'payroll.cfdi.party.employee_sat_regime'],
      refused: ['payroll.cfdi.deduction.no_key'],
    });
    expect(err.message).toContain('Caja de ahorro');
    expect(pac).not.toHaveBeenCalled();
    expect((await query('SELECT cfdi_status, cfdi_uuid FROM paychecks WHERE id = $1', [first.paycheckId])).rows)
      .toEqual([{ cfdi_status: null, cfdi_uuid: null }]);

    await setEmployeeFiscalData('F-1', { tipo_contrato_sat: '01', tipo_regimen_sat: '02' }, scope(), { userId: f.userId });
    await query(`UPDATE pay_runs SET status = 'calculated' WHERE id = $1`, [first.runId]);
    const again = { ...first.input, employee_inputs: [{ ...first.input.employee_inputs[0], deductions: [{ ...SAVINGS, cfdi_clave_sat: '018' }] as never }] };
    expect((await calculatePayRun(first.runId, again, scope())).warnings.filter((w) => 'reason' in w)).toEqual([]);
    await seal(first.runId);
    const paycheckId = await paycheckOf(first.runId);
    const xml = await stamp(paycheckId);
    expect(attribute(xml, 'TipoContrato')).toBe('01');
    expect(xml).toContain('TipoDeduccion="018" Clave="savings_bank"');
    expect(complaints(xml)).toEqual([]);
    expect(await check()).toMatchObject({ level: 'ok' });

    // ACCEPTANCE: a receipt already stamped does not change, whatever its worker's record says later.
    const before = (await query('SELECT * FROM paychecks WHERE id = $1', [paycheckId])).rows;
    await query('UPDATE employees SET tipo_contrato_sat = NULL WHERE id = $1', [worker]);
    expect((await refusal(paycheckId) as unknown as { messageKey: { key: string } }).messageKey.key).toBe('payrun.cfdi.already_stamped');
    expect((await query('SELECT * FROM paychecks WHERE id = $1', [paycheckId])).rows).toEqual(before);
    await query(`UPDATE employees SET tipo_contrato_sat = '01' WHERE id = $1`, [worker]);
  });

  it('ACCEPTANCE: a contract 09 states none of the five attributes, though its record has them', async () => {
    const r = await calculated(f, await hire(f, 'F-2', { contract: '09', regime: '09' }), 'regular', [
      { earning_type: 'fees', amount: 8250, cfdi_clave_sat: '046' },
    ]);
    await seal(r.runId);
    const xml = await stamp(r.paycheckId);
    for (const name of ['NumSeguridadSocial', 'FechaInicioRelLaboral', 'Antigüedad', 'RiesgoPuesto', 'SalarioDiarioIntegrado', 'RegistroPatronal']) {
      expect(attribute(xml, name)).toBeUndefined();
    }
    expect(complaints(xml)).toEqual([]);
  });

  it.each([
    [{ days: 30 }, '30', 30], [{ days: 5.5 }, '5.500', null], [{}, '1', null],
  ])('ACCEPTANCE: a year-end bonus of %o in its own run states NumDiasPagados %s', async (stated, expected, column) => {
    const r = await calculated(f, await hire(f, `F-3-${expected}`), 'bonus', [{ earning_type: 'aguinaldo', amount: 6000, ...stated }]);
    expect((await query('SELECT days FROM paycheck_earnings WHERE paycheck_id = $1', [r.paycheckId])).rows).toEqual([{ days: column }]);
    await seal(r.runId);
    const xml = await stamp(r.paycheckId);
    expect(attribute(xml, 'NumDiasPagados')).toBe(expected);
    expect(attribute(xml, 'TipoNomina')).toBe('E');
    expect(complaints(xml)).toEqual([]);
  });

  it('doctor names each worker who lacks a datum, by entity, and nobody else', async () => {
    await hire(f, 'D-2', { regime: null });
    await hire(f, 'D-10', { contract: ' ' });
    await hire(sister, 'D-3', { contract: null, regime: null });
    await hire(f, 'D-4', { contract: null, status: 'terminated' });
    await hire(f, 'D-5', { contract: null, regime: null, country: 'US' });
    // The key a sealed regular run lacked is asked for before the next one; that of an older run is not.
    const repeated = await hire(f, 'D-6');
    await seal((await calculated(f, repeated, 'regular', [SALARY], [SAVINGS, { ...SAVINGS, deduction_type: 'loan', cfdi_clave_sat: '012' }])).runId);

    // A terminated worker is named while a paycheck of his waits for its CFDI: a final settlement.
    const settled = await hire(f, 'D-7', { contract: null });
    await calculated(f, settled, 'final', [SALARY]);
    await query(`UPDATE employees SET status = 'terminated' WHERE id = $1`, [settled]);

    const { level, detail, fix } = await check();
    expect(level).toBe('warn');
    expect([...detail.matchAll(/\bD-\d+/g)].map((m) => m[0])).toEqual(['D-10', 'D-2', 'D-6', 'D-7', 'D-3']);
    expect(detail).toMatch(/Facts 1322 D-6 \([^)]*savings_bank\)/);
    expect(detail).not.toContain('loan');
    expect(detail).toContain('Sister 1322 D-3');
    expect(fix).toContain('mnemosine employee edit <employee> --sat-contract <key> --sat-regime <key>');

    // Another firm's doctor names none of them.
    const other = await crearInquilino('MNE-001-1322 · other firm');
    expect(await doctor.checkPayrollCfdiData({ tenantId: other.tenantId })).toMatchObject({ level: 'ok' });
  });
});
