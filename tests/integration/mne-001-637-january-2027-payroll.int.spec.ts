import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import Decimal from 'decimal.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { calculatePayRun, createPayRun, type PayRunInput } from '../../src/services/payroll/common/pay-run-service.js';
import { registerPayRunCommand } from '../../src/cli/pay-run-command.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';

// ============================================================
// MNE-001-637 (#953) · THE MEXICAN PAYROLL PAID IN JANUARY 2027
//
// On the MIGRATED catalogue, nothing loaded here: before migration 407 a run
// paid on 15 January 2027 is refused (no `tax_parameters` window and no 2027
// tariff).
//
// THE FIGURES ARE WORKED BY HAND. A fortnight of 15 days, 1 to 15 January 2027.
//   Minimum wage: 348.12 general, 462.91 border (DOF 21-12-2026, note 5808309).
//   UMA 117.31 and 3 566.22 a month: the 2026 one, in force until 31 January.
//   Quincenal tariff, the 2026 one (LISR art. 152): bracket 3 from 3 537.16,
//   207.75 plus 10.88 %; bracket 4 from 6 216.16, 499.20 plus 16 %; bracket 6
//   from 8 651.41, 916.20 plus 21.36 %; bracket 7 from 17 448.76, 2 795.25 plus
//   23.52 %. Subsidy 17.82 % × 3 566.22 = 635.50, × 15 / 30.4 = 313.57, for a
//   monthly income of at most 12 699.39: the decree of DOF 28-12-2026 (note
//   5809124), loaded by MNE-001-638. Until then this spec held 264.30, 15.02 %
//   of the decree of 2025.
//
//   Minimum wage, general: 15 × 348.12 = 5 221.80. Tariff 207.75 + 1 684.64 ×
//     0.1088 = 391.04, not withheld (LISR art. 96). SBC 365.76: the worker's
//     quota 0.83 + 13.72 + 20.57 + 34.29 + 61.72 = 131.13 is the employer's (LSS
//     art. 36); the employer's own is 1 140.73, its old-age branch at 7.164 %
//     (365.76 is over one minimum wage and 3.118 UMA) = 393.05. In all 1 271.86.
//   Minimum wage, border: 15 × 462.91 = 6 943.65. Tariff 499.20 + 727.49 × 0.16 =
//     615.60, not withheld; no subsidy (13 887.30 a month). SBC 486.37: worker
//     181.34, employer 1 522.65 (old age 8.603 %, 4.146 UMA, 627.64): 1 703.99.
//   Above the minimum, general: 12 500.00. ISR 916.20 + 3 848.59 × 0.2136 =
//     1 738.26; SBC 875.00, IMSS 31.38 + 32.81 + 49.22 + 82.03 + 147.66 = 343.10;
//     net 10 418.64.
//   Above the minimum, border: 20 000.00. ISR 2 795.25 + 2 551.24 × 0.2352 =
//     3 395.30; SBC 1 400.89, IMSS 62.94 + 52.53 + 78.80 + 131.33 + 236.40 =
//     562.00; net 16 042.70.
// ============================================================

