import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase, query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun, type PayRunInput } from '../../src/services/payroll/common/pay-run-service.js';
import { legalParameterAt } from '../../src/services/jurisdiction/legal-parameters.js';
import { staleAnnualParameters } from '../../src/services/payroll/mx/annual-parameters.js';

// ============================================================
// MNE-001-638 (#953) · THE EMPLOYMENT SUBSIDY OF 2027
//
// On the MIGRATED catalogue, nothing loaded here: before migration 429 a
// paycheck paid in January 2027 takes the rate and the cap of 2026. The decree
// of DOF 28-12-2026 (note 5809124), in force from 1 January 2027: 17.13 % of
// the monthly UMA for a monthly income of at most 12,699.39, and 17.82 % in
// January, when the UMA is still the one of 2026 (its Segundo transitorio).
//
// WORKED BY HAND. The month: 3,566.22 × 17.82 % = 635.5004 = 635.50, and a
// fortnight 635.50 × 15 / 30.4 = 313.5691 = 313.57. With the rate of 2026 they
// were 535.65 and 264.30.
//
//   Fortnight of 5,500.00: 207.75 + (5,500.00 − 3,537.16) × 10.88 % = 421.31.
//     Withheld 421.31 − 313.57 = 107.74 (157.01 with the rate of 2026).
//   Fortnight of 6,000.00: 207.75 + 2,462.84 × 10.88 % = 475.71. It is 12,160.00
//     a month (× 30.4 / 15), over the cap of 2026 and within the one of 2027:
//     withheld 475.71 − 313.57 = 162.14 (475.71 with the cap of 2026).
//     SBC 420.80, IMSS 4.13 + 15.78 + 23.67 + 39.45 + 71.01 = 154.04 and
//     net 6,000.00 − 162.14 − 154.04 = 5,683.82.
//   Month of 11,000.00: 420.95 + (11,000.00 − 7,168.52) × 10.88 % = 837.82.
//     Withheld 837.82 − 635.50 = 202.32 (302.17 with the rate of 2026).
//   Month of 12,699.39, exactly the cap: 1,011.68 + (12,699.39 − 12,598.03) ×
//     16 % = 1,027.90; withheld 392.40. One cent more, 12,699.40: 1,027.90 whole.
//   Minimum wage of 2027, 348.12 a day: 15 days are 5,221.80 and nothing is
//     withheld (LISR art. 96); it causes 313.57. A month of 31 days, 10,791.72,
//     causes 635.50.
// ============================================================

type Frequency = 'quincenal' | 'monthly';
interface Period { start: string; end: string; pay: string; frequency: Frequency }
interface Worker { daily: string; sbc: string; wage: number }
interface Paid { tariff: string; subsidy: string; withheld: string; imss: string; net: string; note: string }

const JANUARY_FORTNIGHT: Period = { start: '2027-01-01', end: '2027-01-15', pay: '2027-01-15', frequency: 'quincenal' };
const JANUARY: Period = { start: '2027-01-01', end: '2027-01-31', pay: '2027-01-29', frequency: 'monthly' };
const DECEMBER: Period = { start: '2026-12-01', end: '2026-12-31', pay: '2026-12-31', frequency: 'monthly' };

let f: Fixture;
let serial = 0;

/** One run of one worker, on a schedule of its own. */
async function run(p: Period, w: Worker): Promise<string> {
  serial += 1;
  const [scheduleId, employeeId, periodId] = [uuidv4(), uuidv4(), uuidv4()];
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, $4, $5, 'MX', $6, true)`,
    [scheduleId, f.tenantId, f.entityId, `Schedule ${serial}`, p.frequency, p.start]
  );
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, status,
       country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat, pay_schedule_id, salary_type,
       currency_code, annual_salary)
     VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2025-06-01', 'active', 'MX', 'XAXX010101000',
       'XAXX010101HDFXXX01', $5, $6, '01', '02', $7, 'salary', 'MXN', ($8::numeric * 365)::numeric(14,2))`,
    [employeeId, f.tenantId, f.entityId, `MX-638-${serial}`, String(serial).padStart(11, '7'), w.sbc, scheduleId, w.daily]
  );
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft')`,
    [periodId, f.tenantId, scheduleId, p.start, p.end, p.pay, Number(p.pay.slice(0, 4))]
  );
  const input: PayRunInput = {
    tenant_id: f.tenantId, pay_period_id: periodId, created_by: f.userId,
    employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount: w.wage, cfdi_clave_sat: '001' }] }],
  };
  const scope = entityScope(f.tenantId, f.entityId);
  const runId = await createPayRun(input, scope);
  await calculatePayRun(runId, input, scope);
  return runId;
}

