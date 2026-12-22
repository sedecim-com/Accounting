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
import { updateEntityTaxProfile } from '../../src/services/entity/entity-service.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { validateUnsealedCfdi } from '../../src/services/sat/cfdi40/income-cfdi.js';
import { validateAgainstPayrollComplementXsd } from '../../src/services/sat/cfdi40/official-xsd.js';
import { registerEntityCommand } from '../../src/cli/entity-command.js';
import type { ValidationError } from '../../src/utils/errors.js';

// ============================================================
// #1340, MNE-001-1229, against Postgres: an employer that is a natural person cannot stamp
// payroll until its CURP is recorded (NOM6). `entity create` and `entity edit`
// take it from a file, refuse it for a legal person and never print it whole;
// the audit trail keeps it masked; the receipt then states it and passes both
// schemas. Synthetic CURPs, the SAT's test RFCs; the PAC is a spy.
// ============================================================

const plain = {
  dim: (x: string) => x, bold: (x: string) => x, cyan: (x: string) => x,
  red: (x: string) => x, green: (x: string) => x, yellow: (x: string) => x,
};
const CURP = 'CACX760510MQTSHC01';
const MASKED = '••••C01';

describe('#1340 · the CURP of an employer that is a natural person', () => {
  let f: Fixture;
  let other: Fixture;
  let home: string;
  let file: string;
  let paycheck: string;
  const pac = vi.spyOn(pacRouter, 'stamp');

  const stamp = async (): Promise<string> =>
    (await generateAndStampCfdiNomina(paycheck, { tenantId: f.tenantId, userId: f.userId }, entityScope(f.tenantId, f.entityId))).xml;

  const curpOf = async (entityId: string): Promise<string | null> =>
    (await query<{ curp: string | null }>('SELECT curp FROM legal_entities WHERE id = $1', [entityId])).rows[0].curp;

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
      p.option('-t, --tenant <id>');
      registerEntityCommand(p, {
        palette: plain as never,
        shutdown: (c: number) => { exitCode = c; },
        reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); },
        home,
      });
      await p.parseAsync(['node', 'mnemosine', ...argv, '-t', f.tenantId]);
    } finally {
      process.stdout.write = write;
      process.stderr.write = writeErr;
    }
    return { exitCode, out: out.join(''), err: err.join('') };
  }

  beforeAll(async () => {
    f = await crearInquilino('1340 employer CURP');
    other = await crearInquilino('1340 employer CURP, another tenant');
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'curp1340-'));
    file = path.join(home, 'curp.json');
    fs.writeFileSync(file, JSON.stringify({ curp: CURP }));
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await query(
      `UPDATE legal_entities SET name = 'XOCHILT CASAS CHAVEZ', tax_id = 'CACX7605101P8', tax_regime = '612',
              tax_postal_code = '42501', imss_registro_patronal = 'B5510768100'
        WHERE id = $1 AND tenant_id = $2`,
      [f.entityId, f.tenantId]
    );
    await loadClassOneRiskPremium(f.tenantId, f.entityId);
    const [scheduleId, periodId, employeeId, runId] = [uuidv4(), uuidv4(), uuidv4(), uuidv4()];
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId]
    );
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-11-16', '2026-11-30', '2026-11-30', 2026, 'draft')`,
      [periodId, f.tenantId, scheduleId]
    );
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, second_last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, work_state, tipo_contrato_sat, tipo_regimen_sat,
         pay_schedule_id, salary_type, currency_code, postal_code)
       VALUES ($1, $2, $3, 'E-1340', 'INGRID', 'XODAR', 'JIMENEZ', '2025-01-06', 'active', 'MX',
         'XOJI740919U48', 'XOJI740919MQTDMN01', '12345678901', '400.0000', '02', 'QUE', '01', '02', $4, 'salary', 'MXN', '76028')`,
      [employeeId, f.tenantId, f.entityId, scheduleId]
    );
    await query(
      `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
       VALUES ($1, $2, $3, 'regular', 'calculating', 2026, $4)`,
      [runId, f.tenantId, periodId, f.userId]
    );
    paycheck = (await calculatePaycheck({
      tenant_id: f.tenantId, pay_run_id: runId, employee_id: employeeId,
      earnings: [{ earning_type: 'salary', amount: 6000, cfdi_clave_sat: '001' }],
    })).paycheck_id;
    await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);
    pac.mockResolvedValue({
      uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(),
      no_certificado_sat: '0000', sello_sat: '', provider_used: 'prueba', simulado: true,
    });
  }, 180_000);

  afterAll(() => {
    pac.mockRestore();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('without it the stamp is refused, naming entity edit --file, and nothing is sent', async () => {
    const err = await stamp().then(() => null, (e: unknown) => e as ValidationError);
    expect(err?.details).toEqual({ missing: ['payroll.cfdi.party.entity_curp'] });
    expect(err?.message).toContain('`mnemosine entity edit CACX7605101P8 --file <file>`');
    expect(pac).not.toHaveBeenCalled();
  }, 120_000);

  it('entity edit sets it from the file, masked in the answer and in the audit trail; entity show masks it too', async () => {
    const ok = await cli(['entity', 'edit', f.entityId, '--file', file, '--reason', 'constancia CURP', '--json']);
    expect(ok.exitCode, ok.err).toBe(0);
    expect(ok.out).toContain(MASKED);
    expect(await curpOf(f.entityId)).toBe(CURP);
    const audit = await query(
      `SELECT old_values->>'curp' AS before, new_values AS after FROM audit_log
        WHERE entity_type = 'legal_entities' AND entity_id = $1 AND reason = 'constancia CURP'`,
      [f.entityId]
    );
    expect(audit.rows).toEqual([{ before: null, after: { curp: MASKED } }]);

    const again = await cli(['entity', 'edit', f.entityId, '--file', file, '--reason', 'otra vez']);
    expect(again.out).toContain(MASKED);
    const old = await query(`SELECT old_values->>'curp' AS before FROM audit_log WHERE reason = 'otra vez' AND entity_id = $1`, [f.entityId]);
    expect(old.rows).toEqual([{ before: MASKED }]);

    const show = await cli(['entity', 'show', f.entityId, '--json']);
    expect(show.exitCode, show.err).toBe(0);
    expect(show.out).toContain(MASKED);
    expect(ok.out + ok.err + again.out + again.err + show.out + show.err).not.toContain(CURP);
  }, 120_000);

  it('ACCEPTANCE: the receipt states it in the complement\'s Emisor and passes both schemas', async () => {
    const xml = await stamp();
    expect(pac).toHaveBeenCalledTimes(1);
    expect(xml).toContain(`<nomina12:Emisor Curp="${CURP}" RegistroPatronal="B5510768100"/>`);
    const node = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml)?.[0] ?? '';
    expect(validateUnsealedCfdi(xml.replace(/\s*<cfdi:Complemento>[\s\S]*<\/cfdi:Complemento>/, '')).errors).toEqual([]);
    expect(validateAgainstPayrollComplementXsd(
      node.replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ')
    ).errors).toEqual([]);
  }, 120_000);

  it('entity create takes it for a natural person, and says it is missing when it is', async () => {
    const make = ['--tax-regime', '612', '--tax-postal-code', '42501', '--chart', 'nunca'];
    const made = await cli(['entity', 'create', 'INGRID XODAR JIMENEZ', '--tax-id', 'XOJI740919U48', ...make, '--file', file, '--json']);
    expect(made.exitCode, made.err).toBe(0);
    expect(made.out + made.err).not.toContain(CURP);
    const id = (JSON.parse(made.out) as { rows: Array<{ entityId: string }> }).rows[0].entityId;
    expect(await curpOf(id)).toBe(CURP);

    const without = await cli(['entity', 'create', 'BERENICE XIMO QUEZADA', '--tax-id', 'XIQB891116QE4', ...make]);
    expect(without.exitCode, without.err).toBe(0);
    expect(without.err).toContain('mnemosine entity edit XIQB891116QE4 --file <file>');
  }, 180_000);

  it('a legal person is not asked for it and cannot be given one; nothing is written', async () => {
    const make = ['entity', 'create', 'ESCUELA KEMPER URGATE', '--tax-id', 'EKU9003173C9', '--tax-regime', '601', '--tax-postal-code', '42501'];
    const refused = await cli([...make, '--file', file]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.err).toContain('13 characters');
    const made = await cli([...make, '--chart', 'nunca', '--json']);
    expect(made.exitCode, made.err).toBe(0);
    expect(made.err).not.toContain('CURP');
    const id = (JSON.parse(made.out) as { rows: Array<{ entityId: string }> }).rows[0].entityId;
    const edit = await cli(['entity', 'edit', id, '--file', file]);
    expect(edit.exitCode).not.toBe(0);
    expect(edit.err + refused.err).not.toContain(CURP);
    expect(await curpOf(id)).toBeNull();
  }, 180_000);

  it('another tenant cannot set it, and the table refuses what is not a CURP', async () => {
    await expect(updateEntityTaxProfile(
      f.entityId, other.tenantId, { curp: CURP }, { userId: other.userId, tenantId: other.tenantId }
    )).rejects.toThrow(/not found/i);
    await expect(query(`UPDATE legal_entities SET curp = 'NOT A CURP' WHERE id = $1`, [f.entityId]))
      .rejects.toThrow(/legal_entities_curp_shape/);
  }, 120_000);
});