/** Anexo 8 of the RMF 2026 (DOF 28-12-2025, note 5777219), part B, typed from the note. */
const ANEXO_8: Record<string, string[]> = {
  // [lower limit, upper limit, fixed quota] of the eleven brackets.
  daily: [
    '0.01 27.78 0.00', '27.79 235.81 0.53', '235.82 414.41 13.85', '414.42 481.73 33.28', '481.74 576.76 44.05',
    '576.77 1163.25 61.08', '1163.26 1833.44 186.35', '1833.45 3500.35 343.98', '3500.36 4667.13 844.05',
    '4667.14 14001.38 1217.42', '14001.39 - 4391.07',
  ],
  weekly: [
    '0.01 194.46 0.00', '194.47 1650.67 3.71', '1650.68 2900.87 96.95', '2900.88 3372.11 232.96', '3372.12 4037.32 308.35',
    '4037.33 8142.75 427.56', '8142.76 12834.08 1304.45', '12834.09 24502.45 2407.86', '24502.46 32669.91 5908.35',
    '32669.92 98009.66 8521.94', '98009.67 - 30737.49',
  ],
  decenal: [
    '0.01 277.80 0.00', '277.81 2358.10 5.30', '2358.11 4144.10 138.50', '4144.11 4817.30 332.80', '4817.31 5767.60 440.50',
    '5767.61 11632.50 610.80', '11632.51 18334.40 1863.50', '18334.41 35003.50 3439.80', '35003.51 46671.30 8440.50',
    '46671.31 140013.80 12174.20', '140013.81 - 43910.70',
  ],
  quincenal: [
    '0.01 416.70 0.00', '416.71 3537.15 7.95', '3537.16 6216.15 207.75', '6216.16 7225.95 499.20', '7225.96 8651.40 660.75',
    '8651.41 17448.75 916.20', '17448.76 27501.60 2795.25', '27501.61 52505.25 5159.70', '52505.26 70006.95 12660.75',
    '70006.96 210020.70 18261.30', '210020.71 - 65866.05',
  ],
  monthly: [
    '0.01 844.59 0.00', '844.60 7168.51 16.22', '7168.52 12598.02 420.95', '12598.03 14644.64 1011.68',
    '14644.65 17533.64 1339.14', '17533.65 35362.83 1856.84', '35362.84 55736.68 5665.16', '55736.69 106410.50 10457.09',
    '106410.51 141880.66 25659.23', '141880.67 425641.99 37009.69', '425642.00 - 133488.54',
  ],
};
const RATES = ['1.92', '6.40', '10.88', '16.00', '17.92', '21.36', '23.52', '30.00', '32.00', '34.00', '35.00'];

const plain = {
  dim: (x: string) => x, bold: (x: string) => x, cyan: (x: string) => x,
  red: (x: string) => x, green: (x: string) => x, yellow: (x: string) => x,
};

interface Worker { daily: string; zone: 'northern_border' | null; sbc: string; wage: number }
interface Paid {
  isr: string; subsidy: string; imssEmployee: string; imssEmployer: string; infonavit: string; net: string;
  details: Record<string, { [key: string]: unknown } | undefined>;
  employerNote: string;
}

let f: Fixture;
let email: string;
let serial = 0;

