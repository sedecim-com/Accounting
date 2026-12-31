import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase, query } from '../../src/database/connection.js';
import { entityScope, type EntityScope } from '../../src/database/scope.js';
import { registerPayRunCommand } from '../../src/cli/pay-run-command.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { approvePayRun, calculatePayRun, createPayRun, markPayRunPaid } from '../../src/services/payroll/common/pay-run-service.js';
import { postPayRunEntry } from '../../src/services/payroll/common/gl-posting-service.js';
import { voidPayRun } from '../../src/services/payroll/common/pay-run-void.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';

// ============================================================
// MNE-001-1245 (#1416) · AN APPROVED RUN THAT GAVE THE SUBSIDY OUTSIDE THE
// REGIME 02 HAS A WAY OUT
//
// Before MNE-001-1230 the calculation gave the employment subsidy to a retiree
// or a pensioner (regime 03 or 04). Such a run is made here as it was then in
// its figures: calculated with the regime 02, approved, and the worker's record
// changed to the regime they have. Not paid, it is voided and the period is
// paid again; paid, the system says how much ISR is missing and of whom.
//
// THE FIGURES, BY HAND (fortnight of 1 to 15 November 2026, subsidy 535.65 ×
// 15 / 30.4 = 264.30, the arithmetic of MNE-001-1230's spec):
//   3 000.00: ISR 173.28, nothing withheld: 173.28 is missing.
//   5 000.00: ISR 366.91, 102.61 withheld: 264.30 is missing.
// Synthetic data.
// ============================================================

let f: Fixture;
let scope: EntityScope;
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };

async function dryRun(id: string): Promise<{ exitCode?: number; err: string }> {
  const r: { exitCode?: number; err: string } = { err: '' };
  const { rows: [user] } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId]);
  const err = vi.spyOn(process.stderr, 'write').mockImplementation((c) => { r.err += String(c); return true; });
  try {
    const p = new Command('mnemosine');
    registerPayRunCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    await p.parseAsync(['node', 'mnemosine', 'pay-run', 'void', id, '--dry-run', '-e', f.entityId, '-t', f.tenantId, '-u', user.email]);
  } finally {
    err.mockRestore();
  }
  return r;
}

