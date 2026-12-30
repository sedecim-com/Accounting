import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import pg from 'pg';
import Decimal from 'decimal.js';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { addCalendarDays } from '../../src/utils/calendar-date.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { calculatePaycheck } from '../../src/services/payroll/common/paycheck-service.js';
import { setEntityMinimumWageZone } from '../../src/services/payroll/mx/minimum-wage-zone.js';

// ============================================================
// OVERTIME OF A MINIMUM-WAGE WORKER IS EXEMPT IN FULL (#196, MNE-001-633)
//
// LISR art. 93 fr. I gives 50 % up to 5 UMA a week to «los demás
// trabajadores» (migration 164 quotes that sentence); the corpus summary
// (`normas/fiscal-mx.md:97`, docs/historical-documents.md) records the 100 % of the minimum-wage worker.
// The worker earns the minimum when the contractual daily wage (annual_salary
// / 365, as the finiquito reads it) is at most the daily minimum of their zone
// on the payment date: the employee's zone, else the entity's, else general.
//
// Against a migrated database. 2026 figures (tax_parameters, migration 074):
// general minimum 315.04, border 440.87, UMA 117.31 from February. A July
// quincena paid on the 15th: 15/7 weeks, 9 × 15/7 = 19.29 hours, cap
// 5 × 117.31 × 15/7 = 1 256.89. Double-paid hour = daily / 8 × 2.
//
//   general minimum, 315.04 a day: salary 15 × 315.04 = 4 725.60;
//     19 h × 315.04 / 8 × 2 = 1 496.44 of overtime.
//     develop: 50 % = 748.22 exempt, ISR base 5 473.82. By hand: 1 496.44
//     exempt, base 4 725.60.
//   border minimum, 440.87 a day: salary 15 × 440.87 = 6 613.05;
//     19 h × 440.87 / 8 × 2 = 2 094.13 of overtime.
//     50 % = 1 047.07 exempt, base 6 613.05 + 1 047.06 = 7 660.11. In the
//     border zone, by hand: 2 094.13 exempt, base 6 613.05.
//   one cent above the general minimum, 315.05 a day: salary 4 725.75; the
//     same 1 496.44 of overtime stays at 50 %: base 4 725.75 + 748.22 = 5 473.97.
// ============================================================

/** 365 days of the contractual daily wage: the divisor `salarioDiarioDesdeSueldoAnual` uses. */
const annualOf = (daily: string): string => new Decimal(daily).times(365).toFixed(2);

