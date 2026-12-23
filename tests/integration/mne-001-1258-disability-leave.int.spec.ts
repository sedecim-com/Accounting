import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { approvePayRun, calculatePayRun, createPayRun, type PayRunInput } from '../../src/services/payroll/common/pay-run-service.js';
import { postPayRunToGL } from '../../src/services/payroll/common/gl-posting-service.js';
import { generateSuaFile } from '../../src/services/payroll/mx/sua-generator.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { validateUnsealedCfdi } from '../../src/services/sat/cfdi40/income-cfdi.js';
import { validateAgainstPayrollComplementXsd } from '../../src/services/sat/cfdi40/official-xsd.js';
import { registerPayRunCommand } from '../../src/cli/pay-run-command.js';
import type { ValidationError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1258 (#1340), against Postgres: a leave typed on the lines of
// `pay-run calculate` reaches the paycheck, the IMSS quotas, the employer
// liability, the month's quota sheet, the entry and the payroll CFDI.
//
// The hand figures (SBC 330.00, risk premium 0.54355 %, UMA 117.31) are
// worked in tests/payroll/mx/mne-001-1258-disability-leave.spec.ts: a
// fortnight with five certified days charges 78.38 and 703.61 (117.56 and
// 1 005.91 without them); the week of 26 November with four of them, 23.51
// and 227.58, of which November is 93.46 with one contribution day and
// December 134.12 with two. INFONAVIT keeps every day (its law, art. 29):
// 5 % × 4 950.00 = 247.50, and 5 % × 330.00 × 7 = 115.50, 82.50 and 33.00.
// Synthetic data; the PAC is a spy and is never reached for real.
// ============================================================

apartarCatalogos('mx_isn_tasas_estatales');

const plain = {
  dim: (x: string) => x, bold: (x: string) => x, cyan: (x: string) => x,
  red: (x: string) => x, green: (x: string) => x, yellow: (x: string) => x,
};

type Line = Record<string, unknown>;
const salary = (amount: number): Line => ({ earning_type: 'salary', amount, cfdi_clave_sat: '001' });
const leave = (more: Line = {}): Line => ({
  earning_type: 'social_welfare', amount: 1650, cfdi_clave_sat: '014',
  days: 5, disability_type: '02', disability_from: '2026-12-04', disability_imss_certified: true, ...more,
});
const discount = (more: Line = {}): Line => ({
  deduction_type: 'disability_leave', is_pre_tax: false, amount: 1650, cfdi_clave_sat: '006',
  days: 5, disability_type: '02', disability_from: '2026-12-04', disability_imss_certified: true, ...more,
});

describe('MNE-001-1258 · a disability leave from the run to the receipt and the quotas', () => {
  let f: Fixture;
  let email: string;
  let hired = 0;
  const pac = vi.spyOn(pacRouter, 'stamp');
  const scope = () => entityScope(f.tenantId, f.entityId);

  async function schedule(frequency: string): Promise<string> {
    const id = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $5, $4, 'MX', '2026-01-01', true)`,
      [id, f.tenantId, f.entityId, frequency, `${frequency} ${id}`]
    );
    return id;
  }

  /** One period and its own schedule: a period takes one regular run, and a schedule one period a start. */
  async function newPeriod(start = '2026-12-01', end = '2026-12-15', frequency = 'quincenal'): Promise<string> {
    const id = uuidv4();
    const scheduleId = await schedule(frequency);
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
      [id, f.tenantId, scheduleId, start, end]
    );
    return id;
  }

  async function newEmployee(): Promise<string> {
    const id = uuidv4();
    hired += 1;
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, second_last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_contrato_sat, tipo_regimen_sat,
         work_state, salary_type, currency_code, postal_code)
       VALUES ($1, $2, $3, $4, 'INGRID', 'XODAR', 'JIMENEZ', '2025-01-06', 'active', 'MX',
         'XOJI740919U48', 'XOJI740919MQTDMN01', $5, '330.0000', '01', '01', '02',
         'QUE', 'salary', 'MXN', '76028')`,
      [id, f.tenantId, f.entityId, `L-${hired}`, String(hired).padStart(11, '7')]
    );
    return id;
  }

  const inputOf = (periodId: string, employeeId: string, earnings: Line[], deductions: Line[] = [], runType = 'regular'): PayRunInput => ({
    tenant_id: f.tenantId, pay_period_id: periodId, created_by: f.userId, run_type: runType as 'regular',
    employee_inputs: [{ employee_id: employeeId, earnings: earnings as never, deductions: deductions as never }],
  });

  async function calculated(input: PayRunInput) {
    const runId = await createPayRun(input, scope());
    const { warnings } = await calculatePayRun(runId, input, scope());
    return { runId, notices: warnings.filter((w) => 'reason' in w) as unknown as Line[] };
  }

  const charged = async (runId: string) => (await query<Record<string, string>>(
    `SELECT id, imss_employee::numeric(14,2)::text AS worker, imss_employer::numeric(14,2)::text AS employer,
            infonavit_employer::numeric(14,2)::text AS housing
       FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`,
    [runId, f.tenantId]
  )).rows[0];

  const liability = async (runId: string, taxType: string) => (await query<{ period: string; amount: string }>(
    `SELECT to_char(period_start, 'YYYY-MM') AS period, amount::numeric(14,2)::text AS amount FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type = $3 ORDER BY period_start`,
    [f.tenantId, runId, taxType]
  )).rows;

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1258 · disability leave');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
    await query(
      `UPDATE legal_entities SET tax_id = 'EKU9003173C9', tax_regime = '601', tax_postal_code = '42501',
              imss_registro_patronal = 'B5510768100' WHERE id = $1 AND tenant_id = $2`,
      [f.entityId, f.tenantId]
    );
    await loadClassOneRiskPremium(f.tenantId, f.entityId);
    await query(
      `INSERT INTO mx_isn_tasas_estatales (estado, vigencia_desde, vigencia_hasta, tasa, regimen, exencion_mensual, fundamento)
       VALUES ('QUE', '2026-01-01', NULL, 0.03, 'tasa_plana', NULL, 'synthetic rate of this spec')`
    );
    email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
    pac.mockResolvedValue({
      uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(),
      no_certificado_sat: '0000', sello_sat: '', provider_used: 'prueba', simulado: true,
    });
  }, 180_000);

  afterAll(() => pac.mockRestore());

  it('ACCEPTANCE: overtime and a leave in one paycheck: the quotas by hand, and a CFDI both schemas accept', async () => {
    const overtime = { earning_type: 'overtime', amount: 300, hours: 6, days: 2 };
    const { runId, notices } = await calculated(inputOf(await newPeriod(), await newEmployee(), [salary(3300), overtime, leave()]));
    const paycheck = await charged(runId);
    expect(paycheck).toMatchObject({ worker: '78.38', employer: '703.61', housing: '247.50' });
    expect(notices).toEqual([]);
    await approvePayRun(runId, f.userId, scope());

    const { xml } = await generateAndStampCfdiNomina(paycheck.id, { tenantId: f.tenantId, userId: f.userId }, scope());
    expect(xml).toContain('<nomina12:HorasExtra Dias="2" TipoHoras="01" HorasExtra="6" ImportePagado="300.00"/>');
    expect(xml).toContain('<nomina12:Incapacidad DiasIncapacidad="5" TipoIncapacidad="02" ImporteMonetario="1650.00"/>');
    const node = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml)![0];
    expect(validateUnsealedCfdi(xml.replace(/\s*<cfdi:Complemento>[\s\S]*<\/cfdi:Complemento>/, '')).errors).toEqual([]);
    expect(validateAgainstPayrollComplementXsd(
      node.replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ')
    ).errors).toEqual([]);
  });

  it('another run of the period, with no leave of its own, charges none of the days on leave', async () => {
    const period = await newPeriod();
    const employee = await newEmployee();
    await calculated(inputOf(period, employee, [salary(3300), leave()]));
    const bonus = await calculated(inputOf(period, employee, [{ earning_type: 'aguinaldo', amount: 4950, cfdi_clave_sat: '002' }], [], 'bonus'));
    expect(await charged(bonus.runId)).toMatchObject({ worker: '0.00', employer: '0.00', housing: '0.00' });
    expect(bonus.notices).toEqual([]);
  });

  it('a leave recorded only in a later run is said, with what was already charged and the days; calculating the first again settles it', async () => {
    const period = await newPeriod();
    const employee = await newEmployee();
    const first = await calculated(inputOf(period, employee, [salary(4950)]));
    expect(await charged(first.runId)).toMatchObject({ worker: '117.56', employer: '1005.91' });
    const later = await calculated(inputOf(period, employee, [leave()], [], 'off_cycle'));
    expect(await charged(later.runId)).toMatchObject({ worker: '0.00', employer: '0.00' });
    expect(later.notices).toEqual([expect.objectContaining({
      reason: 'already_charged', from: '2026-12-04', to: '2026-12-08', days: 5,
      charged_employee: '117.56', due_employee: '78.38', charged_employer: '1005.91', due_employer: '703.61',
    })]);
    await calculatePayRun(first.runId, inputOf(period, employee, [salary(4950)]), scope());
    expect(await charged(first.runId)).toMatchObject({ worker: '78.38', employer: '703.61' });
  });

  it('a week across two months: the liability and the quota sheet give each month its own days', async () => {
    const { runId } = await calculated(inputOf(
      await newPeriod('2026-11-26', '2026-12-02', 'weekly'), await newEmployee(),
      [salary(990), leave({ amount: 1320, days: 4, disability_from: '2026-11-27' })]
    ));
    expect(await charged(runId)).toMatchObject({ worker: '23.51', employer: '227.58', housing: '115.50' });
    await approvePayRun(runId, f.userId, scope());
    expect(await liability(runId, 'imss_employer')).toEqual([{ period: '2026-11', amount: '93.46' }, { period: '2026-12', amount: '134.12' }]);
    expect(await liability(runId, 'infonavit_employer')).toEqual([{ period: '2026-11', amount: '82.50' }, { period: '2026-12', amount: '33.00' }]);

    // November has no other approved run of this entity, so the sheet is this worker's.
    const { content, filing } = await generateSuaFile(f.tenantId, f.entityId, 2026, 11, { record: false });
    expect(filing.totals).toMatchObject({ imss_employer: 93.46, imss_employee: 7.84, infonavit_employer: 82.5 });
    const line = content.split('\r\n').find((l) => l.startsWith(String(hired).padStart(11, '7')))!;
    expect(line.slice(131, 133)).toBe('01');
  });

  it('a leave the IMSS did not certify, and a type 04 licence, charge every day and are named with their days', async () => {
    for (const [more, reason] of [
      [{ disability_imss_certified: false }, 'not_certified'], [{ disability_type: '04' }, 'child_care_licence'],
    ] as const) {
      const r = await calculated(inputOf(await newPeriod(), await newEmployee(), [salary(3300), leave(more)]));
      expect(await charged(r.runId)).toMatchObject({ worker: '117.56', employer: '1005.91' });
      expect(r.notices).toEqual([expect.objectContaining({ reason, from: '2026-12-04', to: '2026-12-08', days: 5 })]);
    }
  });

  it('a leave discounted (006) takes its days out of the quotas, and the entry gives it back to the wages expense', async () => {
    const { runId, notices } = await calculated(inputOf(await newPeriod(), await newEmployee(), [salary(4950)], [discount()]));
    expect(await charged(runId)).toMatchObject({ worker: '78.38', employer: '703.61' });
    expect(notices).toEqual([expect.objectContaining({ reason: 'discount_in_the_isr_base', amount: '1650.00' })]);
    await approvePayRun(runId, f.userId, scope());
    const entry = await postPayRunToGL(runId, f.userId, f.tenantId, f.entityId);
    const { rows } = await query<{ code: string; debit: string; credit: string }>(
      `SELECT a.code AS code, COALESCE(SUM(l.debit_amount), 0)::numeric(14,2)::text AS debit,
              COALESCE(SUM(l.credit_amount), 0)::numeric(14,2)::text AS credit
         FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
        WHERE l.journal_entry_id = $1 GROUP BY a.code ORDER BY a.code COLLATE "C"`,
      [entry]
    );
    const wages = rows.find((r) => r.debit === '4950.00');
    expect(wages?.credit).toBe('1650.00');
    // Nobody is owed the discount: it is not a garnishment payable.
    const payable = await query<{ code: string }>(
      `SELECT a.code AS code FROM payroll_account_mapping m JOIN accounts a ON a.id = m.account_id
        WHERE m.entity_id = $1 AND m.bucket = 'garnishment_payable'`,
      [f.entityId]
    );
    expect(rows.map((r) => r.code)).not.toContain(payable.rows[0].code);
  });

  it('a line with missing data is refused and writes no paycheck', async () => {
    const input = inputOf(await newPeriod(), await newEmployee(), [salary(3300), { earning_type: 'social_welfare', amount: 1650, cfdi_clave_sat: '014' }]);
    const runId = await createPayRun(input, scope());
    const err = await calculatePayRun(runId, input, scope()).then(() => null, (e: unknown) => e as ValidationError);
    expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.disability_leave_refused');
    expect(await charged(runId)).toBeUndefined();
  });

  it('the terminal records it from the file and says the notices, in JSON and on stderr', async () => {
    const input = inputOf(await newPeriod(), await newEmployee(), [salary(3300), leave({ disability_imss_certified: false })]);
    const runId = await createPayRun(input, scope());
    const file = join(mkdtempSync(join(tmpdir(), 'mne1258-')), 'inputs.json');
    writeFileSync(file, JSON.stringify(input.employee_inputs));
    const cli = async (more: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      let exitCode: number | undefined;
      const write = process.stdout.write.bind(process.stdout);
      const writeErr = process.stderr.write.bind(process.stderr);
      process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
      process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
      try {
        const p = new Command('mnemosine');
        registerPayRunCommand(p, {
          palette: plain as never, shutdown: (c: number) => { exitCode = c; }, reportError: (e) => { err.push(String(e)); }, confirm: async () => true,
        });
        await p.parseAsync(['node', 'mnemosine', 'pay-run', 'calculate', runId, '--file', file, ...more, '-e', f.entityId, '-t', f.tenantId, '-u', email]);
      } finally {
        process.stdout.write = write;
        process.stderr.write = writeErr;
      }
      expect(exitCode, err.join('')).toBe(0);
      return { out: out.join(''), err: err.join('') };
    };
    const [row] = (JSON.parse((await cli(['--json'])).out) as { rows: { warnings: string[] }[] }).rows;
    const said = row.warnings.filter((w) => w.includes('2026-12-04'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('2026-12-08');
    expect((await cli([])).err).toContain(said[0]);
  });
});
