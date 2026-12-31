import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { keepDailySalaryDivisor365 } from './helpers/daily-salary-divisor.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { createPayRun, calculatePayRun, approvePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { postPayRunEntry } from '../../src/services/payroll/common/gl-posting-service.js';
import { drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { calculateFiniquito } from '../../src/services/payroll/mx/finiquito-calculator.js';

// ============================================================
// DECISION REVIEW #1502 · ONE AGUINALDO A YEAR (LFT art. 87), AGAINST POSTGRES
//
// The settlement reads the aguinaldo the employee was already paid in the
// termination year from the posted payroll: paycheck lines of type
// `aguinaldo` of a run whose entry is posted and not reversed.
//
// The issue's case, by hand: hired 2023-01-01, annual salary 182 500.00
// (500.00 a day), 15 days of aguinaldo, 7 500.00 paid as aguinaldo on
// 2026-12-15, termination 2026-12-28.
//   proportional 15 × 362 / 365 × 500 = 7 438.3562 (develop adds it)
//   already paid 7 500.00 → the concept is 0.00
// ============================================================

const PROPORTIONAL = '7438.3562';

interface Company {
  f: Fixture;
  employeeId: string;
  scheduleId: string;
}

async function company(f: Fixture): Promise<Company> {
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await keepDailySalaryDivisor365(f);
  await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
  await loadClassOneRiskPremium(f.tenantId, f.entityId);
  const scheduleId = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
    [scheduleId, f.tenantId, f.entityId]
  );
  const employeeId = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, rfc, curp, nss, sbc, annual_salary, riesgo_puesto,
       tipo_regimen_sat, pay_schedule_id, salary_type, currency_code)
     VALUES ($1, $2, $3, $5, 'Trabajador', 'De Prueba', '2023-01-01', 'active', 'MX',
       'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901', '524.6600', '182500.00', '01',
       '02', $4, 'salary', 'MXN')`,
    [employeeId, f.tenantId, f.entityId, scheduleId, `A-${employeeId.slice(0, 8)}`]
  );
  return { f, employeeId, scheduleId };
}

/** The first December fortnight, paid on the 15th: salary and the 7 500.00 aguinaldo. Approved, not posted. */
async function decemberBonusRun(c: Company): Promise<string> {
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, '2026-12-01', '2026-12-15', '2026-12-15', 2026, 'draft')`,
    [periodId, c.f.tenantId, c.scheduleId]
  );
  const input = {
    tenant_id: c.f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: c.f.userId,
    employee_inputs: [{
      employee_id: c.employeeId,
      earnings: [
        { earning_type: 'salary', amount: 7500, cfdi_clave_sat: '001' },
        { earning_type: 'aguinaldo', amount: 7500, cfdi_clave_sat: '002' },
      ],
    }],
  };
  const scope = entityScope(c.f.tenantId, c.f.entityId);
  const runId = await createPayRun(input, scope);
  await calculatePayRun(runId, input, scope);
  await approvePayRun(runId, c.f.userId, scope);
  return runId;
}

const settle = (c: Company) =>
  calculateFiniquito(
    {
      employee_id: c.employeeId,
      termination_date: '2026-12-28',
      last_paid_through: '2026-12-28',
      termination_reason: 'renuncia',
    },
    { tenantId: c.f.tenantId, entityId: c.f.entityId }
  );

let posted: Company;
let reversed: Company;

beforeAll(async () => {
  const root = await crearInquilino('#1502 · aguinaldo already paid');
  posted = await company(root);
  reversed = await company(await crearEntidadHermana(root, '#1502 · reversed run'));
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('Decision review #1502 — the settlement subtracts the aguinaldo the posted payroll already paid', () => {
  it('the issue case: approved is not paid yet, posted is, and the breakdown names the 7 500.00', async () => {
    const runId = await decemberBonusRun(posted);

    // Approved but not booked: it is not known paid, so nothing comes off.
    const approved = await settle(posted);
    expect(approved.aguinaldo_proportional_amount).toBe(PROPORTIONAL);
    expect(approved.aguinaldo_amount).toBe(PROPORTIONAL);
    expect(approved.aguinaldo_paid.taken_from).toBe('none');

    await postPayRunEntry(runId, posted.f.userId, posted.f.tenantId, posted.f.entityId);
    const r = await settle(posted);
    expect(r.aguinaldo_proportional_amount).toBe(PROPORTIONAL);
    expect(r.aguinaldo_amount).toBe('0.0000');
    expect(r.aguinaldo_paid).toEqual({
      amount: '7500.0000',
      posted_amount: '7500.0000',
      posted_paychecks: 1,
      declared_amount: null,
      declared_source: null,
      taken_from: 'posted_payroll',
    });
    expect(new Decimal(approved.total).minus(r.total).toFixed(4)).toBe(PROPORTIONAL);
  }, 120_000);

  it('a reversed entry is not a payment: the aguinaldo is owed again', async () => {
    const runId = await decemberBonusRun(reversed);
    const { journalEntryId } = await postPayRunEntry(runId, reversed.f.userId, reversed.f.tenantId, reversed.f.entityId);
    expect((await settle(reversed)).aguinaldo_amount).toBe('0.0000');

    const mirror = await reverseJournalEntry(journalEntryId, reversed.f.userId, { reason: '#1502 spec' });
    const r = await settle(reversed);
    expect(r.aguinaldo_amount).toBe(PROPORTIONAL);
    expect(r.aguinaldo_paid.posted_amount).toBe('0.0000');

    // MNE-001-1433: the reversal reversed in its turn, the bonus is paid and is not paid again.
    await reverseJournalEntry(mirror.id, reversed.f.userId, { reason: 'MNE-001-1433 spec' });
    expect(await settle(reversed)).toMatchObject({ aguinaldo_amount: '0.0000', aguinaldo_paid: { posted_amount: '7500.0000' } });
  }, 120_000);
});
