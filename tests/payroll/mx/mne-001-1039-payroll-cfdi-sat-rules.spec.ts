import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

// ============================================================
// MNE-001-1039 (#1340) · WHAT THE SAT REJECTS OF A PAYROLL RECEIPT IS REFUSED BEFORE THE PAC
//
// The SAT's error matrix of the payroll complement 1.2, revision C, and
// nomina12.xsd: the pair of TipoContrato and TipoRegimen (NOM57, NOM58), the
// subsidy outside regime 02 (NOM106), a NumEmpleado of more than 15 characters
// (the schema) and the employer's own Curp when it is a natural person (NOM6).
// Each case is refused by key, naming the datum and its command; the receipts
// that are right keep passing both schemas. The PAC is a double.
//
// Test data: the SAT's published test RFCs (EKU9003173C9, a legal person;
// XOJI740919U48, a natural one) and a synthetic CURP, NSS and registration.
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
import { CONTRACT_TYPE_KEYS, REGIME_TYPE_KEYS, parseEmployeeFiscalPatch } from '../../../src/services/payroll/common/employee-service.js';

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
  emp_rfc: 'XOJI740919U48', emp_curp: 'XOJI740919MQTDMN01', emp_nss: '12345678901', emp_number: 'E-1039',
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
  expect(mockQuery.mock.calls.some(([sql]) => /UPDATE paychecks/.test(String(sql)))).toBe(false);
}

beforeEach(() => {
  mockQuery.mockReset();
  mockStamp.mockReset();
  mockStamp.mockResolvedValue({
    uuid: 'uuid-1', provider_used: 'prueba', fecha_timbrado: '2026-11-30T10:00:00', no_certificado_sat: '0', simulado: true,
  });
});

const PAIR = 'payroll.cfdi.party.employee_contract_regime';

function itemsOf(err: ValidationError): unknown {
  return (err.details as { missing?: string[] } | undefined)?.missing;
}

// One of the two with none on file is refused as missing: MNE-001-1322.
describe('MNE-001-1039 · TipoRegimen against TipoContrato (NOM57, NOM58)', () => {
  it.each([
    ['01', '09'], ['08', '05'], ['01', '99'], ['09', '02'], ['10', '04'], ['99', '03'],
  ])('contract %s with regime %s is refused, naming both and the command', async (contract, regime) => {
    const err = await refusal({ tipo_contrato_sat: contract, tipo_regimen_sat: regime });
    expect(itemsOf(err)).toContain(PAIR);
    expect(err.message).toContain(`TipoContrato ${contract}`);
    expect(err.message).toContain(`TipoRegimen ${regime}`);
    expect(err.message).toContain('mnemosine employee edit E-1039 --sat-contract <key> --sat-regime <key>');
    nothingWasSent();
  });

  it.each([['01', '02'], ['08', '03'], ['09', '09'], ['10', '12'], ['99', '99']])(
    'contract %s with regime %s is written, and both schemas take it',
    async (contract, regime) => {
      const xml = await stamp({ tipo_contrato_sat: contract, tipo_regimen_sat: regime });
      expect(attrs(xml, 'nomina12:Receptor')).toMatchObject({ TipoContrato: contract, TipoRegimen: regime });
      expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
    }
  );

  it.each([
    [{ tipo_contrato_sat: '1' }, 'payroll.cfdi.party.employee_sat_contract', '--sat-contract'],
    [{ tipo_regimen_sat: '14' }, 'payroll.cfdi.party.employee_sat_regime', '--sat-regime'],
  ])('a key that is not in its catalogue (%o) is refused as such', async (over, item, flag) => {
    const err = await refusal(over);
    expect(itemsOf(err)).toEqual([item]);
    expect(err.message).toContain(flag);
    nothingWasSent();
  });
});

describe('MNE-001-1039 · the employment subsidy outside regime 02 (NOM106)', () => {
  // A paycheck of an asimilado calculated before MNE-001-1080: subsidy caused above its ISR.
  const ASIMILADO = { tipo_contrato_sat: '09', tipo_regimen_sat: '09' };

  it('is refused, naming the regime, the amount and what corrects it', async () => {
    const err = await refusal({ ...ASIMILADO, isr_withheld: '100.00', subsidio_empleo: '180.00' });
    expect(err.message).toContain('E-1039');
    expect(err.message).toContain('180.00');
    expect(err.message).toContain('TipoRegimen 09');
    expect(err.message).toContain('mnemosine employee edit E-1039 --sat-contract <key> --sat-regime 02');
    // A stamp only reaches an approved run, which is not calculated again: it is voided, or the ISR is owed (MNE-001-1245).
    expect(err.message).toMatch(/not paid.*`mnemosine pay-run void \S+ --reason <text>`.*new run/);
    expect(err.message).toMatch(/Once it is paid, the employer owes the ISR.*`mnemosine pay-run void \S+ --dry-run`/);
    expect(err.message).not.toContain('undefined');
    expect(mockStamp).not.toHaveBeenCalled();
  });

  it('the cash handed over is refused too', async () => {
    const err = await refusal({ ...ASIMILADO, isr_withheld: '450.00', subsidio_empleo: '180.00', subsidio_entregado_efectivo: '80.00' });
    expect(err.message).toContain('80.00');
    expect(mockStamp).not.toHaveBeenCalled();
  });

  it('with no subsidy the asimilado carries no node 002 and both schemas take the receipt', async () => {
    const xml = await stamp(ASIMILADO);
    expect(xml).not.toContain('OtrosPagos');
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });
});

