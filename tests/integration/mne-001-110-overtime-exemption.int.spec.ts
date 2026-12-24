import { describe, it, expect, beforeAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { addCalendarDays } from '../../src/utils/calendar-date.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { calculatePaycheck } from '../../src/services/payroll/common/paycheck-service.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { entityScope } from '../../src/database/scope.js';
import { legalParameterAt } from '../../src/services/jurisdiction/legal-parameters.js';
import {
  OVERTIME_EXEMPT_CAP_KEY,
  OVERTIME_POLICY_KEY,
  OVERTIME_WEEKLY_HOURS_KEY,
} from '../../src/services/payroll/mx/isr-exemption.js';

// ============================================================
// OVERTIME IS EXEMPT BY LISR ART. 93 FR. I (#297, MNE-001-110)
//
// Against a migrated database, with no seeder: the share, the cap and the
// dated LFT limit come from migration 164, the UMA from the dated
// `tax_parameters` rows of 073, and the answer from the panel.
// ============================================================

describe('overtime is exempt by half up to 5 UMA a week, as the panel says', () => {
  let f: Fixture;
  let scheduleId: string;
  let employeeId: string;

  /** A 15-day period paid on its last day: 15/7 weeks of service. */
  async function periodPaidOn(payDate: string, start: string): Promise<string> {
    const periodId = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end,
         pay_date, tax_year, status)
       VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId, start, payDate]
    );
    return periodId;
  }

  async function runOn(periodId: string, runType = 'regular'): Promise<string> {
    const runId = uuidv4();
    await query(
      `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
       VALUES ($1, $2, $3, $4, 'calculating', 2026, $5)`,
      [runId, f.tenantId, periodId, runType, f.userId]
    );
    return runId;
  }

  async function runPaidOn(payDate: string, start: string): Promise<string> {
    return runOn(await periodPaidOn(payDate, start));
  }

  /** The overtime row's exempt part, for one paycheck calculated in `runId`, which then counts. */
  async function overtimeExemptIn(runId: string, amount: number, hours: number, overtime_week?: string): Promise<string> {
    const r = await calculatePaycheck({
      tenant_id: f.tenantId, pay_run_id: runId, employee_id: employeeId,
      earnings: [
        { earning_type: 'salary', amount: 6000, cfdi_clave_sat: '001' },
        { earning_type: 'overtime', amount, hours, overtime_week, cfdi_clave_sat: '019' },
      ],
    });
    await query(`UPDATE pay_runs SET status = 'calculated' WHERE id = $1`, [runId]);
    const { rows } = await query<{ exempt: string }>(
      `SELECT isr_exempt_amount::text AS exempt FROM paycheck_earnings
        WHERE paycheck_id = $1 AND earning_type = 'overtime'`,
      [r.paycheck_id]
    );
    return rows[0].exempt;
  }

  async function isrBaseOf(payDate: string, start: string): Promise<string> {
    const r = await calculatePaycheck({
      tenant_id: f.tenantId, pay_run_id: await runPaidOn(payDate, start), employee_id: employeeId,
      earnings: [
        { earning_type: 'salary', amount: 6000, cfdi_clave_sat: '001' },
        // 3 000.00 for 19 hours: 9, 9 and 1 in the three weeks from the first day (MNE-001-1318).
        ...[[1400, 9], [1400, 9], [200, 1]].map(([amount, hours], i) => ({
          earning_type: 'overtime', amount, hours, overtime_week: addCalendarDays(start, 7 * i), cfdi_clave_sat: '019',
        })),
      ],
    });
    const { rows } = await query<{ base: string; exempt: string }>(
      `SELECT p.taxable_wages_isr::text AS base, SUM(pe.isr_exempt_amount)::text AS exempt
         FROM paychecks p JOIN paycheck_earnings pe ON pe.paycheck_id = p.id
        WHERE p.id = $1 AND pe.earning_type = 'overtime' GROUP BY p.id`,
      [r.paycheck_id]
    );
    return `${rows[0].base} / ${rows[0].exempt}`;
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-110 · overtime exemption');
    await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    scheduleId = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code,
         first_period_start, is_active)
       VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId]
    );
    employeeId = uuidv4();
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
         tipo_regimen_sat, pay_schedule_id, salary_type, currency_code)
       VALUES ($1, $2, $3, 'MX-HE01', 'Trabajador', 'De Prueba',
         '2024-01-01', 'active', 'MX', 'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901',
         '400.0000', '01', '02', $4, 'salary', 'MXN')`,
      [employeeId, f.tenantId, f.entityId, scheduleId]
    );
  });

  it('the cap and the dated LFT limit are in legal_parameters, without running any seeder', async () => {
    const cap = await legalParameterAt('MX', OVERTIME_EXEMPT_CAP_KEY, '2026-07-15');
    expect([cap.value, cap.unit, cap.effectiveFrom]).toEqual(['5.0000', 'UMA', '2016-01-28']);
    expect((await legalParameterAt('MX', OVERTIME_WEEKLY_HOURS_KEY, '2027-12-31')).value).toBe('9.0000');
    expect((await legalParameterAt('MX', OVERTIME_WEEKLY_HOURS_KEY, '2030-01-01')).value).toBe('12.0000');
  });

  it('ACCEPTANCE: 3 000.00 of overtime in a July 2026 quincena exempts 5 × 117.31 × 15/7 = 1 256.89', async () => {
    expect(await isrBaseOf('2026-07-15', '2026-07-01')).toBe('7743.11 / 1256.89');
  });

  it('below the cap, the migrated 50 % decides: 1 000.00 of overtime in 8 hours exempts 500.00', async () => {
    expect(await overtimeExemptIn(await runPaidOn('2026-07-31', '2026-07-16'), 1000, 8)).toBe('500.00');
  });

  it('a regular and an off_cycle run of the same quincena share one cap and one LFT limit', async () => {
    const period = await periodPaidOn('2026-06-15', '2026-06-01');
    expect(await overtimeExemptIn(await runOn(period), 3000, 9, '2026-06-01')).toBe('1256.89');
    expect(await overtimeExemptIn(await runOn(period, 'off_cycle'), 1000, 5, '2026-06-08')).toBe('0.00');
    // The week of the 8th has 5 hours paid; 5 more pass its 9.
    await expect(overtimeExemptIn(await runOn(period, 'correction'), 500, 5, '2026-06-08')).rejects.toThrow(/has 10 hours .* over the limit: 1;/);
    await expect(overtimeExemptIn(await runOn(period, 'final'), 500, 5)).rejects.toThrow(/`overtime_week`/);
  });

  it('a run with an overtime line refused for its second employee writes no paycheck at all', async () => {
    const second = uuidv4();
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
         tipo_regimen_sat, pay_schedule_id, salary_type, currency_code)
       VALUES ($1, $2, $3, 'MX-HE02', 'Segunda', 'De Prueba',
         '2024-01-01', 'active', 'MX', 'XEXX010101000', 'XAXX010101HDFXXX02', '12345678902',
         '400.0000', '01', '02', $4, 'salary', 'MXN')`,
      [second, f.tenantId, f.entityId, scheduleId]
    );
    const runId = await runPaidOn('2026-05-15', '2026-05-01');
    await expect(
      calculatePayRun(
        runId,
        {
          tenant_id: f.tenantId,
          pay_period_id: '',
          created_by: f.userId,
          employee_inputs: [
            { employee_id: employeeId, earnings: [{ earning_type: 'overtime', amount: 900, hours: 9 }] },
            { employee_id: second, earnings: [{ earning_type: 'overtime', amount: 900 }] },
          ],
        },
        entityScope(f.tenantId, f.entityId)
      )
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', field: 'hours' });
    const { rows } = await query(`SELECT 1 FROM paychecks WHERE pay_run_id = $1`, [runId]);
    expect(rows).toHaveLength(0);
  });

  // MNE-001-1318 (#1782) · the limit is the week's, 9 hours in 2026.
  describe('the LFT limit, week by week', () => {
    const [first, second] = ['2026-02-02', '2026-02-09'];

    it('ACCEPTANCE: a fortnight with 14 hours in its first week is refused and writes nothing; 9 and 5 pass, and the week is stored', async () => {
      const period = await periodPaidOn('2026-02-15', first);
      const run = await runOn(period);
      const pay = (weeks: Array<[number, string?]>) => calculatePayRun(run, {
        tenant_id: f.tenantId, pay_period_id: period, created_by: f.userId,
        employee_inputs: [{ employee_id: employeeId, earnings: weeks.map(([hours, overtime_week]) => ({ earning_type: 'overtime', amount: hours * 100, hours, overtime_week })) }],
      }, entityScope(f.tenantId, f.entityId));
      const stored = async () => (await query<{ week: string; hours: string }>(
        `SELECT pe.overtime_week::text AS week, pe.hours::int AS hours FROM paycheck_earnings pe JOIN paychecks p ON p.id = pe.paycheck_id
          WHERE p.pay_run_id = $1 ORDER BY 1`, [run])).rows;
      await expect(pay([[14, first]])).rejects.toThrow(/from 2026-02-02 to 2026-02-08 has 14 hours .* over the limit: 5; they are paid triple and taxed whole/);
      await expect(pay([[14]])).rejects.toThrow(/`overtime_week`/);
      await expect(pay([[9, '2026-02-16']])).rejects.toThrow(/not after 2026-02-15/);
      expect(await stored()).toEqual([]);
      await pay([[9, first], [5, second]]);
      expect(await stored()).toEqual([{ week: first, hours: 9 }, { week: second, hours: 5 }]);
    });

    it('a week that straddles two pay periods has one limit', async () => {
      // The quincena after it begins on the 16th; the week of the 9th ended on the 15th, the one of the 16th is new.
      const next = await periodPaidOn('2026-02-28', '2026-02-16');
      await expect(overtimeExemptIn(await runOn(next), 500, 5, second)).rejects.toThrow(/has 10 hours/);
      expect(await overtimeExemptIn(await runOn(next, 'off_cycle'), 500, 5, '2026-02-23')).toBe('250.00');
      const march = await periodPaidOn('2026-03-15', '2026-03-01');
      await expect(overtimeExemptIn(await runOn(march), 500, 5, '2026-02-23')).rejects.toThrow(/has 10 hours/);
      await expect(overtimeExemptIn(await runOn(march, 'off_cycle'), 500, 5)).rejects.toThrow(/could have 10;/);
      await expect(overtimeExemptIn(await runOn(march, 'correction'), 500, 5, '2026-02-25')).rejects.toThrow(/share days/);
    });
  });

  it('with overtime_isr_exemption=taxed_in_full the overtime is taxed whole', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, OVERTIME_POLICY_KEY, 'taxed_in_full', f.userId);
    expect(await isrBaseOf('2026-08-15', '2026-08-01')).toBe('9000.00 / 0.00');
  });
});
