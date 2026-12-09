import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { updateEntityTaxProfile } from '../../src/services/entity/entity-service.js';
import { addRiskPremium, listRiskPremiums } from '../../src/services/payroll/mx/risk-premium.js';
import { ValidationError } from '../../src/utils/errors.js';
import { registerEntityCommand } from '../../src/cli/entity-command.js';

// ============================================================
// MNE-001-927 (#1076) · THE RUN PAYS THE PREMIUM OF THE EMPLOYER REGISTRATION
//
// By `pay-run create` and `calculate` on the suite's database, migrated with
// 352. A run of an entity with no registration, or with no premium for a
// contribution day, is refused by key and writes no paycheck; with the
// registration's premium loaded by the writer of `entity risk-premium add`,
// each contribution day pays the premium in force that day.
//
// THE FIGURES ARE WORKED BY HAND (UMA 117.31 from 1 Feb 2026, SBC 874.42,
// excess over 3 UMA 522.49): every branch but work risk is 152.2111046 a day
// (fixed 23.93124, excess 5.74739, cash 6.12094, pensioners 9.18141,
// disability 15.30235, nurseries 8.7442, retirement 17.4884, old age above
// 4 UMA at 7.513 % 65.6951746), so 2 283.16657 for 15 days (926's figure).
//   1-15 Nov 2026 at 1.50000 %: + 196.7445 = 2 479.91107 → 2 479.91
//     (class I's mean gave 71.29364 → 2 354.46)
//   25 Feb-3 Mar 2026, 1.50000 % to 28 Feb, 2.50000 % from 1 Mar:
//     7 × 152.2111046 + 52.4652 + 65.5815 = 1 183.52443 → 1 183.52
//     (at 1.50000 % all week it would be 1 157.29)
// The registration is synthetic; the RFC is the fixture's generic one.
// ============================================================

