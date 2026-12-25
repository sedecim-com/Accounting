import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { auditLogMiddleware } from '../../src/api/rest/middleware/audit.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { calculatePaycheck } from '../../src/services/payroll/common/paycheck-service.js';
import { setEmployeeFiscalData } from '../../src/services/payroll/common/employee-service.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { validateUnsealedCfdi } from '../../src/services/sat/cfdi40/income-cfdi.js';
import { validateAgainstPayrollComplementXsd } from '../../src/services/sat/cfdi40/official-xsd.js';
import { registerEmployeeCommand } from '../../src/cli/employee-command.js';
import type { ValidationError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-928 (#92), against Postgres: a paycheck calculated by the real
// service and read by the generator's own SELECT is stamped as a voucher that
// cfdv40.xsd accepts with a complement that nomina12.xsd accepts. The worker
// with no NSS, risk class or work state is refused first, with nothing sent;
// `employee edit` fills them in scope and audited, RFC, CURP and NSS from a
// file and masked. An asimilado (contract 09) states no employer registration.
// Synthetic data: the SAT's test RFCs (EKU9003173C9, XOJI740919U48), an
// invented CURP and NSS. The PAC is a spy and is never reached for real.
// ============================================================

const plain = {
  dim: (x: string) => x, bold: (x: string) => x, cyan: (x: string) => x,
  red: (x: string) => x, green: (x: string) => x, yellow: (x: string) => x,
};

/** The voucher without its Complemento (cfdv40.xsd's wildcard is strict) and the complement alone. */
function bothSchemas(xml: string): { voucher: string[]; complement: string[] } {
  const node = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml)?.[0] ?? '';
  return {
    voucher: validateUnsealedCfdi(xml.replace(/\s*<cfdi:Complemento>[\s\S]*<\/cfdi:Complemento>/, '')).errors,
    complement: validateAgainstPayrollComplementXsd(
      node.replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ')
    ).errors,
  };
}

describe('MNE-001-928 · the payroll CFDI of a paycheck in Postgres passes the SAT schemas', () => {
  let f: Fixture;
  let sister: Fixture;
  let home: string;
  let wageEarner: { id: string; paycheck: string };
  let asimilado: { id: string; paycheck: string };
  let noWage: { id: string; paycheck: string };
  let november: { schedule: string; period: string };
  const pac = vi.spyOn(pacRouter, 'stamp');

  async function stamp(paycheckId: string): Promise<string> {
    const { xml } = await generateAndStampCfdiNomina(
      paycheckId, { tenantId: f.tenantId, userId: f.userId }, entityScope(f.tenantId, f.entityId)
    );
    return xml;
  }

  async function cli(argv: string[]): Promise<{ exitCode?: number; out: string; err: string }> {
    let exitCode: number | undefined;
    const out: string[] = [];
    const err: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    const writeErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
    try {
      const p = new Command('mnemosine');
      registerEmployeeCommand(p, {
        palette: plain as never,
        shutdown: (c: number) => { exitCode = c; },
        reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); },
        home,
      });
      await p.parseAsync(['node', 'mnemosine', ...argv, '-t', f.tenantId, '-e', f.entityId]);
    } finally {
      process.stdout.write = write;
      process.stderr.write = writeErr;
    }
    return { exitCode, out: out.join(''), err: err.join('') };
  }

  /** An employee and one paycheck of 6,000.00, calculated by the service, in an approved run. */
  async function employeeWithPaycheck(
    number: string, contract: string, regime: string, scheduleId: string, periodId: string, sbc: string | null = '400.0000'
  ): Promise<{ id: string; paycheck: string }> {
    const id = uuidv4();
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, second_last_name,
         hire_date, status, country_code, rfc, curp, sbc, tipo_contrato_sat, tipo_regimen_sat,
         pay_schedule_id, salary_type, currency_code, postal_code)
       VALUES ($1, $2, $3, $4, 'INGRID', 'XODAR', 'JIMENEZ', '2025-01-06', 'active', 'MX',
         'XOJI740919U48', 'XOJI740919MQTDMN01', $8, $5, $6, $7, 'salary', 'MXN', '76028')`,
      [id, f.tenantId, f.entityId, number, contract, regime, scheduleId, sbc]
    );
    return { id, paycheck: await paycheckOf(id, periodId) };
  }

  /** One paycheck of 6,000.00 of the employee, calculated by the service, in an approved run. */
  async function paycheckOf(employee: string, periodId: string): Promise<string> {
    const runId = uuidv4();
    await query(
      `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
       VALUES ($1, $2, $3, 'regular', 'calculating', 2026, $4)`,
      [runId, f.tenantId, periodId, f.userId]
    );
    const paycheck = (await calculatePaycheck({
      tenant_id: f.tenantId, pay_run_id: runId, employee_id: employee,
      earnings: [{ earning_type: 'salary', amount: 6000, cfdi_clave_sat: '001' }],
    })).paycheck_id;
    await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);
    return paycheck;
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-928 · payroll CFDI against the XSD');
    sister = await crearInquilino('MNE-001-928 · another tenant');
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne928-'));
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await query(
      `UPDATE legal_entities SET tax_id = 'EKU9003173C9', tax_regime = '601', tax_postal_code = '42501',
              imss_registro_patronal = 'B5510768100'
        WHERE id = $1 AND tenant_id = $2`,
      [f.entityId, f.tenantId]
    );
    await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927: the paychecks need the registration's premium
    const scheduleId = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId]
    );
    const periodId = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-11-16', '2026-11-30', '2026-11-30', 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId]
    );
    november = { schedule: scheduleId, period: periodId };
    wageEarner = await employeeWithPaycheck('E-928', '01', '02', scheduleId, periodId);
    asimilado = await employeeWithPaycheck('A-928', '09', '09', scheduleId, periodId);
    await query(`UPDATE employees SET work_state = 'QUE' WHERE id = $1 AND tenant_id = $2`, [asimilado.id, f.tenantId]);
    // MNE-001-1029: a wage earner with every receiver datum but the integrated daily wage. The run computes no
    // IMSS quota without it (the calculators answer 0.00 for no SBC), which is outside this task.
    noWage = await employeeWithPaycheck('E-1029', '01', '02', scheduleId, periodId, null);
    await query(
      `UPDATE employees SET nss = '12345678902', riesgo_puesto = '02', work_state = 'QUE' WHERE id = $1 AND tenant_id = $2`,
      [noWage.id, f.tenantId]
    );
    pac.mockResolvedValue({
      uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(),
      no_certificado_sat: '0000', sello_sat: '', provider_used: 'prueba', simulado: true,
    });
  }, 180_000);

  afterAll(() => {
    pac.mockRestore();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('a wage earner with no NSS, risk class or work state is refused, naming the three; nothing is sent or written', async () => {
    const err = await stamp(wageEarner.paycheck).then(() => null, (e: unknown) => e as ValidationError);
    expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.cfdi_parties_missing');
    expect(err?.details).toEqual({
      missing: [
        'payroll.cfdi.party.employee_nss', 'payroll.cfdi.party.employee_risk_class', 'payroll.cfdi.party.employee_work_state',
      ],
    });
    expect(err?.message).toContain('`mnemosine employee edit E-928 --risk-class <class>`');
    expect(pac).not.toHaveBeenCalled();
    const row = await query('SELECT cfdi_status, cfdi_uuid FROM paychecks WHERE id = $1', [wageEarner.paycheck]);
    expect(row.rows[0]).toEqual({ cfdi_status: null, cfdi_uuid: null });
  });

  it('employee edit fills them in its own entity, the NSS from a file, and audits them masked', async () => {
    await expect(
      setEmployeeFiscalData('E-928', { work_state: 'QUE' }, entityScope(sister.tenantId, sister.entityId), { userId: sister.userId })
    ).rejects.toThrow(/not found/i);
    const ids = path.join(home, 'ids.json');
    fs.writeFileSync(ids, JSON.stringify({ nss: '12345678901' }));
    const bad = await cli(['employee', 'edit', 'E-928', '--work-state', 'QRO']);
    expect(bad.exitCode).not.toBe(0);
    expect(bad.err).toContain('The work state "QRO" is not a key of a Mexican state');

    const ok = await cli([
      'employee', 'edit', 'E-928', '--file', ids, '--risk-class', '2', '--work-state', 'que', '--reason', 'alta IMSS', '--json',
    ]);
    expect(ok.exitCode, ok.err).toBe(0);
    expect(ok.out).not.toContain('12345678901');
    expect((JSON.parse(ok.out) as { rows: unknown[] }).rows).toEqual([
      { number: 'E-928', nss: '••••901', riesgo_puesto: '02', work_state: 'QUE', id: wageEarner.id },
    ]);
    const stored = await query('SELECT nss, riesgo_puesto, work_state FROM employees WHERE id = $1', [wageEarner.id]);
    expect(stored.rows[0]).toEqual({ nss: '12345678901', riesgo_puesto: '02', work_state: 'QUE' });
    const audit = await query<{ old_values: unknown; new_values: unknown }>(
      `SELECT old_values, new_values FROM audit_log WHERE entity_type = 'employees' AND entity_id = $1 AND reason = 'alta IMSS'`,
      [wageEarner.id]
    );
    expect(audit.rows).toEqual([{
      old_values: { nss: null, riesgo_puesto: null, work_state: null },
      new_values: { nss: '••••901', riesgo_puesto: '02', work_state: 'QUE' },
    }]);
  }, 120_000);

  it('ACCEPTANCE: the stamp of that paycheck passes cfdv40.xsd and nomina12.xsd, with its deductions', async () => {
    const xml = await stamp(wageEarner.paycheck);
    expect(pac).toHaveBeenCalledTimes(1);
    expect(xml).toContain('<nomina12:Deducciones');
    expect(xml).toMatch(/<cfdi:Receptor Rfc="XOJI740919U48" Nombre="INGRID XODAR JIMENEZ"/);
    expect(xml).toContain('<nomina12:Emisor RegistroPatronal="B5510768100"/>');
    expect(xml).toMatch(/NumSeguridadSocial="12345678901"\s+FechaInicioRelLaboral="2025-01-06" Antigüedad="P99W"/);
    // MNE-001-1029 and MNE-001-1064: the SBC the run took for the IMSS, 400.0000, to two decimals, as both
    // SalarioBaseCotApor and SalarioDiarioIntegrado.
    expect(xml).toMatch(/RiesgoPuesto="2" SalarioBaseCotApor="400.00" SalarioDiarioIntegrado="400.00"\s+PeriodicidadPago="04" ClaveEntFed="QUE"\/>/);
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  }, 120_000);

  it('MNE-001-1029: a wage earner with no integrated daily wage is refused, naming employee edit --sbc; nothing is sent', async () => {
    pac.mockClear();
    const err = await stamp(noWage.paycheck).then(() => null, (e: unknown) => e as ValidationError);
    expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.cfdi_parties_missing');
    expect(err?.details).toEqual({ missing: ['payroll.cfdi.party.employee_sbc'] });
    expect(err?.message).toContain('`mnemosine employee edit E-1029 --sbc <amount>`');
    expect(pac).not.toHaveBeenCalled();
    const row = await query('SELECT cfdi_status, cfdi_uuid FROM paychecks WHERE id = $1', [noWage.paycheck]);
    expect(row.rows[0]).toEqual({ cfdi_status: null, cfdi_uuid: null });
  }, 120_000);

  it('MNE-001-1029: employee edit --sbc writes it in scope and audited, and the stamp states 524.66 and passes both schemas', async () => {
    await expect(
      setEmployeeFiscalData('E-1029', { sbc: '524.6575' }, entityScope(sister.tenantId, sister.entityId), { userId: sister.userId })
    ).rejects.toThrow(/not found/i);
    const bad = await cli(['employee', 'edit', 'E-1029', '--sbc', '0']);
    expect(bad.exitCode).not.toBe(0);
    expect(bad.err).toContain('The integrated daily wage "0" is not an amount above zero');

    // 500.00 a day with the minimum benefits: 500 × 383 / 365 = 524.6575, stated as 524.66.
    const ok = await cli(['employee', 'edit', 'E-1029', '--sbc', '524.6575', '--reason', 'alta IMSS 1029', '--json']);
    expect(ok.exitCode, ok.err).toBe(0);
    expect((JSON.parse(ok.out) as { rows: unknown[] }).rows).toEqual([{ number: 'E-1029', sbc: '524.6575', id: noWage.id }]);
    const stored = await query<{ sbc: string }>('SELECT sbc FROM employees WHERE id = $1', [noWage.id]);
    expect(stored.rows[0]).toEqual({ sbc: '524.6575' });
    const audit = await query<{ old_values: unknown; new_values: unknown }>(
      `SELECT old_values, new_values FROM audit_log WHERE entity_type = 'employees' AND entity_id = $1 AND reason = 'alta IMSS 1029'`,
      [noWage.id]
    );
    expect(audit.rows).toEqual([{ old_values: { sbc: null }, new_values: { sbc: '524.6575' } }]);

    const xml = await stamp(noWage.paycheck);
    expect(xml).toContain('<nomina12:Emisor RegistroPatronal="B5510768100"/>');
    expect(xml).toMatch(/RiesgoPuesto="2" SalarioBaseCotApor="524.66" SalarioDiarioIntegrado="524.66"\s/);
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  }, 120_000);

  it('MNE-001-1039: a regime and a number the SAT rejects stop the stamp, and employee edit corrects both, in scope and audited', async () => {
    const sent = pac.mock.calls.length;
    await query(
      `UPDATE employees SET tipo_regimen_sat = '02', employee_number = 'ASIMILADO-000928' WHERE id = $1 AND tenant_id = $2`,
      [asimilado.id, f.tenantId]
    );
    const err = await stamp(asimilado.paycheck).then(() => null, (e: unknown) => e as ValidationError);
    expect(err?.details).toEqual({ missing: ['payroll.cfdi.party.employee_contract_regime', 'payroll.cfdi.party.employee_number'] });
    expect(pac.mock.calls.length).toBe(sent);

    const taken = await cli(['employee', 'edit', 'ASIMILADO-000928', '--number', 'E-928']);
    expect(taken.exitCode).not.toBe(0);
    expect(taken.err).toContain('The employee number "E-928" already belongs to another employee');
    const ok = await cli([
      'employee', 'edit', 'ASIMILADO-000928', '--sat-regime', '09', '--number', 'A-928', '--reason', 'regimen 1039', '--json',
    ]);
    expect(ok.exitCode, ok.err).toBe(0);
    expect((JSON.parse(ok.out) as { rows: unknown[] }).rows).toEqual([
      { number: 'A-928', tipo_regimen_sat: '09', employee_number: 'A-928', id: asimilado.id },
    ]);
    const audit = await query<{ old_values: unknown; new_values: unknown }>(
      `SELECT old_values, new_values FROM audit_log WHERE entity_type = 'employees' AND entity_id = $1 AND reason = 'regimen 1039'`,
      [asimilado.id]
    );
    expect(audit.rows).toEqual([{
      old_values: { tipo_regimen_sat: '02', employee_number: 'ASIMILADO-000928' },
      new_values: { tipo_regimen_sat: '09', employee_number: 'A-928' },
    }]);
  }, 120_000);

  it('an asimilado (contract 09, regime 09) states no RegistroPatronal, no NSS and no class, and passes both schemas', async () => {
    const xml = await stamp(asimilado.paycheck);
    expect(xml).not.toContain('RegistroPatronal');
    expect(xml).not.toMatch(/NumSeguridadSocial|RiesgoPuesto|SalarioBaseCotApor|SalarioDiarioIntegrado|OtrosPagos/);
    expect(xml).toMatch(/TipoContrato="09"[^>]*TipoRegimen="09"/);
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  }, 120_000);

  // MNE-001-1375. SAT, filling guide of the payroll complement, attribute Puesto: «En caso de que durante el periodo
  // que ampara el comprobante el trabajador haya cambiado de puesto se deberá consignar el último puesto ocupado».
  // The receipts below cover 16 to 30 November 2026, and each position is read on the day it was held.
  describe('MNE-001-1375 · Puesto is the last position held in the period the receipt covers', () => {
    /** A wage earner with every receiver datum and a paycheck of the November period. */
    async function worker(number: string, nss: string): Promise<{ id: string; paycheck: string }> {
      const made = await employeeWithPaycheck(number, '01', '02', november.schedule, november.period);
      await query(
        `UPDATE employees SET nss = $3, riesgo_puesto = '02', work_state = 'QUE' WHERE id = $1 AND tenant_id = $2`,
        [made.id, f.tenantId, nss]
      );
      return made;
    }
    const record = (number: string, position: string, from: string) =>
      setEmployeeFiscalData(number, { position, position_from: from }, entityScope(f.tenantId, f.entityId), { userId: f.userId });

    it('of three positions with their days, the receipt states the one held on the last day of the period, not the one on file today', async () => {
      const w = await worker('P-1375', '12345678903');
      await record('P-1375', 'Auxiliar contable', '2026-11-01');
      await record('P-1375', 'Analista contable', '2026-11-20');
      await record('P-1375', 'Contadora general', '2026-12-01');
      expect((await query('SELECT puesto FROM employees WHERE id = $1', [w.id])).rows[0]).toEqual({ puesto: 'Contadora general' });
      const xml = await stamp(w.paycheck);
      expect(xml).toContain(' Puesto="Analista contable"');
      expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
    }, 120_000);

    it('before the first position with a day, the receipt states the one that was on file until then', async () => {
      const w = await worker('B-1375', '12345678904');
      await query(`UPDATE employees SET puesto = 'Cajera' WHERE id = $1 AND tenant_id = $2`, [w.id, f.tenantId]);
      await record('B-1375', 'Supervisora', '2026-12-01');
      expect(await stamp(w.paycheck)).toContain(' Puesto="Cajera"');
    }, 120_000);

    it('a position with no day on the trail is the one of the employee file', async () => {
      const w = await worker('C-1375', '12345678905');
      await query(`UPDATE employees SET puesto = 'Almacenista' WHERE id = $1 AND tenant_id = $2`, [w.id, f.tenantId]);
      expect(await stamp(w.paycheck)).toContain(' Puesto="Almacenista"');
    }, 120_000);

    it('who left during the period is stated in the position held on the day of leaving', async () => {
      // Recorded as a manager from 25 November before anyone recorded the leaving of the 22nd.
      const w = await worker('L-1375', '12345678906');
      await record('L-1375', 'Cajera', '2026-11-01');
      await record('L-1375', 'Gerente', '2026-11-25');
      await query(`UPDATE employees SET termination_date = '2026-11-22' WHERE id = $1 AND tenant_id = $2`, [w.id, f.tenantId]);
      expect(await stamp(w.paycheck)).toContain(' Puesto="Cajera"');
    }, 120_000);

    // The audit trail keeps the whole body of a request under the employee it answers. `position_from` is no field of
    // POST /v1/payroll/employees, which records the position from the hire date: what a body says of it is no record.
    it.each([
      ['a day', '2026-11-10', '12345678907'],
      ['a text that is no day', 'next month', '12345678908'],
    ])('a request is not a record of a position: its body names %s in position_from, and the receipt states the one recorded', async (_, from, nss) => {
      const number = `R-${nss.slice(-3)}`;
      const srv: Servidor = await levantar([['/v1/payroll', express.Router().use(auditLogMiddleware, payrollRouter)]], sesionDe(f));
      try {
        const hired = await pedir(srv, 'POST', '/v1/payroll/employees', {
          entity_id: f.entityId, employee_number: number, first_name: 'INGRID', last_name: 'XODAR', second_last_name: 'JIMENEZ',
          country_code: 'MX', hire_date: '2025-01-06', rfc: 'XOJI740919U48', curp: 'XOJI740919MQTDMN01', nss, sbc: '400.0000',
          tipo_contrato_sat: '01', tipo_regimen_sat: '02', riesgo_puesto: '02', work_state: 'QUE', postal_code: '76028',
          pay_schedule_id: november.schedule, position: 'Cajera', position_from: from,
        });
        expect(hired.status, JSON.stringify(hired.body)).toBe(201);
        const { id } = hired.body.data as { id: string };
        // The row of the request is written after its answer.
        await vi.waitFor(async () => {
          const { rows } = await query(
            `SELECT new_values->>'position_from' AS said FROM audit_log WHERE entity_type = 'employees' AND entity_id = $1 AND legal_entity_id IS NULL`, [id]
          );
          expect(rows).toEqual([{ said: from }]);
        }, { timeout: 10_000 });
        // Nor does it stop `employee edit --position`, which reads the days on the trail before it writes.
        await record(number, 'Supervisora', '2026-12-01');
        expect(await stamp(await paycheckOf(id, november.period))).toContain(' Puesto="Cajera"');
      } finally {
        await srv.cerrar();
      }
    }, 120_000);
  });
});
