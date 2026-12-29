import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { approvePayRun, calculatePayRun, createPayRun, type PayRunInput } from '../../src/services/payroll/common/pay-run-service.js';
import { generateSuaFile } from '../../src/services/payroll/mx/sua-generator.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { payRunWarningText } from '../../src/cli/pay-run-command.js';

// What another person does between two reads of one calculation: run once, before the detail of the other paychecks is read.
const meanwhile = vi.hoisted((): { act: (() => Promise<void>) | null } => ({ act: null }));
vi.mock('../../src/services/payroll/mx/quota-days.js', async (original) => {
  const real = await original<typeof import('../../src/services/payroll/mx/quota-days.js')>();
  return {
    ...real,
    otherQuotasOfPeriod: async (...args: Parameters<typeof real.otherQuotasOfPeriod>) => {
      const act = meanwhile.act;
      meanwhile.act = null;
      if (act) await act();
      return real.otherQuotasOfPeriod(...args);
    },
  };
});

// ============================================================
// MNE-001-1434 (#329), against Postgres: the IMSS and INFONAVIT count the days
// of the period on which the person was a worker (RACERF art. 57, LSS art. 37),
// and the liability and the quota sheet read the same days. A second paycheck
// of the period over other days gives each month what one run would have.
//
// By hand, SBC 524.65 and UMA 117.31, a worker day is 13.15128: the excess over
// 3 UMA 172.72 x 0.40 % = 0.69088, and 524.65 x 2.375 % = 12.46044. Fifteen
// days are 197.27; six, 78.91; ten, 131.51; three, 39.45. INFONAVIT is
// 26.2325 a day: 393.49, 157.40 (six), 262.33 (ten) and 78.70 (three).
//
// With an SBC of 500, a day is 12.46728 to the worker (148.07 x 0.40 % +
// 500 x 2.375 %), 98.34276 to the employer (23.93124 + 1.62877 + 3.50 + 5.25 +
// 8.75 + 5.00 + 10.00 + 2.71775 of class I + 37.565 of old age) and 25.00 of
// INFONAVIT; a credit of 2,000.00 a month is (4,000.00 + 15.00) / 61 = 65.81967.
// Three days: 37.40, 295.03, 75.00 and 197.46; six: 74.80, 590.06, 150.00 and 394.92.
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

  /** Another entity of the same tenant. */
  async function siblingEntity(): Promise<string> {
    const id = uuidv4();
    await query(
      `INSERT INTO legal_entities (id, tenant_id, organization_id, name, entity_type, tax_id, tax_id_type,
         incorporation_country, functional_currency, accounting_standard, fiscal_year_start_month, is_active)
       SELECT $1, tenant_id, organization_id, 'Sibling', entity_type, tax_id, tax_id_type,
              incorporation_country, functional_currency, accounting_standard, fiscal_year_start_month, true
         FROM legal_entities WHERE id = $2 AND tenant_id = $3`,
      [id, f.entityId, f.tenantId]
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

  const left = (employeeId: string, day: string) => query(
    `UPDATE employees SET termination_date = $3, status = 'terminated' WHERE id = $1 AND tenant_id = $2`, [employeeId, f.tenantId, day]
  );

  /** The worker's days and amounts in the month's quota sheet, in cents as the sheet writes them. */
  const sheetLine = async (month: number, nss: string) => {
    const { content } = await generateSuaFile(f.tenantId, f.entityId, 2026, month, { record: false });
    const line = content.split('\r\n').find((l) => l.startsWith(nss)) ?? '';
    const cents = (from: number) => (Number(line.slice(from, from + 10)) / 100).toFixed(2);
    return { days: Number(line.slice(131, 133)), employer: cents(133), worker: cents(143), housing: cents(153), credit: cents(163) };
  };

  /** What both outputs say of the runs, by month: the liability rows added, and the worker's line of each sheet. */
  const byMonth = async (runIds: string[], nss: string, months: number[]) => Promise.all(months.map(async (month) => {
    const { rows } = await query<{ imss: string; housing: string }>(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE tax_type = 'imss_employer'), 0)::numeric(14,2)::text AS imss,
              COALESCE(SUM(amount) FILTER (WHERE tax_type = 'infonavit_employer'), 0)::numeric(14,2)::text AS housing
         FROM employer_tax_liabilities
        WHERE tenant_id = $1 AND pay_run_id = ANY($2::uuid[]) AND EXTRACT(MONTH FROM period_start) = $3`,
      [f.tenantId, runIds, month]
    );
    return { month, liability: rows[0], sheet: await sheetLine(month, nss) };
  }));

  /** The run calculated again with these workers, each paid the same salary: the paychecks it had go. */
  async function recalculated(runId: string, periodId: string, employees: string[], earnings: Line[] = [salary(5000)]) {
    const input = inputOf(periodId, employees[0], earnings);
    input.employee_inputs = employees.map((employee_id) => ({ employee_id, earnings: earnings as never, deductions: [] }));
    const { warnings } = await calculatePayRun(runId, input, scope());
    return warnings.filter((w) => 'reason' in w);
  }

  /** The findings of an approval, each with the workers it names. */
  const approvedWith = async (runId: string) => Object.fromEntries((await approvePayRun(runId, f.userId, scope())).hallazgos.map(
    (h) => [h.codigo, (h.lists?.rows ?? []).map((r) => [r.key.split('.').pop(), r.params?.employee])]
  ));

  /** One run of the period and, with `corrected`, a second one once the termination date was corrected to that day. */
  async function runsOf(
    [start, end]: [string, string], first: string, corrected: string | null, more: { sbc?: string; earnings?: Line[] } = {}
  ) {
    const period = await newPeriod(start, end, 'weekly');
    const employee = await newEmployee('2025-01-06', { left: first, sbc: more.sbc ?? '500', credit: '2000' });
    const nss = nssOf(hired);
    const runs = [await calculated(inputOf(period, employee, [salary(5000), ...(more.earnings ?? [])]))];
    await approvePayRun(runs[0].runId, f.userId, scope());
    if (corrected) {
      await left(employee, corrected);
      runs.push(await calculated(inputOf(period, employee, [salary(2000)], 'off_cycle')));
      await approvePayRun(runs[1].runId, f.userId, scope());
    }
    return { runs, employee, nss, ids: runs.map((r) => r.runId) };
  }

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

  it('a termination corrected into the next month: both outputs give each month what one run with that date gives', async () => {
    const week: [string, string] = ['2026-09-28', '2026-10-04'];
    const once = await runsOf(week, '2026-10-03', null);
    const twice = await runsOf(week, '2026-09-30', '2026-10-03');
    const single = await byMonth(once.ids, once.nss, [9, 10]);
    const half = { days: 3, employer: '295.03', worker: '37.40', housing: '75.00', credit: '197.46' };
    expect(single).toEqual([9, 10].map((month) => ({ month, liability: { imss: '295.03', housing: '75.00' }, sheet: half })));
    expect(await byMonth(twice.ids, twice.nss, [9, 10])).toEqual(single);
    // The first paycheck is as it was, and what the second adds is October's alone.
    expect(await charged(twice.ids[0])).toMatchObject({
      worker: '37.40', employer: '295.03', housing: '75.00', credit: '197.46', quota_days: { start: '2026-09-28', end: '2026-09-30', days: 3 },
    });
    expect(await liability(twice.ids[1], 'imss_employer')).toEqual([{ period: '2026-10', amount: '295.03' }]);
    expect(await liability(twice.ids[1], 'infonavit_employer')).toEqual([{ period: '2026-10', amount: '75.00' }]);
  });

  it.each<[string, string, { sbc?: string; earnings?: Line[] }]>([
    // Six days are 78.91, 39.46 and 39.45 by month; the first three were charged 39.45: the cent is September's.
    ['to the cent, when the halves of the period do not round like its parts', '2026-10-03', { sbc: '524.65' }],
    ['when the second run covers the whole period', '2026-10-04', {}],
    ['with a leave the IMSS certified', '2026-10-03', {
      earnings: [{
        earning_type: 'disability', amount: 500, cfdi_clave_sat: '014', days: 2, disability_type: '02',
        disability_from: '2026-09-29', disability_imss_certified: true,
      }],
    }],
  ])('the same split %s', async (_name, corrected, more) => {
    const week: [string, string] = ['2026-09-28', '2026-10-04'];
    const once = await runsOf(week, corrected, null, more);
    const twice = await runsOf(week, '2026-09-30', corrected, more);
    expect(await byMonth(twice.ids, twice.nss, [9, 10])).toEqual(await byMonth(once.ids, once.nss, [9, 10]));
  });

  it('a termination corrected to an earlier month gives nothing back: no negative amount, and the run says the excess', async () => {
    const { runs, ids, nss } = await runsOf(['2026-09-28', '2026-10-04'], '2026-10-03', '2026-09-30');
    expect(await charged(ids[1])).toMatchObject({ worker: '0.00', employer: '0.00', housing: '0.00', credit: '0.00' });
    const kept = { days: 3, employer: '295.03', worker: '37.40', housing: '75.00', credit: '197.46' };
    expect(await byMonth(ids, nss, [9, 10])).toEqual(
      [9, 10].map((month) => ({ month, liability: { imss: '295.03', housing: '75.00' }, sheet: kept }))
    );
    expect(runs[1].notices).toContainEqual({
      reason: 'quota_days_overcharged', employee: `Q-${hired}`, days: 3,
      charged_employee: '74.80', due_employee: '37.40', charged_employer: '590.06', due_employer: '295.03',
      charged_infonavit: '150.00', due_infonavit: '75.00', charged_credit: '394.92', due_credit: '197.46',
    });
  });

  const leaveOfTwoDays: Line = {
    earning_type: 'disability', amount: 500, cfdi_clave_sat: '014', days: 2, disability_type: '02',
    disability_from: '2026-09-29', disability_imss_certified: true,
  };
  it.each<[string, { sbc?: string; earnings?: Line[] }, 'first' | 'second']>([
    ['approved in their order', {}, 'first'],
    ['the second approved before', {}, 'second'],
    ['to the cent', { sbc: '524.65' }, 'first'],
    ['with a leave the IMSS certified', { earnings: [leaveOfTwoDays] }, 'second'],
  ])('the first run calculated again after the second, over the same days: the split of one run, %s', async (_name, more, before) => {
    const week: [string, string] = ['2026-09-28', '2026-10-04'];
    const once = await runsOf(week, '2026-10-03', null, more);
    const period = await newPeriod(...week, 'weekly');
    const employee = await newEmployee('2025-01-06', { left: '2026-09-30', sbc: more.sbc ?? '500', credit: '2000' });
    const nss = nssOf(hired);
    const pay = [salary(5000), ...(more.earnings ?? [])];
    const first = await calculated(inputOf(period, employee, pay));
    await left(employee, '2026-10-03');
    const second = await calculated(inputOf(period, employee, [salary(2000)], 'off_cycle'));
    await recalculated(first.runId, period, [employee], pay);
    const ids = before === 'first' ? [first.runId, second.runId] : [second.runId, first.runId];
    for (const id of ids) expect(await approvedWith(id)).toEqual({});
    expect(await byMonth(ids, nss, [9, 10])).toEqual(await byMonth(once.ids, once.nss, [9, 10]));
    if (!more.sbc && !more.earnings) {
      expect((await charged(first.runId)).quota_days).toMatchObject({ months: [{ month: '2026-09', infonavit_employer: '75.00' }, { month: '2026-10', infonavit_employer: '0.00' }] });
      expect((await charged(second.runId)).quota_days).toMatchObject({ months: [{ month: '2026-09', infonavit_employer: '0.00' }, { month: '2026-10', infonavit_employer: '75.00' }] });
    }
  });

  it('two runs of the period calculated at once: the second waits, and one alone charges what the first left', async () => {
    const week: [string, string] = ['2026-09-28', '2026-10-04'];
    const period = await newPeriod(...week, 'weekly');
    const employee = await newEmployee('2025-01-06', { left: '2026-09-30', sbc: '500', credit: '2000' });
    const nss = nssOf(hired);
    const first = await calculated(inputOf(period, employee, [salary(5000)]));
    await left(employee, '2026-10-03');
    const input = inputOf(period, employee, [salary(2000)], 'off_cycle');
    const [one, other] = [await createPayRun(input, scope()), await createPayRun(input, scope())];
    let done = false;
    let otherRun: Promise<unknown> = Promise.resolve();
    let waited = false;
    meanwhile.act = async () => {
      otherRun = calculatePayRun(other, input, scope()).then(() => { done = true; });
      // Until it ends, or until the database says it waits for a lock.
      for (let i = 0; i < 400 && !done && !waited; i++) {
        const { rows } = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`);
        waited = rows[0].n > 0;
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    await calculatePayRun(one, input, scope());
    await otherRun;
    expect(meanwhile.act).toBeNull();
    const rest = { worker: '37.40', employer: '295.03', housing: '75.00', credit: '197.46' };
    expect(await charged(one)).toMatchObject(rest);
    expect(await charged(other)).toMatchObject({ worker: '0.00', employer: '0.00', housing: '0.00', credit: '0.00' });
    const ids = [first.runId, one, other];
    for (const id of ids) await approvePayRun(id, f.userId, scope());
    const once = await runsOf(week, '2026-10-03', null);
    expect(await byMonth(ids, nss, [9, 10])).toEqual(await byMonth(once.ids, once.nss, [9, 10]));
    expect(waited).toBe(true);
  }, 120_000);

  const half = { days: 3, employer: '295.03', worker: '37.40', housing: '75.00', credit: '197.46' };
  const none = { days: 0, employer: '0.00', worker: '0.00', housing: '0.00', credit: '0.00' };
  it.each<[string, 'first' | 'second']>([['the first approved before', 'first'], ['the second approved before', 'second']])(
    'between the two approvals the sheet shows the days of the one approved and no other, %s', async (_name, before) => {
      const period = await newPeriod('2026-09-28', '2026-10-04', 'weekly');
      const employee = await newEmployee('2025-01-06', { left: '2026-09-30', sbc: '500', credit: '2000' });
      const nss = nssOf(hired);
      const first = await calculated(inputOf(period, employee, [salary(5000)]));
      await left(employee, '2026-10-03');
      const second = await calculated(inputOf(period, employee, [salary(2000)], 'off_cycle'));
      const sheets = async () => [await sheetLine(9, nss), await sheetLine(10, nss)];
      const ids = before === 'first' ? [first.runId, second.runId] : [second.runId, first.runId];
      await approvePayRun(ids[0], f.userId, scope());
      expect(await sheets()).toEqual(before === 'first' ? [half, none] : [none, half]);
      await approvePayRun(ids[1], f.userId, scope());
      expect(await sheets()).toEqual([half, half]);
    }
  );

  it('the first run calculated again without the worker: the sheet shows May\'s days and none of April', async () => {
    const period = await newPeriod('2026-04-27', '2026-05-03', 'weekly');
    const employee = await newEmployee('2025-01-06', { left: '2026-04-30', sbc: '500', credit: '2000' });
    const nss = nssOf(hired);
    const first = await calculated(inputOf(period, employee, [salary(5000)]));
    await left(employee, '2026-05-03');
    const second = await calculated(inputOf(period, employee, [salary(2000)], 'off_cycle'));
    await approvePayRun(second.runId, f.userId, scope());
    await recalculated(first.runId, period, [await newEmployee()]);
    await approvePayRun(first.runId, f.userId, scope());
    expect([await sheetLine(4, nss), await sheetLine(5, nss)]).toEqual([none, half]);
  });

  it('within one month too: the second approved alone shows the days it added, and a bonus of the same days none', async () => {
    const period = await newPeriod('2026-05-01', '2026-05-15');
    const employee = await newEmployee('2025-01-06', { left: '2026-05-10' });
    const nss = nssOf(hired);
    const first = await calculated(inputOf(period, employee, [salary(5000)]));
    await left(employee, '2026-05-15');
    const later = await calculated(inputOf(period, employee, [salary(1000)], 'off_cycle'));
    const bonus = await calculated(inputOf(period, employee, [salary(500)], 'off_cycle'));
    await approvePayRun(bonus.runId, f.userId, scope());
    expect(await daysInSheet(5, nss)).toBe('00');
    await approvePayRun(later.runId, f.userId, scope());
    expect(await daysInSheet(5, nss)).toBe('05');
    await approvePayRun(first.runId, f.userId, scope());
    expect(await daysInSheet(5, nss)).toBe('15');
  });

  it('a second run of the period with the same days stores no months: today\'s split', async () => {
    const period = await newPeriod('2026-09-28', '2026-10-04', 'weekly');
    const employee = await newEmployee('2025-01-06', { left: '2026-10-03', sbc: '500' });
    const first = await calculated(inputOf(period, employee, [salary(5000)]));
    await query(`UPDATE employees SET sbc = 510 WHERE id = $1 AND tenant_id = $2`, [employee, f.tenantId]);
    const bonus = await calculated(inputOf(period, employee, [salary(2000)], 'off_cycle'));
    const days = { start: '2026-09-28', end: '2026-10-03', days: 6 };
    expect((await charged(first.runId)).quota_days).toEqual(days);
    expect(await charged(bonus.runId)).toMatchObject({ housing: '3.00', quota_days: days });
    expect((await charged(bonus.runId)).quota_days).toEqual(days);
  });

  it('provisioned by month, each month takes its own days, and a cent already charged is never taken back', async () => {
    const key = 'provision_cuotas_patronales';
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, key, 'mensual_al_cierre', 'integration test');
    try {
      // 29 and 30 June, then to 3 July: 50.00 and 75.00 of INFONAVIT. Two days of IMSS are 196.69 and five
      // 491.71, whose June part is 196.68: June keeps the 196.69 already charged and July takes the 295.02 left.
      const { ids } = await runsOf(['2026-06-29', '2026-07-05'], '2026-06-30', '2026-07-03');
      expect(ids).toHaveLength(2);
      const { rows } = await query(
        `SELECT to_char(period_start, 'YYYY-MM') AS period, tax_type, amount::numeric(14,2)::text AS amount FROM employer_tax_liabilities
          WHERE tenant_id = $1 AND pay_run_id IS NULL AND tax_type IN ('imss_employer', 'infonavit_employer') 
          ORDER BY to_char(period_start, 'YYYY-MM') COLLATE "C", tax_type COLLATE "C"`,
        [f.tenantId]
      );
      expect(rows).toEqual([
        { period: '2026-06', tax_type: 'imss_employer', amount: '196.69' },
        { period: '2026-06', tax_type: 'infonavit_employer', amount: '50.00' },
        { period: '2026-07', tax_type: 'imss_employer', amount: '295.02' },
        { period: '2026-07', tax_type: 'infonavit_employer', amount: '75.00' },
      ]);
    } finally {
      // `resolvePolicy` only takes pending decisions; the panel redefines in place.
      await query(`UPDATE policy_decisions SET resolved_value = 'por_corrida' WHERE tenant_id = $1 AND key = $2`, [f.tenantId, key]);
    }
  });

  it('a run that adds nothing to a month already settled does not ask for its complementary filing', async () => {
    const week: [string, string] = ['2026-09-28', '2026-10-04'];
    const period = await newPeriod(...week, 'weekly');
    const employee = await newEmployee('2025-01-06', { left: '2026-09-30', sbc: '500' });
    await approvePayRun((await calculated(inputOf(period, employee, [salary(5000)]))).runId, f.userId, scope());
    await generateSuaFile(f.tenantId, f.entityId, 2026, 9);
    await left(employee, '2026-10-03');
    const later = await calculated(inputOf(period, employee, [salary(2000)], 'off_cycle'));
    const settled = async (runId: string) => (await approvePayRun(runId, f.userId, scope())).hallazgos.map((h) => h.codigo);
    expect(await settled(later.runId)).not.toContain('share_in_already_settled_month');
    // Control: a run that does add to September says it.
    const other = await calculated(inputOf(await newPeriod(...week, 'weekly'), await newEmployee(), [salary(5000)]));
    expect(await settled(other.runId)).toContain('share_in_already_settled_month');
    await query(`DELETE FROM tax_form_filings WHERE tenant_id = $1 AND form_type = 'sua'`, [f.tenantId]);
  });

  it('a paycheck with no day or no quota in a month already settled does not ask for its complementary filing', async () => {
    const week: [string, string] = ['2026-09-28', '2026-10-04'];
    await generateSuaFile(f.tenantId, f.entityId, 2026, 9);
    try {
      const codes = async (employee: string, earnings: Line[] = [salary(5000)]) =>
        Object.keys(await approvedWith((await calculated(inputOf(await newPeriod(...week, 'weekly'), employee, earnings))).runId));
      const joined = await newEmployee('2026-10-01', { credit: '2000' });
      expect(await codes(joined)).toEqual([]);
      // No day of the period: only the zero is said, never the month.
      expect(await codes(await newEmployee('2026-10-05'))).toEqual(['imss_patronal_en_cero']);
      // Controls: a hire on the last day of September, and a run where one of two workers adds to it.
      expect(await codes(await newEmployee('2026-09-30'))).toEqual(['share_in_already_settled_month']);
      const period = await newPeriod(...week, 'weekly');
      const both = await calculated(inputOf(period, await newEmployee('2026-10-01'), [salary(5000)]));
      await recalculated(both.runId, period, [await newEmployee('2026-10-01'), await newEmployee()]);
      expect(await approvedWith(both.runId)).toEqual({ share_in_already_settled_month: [] });
    } finally {
      await query(`DELETE FROM tax_form_filings WHERE tenant_id = $1 AND form_type = 'sua'`, [f.tenantId]);
    }
  });

  describe('the paycheck another one leaned on is gone when one of the two is approved', () => {
    // A run that covers the days nobody charges says so while they are owed: each case has its own two weeks.
    let day = Date.UTC(2026, 7, 3);
    const nextWeek = (): [string, string] => {
      const of = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      day += 7 * 86_400_000;
      return [of(day - 7 * 86_400_000), of(day - 86_400_000)];
    };
    const LOST = 'quotas_no_paycheck_charges';
    /** A run of the week that charged the last day of a worker, and the settlement of the week after. */
    const settledLater = async (companions = 0) => {
      const [[start, end], later] = [nextWeek(), nextWeek()];
      const [period, next] = [await newPeriod(start, end, 'weekly'), await newPeriod(...later, 'weekly')];
      const employee = await newEmployee('2025-01-06', { left: end });
      const number = `Q-${hired}`;
      const other = await newEmployee();
      const run = await calculated(inputOf(period, employee, [salary(5000)]));
      const settlement = await calculated(inputOf(next, employee, [salary(3000)]));
      if (companions > 0) await recalculated(settlement.runId, next, [employee, await newEmployee()]);
      expect((await charged(run.runId)).employer).not.toBe('0.00');
      return { period, employee, number, other, run: run.runId, settlement: settlement.runId };
    };

    it('the settlement says the last day nobody charges, alone and beside a worker who does contribute', async () => {
      const alone = await settledLater();
      await recalculated(alone.run, alone.period, [alone.other]);
      expect(await approvedWith(alone.settlement)).toEqual({ [LOST]: [['last_day', alone.number]], imss_patronal_en_cero: [] });
      const beside = await settledLater(1);
      await recalculated(beside.run, beside.period, [beside.other]);
      expect(await approvedWith(beside.settlement)).toEqual({ [LOST]: [['last_day', beside.number]] });
    });

    it('control: the run calculated again with the worker still charges it, and nothing is said', async () => {
      const kept = await settledLater();
      await recalculated(kept.run, kept.period, [kept.other, kept.employee]);
      expect(await approvedWith(kept.settlement)).toEqual({});
      expect(await approvedWith(kept.run)).toEqual({});
    });

    it('the settlement approved first: the run that no longer pays the worker says it at its own approval', async () => {
      const { period, employee, number, other, run, settlement } = await settledLater();
      expect(await approvedWith(settlement)).toEqual({});
      await recalculated(run, period, [other]);
      expect(await approvedWith(run)).toEqual({ [LOST]: [['last_day', number]] });
      // Paid again in a run of those days, nobody is named any more.
      await calculated(inputOf(period, employee, [salary(100)], 'off_cycle'));
      const later = await calculated(inputOf(period, await newEmployee(), [salary(5000)], 'off_cycle'));
      expect(await approvedWith(later.runId)).toEqual({});
    });

    it('a last day charged after the settlement was calculated is charged: its zero is not said', async () => {
      const [[start, end], later] = [nextWeek(), nextWeek()];
      const [period, next] = [await newPeriod(start, end, 'weekly'), await newPeriod(...later, 'weekly')];
      const employee = await newEmployee('2025-01-06', { left: end });
      const settlement = await calculated(inputOf(next, employee, [salary(3000)]));
      expect((await charged(settlement.runId)).quota_days).toMatchObject({ last_day_charged: false });
      await calculated(inputOf(period, employee, [salary(5000)]));
      expect(await approvedWith(settlement.runId)).toEqual({});
    });

    it('a paycheck that leaned on its period and on the last day counts once: the zero of the worker beside it is said', async () => {
      const [week, later] = [nextWeek(), nextWeek()];
      const [period, next] = [await newPeriod(...week, 'weekly'), await newPeriod(...later, 'weekly')];
      const employee = await newEmployee();
      // Both weeks were charged before anyone recorded the termination.
      await calculated(inputOf(period, employee, [salary(5000)]));
      await calculated(inputOf(next, employee, [salary(5000)]));
      await left(employee, week[1]);
      const settlement = await calculated(inputOf(next, employee, [salary(3000)], 'off_cycle'));
      const { rows } = await query(
        `SELECT calculation_details #> '{quota_days,last_day_charged}' AS last_day,
                calculation_details ? 'contributions_charged_by_other_paychecks_of_period' AS period
           FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`, [settlement.runId, f.tenantId]
      );
      expect(rows).toEqual([{ last_day: true, period: true }]);
      // Nobody ever charged the last day of the other one: that zero is owed.
      await recalculated(settlement.runId, next, [employee, await newEmployee('2025-01-06', { left: week[1] })]);
      expect(Object.keys(await approvedWith(settlement.runId))).toEqual(['imss_patronal_en_cero']);
    });

    it('a second paycheck of the period that left out what the first charged says it too, whichever is approved first', async () => {
      const pair = async () => {
        const period = await newPeriod(...nextWeek(), 'weekly');
        const employee = await newEmployee('2025-01-06', { credit: '2000' });
        const number = `Q-${hired}`;
        const first = await calculated(inputOf(period, employee, [salary(5000)]));
        const bonus = await calculated(inputOf(period, employee, [salary(2000)], 'off_cycle'));
        expect((await charged(bonus.runId)).employer).toBe('0.00');
        return { period, employee, number, other: await newEmployee(), first: first.runId, bonus: bonus.runId };
      };
      const a = await pair();
      await recalculated(a.first, a.period, [a.other]);
      expect(await approvedWith(a.bonus)).toEqual({ [LOST]: [['period', a.number]], imss_patronal_en_cero: [] });
      const b = await pair();
      expect(await approvedWith(b.bonus)).toEqual({});
      await recalculated(b.first, b.period, [b.other]);
      expect(await approvedWith(b.first)).toEqual({ [LOST]: [['period', b.number]] });
      // Controls: the worker is still in the first run, also with a lower SBC, which makes the period owe less.
      const kept = await pair();
      await query(`UPDATE employees SET sbc = 450 WHERE id = $1 AND tenant_id = $2`, [kept.employee, f.tenantId]);
      await recalculated(kept.first, kept.period, [kept.employee]);
      expect(await approvedWith(kept.bonus)).toEqual({});
      expect(await approvedWith(kept.first)).toEqual({});
    });

    it('two paychecks left that charged nothing between them do not cover their period: each says it', async () => {
      const three = async () => {
        const period = await newPeriod(...nextWeek(), 'weekly');
        const employee = await newEmployee('2025-01-06', { credit: '2000' });
        const number = `Q-${hired}`;
        const [first, second, third] = [
          await calculated(inputOf(period, employee, [salary(5000)])),
          await calculated(inputOf(period, employee, [salary(2000)], 'off_cycle')),
          await calculated(inputOf(period, employee, [salary(1000)], 'off_cycle')),
        ];
        return { period, employee, number, first: first.runId, second: second.runId, third: third.runId };
      };
      const gone = await three();
      await recalculated(gone.first, gone.period, [await newEmployee()]);
      expect(await approvedWith(gone.second)).toEqual({ [LOST]: [['period', gone.number]], imss_patronal_en_cero: [] });
      // Control: a lower SBC makes the first charge less than the others found, and it is all the period owes.
      const kept = await three();
      await query(`UPDATE employees SET sbc = 450 WHERE id = $1 AND tenant_id = $2`, [kept.employee, f.tenantId]);
      await recalculated(kept.first, kept.period, [kept.employee]);
      expect(await approvedWith(kept.second)).toEqual({});
      expect(await approvedWith(kept.third)).toEqual({});
    });

    it('a last day whose amounts another paycheck charged is not covered by one that only counts it among its days', async () => {
      // Charged to 30 September; corrected to 3 October, a second run charges October and the first, again, only September.
      const shared = async () => {
        const period = await newPeriod('2026-09-28', '2026-10-04', 'weekly');
        const employee = await newEmployee('2025-01-06', { left: '2026-09-30', sbc: '500' });
        const number = `Q-${hired}`;
        const a = await calculated(inputOf(period, employee, [salary(5000)]));
        await left(employee, '2026-10-03');
        const b = await calculated(inputOf(period, employee, [salary(2000)], 'off_cycle'));
        await recalculated(a.runId, period, [employee]);
        expect([await charged(a.runId), await charged(b.runId)]).toEqual([
          expect.objectContaining({ employer: '295.03' }), expect.objectContaining({ employer: '295.03' }),
        ]);
        const settle = async () => calculated(inputOf(await newPeriod('2026-10-05', '2026-10-11', 'weekly'), employee, [salary(3000)]));
        return { number, settle, withoutThem: async () => recalculated(b.runId, period, [await newEmployee()]) };
      };
      const gone = await shared();
      const settlement = await gone.settle();
      expect(settlement.notices).toEqual([expect.objectContaining({ last_day: 'paid' })]);
      await gone.withoutThem();
      expect((await gone.settle()).notices).toEqual([expect.objectContaining({ last_day: 'unpaid' })]);
      expect(await approvedWith(settlement.runId)).toEqual({ [LOST]: [['last_day', gone.number]], imss_patronal_en_cero: [] });
      const kept = await shared();
      expect(await approvedWith((await kept.settle()).runId)).toEqual({});
    });

    it('an excess taken off is not owed again: a settlement of a week charged before the termination was recorded', async () => {
      const charge = async (before: boolean) => {
        const [week, later] = [nextWeek(), nextWeek()];
        const [period, next] = [await newPeriod(...week, 'weekly'), await newPeriod(...later, 'weekly')];
        const employee = await newEmployee();
        const number = `Q-${hired}`;
        const first = before ? await calculated(inputOf(period, employee, [salary(5000)])) : null;
        const excess = await calculated(inputOf(next, employee, [salary(5000)]));
        await left(employee, week[1]);
        const settlement = await calculated(inputOf(next, employee, [salary(3000)], 'off_cycle'));
        expect(settlement.notices.map((n) => (n as { reason: string }).reason)).toEqual(['employment_ended', 'quota_days_overcharged']);
        return { period, next, number, first: first?.runId ?? '', excess: excess.runId, settlement: settlement.runId };
      };
      const corrected = await charge(true);
      await recalculated(corrected.excess, corrected.next, [await newEmployee()]);
      expect(await approvedWith(corrected.settlement)).toEqual({});
      expect(await approvedWith(corrected.excess)).toEqual({});
      // Its last day is what it leans on: gone, that is what is owed, and not the week after it.
      const lost = await charge(true);
      await recalculated(lost.excess, lost.next, [await newEmployee()]);
      await recalculated(lost.first, lost.period, [await newEmployee()]);
      expect(await approvedWith(lost.settlement)).toEqual({ [LOST]: [['last_day', lost.number]], imss_patronal_en_cero: [] });
      // Never charged, the excess of the week after does not stand for it.
      expect(await approvedWith((await charge(false)).settlement)).toEqual({ imss_patronal_en_cero: [] });
    });
  });

  it('a last day inside the period of a paycheck that did not charge it is owed: the settlement and its approval say so', async () => {
    const week: [string, string] = ['2026-09-28', '2026-10-04'];
    const settle = async (employee: string) => {
      const run = await calculated(inputOf(await newPeriod('2026-10-05', '2026-10-11', 'weekly'), employee, [salary(3000)]));
      const approved = await approvePayRun(run.runId, f.userId, scope());
      return { days: (await charged(run.runId)).quota_days, notices: run.notices, said: approved.hallazgos.map((h) => h.codigo) };
    };
    const late = await runsOf(week, '2026-09-30', null);
    await left(late.employee, '2026-10-03');
    const unpaid = await settle(late.employee);
    expect(unpaid.days).toMatchObject({ days: 0, last_day_charged: false });
    expect(unpaid.notices).toEqual([expect.objectContaining({ reason: 'employment_ended', terminated: '2026-10-03', last_day: 'unpaid' })]);
    expect(unpaid.said).toContain('imss_patronal_en_cero');

    // Control: the day was charged, by one run or by the second of the period.
    for (const covered of [await runsOf(week, '2026-10-03', null), await runsOf(week, '2026-09-30', '2026-10-03')]) {
      const paid = await settle(covered.employee);
      expect(paid.days).toMatchObject({ days: 0, last_day_charged: true });
      expect(paid.notices).toEqual([expect.objectContaining({ reason: 'employment_ended', last_day: 'paid' })]);
      expect(paid.said).not.toContain('imss_patronal_en_cero');
    }
  });

  it('a paycheck stored without its days charged the whole period, and one of another entity charged nothing here', async () => {
    const { ids, employee } = await runsOf(['2026-09-28', '2026-10-04'], '2026-10-04', null);
    expect((await charged(ids[0])).quota_days).toBeNull();
    const settled = async () => (await calculated(
      inputOf(await newPeriod('2026-10-05', '2026-10-11', 'weekly'), employee, [salary(3000)])
    )).notices[0];
    expect(await settled()).toMatchObject({ last_day: 'paid' });
    const sibling = await siblingEntity();
    await query(
      `UPDATE pay_schedules ps SET entity_id = $2 FROM pay_periods pp, pay_runs pr
        WHERE pp.pay_schedule_id = ps.id AND pr.pay_period_id = pp.id AND pr.id = $1`,
      [ids[0], sibling]
    );
    expect(await settled()).toMatchObject({ last_day: 'unpaid' });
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
