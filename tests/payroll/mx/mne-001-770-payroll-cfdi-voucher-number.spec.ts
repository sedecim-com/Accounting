import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// MNE-001-770 (#1340) · THE PAYROLL CFDI'S FOLIO FITS THE SCHEMA, WHATEVER THE EMPLOYEE NUMBER
//
// The Folio was `NOM-<employee number>-<pay date>`, written as the number came.
// cfdv40.xsd (the Folio attribute) takes 1 to 40 characters that are not `|`,
// and employees.employee_number is VARCHAR(30) (008_payroll.sql): a number of
// 26 characters or more gave a Folio of 41 or more, and a `|` in the number
// broke the pattern. Nothing refused it before the PAC. A `&`, `<` or `"` in
// the number was not even escaped, so the XML itself was broken.
//
// The XML handed to the (mocked) PAC is judged here with validateUnsealedCfdi,
// the voucher without its complement. The complement of those receipts still
// fails nomina12.xsd on NumEmpleado (1 to 15 characters, no `|`): that is
// MNE-001-1039's, and the spec says so rather than hide it.
//
// Test data: the SAT's published test RFCs (EKU9003173C9, XOJI740919U48) and a
// synthetic CURP, NSS and registration. No PAC is called: the router is mocked.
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
import { generateAndStampCfdiNomina, payrollVoucherNumber } from '../../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { validateAgainstPayrollComplementXsd } from '../../../src/services/sat/cfdi40/official-xsd.js';
import { validateUnsealedCfdi } from '../../../src/services/sat/cfdi40/income-cfdi.js';
import { query } from '../../../src/database/connection.js';
import { pacRouter } from '../../../src/services/integrations/mexico/pac/pac-router.js';

const mockQuery = query as unknown as Mock;
const mockStamp = pacRouter.stamp as unknown as Mock;

/** A fortnight of 6,000.00: ISR 450.00 and IMSS 150.00, so Descuento 600.00 and net pay 5,400.00. */
const ROW = {
  cfdi_uuid: null, cfdi_status: null, cfdi_stamped_at: null, paycheck_id: 'pc-1', tenant_id: 't-1',
  gross_earnings: '6000.00', net_pay: '5400.00', isr_withheld: '450.00', subsidio_empleo: '0.00',
  subsidio_entregado_efectivo: '0.0000', imss_employee: '150.00', infonavit_withheld: '0.00',
  period_start: '2026-11-16', period_end: '2026-11-30', pay_date: '2026-11-30', tax_year: 2026,
  emp_first: 'INGRID', emp_middle: null, emp_last: 'XODAR', emp_second_last: 'JIMENEZ',
  emp_rfc: 'XOJI740919U48', emp_curp: 'XOJI740919MQTDMN01', emp_nss: '12345678901', emp_number: 'E-1509',
  emp_sbc: '400.0000',
  tipo_regimen_sat: '02', tipo_contrato_sat: '01', tipo_jornada_sat: '01', riesgo_puesto: '02',
  puesto: 'Auxiliar contable', hire_date: '2025-01-06', emp_postal_code: '76028', emp_work_state: 'QUE',
  entity_tax_id: 'EKU9003173C9', entity_name: 'ESCUELA KEMPER URGATE', entity_tax_regime: '601',
  entity_postal_code: '42501', entity_imss_registration: 'B5510768100',
  run_id: 'run-1', run_status: 'approved', run_type: 'regular', pay_frequency: 'quincenal',
};

const SALARY = {
  cfdi_clave_sat: '001', amount: '6000.00', description: 'Sueldo', earning_type: 'salary',
  is_taxable_isr: true, isr_exempt_amount: '0.00', isr_taxable_amount: '6000.00',
};

/** 26 characters: the shortest number whose Folio, as it was, has 41. */
const NUMBER_26 = 'PLANTA-NORTE-TURNO-B-00042';
/** 30 characters: the most employees.employee_number holds. */
const NUMBER_30 = 'PLANTA-NORTE-TURNO-B-000000042';
const WITH_BAR = 'E|1509';

async function stamp(employeeNumber: string): Promise<string> {
  mockQuery.mockImplementation(async (sql: string) => {
    if (/FROM paychecks p/.test(sql)) return { rows: [{ ...ROW, emp_number: employeeNumber }] };
    if (/FROM paycheck_earnings/.test(sql)) return { rows: [SALARY] };
    if (/FROM paycheck_deductions/.test(sql)) return { rows: [] };
    return { rows: [], rowCount: 1 };
  });
  await generateAndStampCfdiNomina(
    'pc-1', { tenantId: 't-1', userId: 'u-1' }, { kind: 'entity', tenantId: 't-1', entityId: 'ent-1' }
  );
  expect(mockStamp).toHaveBeenCalledTimes(1);
  return String(mockStamp.mock.calls[0][0]);
}

/** The voucher of a number that fits, with the Folio the function gives another number. */
async function voucherOf(employeeNumber: string): Promise<string> {
  return (await stamp('E-1509')).replace(/ Folio="[^"]*"/, ` Folio="${payrollVoucherNumber(employeeNumber, '2026-11-30')}"`);
}

/** The Folio as the parser reads it: the attribute, with its entities resolved. */
function voucherNumberOf(xml: string): string {
  const m = /<cfdi:Comprobante\b[^>]*\sFolio="([^"]*)"/.exec(xml);
  if (!m) throw new Error('no Folio in the voucher');
  return m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** cfdv40.xsd judges the voucher without its Complemento. */
