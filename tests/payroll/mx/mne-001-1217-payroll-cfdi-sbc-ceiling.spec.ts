import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// MNE-001-1217 (#1340) · SalarioBaseCotApor IS THE SBC THE QUOTAS PAY ON:
// AT MOST 25 UMA (LSS art. 28)
//
// MNE-001-1064 made the receipt state SalarioBaseCotApor from `employees.sbc`,
// uncapped, while the IMSS and INFONAVIT engines already paid on the lesser of
// the SBC and 25 times the UMA of each month. The SAT's filling guide (CFDI
// 4.0, complement 1.2, last change 16 Jan 2026, read 2026-12-21) describes the
// attribute as the wage of LSS art. 27 «(Se emplea para pagar las cuotas y
// aportaciones de Seguridad Social)»; LSS art. 28 (src/ai/docs/payroll.md)
// sets «como límite superior el equivalente a veinticinco veces el salario
// mínimo general que rija en el Distrito Federal», which the engines read as
// 25 UMA. So the attribute states the capped figure, read by the same
// function the quotas read.
//
// SalarioDiarioIntegrado stays the column: the same guide makes it the wage
// of LFT art. 84 «(Se utiliza para el cálculo de las indemnizaciones)», and
// art. 28 caps the SBC of the LSS, not that wage.
//
// A period that crosses a change of the UMA (it changes on 1 February) pays
// each month's days on that month's cap, and the receipt has room for one
// figure: it states the cap of the period's last contribution day, the SBC
// in force when the period the receipt covers closes.
//
// Hand figures. UMA 117.31 from 1 February 2026 and 113.14 before it
// (migration 073). 1 to 15 November 2026: an SBC of 3,500.00 pays on
// 25 × 117.31 = 2,932.75 a day, 43,991.25 in 15 days, not 52,500.00; an SBC
// of 1,000.00 pays on 15,000.00. The week of 29 January to 4 February 2026:
// 3 days at 25 × 113.14 = 2,828.50 and 4 at 2,932.75, so 3,500.00 pays on
// 8,485.50 + 11,731.00 = 20,216.50 and the receipt states 2932.75; 2,850.00
// (between the two caps) pays on 8,485.50 + 11,400.00 = 19,885.50 and the
// receipt states 2850.00. Synthetic data, as in MNE-001-1064's spec.
// ============================================================

vi.mock('../../../src/database/connection.js', () => {
  const query = vi.fn();
  return { query, withTransaction: (fn: (tx: unknown) => unknown) => fn({ query, on: vi.fn(), off: vi.fn() }) };
});
vi.mock('../../../src/services/integrations/mexico/pac/pac-router.js', () => ({
  pacRouter: { stamp: vi.fn() },
}));
// Only the row lookup is replaced; `contributionMonths` and `requiredParameter` stay real.
vi.mock('../../../src/services/payroll/tax-engine/tax-tables.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/payroll/tax-engine/tax-tables.js')>()),
  getTaxParameters: vi.fn(),
}));

import { generateAndStampCfdiNomina } from '../../../src/services/payroll/mx/cfdi-nomina-generator.js';
import {
  MexicoImssEmployeeCalculator,
  MexicoImssEmployerCalculator,
} from '../../../src/services/payroll/mx/imss-calculator.js';
import { MexicoInfonavitEmployerCalculator } from '../../../src/services/payroll/mx/infonavit-calculator.js';
import { validateAgainstPayrollComplementXsd } from '../../../src/services/sat/cfdi40/official-xsd.js';
import { validateUnsealedCfdi } from '../../../src/services/sat/cfdi40/income-cfdi.js';
import { getTaxParameters } from '../../../src/services/payroll/tax-engine/tax-tables.js';
import { query } from '../../../src/database/connection.js';
import { pacRouter } from '../../../src/services/integrations/mexico/pac/pac-router.js';

const mockQuery = query as unknown as Mock;
const mockStamp = pacRouter.stamp as unknown as Mock;
const mockParams = getTaxParameters as unknown as Mock;

/** The 2026 rows of migration 073: the UMA changes on 1 February. */
const RATES = {
  salario_minimo_general_diario: 315.04,
  salario_minimo_frontera_diario: 440.87,
  infonavit_employer_rate: 0.05,
  imss_employee: {
    enfermedades_maternidad: 0.004, prestaciones_dinero: 0.0025, gastos_medicos_pensionados: 0.00375,
    invalidez_vida: 0.00625, cesantia_vejez: 0.01125,
  },
  imss_employer: {
    enfermedades_maternidad_fija: 0.204, enfermedades_maternidad_excedente: 0.011, prestaciones_dinero: 0.007,
    gastos_medicos_pensionados: 0.0105, invalidez_vida: 0.0175, guarderias: 0.01, retiro: 0.02,
  },
};
const umaOn = (day: string): number => (day < '2026-02-01' ? 113.14 : 117.31);

