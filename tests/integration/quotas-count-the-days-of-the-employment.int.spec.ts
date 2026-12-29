import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { approvePayRun, calculatePayRun, createPayRun, type PayRunInput } from '../../src/services/payroll/common/pay-run-service.js';
import { generateSuaFile } from '../../src/services/payroll/mx/sua-generator.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { payRunWarningText } from '../../src/cli/pay-run-command.js';

// ============================================================
// MNE-001-1434 (#329), against Postgres: the IMSS and INFONAVIT count the days
// of the period on which the person was a worker (RACERF art. 57, LSS art. 37),
// and the liability and the quota sheet read the same days.
//
// By hand, SBC 524.65 and UMA 117.31, a worker day is 13.15128: the excess over
// 3 UMA 172.72 x 0.40 % = 0.69088, and 524.65 x 2.375 % = 12.46044. Fifteen
// days are 197.27; six, 78.91; ten, 131.51; three, 39.45. INFONAVIT is
// 26.2325 a day: 393.49, 157.40 (six), 262.33 (ten) and 78.70 (three).
// Synthetic data; the PAC is a spy and is never reached.
// ============================================================

apartarCatalogos('mx_isn_tasas_estatales');

type Line = Record<string, unknown>;
const salary = (amount: number): Line => ({ earning_type: 'salary', amount, cfdi_clave_sat: '001' });

