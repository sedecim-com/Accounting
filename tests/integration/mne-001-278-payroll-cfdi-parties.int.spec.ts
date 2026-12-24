import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { calculatePaycheck } from '../../src/services/payroll/common/paycheck-service.js';
import { setEmployeeFiscalData } from '../../src/services/payroll/common/employee-service.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { registerEntityCommand } from '../../src/cli/entity-command.js';
import { registerEmployeeCommand } from '../../src/cli/employee-command.js';
import type { ValidationError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-278 (#92), against Postgres: the payroll CFDI's issuer and receiver
// come through the real SELECT from legal_entities and employees; a missing
// datum refuses the stamp before the PAC and leaves the paycheck unstamped;
// and the two commands the refusal names fill the data, in scope and audited.
// Synthetic data; the PAC is a spy and is never reached for real.
// ============================================================

const plain = {
  dim: (x: string) => x, bold: (x: string) => x, cyan: (x: string) => x,
  red: (x: string) => x, green: (x: string) => x, yellow: (x: string) => x,
};

describe('MNE-001-278 · the payroll CFDI reads its parties from the entity and the employee', () => {
  let f: Fixture;
  let sister: Fixture;
  let home: string;
  let scheduleId: string;
  let employeeId: string;
  let paycheckId: string;
  const pac = vi.spyOn(pacRouter, 'stamp');

  async function stamp(): Promise<string> {
    const { xml } = await generateAndStampCfdiNomina(
      paycheckId, { tenantId: f.tenantId, userId: f.userId }, entityScope(f.tenantId, f.entityId)
    );
    return xml;
  }

  async function cli(register: 'entity' | 'employee', argv: string[]): Promise<{ exitCode?: number; out: string; err: string }> {
    let exitCode: number | undefined;
    const out: string[] = [];
    const err: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    const writeErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
    try {
      const p = new Command('mnemosine');
      const deps = {
        palette: plain as never,
        shutdown: (c: number) => { exitCode = c; },
        reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); },
        home,
      };
      if (register === 'entity') registerEntityCommand(p, deps);
      else registerEmployeeCommand(p, deps);
      await p.parseAsync(['node', 'mnemosine', ...argv, '-t', f.tenantId]);
    } finally {
      process.stdout.write = write;
      process.stderr.write = writeErr;
    }
    return { exitCode, out: out.join(''), err: err.join('') };
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-278 · payroll CFDI parties');
    sister = await crearInquilino('MNE-001-278 · another tenant');
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne278-'));
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    scheduleId = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId]
    );
    employeeId = uuidv4();
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
         tipo_contrato_sat, tipo_regimen_sat, pay_schedule_id, salary_type, currency_code, work_state)
       VALUES ($1, $2, $3, 'E-278', 'INGRID', 'XODAR JIMENEZ', '2025-01-06', 'active', 'MX',
         'XOJI740919U48', 'XOJI740919MQTDMN01', '12345678901', '400.0000', '1', '01', '02', $4, 'salary', 'MXN', 'QUE')`,
      [employeeId, f.tenantId, f.entityId, scheduleId]
    );
    const periodId = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-11-16', '2026-11-30', '2026-11-30', 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId]
    );
    const runId = uuidv4();
    await query(
      `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
       VALUES ($1, $2, $3, 'regular', 'calculating', 2026, $4)`,
      [runId, f.tenantId, periodId, f.userId]
    );
    await loadClassOneRiskPremium(f.tenantId, f.entityId);
    paycheckId = (await calculatePaycheck({
      tenant_id: f.tenantId, pay_run_id: runId, employee_id: employeeId,
      earnings: [{ earning_type: 'salary', amount: 6000, cfdi_clave_sat: '001' }],
    })).paycheck_id;
    await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);
    // The paycheck needed the registration's work-risk premium (MNE-001-927); the stamp starts without the registration.
    await query(`UPDATE legal_entities SET imss_registro_patronal = NULL WHERE id = $1 AND tenant_id = $2`, [f.entityId, f.tenantId]);
    pac.mockResolvedValue({
      uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(),
      no_certificado_sat: '0000', sello_sat: '', provider_used: 'prueba', simulado: true,
    });
  }, 180_000);

  afterAll(() => {
    pac.mockRestore();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('with none of the four declared, ONE refusal names them all; nothing reaches the PAC or the paycheck', async () => {
    const err = await stamp().then(() => null, (e: unknown) => e as ValidationError);
    expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.cfdi_parties_missing');
    expect(err?.details).toEqual({
      missing: [
        'payroll.cfdi.party.entity_tax_regime', 'payroll.cfdi.party.entity_postal_code',
        'payroll.entity.imss_registration_missing', 'payroll.cfdi.party.employee_postal_code',
      ],
    });
    expect(err?.message).toContain('`mnemosine entity edit XAXX010101000 --imss-registration <number>`');
    expect(err?.message).toContain('`mnemosine employee edit E-278 --postal-code <cp>`');
    expect(pac).not.toHaveBeenCalled();
    const row = await query<{ cfdi_status: string | null; cfdi_uuid: string | null }>(
      'SELECT cfdi_status, cfdi_uuid FROM paychecks WHERE id = $1', [paycheckId]
    );
    expect(row.rows[0]).toEqual({ cfdi_status: null, cfdi_uuid: null });
  });

  it('entity edit --imss-registration stores it normalized and audited, and refuses a bad one by key', async () => {
    const bad = await cli('entity', ['entity', 'edit', f.entityId, '--imss-registration', 'B551076810']);
    expect(bad.exitCode).not.toBe(0);
    expect(bad.err).toContain('"B551076810" is not a letter or a digit followed by ten digits');

    const ok = await cli('entity', [
      // By id: every fixture entity carries the generic RFC, so the RFC is ambiguous here.
      'entity', 'edit', f.entityId, '--tax-regime', '601', '--tax-postal-code', '42501',
      '--imss-registration', 'b55-10768-10-0', '--reason', 'tarjeta patronal',
    ]);
    expect(ok.exitCode, ok.err).toBe(0);
    expect(ok.out).toContain('IMSS employer registration: B5510768100');
    const entity = await query(
      'SELECT tax_regime, tax_postal_code, imss_registro_patronal FROM legal_entities WHERE id = $1', [f.entityId]
    );
    expect(entity.rows[0]).toEqual({ tax_regime: '601', tax_postal_code: '42501', imss_registro_patronal: 'B5510768100' });
    const audit = await query<{ new_values: Record<string, string> }>(
      `SELECT new_values FROM audit_log WHERE entity_type = 'legal_entities' AND entity_id = $1 AND reason = 'tarjeta patronal'`,
      [f.entityId]
    );
    expect(audit.rows).toEqual([
      { new_values: { tax_regime: '601', tax_postal_code: '42501', imss_registro_patronal: 'B5510768100' } },
    ]);
  }, 120_000);

  it("with the entity declared, the refusal names only the employee's postal code", async () => {
    const err = await stamp().then(() => null, (e: unknown) => e as ValidationError);
    expect(err?.details).toEqual({ missing: ['payroll.cfdi.party.employee_postal_code'] });
    expect(pac).not.toHaveBeenCalled();
  });

  it('employee edit --postal-code writes in its own entity only, audited; another tenant gets a 404', async () => {
    await expect(
      setEmployeeFiscalData('E-278', { postal_code: '76028' }, entityScope(sister.tenantId, sister.entityId), { userId: sister.userId })
    ).rejects.toThrow(/not found/i);
    const bad = await cli('employee', ['employee', 'edit', 'E-278', '--postal-code', '7602', '-e', f.entityId]);
    expect(bad.exitCode).not.toBe(0);
    expect(bad.err).toContain('"7602" is not 5 digits');

    const ok = await cli('employee', [
      'employee', 'edit', 'E-278', '--postal-code', '76028', '--reason', 'constancia', '-e', f.entityId, '--json',
    ]);
    expect(ok.exitCode, ok.err).toBe(0);
    expect((JSON.parse(ok.out) as { rows: unknown[] }).rows).toEqual([
      { number: 'E-278', postal_code: '76028', id: employeeId },
    ]);
    const audit = await query<{ old_values: unknown; new_values: unknown; user_id: string }>(
      `SELECT old_values, new_values, user_id FROM audit_log WHERE entity_type = 'employees' AND entity_id = $1`,
      [employeeId]
    );
    expect(audit.rows).toEqual([
      { old_values: { postal_code: null }, new_values: { postal_code: '76028' }, user_id: f.userId },
    ]);
  }, 120_000);

  it('ACCEPTANCE: the stamp then writes the four data the commands filled, through the real SELECT', async () => {
    const xml = await stamp();
    expect(pac).toHaveBeenCalledTimes(1);
    expect(xml).toMatch(/<cfdi:Comprobante [^>]*LugarExpedicion="42501"/);
    expect(xml).toContain('<cfdi:Emisor Rfc="XAXX010101000" Nombre="MNE-001-278 · payroll CFDI parties" RegimenFiscal="601"/>');
    expect(xml).toMatch(
      /<cfdi:Receptor Rfc="XOJI740919U48" Nombre="INGRID XODAR JIMENEZ"\s+DomicilioFiscalReceptor="76028" RegimenFiscalReceptor="605" UsoCFDI="CN01"\/>/
    );
    expect(xml).toContain('<nomina12:Emisor RegistroPatronal="B5510768100"/>');
    expect(xml).toMatch(/<nomina12:Receptor Curp="XOJI740919MQTDMN01" NumSeguridadSocial="12345678901"/);
  });
});