/** A run of 1 to 15 January 2027, paid on the 15th, created and not calculated. */
async function januaryRun(w: Worker): Promise<{ runId: string; input: PayRunInput }> {
  serial += 1;
  const [scheduleId, employeeId, periodId] = [uuidv4(), uuidv4(), uuidv4()];
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, $4, 'quincenal', 'MX', '2027-01-01', true)`,
    [scheduleId, f.tenantId, f.entityId, `Quincenal ${serial}`]
  );
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, status,
       country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat, pay_schedule_id, salary_type,
       currency_code, annual_salary, minimum_wage_zone)
     VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2025-06-01', 'active', 'MX', 'XAXX010101000',
       'XAXX010101HDFXXX01', $5, $6, '01', '02', $7, 'salary', 'MXN', $8, $9)`,
    [employeeId, f.tenantId, f.entityId, `MX-637-${serial}`, String(serial).padStart(11, '7'), w.sbc, scheduleId,
      new Decimal(w.daily).times(365).toFixed(2), w.zone]
  );
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, '2027-01-01', '2027-01-15', '2027-01-15', 2027, 'draft')`,
    [periodId, f.tenantId, scheduleId]
  );
  const input: PayRunInput = {
    tenant_id: f.tenantId, pay_period_id: periodId, created_by: f.userId,
    employee_inputs: [{ employee_id: employeeId, earnings: [{ earning_type: 'salary', amount: w.wage, cfdi_clave_sat: '001' }] }],
  };
  return { runId: await createPayRun(input, entityScope(f.tenantId, f.entityId)), input };
}

async function paid(w: Worker): Promise<Paid> {
  const { runId, input } = await januaryRun(w);
  const result = await calculatePayRun(runId, input, entityScope(f.tenantId, f.entityId));
  expect(result.warnings).toEqual([]);
  const { rows } = await query<Paid>(
    `SELECT p.isr_withheld::numeric(14,2)::text AS isr, p.subsidio_empleo::numeric(14,2)::text AS subsidy,
            p.imss_employee::numeric(14,2)::text AS "imssEmployee", p.imss_employer::numeric(14,2)::text AS "imssEmployer",
            p.infonavit_employer::numeric(14,2)::text AS infonavit, p.net_pay::numeric(14,2)::text AS net,
            p.calculation_details AS details,
            (SELECT t.calculation_notes FROM paycheck_taxes t
              WHERE t.paycheck_id = p.id AND t.tax_type = 'imss' AND t.employee_employer = 'ER') AS "employerNote"
       FROM paychecks p WHERE p.pay_run_id = $1 AND p.tenant_id = $2`,
    [runId, f.tenantId]
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-637 · January 2027 payroll');
  await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('a paycheck paid on 15 January 2027, one per area, to the cent', () => {
  it('ACCEPTANCE: the minimum wage of the general area, 5 221.80: nothing withheld and the whole wage paid', async () => {
    const p = await paid({ daily: '348.12', zone: null, sbc: '365.7600', wage: 5221.8 });
    expect(p).toMatchObject({
      isr: '0.00', subsidy: '313.57', imssEmployee: '0.00', imssEmployer: '1271.86', infonavit: '274.32', net: '5221.80',
    });
    expect(p.details.minimum_wage_isr_exemption).toMatchObject({
      treatment: 'not_withheld', zone: 'general', daily_minimum: '348.12', days: 15,
      minimum_of_period: '5221.80', tariff_isr_not_withheld: '391.04',
    });
    expect(p.employerNote).toContain('at 7.164 %, UMA 117.31, minimum wage 348.12');
  });

  it('ACCEPTANCE: the minimum wage of the northern border, 6 943.65: nothing withheld and the whole wage paid', async () => {
    const p = await paid({ daily: '462.91', zone: 'northern_border', sbc: '486.3700', wage: 6943.65 });
    expect(p).toMatchObject({
      isr: '0.00', subsidy: '0.00', imssEmployee: '0.00', imssEmployer: '1703.99', infonavit: '364.78', net: '6943.65',
    });
    expect(p.details.minimum_wage_isr_exemption).toMatchObject({
      treatment: 'not_withheld', zone: 'northern_border', daily_minimum: '462.91', days: 15,
      minimum_of_period: '6943.65', tariff_isr_not_withheld: '615.60',
    });
    expect(p.employerNote).toContain('at 8.603 %, UMA 117.31, minimum wage 462.91');
  });

  it('above the minimum in the general area, 12 500.00: the tariff withholds 1 738.26 and the net is 10 418.64', async () => {
    const p = await paid({ daily: '833.33', zone: null, sbc: '875.0000', wage: 12500 });
    expect(p).toMatchObject({ isr: '1738.26', subsidy: '0.00', imssEmployee: '343.10', net: '10418.64' });
  });

  it('above the minimum at the northern border, 20 000.00: the tariff withholds 3 395.30 and the net is 16 042.70', async () => {
    const p = await paid({ daily: '1333.33', zone: 'northern_border', sbc: '1400.8900', wage: 20000 });
    expect(p).toMatchObject({ isr: '3395.30', subsidy: '0.00', imssEmployee: '562.00', net: '16042.70' });
  });

  it('ACCEPTANCE: `pay-run calculate` prints no expired-parameter warning', async () => {
    const { runId, input } = await januaryRun({ daily: '348.12', zone: null, sbc: '365.7600', wage: 5221.8 });
    const file = join(mkdtempSync(join(tmpdir(), 'mne637-')), 'inputs.json');
    writeFileSync(file, JSON.stringify(input));
    let exitCode: number | undefined;
    const out: string[] = [];
    const err: string[] = [];
    const errs: unknown[] = [];
    const [write, writeErr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
    process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
    try {
      const program = new Command('mnemosine');
      registerPayRunCommand(program, {
        palette: plain,
        shutdown: (c: number) => { exitCode = c; },
        reportError: (e: unknown) => { errs.push(e); },
        confirm: async () => true,
      });
      await program.parseAsync(['node', 'mnemosine', 'pay-run', 'calculate', runId, '--file', file, '--json',
        '-e', f.entityId, '-t', f.tenantId, '-u', email]);
    } finally {
      process.stdout.write = write;
      process.stderr.write = writeErr;
    }
    expect(exitCode, String(errs[0])).toBe(0);
    const [row] = (JSON.parse(out.join('')) as { rows: { status: string; warnings: string[] }[] }).rows;
    expect(row.status).toBe('calculated');
    expect(row.warnings).toEqual([]);
    expect(err.join('')).not.toMatch(/2026-01-01|315\.04|440\.87/);
  });
});

describe('the rows migration 407 loads', () => {
  it('one window, 1 to 31 January 2027: the February 2026 one with both minimum wages of 2027 and nothing else changed', async () => {
    const { rows } = await query<{ tax_year: number; from: string; to: string; params: Record<string, unknown> }>(
      `SELECT tax_year, effective_from::text AS from, effective_to::text AS to, params
         FROM tax_parameters WHERE jurisdiction = 'MX' AND effective_from IN ('2026-02-01', '2027-01-01') ORDER BY effective_from`
    );
    const [february, january] = rows;
    expect(january).toMatchObject({ tax_year: 2027, from: '2027-01-01', to: '2027-01-31' });
    expect(january.params).toEqual({
      ...february.params, salario_minimo_general_diario: 348.12, salario_minimo_frontera_diario: 462.91,
    });
    expect(january.params).toMatchObject({ uma_daily: 117.31, uma_monthly: 3566.22, uma_annual: 42794.64 });
  });

  it.each(Object.keys(ANEXO_8))('the 2027 %s tariff is Anexo 8 of the RMF 2026, and each row says why', async (frequency) => {
    const { rows } = await query<{ limits: string; percent: string; from: string; to: string; url: string; note: string }>(
      `SELECT concat_ws(' ', bracket_low::numeric(14,2), COALESCE(bracket_high::numeric(14,2)::text, '-'), base_tax::numeric(14,2)) AS limits,
              (rate * 100)::numeric(5,2)::text AS percent, effective_from::text AS from, effective_to::text AS to,
              data->>'source_url' AS url, data->>'source_note' AS note
         FROM tax_tables WHERE jurisdiction = 'MX' AND tax_type = 'isr' AND tax_year = 2027 AND pay_frequency = $1
        ORDER BY bracket_order`,
      [frequency]
    );
    expect(rows.map((r) => r.limits)).toEqual(ANEXO_8[frequency]);
    expect(rows.map((r) => r.percent)).toEqual(RATES);
    for (const r of rows) {
      expect([r.from, r.to]).toEqual(['2027-01-01', '2027-12-31']);
      expect(r.url).toContain('codigo=5777219');
      expect(r.note).toMatch(/^A copy of the 2026 tariff .* LISR art\. 152/);
      expect(r.note).toContain('note 5775730');
      expect(r.note).toContain('note 5807262');
    }
  });

  it('the legal book holds both minimum wages from 1 January 2027, with the DOF note, equal to the ones the payroll reads', async () => {
    const { rows } = await query(
      `SELECT l.key, l.unit, l.source_url, l.value::numeric = (w.params ->> w.member)::numeric AS "equalsPayroll", l.value::numeric(14,2)::text AS value
         FROM legal_parameters l
         JOIN (SELECT params, key, member FROM tax_parameters, (VALUES
                 ('minimum_wage.daily_general', 'salario_minimo_general_diario'),
                 ('minimum_wage.daily_border_zone', 'salario_minimo_frontera_diario')) AS pair (key, member)
                WHERE jurisdiction = 'MX' AND effective_from = '2027-01-01') w ON w.key = l.key
        WHERE l.jurisdiction = 'MX' AND l.effective_from = '2027-01-01' ORDER BY l.key`
    );
    const common = { unit: 'MXN', source_url: 'https://dof.gob.mx/nota_detalle.php?codigo=5808309&fecha=21/12/2026', equalsPayroll: true };
    expect(rows).toEqual([
      { key: 'minimum_wage.daily_border_zone', value: '462.91', ...common },
      { key: 'minimum_wage.daily_general', value: '348.12', ...common },
    ]);
  });
});
