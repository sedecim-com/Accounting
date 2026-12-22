import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// Decision review #1509 · A WORKER HIRED LESS THAN A WEEK BEFORE THE PERIOD
// END GETS HIS PAYROLL CFDI, WITH Antigüedad IN DAYS
//
// LISR art. 99 fr. III asks for the receipt on the day of the payment, and the
// SAT's filling guide for the payroll CFDI (Antigüedad) takes the seniority in
// weeks or in years, months and days, e.g. «Antigüedad= P20D», never longer
// than the time from FechaInicioRelLaboral to FechaFinalPago. The generator
// refused anything under one week, so the worker got no receipt.
//
// How the days are counted: the complement's standard (rev. C, 29 Dec 2021)
// and its error matrix check the weeks form against (the days elapsed between
// FechaInicioRelLaboral and FechaFinalPago plus one) divided by seven, and the
// years/months/days form against the days elapsed, with no plus one. So
// 2026-12-10 to 2026-12-13 is three days: P3D.
//
// Test data: the SAT's published test RFCs and a synthetic CURP, NSS and
// registration. Figures by hand.
// ============================================================

vi.mock('../../../src/database/connection.js', () => {
  const query = vi.fn();
  return { query, withTransaction: (fn: (tx: unknown) => unknown) => fn({ query, on: vi.fn(), off: vi.fn() }) };
});
vi.mock('../../../src/services/integrations/mexico/pac/pac-router.js', () => ({
  pacRouter: { stamp: vi.fn() },
}));

// The UMA the stamp reads to cap SalarioBaseCotApor at 25 UMA (MNE-001-1217): 117.31, in force from 1 February 2026.
vi.mock('../../../src/services/payroll/tax-engine/tax-tables.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/payroll/tax-engine/tax-tables.js')>()),
  getTaxParameters: vi.fn(async () => ({ uma_daily: 117.31 })),
}));
import { generateAndStampCfdiNomina, seniorityWeeks } from '../../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { validateAgainstPayrollComplementXsd } from '../../../src/services/sat/cfdi40/official-xsd.js';
import { validateUnsealedCfdi } from '../../../src/services/sat/cfdi40/income-cfdi.js';
import { query } from '../../../src/database/connection.js';
import { pacRouter } from '../../../src/services/integrations/mexico/pac/pac-router.js';

const mockQuery = query as unknown as Mock;
const mockStamp = pacRouter.stamp as unknown as Mock;

/** Four paid days (2026-12-10 to 2026-12-13) of 500.00, no withholding: 2,000.00 gross and net. */
const ROW = {
  cfdi_uuid: null, cfdi_status: null, cfdi_stamped_at: null, paycheck_id: 'pc-1', tenant_id: 't-1',
  gross_earnings: '2000.00', net_pay: '2000.00', isr_withheld: '0.00', subsidio_empleo: '0.00',
  subsidio_entregado_efectivo: '0.0000', imss_employee: '0.00', infonavit_withheld: '0.00',
  period_start: '2026-12-07', period_end: '2026-12-13', pay_date: '2026-12-13', tax_year: 2026,
  emp_first: 'INGRID', emp_middle: null, emp_last: 'XODAR', emp_second_last: 'JIMENEZ',
  emp_rfc: 'XOJI740919U48', emp_curp: 'XOJI740919MQTDMN01', emp_nss: '12345678901', emp_number: 'E-1509',
  emp_sbc: '525.0000',
  tipo_regimen_sat: '02', tipo_contrato_sat: '01', tipo_jornada_sat: '01', riesgo_puesto: '02',
  puesto: null, hire_date: '2026-12-10', emp_postal_code: '76028', emp_work_state: 'QUE',
  entity_tax_id: 'EKU9003173C9', entity_name: 'ESCUELA KEMPER URGATE', entity_tax_regime: '601',
  entity_postal_code: '42501', entity_imss_registration: 'B5510768108',
  run_id: 'run-1', run_status: 'approved', run_type: 'regular', pay_frequency: 'weekly',
};

const SALARY = {
  cfdi_clave_sat: '001', amount: '2000.00', description: 'Sueldo', earning_type: 'salary',
  is_taxable_isr: true, isr_exempt_amount: '0.00', isr_taxable_amount: '2000.00',
};

async function stamp(over: Record<string, string | null> = {}): Promise<string> {
  mockQuery.mockImplementation(async (sql: string) => {
    if (/FROM paychecks p/.test(sql)) return { rows: [{ ...ROW, ...over }] };
    if (/FROM paycheck_earnings/.test(sql)) return { rows: [SALARY] };
    if (/FROM paycheck_deductions/.test(sql)) return { rows: [] };
    return { rows: [], rowCount: 1 };
  });
  const r = await generateAndStampCfdiNomina(
    'pc-1', { tenantId: 't-1', userId: 'u-1' }, { kind: 'entity', tenantId: 't-1', entityId: 'ent-1' }
  );
  return r.xml;
}

/** The complement as a document of its own: cfdv40.xsd takes it as xs:any (official-xsd.ts). */
function complementOf(xml: string): string {
  const node = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml);
  if (!node) throw new Error('the XML carries no nomina12:Nomina');
  return node[0].replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ');
}

function bothSchemas(xml: string): { voucher: string[]; complement: string[] } {
  const voucher = xml.replace(/\s*<cfdi:Complemento>[\s\S]*<\/cfdi:Complemento>/, '');
  return { voucher: validateUnsealedCfdi(voucher).errors, complement: validateAgainstPayrollComplementXsd(complementOf(xml)).errors };
}

function seniorityIn(xml: string): string | undefined {
  return /<nomina12:Receptor\b[^>]*\bAntigüedad="([^"]*)"/.exec(xml)?.[1];
}

beforeEach(() => {
  mockQuery.mockReset();
  mockStamp.mockReset();
  mockStamp.mockResolvedValue({
    uuid: 'uuid-1', provider_used: 'prueba', fecha_timbrado: '2026-12-13T10:00:00', no_certificado_sat: '0', simulado: true,
  });
});

describe('#1509 · seniority under one week is written in days', () => {
  it('ACCEPTANCE: hired 2026-12-10, weekly period 2026-12-07 to 2026-12-13: the CFDI carries Antigüedad="P3D" and passes both schemas', async () => {
    const xml = await stamp();
    expect(seniorityIn(xml)).toBe('P3D');
    expect(xml).toContain('FechaInicioRelLaboral="2026-12-10"');
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
    expect(mockStamp).toHaveBeenCalledTimes(1);
  });

  it('a worker hired on the last day of the period has P0D, which the schema takes', async () => {
    const xml = await stamp({ hire_date: '2026-12-13' });
    expect(seniorityIn(xml)).toBe('P0D');
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('the days form runs to five elapsed days; six elapsed days (seven counted) are already P1W', () => {
    expect(seniorityWeeks('2026-12-08', '2026-12-13')).toBe('P5D');
    expect(seniorityWeeks('2026-12-07', '2026-12-13')).toBe('P1W');
  });

  it('a week or more keeps the weeks form, so receipts already issued do not change', async () => {
    expect(seniorityWeeks('2026-01-05', '2026-03-08')).toBe('P9W');
    const xml = await stamp({ hire_date: '2025-01-06' });
    expect(seniorityIn(xml)).toBe('P101W');
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('a hire date after the period end is still refused, naming both dates', () => {
    expect(() => seniorityWeeks('2026-12-14', '2026-12-13')).toThrow(/2026-12-14.*2026-12-13/);
  });
});