async function paid(p: Period, w: Worker): Promise<Paid> {
  const runId = await run(p, w);
  const { rows } = await query<Paid>(
    `SELECT p.isr_withheld::numeric(14,2)::text AS tariff, p.subsidio_empleo::numeric(14,2)::text AS subsidy,
            ($3::numeric - p.net_pay - p.imss_employee)::numeric(14,2)::text AS withheld,
            p.imss_employee::numeric(14,2)::text AS imss, p.net_pay::numeric(14,2)::text AS net,
            COALESCE((SELECT t.calculation_notes FROM paycheck_taxes t
                       WHERE t.paycheck_id = p.id AND t.tax_type = 'subsidio_empleo'), '') AS note
       FROM paychecks p WHERE p.pay_run_id = $1 AND p.tenant_id = $2`,
    [runId, f.tenantId, w.wage]
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

const law = async (key: string, onDate: string): Promise<string> => (await legalParameterAt('MX', key, onDate)).value;
const RATE = 'employment_subsidy.uma_monthly_rate';
const CAP = 'employment_subsidy.monthly_income_cap';

beforeAll(async () => {
  f = await crearInquilino('MNE-001-638 · employment subsidy of 2027');
  await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('a paycheck paid in January 2027 takes 17.82 % of the UMA of 2026', () => {
  it('a fortnight of 5,500.00 causes 313.57 and 107.74 is withheld', async () => {
    const p = await paid(JANUARY_FORTNIGHT, { daily: '366.67', sbc: '385.0000', wage: 5500 });
    expect(p).toMatchObject({ tariff: '421.31', subsidy: '313.57', withheld: '107.74' });
    expect(p.note).toContain('0.1782 × UMA mensual 3566.22 = 635.50 al mes, × 15 / 30.4');
  });

  it('a fortnight of 6,000.00, over the cap of 2026, now has the subsidy: net 5,683.82', async () => {
    expect(await paid(JANUARY_FORTNIGHT, { daily: '400.00', sbc: '420.8000', wage: 6000 }))
      .toMatchObject({ tariff: '475.71', subsidy: '313.57', withheld: '162.14', imss: '154.04', net: '5683.82' });
  });

  it('a month of 11,000.00 causes 635.50 and 202.32 is withheld', async () => {
    expect(await paid(JANUARY, { daily: '361.84', sbc: '380.0000', wage: 11000 }))
      .toMatchObject({ tariff: '837.82', subsidy: '635.50', withheld: '202.32' });
  });

  it('exactly the new cap, 12,699.39, has it whole; one cent more has none', async () => {
    const worker = { daily: '417.74', sbc: '438.0000' };
    expect(await paid(JANUARY, { ...worker, wage: 12699.39 })).toMatchObject({ tariff: '1027.90', subsidy: '635.50', withheld: '392.40' });
    expect(await paid(JANUARY, { ...worker, wage: 12699.4 })).toMatchObject({ tariff: '1027.90', subsidy: '0.00', withheld: '1027.90' });
  });

  it('the minimum wage of 2027 causes it and has nothing withheld: 313.57 a fortnight, 635.50 a month', async () => {
    const worker = { daily: '348.12', sbc: '365.7600' };
    expect(await paid(JANUARY_FORTNIGHT, { ...worker, wage: 5221.8 }))
      .toMatchObject({ tariff: '0.00', subsidy: '313.57', withheld: '0.00', net: '5221.80' });
    expect(await paid(JANUARY, { ...worker, wage: 10791.72 }))
      .toMatchObject({ tariff: '0.00', subsidy: '635.50', withheld: '0.00', net: '10791.72' });
  });
});

describe('the edge of the year is the payment date', () => {
  it('a month paid on 31 December 2026 keeps 15.02 % and the cap of 11,492.66', async () => {
    expect(await paid(DECEMBER, { daily: '361.84', sbc: '380.0000', wage: 11000 }))
      .toMatchObject({ tariff: '837.82', subsidy: '535.65', withheld: '302.17' });
    expect(await paid(DECEMBER, { daily: '378.07', sbc: '396.0000', wage: 11492.67 })).toMatchObject({ subsidy: '0.00' });
  });

  it('the second fortnight of December paid on 2 January 2027 takes the rate and the cap of January', async () => {
    const p = { start: '2026-12-16', end: '2026-12-31', pay: '2027-01-02', frequency: 'quincenal' as const };
    expect(await paid(p, { daily: '400.00', sbc: '420.0000', wage: 6000 })).toMatchObject({ tariff: '475.71', subsidy: '313.57' });
  });
});

describe('the rows by date', () => {
  it('the rate is 15.02 % until 31 December, 17.82 % in January and 17.13 % from 1 February 2027', async () => {
    expect(await Promise.all(['2026-12-31', '2027-01-01', '2027-01-31', '2027-02-01', '2027-12-31'].map((d) => law(RATE, d))))
      .toEqual(['0.1502', '0.1782', '0.1782', '0.1713', '0.1713']);
    expect(await Promise.all(['2026-12-31', '2027-01-01', '2027-12-31'].map((d) => law(CAP, d))))
      .toEqual(['11492.6600', '12699.3900', '12699.3900']);
  });

  it('February stays refused until its UMA is loaded, also a January period paid in February, and the UMA is told as due', async () => {
    const february = { start: '2027-02-01', end: '2027-02-15', pay: '2027-02-15', frequency: 'quincenal' as const };
    await expect(run(february, { daily: '400.00', sbc: '420.0000', wage: 6000 })).rejects.toMatchObject({ code: 'TAX_PARAMETERS_MISSING' });
    await expect(run({ ...JANUARY, pay: '2027-02-01' }, { daily: '361.84', sbc: '380.0000', wage: 11000 }))
      .rejects.toMatchObject({ code: 'TAX_PARAMETERS_MISSING' });
    expect((await staleAnnualParameters('2027-02-15')).map((s) => s.key)).toContain('uma.monthly');
  });
});
