import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import pg from 'pg';
import Decimal from 'decimal.js';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { declarePayrollCfdiParties } from './helpers/payroll-cfdi-parties.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { approvePayRun, createPayRun, calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { previewPayRunEntry } from '../../src/services/payroll/common/gl-posting-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { generateSuaFile } from '../../src/services/payroll/mx/sua-generator.js';

// ============================================================
// MNE-001-924 (#1076) · THE EMPLOYER PAYS THE WORKER'S IMSS QUOTA OF WHO EARNS
// THE MINIMUM WAGE
//
// LSS art. 36: «Corresponde al patrón pagar íntegramente la cuota señalada
// para los trabajadores, en los casos en que éstos perciban como cuota diaria
// el salario mínimo.» The quota was withheld from every worker.
//
// THE FIGURES ARE WORKED BY HAND. Fortnight 1 to 15 November 2026, UMA 117.31,
// minimum wage 315.04, work-risk class I.
//
//   Worker A, 315.04 a day, SBC 330.57: base 330.57 × 15 = 4 958.55.
//     worker's quota (0.25 + 0.375 + 0.625 + 1.125 = 2.375 %; no excess over
//       3 UMA = 351.93): 4 958.55 × 0.02375                            = 117.77
//     employer's quota: fixed 20.4 % × 117.31 × 15 = 358.9686; cash benefits
//       0.7 % = 34.7099; pensioners 1.05 % = 52.0648; disability 1.75 % =
//       86.7746; nurseries 1 % = 49.5855; risk 0.54355 % = 26.9522; retirement
//       2 % = 99.1710; old age, band up to 3.00 UMA (330.57 / 117.31 = 2.81),
//       6.026 % = 298.8022                                             = 1 007.03
//     develop: 117.77 withheld. By the law: 0.00 withheld, and the employer's
//       side carries 1 007.03 + 117.77                                 = 1 124.80
//     net pay 4 725.60: no ISR either (LISR art. 96, MNE-001-923).
//
//   Worker B, 25 000.00 a month, SBC 874.42: base 13 116.30; excess over 3 UMA
//     522.49 a day.
//     worker's quota: 13 116.30 × 0.02375 + 522.49 × 0.4 % × 15        = 342.86
//     employer's quota: 358.9686 + 522.49 × 1.1 % × 15 (86.2109) + 91.8141 +
//       137.7212 + 229.5353 + 131.1630 + 71.2936 + 262.3260 + old age above
//       4 UMA, 7.513 % (985.4276)                                      = 2 354.46
//
//   Both together, before and after: 1 007.03 + 117.77 + 2 354.46 + 342.86 =
//   3 822.12 owed to the IMSS. What moves is who bears A's 117.77.
// ============================================================

// State payroll tax rates are a GLOBAL catalog; this file seeds one.
apartarCatalogos('mx_isn_tasas_estatales');

interface Paycheck {
  id: string;
  runId: string;
  imssEe: string;
  imssEr: string;
  isr: string;
  net: string;
  details: Record<string, unknown>;
}
type Earning = { earning_type: string; amount: number; cfdi_clave_sat: string };