interface Worker { number: string; wage: number }
/** A period with its workers, recorded in the regime 02; `run()` pays it, approved. */
async function fortnight(workers: Worker[]): Promise<{ run: () => Promise<string> }> {
  const [scheduleId, periodId] = [uuidv4(), uuidv4()];
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, $4, 'quincenal', 'MX', '2026-01-01', true)`, [scheduleId, f.tenantId, f.entityId, `Fortnight ${workers[0].number}`]);
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, '2026-11-01', '2026-11-15', '2026-11-15', 2026, 'draft')`, [periodId, f.tenantId, scheduleId]);
  const employee_inputs: Array<{ employee_id: string; earnings: Array<{ earning_type: string; amount: number; cfdi_clave_sat: string }> }> = [];
  for (const w of workers) {
    const id = uuidv4();
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, status, country_code,
         rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat, tipo_contrato_sat, pay_schedule_id, salary_type, currency_code)
       VALUES ($1, $2, $3, $4, 'Synthetic', 'Person', '2024-01-01', 'active', 'MX', 'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901',
         '330.0000', '01', '02', '01', $5, 'salary', 'MXN')`, [id, f.tenantId, f.entityId, w.number, scheduleId]);
    employee_inputs.push({ employee_id: id, earnings: [{ earning_type: 'salary', amount: w.wage, cfdi_clave_sat: '001' }] });
  }
  return {
    run: async () => {
      const input = { tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: f.userId, employee_inputs };
      const id = await createPayRun(input, scope);
      await calculatePayRun(id, input, scope);
      await approvePayRun(id, f.userId, scope);
      return id;
    },
  };
}
const record = (number: string, regime: string | null, contract: string | null = '01') =>
  query('UPDATE employees SET tipo_regimen_sat = $3, tipo_contrato_sat = $4 WHERE tenant_id = $1 AND employee_number = $2', [f.tenantId, number, regime, contract]);
const figures = async (run: string) =>
  (await query<{ row: string }>(
    `SELECT concat_ws(' ', e.employee_number, p.isr_withheld::numeric(14,2)::text, p.subsidio_empleo::numeric(14,2)::text) AS row
       FROM paychecks p JOIN employees e ON e.id = p.employee_id
      WHERE p.pay_run_id = $1 AND p.tenant_id = $2 ORDER BY e.employee_number COLLATE "C"`, [run, f.tenantId])).rows.map((r) => r.row);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1245 · way out of the subsidy outside regime 02');
  scope = entityScope(f.tenantId, f.entityId);
  await loadClassOneRiskPremium(f.tenantId, f.entityId);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
}, 180_000);

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('MNE-001-1245 · an approved run that gave the subsidy to a retiree', () => {
  it('NOT PAID: it is voided, its entries reversed, and the period is paid again without the subsidy', async () => {
    const period = await fortnight([{ number: 'MX-1245-A', wage: 3000 }]);
    const before = await period.run();
    expect(await figures(before)).toEqual(['MX-1245-A 173.28 264.30']);
    await postPayRunEntry(before, f.userId, f.tenantId, f.entityId, 'check');
    await record('MX-1245-A', '03');
    expect((await voidPayRun(scope, before, { userId: f.userId, reason: 'Subsidy given to a retiree' })).reversals).toHaveLength(2);
    expect(await figures(await period.run())).toEqual(['MX-1245-A 173.28 0.00']);
  }, 120_000);

  it('PAID: the refusal says how much ISR is missing and of whom, by employee number, and writes nothing', async () => {
    const period = await fortnight([
      { number: 'MX-1245-B', wage: 3000 }, { number: 'MX-1245-C', wage: 5000 },
      { number: 'MX-1245-D', wage: 5000 }, { number: 'MX-1245-E', wage: 5000 },
    ]);
    const id = await period.run();
    await markPayRunPaid(id, scope);
    await record('MX-1245-B', '03');
    await record('MX-1245-C', '04');
    await record('MX-1245-D', '09', '09');
    // None on record is read as wages, as the calculation reads it: the subsidy was theirs.
    await record('MX-1245-E', null, null);
    const said = await dryRun(id);
    expect(said.exitCode).toBe(5);
    expect(said.err).toContain('Missing, by employee: MX-1245-B 173.28; MX-1245-C 264.30; MX-1245-D 264.30. What another');
    expect(said.err).toContain('CFF arts. 6 and 26 fr. I');
    expect(said.err).toContain('CFF art. 32');
    expect(said.err).not.toContain('MX-1245-E');
    expect(said.err).not.toContain('Synthetic');
    expect((await query('SELECT status FROM pay_runs WHERE id = $1 AND tenant_id = $2', [id, f.tenantId])).rows).toEqual([{ status: 'paid' }]);

    // A subsidy handed over in cash is missing too: 173.28 not withheld and 91.02 given.
    await query(
      `UPDATE paychecks SET subsidio_entregado_efectivo = 91.02 WHERE pay_run_id = $1 AND tenant_id = $2
          AND employee_id = (SELECT id FROM employees WHERE tenant_id = $2 AND employee_number = 'MX-1245-B')`, [id, f.tenantId]);
    expect((await dryRun(id)).err).toContain('MX-1245-B 264.30; MX-1245-C 264.30; MX-1245-D 264.30. Of what is listed, 91.02 was subsidy handed over in cash.');

    // A worker whose record is of a sister company today is not named to this one, nor is their cash.
    const sister = await crearEntidadHermana(f, 'MNE-001-1245 · sister');
    const move = (number: string, entityId: string) =>
      query('UPDATE employees SET entity_id = $3 WHERE tenant_id = $1 AND employee_number = $2', [f.tenantId, number, entityId]);
    await move('MX-1245-B', sister.entityId);
    const ours = await dryRun(id);
    expect(ours.exitCode).toBe(5);
    expect(ours.err).toContain('Missing, by employee: MX-1245-C 264.30; MX-1245-D 264.30. One more paycheck of the run gave the subsidy to a worker ' +
      'who is of another company today, and it is not in this list. What another');
    expect(ours.err).not.toContain('MX-1245-B');
    expect(ours.err).not.toContain('91.02');
    await move('MX-1245-B', f.entityId);

    // Their record was the wrong one: nothing is missing, and a paid run is refused as any other.
    for (const n of ['B', 'C', 'D']) await record(`MX-1245-${n}`, '02');
    const plainly = await dryRun(id);
    expect(plainly.exitCode).toBe(5);
    expect(plainly.err).toMatch(/pay-run create --period [0-9a-f-]{36} --type correction/);
    expect(plainly.err).not.toContain('Missing');
  }, 120_000);
});