describe('MNE-001-1039 · NumEmpleado is 1 to 15 characters with no vertical bar', () => {
  it.each(['EMPLEADO-0000001', 'E|39'])('"%s" is refused, naming it and its command', async (number) => {
    const err = await refusal({ emp_number: number });
    expect(itemsOf(err)).toEqual(['payroll.cfdi.party.employee_number']);
    expect(err.message).toContain(`"${number}"`);
    expect(err.message).toContain('--number <number>');
    nothingWasSent();
  });

  it('15 characters are written whole', async () => {
    const xml = await stamp({ emp_number: 'EMPLEADO-000001' });
    expect(attrs(xml, 'nomina12:Receptor').NumEmpleado).toBe('EMPLEADO-000001');
    expect(bothSchemas(xml).complement).toEqual([]);
  });
});

describe('MNE-001-1039 · an employer that is a natural person states its Curp (NOM6)', () => {
  const NATURAL = { entity_tax_id: 'CACX7605101P8', entity_name: 'XOCHILT CASAS CHAVEZ', entity_tax_regime: '612' };

  it('is refused while it is not recorded, naming the command that sets it', async () => {
    const err = await refusal(NATURAL);
    expect(itemsOf(err)).toEqual(['payroll.cfdi.party.entity_curp']);
    expect(err.message).toContain('mnemosine entity edit CACX7605101P8 --file <file>');
    expect(err.localized('es')).toContain('mnemosine entity edit CACX7605101P8 --file <archivo>');
    nothingWasSent();
  });

  it('is written with the employer registration, and both schemas take it', async () => {
    const xml = await stamp({ ...NATURAL, entity_curp: 'CACX760510MQTSHC01' });
    expect(attrs(xml, 'nomina12:Emisor')).toEqual({ Curp: 'CACX760510MQTSHC01', RegistroPatronal: 'B5510768100' });
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('is written alone for a contract 09, which states no registration', async () => {
    const xml = await stamp({ ...NATURAL, entity_curp: 'CACX760510MQTSHC01', tipo_contrato_sat: '09', tipo_regimen_sat: '09' });
    expect(attrs(xml, 'nomina12:Emisor')).toEqual({ Curp: 'CACX760510MQTSHC01' });
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('a legal person with one recorded still states none (NOM5)', async () => {
    const xml = await stamp({ entity_curp: 'CACX760510MQTSHC01' });
    expect(attrs(xml, 'nomina12:Emisor')).toEqual({ RegistroPatronal: 'B5510768100' });
  });

  it('a legal person states none (NOM5)', async () => {
    const xml = await stamp();
    expect(attrs(xml, 'nomina12:Emisor')).toEqual({ RegistroPatronal: 'B5510768100' });
  });
});

describe('MNE-001-1039 · the commands the refusals name', () => {
  it('employee edit takes the keys of the two catalogues and a number the schema admits', () => {
    expect(parseEmployeeFiscalPatch({ tipo_contrato_sat: ' 09 ', tipo_regimen_sat: '09', employee_number: ' E-7 ' }, 'MX'))
      .toEqual({ tipo_contrato_sat: '09', tipo_regimen_sat: '09', employee_number: 'E-7' });
  });

  it.each([
    [{ tipo_contrato_sat: '1' }, 'MX'], [{ tipo_regimen_sat: '01' }, 'MX'], [{ tipo_regimen_sat: '14' }, 'MX'],
    [{ tipo_contrato_sat: '01' }, 'US'], [{ tipo_regimen_sat: '02' }, 'US'],
    [{ employee_number: 'EMPLEADO-0000001' }, 'MX'], [{ employee_number: 'E|1' }, 'MX'], [{ employee_number: ' ' }, 'MX'],
    [{ employee_number: 'E'.repeat(31) }, 'US'],
  ])('refuses %o of a %s employee by key', (patch, country) => {
    expect(() => parseEmployeeFiscalPatch(patch, country)).toThrow(ValidationError);
  });

  it('the keys are the ones the vendored schema enumerates', () => {
    const xsd = fs.readFileSync(path.join(__dirname, '../../../src/services/sat/cfdi40/xsd/cfd/catalogos/Nomina/catNomina.xsd'), 'utf8');
    const keysOf = (name: string): string[] => {
      const block = xsd.slice(xsd.indexOf(`name="${name}"`), xsd.indexOf('</xs:simpleType>', xsd.indexOf(`name="${name}"`)));
      return [...block.matchAll(/enumeration value="([^"]+)"/g)].map((m) => m[1]);
    };
    expect([...CONTRACT_TYPE_KEYS]).toEqual(keysOf('c_TipoContrato'));
    expect([...REGIME_TYPE_KEYS]).toEqual(keysOf('c_TipoRegimen'));
  });
});