describe('the employer pays the IMSS quota of the worker who earns the minimum wage (LSS art. 36)', () => {
  const salary = (amount: number): Earning => ({ earning_type: 'salary', amount, cfdi_clave_sat: '001' });
  const bonus = (amount: number): Earning => ({ earning_type: 'bonus', amount, cfdi_clave_sat: '038' });
  const annualOf = (daily: string): string => new Decimal(daily).times(365).toFixed(2);
  let f: Fixture;
  let serial = 0;
  interface Worker { id: string; scheduleId: string }

  /** A fortnightly calendar of its own: a calendar holds each period once. */
  async function calendar(): Promise<string> {
    const id = uuidv4();
    serial += 1;
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $4, 'quincenal', 'MX', '2026-01-01', true)`,
      [id, f.tenantId, f.entityId, `Quincenal ${serial}`]
    );
    return id;
  }

  /** A worker paid `daily` a day by contract (null: no annual salary loaded), with this SBC. */
  async function worker(daily: string | null, sbc = '330.5700', scheduleId?: string): Promise<Worker> {
    const id = uuidv4();
    const schedule = scheduleId ?? (await calendar());
    serial += 1;
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat,
         work_state, pay_schedule_id, salary_type, currency_code, annual_salary)
       VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2024-01-01', 'active', 'MX', 'XAXX010101000',
         'XAXX010101HDFXXX01', $5, $6, '01', '02', 'JA', $7, 'salary', 'MXN', $8)`,
      [id, f.tenantId, f.entityId, `MX-924-${serial}`, String(serial).padStart(11, '7'), sbc, schedule,
        daily === null ? null : annualOf(daily)]
    );
    return { id, scheduleId: schedule };
  }

  /** A run through the services of `pay-run create` and `pay-run calculate`; `apartIn` pays a bonus run in that period. */
  async function run(
    pays: Array<[Worker, Earning[]]>, [start, end]: [string, string] = ['2026-11-01', '2026-11-15'], apartIn?: string
  ): Promise<{ runId: string; periodId: string; paychecks: Paycheck[] }> {
    const periodId = apartIn ?? uuidv4();
    if (!apartIn) {
      await query(
        `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
         VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
        [periodId, f.tenantId, pays[0][0].scheduleId, start, end]
      );
    }
    const input = {
      tenant_id: f.tenantId, pay_period_id: periodId, run_type: apartIn ? ('bonus' as const) : ('regular' as const),
      created_by: f.userId, employee_inputs: pays.map(([w, earnings]) => ({ employee_id: w.id, earnings })),
    };
    const scope = entityScope(f.tenantId, f.entityId);
    const runId = await createPayRun(input, scope);
    await calculatePayRun(runId, input, scope);
    const { rows } = await query<Paycheck & { employee_id: string }>(
      `SELECT id, pay_run_id AS "runId", employee_id, imss_employee::numeric(14,2)::text AS "imssEe",
              imss_employer::numeric(14,2)::text AS "imssEr", isr_withheld::numeric(14,2)::text AS isr,
              net_pay::numeric(14,2)::text AS net, calculation_details AS details
         FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`,
      [runId, f.tenantId]
    );
    // In the order the workers were given.
    return { runId, periodId, paychecks: pays.map(([w]) => rows.find((r) => r.employee_id === w.id)!) };
  }

  const taxRows = async (paycheckId: string): Promise<Record<string, { amount: string; notes: string | null }>> => {
    const { rows } = await query<{ row: string; amount: string; notes: string | null }>(
      `SELECT employee_employer || ' ' || tax_type AS row, tax_amount::numeric(14,2)::text AS amount,
              calculation_notes AS notes
         FROM paycheck_taxes WHERE paycheck_id = $1 AND tax_type LIKE 'imss%'`,
      [paycheckId]
    );
    return Object.fromEntries(rows.map((r) => [r.row, { amount: r.amount, notes: r.notes }]));
  };

  afterEach(() => vi.restoreAllMocks());

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-924 · IMSS quota absorbed at the minimum wage');
    await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
    await query(
      `INSERT INTO mx_isn_tasas_estatales (estado, vigencia_desde, vigencia_hasta, tasa, regimen, exencion_mensual, fundamento)
       VALUES ('JA', '2026-01-01', NULL, 0.03, 'tasa_plana', NULL, 'Ley de Hacienda del Estado de Jalisco, art. 39')`
    );
  }, 180_000);

  describe('ACCEPTANCE: one fortnight, worker A at the minimum wage and worker B at 25 000.00 a month', () => {
    let runId: string;
    let a: Paycheck;
    let b: Paycheck;

    beforeAll(async () => {
      const workerA = await worker('315.04');
      const workerB = await worker('821.92', '874.4200', workerA.scheduleId);
      const calculated = await run([[workerA, [salary(4725.6)]], [workerB, [salary(12500)]]]);
      ({ runId, paychecks: [a, b] } = calculated);
    });

    it('the receipt of A withholds no quota: imss_employee 0.00, the employer carries 1 124.80, net pay 4 725.60', () => {
      // develop: imssEe 117.77, imssEr 1007.03, net 4607.83.
      expect({ imssEe: a.imssEe, imssEr: a.imssEr, isr: a.isr, net: a.net }).toEqual({
        imssEe: '0.00', imssEr: '1124.80', isr: '0.00', net: '4725.60',
      });
      expect(a.details.imss_worker_quota_absorbed).toBe(117.77);
    });

    it('paycheck_taxes keeps the worker row at 0, the employer row, and the absorbed quota on the employer side, with its note', async () => {
      const rows = await taxRows(a.id);
      expect(Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.amount]))).toEqual({
        'EE imss': '0.00', 'ER imss': '1007.03', 'ER imss_worker_quota_absorbed': '117.77',
      });
      for (const key of ['EE imss', 'ER imss_worker_quota_absorbed']) {
        expect(rows[key].notes).toContain('LSS art. 36');
        expect(rows[key].notes).toContain('117.77');
      }
    });

    it('worker B, above the minimum, keeps both quotas: 342.86 withheld, 2 354.46 of the employer', async () => {
      expect({ imssEe: b.imssEe, imssEr: b.imssEr }).toEqual({ imssEe: '342.86', imssEr: '2354.46' });
      expect(b.details).not.toHaveProperty('imss_worker_quota_absorbed');
      expect(Object.keys(await taxRows(b.id)).sort()).toEqual(['EE imss', 'ER imss']);
    });

    it('the liability, the entry and the SUA: the employer bears the 117.77, and the IMSS is owed the same 3 822.12', async () => {
      await approvePayRun(runId, f.userId, entityScope(f.tenantId, f.entityId));
      const liability = await query<{ amount: string }>(
        `SELECT SUM(amount)::numeric(14,2)::text AS amount FROM employer_tax_liabilities
          WHERE pay_run_id = $1 AND tenant_id = $2 AND tax_type = 'imss_employer'`,
        [runId, f.tenantId]
      );
      // 1 124.80 + 2 354.46; develop accrued 3 361.49.
      expect(liability.rows[0].amount).toBe('3479.26');

      const entry = await previewPayRunEntry(runId, f.tenantId, f.entityId);
      expect(entry.totalDebits).toBe(entry.totalCredits);
      const totals = await query<{ er: string; net: string }>(
        `SELECT total_employer_taxes::numeric(14,2)::text AS er, total_net_pay::numeric(14,2)::text AS net
           FROM pay_runs WHERE id = $1 AND tenant_id = $2`,
        [runId, f.tenantId]
      );
      const line = (description: RegExp) => entry.lines.filter((l) => description.test(l.description));
      // The employer's expense is every employer tax of the run, the absorbed quota among them.
      expect(line(/^Employer payroll taxes$/).map((l) => l.debit_amount)).toEqual([totals.rows[0].er]);
      expect(new Decimal(totals.rows[0].er).minus(3479.26).greaterThan(0)).toBe(true);
      // The IMSS payable is the total it was: 3 479.26 of the employer + 342.86 withheld from B.
      expect(line(/^IMSS EE\+ER$/).map((l) => Number(l.credit_amount))).toEqual([3822.12]);
      // And A is paid the whole 4 725.60.
      expect(new Decimal(totals.rows[0].net).minus(b.net).toFixed(2)).toBe('4725.60');

      const sua = await generateSuaFile(f.tenantId, f.entityId, 2026, 11, { record: false });
      expect(sua.filing.totals.imss_employer).toBe(3479.26);
      expect(sua.filing.totals.imss_employee).toBe(342.86);
      expect(new Decimal(sua.filing.totals.imss_employer).plus(sua.filing.totals.imss_employee).toFixed(2)).toBe('3822.12');
    });

    it('the CFDI of A has no deduction at all: no Deducciones node, no TotalDeducciones, no Descuento', async () => {
      const { pacRouter } = await import('../../src/services/integrations/mexico/pac/pac-router.js');
      const cfdi = await import('../../src/services/payroll/mx/cfdi-nomina-generator.js');
      vi.spyOn(pacRouter, 'stamp').mockResolvedValue({
        uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(),
        no_certificado_sat: '0000', sello_sat: '', provider_used: 'test', simulado: true,
      });
      await declarePayrollCfdiParties(f.tenantId, f.entityId);
      const { xml } = await cfdi.generateAndStampCfdiNomina(
        a.id, { tenantId: f.tenantId, userId: f.userId }, entityScope(f.tenantId, f.entityId)
      );
      expect(xml).not.toMatch(/Deduccion|TotalDeducciones|Descuento|TotalImpuestosRetenidos/);
      expect(xml).toMatch(/SubTotal="4725\.60"\s+Total="4725\.60"/);
      expect(xml).toMatch(/TipoOtroPago="002"[^>]*Importe="0\.00">\s*<nomina12:SubsidioAlEmpleo SubsidioCausado="264\.30"/);
      // MNE-001-928: the whole receipt with no deduction passes the SAT's schemas, the voucher
      // without its Complemento (cfdv40.xsd's wildcard is strict) and the complement alone.
      const { validateUnsealedCfdi } = await import('../../src/services/sat/cfdi40/income-cfdi.js');
      const { validateAgainstPayrollComplementXsd } = await import('../../src/services/sat/cfdi40/official-xsd.js');
      expect(validateUnsealedCfdi(xml.replace(/\s*<cfdi:Complemento>[\s\S]*<\/cfdi:Complemento>/, '')).errors).toEqual([]);
      const complement = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml)![0]
        .replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ');
      expect(validateAgainstPayrollComplementXsd(complement).errors).toEqual([]);
    }, 120_000);
  });

  it('one cent above the minimum, or with no annual salary loaded, the quota is withheld as before: 117.77', async () => {
    const { paychecks: [above] } = await run([[await worker('315.05'), [salary(4725.75)]]]);
    expect({ imssEe: above.imssEe, imssEr: above.imssEr }).toEqual({ imssEe: '117.77', imssEr: '1007.03' });
    const { paychecks: [unknown] } = await run([[await worker(null), [salary(4725.6)]]]);
    expect({ imssEe: unknown.imssEe, imssEr: unknown.imssEr }).toEqual({ imssEe: '117.77', imssEr: '1007.03' });
    expect(unknown.details).not.toHaveProperty('imss_worker_quota_absorbed');
  });

  it('the days of a period contribute once: a bonus run after the fortnight charges nothing on either side', async () => {
    const w = await worker('315.04');
    const first = await run([[w, [salary(4725.6)]]], ['2026-09-01', '2026-09-15']);
    expect(first.paychecks[0].imssEr).toBe('1124.80');
    const { paychecks: [apart] } = await run([[w, [bonus(1100)]]], undefined, first.periodId);
    expect({ imssEe: apart.imssEe, imssEr: apart.imssEr }).toEqual({ imssEe: '0.00', imssEr: '0.00' });
    expect(apart.details).not.toHaveProperty('imss_worker_quota_absorbed');
    // What the first paycheck absorbed counts as the worker's quota already charged.
    expect(apart.details.contributions_charged_by_other_paychecks_of_period).toMatchObject({
      imss_employee: '117.77', imss_employer: '1007.03',
    });
  });

  it('cost: the absorbing paycheck reads the worker\'s zone once, the read the ISR rule already made', async () => {
    const w = await worker('315.04');
    const spy = vi.spyOn(pg.Client.prototype, 'query');
    await run([[w, [salary(4725.6)]]], ['2026-10-01', '2026-10-15']);
    const zoneReads = spy.mock.calls.filter(([q]) => JSON.stringify(q).includes('minimum_wage_zone')).length;
    // One is the entity's, for the old-age band of the employer's quota; the other, the worker's.
    expect(zoneReads).toBe(2);
  });
});
