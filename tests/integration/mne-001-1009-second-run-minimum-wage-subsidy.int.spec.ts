import { describe, it, expect, beforeAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';

// ============================================================
// MNE-001-1009 (#1076) · A SECOND RUN OF THE PERIOD OF WHO EARNS THE MINIMUM
// WAGE IS WITHHELD WITH THE SUBSIDY THE FIRST CAUSED
//
// LISR art. 96, first paragraph, spares from withholding whoever earns only
// the minimum wage in the month; the subsidy that fortnight causes (264.30)
// has nothing to be credited against (MNE-001-923). When a bonus or an
// off-cycle payment of the same period follows, the period is no longer
// «únicamente» the minimum and the tariff takes its whole base (the default
// of `minimum_wage_isr_exemption`). The decree applies the subsidy against
// the ISR of the month; the second run withheld the whole tariff without it.
//
// THE FIGURES ARE WORKED BY HAND. Fortnight 1–15 November 2026, paid on the
// 15th; minimum wage 315.04 (general zone), so the minimum of the period is
// 4 725.60. Quincenal tariff, bracket 3 (3 537.16 – 6 216.15; 207.75 plus
// 10.88 %), bracket 2 (416.71 – 3 537.15; 7.95 plus 6.4 %). Subsidy 535.65 ×
// 15 / 30.4 = 264.30 for a monthly income of at most 11 492.66.
//
//   regular 4 725.60: ISR 0.00 (art. 96), subsidy caused 264.30, credited 0.
//   a bonus of 500.00 apart: the period's base is 5 225.60, monthly 10 590.55
//     (÷ 15 × 30.4) or 10 451.20 (× 2), under the cap: the period is due its
//     264.30. Tariff 207.75 + 1 688.44 × 0.1088 = 391.4503 → 391.45.
//     develop: 391.45 withheld, the subsidy of the period never credited.
//     by the decree: 391.45 − 264.30 = 127.15, what one paycheck of
//     5 225.60 withholds.
//   a bonus of 1 100.00 apart: base 5 825.60, monthly 11 806.55 / 11 651.20,
//     over the cap. Tariff 207.75 + 2 288.44 × 0.1088 = 456.73.
//     recompute_on_combined_income (default of #430): the period is due no
//     subsidy, 456.73 (unchanged, as MNE-001-923's spec asserts).
//     none_on_separate_paycheck: the regular paycheck keeps its own 264.30,
//     so 456.73 − 264.30 = 192.43; develop withheld 456.73.
//   a third run of 200.00: base 5 425.60, tariff 207.75 + 1 888.44 × 0.1088
//     = 413.21; less the 391.45 the period carries: 21.76, the subsidy not
//     credited twice.
//   minimum_wage_part_never_taxed, a bonus of 500.00: the tariff on the
//     excess, 7.95 + 83.29 × 0.064 = 13.28, absorbed by the 264.30: 0.00,
//     as one paycheck of 5 225.60 under that answer.
// ============================================================

type Earning = { earning_type: string; amount: number; cfdi_clave_sat: string };
type RunType = 'regular' | 'bonus' | 'off_cycle';
interface Paycheck { isr: string; subsidy: string; net: string; details: Record<string, unknown> }
interface Worker { id: string; f: Fixture; scheduleId: string }

describe('a second run of the period of a minimum-wage worker carries the subsidy the first caused (MNE-001-1009)', () => {
  const salary = (amount: number): Earning => ({ earning_type: 'salary', amount, cfdi_clave_sat: '001' });
  const bonus = (amount: number): Earning => ({ earning_type: 'bonus', amount, cfdi_clave_sat: '038' });
  let f: Fixture;
  let serial = 0;

  async function company(name: string): Promise<Fixture> {
    const fx = await crearInquilino(name);
    await loadClassOneRiskPremium(fx.tenantId, fx.entityId); // MNE-001-927
    await seedPolicies({ tenantId: fx.tenantId, entityId: fx.entityId });
    return fx;
  }

  /** A worker paid 315.04 a day by contract, SBC 330.57, on a fortnightly calendar of their own. */
  async function worker(at: Fixture = f): Promise<Worker> {
    const [id, scheduleId] = [uuidv4(), uuidv4()];
    serial += 1;
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $4, 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, at.tenantId, at.entityId, `Quincenal 1009-${serial}`]
    );
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
         tipo_regimen_sat, pay_schedule_id, salary_type, currency_code, annual_salary)
       VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2024-01-01', 'active', 'MX', 'XAXX010101000',
         'XAXX010101HDFXXX01', $5, '330.5700', '01', '02', $6, 'salary', 'MXN', $7)`,
      [id, at.tenantId, at.entityId, `MX-1009-${serial}`, String(serial).padStart(11, '6'), scheduleId,
        new Decimal('315.04').times(365).toFixed(2)]
    );
    return { id, f: at, scheduleId };
  }

  async function period(w: Worker, [start, end]: [string, string] = ['2026-11-01', '2026-11-15']): Promise<string> {
    const id = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
      [id, w.f.tenantId, w.scheduleId, start, end]
    );
    return id;
  }

  /** One paycheck through the services of `pay-run create` and `pay-run calculate`. */
  async function paid(w: Worker, periodId: string, runType: RunType, earnings: Earning[]): Promise<Paycheck> {
    const input = {
      tenant_id: w.f.tenantId, pay_period_id: periodId, run_type: runType,
      created_by: w.f.userId, employee_inputs: [{ employee_id: w.id, earnings }],
    };
    const scope = entityScope(w.f.tenantId, w.f.entityId);
    const runId = await createPayRun(input, scope);
    await calculatePayRun(runId, input, scope);
    const { rows } = await query<Paycheck>(
      `SELECT isr_withheld::numeric(14,2)::text AS isr, subsidio_empleo::numeric(14,2)::text AS subsidy,
              net_pay::numeric(14,2)::text AS net, calculation_details AS details
         FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`,
      [runId, w.f.tenantId]
    );
    return rows[0];
  }

  /** What the payroll CFDI declares as ISR retained (Deduccion 002): the ISR less the subsidy, never below zero. */
  const retained = (p: Paycheck): string => Decimal.max(0, new Decimal(p.isr).minus(p.subsidy)).toFixed(2);

  beforeAll(async () => {
    f = await company('MNE-001-1009 · second run of a minimum-wage worker');
  });

  it('ACCEPTANCE: a bonus of 500.00 paid apart withholds 127.15, not 391.45, as one paycheck of 5 225.60 does', async () => {
    const w = await worker();
    const p = await period(w);
    const first = await paid(w, p, 'regular', [salary(4725.6)]);
    expect({ isr: first.isr, subsidy: first.subsidy, net: first.net }).toEqual({ isr: '0.00', subsidy: '264.30', net: '4725.60' });

    const apart = await paid(w, p, 'bonus', [bonus(500)]);
    // develop: isr 391.45, subsidy 0.00, net 108.55.
    expect({ isr: apart.isr, subsidy: apart.subsidy, net: apart.net, retained: retained(apart) })
      .toEqual({ isr: '127.15', subsidy: '0.00', net: '372.85', retained: '127.15' });
    expect(apart.details.minimum_wage_isr_exemption).toMatchObject({
      treatment: 'tariff_on_whole_base', taxable_of_period: '5225.60', subsidy_credited_from_paychecks_not_withheld: '264.30',
    });
    expect(apart.details.separate_payment_isr).toMatchObject({
      treatment: 'period_accumulated_base', other_isr: '0.00', isr_of_period: '127.15',
    });
    // The ISR row says where the 264.30 came from.
    const { rows } = await query<{ notes: string }>(
      `SELECT t.calculation_notes AS notes FROM paycheck_taxes t JOIN paychecks c ON c.id = t.paycheck_id
        WHERE c.tenant_id = $1 AND c.employee_id = $2 AND t.tax_type = 'isr' AND c.isr_withheld > 0`,
      [w.f.tenantId, w.id]
    );
    expect(rows[0].notes).toContain('credited subsidy 264.30 caused by paychecks of the period not withheld (LISR art. 96');

    // The same income in one paycheck.
    const one = await paid(w, await period(w, ['2026-10-16', '2026-10-31']), 'regular', [salary(4725.6), bonus(500)]);
    expect(retained(one)).toBe('127.15');
  });

  it('an off-cycle run of the period is the same second run: 127.15', async () => {
    const w = await worker();
    const p = await period(w);
    await paid(w, p, 'regular', [salary(4725.6)]);
    const apart = await paid(w, p, 'off_cycle', [bonus(500)]);
    expect({ isr: apart.isr, subsidy: apart.subsidy }).toEqual({ isr: '127.15', subsidy: '0.00' });
  });

  it('whichever run is calculated first, the period withholds 127.15', async () => {
    const w = await worker();
    const p = await period(w);
    // Alone, the bonus is within the minimum: nothing withheld, its subsidy caused.
    const bonusFirst = await paid(w, p, 'bonus', [bonus(500)]);
    expect({ isr: bonusFirst.isr, subsidy: bonusFirst.subsidy }).toEqual({ isr: '0.00', subsidy: '264.30' });
    const regular = await paid(w, p, 'regular', [salary(4725.6)]);
    // develop: 391.45.
    expect({ isr: regular.isr, subsidy: regular.subsidy, retained: retained(regular) })
      .toEqual({ isr: '127.15', subsidy: '0.00', retained: '127.15' });
  });

  it('a third run does not credit the same subsidy twice: 21.76', async () => {
    const w = await worker();
    const p = await period(w);
    await paid(w, p, 'regular', [salary(4725.6)]);
    expect((await paid(w, p, 'bonus', [bonus(500)])).isr).toBe('127.15');
    const third = await paid(w, p, 'off_cycle', [bonus(200)]);
    expect({ isr: third.isr, subsidy: third.subsidy }).toEqual({ isr: '21.76', subsidy: '0.00' });
    expect(third.details.minimum_wage_isr_exemption).not.toHaveProperty('subsidy_credited_from_paychecks_not_withheld');
  });

  it('over the cap, the default of #430 is due no subsidy: 456.73; none_on_separate_paycheck keeps the regular one: 192.43', async () => {
    const w = await worker();
    const p = await period(w);
    await paid(w, p, 'regular', [salary(4725.6)]);
    const apart = await paid(w, p, 'bonus', [bonus(1100)]);
    expect({ isr: apart.isr, subsidy: apart.subsidy }).toEqual({ isr: '456.73', subsidy: '0.00' });
    expect(apart.details.minimum_wage_isr_exemption).not.toHaveProperty('subsidy_credited_from_paychecks_not_withheld');

    const other = await company('MNE-001-1009 · no subsidy on the separate paycheck');
    await resolvePolicy(
      { tenantId: other.tenantId, entityId: other.entityId }, 'employment_subsidy_separate_run',
      'none_on_separate_paycheck', other.userId, 'MNE-001-1009 test'
    );
    const kept = await worker(other);
    const q = await period(kept);
    await paid(kept, q, 'regular', [salary(4725.6)]);
    // develop: 456.73.
    expect((await paid(kept, q, 'bonus', [bonus(1100)])).isr).toBe('192.43');
  });

  it('minimum_wage_part_never_taxed: the 13.28 of the excess is absorbed by the subsidy, as in one paycheck', async () => {
    const other = await company('MNE-001-1009 · the minimum part is never taxed');
    await resolvePolicy(
      { tenantId: other.tenantId, entityId: other.entityId }, 'minimum_wage_isr_exemption',
      'minimum_wage_part_never_taxed', other.userId, 'MNE-001-1009 test'
    );
    const w = await worker(other);
    const p = await period(w);
    await paid(w, p, 'regular', [salary(4725.6)]);
    // develop: 13.28.
    const apart = await paid(w, p, 'bonus', [bonus(500)]);
    expect({ isr: apart.isr, subsidy: apart.subsidy }).toEqual({ isr: '0.00', subsidy: '0.00' });
    expect(apart.details.minimum_wage_isr_exemption).toMatchObject({
      treatment: 'tariff_on_excess', subsidy_credited_from_paychecks_not_withheld: '13.28',
    });
  });
});