describe('MNE-001-1434 · the quotas count the days of the employment', () => {
  let f: Fixture;
  let hired = 0;
  const pac = vi.spyOn(pacRouter, 'stamp');
  const scope = () => entityScope(f.tenantId, f.entityId);

  async function newPeriod(start: string, end: string, frequency = 'quincenal', payDate = end): Promise<string> {
    const [scheduleId, id] = [uuidv4(), uuidv4()];
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $5, $4, 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId, frequency, `${frequency} ${scheduleId}`]
    );
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, $4, $5, $6, 2026, 'draft')`,
      [id, f.tenantId, scheduleId, start, end, payDate]
    );
    return id;
  }

  const nssOf = (n: number) => String(n).padStart(11, '7');

  async function newEmployee(hireDate = '2025-01-06', more: { left?: string; sbc?: string; credit?: string } = {}): Promise<string> {
    const id = uuidv4();
    hired += 1;
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, second_last_name,
         hire_date, termination_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_contrato_sat, tipo_regimen_sat,
         work_state, salary_type, currency_code, postal_code, infonavit_credit_type, infonavit_credit_value)
       VALUES ($1, $2, $3, $4, 'INGRID', 'XODAR', 'JIMENEZ', $6, $7, CASE WHEN $7::date IS NULL THEN 'active' ELSE 'terminated' END, 'MX',
         'XOJI740919U48', 'XOJI740919MQTDMN01', $5, $8, '01', '01', '02',
         'QUE', 'salary', 'MXN', '76028', CASE WHEN $9::numeric IS NULL THEN NULL ELSE 'pesos' END, $9)`,
      [id, f.tenantId, f.entityId, `Q-${hired}`, nssOf(hired), hireDate, more.left ?? null, more.sbc ?? '524.65', more.credit ?? null]
    );
    return id;
  }

  const inputOf = (periodId: string, employeeId: string, earnings: Line[], runType = 'regular'): PayRunInput => ({
    tenant_id: f.tenantId, pay_period_id: periodId, created_by: f.userId, run_type: runType as 'regular',
    employee_inputs: [{ employee_id: employeeId, earnings: earnings as never, deductions: [] }],
  });

  async function calculated(input: PayRunInput) {
    const runId = await createPayRun(input, scope());
    const { warnings } = await calculatePayRun(runId, input, scope());
    return { runId, notices: warnings.filter((w) => 'reason' in w) };
  }

  const charged = async (runId: string) => (await query<Record<string, string>>(
    `SELECT id, imss_employee::numeric(14,2)::text AS worker, imss_employer::numeric(14,2)::text AS employer,
            infonavit_employer::numeric(14,2)::text AS housing, infonavit_withheld::numeric(14,2)::text AS credit,
            isr_withheld::numeric(14,2)::text AS isr, calculation_details -> 'quota_days' AS quota_days
       FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`,
    [runId, f.tenantId]
  )).rows[0];

  const liability = async (runId: string, taxType: string) => (await query<{ period: string; amount: string }>(
    `SELECT to_char(period_start, 'YYYY-MM') AS period, amount::numeric(14,2)::text AS amount FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type = $3 ORDER BY period_start`,
    [f.tenantId, runId, taxType]
  )).rows;

  /** The days of the worker in the month's quota sheet, or undefined without a line. */
  const daysInSheet = async (month: number, nss: string) => {
    const { content } = await generateSuaFile(f.tenantId, f.entityId, 2026, month, { record: false });
    return content.split('\r\n').find((l) => l.startsWith(nss))?.slice(131, 133);
  };

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1434 · quota days');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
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

  it('ACCEPTANCE: hired on the 10th, six of the fifteen days; the ISR is that of the same pay with every day', async () => {
    const whole = await charged((await calculated(inputOf(await newPeriod('2026-04-01', '2026-04-15'), await newEmployee(), [salary(3000)]))).runId);
    expect(whole).toMatchObject({ worker: '197.27', employer: '1533.03', housing: '393.49', quota_days: null });

    const joined = await calculated(inputOf(await newPeriod('2026-04-01', '2026-04-15'), await newEmployee('2026-04-10'), [salary(3000)]));
    expect(await charged(joined.runId)).toMatchObject({
      worker: '78.91', employer: '613.21', housing: '157.40', isr: whole.isr,
      quota_days: { start: '2026-04-10', end: '2026-04-15', days: 6 },
    });
    expect(joined.notices).toEqual([]);
  });

  it('left on the 10th: that day counts, the run says it, and says what a late notice would change', async () => {
    const { runId, notices } = await calculated(
      inputOf(await newPeriod('2026-06-01', '2026-06-15'), await newEmployee('2025-01-06', { left: '2026-06-10' }), [salary(5000)])
    );
    expect(await charged(runId)).toMatchObject({ worker: '131.51', housing: '262.33' });
    expect(notices).toEqual([{ reason: 'employment_ended', employee: `Q-${hired}`, terminated: '2026-06-10', days: 10, last_day: 'counted' }]);
    const text = payRunWarningText(notices[0]);
    expect(text).toContain(`Q-${hired}`);
    expect(text).toContain('10 days');
    expect(text).toContain('LSS art. 37');
  });

  it('hired before the period or gone on its last day: every day, and nothing stored or said', async () => {
    const { runId, notices } = await calculated(
      inputOf(await newPeriod('2026-04-01', '2026-04-15'), await newEmployee('2026-04-01', { left: '2026-04-15' }), [salary(3000)])
    );
    expect(await charged(runId)).toMatchObject({ worker: '197.27', employer: '1533.03', housing: '393.49', quota_days: null });
    expect(notices).toEqual([]);
  });

  it('the credit discount counts the same days: 4,000.00 and 15.00 a bimester of 61 days, six of them', async () => {
    const { runId } = await calculated(
      inputOf(await newPeriod('2026-04-01', '2026-04-15'), await newEmployee('2026-04-10', { credit: '2000' }), [salary(3000)])
    );
    expect((await charged(runId)).credit).toBe('394.92');
  });

  it('a settlement paid in a period after the termination owes no quota, and its zero is no warning of a missing SBC', async () => {
    const employee = await newEmployee('2025-01-06', { left: '2026-07-20', credit: '2000' });
    await calculated(inputOf(await newPeriod('2026-07-16', '2026-07-31'), employee, [salary(3000)]));
    const { runId, notices } = await calculated(
      inputOf(await newPeriod('2026-08-01', '2026-08-15'), employee, [salary(3000)])
    );
    expect(await charged(runId)).toMatchObject({
      worker: '0.00', employer: '0.00', housing: '0.00', credit: '0.00', quota_days: { start: null, end: null, days: 0, last_day_charged: true },
    });
    expect(notices).toEqual([expect.objectContaining({ reason: 'employment_ended', days: 0, last_day: 'paid' })]);
    const approved = await approvePayRun(runId, f.userId, scope());
    expect(approved.hallazgos.map((h) => h.codigo)).not.toContain('imss_patronal_en_cero');
    expect(await liability(runId, 'imss_employer')).toEqual([]);
    expect(await daysInSheet(8, nssOf(hired))).toBe('00');
  });

  it('a week across two months of someone who left in the first: the whole quota and its days are that month\'s', async () => {
    const { runId } = await calculated(
      inputOf(await newPeriod('2026-09-28', '2026-10-04', 'weekly'), await newEmployee('2025-01-06', { left: '2026-09-30' }), [salary(1500)])
    );
    expect(await charged(runId)).toMatchObject({ worker: '39.45', housing: '78.70' });
    await approvePayRun(runId, f.userId, scope());
    expect(await liability(runId, 'infonavit_employer')).toEqual([{ period: '2026-09', amount: '78.70' }]);
    expect(await liability(runId, 'imss_employer')).toHaveLength(1);
    expect(await daysInSheet(9, nssOf(hired))).toBe('03');
    expect(await daysInSheet(10, nssOf(hired))).toBe('00');
  });

  it('a paycheck charged before the termination was recorded keeps its amounts, and the sheet counts the period once', async () => {
    const period = await newPeriod('2026-11-01', '2026-11-15');
    const employee = await newEmployee();
    const nss = nssOf(hired);
    const first = await calculated(inputOf(period, employee, [salary(3000)]));
    await approvePayRun(first.runId, f.userId, scope());
    await query(`UPDATE employees SET termination_date = '2026-11-10', status = 'terminated' WHERE id = $1 AND tenant_id = $2`, [employee, f.tenantId]);
    const later = await calculated(inputOf(period, employee, [salary(1000)], 'off_cycle'));
    expect(await charged(later.runId)).toMatchObject({ worker: '0.00', employer: '0.00', housing: '0.00' });
    await approvePayRun(later.runId, f.userId, scope());
    expect(await charged(first.runId)).toMatchObject({ worker: '197.27', employer: '1533.03', housing: '393.49' });
    // The sheet says the fifteen days its amounts paid, and the run that something was charged in excess.
    expect(await daysInSheet(11, nss)).toBe('15');
    expect(later.notices).toEqual([
      expect.objectContaining({ reason: 'employment_ended', days: 10 }),
      {
        reason: 'quota_days_overcharged', employee: `Q-${hired}`, days: 10,
        charged_employee: '197.27', due_employee: '131.51', charged_employer: '1533.03', due_employer: '1022.02',
        charged_infonavit: '393.49', due_infonavit: '262.33', charged_credit: '0.00', due_credit: '0.00',
      },
    ]);
    expect(payRunWarningText(later.notices[1])).toContain('1533.03, owed 1022.02');
  });

  it('a termination date corrected to a later day: the second run charges the days left, and the sheet says them all', async () => {
    const period = await newPeriod('2026-05-01', '2026-05-15');
    const employee = await newEmployee('2025-01-06', { left: '2026-05-10' });
    const nss = nssOf(hired);
    const first = await calculated(inputOf(period, employee, [salary(5000)]));
    await approvePayRun(first.runId, f.userId, scope());
    await query(`UPDATE employees SET termination_date = '2026-05-15' WHERE id = $1 AND tenant_id = $2`, [employee, f.tenantId]);
    const later = await calculated(inputOf(period, employee, [salary(1000)], 'off_cycle'));
    await approvePayRun(later.runId, f.userId, scope());
    expect(await charged(later.runId)).toMatchObject({ worker: '65.76', employer: '511.01', housing: '131.16' });
    expect(await daysInSheet(5, nss)).toBe('15');
  });

  it('a certified leave past the termination: the run says it, and a paycheck that charged nothing changes no day of the sheet', async () => {
    const period = await newPeriod('2026-03-01', '2026-03-15');
    const employee = await newEmployee();
    const nss = nssOf(hired);
    const leave: Line = {
      earning_type: 'disability', amount: 1000, cfdi_clave_sat: '014', days: 10, disability_type: '02',
      disability_from: '2026-03-06', disability_imss_certified: true,
    };
    const first = await calculated(inputOf(period, employee, [salary(5000), leave]));
    await approvePayRun(first.runId, f.userId, scope());
    await query(`UPDATE employees SET termination_date = '2026-03-10' WHERE id = $1 AND tenant_id = $2`, [employee, f.tenantId]);
    const later = await calculated(inputOf(period, employee, [salary(1000)], 'off_cycle'));
    await approvePayRun(later.runId, f.userId, scope());
    expect(later.notices).toContainEqual({ reason: 'leave_past_termination', employee: `Q-${hired}`, terminated: '2026-03-10', to: '2026-03-15' });
    expect(payRunWarningText(later.notices.find((n) => n.reason === 'leave_past_termination')!)).toContain('LSS art. 21');
    // Five days worked and ten on leave, as the first run charged them.
    expect(await daysInSheet(3, nss)).toBe('05');
  });

  it.each<[string, { hire?: string; left?: string }, object]>([
    ['a hire date after the period', { hire: '2026-10-04' }, { reason: 'hired_after_period', hired: '2026-10-04' }],
    ['last days no paycheck charged', { left: '2026-09-20' }, { reason: 'employment_ended', days: 0, last_day: 'unpaid' }],
  ])('%s: no quota is charged, and both the run and its approval say so', async (_name, { hire, left }, notice) => {
    const { runId, notices } = await calculated(
      inputOf(await newPeriod('2026-10-01', '2026-10-03', 'weekly'), await newEmployee(hire, { left }), [salary(1500)])
    );
    expect(await charged(runId)).toMatchObject({ worker: '0.00', employer: '0.00', housing: '0.00' });
    expect(notices).toEqual([expect.objectContaining(notice)]);
    expect((await approvePayRun(runId, f.userId, scope())).hallazgos.map((h) => h.codigo)).toContain('imss_patronal_en_cero');
  });

  it('who has no SBC owes no IMSS: nothing is said of the days', async () => {
    const employee = await newEmployee('2025-01-06', { left: '2026-12-10' });
    await query(`UPDATE employees SET sbc = NULL, tipo_contrato_sat = '09', tipo_regimen_sat = '09' WHERE id = $1`, [employee]);
    const { notices } = await calculated(
      inputOf(await newPeriod('2026-12-01', '2026-12-15'), employee, [{ earning_type: 'salary', amount: 9000, cfdi_clave_sat: '046' }])
    );
    expect(notices).toEqual([]);
  });

  it('the payroll CFDI states the cap of the last contribution day, not that of the end of the period', async () => {
    // 25 UMA are 2,828.50 in January and 2,932.75 from 1 February 2026.
    const { runId } = await calculated(
      inputOf(await newPeriod('2026-01-26', '2026-02-01', 'weekly'), await newEmployee('2025-01-06', { left: '2026-01-29', sbc: '3000' }), [salary(8000)])
    );
    await approvePayRun(runId, f.userId, scope());
    const { xml } = await generateAndStampCfdiNomina((await charged(runId)).id, { tenantId: f.tenantId, userId: f.userId }, scope());
    expect(xml).toContain('SalarioBaseCotApor="2828.50"');

    // Left in January and paid in February: the last day they contributed is still January's.
    const later = await calculated(
      inputOf(await newPeriod('2026-02-02', '2026-02-08', 'weekly'), await newEmployee('2025-01-06', { left: '2026-01-29', sbc: '3000' }), [salary(8000)])
    );
    await approvePayRun(later.runId, f.userId, scope());
    const settled = await generateAndStampCfdiNomina((await charged(later.runId)).id, { tenantId: f.tenantId, userId: f.userId }, scope());
    expect(settled.xml).toContain('SalarioBaseCotApor="2828.50"');
  });
});