describe('the employer quota pays the work-risk premium of the registration (MNE-001-927)', () => {
  let f: Fixture;
  let taxId: string;
  const REGISTRATION = 'Y5412345108';

  /** One period for one worker, through `pay-run create` and `calculate`. */
  async function payRun(start: string, end: string, frequency: 'quincenal' | 'weekly', number: string, riskClass = '01') {
    const [employeeId, scheduleId, periodId] = [uuidv4(), uuidv4(), uuidv4()];
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $4, $5, 'MX', '2025-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId, `Calendario ${number}`, frequency]
    );
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, $4, $5, $5, $6, 'draft')`,
      [periodId, f.tenantId, scheduleId, start, end, Number(end.slice(0, 4))]
    );
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat,
         pay_schedule_id, salary_type, currency_code)
       VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2024-01-01', 'active', 'MX', 'XAXX010101000',
         'XAXX010101HDFXXX01', '12345678901', '874.4200', $5, '02', $6, 'salary', 'MXN')`,
      [employeeId, f.tenantId, f.entityId, number, riskClass, scheduleId]
    );
    const input = {
      tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: f.userId,
      employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount: 12500, cfdi_clave_sat: '001' }] }],
    };
    const scope = entityScope(f.tenantId, f.entityId);
    const runId = await createPayRun(input, scope);
    const calculated = await calculatePayRun(runId, input, scope).then(() => null, (e: unknown) => e);
    const { rows } = await query<{ quota: string; notes: string | null }>(
      `SELECT p.imss_employer::numeric(14,2)::text AS quota,
              (SELECT t.calculation_notes FROM paycheck_taxes t
                WHERE t.paycheck_id = p.id AND t.tax_type = 'imss' AND t.employee_employer = 'ER') AS notes
         FROM paychecks p WHERE p.pay_run_id = $1 AND p.tenant_id = $2`,
      [runId, f.tenantId]
    );
    const status = await query<{ status: string }>('SELECT status FROM pay_runs WHERE id = $1', [runId]);
    return { refusal: calculated, paychecks: rows, status: status.rows[0].status };
  }

  const audit = () => ({ userId: f.userId, reason: 'MNE-001-927 test' });
  const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-927 · risk premium by registration');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    taxId = (await query<{ tax_id: string }>('SELECT tax_id FROM legal_entities WHERE id = $1', [f.entityId])).rows[0].tax_id;
  });

  it('without a registration the run is refused with the item the payroll CFDI names, and no paycheck is written', async () => {
    const run = await payRun('2026-11-01', '2026-11-15', 'quincenal', 'MX-927-A');
    expect(run.refusal).toBeInstanceOf(ValidationError);
    const err = run.refusal as ValidationError;
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.risk_premium_registration_missing');
    expect(err.details).toEqual({ missing: ['payroll.entity.imss_registration_missing'] });
    expect(err.message).toContain(`mnemosine entity edit ${taxId} --imss-registration <number>`);
    expect(run.paychecks).toEqual([]);
    expect(run.status).toBe('draft');
  });

  it('with the registration and no premium, the run is refused naming the registration, the day and the command; no class I is taken', async () => {
    await updateEntityTaxProfile(f.entityId, f.tenantId, { imssRegistration: REGISTRATION }, { ...audit(), tenantId: f.tenantId });
    const run = await payRun('2026-11-01', '2026-11-15', 'quincenal', 'MX-927-B');
    const err = run.refusal as ValidationError;
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.risk_premium_missing');
    expect(err.details).toEqual({ registration: REGISTRATION, date: '2026-11-01' });
    expect(err.message).toContain(`employer registration ${REGISTRATION} of ${taxId} on 2026-11-01`);
    expect(err.message).toContain(`mnemosine entity risk-premium add ${taxId}`);
    expect(run.paychecks).toEqual([]); // develop: 2354.46, class I in silence
    expect(run.status).toBe('draft');
  });

  it('ACCEPTANCE: the registration\'s own 1.50000 % for 1-15 Nov 2026: 196.74 of work risk, an employer quota of 2 479.91', async () => {
    const row = await addRiskPremium(scope(), {
      kind: 'annual_determination', premium: '1.50000', from: '2026-03-01', source: 'Determinación de la prima 2025, presentada en febrero de 2026',
    }, audit());
    expect(row).toMatchObject({ employer_registration: REGISTRATION, premium_percent: '1.50000', effective_from: '2026-03-01', effective_to: '2027-02-28' });
    const run = await payRun('2026-11-01', '2026-11-15', 'quincenal', 'MX-927-C');
    expect(run.refusal).toBeNull();
    expect(run.paychecks.map((p) => p.quota)).toEqual(['2479.91']);
    expect(run.paychecks[0].notes).toContain(`Work risk premium 1.50000 % of registration ${REGISTRATION}`);
    // A class IV worker of the same registration pays the same premium: the class is the CFDI's RiesgoPuesto.
    expect((await payRun('2026-11-01', '2026-11-15', 'quincenal', 'MX-927-D', '04')).paychecks.map((p) => p.quota)).toEqual(['2479.91']);
  });

  it('a week across 1 March pays each day the premium in force that day: 1 183.52', async () => {
    // Until the 2025 premium exists, 25 to 28 February have none: the first of them is named.
    const before = await payRun('2026-02-25', '2026-03-03', 'weekly', 'MX-927-E');
    expect((before.refusal as ValidationError).details).toEqual({ registration: REGISTRATION, date: '2026-02-25' });
    await addRiskPremium(scope(), { kind: 'annual_determination', premium: '1.5', from: '2025-03-01', source: 'Determinación 2024' }, audit());
    // A correction of the 2026 premium is a new row; the one recorded last is in force.
    await addRiskPremium(scope(), { kind: 'imss_rectification', premium: '2.5', from: '2026-03-01', source: 'Resolución IMSS, folio sintético 1' }, audit());
    const run = await payRun('2026-02-25', '2026-03-03', 'weekly', 'MX-927-F');
    expect(run.refusal).toBeNull();
    expect(run.paychecks.map((p) => p.quota)).toEqual(['1183.52']);
  });

  it('a new registration does not inherit the premium of the old one', async () => {
    await updateEntityTaxProfile(f.entityId, f.tenantId, { imssRegistration: 'Z9912345108' }, { ...audit(), tenantId: f.tenantId });
    const run = await payRun('2026-11-01', '2026-11-15', 'quincenal', 'MX-927-G');
    expect((run.refusal as ValidationError).details).toEqual({ registration: 'Z9912345108', date: '2026-11-01' });
    await updateEntityTaxProfile(f.entityId, f.tenantId, { imssRegistration: REGISTRATION }, { ...audit(), tenantId: f.tenantId });
  });

  it('a class mean is the law\'s table, never typed; the rows are listed, audited and checked by the schema', async () => {
    const mean = await addRiskPremium(scope(), {
      kind: 'class_mean', riskClass: 'IV', from: '2026-11-10', to: '2028-02-29', source: 'Prima media, clase IV (alta sintética)',
    }, audit());
    expect(mean).toMatchObject({ kind: 'class_mean', risk_class: 4, premium_percent: '4.65325', effective_to: '2028-02-29' });
    const listed = await listRiskPremiums(scope());
    expect(listed.map((r) => [r.kind, r.premium_percent, r.effective_from])).toEqual([
      ['class_mean', '4.65325', '2026-11-10'],
      ['imss_rectification', '2.50000', '2026-03-01'],
      ['annual_determination', '1.50000', '2026-03-01'],
      ['annual_determination', '1.50000', '2025-03-01'],
    ]);
    const audited = await query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND entity_type = 'imss_risk_premiums'`,
      [f.tenantId]
    );
    expect(audited.rows[0].n).toBe(4);
    await expect(query(
      `INSERT INTO imss_risk_premiums (entity_id, employer_registration, kind, premium_percent, effective_from, effective_to, source)
       VALUES ($1, $2, 'annual_determination', 15.5, '2026-03-01', '2027-02-28', 'x')`,
      [f.entityId, REGISTRATION]
    )).rejects.toThrow(/imss_risk_premium_within_the_law/);
    await expect(query(
      `INSERT INTO imss_risk_premiums (entity_id, employer_registration, kind, premium_percent, effective_from, effective_to, source)
       VALUES ($1, $2, 'annual_determination', 1.5, '2026-03-02', '2027-03-01', 'x')`,
      [f.entityId, REGISTRATION]
    )).rejects.toThrow(/imss_risk_premium_window_ends_in_february/);
  });

  it('the writer refuses an entity without a registration with the same item, and writes nothing', async () => {
    const other = await crearInquilino('MNE-001-927 · no registration');
    const err = await addRiskPremium({ tenantId: other.tenantId, entityId: other.entityId }, {
      kind: 'annual_determination', premium: '1.5', from: '2026-03-01', source: 's',
    }, { userId: other.userId }).then(() => null, (e: unknown) => e) as ValidationError;
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.risk_premium_registration_missing');
    expect(await listRiskPremiums({ tenantId: other.tenantId, entityId: other.entityId })).toEqual([]);
  });
  it('the commands: `entity risk-premium add` loads and prints, `list --json` reads, a refusal exits by key', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne927-'));
    const plain = new Proxy({}, { get: () => (x: string) => x });
    async function cli(argv: string[]): Promise<{ code?: number; out: string; err: string }> {
      let code: number | undefined;
      const out: string[] = [];
      const err: string[] = [];
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
      try {
        const p = new Command('mnemosine');
        registerEntityCommand(p, {
          palette: plain as never,
          shutdown: (c: number) => { code = c; },
          reportError: (e: unknown) => { err.push((e as Error).message); },
          home,
        });
        await p.parseAsync(['node', 'mnemosine', 'entity', 'risk-premium', ...argv, '-t', f.tenantId]);
      } finally {
        process.stdout.write = write;
      }
      return { code, out: out.join(''), err: err.join('') };
    }
    const added = await cli([
      'add', f.entityId, '--kind', 'annual_determination', '--premium', '1.75', '--since', '2027-03-01',
      '--source', 'Determinación 2026 (sintética)', '--reason', 'MNE-001-927 CLI test',
    ]);
    expect(added.code).toBe(0);
    expect(added.out).toContain(`work-risk premium 1.75000 % of registration ${REGISTRATION} (annual_determination), in force 2027-03-01 to 2028-02-29`);
    const listed = await cli(['list', f.entityId, '--json']);
    expect(listed.code).toBe(0);
    const { rows } = JSON.parse(listed.out) as { rows: Array<{ premium_percent: string; effective_from: string }> };
    expect(rows[0]).toMatchObject({ premium_percent: '1.75000', effective_from: '2027-03-01' });
    const refused = await cli(['add', f.entityId, '--kind', 'annual_determination', '--premium', '16', '--since', '2027-03-01', '--source', 's']);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain('The premium "16" is not a per cent between 0.5 and 15');
    expect((await listRiskPremiums(scope())).length).toBe(rows.length);
  });
});
