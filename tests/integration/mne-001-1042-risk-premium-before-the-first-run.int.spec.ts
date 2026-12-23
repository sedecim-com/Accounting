import { describe, it, expect, beforeAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { addRiskPremium } from '../../src/services/payroll/mx/risk-premium.js';
import { getPeriodCloseStatus } from '../../src/services/accounting/period-close.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import * as doctor from '../../src/ai/doctor-service.js';

// ============================================================
// MNE-001-1042 (#1076) · THE MISSING PREMIUM IS NAMED BEFORE THE RUN
//
// Since MNE-001-927 a pay run of a Mexican entity is refused while a day of
// its period has no work-risk premium of the employer registration. A firm
// that upgrades met it on pay day. Doctor and the month's close now name each
// Mexican entity with workers and no premium for its NEXT pay period, with
// the command that loads it, and write nothing.
//
// The next period is the one that follows the last regular run calculated;
// with none calculated, the first one on file that ends today or later, and
// today when there is none. All data is synthetic.
// ============================================================

const TODAY = '2026-12-22';
const CODE = 'risk-premium-missing';
const REGISTRATION = 'Y5412345109';

describe('doctor and the close name the entity whose next pay run has no work-risk premium (MNE-001-1042)', () => {
  let base: Fixture;

  const name = async (f: Fixture, label: string) => {
    await query('UPDATE legal_entities SET name = $2 WHERE id = $1', [f.entityId, label]);
    return f;
  };
  const register = (f: Fixture) =>
    query('UPDATE legal_entities SET imss_registro_patronal = $2 WHERE id = $1', [f.entityId, REGISTRATION]);
  const taxIdOf = async (f: Fixture) =>
    (await query<{ tax_id: string }>('SELECT tax_id FROM legal_entities WHERE id = $1', [f.entityId])).rows[0].tax_id;

  const schedule = async (f: Fixture): Promise<string> => {
    const id = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2025-01-01', true)`,
      [id, f.tenantId, f.entityId]
    );
    return id;
  };
  const period = async (f: Fixture, scheduleId: string, start: string, end: string, run?: string): Promise<string> => {
    const id = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year)
       VALUES ($1, $2, $3, $4, $5, $5, $6)`,
      [id, f.tenantId, scheduleId, start, end, Number(end.slice(0, 4))]
    );
    if (run) {
      await query(
        `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
         VALUES ($1, $2, $3, 'regular', $4, $5, $6)`,
        [uuidv4(), f.tenantId, id, run, Number(end.slice(0, 4)), f.userId]
      );
    }
    return id;
  };
  const worker = async (f: Fixture, scheduleId: string | null, over: { status?: string; country?: string } = {}) => {
    const id = uuidv4();
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, status,
         country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat, pay_schedule_id, salary_type, currency_code, ssn_encrypted)
       VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2024-01-01', $5, $6::varchar, 'XAXX010101000',
         'XAXX010101HDFXXX01', '12345678901', '874.4200', '01', '02', $7, 'salary', 'MXN',
         CASE WHEN $6::varchar = 'US' THEN 'synthetic, no number' END)`,
      [id, f.tenantId, f.entityId, `E-${id.slice(0, 8)}`, over.status ?? 'active', over.country ?? 'MX', scheduleId]
    );
    return id;
  };
  const load = (f: Fixture, from: string) =>
    addRiskPremium({ tenantId: f.tenantId, entityId: f.entityId },
      { kind: 'annual_determination', premium: '1.5', from, source: 'Determinación sintética' }, { userId: f.userId });

  const check = (today = TODAY) => doctor.checkRiskPremiumOfNextPeriod(today, { tenantId: base.tenantId });
  const box = async (f: Fixture) =>
    (await getPeriodCloseStatus(f.periodos[11], f.entityId)).checklist.find((c) => c.codigo === (CODE as string));
  const premiums = async () => (await query<{ n: number }>('SELECT count(*)::int AS n FROM imss_risk_premiums')).rows[0].n;

  beforeAll(async () => {
    base = await name(await crearInquilino('MNE-001-1042'), 'Sin plantilla 1042');
    await seedPolicies({ tenantId: base.tenantId });
  });

  it('with no worker in the firm there is nothing to name, and the close has no such box', async () => {
    const r = await check();
    expect(r).toMatchObject({ id: 'risk-premium-of-next-pay-period', level: 'ok' });
    expect(r.fix).toBeUndefined();
    expect(await box(base)).toBeUndefined();
  });

  it('ACCEPTANCE: after the upgrade, the entity is named with the day the next run would be refused on, and the command', async () => {
    const f = await name(await crearEntidadHermana(base, 'Nómina 1042'), 'Nómina 1042');
    await register(f);
    const s = await schedule(f);
    await period(f, s, '2026-11-16', '2026-11-30', 'paid');
    const next = await period(f, s, '2026-12-01', '2026-12-15');
    const employeeId = await worker(f, s);
    const before = await premiums();

    const r = await check();
    expect(r.level).toBe('warn');
    expect(r.detail).toContain('Nómina 1042');
    expect(r.detail).toContain(REGISTRATION);
    expect(r.detail).toContain('2026-12-01');
    expect(r.fix).toContain(`mnemosine entity risk-premium add ${await taxIdOf(f)}`);

    const b = await box(f);
    expect(b).toMatchObject({ is_complete: false, severity: 'warning' });
    expect(b?.details).toContain('Nómina 1042');
    expect(b?.details).toContain('2026-12-01');
    expect(b?.details).toContain(`mnemosine entity risk-premium add ${await taxIdOf(f)}`);
    // It warns and never blocks: the books of the month do not depend on it.
    const status = await getPeriodCloseStatus(f.periodos[11], f.entityId);
    expect(status.blocking_issues.join('\n')).not.toContain('premium');
    expect(status.warnings.join('\n')).toContain('risk-premium add');

    const explained = await explainCloseCheck(f.entityId, f.periodos[11], CODE);
    expect(explained.renglones).toEqual([{
      entity: 'Nómina 1042', tax_id: await taxIdOf(f), registration: REGISTRATION,
      missing_on: '2026-12-01', period_start: '2026-12-01', period_end: '2026-12-15',
    }]);
    expect(explained.remedio).toContain('mnemosine entity risk-premium add');
    expect(await premiums()).toBe(before);

    // The same day the run itself refuses on.
    const input = {
      tenant_id: f.tenantId, pay_period_id: next, run_type: 'regular' as const, created_by: f.userId,
      employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount: 12500, cfdi_clave_sat: '001' }] }],
    };
    const scope = entityScope(f.tenantId, f.entityId);
    const refusal = await calculatePayRun(await createPayRun(input, scope), input, scope).then(() => null, (e: unknown) => e);
    expect((refusal as { details?: unknown }).details).toEqual({ registration: REGISTRATION, date: '2026-12-01' });

    // With the premium loaded neither names it, and the run goes through.
    await load(f, '2026-03-01');
    expect(await check()).toMatchObject({ level: 'ok' });
    expect(await box(f)).toMatchObject({ is_complete: true });
    expect((await explainCloseCheck(f.entityId, f.periodos[11], CODE)).renglones).toEqual([]);
  });

  it('a premium that ends in February leaves the period of 1 March without one, though that period is not on file yet', async () => {
    const f = await name(await crearEntidadHermana(base, 'Marzo 1042'), 'Marzo 1042');
    await register(f);
    const s = await schedule(f);
    await period(f, s, '2027-02-16', '2027-02-28', 'approved');
    await worker(f, s);
    await load(f, '2026-03-01');
    const r = await check('2027-02-26');
    expect(r.detail).toContain('Marzo 1042');
    expect(r.detail).toContain('2027-03-01');
    expect(r.detail).not.toContain('Nómina 1042');
    await load(f, '2027-03-01');
    expect(await check('2027-02-26')).toMatchObject({ level: 'ok' });
  });

  it('an entity with no employer registration is named with that, because the premium hangs on it', async () => {
    const f = await name(await crearEntidadHermana(base, 'Sin registro 1042'), 'Sin registro 1042');
    await worker(f, null);
    const r = await check();
    expect(r.level).toBe('warn');
    expect(r.detail).toContain('Sin registro 1042');
    expect(r.fix).toContain(`mnemosine entity edit ${await taxIdOf(f)} --imss-registration`);
    expect((await box(f))?.details).toContain('--imss-registration');
    // With no schedule the day looked at is today.
    await register(f);
    expect((await check()).detail).toContain(TODAY);
    await load(f, '2026-03-01');
    expect(await check()).toMatchObject({ level: 'ok' });
  });

  it('who left, who is on the US payroll, a US entity and an inactive one are not named', async () => {
    const left = await name(await crearEntidadHermana(base, 'Bajas 1042'), 'Bajas 1042');
    await worker(left, null, { status: 'terminated' });
    await worker(left, null, { country: 'US' });
    const us = await name(await crearEntidadHermana(base, 'Texas 1042'), 'Texas 1042');
    await query("UPDATE legal_entities SET incorporation_country = 'US' WHERE id = $1", [us.entityId]);
    await worker(us, null);
    const off = await name(await crearEntidadHermana(base, 'Inactiva 1042'), 'Inactiva 1042');
    await worker(off, null);
    await query('UPDATE legal_entities SET is_active = false WHERE id = $1', [off.entityId]);
    expect(await check()).toMatchObject({ level: 'ok' });
    expect(await box(left)).toBeUndefined();
  });

  it('every entity without a premium is named, not only the first three, and each with its command', async () => {
    const names = ['Uno 1042', 'Dos 1042', 'Tres 1042', 'Cuatro 1042'];
    for (const n of names) {
      const f = await name(await crearEntidadHermana(base, n), n);
      await query('UPDATE legal_entities SET tax_id = $2 WHERE id = $1', [f.entityId, `SYN${n.slice(0, 1)}0101019A${names.indexOf(n)}`]);
      await register(f);
      await worker(f, null);
    }
    const r = await check();
    for (const n of names) expect(r.detail).toContain(n);
    expect(r.fix?.match(/entity risk-premium add/g)).toHaveLength(4);
  });
});