function voucherErrors(xml: string): string[] {
  return validateUnsealedCfdi(xml.replace(/\s*<cfdi:Complemento>[\s\S]*<\/cfdi:Complemento>/, '')).errors;
}

/** nomina12.xsd judges the complement on its own. */
function complementErrors(xml: string): string[] {
  const node = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml);
  if (!node) throw new Error('the XML carries no nomina12:Nomina');
  return validateAgainstPayrollComplementXsd(
    node[0].replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ')
  ).errors;
}

beforeEach(() => {
  mockQuery.mockReset();
  mockStamp.mockReset();
  mockStamp.mockResolvedValue({
    uuid: 'uuid-1', provider_used: 'prueba', fecha_timbrado: '2026-11-30T10:00:00', no_certificado_sat: '0', simulado: true,
  });
});

describe('MNE-001-770 · the payroll CFDI Folio fits 40 characters and never carries a |', () => {
  it('since MNE-001-1039 the stamp refuses a number the complement cannot carry, before the PAC', async () => {
    for (const number of [NUMBER_26, NUMBER_30, WITH_BAR]) {
      await expect(stamp(number)).rejects.toThrow(/NumEmpleado/);
    }
    expect(mockStamp).not.toHaveBeenCalled();
  });

  it('ACCEPTANCE: an employee number of 26 characters gives a Folio of 40 at most, and the voucher passes cfdv40.xsd', async () => {
    const xml = await voucherOf(NUMBER_26);
    const written = voucherNumberOf(xml);
    expect([...written].length).toBeLessThanOrEqual(40);
    expect(written).toMatch(/^NOM-PLANTA-NORTE-TU.+-2026-11-30$/);
    expect(voucherErrors(xml)).toEqual([]);
  });

  it('ACCEPTANCE: an employee number with a | gives a Folio with none, and the voucher passes cfdv40.xsd', async () => {
    const xml = await voucherOf(WITH_BAR);
    const written = voucherNumberOf(xml);
    expect(written).not.toContain('|');
    expect(written).toMatch(/^NOM-E-1509\.[0-9a-f]{8}-2026-11-30$/);
    expect(voucherErrors(xml)).toEqual([]);
  });

  it('the longest number the column holds (30) gives a Folio of exactly 40 that the schema takes', async () => {
    const xml = await voucherOf(NUMBER_30);
    expect([...voucherNumberOf(xml)]).toHaveLength(40);
    expect(voucherErrors(xml)).toEqual([]);
  });

  it('a number that fits keeps the Folio it always had, and the whole receipt passes both schemas (MNE-001-928)', async () => {
    const xml = await stamp('E-1509');
    expect(voucherNumberOf(xml)).toBe('NOM-E-1509-2026-11-30');
    expect(voucherErrors(xml)).toEqual([]);
    expect(complementErrors(xml)).toEqual([]);
  });

  it('the 25 characters that just fit are kept whole: 40 characters, unchanged', () => {
    const number = 'A'.repeat(25);
    expect(payrollVoucherNumber(number, '2026-11-30')).toBe(`NOM-${number}-2026-11-30`);
  });

  it('a & < > or " in the number is escaped: the XML parses and the voucher passes cfdv40.xsd', async () => {
    const xml = await stamp('A&B<"7">');
    expect(voucherNumberOf(xml)).toBe('NOM-A&B<"7">-2026-11-30');
    expect(voucherErrors(xml)).toEqual([]);
  });

  it('the shortening is stable, and two numbers it shortens do not share a Folio', () => {
    const a = payrollVoucherNumber(NUMBER_26, '2026-11-30');
    expect(payrollVoucherNumber(NUMBER_26, '2026-11-30')).toBe(a);
    // Same first 16 characters, different ends: the digest tells them apart.
    expect(payrollVoucherNumber('PLANTA-NORTE-TURNO-B-00043', '2026-11-30')).not.toBe(a);
    // A | is not just swapped for a character another number may already carry.
    expect(payrollVoucherNumber('E|1509', '2026-11-30')).not.toBe(payrollVoucherNumber('E-1509', '2026-11-30'));
    expect(payrollVoucherNumber('E|1509', '2026-11-30')).not.toBe(payrollVoucherNumber('E/1509', '2026-11-30'));
  });

  it('the length is the one the schema measures: whitespace collapsed, characters not UTF-16 units', () => {
    // 25 characters once collapsed: kept whole.
    expect(payrollVoucherNumber('  ACME   PLANTA  NORTE 0000042 ', '2026-11-30')).toBe('NOM-ACME PLANTA NORTE 0000042-2026-11-30');
    // 25 characters, one of them outside the BMP (two UTF-16 units): kept whole.
    const astral = `${'Ñ'.repeat(24)}𝔸`;
    expect(payrollVoucherNumber(astral, '2026-11-30')).toBe(`NOM-${astral}-2026-11-30`);
    // 26 characters with one outside the BMP: shortened to 40 characters, never cut through a pair.
    const written = payrollVoucherNumber(`𝔸${'Ñ'.repeat(25)}`, '2026-11-30');
    expect([...written]).toHaveLength(40);
    expect(written.startsWith(`NOM-𝔸${'Ñ'.repeat(15)}.`)).toBe(true);
  });
});
