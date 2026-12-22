import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

// ============================================================
// MNE-001-768 (#1340) · THE PAYROLL CFDI SAYS WHEN IT WAS ISSUED, NOT 10:00 OF THE PAY DATE
//
// Fecha is the moment of the stamp on the wall clock of the employer's fiscal
// postal code (LugarExpedicion); FechaPago and the Folio keep the pay date.
// The hours are worked by hand from the UTC difference the SAT's catalogue
// CodigoPostal gives each code. The PAC is a double.
//
// Test data: the SAT's published test RFCs (EKU9003173C9, XOJI740919U48) and a
// synthetic CURP, NSS and registration.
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
import { generateAndStampCfdiNomina } from '../../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { validateAgainstPayrollComplementXsd } from '../../../src/services/sat/cfdi40/official-xsd.js';
import { validateUnsealedCfdi } from '../../../src/services/sat/cfdi40/income-cfdi.js';
import { query } from '../../../src/database/connection.js';
import { pacRouter } from '../../../src/services/integrations/mexico/pac/pac-router.js';
import { ValidationError } from '../../../src/utils/errors.js';

const mockQuery = query as unknown as Mock;
const mockStamp = pacRouter.stamp as unknown as Mock;

/**
 * A fortnight of 6,000.00, by hand: ISR 450.00 before a subsidy of 0.00, IMSS
 * of the worker 150.00, so Descuento = 450.00 + 150.00 = 600.00 and the net
 * pay 6,000.00 − 600.00 = 5,400.00.
 */
const ROW = {
  cfdi_uuid: null, cfdi_status: null, cfdi_stamped_at: null, paycheck_id: 'pc-1', tenant_id: 't-1',
  gross_earnings: '6000.00', net_pay: '5400.00', isr_withheld: '450.00', subsidio_empleo: '0.00',
  subsidio_entregado_efectivo: '0.0000', imss_employee: '150.00', infonavit_withheld: '0.00',
  period_start: '2026-11-16', period_end: '2026-11-30', pay_date: '2026-11-30', tax_year: 2026,
  emp_first: 'INGRID', emp_middle: null, emp_last: 'XODAR', emp_second_last: 'JIMENEZ',
  emp_rfc: 'XOJI740919U48', emp_curp: 'XOJI740919MQTDMN01', emp_nss: '12345678901', emp_number: 'E-768',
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

async function stamp(over: Record<string, string | null> = {}, at?: Date): Promise<string> {
  mockQuery.mockImplementation(async (sql: string) => {
    if (/FROM paychecks p/.test(sql)) return { rows: [{ ...ROW, ...over }] };
    if (/FROM paycheck_earnings/.test(sql)) return { rows: [SALARY] };
    if (/FROM paycheck_deductions/.test(sql)) return { rows: [] };
    return { rows: [], rowCount: 1 };
  });
  const r = await generateAndStampCfdiNomina(
    'pc-1', { tenantId: 't-1', userId: 'u-1' }, { kind: 'entity', tenantId: 't-1', entityId: 'ent-1' }, at
  );
  return r.xml;
}

/** The complement as a document of its own: cfdv40.xsd takes it as xs:any (official-xsd.ts). */
function complementOf(xml: string): string {
  const node = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml);
  if (!node) throw new Error('the XML carries no nomina12:Nomina');
  return node[0].replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ');
}

/**
 * Both schemas, and what each said. cfdv40.xsd takes the Complemento's content
 * by a strict wildcard it has no declaration for, so the voucher is judged
 * without that node (it is optional there) and the complement by nomina12.xsd.
 */
function bothSchemas(xml: string): { voucher: string[]; complement: string[] } {
  const voucher = xml.replace(/\s*<cfdi:Complemento>[\s\S]*<\/cfdi:Complemento>/, '');
  return { voucher: validateUnsealedCfdi(voucher).errors, complement: validateAgainstPayrollComplementXsd(complementOf(xml)).errors };
}

/** The attributes of the first `<prefix:node ...>`, in a map. */
function attrs(doc: string, node: string): Record<string, string> {
  const m = new RegExp(`<${node}\\b([^>]*)>`).exec(doc);
  if (!m) throw new Error(`no ${node} in the document`);
  return Object.fromEntries([...m[1].matchAll(/([\wü]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
}

async function refusal(over: Record<string, string | null>): Promise<ValidationError> {
  const err = await stamp(over).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ValidationError);
  return err as ValidationError;
}

function nothingWasSent(): void {
  expect(mockStamp).not.toHaveBeenCalled();
  expect(mockQuery.mock.calls.some(([sql]) => /FROM paycheck_earnings|UPDATE paychecks/.test(String(sql)))).toBe(false);
}

beforeEach(() => {
  mockQuery.mockReset();
  mockStamp.mockReset();
  mockStamp.mockResolvedValue({
    uuid: 'uuid-1', provider_used: 'prueba', fecha_timbrado: '2026-11-30T10:00:00', no_certificado_sat: '0', simulado: true,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

/** 1 December 2026, 04:15:30 UTC: the pay date is 30 November, and so is the local day in most of Mexico. */
const AT = new Date('2026-12-01T04:15:30Z');

describe('MNE-001-768 · Fecha is the local time of the place of issue', () => {
  it.each([
    ['42501', 'the central zone, -6', '2026-11-30T22:15:30'],
    ['77500', 'Quintana Roo, -5', '2026-11-30T23:15:30'],
    ['80000', 'the Pacific, -7', '2026-11-30T21:15:30'],
    ['22000', 'the northwest in winter, -8', '2026-11-30T20:15:30'],
    ['88000', 'the northern border in winter, -6', '2026-11-30T22:15:30'],
  ])('issued from %s (%s)', async (code, _zone, issued) => {
    const xml = await stamp({ entity_postal_code: code }, AT);
    expect(attrs(xml, 'cfdi:Comprobante')).toMatchObject({ Fecha: issued, LugarExpedicion: code, Folio: 'NOM-E-768-2026-11-30' });
    expect(attrs(xml, 'nomina12:Nomina').FechaPago).toBe('2026-11-30');
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('the northern border keeps daylight saving time: -5 in July, when the centre stays at -6', async () => {
    const july = new Date('2027-07-16T03:00:00Z');
    expect(attrs(await stamp({ entity_postal_code: '88000' }, july), 'cfdi:Comprobante').Fecha).toBe('2027-07-15T22:00:00');
    expect(attrs(await stamp({ entity_postal_code: '42501' }, july), 'cfdi:Comprobante').Fecha).toBe('2027-07-15T21:00:00');
  });

  it('with no instant given it is the clock of the stamp', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-04T18:00:00Z'), toFake: ['Date'] });
    expect(attrs(await stamp(), 'cfdi:Comprobante').Fecha).toBe('2026-12-04T12:00:00');
  });

  it.each(['00999', '00000', '4250'])('a postal code the SAT gives no zone (%s) refuses the stamp, naming it and its command', async (code) => {
    const err = await refusal({ entity_postal_code: code });
    expect(err.message).toContain(`"${code}"`);
    expect(err.message).toContain('mnemosine entity edit EKU9003173C9 --tax-postal-code');
    nothingWasSent();
  });
});