/** A receipt of 1 to 15 November 2026 for a contract 01 with the registration. */
const ROW = {
  cfdi_uuid: null, cfdi_status: null, cfdi_stamped_at: null, paycheck_id: 'pc-1', tenant_id: 't-1',
  gross_earnings: '52500.00', net_pay: '40000.00', isr_withheld: '12000.00', subsidio_empleo: '0.00',
  subsidio_entregado_efectivo: '0.0000', imss_employee: '500.00', infonavit_withheld: '0.00',
  period_start: '2026-11-01', period_end: '2026-11-15', pay_date: '2026-11-15', tax_year: 2026,
  emp_first: 'INGRID', emp_middle: null, emp_last: 'XODAR', emp_second_last: 'JIMENEZ',
  emp_rfc: 'XOJI740919U48', emp_curp: 'XOJI740919MQTDMN01', emp_nss: '12345678901', emp_number: 'E-1217',
  emp_sbc: '3500.0000',
  tipo_regimen_sat: '02', tipo_contrato_sat: '01', tipo_jornada_sat: '01', riesgo_puesto: '02',
  puesto: null, hire_date: '2025-01-06', emp_postal_code: '76028', emp_work_state: 'QUE',
  entity_tax_id: 'EKU9003173C9', entity_name: 'ESCUELA KEMPER URGATE', entity_tax_regime: '601',
  entity_postal_code: '42501', entity_imss_registration: 'B5510768108',
  run_id: 'run-1', run_status: 'approved', run_type: 'regular', pay_frequency: 'quincenal',
};
/** The week of 29 January to 4 February 2026, which crosses the change of the UMA. */
const CROSSING_WEEK = { period_start: '2026-01-29', period_end: '2026-02-04', pay_date: '2026-02-04', pay_frequency: 'weekly' };

async function stamp(over: Record<string, string | null> = {}): Promise<string> {
  const row = { ...ROW, ...over };
  mockQuery.mockImplementation(async (sql: string) => {
    if (/FROM paychecks p/.test(sql)) return { rows: [row] };
    if (/FROM paycheck_earnings/.test(sql)) {
      return {
        rows: [{
          cfdi_clave_sat: '001', amount: row.gross_earnings, description: 'Sueldo', earning_type: 'salary',
          is_taxable_isr: true, isr_exempt_amount: '0.00', isr_taxable_amount: row.gross_earnings,
        }],
      };
    }
    if (/FROM paycheck_deductions/.test(sql)) return { rows: [] };
    return { rows: [], rowCount: 1 };
  });
  const r = await generateAndStampCfdiNomina(
    'pc-1', { tenantId: 't-1', userId: 'u-1' }, { kind: 'entity', tenantId: 't-1', entityId: 'ent-1' }
  );
  return r.xml;
}

