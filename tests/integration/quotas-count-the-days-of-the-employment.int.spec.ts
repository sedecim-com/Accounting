import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Decimal from 'decimal.js';
import { v4 as uuidv4 } from 'uuid';
import { query, withTenant, withTransaction } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { untilItWaits, whileUncommitted } from './helpers/interleave.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { approvePayRun, calculatePayRun, createPayRun, type PayRunInput } from '../../src/services/payroll/common/pay-run-service.js';
import { acumularPasivoPatronal, resplitStraddlingLiabilities } from '../../src/services/payroll/common/employer-liability-service.js';
import { draftPayRunEntry, postPayRunEntry } from '../../src/services/payroll/common/gl-posting-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { generateSuaFile } from '../../src/services/payroll/mx/sua-generator.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { Command } from 'commander';
import { payRunWarningText, registerPayRunCommand } from '../../src/cli/pay-run-command.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';
import { levantar, pedir, sesionDe } from './helpers/servidor.js';
import { findingText } from '../../src/i18n/payroll-finding-text.js';
import { hashDeCarga } from '../../src/services/idempotency/idempotency-store.js';
import { approveDraft, resolveReviewer } from '../../src/ai/draft-service.js';
import { resolveEntity } from '../../src/ai/context.js';

// What another person does meanwhile, run once: `act`, between two reads of one calculation, before the detail of the other
// paychecks is read; `checked`, between the check of an approval that no month was settled and what it writes.
const meanwhile = vi.hoisted((): { act: (() => Promise<void>) | null; checked: (() => Promise<void>) | null } => ({ act: null, checked: null }));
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
    refuseMoveOutOfSettledMonth: async (...args: Parameters<typeof real.refuseMoveOutOfSettledMonth>) => {
      await real.refuseMoveOutOfSettledMonth(...args);
      const act = meanwhile.checked;
      meanwhile.checked = null;
      if (act) await act();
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
       VALUES ($1, $2, $3, $4, $5, $6, EXTRACT(YEAR FROM $6::date), 'draft')`,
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

  const nssOf = (n: number) => String(n).padStart(11, '70000000000');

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
    // The one January of this spec is that of 2027, of a week that begins in December.
    const { content } = await generateSuaFile(f.tenantId, f.entityId, month === 1 ? 2027 : 2026, month, { record: false });
    const line = content.split('\r\n').find((l) => l.startsWith(nss)) ?? '';
    const cents = (from: number) => (Number(line.slice(from, from + 10)) / 100).toFixed(2);
    return { days: Number(line.slice(131, 133)), employer: cents(133), worker: cents(143), housing: cents(153), credit: cents(163) };
  };

  /** The two columns of days of the worker in the month's quota sheet: worked, and on a certified leave. */
  const workedAndLeave = async (month: number, nss: string): Promise<number[]> => {
    const { content } = await generateSuaFile(f.tenantId, f.entityId, 2026, month, { record: false });
    const line = content.split('\r\n').find((l) => l.startsWith(nss)) ?? '';
    return [Number(line.slice(131, 133)), Number(line.slice(173, 175))];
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

  /** What the query of `catalog-info.yaml` lists of this tenant before a revert. */
  async function listedBeforeARevert() {
    const lines = readFileSync(resolve(process.cwd(), 'catalog-info.yaml'), 'utf8').split('\n').map((l) => l.trim().replace(/^#\s*/, ''));
    const from = lines.findIndex((l) => l.startsWith('SELECT ps.entity_id, pr.id AS run'));
    const sql = lines.slice(from, lines.findIndex((l, i) => i >= from && l.endsWith(';')) + 1).join('\n').replace(';', '');
    return (await query<{ status: string; run: string; period_start: string; days_charged: number; days_of_period: number; by_month: boolean }>(
      sql.replace("'<tenant uuid>'", '$1'), [f.tenantId]
    )).rows;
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

  /** `f` becomes a new tenant whose entity can calculate, approve and generate its sheet. */
  async function newTenant(name: string): Promise<void> {
    f = await crearInquilino(name);
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await query(
      `UPDATE legal_entities SET tax_id = 'EKU9003173C9', tax_regime = '601', tax_postal_code = '42501',
              imss_registro_patronal = 'B5510768100' WHERE id = $1 AND tenant_id = $2`,
      [f.entityId, f.tenantId]
    );
    await loadClassOneRiskPremium(f.tenantId, f.entityId);
  }

  beforeAll(async () => {
    await newTenant('MNE-001-1434 · quota days');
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

  it('the query to read before a revert lists a period of one month too, of this tenant alone, and its days are those of the sheet', async () => {
    const outside = f;
    await newTenant('MNE-001-1434 · before a revert');
    try {
      const april = await newPeriod('2026-04-01', '2026-04-15');
      const { runId } = await calculated(inputOf(april, await newEmployee('2026-04-10', { sbc: '500' }), [salary(5000)]));
      const nss = nssOf(hired);
      await approvePayRun(runId, f.userId, scope());
      // Control: with every day of the period there is nothing the earlier code would read otherwise.
      const whole = await calculated(inputOf(await newPeriod('2026-04-16', '2026-04-30'), await newEmployee('2025-01-06', { sbc: '500' }), [salary(5000)]));
      await approvePayRun(whole.runId, f.userId, scope());
      expect(await listedBeforeARevert()).toEqual([expect.objectContaining({
        run: runId, status: 'approved', period_start: '2026-04-01', period_end: '2026-04-15', days_charged: 6, days_of_period: 15, by_month: false,
      })]);
      // From the 10th to the 15th, by hand: six days of 98.34276 and of 25.00.
      expect(await sheetLine(4, nss)).toMatchObject({ days: 6, employer: '590.06', housing: '150.00' });
    } finally { f = outside; }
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
      // One day of September, or three: the notice counts who was charged, never the days of the period the month has.
      for (const hire of ['2026-09-30', '2025-01-06']) {
        const { runId } = await calculated(inputOf(await newPeriod(...week, 'weekly'), await newEmployee(hire), [salary(5000)]));
        const said = (await approvePayRun(runId, f.userId, scope())).hallazgos.find((h) => h.codigo === 'share_in_already_settled_month')!;
        expect(said.mensaje).toMatchObject({ key: 'payroll.finding.share_in_already_settled_month', params: { adding: 1, moving: 0 } });
        expect(findingText(said, 'es')).toMatch(/^La corrida cobra a 1 trabajador\(es\) cuotas del mes que inicia el 2026-09-01, /);
        expect(findingText(said, 'en')).toMatch(/^The run charges 1 worker\(s\) quotas of the month starting 2026-09-01, /);
      }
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

  describe('a month whose quotas an approved run charged in another month', () => {
    const LOST = 'quotas_no_paycheck_charges';
    const zero = { days: 0, employer: '0.00', worker: '0.00', housing: '0.00', credit: '0.00' };
    const nothing = { liability: { imss: '0.00', housing: '0.00' }, sheet: zero };
    interface Case { sbc?: string; credit?: string; daily?: string; week?: [string, string]; first?: string; later?: string; leave?: Line }
    /** Someone paid `daily` a day by contract, the minimum wage, pays no quota: the employer does (LSS art. 36). */
    const worker = async (c: Case, last: string) => {
      const id = await newEmployee('2025-01-06', { left: last, sbc: c.sbc ?? '500', credit: c.credit });
      if (c.daily) await query(`UPDATE employees SET annual_salary = $3::numeric * 365 WHERE id = $1 AND tenant_id = $2`, [id, f.tenantId, c.daily]);
      return { id, nss: nssOf(hired), number: `Q-${hired}` };
    };
    const settle = async (employee: string, week: [string, string] = ['2026-10-05', '2026-10-11']) =>
      calculated(inputOf(await newPeriod(...week, 'weekly'), employee, [salary(3000)]));
    /** The findings of an approval that are of this worker or of the run: other runs of the week may lack theirs. */
    const saidOf = async (runId: string, number: string) => Object.fromEntries(Object.entries(await approvedWith(runId)).flatMap(([code, rows]) => {
      const own = rows.filter(([, employee]) => employee === number).map(([on]) => on);
      return code === LOST && own.length === 0 ? [] : [[code, own]];
    }));
    const reasons = (notices: unknown[]) => notices.map((n) => (n as { reason: string }).reason);

    /**
     * A charges to the end of the first month; the termination is corrected into the next one and B charges the rest;
     * it is put back and A, not approved, is calculated again. `once` is the run of someone who left on that first date.
     */
    async function putBack(c: Case = {}, approveB = true) {
      const { week = ['2026-09-28', '2026-10-04'], first = '2026-09-30', later = '2026-10-03' } = c;
      const pay = [salary(5000), ...(c.leave ? [c.leave] : [])];
      const single = await worker(c, first);
      const once = await calculated(inputOf(await newPeriod(...week, 'weekly'), single.id, pay));
      await approvePayRun(once.runId, f.userId, scope());
      const period = await newPeriod(...week, 'weekly');
      const who = await worker(c, first);
      const a = await calculated(inputOf(period, who.id, pay));
      await left(who.id, later);
      const b = await calculated(inputOf(period, who.id, [salary(2000)], 'off_cycle'));
      if (approveB) expect(await saidOf(b.runId, who.number)).toEqual({});
      const ofB = await charged(b.runId);
      await left(who.id, first);
      const again = await recalculated(a.runId, period, [who.id], pay);
      return { ...who, period, pay, a: a.runId, b: b.runId, ofB, again, once: once.runId, onceNss: single.nss };
    }

    it.each<[string, Case, number?]>([
      ['SBC 500, no credit', {}],
      ['with an INFONAVIT credit', { credit: '2000' }],
      ['of a minimum-wage earner, whose quota the employer pays', { sbc: '330.57', daily: '315.04' }],
      ['with a certified leave across the two months', { credit: '2000', leave: { ...leaveOfTwoDays, disability_from: '2026-09-30' } }],
      ['across the end of the year', { credit: '2000', week: ['2026-12-28', '2027-01-03'], first: '2026-12-31', later: '2027-01-02' }],
      ['to the cent', { sbc: '524.65' }],
      ['when the second run charged a day more', { later: '2026-10-04' }, 1],
    ])('each month gives what one run to that date gives, and the approved run is as it was: %s', async (_name, c, days = 0) => {
      const months = c.week ? [12, 1] : [9, 10];
      const r = await putBack(c);
      expect(await charged(r.b)).toEqual(r.ofB);
      expect(await saidOf(r.a, r.number)).toEqual({});
      const [one, both] = [await byMonth([r.once], r.onceNss, months), await byMonth([r.a, r.b], r.nss, months)];
      expect(one[1]).toEqual({ month: months[1], ...nothing });
      expect(both[0]).toEqual(one[0]);
      // What the two charged beyond the single run, a day or the cent of six days rounded at once, no month lacks: it stays in October.
      const [once, ofA] = [await charged(r.once), await charged(r.a)];
      const excess = (column: string) => new Decimal(ofA[column]).plus(r.ofB[column]).minus(once[column]).toFixed(2);
      expect(both[1]).toEqual({
        month: months[1], liability: { imss: excess('employer'), housing: excess('housing') },
        sheet: { days, employer: excess('employer'), worker: excess('worker'), housing: excess('housing'), credit: excess('credit') },
      });
      if (days === 0) for (const column of ['employer', 'worker', 'housing', 'credit']) expect(Number(excess(column))).toBeLessThanOrEqual(0.01);
      if (c.leave) expect(await workedAndLeave(9, r.nss)).toEqual([2, 1]);
      expect(reasons(r.again)).toContain('quota_month_moved');
      expect(reasons(r.again)).not.toContain('quota_month_not_charged');
      const settlement = await settle(r.id, c.week ? ['2027-01-04', '2027-01-10'] : undefined);
      expect(settlement.notices).toEqual([expect.objectContaining({ last_day: 'paid' })]);
      expect(await saidOf(settlement.runId, r.number)).toEqual({});
    });

    /** A day of October stays charged beyond what one run to 30 September charges; which columns it is in, and its IMSS. */
    it.each<[string, { first?: [string, number]; ofB?: [string, number]; again?: [string, number]; after?: [string, number] }, { september: number[]; october: number[]; employer: string; worker: string }]>([
      ['a leave of 4 October stated by the correction', { again: ['2026-10-04', 1] }, { september: [3, 0], october: [1, 0], employer: '98.34', worker: '12.47' }],
      ['a leave of 1 October stated by the correction', { again: ['2026-10-01', 1] }, { september: [3, 0], october: [1, 0], employer: '98.34', worker: '12.47' }],
      ['a leave stated by a run after the correction', { after: ['2026-10-01', 4] }, { september: [3, 0], october: [1, 0], employer: '98.34', worker: '12.47' }],
      // The run that charged October knew it: that day was charged as one on leave, retirement and INFONAVIT alone.
      ['a leave of 1 October stated by the run that charged it', { ofB: ['2026-10-01', 1] }, { september: [3, 0], october: [0, 1], employer: '10.00', worker: '0.00' }],
      // Two quoted days and one on leave are moved, and what stays is a quoted day.
      ['a leave across the two months stated by every run', { first: ['2026-09-30', 2], ofB: ['2026-09-30', 2], again: ['2026-09-30', 2] }, { september: [2, 1], october: [1, 0], employer: '98.33', worker: '12.48' }],
      // September had been charged whole before anyone stated it: the second run charged a quoted day less, and what stays is the day on leave.
      ['a leave across the two months stated from the second run on', { ofB: ['2026-09-30', 2], again: ['2026-09-30', 2] }, { september: [2, 1], october: [0, 1], employer: '9.99', worker: '0.01' }],
    ])('what stays charged of the month moved is a day worked or on leave as it was charged: %s', async (_name, { first, ofB, again, after }, expected) => {
      const leaveOf = (l?: [string, number]): Line[] => (l ? [{ ...leaveOfTwoDays, disability_from: l[0], days: l[1] }] : []);
      const period = await newPeriod('2026-09-28', '2026-10-04', 'weekly');
      const who = await worker({}, '2026-09-30');
      const a = await calculated(inputOf(period, who.id, [salary(5000), ...leaveOf(first)]));
      await left(who.id, '2026-10-04');
      const b = await calculated(inputOf(period, who.id, [salary(2000), ...leaveOf(ofB)], 'off_cycle'));
      await approvePayRun(b.runId, f.userId, scope());
      await left(who.id, '2026-09-30');
      await recalculated(a.runId, period, [who.id], [salary(5000), ...leaveOf(again)]);
      await approvePayRun(a.runId, f.userId, scope());
      if (after) await approvePayRun((await calculated(inputOf(period, who.id, [salary(1000), ...leaveOf(after)], 'off_cycle'))).runId, f.userId, scope());
      expect(await workedAndLeave(9, who.nss)).toEqual(expected.september);
      expect(await workedAndLeave(10, who.nss)).toEqual(expected.october);
      expect(await sheetLine(10, who.nss)).toMatchObject({ employer: expected.employer, worker: expected.worker, housing: '25.00' });
    });

    it('the worker is the same however the file writes the UUID: in capitals, October is moved to September too', async () => {
      const period = await newPeriod('2026-09-28', '2026-10-04', 'weekly');
      const who = await worker({}, '2026-09-30');
      const typed = who.id.toUpperCase();
      const a = await calculated(inputOf(period, typed, [salary(5000)]));
      await left(who.id, '2026-10-03');
      await approvePayRun((await calculated(inputOf(period, typed, [salary(2000)], 'off_cycle'))).runId, f.userId, scope());
      expect(await workedAndLeave(10, who.nss)).toEqual([3, 0]);
      await left(who.id, '2026-09-30');
      expect(reasons(await recalculated(a.runId, period, [typed]))).toEqual(['employment_ended', 'quota_month_moved']);
      await approvePayRun(a.runId, f.userId, scope());
      expect(await sheetLine(9, who.nss)).toMatchObject({ days: 3, housing: '75.00' });
      expect(await sheetLine(10, who.nss)).toEqual(zero);
    });

    it('not taken from a run nobody approved: the month is said to lack its quotas, by the run and by every approval, until that run is calculated again', async () => {
      const r = await putBack({ credit: '2000' }, false);
      const amounts = { amount_employee: '37.40', amount_employer: '295.03', amount_infonavit: '75.00', amount_credit: '197.46' };
      expect(r.again).toContainEqual({ reason: 'quota_month_not_charged', employee: r.number, month: '2026-09', charged_in: '2026-10', because: 'not_approved', ...amounts });
      const text = payRunWarningText(r.again.find((n) => (n as { reason: string }).reason === 'quota_month_not_charged')!);
      for (const said of ['2026-09', '295.03', 'calculate that run again']) expect(text).toContain(said);
      expect((await charged(r.a)).quota_days).toEqual({ start: '2026-09-28', end: '2026-09-30', days: 3 });
      const settlement = await settle(r.id);
      expect(settlement.notices).toEqual([expect.objectContaining({ last_day: 'unpaid' })]);
      expect(await saidOf(r.a, r.number)).toEqual({ [LOST]: ['period'], imss_patronal_en_cero: [] });
      // B follows the date that rules now, and between the two they charge what one run does.
      await recalculated(r.b, r.period, [r.id], [salary(2000)]);
      expect(await saidOf(r.b, r.number)).toEqual({});
      expect(await byMonth([r.a, r.b], r.nss, [9, 10])).toEqual(await byMonth([r.once], r.onceNss, [9, 10]));
      expect((await settle(r.id)).notices).toEqual([expect.objectContaining({ last_day: 'paid' })]);
    });

    const remit = async (runId: string) => {
      const { rowCount } = await query(
        `UPDATE employer_tax_liabilities SET status = 'deposited', deposited_at = NOW() WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type <> 'isn'`,
        [f.tenantId, runId]
      );
      expect(rowCount).toBe(2);
    };
    const reopen = (runId: string) => query(
      `UPDATE employer_tax_liabilities SET status = 'pending', deposited_at = NULL WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type <> 'isn'`,
      [f.tenantId, runId]
    );

    it('not taken from a month already remitted: nothing is moved, and the run, its approval and the settlement say what September lacks', async () => {
      const r = await putBack();
      const before = await query(`SELECT * FROM employer_tax_liabilities WHERE tenant_id = $1 AND pay_run_id = $2 ORDER BY id`, [f.tenantId, r.b]);
      expect(before.rows.length).toBeGreaterThan(0);
      // Remitted between the calculation and the approval: refused, and nothing is written.
      await remit(r.b);
      try {
        await expect(approvePayRun(r.a, f.userId, scope())).rejects.toMatchObject({ messageKey: { key: 'payrun.approve.month_settled_meanwhile', params: { months: '2026-10' } } });
        expect(await liability(r.a, 'imss_employer')).toEqual([]);
        const again = await recalculated(r.a, r.period, [r.id], r.pay);
        expect(again).toContainEqual(expect.objectContaining({
          reason: 'quota_month_not_charged', month: '2026-09', charged_in: '2026-10', because: 'settled', amount_employer: '295.03', amount_infonavit: '75.00', amount_credit: '0.00',
        }));
        expect(await approvedWith(r.a)).toMatchObject({ [LOST]: expect.arrayContaining([['period', r.number]]) });
        expect(await liability(r.a, 'imss_employer')).toEqual([]);
        expect(await liability(r.b, 'imss_employer')).toEqual([{ period: '2026-10', amount: '295.03' }]);
        const settlement = await settle(r.id);
        expect(settlement.notices).toEqual([expect.objectContaining({ last_day: 'unpaid' })]);
        const said = (await approvePayRun(settlement.runId, f.userId, scope())).hallazgos;
        expect(said.map((h) => h.codigo)).toContain('imss_patronal_en_cero');
      } finally {
        await reopen(r.b);
      }
    });

    describe('a move of a run nobody approved yet, and another run of the period calculated after it', () => {
      const moveUndone = 'payrun.approve.months_charged_meanwhile';
      const halves = [9, 10].map((month) => ({ month, liability: { imss: '295.03', housing: '75.00' }, sheet: half }));
      const refused = (runId: string, by: string, number: string) => expect(approvePayRun(runId, f.userId, scope())).rejects.toMatchObject({
        messageKey: { key: moveUndone, params: { id: runId, runs: by, employees: number } },
      });
      /** B charged October and is approved; A moves it to September and is not; the date goes to 3 October and C is calculated. */
      const three = async () => {
        const r = await putBack({ credit: '2000' });
        expect(reasons(r.again)).toContain('quota_month_moved');
        await left(r.id, '2026-10-03');
        const c = await calculated(inputOf(r.period, r.id, [salary(1000)], 'off_cycle'));
        const both = () => byMonth([r.a, r.b, c.runId], r.nss, [9, 10]);
        return { ...r, c: c.runId, both, again: async (runId: string) => recalculated(runId, r.period, [r.id], [salary(1000)]) };
      };

      it('the later one approved first: it charges the month nobody was charged, and the move is refused until it is calculated again', async () => {
        const r = await three();
        expect((await byMonth([r.b], r.nss, [9, 10])).map((m) => m.sheet)).toEqual([zero, half]);
        expect(await saidOf(r.c, r.number)).toEqual({});
        expect(await r.both()).toEqual(halves);
        await refused(r.a, r.c, r.number);
        expect(await r.both()).toEqual(halves);
        expect(reasons(await r.again(r.a))).toEqual(['employment_ended']);
        expect(await saidOf(r.a, r.number)).toEqual({});
        expect(await r.both()).toEqual(halves);
      });

      it('the move approved first: September has its days and October none, and the later one is refused until it is calculated again', async () => {
        const r = await three();
        // What C charges is of September too: until it is calculated again nobody charges October, and the approval says so of the two approved.
        expect(await saidOf(r.a, r.number)).toEqual({ [LOST]: ['period', 'period'], imss_patronal_en_cero: [] });
        const moved = [{ month: 9, liability: { imss: '295.03', housing: '75.00' }, sheet: half }, { month: 10, ...nothing }];
        expect(await r.both()).toEqual(moved);
        await refused(r.c, r.a, r.number);
        expect(await r.both()).toEqual(moved);
        await r.again(r.c);
        expect(await saidOf(r.c, r.number)).toEqual({});
        expect(await r.both()).toEqual(halves);
      });

      it('the two approved at once: one waits for the other and is refused, never both', async () => {
        const r = await three();
        let other: ReturnType<typeof untilItWaits> | null = null;
        meanwhile.checked = async () => { other = untilItWaits(() => approvePayRun(r.a, f.userId, scope())); await other; };
        await approvePayRun(r.c, f.userId, scope());
        const { waited, ended } = await other!;
        expect(await ended).toMatchObject({ status: 'rejected', reason: { messageKey: { key: moveUndone } } });
        expect(waited).toBe(true);
        expect(await r.both()).toEqual(halves);
      });

      it('a bonus calculated once the later one is approved does not count the move, which is refused by then: it moves nothing back', async () => {
        const r = await three();
        expect(await saidOf(r.c, r.number)).toEqual({});
        const bonus = await calculated(inputOf(r.period, r.id, [salary(500)], 'off_cycle'));
        expect(reasons(bonus.notices)).toEqual(['employment_ended']);
        expect(await saidOf(bonus.runId, r.number)).toEqual({});
        expect(await byMonth([r.a, r.b, r.c, bonus.runId], r.nss, [9, 10])).toEqual(halves);
      });

      it.each<[string, 'move' | 'bonus']>([['the move first', 'move'], ['the bonus first', 'bonus']])(
        'control: a bonus of the same date charges and moves nothing, so both are approved in any order, %s', async (_name, first) => {
          const r = await putBack({ credit: '2000' });
          const bonus = await calculated(inputOf(r.period, r.id, [salary(500)], 'off_cycle'));
          expect(reasons(bonus.notices)).toEqual(['employment_ended']);
          for (const id of first === 'move' ? [r.a, bonus.runId] : [bonus.runId, r.a]) expect(await saidOf(id, r.number)).toEqual({});
          expect(await byMonth([r.a, r.b, bonus.runId], r.nss, [9, 10])).toEqual(await byMonth([r.once], r.onceNss, [9, 10]));
        }
      );

      it('a settlement of the week after reads what is charged with the move and without it: covered in both', async () => {
        const r = await three();
        const settlement = await settle(r.id);
        expect(settlement.notices).toEqual([expect.objectContaining({ last_day: 'paid' })]);
        expect(await saidOf(r.c, r.number)).toEqual({});
        expect(await saidOf(settlement.runId, r.number)).toEqual({});
      });
    });

    // A run is approved whole: what refuses it for one worker refuses the moves of all of them.
    describe('a run that moves the quotas of two workers, and another run approved for one of them', () => {
      const [first, last] = ['2026-09-30', '2026-10-03'];
      /** B charged October for both and is approved; A moves it to September for both, and is not. */
      const two = async () => {
        const period = await newPeriod('2026-09-28', '2026-10-04', 'weekly');
        const [one, other] = [await worker({}, first), await worker({}, first)];
        const both = [one.id, other.id];
        const run = async (employees: string[], amount: number, type?: string) => {
          const input = inputOf(period, employees[0], [salary(amount)], type);
          input.employee_inputs = employees.map((employee_id) => ({ employee_id, earnings: [salary(amount)] as never, deductions: [] }));
          return calculated(input);
        };
        const a = await run(both, 5000);
        for (const id of both) await left(id, last);
        const b = await run(both, 2000, 'off_cycle');
        await approvePayRun(b.runId, f.userId, scope());
        for (const id of both) await left(id, first);
        const again = () => recalculated(a.runId, period, both);
        expect(reasons(await again()).filter((x) => x === 'quota_month_moved')).toHaveLength(2);
        const chargeOther = async () => {
          await left(other.id, last);
          const c = await run([other.id], 1000, 'off_cycle');
          await approvePayRun(c.runId, f.userId, scope());
          return c.runId;
        };
        const bonus = () => run([one.id], 500, 'off_cycle');
        return { one, other, a: a.runId, b: b.runId, again, chargeOther, bonus };
      };
      const codes = async (runId: string) => (await approvePayRun(runId, f.userId, scope(), { dryRun: true })).hallazgos.map((h) => h.codigo);
      const lastDay = (run: { notices: unknown[] }) => (run.notices[0] as { last_day: string }).last_day;

      it('the settlement of the other worker is not covered by the move, from its calculation and at its approval, until the run is calculated again', async () => {
        const r = await two();
        const before = await settle(r.one.id);
        // Control: nobody stands in the way of A yet.
        expect([lastDay(before), await codes(before.runId)]).toEqual(['paid', []]);
        const c = await r.chargeOther();
        await expect(approvePayRun(r.a, f.userId, scope())).rejects.toMatchObject({
          messageKey: { key: 'payrun.approve.months_charged_meanwhile', params: { id: r.a, runs: c, employees: r.other.number } },
        });
        expect((await sheetLine(9, r.one.nss)).days).toBe(0);
        const after = await settle(r.one.id);
        expect(lastDay(after)).toBe('unpaid');
        expect(await codes(before.runId)).toEqual(['imss_patronal_en_cero', LOST]);
        expect(await codes(after.runId)).toEqual(['imss_patronal_en_cero']);
        // Calculated again, A moves only the quotas of the first one, and can be approved: the last day is charged.
        expect(reasons(await r.again()).filter((x) => x === 'quota_month_moved')).toHaveLength(1);
        expect(lastDay(await settle(r.one.id))).toBe('paid');
        await approvePayRun(r.a, f.userId, scope());
        expect(await codes(after.runId)).toEqual([]);
        expect([await sheetLine(9, r.one.nss), await sheetLine(10, r.one.nss)]).toEqual([{ ...half, credit: '0.00' }, zero]);
        expect([await sheetLine(9, r.other.nss), await sheetLine(10, r.other.nss)]).toEqual([{ ...half, credit: '0.00' }, { ...half, credit: '0.00' }]);
      });

      it('a bonus of that week reads October as nobody moved it, and moves it itself', async () => {
        const r = await two();
        await r.chargeOther();
        const bonus = await r.bonus();
        expect(reasons(bonus.notices)).toContain('quota_month_moved');
        await approvePayRun(bonus.runId, f.userId, scope());
        expect([(await sheetLine(9, r.one.nss)).days, (await sheetLine(10, r.one.nss)).days]).toEqual([3, 0]);
      });
    });

    describe('the month quotas are taken from is remitted while the run that takes them is approved', () => {
      /** Whoever remits October: locks its pending rows, reads them again and pays what they add up to, by tax. */
      const remitOctober = (rowsOf: string, params: readonly unknown[]) => withTransaction(async (client) => {
        const pending = `tenant_id = $1 AND ${rowsOf} AND tax_type IN ('imss_employer', 'infonavit_employer')
                         AND to_char(period_end, 'YYYY-MM') = '2026-10' AND status = 'pending'`;
        await client.query(`SELECT id FROM employer_tax_liabilities WHERE ${pending} ORDER BY id FOR UPDATE`, [f.tenantId, ...params]);
        const { rows } = await client.query<{ tax_type: string; paid: string }>(
          `SELECT tax_type, SUM(amount)::numeric(14,2)::text AS paid FROM employer_tax_liabilities WHERE ${pending} GROUP BY tax_type`, [f.tenantId, ...params]
        );
        await client.query(`UPDATE employer_tax_liabilities SET status = 'deposited', deposited_at = NOW() WHERE ${pending}`, [f.tenantId, ...params]);
        return Object.fromEntries(rows.map((x) => [x.tax_type, x.paid]));
      });
      const ofRuns = (...runIds: string[]) => ['pay_run_id = ANY($2::uuid[])', [runIds]] as const;

      it('the remittance first: the approval waits for it, is refused and moves nothing', async () => {
        const r = await putBack();
        try {
          const { waited, outcome } = await whileUncommitted(
            (client) => client.query(
              `UPDATE employer_tax_liabilities SET status = 'deposited', deposited_at = NOW() WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type <> 'isn'`,
              [f.tenantId, r.b]
            ),
            () => approvePayRun(r.a, f.userId, scope())
          );
          expect(outcome).toMatchObject({ status: 'rejected', reason: { messageKey: { key: 'payrun.approve.month_settled_meanwhile', params: { months: '2026-10' } } } });
          expect(waited).toBe(true);
          expect(await liability(r.a, 'infonavit_employer')).toEqual([]);
          expect(await liability(r.b, 'infonavit_employer')).toEqual([{ period: '2026-10', amount: '75.00' }]);
        } finally {
          await reopen(r.b);
        }
      });

      it('the approval first: the remittance waits for it, and pays what October has left', async () => {
        const r = await putBack();
        let remittance: ReturnType<typeof untilItWaits<Record<string, string>>> | null = null;
        meanwhile.checked = async () => { remittance = untilItWaits(() => remitOctober(...ofRuns(r.a, r.b))); await remittance; };
        try {
          await approvePayRun(r.a, f.userId, scope());
          const { waited, ended } = await remittance!;
          expect(await ended).toEqual({ status: 'fulfilled', value: { imss_employer: '0.00', infonavit_employer: '0.00' } });
          expect(waited).toBe(true);
          expect(await byMonth([r.a, r.b], r.nss, [9, 10])).toEqual(await byMonth([r.once], r.onceNss, [9, 10]));
        } finally {
          await reopen(r.a);
          await reopen(r.b);
        }
      });

      describe('provisioned by month', () => {
        const key = 'provision_cuotas_patronales';
        const provisioned = (value: string) => query(
          `UPDATE policy_decisions SET status = 'resolved', resolved_value = $4 WHERE tenant_id = $1 AND entity_id = $2 AND key = $3`,
          [f.tenantId, f.entityId, key, value]
        );
        const october = async () => Object.fromEntries((await query<{ tax_type: string; amount: string }>(
          `SELECT tax_type, amount::numeric(14,2)::text AS amount FROM employer_tax_liabilities
            WHERE tenant_id = $1 AND pay_run_id IS NULL AND to_char(period_end, 'YYYY-MM') = '2026-10'`, [f.tenantId]
        )).rows.map((x) => [x.tax_type, x.amount]));
        const less = (of: Record<string, string>, imss: string, housing: string) => ({
          imss_employer: new Decimal(of.imss_employer).minus(imss).toFixed(2), infonavit_employer: new Decimal(of.infonavit_employer).minus(housing).toFixed(2),
        });
        // The other cases read the liability by run, and the row of the month absorbs it: these have a tenant of their own.
        let byRunTenant: Fixture;
        beforeAll(async () => {
          byRunTenant = f;
          await newTenant('MNE-001-1434 · by month');
          await provisioned('mensual_al_cierre');
        }, 120_000);
        afterAll(() => { f = byRunTenant; });

        it('the row of the month: remitted first, the approval is refused; approved first, the remittance pays the row as it is left', async () => {
          const r = await putBack();
          const before = await october();
          const whole = ['pay_run_id IS NULL', []] as const;
          const one = await whileUncommitted(
            (client) => client.query(
              `UPDATE employer_tax_liabilities SET status = 'deposited', deposited_at = NOW()
                WHERE tenant_id = $1 AND pay_run_id IS NULL AND to_char(period_end, 'YYYY-MM') = '2026-10'`, [f.tenantId]
            ),
            () => approvePayRun(r.a, f.userId, scope())
          );
          await query(`UPDATE employer_tax_liabilities SET status = 'pending', deposited_at = NULL WHERE tenant_id = $1 AND pay_run_id IS NULL`, [f.tenantId]);
          expect(one.outcome).toMatchObject({ status: 'rejected', reason: { messageKey: { key: 'payrun.approve.month_settled_meanwhile' } } });
          expect(await october()).toEqual(before);
          let remittance: ReturnType<typeof untilItWaits<Record<string, string>>> | null = null;
          meanwhile.checked = async () => { remittance = untilItWaits(() => remitOctober(...whole)); await remittance; };
          await approvePayRun(r.a, f.userId, scope());
          const { waited, ended } = await remittance!;
          expect(await ended).toEqual({ status: 'fulfilled', value: less(before, '295.03', '75.00') });
          expect(waited).toBe(true);
          await query(`UPDATE employer_tax_liabilities SET status = 'pending', deposited_at = NULL WHERE tenant_id = $1 AND pay_run_id IS NULL`, [f.tenantId]);
        });

        it('two runs accrued at once: the row of the month holds the quotas of both', async () => {
          const before = await october();
          const ready = async () => {
            const { runId } = await calculated(inputOf(await newPeriod('2026-10-12', '2026-10-18', 'weekly'), await newEmployee('2025-01-06', { sbc: '500' }), [salary(5000)]));
            await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);
            return { tenantId: f.tenantId, payRunId: runId };
          };
          const one = await ready();
          await query(`UPDATE pay_runs SET status = 'calculated' WHERE id = $1`, [one.payRunId]);
          const two = await ready();
          const { waited, outcome } = await whileUncommitted(
            async (client) => {
              await client.query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1`, [one.payRunId]);
              await acumularPasivoPatronal(one, client);
            },
            () => acumularPasivoPatronal(two)
          );
          expect([waited, outcome.status]).toEqual([true, 'fulfilled']);
          // Seven days each: 688.40 of the employer's IMSS and 175.00 of INFONAVIT.
          expect(await october()).toEqual(less(before, '-1376.80', '-350.00'));
        });
      });
    });

    it('the finding of an approval names the month, the amounts and what to do, in both languages', async () => {
      const r = await putBack({ credit: '2000' }, false);
      const findings = (await approvePayRun(r.a, f.userId, scope())).hallazgos;
      const found = findings.find((h) => h.codigo === LOST)!;
      const own = { ...found, lists: { rows: found.lists!.rows.filter((x) => x.params?.employee === r.number) } };
      expect(findingText(own, 'en')).toContain(`2026-09 lacks 37.40 of the worker's IMSS, 295.03 of the employer's, 75.00 of INFONAVIT and 197.46 of its credit`);
      expect(findingText(own, 'es')).toContain('a 2026-09 le faltan 37.40 de IMSS del trabajador, 295.03 de IMSS del patrón, 75.00 de INFONAVIT y 197.46 de su crédito');
    });

    it('a month whose sheet was already generated is moved, and the approval says the sheet still counts it', async () => {
      const r = await putBack();
      await generateSuaFile(f.tenantId, f.entityId, 2026, 10);
      try {
        const said = (await approvePayRun(r.a, f.userId, scope())).hallazgos.filter((h) => h.codigo === 'share_in_already_settled_month');
        expect(said.map((h) => (h.mensaje as { key: string }).key)).toEqual(['payroll.finding.share_in_already_settled_month.moved_out']);
        expect(findingText(said[0], 'en')).toContain('2026-10-01');
      } finally {
        await query(`DELETE FROM tax_form_filings WHERE tenant_id = $1 AND form_type = 'sua'`, [f.tenantId]);
      }
    });

    it('a later run of the period reads the months that were moved: corrected again to 3 October, it charges October', async () => {
      const r = await putBack({ credit: '2000' });
      expect(await saidOf(r.a, r.number)).toEqual({});
      const bonus = await calculated(inputOf(r.period, r.id, [salary(500)], 'off_cycle'));
      expect(await charged(bonus.runId)).toMatchObject({ worker: '0.00', employer: '0.00', quota_days: { start: '2026-09-28', end: '2026-09-30', days: 3 } });
      expect((await charged(bonus.runId)).quota_days).not.toHaveProperty('months');
      await left(r.id, '2026-10-03');
      const last = await calculated(inputOf(r.period, r.id, [salary(1000)], 'off_cycle'));
      expect(reasons(last.notices)).toEqual(['employment_ended']);
      for (const id of [last.runId, bonus.runId]) expect(await saidOf(id, r.number)).toEqual({});
      const once = await runsOf(['2026-09-28', '2026-10-04'], '2026-10-03', null);
      expect(await byMonth([r.a, r.b, last.runId, bonus.runId], r.nss, [9, 10])).toEqual(await byMonth(once.ids, once.nss, [9, 10]));
    });

    it('in the other order: October charged and approved first for a wrong hire date, and the run of September calculated after it', async () => {
      const period = await newPeriod('2026-09-28', '2026-10-04', 'weekly');
      const employee = await newEmployee('2026-10-01', { sbc: '500', credit: '2000' });
      const [nss, number] = [nssOf(hired), `Q-${hired}`];
      const october = await calculated(inputOf(period, employee, [salary(5000)]));
      await approvePayRun(october.runId, f.userId, scope());
      await query(`UPDATE employees SET hire_date = '2025-01-06' WHERE id = $1 AND tenant_id = $2`, [employee, f.tenantId]);
      await left(employee, '2026-09-30');
      const september = await calculated(inputOf(period, employee, [salary(2000)], 'off_cycle'));
      // Four days of October were charged and three of September are owed: one stays in October, and the run says that excess.
      expect(reasons(september.notices)).toEqual(['employment_ended', 'quota_days_overcharged', 'quota_month_moved']);
      expect(await saidOf(september.runId, number)).toEqual({});
      expect(await sheetLine(9, nss)).toEqual({ days: 3, employer: '295.03', worker: '37.40', housing: '75.00', credit: '197.46' });
      expect(await sheetLine(10, nss)).toMatchObject({ days: 1, housing: '25.00' });
    });

    it('two workers of one run: each keeps its own months, and provisioned by month the rows of the two months follow', async () => {
      const key = 'provision_cuotas_patronales';
      // Another case may have resolved it already, and `resolvePolicy` only takes pending decisions.
      await query(
        `UPDATE policy_decisions SET status = 'resolved', resolved_value = 'mensual_al_cierre' WHERE tenant_id = $1 AND entity_id = $2 AND key = $3`,
        [f.tenantId, f.entityId, key]
      );
      const monthly = async () => Object.fromEntries((await query<{ month: string; amount: string }>(
        `SELECT to_char(period_start, 'YYYY-MM') AS month, amount::text AS amount FROM employer_tax_liabilities
          WHERE tenant_id = $1 AND pay_run_id IS NULL AND tax_type = 'infonavit_employer' ORDER BY period_start`, [f.tenantId]
      )).rows.map((x) => [x.month, Number(x.amount)]));
      try {
        // A week across two months where no other case left a liability by run.
        const period = await newPeriod('2026-06-29', '2026-07-05', 'weekly');
        const [one, two] = [await newEmployee('2025-01-06', { left: '2026-06-30', sbc: '500' }), await newEmployee('2025-01-06', { left: '2026-06-30', sbc: '600' })];
        const numbers = [hired - 1, hired];
        const a = await calculated(inputOf(period, one, [salary(5000)]));
        await recalculated(a.runId, period, [one, two]);
        for (const id of [one, two]) await left(id, '2026-07-03');
        const b = await calculated(inputOf(period, one, [salary(2000)], 'off_cycle'));
        await recalculated(b.runId, period, [one, two], [salary(2000)]);
        // The month's row is written by the first run approved by month, with every paycheck the other cases left in it.
        await approvePayRun((await calculated(inputOf(await newPeriod('2026-06-29', '2026-07-05', 'weekly'), await newEmployee(), [salary(3000)]))).runId, f.userId, scope());
        const before = await monthly();
        await approvePayRun(b.runId, f.userId, scope());
        const charging = await monthly();
        expect(charging['2026-07'] - before['2026-07']).toBeCloseTo(165, 2);
        // One goes back to June and the other does not.
        await left(one, '2026-06-30');
        const notices = await recalculated(a.runId, period, [one, two]);
        expect(notices.filter((n) => (n as { reason: string }).reason === 'quota_month_moved')).toEqual([expect.objectContaining({ employee: `Q-${numbers[0]}`, from: '2026-07', to: '2026-06', amount_infonavit: '50.00' })]);
        expect(await approvedWith(a.runId)).toEqual({});
        const lines = async (n: number) => [await sheetLine(6, nssOf(n)), await sheetLine(7, nssOf(n))].map((x) => [x.days, x.housing]);
        // Two days of June, 50.00 and 60.00 of INFONAVIT; three of July, 75.00 and 90.00: 25.00 of the first stay in July in excess.
        expect(await lines(numbers[0])).toEqual([[2, '50.00'], [1, '25.00']]);
        expect(await lines(numbers[1])).toEqual([[2, '60.00'], [3, '90.00']]);
        const after = await monthly();
        expect(after['2026-06'] - before['2026-06']).toBeCloseTo(110, 2);
        expect(after['2026-07'] - before['2026-07']).toBeCloseTo(115, 2);
      } finally {
        await query(`UPDATE policy_decisions SET resolved_value = 'por_corrida' WHERE tenant_id = $1 AND key = $2`, [f.tenantId, key]);
      }
    });
  });

  // Each case has a tenant of its own: what is added up are ALL the rows of the entity, by month and tax, whichever run
  // or month they are of, and each month's sheet, which is refused when it does not match them.
  describe('the answer of provision_cuotas_patronales changes between the approvals of one month', () => {
    const [byRun, monthly] = ['por_corrida', 'mensual_al_cierre'] as const;
    type Mode = typeof byRun | typeof monthly;
    let before: Fixture;
    beforeAll(() => { before = f; });
    beforeEach(async () => { await newTenant(`MNE-001-1434 · provision ${uuidv4().slice(0, 8)}`); }, 120_000);
    afterAll(() => { f = before; });

    const provisioned = (value: Mode) => query(
      `UPDATE policy_decisions SET status = 'resolved', resolved_value = $3 WHERE tenant_id = $1 AND entity_id = $2 AND key = 'provision_cuotas_patronales'`,
      [f.tenantId, f.entityId, value]
    );
    const approve = async (runId: string, mode: Mode, dryRun = false) => {
      await provisioned(mode);
      return (await approvePayRun(runId, f.userId, scope(), { dryRun })).hallazgos;
    };
    const codesOf = (findings: Awaited<ReturnType<typeof approve>>) => findings.map((h) => h.codigo).filter((c) => c !== 'pasivo_por_corrida_absorbido_por_el_mensual');
    const total = async (month: number, status = ['pending', 'deposited']) => (await query<{ imss: string; housing: string }>(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE tax_type = 'imss_employer'), 0)::numeric(14,2)::text AS imss,
              COALESCE(SUM(amount) FILTER (WHERE tax_type = 'infonavit_employer'), 0)::numeric(14,2)::text AS housing
         FROM employer_tax_liabilities
        WHERE tenant_id = $1 AND entity_id = $2 AND EXTRACT(MONTH FROM period_end) = $3 AND status = ANY($4)`,
      [f.tenantId, f.entityId, month, status]
    )).rows[0];
    /** What every row of the month adds up to; its sheet has to be generated and to declare the same. */
    const owed = async (month: number) => {
      const sheet = await generateSuaFile(f.tenantId, f.entityId, 2026, month, { record: false });
      const { totals } = sheet.filing;
      const rows = await total(month);
      expect(sheet.hallazgos).toEqual([]);
      expect({ imss: totals.imss_employer.toFixed(2), housing: totals.infonavit_employer.toFixed(2) }).toEqual(rows);
      return rows;
    };
    /** Marks the rows of the month as paid. */
    const deposit = (month: number, taxes = ['imss_employer', 'infonavit_employer']) => query(
      `UPDATE employer_tax_liabilities SET status = 'deposited', deposited_at = NOW()
        WHERE tenant_id = $1 AND tax_type = ANY($3) AND EXTRACT(MONTH FROM period_end) = $2 AND status = 'pending'`, [f.tenantId, month, taxes]
    );
    const three = { imss: '295.03', housing: '75.00' };
    const none = { imss: '0.00', housing: '0.00' };
    const weekly = (start: string, end: string, more: { left?: string } = {}) => newPeriod(start, end, 'weekly').then(
      async (period) => (await calculated(inputOf(period, await newEmployee('2025-01-06', { sbc: '500', ...more }), [salary(5000)]))).runId
    );

    // October's sheet was generated with the three days of A. A's own run moves them to September: 295.03 and 75.00 leave
    // October. The worker beside A is charged one day of October, 98.34 and 25.00, or none.
    it.each<[string, Mode, string | null, string, { imss: string; housing: string }]>([
      ['one leaves and another enters, by run', byRun, '2026-10-01', 'both', { imss: '98.34', housing: '25.00' }],
      ['one leaves and another enters, by month', monthly, '2026-10-01', 'both', { imss: '98.34', housing: '25.00' }],
      ['one leaves and the other has no day of it, by run', byRun, '2026-09-30', 'moved_out', none],
      ['one leaves and the other has no day of it, by month', monthly, '2026-09-30', 'moved_out', none],
    ])('a settled month a run changes: %s', async (_name, mode, last, form, left10) => {
      const r = await october(mode);
      expect(await owed(10)).toEqual(three);
      await recalculated(r.a, r.period, [r.employee, await newEmployee('2025-01-06', { sbc: '500', left: last! })]);
      await generateSuaFile(f.tenantId, f.entityId, 2026, 10);
      const said = (await approve(r.a, mode)).filter((h) => h.codigo === 'share_in_already_settled_month');
      expect(said.map((h) => h.mensaje)).toEqual([expect.objectContaining({
        key: `payroll.finding.share_in_already_settled_month.${form}`, params: expect.objectContaining({ moving: 1, adding: form === 'both' ? 1 : 0 }),
      })]);
      const [es, en] = [findingText(said[0], 'es'), findingText(said[0], 'en')];
      expect(es).toContain('pasa a otro mes cuotas cobradas');
      expect(en).toMatch(/moves to another month quotas charged/);
      expect(es.includes('cobra a 1 trabajador(es) cuotas de ese mes')).toBe(form === 'both');
      expect(en.includes('it charges 1 worker(s) quotas of that month')).toBe(form === 'both');
      expect(`${es} ${en}`).not.toMatch(/día|day\(s\)|de menos|counts it short/);
      expect(await owed(10)).toEqual(left10);
    });

    /** B charges October by `mode` and is approved; A, calculated again with the date back at 30 September, moves it. */
    const october = async (mode: Mode) => {
      const period = await newPeriod('2026-09-28', '2026-10-04', 'weekly');
      const employee = await newEmployee('2025-01-06', { left: '2026-09-30', sbc: '500' });
      const nss = nssOf(hired);
      const a = await calculated(inputOf(period, employee, [salary(5000)]));
      await left(employee, '2026-10-03');
      const b = await calculated(inputOf(period, employee, [salary(2000)], 'off_cycle'));
      await approve(b.runId, mode);
      await left(employee, '2026-09-30');
      const moved = () => recalculated(a.runId, period, [employee]);
      expect((await moved()).map((n) => (n as { reason: string }).reason)).toContain('quota_month_moved');
      return { a: a.runId, b: b.runId, employee, nss, period, moved };
    };

    it.each<[Mode, Mode]>([[byRun, monthly], [monthly, byRun], [byRun, byRun], [monthly, monthly]])(
      'October charged %s and moved to September %s: each month owes what one run to 30 September owes, and nothing is said twice', async (first, then) => {
        const r = await october(first);
        const rehearsal = codesOf(await approve(r.a, then, true));
        expect(await total(10)).toEqual(three);
        expect(codesOf(await approve(r.a, then))).toEqual(rehearsal);
        expect(rehearsal).toEqual([]);
        expect([await owed(9), await owed(10)]).toEqual([three, none]);
        expect([(await sheetLine(9, r.nss)).days, (await sheetLine(10, r.nss)).days]).toEqual([3, 0]);
      }
    );

    it('by run, by month and by run again: another run of the month never counts twice, moved or not, and the finding says how many rows went', async () => {
      const [one, two, acrossMonths] = [await weekly('2026-10-12', '2026-10-18'), await weekly('2026-10-12', '2026-10-18'), await weekly('2026-10-26', '2026-11-01')];
      const last = await weekly('2026-10-19', '2026-10-25');
      // Seven days: 688.40 and 175.00. The last week has six of October, 590.06 and 150.00, and one of November.
      await approve(acrossMonths, byRun);
      await approve(one, byRun);
      const absorbed = (await approve(two, monthly)).find((h) => h.codigo === 'pasivo_por_corrida_absorbido_por_el_mensual')!;
      expect(findingText(absorbed, 'en')).toMatch(/^4 employer contribution row\(s\) booked by run, by this one or by others/);
      const upToTwo = { imss: '1966.86', housing: '500.00' };
      expect(await owed(10)).toEqual(upToTwo);
      // Its day of November is still the row of its run.
      expect(await liability(acrossMonths, 'infonavit_employer')).toEqual([{ period: '2026-11', amount: '25.00' }]);
      expect(await owed(11)).toEqual({ imss: '98.34', housing: '25.00' });
      expect(codesOf(await approve(last, byRun))).toEqual([]);
      expect(await owed(10)).toEqual({ imss: '2655.26', housing: '675.00' });
      expect(codesOf(await approve(await weekly('2026-10-05', '2026-10-11'), monthly))).toEqual([]);
      expect(await owed(10)).toEqual({ imss: '3343.66', housing: '850.00' });
    });

    it('a run whose row was already deposited stays out of the row of the month, tax by tax', async () => {
      await approve(await weekly('2026-10-12', '2026-10-18'), byRun);
      await deposit(10, ['imss_employer']);
      await approve(await weekly('2026-10-12', '2026-10-18'), monthly);
      expect(await owed(10)).toEqual({ imss: '1376.80', housing: '350.00' });
      expect(await total(10, ['pending'])).toEqual({ imss: '688.40', housing: '350.00' });
    });

    it('a row booked whole for two months, before they were split, is left to its own run and does not count twice', async () => {
      const old = await weekly('2026-10-26', '2026-11-01');
      await approve(old, byRun);
      await query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type <> 'isn' AND period_end = '2026-10-31'`, [f.tenantId, old]);
      await query(`UPDATE employer_tax_liabilities SET period_start = '2026-10-26', amount = amount * 7 WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type = 'infonavit_employer'`, [f.tenantId, old]);
      await query(`UPDATE employer_tax_liabilities SET period_start = '2026-10-26', amount = 688.40 WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type = 'imss_employer'`, [f.tenantId, old]);
      await approve(await weekly('2026-10-12', '2026-10-18'), monthly);
      expect([await total(10), await total(11)]).toEqual([{ imss: '688.40', housing: '175.00' }, { imss: '688.40', housing: '175.00' }]);
      // The repair splits it, as before, and then each month is one row.
      await resplitStraddlingLiabilities(f.tenantId, { apply: true });
      expect([await owed(10), await owed(11)]).toEqual([{ imss: '1278.46', housing: '325.00' }, { imss: '98.34', housing: '25.00' }]);
    });

    it('September already deposited by month: what is moved to it is owed in a row of the run, and the repair adds nothing', async () => {
      const early = await weekly('2026-09-28', '2026-10-04', { left: '2026-09-30' });
      await approve(early, monthly);
      const r = await october(monthly);
      await deposit(9);
      expect(codesOf(await approve(r.a, monthly))).toEqual(['share_in_already_settled_month', 'pasivo_ya_depositado_no_se_toca']);
      expect(await total(9, ['deposited'])).toEqual(three);
      expect(await liability(r.a, 'imss_employer')).toEqual([{ period: '2026-09', amount: '295.03' }]);
      expect([await owed(9), await owed(10)]).toEqual([{ imss: '590.06', housing: '150.00' }, none]);
      // `early` is in what was paid: accrued again, it owes nothing more.
      await resplitStraddlingLiabilities(f.tenantId, { apply: true });
      expect([await owed(9), await owed(10)]).toEqual([{ imss: '590.06', housing: '150.00' }, none]);
    });

    it('the row of another run is deposited while the row of the month absorbs it: the approval waits, and leaves it out', async () => {
      const paid = await weekly('2026-10-12', '2026-10-18');
      await approve(paid, byRun);
      const next = await weekly('2026-10-12', '2026-10-18');
      await provisioned(monthly);
      const { waited, outcome } = await whileUncommitted(
        (client) => client.query(
          `UPDATE employer_tax_liabilities SET status = 'deposited', deposited_at = NOW() WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type <> 'isn'`, [f.tenantId, paid]
        ),
        () => approvePayRun(next, f.userId, scope())
      );
      expect([waited, outcome.status]).toEqual([true, 'fulfilled']);
      expect(await total(10, ['deposited'])).toEqual({ imss: '688.40', housing: '175.00' });
      expect(await owed(10)).toEqual({ imss: '1376.80', housing: '350.00' });
    });

    describe('the run is the same however its id is written', () => {
      const spellings: [string, (id: string) => string][] = [
        ['as the database writes it', (id) => id], ['in capitals', (id) => id.toUpperCase()], ['without hyphens', (id) => id.replaceAll('-', '')],
        ['in braces', (id) => `{${id}}`],
      ];
      const byRest = async (id: string) => {
        const server = await levantar([['/payroll', payrollRouter]], sesionDe(f));
        try { return (await pedir(server, 'POST', `/payroll/pay-runs/${id}/approve`)).status; } finally { await server.cerrar(); }
      };
      const byCli = async (id: string, ...more: string[]) => {
        const { rows: [{ email }] } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId]);
        const as = (x: string) => x;
        let exit = -1;
        const written = [vi.spyOn(process.stdout, 'write').mockReturnValue(true), vi.spyOn(process.stderr, 'write').mockReturnValue(true)];
        try {
          const program = new Command('mnemosine');
          registerPayRunCommand(program, {
            palette: { dim: as, bold: as, cyan: as, red: as, green: as, yellow: as }, shutdown: (c: number) => { exit = c; }, reportError: () => {}, confirm: async () => true,
          });
          await program.parseAsync(['node', 'mnemosine', 'pay-run', 'approve', id, '--yes', '--json', '-e', f.entityId, '-t', f.tenantId, '-u', email, ...more]);
        } finally { written.forEach((w) => w.mockRestore()); }
        return exit;
      };

      it.each(spellings)('approved by the terminal and by REST, and accrued again, %s: the same rows and the same sheet', async (_name, written) => {
        for (const [door, done] of [[byCli, 0], [byRest, 200]] as const) {
          for (const mode of [byRun, monthly]) {
            await newTenant(`MNE-001-1434 · id ${uuidv4().slice(0, 8)}`);
            await provisioned(mode);
            const run = await weekly('2026-10-12', '2026-10-18');
            const rehearsed = await approvePayRun(written(run), f.userId, scope(), { dryRun: true });
            const quotas = rehearsed.renglones.filter((x) => x.taxType !== 'isn').map((x) => [x.taxType, x.importe, x.payRunId]);
            expect(quotas).toEqual([['imss_employer', '688.40', mode === byRun ? run : null], ['infonavit_employer', '175.00', mode === byRun ? run : null]]);
            expect(await door(written(run))).toBe(done);
            // By hand, seven days of an SBC of 500.
            expect(await owed(10)).toEqual({ imss: '688.40', housing: '175.00' });
            await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: written(run) });
            expect(await owed(10)).toEqual({ imss: '688.40', housing: '175.00' });
          }
        }
      }, 300_000);

      it.each(spellings)('the same command and key, recorded by an earlier version with the id %s, is answered with what it recorded', async (_name, written) => {
        await newTenant(`MNE-001-1434 · key ${uuidv4().slice(0, 8)}`);
        await provisioned(byRun);
        const [run, another] = [await weekly('2026-10-12', '2026-10-18'), await weekly('2026-10-19', '2026-10-25')];
        const key = ['--idempotency-key', 'approve-of-before'];
        const kept = async () => (await query<{ r: string }>(
          `SELECT concat_ws(' ', id, scope, clave, payload_hash, md5(resultado::text)) AS r FROM idempotency_keys WHERE tenant_id = $1`, [f.tenantId]
        )).rows.map((x) => x.r);
        const approvals = async () => (await query<{ r: string }>(
          `SELECT concat_ws(' ', id, status, approved_at) AS r FROM pay_runs WHERE tenant_id = $1 ORDER BY id`, [f.tenantId]
        )).rows.map((x) => x.r);
        expect(await byCli(written(run), ...key)).toBe(0);
        // What the earlier version wrote for this same command: the hash of the entity and of the id as it was typed.
        await query(`UPDATE idempotency_keys SET payload_hash = $2 WHERE tenant_id = $1`, [f.tenantId, hashDeCarga(f.entityId, written(run))]);
        const before = [await kept(), await approvals(), await owed(10)];
        expect((before[0] as string[]).length).toBe(1);
        for (let i = 0; i < 2; i += 1) expect(await byCli(written(run), ...key)).toBe(0);
        // Another run, or another entity, with that key is still a conflict, however it is written, and approves nothing.
        for (const id of [another, written(another)]) expect(await byCli(id, ...key)).toBe(6);
        const here = f;
        f = { ...here, entityId: await siblingEntity() };
        try {
          await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
          await loadClassOneRiskPremium(f.tenantId, f.entityId);
          expect(await byCli(written(await weekly('2026-10-12', '2026-10-18')), ...key)).toBe(6);
        } finally { f = here; }
        expect([await kept(), (await approvals()).filter((x) => x.includes(' approved ')), await owed(10)])
          .toEqual([before[0], (before[1] as string[]).filter((x) => x.includes(' approved ')), before[2]]);
      });

      it('calculated by an id in capitals, a second run of the period moves what the first charged elsewhere', async () => {
        const r = await october(byRun);
        const input = inputOf(r.period, r.employee, [salary(5000)]);
        const { warnings } = await calculatePayRun(r.a.toUpperCase(), input, scope());
        expect(warnings.map((w) => ('reason' in w ? w.reason : ''))).toContain('quota_month_moved');
        await provisioned(byRun);
        await approvePayRun(r.a.toUpperCase(), f.userId, scope());
        expect([await owed(9), await owed(10)]).toEqual([three, none]);
      });
    });

    describe('approval, obligations and entry: each whole or not at all, and a retry adds nothing', () => {
      /** Any write of this tenant to the table that satisfies `when` fails, while `act` runs. */
      const failing = async (table: string, when: string, act: () => Promise<void>) => {
        const name = `fails_${uuidv4().replaceAll('-', '')}`;
        await query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'the write fails halfway'; END $f$`);
        await query(`CREATE TRIGGER ${name} BEFORE INSERT ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION ${name}()`);
        try { await act(); } finally { await query(`DROP FUNCTION ${name}() CASCADE`); }
      };
      const statusOf = async (run: string) => (await query<{ status: string }>(
        'SELECT status FROM pay_runs WHERE id = $1 AND tenant_id = $2', [run, f.tenantId]
      )).rows[0].status;
      const obligations = async () => (await query<{ tax: string; amount: string }>(
        `SELECT tax_type AS tax, SUM(amount)::numeric(14,2)::text AS amount FROM employer_tax_liabilities WHERE tenant_id = $1 GROUP BY 1 ORDER BY 1`, [f.tenantId]
      )).rows.map((x) => [x.tax, x.amount]);
      const entries = async () => (await query<{ kind: string; debits: string; credits: string }>(
        `SELECT source_type AS kind, total_debits::numeric(14,2)::text AS debits, total_credits::numeric(14,2)::text AS credits
           FROM journal_entries WHERE entity_id = $1 ORDER BY 1`, [f.entityId]
      )).rows;
      const mapped = () => seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
      // By hand: seven days of an SBC of 500, and 3 % of the 5,000.00 paid.
      const week = [['imss_employer', '688.40'], ['infonavit_employer', '175.00'], ['isn', '150.00']];

      it.each<[string, Mode, string]>([
        ['the first obligation', byRun, `NEW.tax_type = 'imss_employer'`], ['the second one', byRun, `NEW.tax_type = 'infonavit_employer'`],
        ['the last one', byRun, `NEW.tax_type = 'isn'`], ['the row of the month', monthly, 'NEW.pay_run_id IS NULL'],
      ])('%s cannot be written (%s): the run is not approved, nothing of it stays, and the retry records each once', async (_name, mode, when) => {
        const run = await weekly('2026-10-12', '2026-10-18');
        await provisioned(mode);
        await failing('employer_tax_liabilities', `NEW.tenant_id = '${f.tenantId}' AND ${when}`, async () => {
          await expect(approvePayRun(run, f.userId, scope())).rejects.toThrow('the write fails halfway');
        });
        expect([await statusOf(run), await obligations()]).toEqual(['calculated', []]);
        await approvePayRun(run, f.userId, scope());
        expect([await statusOf(run), await obligations()]).toEqual(['approved', week]);
        await expect(approvePayRun(run, f.userId, scope())).rejects.toThrow('Cannot approve pay run in status approved');
        await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: run });
        expect(await obligations()).toEqual(week);
      });

      it('the same run approved twice at once: one approval, and its obligations once', async () => {
        const run = await weekly('2026-10-12', '2026-10-18');
        const done = await Promise.allSettled([approvePayRun(run, f.userId, scope()), approvePayRun(run.toUpperCase(), f.userId, scope())]);
        expect(done.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(await obligations()).toEqual(week);
      });

      it.each<[string, { hire?: string; left?: string }, string[][]]>([
        // By hand, six days of 98.34276 and 25.00, and three.
        ['joined on Tuesday', { hire: '2026-10-13' }, [['imss_employer', '590.06'], ['infonavit_employer', '150.00'], ['isn', '150.00']]],
        ['left on Wednesday', { left: '2026-10-14' }, [['imss_employer', '295.03'], ['infonavit_employer', '75.00'], ['isn', '150.00']]],
      ])('%s: its days are what is recorded, by run and by month', async (_name, { hire = '2025-01-06', left: gone }, expected) => {
        for (const mode of [byRun, monthly]) {
          await newTenant(`MNE-001-1434 · part ${uuidv4().slice(0, 8)}`);
          await provisioned(mode);
          const { runId } = await calculated(inputOf(await newPeriod('2026-10-12', '2026-10-18', 'weekly'), await newEmployee(hire, { left: gone, sbc: '500' }), [salary(5000)]));
          await approvePayRun(runId, f.userId, scope());
          expect(await obligations()).toEqual(expected);
        }
      });

      it('the entry: refused before the approval; when its payment cannot be written neither stays; the retry posts each once', async () => {
        await mapped();
        const run = await weekly('2026-10-12', '2026-10-18');
        await expect(postPayRunEntry(run, f.userId, f.tenantId, f.entityId)).rejects.toThrow('only an approved or paid run is posted');
        await approvePayRun(run, f.userId, scope());
        const posted = () => postPayRunEntry(run.toUpperCase(), f.userId, f.tenantId, f.entityId);
        await failing('journal_entries', `NEW.entity_id = '${f.entityId}' AND NEW.source_type = 'pay_run_payment'`, async () => {
          await expect(posted()).rejects.toThrow('the write fails halfway');
        });
        expect(await entries()).toEqual([]);
        const { entry } = await posted();
        const both = await entries();
        expect(both.map((x) => [x.kind, x.debits === x.credits])).toEqual([['pay_run', true], ['pay_run_payment', true]]);
        // What it debits as the employer's: the obligations just recorded, 688.40, 175.00 and 150.00.
        const burden = entry.lines.filter((l) => l.debit_amount !== null).reduce((x, l) => x.plus(l.debit_amount!), new Decimal(0)).minus(5000);
        expect(burden.toFixed(2)).toBe('1013.40');
        await expect(posted()).rejects.toThrow('is already posted');
        expect(await entries()).toEqual(both);
      });

      it.each<[string, (id: string) => string]>([['in capitals', (id) => id.toUpperCase()], ['without hyphens', (id) => id.replaceAll('-', '')]])(
        'a run with a draft waiting is refused %s too, and a draft made with it is seen by the others', async (_name, written) => {
          await mapped();
          const [one, two] = [await weekly('2026-10-12', '2026-10-18'), await weekly('2026-10-19', '2026-10-25')];
          for (const [run, first, then] of [[one, one, written(one)], [two, written(two), two]]) {
            await approvePayRun(run, f.userId, scope());
            const { entry } = await draftPayRunEntry(first, f.tenantId, f.entityId);
            expect([entry.payRunId, entry.reference]).toEqual([run, `pay-run:${run}`]);
            await expect(postPayRunEntry(then, f.userId, f.tenantId, f.entityId)).rejects.toThrow('already has draft');
            await expect(draftPayRunEntry(then, f.tenantId, f.entityId)).rejects.toThrow('already has draft');
          }
          expect(await entries()).toEqual([]);
        });

      const typed: [string, (id: string) => string][] = [
        ['in capitals', (id) => id.toUpperCase()], ['without hyphens', (id) => id.replaceAll('-', '')], ['in braces', (id) => `{${id.toUpperCase()}}`],
      ];
      /** The drafts of the run as an earlier version left them: the reference has the id as it was typed. */
      const draftOfBefore = async (run: string, written: (id: string) => string) => {
        const { draftId, paymentDraftId } = await draftPayRunEntry(run, f.tenantId, f.entityId);
        await query(`UPDATE ai_drafts SET payload = jsonb_set(payload, '{reference}', to_jsonb(replace(payload->>'reference', $2, $3))) WHERE tenant_id = $1`, [f.tenantId, run, written(run)]);
        return [draftId, paymentDraftId!];
      };
      const draftsOf = async () => (await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM ai_drafts WHERE tenant_id = $1', [f.tenantId])).rows[0].n;
      const asks = (run: string) => [
        ['drafted', () => draftPayRunEntry(run, f.tenantId, f.entityId)], ['posted', () => postPayRunEntry(run, f.userId, f.tenantId, f.entityId)],
      ] as const;

      it.each(typed)('a draft an earlier version left with the id %s is the draft of the run: of its accrual or of its payment, it refuses another', async (_name, written) => {
        await mapped();
        const run = await weekly('2026-10-12', '2026-10-18');
        await approvePayRun(run, f.userId, scope());
        const [accrual, payment] = await draftOfBefore(run, written);
        const only = (id: string) => query(`UPDATE ai_drafts SET status = CASE WHEN id = $2 THEN 'pending_review' ELSE 'rejected' END WHERE tenant_id = $1`, [f.tenantId, id]);
        for (const waiting of [accrual, payment]) {
          await only(waiting);
          for (const id of [run, written(run)]) {
            for (const [, act] of asks(id)) await expect(act()).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining(waiting) });
          }
        }
        expect([await draftsOf(), await entries()]).toEqual(['2', []]);
        // One that is of somebody else, or that nobody waits for, refuses nothing: the same reference is not enough.
        const sibling = await siblingEntity();
        for (const [column, value, back] of [['ai_model', 'another-model', 'mnemosine/payroll'], ['entity_id', sibling, f.entityId], ['status', 'rejected', 'pending_review']]) {
          await query(`UPDATE ai_drafts SET ${column} = $2 WHERE tenant_id = $1 AND id = $3`, [f.tenantId, value, payment]);
          const made = await draftPayRunEntry(run, f.tenantId, f.entityId);
          await query('DELETE FROM ai_drafts WHERE tenant_id = $1 AND id = ANY($2::uuid[])', [f.tenantId, [made.draftId, made.paymentDraftId]]);
          await query(`UPDATE ai_drafts SET ${column} = $2 WHERE tenant_id = $1 AND id = $3`, [f.tenantId, back, payment]);
        }
        await expect(draftPayRunEntry(run, f.tenantId, f.entityId)).rejects.toThrow('already has draft');
      });

      it.each(typed)('approved in review, the drafts with the id %s book the run and its payment once, and link it', async (_name, written) => {
        await mapped();
        const run = await weekly('2026-10-12', '2026-10-18');
        await approvePayRun(run, f.userId, scope());
        const drafts = await draftOfBefore(run, written);
        const { rows: [{ email }] } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId]);
        await withTenant(f.tenantId, async () => {
          const [ctx, reviewer] = [await resolveEntity(f.entityId), await resolveReviewer(f.tenantId, email)];
          for (const draft of drafts) await approveDraft(ctx, draft, reviewer, 'MNE-001-1434');
        });
        const { rows } = await query<{ kind: string; of: string; linked: boolean }>(
          `SELECT j.source_type AS kind, j.source_id::text AS of, r.journal_entry_id = j.id AS linked
             FROM journal_entries j JOIN pay_runs r ON r.id = $2 WHERE j.entity_id = $1 ORDER BY 1`, [f.entityId, run]
        );
        expect(rows).toEqual([{ kind: 'pay_run', of: run, linked: true }, { kind: 'pay_run_payment', of: run, linked: false }]);
        for (const [, act] of asks(run)) await expect(act()).rejects.toMatchObject({ statusCode: 409 });
        expect((await entries()).length).toBe(2);
      });
    });

    describe('a run accrued again, or a worker moved to another entity: what goes is replaced by the same money', () => {
      const twoWeeks = { imss: '1376.80', housing: '350.00' };
      /** The repair or its rehearsal. Nobody else writes meanwhile, so what it does is what the rehearsal just said, run by run and row by row. */
      const repair = async (apply = true) => {
        const said = await resplitStraddlingLiabilities(f.tenantId, { apply: false });
        if (!apply) return said;
        const done = await resplitStraddlingLiabilities(f.tenantId, { apply: true });
        expect(done).toEqual(said);
        return done;
      };
      const outcomes = async (apply = true) => (await repair(apply)).map((x) => x.outcome);
      /** Every row of the entity, as they are stored. */
      const stored = async () => (await query<{ r: string }>(
        `SELECT concat_ws(' ', id, tax_type, pay_run_id, period_start, period_end, amount, status) COLLATE "C" AS r
           FROM employer_tax_liabilities WHERE tenant_id = $1 AND tax_type <> 'isn' ORDER BY 1`, [f.tenantId]
      )).rows.map((x) => x.r);
      const moveTo = (entityId: string, n = hired) =>
        query(`UPDATE employees SET entity_id = $3 WHERE tenant_id = $1 AND employee_number = $2`, [f.tenantId, `Q-${n}`, entityId]);
      const refusedSheet = (month: number) => expect(generateSuaFile(f.tenantId, f.entityId, 2026, month, { record: false })).rejects.toThrow(/does not match/);

      // The week of 26 October has six days of October, 590.06 and 150.00, and one of November; the other week, 688.40 and 175.00.
      it.each<[string, string[]]>([['deposited', ['imss_employer', 'infonavit_employer']], ['deposited for the IMSS alone', ['imss_employer']], ['pending', []]])(
        'October absorbed by the row of the month and %s: by run again, the repair books nothing of it, however often it runs', async (_name, taxes) => {
          const across = await weekly('2026-10-26', '2026-11-01');
          await approve(across, byRun);
          await approve(await weekly('2026-10-12', '2026-10-18'), monthly);
          if (taxes.length > 0) await deposit(10, taxes);
          const october = { imss: '1278.46', housing: '325.00' };
          expect(await owed(10)).toEqual(october);
          await provisioned(byRun);
          const before = await stored();
          for (const apply of [false, true, true]) expect(await repair(apply)).toEqual([]);
          const again = await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: across });
          expect(again.hallazgos.map((h) => h.codigo)).not.toContain('pasivo_mensual_y_por_corrida_a_la_vez');
          expect(await stored()).toEqual(before);
          // By month, November goes to the row of its month; back by run, nothing changes any more.
          await provisioned(monthly);
          expect(await outcomes()).toEqual(['resplit']);
          await provisioned(byRun);
          expect(await repair()).toEqual([]);
          expect([await owed(10), await owed(11)]).toEqual([october, { imss: '98.34', housing: '25.00' }]);
          expect((await total(10, ['deposited'])).imss).toBe(taxes.length > 0 ? october.imss : '0.00');
        }
      );

      it('two weeks by run that share October, then provisioned by month: the rehearsal says October once, and writes nothing', async () => {
        await approve(await weekly('2026-09-28', '2026-10-04'), byRun);
        await approve(await weekly('2026-10-26', '2026-11-01'), byRun);
        await provisioned(monthly);
        const before = await stored();
        const said = await repair(false);
        expect(await stored()).toEqual(before);
        // Eight rows by run go, and one of each tax comes for September, October and November. Of October, by hand: four days and six, 393.37 + 590.06.
        const changes = (of: 'removed' | 'added') => said.flatMap((x) => x[of]);
        const net = changes('added').filter((row) => !changes('removed').includes(row));
        expect([said.map((x) => x.outcome), changes('removed').length, changes('added').length]).toEqual([['resplit', 'resplit'], 8, 6]);
        expect(net.filter((row) => row.includes(' 2026-10-01 ')).map((row) => row.split(' ').slice(0, 6).join(' '))).toEqual([
          'imss_employer MX month 2026-10-01 2026-10-31 983.43', 'infonavit_employer MX month 2026-10-01 2026-10-31 250.00',
        ]);
        expect(await repair()).toEqual(said);
        expect([await owed(9), await owed(10), await owed(11)]).toEqual([
          { imss: '295.03', housing: '75.00' }, { imss: '983.43', housing: '250.00' }, { imss: '98.34', housing: '25.00' },
        ]);
        expect(await repair()).toEqual([]);
      });

      it('a charge and the move that takes it away leave no row of October, and neither run is booked in it again', async () => {
        const r = await october(byRun);
        await approve(r.a, monthly);
        await provisioned(byRun);
        expect(await repair()).toEqual([]);
        expect([await owed(9), await owed(10)]).toEqual([three, none]);
      });

      it('a run approved after the row of the month was deposited, in no row as an earlier version left it, is owed once', async () => {
        const across = await weekly('2026-10-26', '2026-11-01');
        await approve(await weekly('2026-10-12', '2026-10-18'), monthly);
        await deposit(10);
        await approve(across, monthly);
        await query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type <> 'isn'`, [f.tenantId, across]);
        for (const expected of [['resplit'], []]) expect(await outcomes()).toEqual(expected);
        expect(await owed(10)).toEqual({ imss: '1278.46', housing: '325.00' });
        expect(await total(10, ['deposited'])).toEqual({ imss: '688.40', housing: '175.00' });
      });

      it.each<[Mode]>([[byRun], [monthly]])('a worker moved to another entity after their week was approved %s: the month keeps those quotas', async (first) => {
        await approve(await weekly('2026-10-12', '2026-10-18'), first);
        // Control: with the same assignment both weeks are in the row of the month, and the sheet agrees.
        await approve(await weekly('2026-10-12', '2026-10-18'), monthly);
        expect(await owed(10)).toEqual(twoWeeks);
        await moveTo(await siblingEntity());
        const next = await weekly('2026-10-19', '2026-10-25');
        await provisioned(first);
        const approval = await approvePayRun(next, f.userId, scope());
        expect(approval.hallazgos.map((h) => h.codigo)).toEqual([]);
        // The last one by month, whatever the others were: three weeks of 688.40 and 175.00, and one more.
        await approve(await weekly('2026-10-05', '2026-10-11'), monthly);
        expect(await total(10)).toEqual({ imss: '2753.60', housing: '700.00' });
        expect(await liability(next, 'imss_employer')).toEqual([]);
        // The sheet lists the workers of the entity today: it lacks one and says so, instead of agreeing with a month that lost them.
        await refusedSheet(10);
      });

      it('the week of two workers, one of them moved: the row by run goes whole, and in the repair each month keeps its share', async () => {
        const period = await newPeriod('2026-10-26', '2026-11-01', 'weekly');
        const input = inputOf(period, await newEmployee('2025-01-06', { sbc: '500' }), [salary(5000)]);
        input.employee_inputs.push({ ...input.employee_inputs[0], employee_id: await newEmployee('2025-01-06', { sbc: '500' }) });
        const { runId } = await calculated(input);
        await approve(runId, byRun);
        const months = async () => [await total(10), await total(11)];
        const both = [{ imss: '1180.12', housing: '300.00' }, { imss: '196.68', housing: '50.00' }];
        expect(await months()).toEqual(both);
        await moveTo(await siblingEntity());
        for (const mode of [byRun, monthly, byRun, monthly]) {
          await provisioned(mode);
          await repair();
          expect(await months(), mode).toEqual(both);
        }
        expect(await liability(runId, 'imss_employer')).toEqual([]);
        await approve(await weekly('2026-10-12', '2026-10-18'), monthly);
        expect(await months()).toEqual([{ imss: '1868.52', housing: '475.00' }, both[1]]);
      });

      it('two entities, each with its registration: a worker moved between them stays in the month of the one that charged it', async () => {
        const here = f;
        const there = await siblingEntity();
        await seedPolicies({ tenantId: f.tenantId, entityId: there });
        await loadClassOneRiskPremium(f.tenantId, there);
        await approve(await weekly('2026-10-12', '2026-10-18'), byRun);
        const moved = hired;
        await moveTo(there, moved);
        f = { ...here, entityId: there };
        try {
          await approve(await weekly('2026-10-12', '2026-10-18'), monthly);
          expect(await total(10)).toEqual({ imss: '688.40', housing: '175.00' });
        } finally { f = here; }
        await approve(await weekly('2026-10-12', '2026-10-18'), monthly);
        expect(await total(10)).toEqual(twoWeeks);
        f = { ...here, entityId: there };
        try { expect(await total(10)).toEqual({ imss: '688.40', housing: '175.00' }); } finally { f = here; }
        // Back again, the sheet of the first one agrees with its month.
        await moveTo(here.entityId, moved);
        expect(await owed(10)).toEqual(twoWeeks);
      });

      it('a row the paychecks do not prove is left as it is and named, and the run beside it is owed whole', async () => {
        const changed = await weekly('2026-10-12', '2026-10-18');
        await approve(changed, byRun);
        await query(`UPDATE employer_tax_liabilities SET amount = 700 WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type = 'imss_employer'`, [f.tenantId, changed]);
        const findings = await approve(await weekly('2026-10-19', '2026-10-25'), monthly);
        const left_ = findings.find((h) => h.codigo === 'quota_rows_left_as_they_were')!;
        expect(findingText(left_, 'en')).toContain(`imss_employer 700.00, 2026-10-12 to 2026-10-18, of run ${changed}`);
        expect(await liability(changed, 'imss_employer')).toEqual([{ period: '2026-10', amount: '700.00' }]);
        expect(await liability(changed, 'infonavit_employer')).toEqual([]);
        expect(await total(10)).toEqual({ imss: '1388.40', housing: '350.00' });
      });

      it('October deposited refuses the move of one worker, and with it the opposite one of another in the same run', async () => {
        const period = await newPeriod('2026-09-28', '2026-10-04', 'weekly');
        const one = await newEmployee('2025-01-06', { left: '2026-09-30', sbc: '500' });
        const other = await newEmployee('2026-10-01', { left: '2026-10-03', sbc: '500' });
        const both = (type?: string) => {
          const input = inputOf(period, one, [salary(2000)], type);
          input.employee_inputs.push({ ...input.employee_inputs[0], employee_id: other });
          return calculated(input);
        };
        // Approved, one charged September and the other October; their dates say the contrary now, and the bonus moves each.
        await approve((await both()).runId, byRun);
        const dates = (id: string, hire: string, last: string) =>
          query(`UPDATE employees SET hire_date = $3, termination_date = $4 WHERE id = $1 AND tenant_id = $2`, [id, f.tenantId, hire, last]);
        await dates(one, '2026-10-01', '2026-10-03');
        await dates(other, '2025-01-06', '2026-09-30');
        const bonus = await both('off_cycle');
        expect(bonus.notices.filter((n) => (n as { reason: string }).reason === 'quota_month_moved')).toHaveLength(2);
        const settlement = async () => {
          const { runId, notices } = await calculated(inputOf(await newPeriod('2026-10-05', '2026-10-11', 'weekly'), one, [salary(3000)]));
          const said = (await approve(runId, byRun, true)).map((h) => h.codigo).filter((c) => c === 'quotas_no_paycheck_charges');
          return [(notices as { reason: string; last_day?: string }[]).find((n) => n.reason === 'employment_ended')!.last_day, said];
        };
        expect(await settlement()).toEqual(['paid', []]);
        await deposit(10);
        await expect(approve(bonus.runId, byRun)).rejects.toMatchObject({ messageKey: { key: 'payrun.approve.month_settled_meanwhile' } });
        expect((await settlement())[0]).toBe('unpaid');
      });

      it.each<[Mode]>([[byRun], [monthly]])('a differential of October alone that an earlier version split by the whole week is put back %s, and its paycheck is not touched', async (mode) => {
        const { b } = await october(byRun);
        const paychecks = async () => (await query<{ r: string }>(`SELECT md5(p::text) AS r FROM paychecks p WHERE tenant_id = $1 ORDER BY id`, [f.tenantId])).rows;
        const [before, charged] = [await paychecks(), await owed(10)];
        expect(charged).toEqual(three);
        // By hand: 3 days in 7 of 295.03 are 126.44, and of 75.00 are 32.14. The rest is what it left in October.
        await query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1 AND tax_type <> 'isn'`, [f.tenantId]);
        await query(
          `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, pay_run_id, tax_type, jurisdiction, period_start, period_end, amount, due_date, status)
           SELECT $1, $2, x.run::uuid, x.tax, 'MX', x.first::date, x.last::date, x.amount::numeric, '2026-11-17', 'pending'
             FROM (VALUES ($3, 'imss_employer', '2026-09-28', '2026-09-30', '126.44'), ($3, 'imss_employer', '2026-10-01', '2026-10-04', '168.59'),
                          ($3, 'infonavit_employer', '2026-09-28', '2026-09-30', '32.14'), ($3, 'infonavit_employer', '2026-10-01', '2026-10-04', '42.86'))
                  AS x(run, tax, first, last, amount)`,
          [f.tenantId, f.entityId, b]
        );
        await refusedSheet(10);
        // The question `catalog-info.yaml` asks before a revert names this paycheck, and the one of the run nobody approved.
        expect((await listedBeforeARevert()).map((r) => [r.status, r.by_month]).sort()).toEqual([['approved', true], ['calculated', true]]);
        await provisioned(mode);
        expect(await outcomes(false)).toEqual(['resplit']);
        await refusedSheet(10);
        expect(await outcomes()).toEqual(['resplit']);
        expect([await owed(9), await owed(10)]).toEqual([none, three]);
        expect(await repair()).toEqual([]);
        expect(await paychecks()).toEqual(before);
      });

      describe('the runs of a month have to explain its rows', () => {
        // By hand: the week of 12 October is 688.40 and 175.00; that of the 26th has six days of October, 590.06 and 150.00,
        // and one of November; that of 28 September three of September and four of October, 393.37 and 100.00.
        const [october12, october19] = [['2026-10-12', '2026-10-18'], ['2026-10-19', '2026-10-25']] as const;
        const first = { imss: '688.40', housing: '175.00' };
        /** `runs` approved after October was deposited, in no row, as a version before this one left them. */
        const leftOut = async (runs: string[]) => {
          for (const run of runs) await approve(run, monthly);
          await query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1 AND pay_run_id = ANY($2::uuid[]) AND tax_type <> 'isn' AND period_end BETWEEN '2026-10-01' AND '2026-10-31'`, [f.tenantId, runs]);
        };
        const paidOctober = async () => {
          await approve(await weekly(...october12), monthly);
          await deposit(10);
        };
        const change = (amount: string, tax = 'imss_employer', month = 10) => query(
          `UPDATE employer_tax_liabilities SET amount = $3 WHERE tenant_id = $1 AND tax_type = $2 AND EXTRACT(MONTH FROM period_end) = $4`, [f.tenantId, tax, amount, month]
        );
        const codes = (results: Awaited<ReturnType<typeof repair>>) => results.map((x) => [x.outcome, x.findings.map((h) => h.codigo).filter((c) => c.startsWith('quota_'))]);

        it.each<[string, readonly (readonly [string, string])[], { imss: string; housing: string }]>([
          ['the two weeks across its ends', [['2026-10-26', '2026-11-01'], ['2026-09-28', '2026-10-04']], { imss: '1671.83', housing: '425.00' }],
          ['a week inside it', [october19], { imss: '1376.80', housing: '350.00' }],
          ['one of each, and another like the one that was paid', [['2026-10-26', '2026-11-01'], october19, october12], { imss: '2655.26', housing: '675.00' }],
        ])('October deposited, and approved after it: %s. The repair books each once, and what was paid stays', async (_name, weeks, expected) => {
          await paidOctober();
          const runs: string[] = [];
          for (const [start, end] of weeks) runs.push(await weekly(start, end));
          await leftOut(runs);
          await refusedSheet(10);
          const before = await stored();
          expect((await repair(false)).map((x) => [x.outcome, x.added.length])).toEqual(runs.map(() => ['resplit', 2]));
          expect(await stored()).toEqual(before);
          expect(await outcomes()).toEqual(runs.map(() => 'resplit'));
          expect(await owed(10)).toEqual(expected);
          expect(await total(10, ['deposited'])).toEqual(first);
          for (const mode of [byRun, monthly]) {
            await provisioned(mode);
            expect(await repair()).toEqual([]);
          }
          expect([await owed(10), await total(10, ['deposited'])]).toEqual([expected, first]);
        });

        it('what was deposited is not what any of its runs charged: nothing is booked or touched, and the month is named every time', async () => {
          await approve(await weekly(...october12), monthly);
          await change('700.00');
          await deposit(10);
          await leftOut([await weekly('2026-10-26', '2026-11-01')]);
          // The INFONAVIT of the same month is explained, and is booked; the IMSS is told by the same repair that books it.
          const [done, rest, ...others] = await repair();
          expect([done.outcome, done.added.length]).toEqual(['resplit', 1]);
          expect([codes([rest]), others]).toEqual([[['skipped_unproven', ['quota_rows_left_as_they_were', 'quota_month_does_not_add_up']]], []]);
          expect(await total(10)).toEqual({ imss: '700.00', housing: '325.00' });
          const before = await stored();
          for (const apply of [false, true]) {
            const said = await repair(apply);
            expect(codes(said)).toEqual([['skipped_unproven', ['quota_rows_left_as_they_were', 'quota_month_does_not_add_up']]]);
            expect(findingText(said[0].findings.find((h) => h.codigo === 'quota_month_does_not_add_up')!, 'en'))
              .toContain('imss_employer of 2026-10: 700.00 in its rows, 1278.46 charged.');
          }
          expect(await stored()).toEqual(before);
        });

        it.each<[Mode]>([[monthly], [byRun]])('a pending row of the month with an amount nobody charged is kept and named, not replaced: %s', async (mode) => {
          const across = await weekly('2026-10-26', '2026-11-01');
          await approve(across, monthly);
          await change('700.00');
          await provisioned(mode);
          const before = await stored();
          for (const apply of [false, true, true]) {
            const said = await repair(apply);
            expect(codes(said)).toEqual([['skipped_unproven', ['quota_rows_left_as_they_were', 'quota_month_does_not_add_up']]]);
            expect(findingText(said[0].findings[0], 'en')).toContain('imss_employer 700.00, 2026-10-01 to 2026-10-31, of the month');
          }
          expect(await stored()).toEqual(before);
          // Another run approved then is owed beside it, and says it; once a person puts the amount right, the month takes both.
          const next = await weekly(...october12);
          expect(codesOf(await approve(next, mode)).filter((c) => c.startsWith('quota_'))).toEqual(['quota_rows_left_as_they_were', 'quota_month_does_not_add_up']);
          expect(await liability(next, 'imss_employer')).toEqual([{ period: '2026-10', amount: '688.40' }]);
          await query(`UPDATE employer_tax_liabilities SET amount = 590.06 WHERE tenant_id = $1 AND amount = 700`, [f.tenantId]);
          await provisioned(monthly);
          await repair();
          expect(await owed(10)).toEqual({ imss: '1278.46', housing: '325.00' });
          expect(await repair()).toEqual([]);
        });

        it('a month whose rows by run lack one inside it, or hold an amount nobody charged, is not declared clean', async () => {
          const [one, two] = [await weekly(...october12), await weekly(...october19)];
          for (const run of [one, two]) await approve(run, byRun);
          expect(await repair()).toEqual([]);
          await query(`UPDATE employer_tax_liabilities SET amount = 700 WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type = 'imss_employer'`, [f.tenantId, one]);
          expect(codes(await repair())).toEqual([['skipped_unproven', ['quota_rows_left_as_they_were', 'quota_month_does_not_add_up']]]);
          await query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type = 'imss_employer'`, [f.tenantId, one]);
          expect(await outcomes()).toEqual(['resplit']);
          expect([await owed(10), await repair()]).toEqual([{ imss: '1376.80', housing: '350.00' }, []]);
        });

        it('an overlap an earlier version deposited is named: the month states a week twice, and nothing of it is touched', async () => {
          const [one, two] = [await weekly(...october12), await weekly('2026-10-26', '2026-11-01')];
          await approve(one, byRun);
          await approve(two, byRun);
          await query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type <> 'isn' AND period_end = '2026-10-31'`, [f.tenantId, two]);
          await query(
            `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, tax_type, jurisdiction, period_start, period_end, amount, due_date, status)
             VALUES ($1, $2, 'imss_employer', 'MX', '2026-10-01', '2026-10-31', 1278.46, '2026-11-17', 'deposited'),
                    ($1, $2, 'infonavit_employer', 'MX', '2026-10-01', '2026-10-31', 325, '2026-11-17', 'deposited')`, [f.tenantId, f.entityId]
          );
          const before = await stored();
          for (const mode of [byRun, monthly]) {
            await provisioned(mode);
            const said = await repair(false);
            // By month, the day of November goes to the row of its month: that alone changes, and October is told apart.
            expect(codes(said)).toEqual((mode === byRun ? ['skipped_unproven'] : ['resplit', 'skipped_unproven']).map((x) => [x, ['quota_month_does_not_add_up']]));
            expect(findingText(said[0].findings.find((h) => h.codigo === 'quota_month_does_not_add_up')!, 'es')).toContain('imss_employer de 2026-10: 1966.86 en sus renglones, 1278.46 cobrados');
          }
          expect(await stored()).toEqual(before);
        });

        /** Rows of the month as an earlier version, or a person, left them. */
        const leave = (rows: [string, string, string][], status = 'pending') => query(
          `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, tax_type, jurisdiction, period_start, period_end, amount, due_date, status, deposited_at)
           SELECT $1, $2, x.tax, 'MX', x.month::date, x.month::date + interval '1 month' - interval '1 day', x.amount::numeric, x.month::date + interval '1 month 16 days', $6::text,
                  CASE WHEN $6::text = 'deposited' THEN NOW() END
             FROM unnest($3::text[], $4::text[], $5::text[]) AS x(month, tax, amount)`,
          [f.tenantId, f.entityId, rows.map((r) => r[0]), rows.map((r) => r[1]), rows.map((r) => r[2]), status]
        );
        const forget = () => query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1 AND tax_type <> 'isn'`, [f.tenantId]);
        /** The repair as it is run at the terminal: what it prints, and its exit. */
        const byTerminal = (...more: string[]) => {
          const done = spawnSync('npx', ['tsx', 'scripts/resplit-straddling-liabilities.ts', '--tenant', f.tenantId, ...more], { cwd: process.cwd(), encoding: 'utf8', env: process.env });
          return { exit: done.status, out: done.stdout };
        };

        // By hand, whole: 688.40 and 175.00 each. Split, the first is 393.37 of February and 295.03 of March; the second 393.37 of March and
        // 295.03 of April. So March, 688.40, is the first week whole and also what the two charge to March: only April tells which.
        it.each<[Mode]>([[byRun], [monthly]])('two weeks an earlier version put whole in the month each ends in, both deposited: nothing is owed again, %s', async (mode) => {
          for (const [start, end] of [['2026-02-25', '2026-03-03'], ['2026-03-28', '2026-04-03']]) await approve(await weekly(start, end), monthly);
          await forget();
          await leave(['2026-03-01', '2026-04-01'].flatMap((month): [string, string, string][] => [[month, 'imss_employer', '688.40'], [month, 'infonavit_employer', '175.00']]), 'deposited');
          await provisioned(mode);
          const before = await stored();
          for (const apply of [false, true, true]) {
            const said = await repair(apply);
            expect(said.length).toBeGreaterThan(0);
            expect(said.flatMap((x) => [...x.added, ...x.removed])).toEqual([]);
            expect(said.every((x) => x.outcome === 'skipped_unproven')).toBe(true);
            expect(await stored()).toEqual(before);
          }
          expect([await total(2), await total(3), await total(4)]).toEqual([none, first, first]);
        });

        it.each<[Mode]>([[byRun], [monthly]])('the same week deposited whole in its last month, alone, is not owed again; pending by month, it is split: %s', async (mode) => {
          await approve(await weekly('2026-02-25', '2026-03-03'), monthly);
          for (const status of ['deposited', 'pending']) {
            await forget();
            await leave([['2026-03-01', 'imss_employer', '688.40'], ['2026-03-01', 'infonavit_employer', '175.00']], status);
            await provisioned(mode);
            await repair();
            const split = status === 'pending' && mode === monthly;
            expect([await total(2), await total(3)]).toEqual(split ? [{ imss: '393.37', housing: '100.00' }, { imss: '295.03', housing: '75.00' }] : [none, first]);
          }
        });

        it('a month with a row and no run that charged it, approved or not at all, is told by every repair, and nothing of it is touched', async () => {
          // Someone who had left on 30 September is paid in October: an approved run that charges no quota.
          await approve(await weekly(...october12, { left: '2026-09-30' }), monthly);
          expect(await repair()).toEqual([]);
          await leave([['2026-10-01', 'imss_employer', '700.00'], ['2026-12-01', 'infonavit_employer', '10.00']]);
          const before = await stored();
          for (const apply of [false, true, true]) {
            const said = await repair(apply);
            expect(said.map((x) => [x.payRunId, x.periodStart, x.periodEnd, x.outcome])).toEqual([
              [null, '2026-10-01', '2026-10-31', 'month_out_of_tie'], [null, '2026-12-01', '2026-12-31', 'month_out_of_tie'],
            ]);
            expect(said.map((x) => findingText(x.findings[0], 'en'))).toEqual([
              expect.stringContaining('imss_employer of 2026-10: 700.00 in its rows, 0.00 charged'), expect.stringContaining('infonavit_employer of 2026-12: 10.00 in its rows, 0.00 charged'),
            ]);
          }
          expect(await stored()).toEqual(before);
          const done = byTerminal('--apply');
          expect([done.exit, done.out.includes('month_out_of_tie'), done.out.includes('Nothing to do')]).toEqual([1, true, false]);
          // Another entity of the tenant is not blamed for it, and each says its own.
          expect(new Set((await repair()).map((x) => x.entityId))).toEqual(new Set([f.entityId]));
        });

        it('a repair that puts right one part says in the same run what it leaves out of tie, and the terminal exits 1 from the first', async () => {
          await approve(await weekly('2026-10-26', '2026-11-01'), monthly);
          await forget();
          await leave([['2026-10-01', 'imss_employer', '700.00']]);
          for (const apply of [false, true, true]) {
            const before = await stored();
            const said = byTerminal(...(apply ? ['--apply'] : []));
            expect(said.exit).toBe(1);
            expect(said.out).toMatch(/imss_employer (de|of) 2026-10: 700\.00 (en sus renglones|in its rows), 590\.06/);
            if (!apply) expect(await stored()).toEqual(before);
          }
          expect([await total(10), await total(11)]).toEqual([{ imss: '700.00', housing: '150.00' }, { imss: '98.34', housing: '25.00' }]);
          // Put right by a person, every month adds up: nothing to do, and exit 0.
          await change('590.06');
          expect(byTerminal('--apply')).toMatchObject({ exit: 0, out: expect.stringContaining('Nothing to do') });
        }, 300_000);

        it.each(['pending', 'deposited'])('months an earlier version provisioned by all the days of the week, October %s', async (status) => {
          const { b } = await october(monthly);
          expect([await owed(9), await owed(10)]).toEqual([none, three]);
          // October alone was charged. By hand, 3 days in 7 of 295.03 are 126.44, and of 75.00 are 32.14.
          await query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1 AND tax_type <> 'isn'`, [f.tenantId]);
          await query(
            `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, tax_type, jurisdiction, period_start, period_end, amount, due_date, status)
             SELECT $1, $2, x.tax, 'MX', x.first::date, x.last::date, x.amount::numeric, '2026-11-17', CASE WHEN x.first = '2026-10-01' THEN $3 ELSE 'pending' END
               FROM (VALUES ('imss_employer', '2026-09-01', '2026-09-30', '126.44'), ('imss_employer', '2026-10-01', '2026-10-31', '168.59'),
                            ('infonavit_employer', '2026-09-01', '2026-09-30', '32.14'), ('infonavit_employer', '2026-10-01', '2026-10-31', '42.86')) AS x(tax, first, last, amount)`,
            [f.tenantId, f.entityId, status]
          );
          const before = await stored();
          await provisioned(byRun);
          expect(codes(await repair())).toEqual([['skipped_unproven', ['quota_rows_left_as_they_were', 'quota_month_does_not_add_up']]]);
          expect(await stored()).toEqual(before);
          await provisioned(monthly);
          expect((await repair()).map((x) => [x.payRunId, x.outcome])).toEqual([[b, status === 'pending' ? 'resplit' : 'skipped_unproven']]);
          if (status === 'deposited') expect(await stored()).toEqual(before);
          else expect([await owed(9), await owed(10), await repair()]).toEqual([none, three, []]);
        });
      });

      it('something else that changes a row while it is written: the approval is refused and nothing of it stays', async () => {
        const run = await weekly('2026-10-12', '2026-10-18');
        await provisioned(byRun);
        // It throws even when nothing is refused: the trigger never outlives this transaction.
        await expect(withTransaction(async (client) => {
          await client.query(`CREATE FUNCTION pg_temp.one_cent_less() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN NEW.amount := NEW.amount - 0.01; RETURN NEW; END $f$`);
          await client.query(`CREATE TRIGGER one_cent_less BEFORE INSERT ON employer_tax_liabilities FOR EACH ROW EXECUTE FUNCTION pg_temp.one_cent_less()`);
          await client.query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1`, [run]);
          await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: run, approving: true }, client);
          throw new Error('nothing was refused');
        })).rejects.toMatchObject({ messageKey: { key: 'payrun.approve.quota_rows_not_as_planned', params: { id: run } } });
        expect(await stored()).toEqual([]);
        expect(codesOf(await approve(run, byRun))).toEqual([]);
      });
    });

    describe('a move whose approval the deposit of October refuses', () => {
      const LOST = 'quotas_no_paycheck_charges';
      const settlement = async (employee: string) => {
        const { runId, notices } = await calculated(inputOf(await newPeriod('2026-10-05', '2026-10-11', 'weekly'), employee, [salary(3000)]));
        return { runId, last: (notices[0] as { last_day: string }).last_day };
      };

      it.each<[Mode]>([[byRun], [monthly]])('does not cover the termination, before and after its run is calculated again; pending, it does: %s', async (mode) => {
        const r = await october(mode);
        const pending = await settlement(r.employee);
        expect(pending.last).toBe('paid');
        expect(codesOf(await approve(pending.runId, mode, true))).toEqual([]);

        await deposit(10);
        await expect(approve(r.a, mode)).rejects.toMatchObject({ messageKey: { key: 'payrun.approve.month_settled_meanwhile' } });
        // The one calculated before the deposit is told at its approval, and one calculated after it, from its calculation on.
        const after = await settlement(r.employee);
        expect(after.last).toBe('unpaid');
        const ofQuotas = async (runId: string) => codesOf(await approve(runId, mode, true)).filter((c) => c !== 'pasivo_ya_depositado_no_se_toca');
        const said = async () => [await ofQuotas(pending.runId), await ofQuotas(after.runId)];
        const uncovered = [['imss_patronal_en_cero', LOST], ['imss_patronal_en_cero']];
        expect(await said()).toEqual(uncovered);
        // A bonus of that week calculated meanwhile does not take September for charged either.
        const bonus = await calculated(inputOf(r.period, r.employee, [salary(500)], 'off_cycle'));
        expect(bonus.notices).toContainEqual(expect.objectContaining({ reason: 'quota_month_not_charged', month: '2026-09', because: 'settled', amount_employer: '295.03' }));

        expect((await r.moved()).map((n) => (n as { reason: string }).reason)).toContain('quota_month_not_charged');
        expect((await settlement(r.employee)).last).toBe('unpaid');
        expect(await said()).toEqual(uncovered);
      });

      it('a move approved before the deposit is a fact: September stays covered', async () => {
        const r = await october(byRun);
        await approve(r.a, monthly);
        await deposit(10);
        const later = await settlement(r.employee);
        expect(later.last).toBe('paid');
        expect(codesOf(await approve(later.runId, monthly))).toEqual([]);
      });

      it('the deposit is recorded while the settlement is calculated: read once it is committed', async () => {
        const r = await october(byRun);
        const { outcome } = await whileUncommitted(
          (client) => client.query(
            `UPDATE employer_tax_liabilities SET status = 'deposited', deposited_at = NOW() WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type <> 'isn'`, [f.tenantId, r.b]
          ),
          () => settlement(r.employee)
        );
        const run = (outcome as PromiseFulfilledResult<{ runId: string; last: string }>).value;
        // It did not wait, so it read October pending. Its approval comes after, and says it.
        expect(run.last).toBe('paid');
        expect(codesOf(await approve(run.runId, byRun))).toEqual(['imss_patronal_en_cero', LOST]);
      });
    });
  });

  it('each certified date counts once in the sheet, whichever run states it', async () => {
    const week: [string, string] = ['2026-09-28', '2026-10-04'];
    const leave = (from: string, days: number): Line => ({ ...leaveOfTwoDays, disability_from: from, days });
    /** The three runs of a week, by the leave the second and the third state, approved in this order. */
    const three = async (second: Line[], third: Line[], order: number[]) => {
      const period = await newPeriod(...week, 'weekly');
      const employee = await newEmployee('2025-01-06', { left: '2026-09-30', sbc: '500' });
      const nss = nssOf(hired);
      const runs = [(await calculated(inputOf(period, employee, [salary(5000)]))).runId];
      if (order[0] === 0) await approvePayRun(runs[0], f.userId, scope());
      await left(employee, '2026-10-03');
      runs.push((await calculated(inputOf(period, employee, [salary(2000), ...second], 'off_cycle'))).runId);
      runs.push((await calculated(inputOf(period, employee, [salary(1000), ...third], 'off_cycle'))).runId);
      expect(await charged(runs[2])).toMatchObject({ worker: '0.00', employer: '0.00', housing: '0.00', credit: '0.00' });
      const seen: number[][][] = [];
      for (const i of order) {
        if (i !== 0 || order[0] !== 0) await approvePayRun(runs[i], f.userId, scope());
        seen.push([await workedAndLeave(9, nss), await workedAndLeave(10, nss)]);
      }
      return seen;
    };
    // B states 29 and 30 September; a third run with nothing to charge changes no column.
    expect(await three([leave('2026-09-29', 2)], [], [0, 1, 2])).toEqual([[[3, 0], [0, 0]], [[1, 2], [3, 0]], [[1, 2], [3, 0]]]);
    // Only the third states 2 October, a day the second charged.
    expect(await three([], [leave('2026-10-02', 1)], [0, 1, 2])).toEqual([[[3, 0], [0, 0]], [[3, 0], [3, 0]], [[3, 0], [2, 1]]]);
    // One date stated by each, and the leave of the third across the two months.
    expect((await three([leave('2026-09-29', 1)], [leave('2026-09-30', 2)], [0, 1, 2]))[2]).toEqual([[1, 2], [2, 1]]);
    // Alone, the third has no day.
    expect(await three([leave('2026-09-29', 2)], [], [2, 1, 0])).toEqual([[[0, 0], [0, 0]], [[0, 0], [3, 0]], [[1, 2], [3, 0]]]);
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

  it.each<[string, string, string | null]>([
    ['into February', '2026-02-20', '2026-01-10'], ['to another day of January', '2026-01-12', '2026-01-10'],
    ['taken away', '', '2026-01-10'], ['of someone who had not left, into January', '2026-01-10', null],
  ])('a termination date corrected after the approval, %s: the payroll CFDI states the base the paycheck was calculated with', async (_name, corrected, first) => {
    // Paid for 19 to 25 January or, who had not left, for the week that begins on 2 February.
    const week: [string, string] = first ? ['2026-01-19', '2026-01-25'] : ['2026-02-02', '2026-02-08'];
    const employee = await newEmployee('2025-01-06', { left: first ?? undefined, sbc: '3000' });
    const { runId } = await calculated(inputOf(await newPeriod(...week, 'weekly'), employee, [salary(8000)]));
    await approvePayRun(runId, f.userId, scope());
    if (first) expect((await charged(runId)).quota_days).toMatchObject({ days: 0, left: first });
    await query(`UPDATE employees SET termination_date = NULLIF($3, '')::date WHERE id = $1 AND tenant_id = $2`, [employee, f.tenantId, corrected]);
    const { xml } = await generateAndStampCfdiNomina((await charged(runId)).id, { tenantId: f.tenantId, userId: f.userId }, scope());
    expect(xml).toContain(`SalarioBaseCotApor="${first ? '2828.50' : '2932.75'}"`);
  });
});