describe('the overtime of a worker who earns the minimum wage of their zone is exempt in full', () => {
  let f: Fixture;
  let scheduleId: string;
  /** The first day of the quincena of each run. */
  const firstDay: Record<string, string> = {};

  async function employee(number: string, daily: string | null, zone: 'northern_border' | null = null): Promise<string> {
    const id = uuidv4();
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
         tipo_regimen_sat, pay_schedule_id, salary_type, currency_code, annual_salary, minimum_wage_zone)
       VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba',
         '2024-01-01', 'active', 'MX', 'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901',
         '470.0000', '01', '02', $5, 'salary', 'MXN', $6, $7)`,
      [id, f.tenantId, f.entityId, number, scheduleId, daily === null ? null : annualOf(daily), zone]
    );
    return id;
  }

  /** A fresh quincena of 2026 paid on its last day, and a regular run in it. */
  async function runIn(month: number, half: 1 | 2 = 1): Promise<string> {
    const mm = String(month).padStart(2, '0');
    const [start, end] = half === 1 ? [`2026-${mm}-01`, `2026-${mm}-15`] : [`2026-${mm}-16`, `2026-${mm}-30`];
    const periodId = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId, start, end]
    );
    const runId = uuidv4();
    await query(
      `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
       VALUES ($1, $2, $3, 'regular', 'calculating', 2026, $4)`,
      [runId, f.tenantId, periodId, f.userId]
    );
    firstDay[runId] = start;
    return runId;
  }

  /**
   * «ISR base / exempt overtime» of one paycheck with a salary and 19 overtime
   * hours: 9, 9 and 1 in the three weeks from the first day of the quincena,
   * since the LFT limit is of each week (MNE-001-1318).
   */
  async function paycheck(employeeId: string, salary: number, overtime: number, run: string): Promise<string> {
    const nine = new Decimal(overtime).times(9).dividedBy(19).toDecimalPlaces(2);
    const r = await calculatePaycheck({
      tenant_id: f.tenantId,
      pay_run_id: run,
      employee_id: employeeId,
      earnings: [
        { earning_type: 'salary', amount: salary, cfdi_clave_sat: '001' },
        ...[nine, nine, new Decimal(overtime).minus(nine.times(2))].map((amount, i) => ({
          earning_type: 'overtime', amount: amount.toNumber(), hours: [9, 9, 1][i], cfdi_clave_sat: '019',
          overtime_week: addCalendarDays(firstDay[run], 7 * i),
        })),
      ],
    });
    const { rows } = await query<{ base: string; exempt: string }>(
      `SELECT p.taxable_wages_isr::text AS base, SUM(pe.isr_exempt_amount)::text AS exempt
         FROM paychecks p JOIN paycheck_earnings pe ON pe.paycheck_id = p.id
        WHERE p.id = $1 AND p.tenant_id = $2 AND pe.earning_type = 'overtime' GROUP BY p.id`,
      [r.paycheck_id, f.tenantId]
    );
    return `${rows[0].base} / ${rows[0].exempt}`;
  }

  /** Every statement sent to Postgres while `fn` runs. */
  async function statementsOf(fn: () => Promise<unknown>): Promise<number> {
    const spy = vi.spyOn(pg.Client.prototype, 'query');
    try {
      await fn();
      return spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
  }

  afterEach(() => vi.restoreAllMocks());

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-633 · minimum-wage overtime');
    await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    scheduleId = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId]
    );
  });

  it('ACCEPTANCE: the general minimum (entity zone never declared): 1 496.44 of overtime is all exempt', async () => {
    expect(await paycheck(await employee('MX-633-01', '315.04'), 4725.6, 1496.44, await runIn(3))).toBe('4725.60 / 1496.44');
  });

  it('ACCEPTANCE: the border minimum, the employee\'s own zone: 2 094.13 of overtime is all exempt', async () => {
    expect(await paycheck(await employee('MX-633-02', '440.87', 'northern_border'), 6613.05, 2094.13, await runIn(4))).toBe(
      '6613.05 / 2094.13'
    );
  });

  it('one cent above the minimum keeps the 50 % of everyone else: 748.22', async () => {
    expect(await paycheck(await employee('MX-633-03', '315.05'), 4725.75, 1496.44, await runIn(5))).toBe('5473.97 / 748.22');
  });

  it('without a contractual wage (annual_salary) the worker cannot be told to earn the minimum: 50 %', async () => {
    expect(await paycheck(await employee('MX-633-04', null), 4725.6, 1496.44, await runIn(6))).toBe('5473.82 / 748.22');
  });

  it('the border minimum in a general-zone entity is above the minimum: 50 %; declared border, 100 %', async () => {
    const worker = await employee('MX-633-05', '440.87');
    expect(await paycheck(worker, 6613.05, 2094.13, await runIn(7))).toBe('7660.11 / 1047.07');
    await setEntityMinimumWageZone(f.entityId, f.tenantId, 'northern_border', { userId: f.userId, tenantId: f.tenantId });
    const august = await runIn(8);
    expect(await paycheck(worker, 6613.05, 2094.13, august)).toBe('6613.05 / 2094.13');
  });

  it('cost: a worker above every zone\'s minimum sends nothing more; a minimum-wage worker, one statement', async () => {
    await setEntityMinimumWageZone(f.entityId, f.tenantId, 'general', { userId: f.userId, tenantId: f.tenantId });
    const above = await employee('MX-633-06', '500.00');
    const minimum = await employee('MX-633-07', '315.04');
    // One paycheck first, so that what the process reads once is already read.
    await paycheck(await employee('MX-633-08', '500.00'), 7500, 1496.44, await runIn(10));
    const runA = await runIn(9);
    const runB = await runIn(9, 2);
    const rich = await statementsOf(() => paycheck(above, 7500, 1496.44, runA));
    const poor = await statementsOf(() => paycheck(minimum, 4725.6, 1496.44, runB));
    // Round trips, measured on develop 5cbcf91c: 95 and 103 (the low wage
    // also reads the employment subsidy). The minimum-wage worker adds one
    // statement, the zone by primary key, which `query` sends in four round
    // trips (BEGIN, the tenant, the read, COMMIT). The other adds none.
    // MNE-001-924 adds one to the minimum-wage worker: the row of `paycheck_taxes`
    // with the IMSS quota the employer pays for them (LSS art. 36).
    // MNE-001-927 adds four round trips to each: the work-risk premium of the
    // registration, one statement through `query`; a run reads it once for all
    // its paychecks, these paychecks are calculated one by one.
    // MNE-001-945 adds four more to each, for the same reason: the panel key
    // imss_quota_rounding, one policy read per run.
    // MNE-001-1318 adds two to each: this overtime is three lines, one per week, so two rows more.
    // MNE-001-276 adds four to each: the ISR tariff is read by pay date and cached by it, so the
    // first paycheck of a new date reads the table once; the ones after it on that date do not.
    expect({ rich, poor }).toEqual({ rich: 109, poor: 122 });
  });

  // MNE-001-1316 (#1778) · the legal-minimum aguinaldo of the same worker, and
  // the option that taxes the overtime of the others. 15 × 315.04 = 4,725.60;
  // 30 UMA of 117.31 = 3,519.30. A worker of the whole year.
  describe('the legal-minimum benefits (MNE-001-1316)', () => {
    const answer = (key: string, value: string) => resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, key, value, f.userId);

    async function one(employeeId: string, run: string, earning: { earning_type: string; amount: number; hours?: number }): Promise<{ exempt: string; recorded: unknown }> {
      const r = await calculatePaycheck({ tenant_id: f.tenantId, pay_run_id: run, employee_id: employeeId, earnings: [earning] });
      await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1`, [run]);
      const { rows } = await query<{ exempt: string; recorded: unknown }>(
        `SELECT pe.isr_exempt_amount::text AS exempt, p.calculation_details -> 'minimum_wage_benefits_exempt' AS recorded
           FROM paychecks p JOIN paycheck_earnings pe ON pe.paycheck_id = p.id WHERE p.id = $1 AND p.tenant_id = $2`,
        [r.paycheck_id, f.tenantId]);
      return rows[0];
    }

    it('ACCEPTANCE: the 15-day aguinaldo is exempt whole; after a raise the year keeps the whole general cap', async () => {
      const worker = await employee('MX-1316-01', '315.04');
      const yearEndBonus = (amount: number) => ({ earning_type: 'aguinaldo', amount });
      expect(await one(worker, await runIn(1), yearEndBonus(4725.6))).toEqual({ exempt: '4725.60', recorded: { aguinaldo: '4725.60' } });
      // At the minimum wage the year's minimum is used up; above it, fr. I used no room of fr. XIV.
      expect(await one(worker, await runIn(1, 2), yearEndBonus(1000))).toEqual({ exempt: '0.00', recorded: null });
      await query('UPDATE employees SET annual_salary = $2 WHERE id = $1', [worker, annualOf('500.00')]);
      expect(await one(worker, await runIn(11), yearEndBonus(3000))).toEqual({ exempt: '3000.00', recorded: null });
      expect(await one(worker, await runIn(11, 2), yearEndBonus(3000))).toEqual({ exempt: '519.30', recorded: null });
      expect((await one(await employee('MX-1316-02', '315.05'), await runIn(12), yearEndBonus(4725.6))).exempt).toBe('3519.30');
    });

    it('above the legal minimum, minimum_wage_benefit_excess decides between 4,725.60 and 8,244.90', async () => {
      const forty = { earning_type: 'aguinaldo', amount: 12601.6 };
      expect((await one(await employee('MX-1316-03', '315.04'), await runIn(12, 2), forty)).exempt).toBe('4725.60');
      await answer('minimum_wage_benefit_excess', 'general_cap_on_the_excess');
      expect(await one(await employee('MX-1316-04', '315.04'), await runIn(10, 2), forty)).toEqual({ exempt: '8244.90', recorded: { aguinaldo: '4725.60' } });
    });

    it('ACCEPTANCE: with taxed_in_full, four double hours of a minimum-wage worker are exempt and those of the others taxed', async () => {
      await answer('overtime_isr_exemption', 'taxed_in_full');
      const four = { earning_type: 'overtime', amount: 315.04, hours: 4 };
      expect((await one(await employee('MX-1316-05', '315.04'), await runIn(3, 2), four)).exempt).toBe('315.04');
      expect((await one(await employee('MX-1316-06', '315.05'), await runIn(4, 2), four)).exempt).toBe('0.00');
    });
  });
});
