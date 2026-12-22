import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// Decision review #1509 · THE PAYROLL CFDI CARRIES NO FormaPago
//
// The generator wrote FormaPago="99" on every payroll receipt, the value the
// SAT's guide for CFDI 3.3 asked («Ejemplo: FormaPago= 99»). The guide for
// CFDI 4.0 with complement 1.2, as #1509 quotes it, says of that field «Este
// campo no debe existir»; cfdv40.xsd declares the attribute optional, so the
// receipt still validates without it. The XML handed to the PAC is judged
// here: no FormaPago, MetodoPago still PUE, and both schemas pass.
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
import { generateAndStampCfdiNomina } from '../../../src/services/payroll/mx/cfdi-nomina-generator.js';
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
  entity_postal_code: '42501', entity_imss_registration: 'B5510768108',
  run_id: 'run-1', run_status: 'approved', run_type: 'regular', pay_frequency: 'quincenal',
};

const SALARY = {
  cfdi_clave_sat: '001', amount: '6000.00', description: 'Sueldo', earning_type: 'salary',
  is_taxable_isr: true, isr_exempt_amount: '0.00', isr_taxable_amount: '6000.00',
};

async function stamp(over: Record<string, string | null> = {}): Promise<string> {
  mockQuery.mockImplementation(async (sql: string) => {
    if (/FROM paychecks p/.test(sql)) return { rows: [{ ...ROW, ...over }] };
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

/** The attributes of the first `<prefix:node ...>`, in a map. */
function attrs(doc: string, node: string): Record<string, string> {
  const m = new RegExp(`<${node}\\b([^>]*)>`).exec(doc);
  if (!m) throw new Error(`no ${node} in the document`);
  return Object.fromEntries([...m[1].matchAll(/([\wü]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
}

/** cfdv40.xsd judges the voucher without its Complemento; nomina12.xsd judges the complement. */
function bothSchemas(xml: string): { voucher: string[]; complement: string[] } {
  const voucher = xml.replace(/\s*<cfdi:Complemento>[\s\S]*<\/cfdi:Complemento>/, '');
  const node = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml);
  if (!node) throw new Error('the XML carries no nomina12:Nomina');
  const complement = node[0].replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ');
  return { voucher: validateUnsealedCfdi(voucher).errors, complement: validateAgainstPayrollComplementXsd(complement).errors };
}

beforeEach(() => {
  mockQuery.mockReset();
  mockStamp.mockReset();
  mockStamp.mockResolvedValue({
    uuid: 'uuid-1', provider_used: 'prueba', fecha_timbrado: '2026-11-30T10:00:00', no_certificado_sat: '0', simulado: true,
  });
});

describe('Decision review #1509 · the payroll CFDI carries no FormaPago', () => {
  it('ACCEPTANCE: the XML sent to the PAC has no FormaPago and passes cfdv40.xsd and nomina12.xsd', async () => {
    const xml = await stamp();
    const voucher = attrs(xml, 'cfdi:Comprobante');
    expect(voucher).not.toHaveProperty('FormaPago');
    expect(xml).not.toMatch(/FormaPago=/);
    expect(voucher).toMatchObject({ TipoDeComprobante: 'N', MetodoPago: 'PUE', SubTotal: '6000.00', Descuento: '600.00', Total: '5400.00' });
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('a receipt with no deduction has no FormaPago either, and passes both schemas', async () => {
    const xml = await stamp({ isr_withheld: '0.00', imss_employee: '0.00', net_pay: '6000.00' });
    expect(attrs(xml, 'cfdi:Comprobante')).not.toHaveProperty('FormaPago');
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });
});