/** The attributes of the complement's receiver, in a map. */
function receiver(xml: string): Record<string, string> {
  const m = /<nomina12:Receptor\b([^>]*)>/.exec(xml);
  if (!m) throw new Error('no nomina12:Receptor in the document');
  return Object.fromEntries([...m[1].matchAll(/([\wü]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
}

function bothSchemas(xml: string): { voucher: string[]; complement: string[] } {
  const node = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml)?.[0] ?? '';
  return {
    voucher: validateUnsealedCfdi(xml.replace(/\s*<cfdi:Complemento>[\s\S]*<\/cfdi:Complemento>/, '')).errors,
    complement: validateAgainstPayrollComplementXsd(
      node.replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ')
    ).errors,
  };
}

/** The base each engine paid on: worker's IMSS, employer's IMSS and INFONAVIT. */
async function quotaBases(sbc: number, period: { period_start: string; period_end: string }): Promise<number[]> {
  const input = {
    pay_frequency: 'quincenal' as const, tax_year: 2026, taxable_wages: 0, sbc_daily: sbc, ...period,
    imss_quota_rounding: 'total_to_the_cent' as const,
  };
  const worker = await new MexicoImssEmployeeCalculator().calculate(input);
  const employer = await new MexicoImssEmployerCalculator().calculate({
    ...input,
    imss_old_age_band_edge: 'above_upper_edge',
    imss_minimum_wage_area: { zone: 'general', rule: 'employer_registration_area', declared: true },
    imss_risk_premiums: {
      registration: 'B5510768108',
      windows: [{ seq: 1, kind: 'class_mean', riskClass: 1, premiumPercent: '0.54355', from: '2025-03-01', to: '2027-02-28', source: 'synthetic' }],
    },
  });
  const housing = await new MexicoInfonavitEmployerCalculator().calculate(input);
  return [worker.taxable_wages_used, employer.taxable_wages_used, housing.taxable_wages_used];
}

beforeEach(() => {
  mockQuery.mockReset();
  mockStamp.mockReset();
  mockStamp.mockResolvedValue({
    uuid: 'uuid-1', provider_used: 'prueba', fecha_timbrado: '2026-11-15T10:00:00', no_certificado_sat: '0', simulado: true,
  });
  mockParams.mockReset();
  mockParams.mockImplementation(async (_j: string, _y: number, day: string) => ({ ...RATES, uma_daily: umaOn(day) }));
});

describe('MNE-001-1217 · SalarioBaseCotApor is the SBC the quotas pay on, capped at 25 UMA', () => {
  it('ACCEPTANCE: an SBC of 3,500.00 pays on 43,991.25 and the receipt states 2932.75; one of 1,000.00 pays on 15,000.00 and states 1000.00', async () => {
    const november = { period_start: '2026-11-01', period_end: '2026-11-15' };
    // The old-age band reads `legal_parameters` through the connection; the stamp below replaces this mock.
    mockQuery.mockImplementation(async (sql: string, args: unknown[]) => {
      if (sql.includes('MIN(effective_from)')) return { rows: [{ effectiveFrom: '2023-01-01' }] };
      const key = String(args[1]).replace('imss.old_age.employer_rate.', '');
      return { rows: [{ key, value: '0.07513', unit: 'rate', effectiveFrom: '2026-01-01', sourceUrl: 'dof' }] };
    });
    expect(await quotaBases(3500, november)).toEqual([43991.25, 43991.25, 43991.25]);
    expect(await quotaBases(1000, november)).toEqual([15000, 15000, 15000]);

    const capped = await stamp();
    expect(receiver(capped)).toMatchObject({ SalarioBaseCotApor: '2932.75', SalarioDiarioIntegrado: '3500.00' });
    expect(bothSchemas(capped)).toEqual({ voucher: [], complement: [] });

    const below = await stamp({ emp_sbc: '1000.0000', gross_earnings: '15000.00' });
    expect(receiver(below)).toMatchObject({ SalarioBaseCotApor: '1000.00', SalarioDiarioIntegrado: '1000.00' });
  }, 60_000);

  it('caps before it rounds: 2,932.7551 states 2932.75, never a cent above the cap; the cap itself states itself', async () => {
    expect(receiver(await stamp({ emp_sbc: '2932.7551' })).SalarioBaseCotApor).toBe('2932.75');
    expect(receiver(await stamp({ emp_sbc: '2932.7500' })).SalarioBaseCotApor).toBe('2932.75');
    // Below the cap the column is rounded half up, as MNE-001-1064 wrote it.
    expect(receiver(await stamp({ emp_sbc: '2932.7449' })).SalarioBaseCotApor).toBe('2932.74');
  });

  it('reads the UMA in force on the period\'s last contribution day, through the reader the quotas use', async () => {
    await stamp();
    expect(mockParams).toHaveBeenCalledWith('MX', 2026, '2026-11-01');
  });

  it('a week that crosses 1 February pays each month on its cap and states the cap of its last day', async () => {
    mockQuery.mockImplementation(async (sql: string, args: unknown[]) => {
      if (sql.includes('MIN(effective_from)')) return { rows: [{ effectiveFrom: '2023-01-01' }] };
      const key = String(args[1]).replace('imss.old_age.employer_rate.', '');
      return { rows: [{ key, value: '0.07513', unit: 'rate', effectiveFrom: '2026-01-01', sourceUrl: 'dof' }] };
    });
    const week = { period_start: CROSSING_WEEK.period_start, period_end: CROSSING_WEEK.period_end };
    expect(await quotaBases(3500, week)).toEqual([20216.5, 20216.5, 20216.5]);
    expect(await quotaBases(2850, week)).toEqual([19885.5, 19885.5, 19885.5]);

    expect(receiver(await stamp({ ...CROSSING_WEEK, gross_earnings: '24500.00' }))).toMatchObject({
      SalarioBaseCotApor: '2932.75', SalarioDiarioIntegrado: '3500.00',
    });
    expect(receiver(await stamp({ ...CROSSING_WEEK, emp_sbc: '2850.0000', gross_earnings: '19950.00' }))).toMatchObject({
      SalarioBaseCotApor: '2850.00', SalarioDiarioIntegrado: '2850.00',
    });
    expect(mockParams).toHaveBeenLastCalledWith('MX', 2026, '2026-02-01');
  });

  it('a contract 09 states neither attribute and reads no UMA', async () => {
    const xml = await stamp({ tipo_contrato_sat: '09', tipo_regimen_sat: '09' });
    expect(receiver(xml)).not.toHaveProperty('SalarioBaseCotApor');
    expect(receiver(xml)).not.toHaveProperty('SalarioDiarioIntegrado');
    expect(mockParams).not.toHaveBeenCalled();
  });

  it('without the UMA of the last day the stamp stops, naming it, and nothing is sent', async () => {
    mockParams.mockImplementation(async () => ({ ...RATES }));
    await expect(stamp()).rejects.toMatchObject({ code: 'TAX_PARAMETER_MISSING' });
    expect(mockStamp).not.toHaveBeenCalled();
  });
});
