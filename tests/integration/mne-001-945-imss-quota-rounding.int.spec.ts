import { describe, it, expect, beforeAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { IMSS_QUOTA_ROUNDING_POLICY } from '../../src/services/payroll/mx/imss-quota-rounding.js';

// ============================================================
// MNE-001-945 (#1076) · THE IMSS QUOTAS IN DECIMAL, ROUNDED AS THE ENTITY ANSWERS
//
// No official text says how the SUA takes each branch to the cent, so the
// panel key `imss_quota_rounding` decides. `pay-run calculate`, fortnight 1 to
// 15 November 2026 (UMA 117.31, class I premium 0.54355 %), two workers with
// no annual salary loaded (so no minimum-wage rule applies). Hand figures:
//
//   SBC 330.57: worker 117.765563 → 117.77 by default; by branch
//     12.40 + 18.59 + 30.99 + 55.78 = 117.76. Employer 1 007.028772 → 1 007.03;
//     by branch 358.97 + 34.71 + 52.06 + 86.77 + 49.59 + 26.95 + 298.80 +
//     99.17 = 1 007.02.
//   SBC 874.42: worker 342.861525 → 342.86; by branch 31.35 + 32.79 + 49.19 +
//     81.98 + 147.56 = 342.87. Employer 2 354.460218 → 2 354.46 either way.
//   INFONAVIT 5 %: 874.42 × 15 × 0.05 = 655.815 → 655.82, either way.
// ============================================================

apartarCatalogos('mx_isn_tasas_estatales');

interface Paycheck { id: string; imssEe: string; imssEr: string; infonavit: string }

describe('the IMSS quotas of a fortnight reach the cent by the entity\'s answer (MNE-001-945)', () => {
  let f: Fixture;
  let serial = 0;

  /** One run of its own calendar, the two workers paid 1–15 November 2026. */
  async function fortnight(): Promise<Paycheck[]> {
    const scheduleId = uuidv4();
    const periodId = uuidv4();
    serial += 1;
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $4, 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId, `Quincenal 945-${serial}`]
    );
    const workers: string[] = [];
    for (const sbc of ['330.5700', '874.4200']) {
      const id = uuidv4();
      serial += 1;
      await query(
        `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
           hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat,
           work_state, pay_schedule_id, salary_type, currency_code)
         VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2024-01-01', 'active', 'MX', 'XAXX010101000',
           'XAXX010101HDFXXX01', $5, $6, '01', '02', 'JA', $7, 'salary', 'MXN')`,
        [id, f.tenantId, f.entityId, `MX-945-${serial}`, String(serial).padStart(11, '9'), sbc, scheduleId]
      );
      workers.push(id);
    }
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-11-01', '2026-11-15', '2026-11-15', 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId]
    );
    const input = {
      tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: f.userId,
      employee_inputs: workers.map((employee_id) => ({
        employee_id, earnings: [{ earning_type: 'salary', amount: 6000, cfdi_clave_sat: '001' }],
      })),
    };
    const scope = entityScope(f.tenantId, f.entityId);
    const runId = await createPayRun(input, scope);
    await calculatePayRun(runId, input, scope);
    const { rows } = await query<Paycheck & { employee_id: string }>(
      `SELECT id, employee_id, imss_employee::numeric(14,2)::text AS "imssEe",
              imss_employer::numeric(14,2)::text AS "imssEr", infonavit_employer::numeric(14,2)::text AS infonavit
         FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`,
      [runId, f.tenantId]
    );
    return workers.map((w) => rows.find((r) => r.employee_id === w)!);
  }

  /** The notes and amount of the two `imss` rows of `paycheck_taxes`. */
  const imssRows = async (paycheckId: string) =>
    (
      await query<{ side: string; amount: string; notes: string }>(
        `SELECT employee_employer AS side, tax_amount::numeric(14,2)::text AS amount, calculation_notes AS notes
           FROM paycheck_taxes WHERE paycheck_id = $1 AND tax_type = 'imss' ORDER BY employee_employer COLLATE "C"`,
        [paycheckId]
      )
    ).rows;

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-945 · IMSS quota rounding');
    await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await query(
      `INSERT INTO mx_isn_tasas_estatales (estado, vigencia_desde, vigencia_hasta, tasa, regimen, exencion_mensual, fundamento)
       VALUES ('JA', '2026-01-01', NULL, 0.03, 'tasa_plana', NULL, 'Ley de Hacienda del Estado de Jalisco, art. 39')`
    );
  }, 180_000);

  it('ACCEPTANCE · by default the total of each side is rounded once: today\'s figures, and INFONAVIT 655.82', async () => {
    const [a, b] = await fortnight();
    expect(a).toMatchObject({ imssEe: '117.77', imssEr: '1007.03' });
    expect(b).toMatchObject({ imssEe: '342.86', imssEr: '2354.46', infonavit: '655.82' });
    for (const row of await imssRows(a.id)) {
      expect(row.notes, row.side).toMatch(/Branches \(total_to_the_cent\): .* → \d+\.\d{2}$/);
    }
  });

  it('ACCEPTANCE · per_branch_to_the_cent: 117.76 / 1,007.02 and 342.87 / 2,354.46, and the rows list branches that add up', async () => {
    await resolvePolicy(
      { tenantId: f.tenantId, entityId: f.entityId },
      IMSS_QUOTA_ROUNDING_POLICY, 'per_branch_to_the_cent', f.userId, 'MNE-001-945 test'
    );
    const [a, b] = await fortnight();
    expect(a).toMatchObject({ imssEe: '117.76', imssEr: '1007.02' });
    expect(b).toMatchObject({ imssEe: '342.87', imssEr: '2354.46', infonavit: '655.82' });
    for (const paycheck of [a, b]) {
      for (const row of await imssRows(paycheck.id)) {
        const listed = /Branches \(per_branch_to_the_cent\): (.*) = (\d+\.\d{2})$/.exec(row.notes);
        expect(listed, `${row.side} ${row.notes}`).not.toBeNull();
        const cents = listed![1].split(', ').reduce((sum, part) => sum + Math.round(Number(part.split(' ')[1]) * 100), 0);
        expect((cents / 100).toFixed(2), row.side).toBe(row.amount);
        expect(listed![2], row.side).toBe(row.amount);
      }
    }
    expect((await imssRows(a.id)).map((r) => r.notes.split('Branches ')[1])).toEqual([
      '(per_branch_to_the_cent): em_excedente 0.00, prestaciones_dinero 12.40, gmp 18.59, invalidez_vida 30.99, cesantia_vejez 55.78 = 117.76',
      '(per_branch_to_the_cent): em_fija 358.97, em_excedente 0.00, prestaciones_dinero 34.71, gmp 52.06, invalidez_vida 86.77, ' +
        'guarderias 49.59, riesgo_trabajo 26.95, cesantia_vejez 298.80, retiro 99.17 = 1007.02',
    ]);
  });
});
