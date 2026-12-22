import { describe, it, expect, beforeAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import {
  createPayRun, calculatePayRun, type EmployeePayInput, type PayRunInput,
} from '../../src/services/payroll/common/pay-run-service.js';
import { recordGarnishment } from '../../src/services/payroll/common/garnishment-service.js';
import { encrypt } from '../../src/utils/encryption.js';
import { textIn, type ValidationError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1221 (#1330) · A MEXICAN PAYCHECK WHOSE NET WOULD BE NEGATIVE IS REFUSED
//
// Until MNE-001-307 every road below zero was stored, with the negative net in
// the run's total: a typed deduction, the voluntary retirement contribution, the
// INFONAVIT credit, an IMSS quota above the wages of the period, a negative
// perception. That task stopped them all by accident: its comparison also runs
// for a worker with no order, so the refusal said «its maintenance orders take
// 0.00», named no order and no deduction, and sent the reader to a court that
// does not exist. The refusal now has its own key and names the deductions.
//
// THE FIGURES ARE WORKED BY HAND, on the fortnight of mne-001-307: 1–15
// November 2026, SBC 400.00. A salary of 6 000.00 leaves ISR 475.71 and IMSS
// 145.38, that is 5 378.91 before any other deduction.
// ============================================================

const KEY = 'error.VALIDATION_ERROR.payroll.negative_net';

describe('MNE-001-1221 · a Mexican net below zero is refused naming the deductions', () => {
  let f: Fixture;
  let serial = 0;
  const scope = () => entityScope(f.tenantId, f.entityId);

  async function schedule(country: 'MX' | 'US'): Promise<string> {
    const id = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, '2026-01-01', true)`,
      [id, f.tenantId, f.entityId, `Schedule ${(serial += 1)}`, country === 'MX' ? 'quincenal' : 'semimonthly', country]
    );
    return id;
  }

  async function worker(scheduleId: string, monthlyInstallment: string | null = null): Promise<{ id: string; number: string }> {
    const id = uuidv4();
    const number = `MX-1221-${(serial += 1)}`;
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat, pay_schedule_id,
         salary_type, currency_code, infonavit_credit_type, infonavit_credit_value)
       VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2024-01-01', 'active', 'MX', 'XAXX010101000',
         'XAXX010101HDFXXX01', $5, '400.0000', '01', '02', $6, 'salary', 'MXN', $7, $8)`,
      [id, f.tenantId, f.entityId, number, String(serial).padStart(11, '3'), scheduleId,
        monthlyInstallment === null ? null : 'pesos', monthlyInstallment]
    );
    return { id, number };
  }

  /** A draft run of the fortnight, and its calculation with whatever inputs. */
  async function draftRun(scheduleId: string, runType: PayRunInput['run_type'] = 'regular') {
    const periodId = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-11-01', '2026-11-15', '2026-11-15', 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId]
    );
    const base = { tenant_id: f.tenantId, pay_period_id: periodId, run_type: runType, created_by: f.userId };
    const runId = await createPayRun({ ...base, employee_inputs: [] }, scope());
    return { runId, calculate: (inputs: EmployeePayInput[]) => calculatePayRun(runId, { ...base, employee_inputs: inputs }, scope()) };
  }

  const pay = (employee: string, amount: number, deductions: EmployeePayInput['deductions'] = []): EmployeePayInput => ({
    employee_id: employee, earnings: [{ earning_type: 'salary', amount, cfdi_clave_sat: '001' }], deductions,
  });
  const loan = (amount: number) => ({ deduction_type: 'prestamo_empresa', is_pre_tax: false, amount, cfdi_clave_sat: '004' });

  /** What the run holds: its status, its net and the net of each paycheck. */
  async function stored(runId: string) {
    const { rows: [run] } = await query<{ status: string; net: string }>(
      `SELECT status, total_net_pay::text AS net FROM pay_runs WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]
    );
    const { rows } = await query<{ id: string; net: string }>(
      `SELECT id, net_pay::text AS net FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2 ORDER BY net_pay DESC`,
      [runId, f.tenantId]
    );
    return { ...run, paychecks: rows };
  }

  async function refusal(attempt: Promise<unknown>): Promise<ValidationError> {
    const err = await attempt.then(() => null, (e: unknown) => e as ValidationError);
    expect(err?.messageKey?.key, String(err?.message)).toBe(KEY);
    return err!;
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1221 · net below zero');
    await loadClassOneRiskPremium(f.tenantId, f.entityId);
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  }, 180_000);

  it('ACCEPTANCE: a typed deduction above what is left refuses the run by key, naming it, and the run stays a draft', async () => {
    const s = await schedule('MX');
    const [fine, short] = [await worker(s), await worker(s)];
    const run = await draftRun(s);
    // develop: refused as «its maintenance orders take 0.00 and it has -621.09 left».
    const err = await refusal(run.calculate([pay(fine.id, 6000), pay(short.id, 6000, [loan(6000)])]));
    expect(err.statusCode).toBe(422);
    expect(err.message).toContain(short.number);
    expect(err.message).toContain('pays 6000.00 and its deductions take 6621.09');
    expect(err.message).toContain('would be -621.09');
    expect(err.message).toContain("prestamo_empresa 6000.00, ISR 475.71, IMSS quota of the worker 145.38");
    expect(textIn(err.messageKey!, 'es')).toContain('prestamo_empresa 6000.00, ISR 475.71, cuota obrera del IMSS 145.38');
    // Neither the worker who fitted nor the one who did not.
    expect(await stored(run.runId)).toEqual({ status: 'draft', net: '0.00', paychecks: [] });
  }, 180_000);

  it('a refused recalculation leaves the paychecks and the total the run had', async () => {
    const s = await schedule('MX');
    const w = await worker(s);
    const run = await draftRun(s);
    await run.calculate([pay(w.id, 6000)]);
    const before = await stored(run.runId);
    expect(before).toMatchObject({ status: 'calculated', net: '5378.91', paychecks: [{ net: '5378.91' }] });
    await refusal(run.calculate([pay(w.id, 6000, [loan(5378.92)])]));
    expect(await stored(run.runId)).toEqual(before);
  }, 180_000);

  it('a deduction that takes exactly what is left is paid: a net of 0.00 is not negative', async () => {
    const s = await schedule('MX');
    const w = await worker(s);
    const run = await draftRun(s);
    await run.calculate([pay(w.id, 6000, [loan(5378.91)])]);
    expect(await stored(run.runId)).toMatchObject({ status: 'calculated', net: '0.00', paychecks: [{ net: '0.00' }] });
  }, 180_000);

  it('the INFONAVIT credit, the IMSS quota and the voluntary contribution are named the same way', async () => {
    const s = await schedule('MX');
    const [credit, quota, retirement] = [await worker(s, '20000'), await worker(s), await worker(s)];
    const run = await draftRun(s);
    expect((await refusal(run.calculate([pay(credit.id, 6000)]))).message).toMatch(/largest first: INFONAVIT credit \d+\.\d\d, ISR 475\.71/);
    // Wages of 100.00 in a fortnight whose fifteen days contribute 145.38; the subsidy absorbs the ISR of 100.00.
    expect((await refusal(run.calculate([pay(quota.id, 100)]))).message).toContain("largest first: IMSS quota of the worker 145.38");
    const contribution = { deduction_type: 'voluntary_retirement_contribution', is_pre_tax: true, amount: 5900 };
    expect((await refusal(run.calculate([pay(retirement.id, 6000, [contribution])]))).message)
      .toContain('largest first: voluntary_retirement_contribution 5900.00');
    expect(await stored(run.runId)).toEqual({ status: 'draft', net: '0.00', paychecks: [] });
  }, 180_000);

  it('a negative perception with no deduction is refused too, and says there is none', async () => {
    const s = await schedule('MX');
    const w = await worker(s);
    // The regular run of the period charged the fortnight's quotas, so the correction carries none.
    await (await draftRun(s)).calculate([pay(w.id, 6000)]);
    const { rows: [{ pay_period_id: periodId }] } = await query<{ pay_period_id: string }>(
      `SELECT r.pay_period_id FROM pay_runs r JOIN paychecks p ON p.pay_run_id = r.id WHERE p.employee_id = $1`, [w.id]
    );
    const input: PayRunInput = {
      tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'correction', created_by: f.userId,
      employee_inputs: [pay(w.id, -500)],
    };
    const runId = await createPayRun(input, scope());
    const err = await refusal(calculatePayRun(runId, input, scope()));
    expect(err.message).toContain('it takes no deduction');
    expect((await stored(runId)).paychecks).toEqual([]);
  }, 180_000);

  it('with a maintenance order in force, a net already below zero blames the deduction and not the order', async () => {
    const s = await schedule('MX');
    const w = await worker(s);
    await recordGarnishment({
      employee_id: w.number, type: 'pension_alimenticia', percent_disposable: '20', case_number: '1/2026',
      issuing_authority: 'Juzgado Primero de lo Familiar', payee_name: 'Acreedora alimentaria', start_date: '2026-10-01',
    }, scope());
    const run = await draftRun(s);
    expect((await refusal(run.calculate([pay(w.id, 6000, [loan(6000)])]))).message).toContain('prestamo_empresa 6000.00');
    // And one that fits alone but not with the order keeps the refusal of MNE-001-307.
    await expect(run.calculate([pay(w.id, 6000, [loan(5000)])])).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.payroll.maintenance_above_net' },
    });
  }, 180_000);

  it('a US paycheck shares the code and keeps its behaviour: the negative net is stored, as before', async () => {
    const s = await schedule('US');
    const id = uuidv4();
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, status,
         country_code, ssn_encrypted, pay_schedule_id, salary_type, currency_code, w4_data, work_state)
       VALUES ($1, $2, $3, 'US-1221', 'Worker', 'Test', '2024-01-01', 'active', 'US', $4, $5, 'salary', 'USD',
         '{"filing_status":"single"}'::jsonb, 'TX')`,
      [id, f.tenantId, f.entityId, encrypt('000-00-1221'), s]
    );
    const run = await draftRun(s);
    await run.calculate([{
      employee_id: id, earnings: [{ earning_type: 'salary', amount: 1000 }],
      deductions: [{ deduction_type: 'loan', is_pre_tax: false, amount: 2000 }],
    }]);
    const { status, paychecks } = await stored(run.runId);
    expect(status).toBe('calculated');
    expect(Number(paychecks[0].net)).toBeLessThan(-1000);
  }, 180_000);
});
