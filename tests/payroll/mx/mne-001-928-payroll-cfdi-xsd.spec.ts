import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

// ============================================================
// MNE-001-928 (#92) · THE WHOLE PAYROLL CFDI VALIDATES AGAINST THE SAT'S SCHEMAS
//
// The generator wrote `Antiguedad` (the schema says `Antigüedad`), an empty
// NumSeguridadSocial, RiesgoPuesto="01" (c_RiesgoPuesto is 1 to 5 and 99),
// ClaveEntFed="MEX" for every worker, a receiver's name with no second surname,
// and a generic RFC and CURP when the employee had none. The whole voucher is
// judged here by cfdv40.xsd and its complement by nomina12.xsd, both vendored
// (src/services/sat/cfdi40/xsd); a missing or malformed datum of the receiver
// refuses the stamp by key, naming it and its command, before the PAC.
//
// Test data: the SAT's published test RFCs (EKU9003173C9, XOJI740919U48) and a
// synthetic CURP, NSS and registration. Figures by hand.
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
import { MX_STATE_KEYS, parseEmployeeFiscalPatch } from '../../../src/services/payroll/common/employee-service.js';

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
  emp_rfc: 'XOJI740919U48', emp_curp: 'XOJI740919MQTDMN01', emp_nss: '12345678901', emp_number: 'E-928',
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

async function stamp(over: Record<string, string | null> = {}, earnings: unknown[] = [SALARY], deductions: unknown[] = []): Promise<string> {
  mockQuery.mockImplementation(async (sql: string) => {
    if (/FROM paychecks p/.test(sql)) return { rows: [{ ...ROW, ...over }] };
    if (/FROM paycheck_earnings/.test(sql)) return { rows: earnings };
    if (/FROM paycheck_deductions/.test(sql)) return { rows: deductions };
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

describe('MNE-001-928 · the whole payroll CFDI against cfdv40.xsd and nomina12.xsd', () => {
  it('ACCEPTANCE: a receipt with deductions passes both schemas', async () => {
    const xml = await stamp();
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
    expect(attrs(xml, 'nomina12:Deducciones')).toEqual({ TotalOtrasDeducciones: '150.00', TotalImpuestosRetenidos: '450.00' });
  });

  it('ACCEPTANCE: a receipt with no deduction passes both schemas', async () => {
    const xml = await stamp({ isr_withheld: '0.00', imss_employee: '0.00', net_pay: '6000.00' });
    expect(xml).not.toContain('nomina12:Deducciones');
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it("the receiver is the employee's own: full name, RFC, CURP, NSS, Antigüedad, class 2 and the state", async () => {
    const xml = await stamp({ emp_middle: 'MARIA' });
    expect(attrs(xml, 'cfdi:Receptor')).toMatchObject({ Rfc: 'XOJI740919U48', Nombre: 'INGRID MARIA XODAR JIMENEZ' });
    expect(attrs(xml, 'nomina12:Receptor')).toMatchObject({
      Curp: 'XOJI740919MQTDMN01', NumSeguridadSocial: '12345678901', FechaInicioRelLaboral: '2025-01-06',
      'Antigüedad': 'P99W', RiesgoPuesto: '2', Puesto: 'Auxiliar contable', ClaveEntFed: 'QUE',
    });
    expect(xml).not.toContain('Antiguedad=');
  });

  it('a work state stored in lower case and with blanks is written as its key; a class stored as 99 stays 99', async () => {
    const xml = await stamp({ emp_work_state: ' jal ', riesgo_puesto: '99' });
    expect(attrs(xml, 'nomina12:Receptor')).toMatchObject({ ClaveEntFed: 'JAL', RiesgoPuesto: '99' });
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('a job title that is not recorded is not written, never «Empleado»', async () => {
    const xml = await stamp({ puesto: null });
    expect(attrs(xml, 'nomina12:Receptor').Puesto).toBeUndefined();
    expect(bothSchemas(xml).complement).toEqual([]);
  });

  it('NOM20/21: with the subsidy handed over in cash, SubTotal is the perceptions plus the other payments', async () => {
    // By hand: ISR 100.00 against a subsidy caused of 180.00 retains nothing; 80.00
    // handed over in cash (the law until April 2024). IMSS 150.00 is the only
    // deduction: SubTotal 6,000.00 + 80.00 = 6,080.00, Total 6,080.00 − 150.00 = 5,930.00.
    const xml = await stamp({
      pay_date: '2024-03-15', period_start: '2024-03-01', period_end: '2024-03-15', hire_date: '2023-01-02',
      isr_withheld: '100.00', subsidio_empleo: '180.00', subsidio_entregado_efectivo: '80.00', net_pay: '5930.00',
    });
    expect(attrs(xml, 'cfdi:Comprobante')).toMatchObject({ SubTotal: '6080.00', Descuento: '150.00', Total: '5930.00' });
    expect(attrs(xml, 'cfdi:Concepto')).toMatchObject({ ValorUnitario: '6080.00', Importe: '6080.00', Descuento: '150.00' });
    expect(attrs(xml, 'nomina12:Nomina')).toMatchObject({ TotalPercepciones: '6000.00', TotalOtrosPagos: '80.00' });
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('a stored type longer than 15 characters is a Clave the schema accepts, cut to 15', async () => {
    const vacationPremium = { ...SALARY, cfdi_clave_sat: '021', earning_type: 'prima_vacacional', description: null };
    const fund = { cfdi_clave_sat: '004', amount: '50.00', description: 'Fondo', deduction_type: 'savings_fund_voluntary' };
    const xml = await stamp({ gross_earnings: '12000.00', net_pay: '11350.00' }, [SALARY, vacationPremium], [fund]);
    expect(xml).toContain('TipoPercepcion="021" Clave="prima_vacaciona" Concepto="prima_vacacional"');
    expect(xml).toContain('TipoDeduccion="004" Clave="savings_fund_vo"');
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('asimilados (TipoContrato 09): no RegistroPatronal, and neither NSS nor risk class is required', async () => {
    const xml = await stamp({
      tipo_contrato_sat: '09', tipo_regimen_sat: '09', entity_imss_registration: null, emp_nss: null, riesgo_puesto: null,
    });
    expect(xml).not.toContain('RegistroPatronal');
    expect(xml).not.toContain('<nomina12:Emisor');
    const receiver = attrs(xml, 'nomina12:Receptor');
    expect(receiver.NumSeguridadSocial).toBeUndefined();
    expect(receiver.RiesgoPuesto).toBeUndefined();
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('asimilados with the entity registered still state no RegistroPatronal, nor the NSS it goes with (MNE-001-1322)', async () => {
    const xml = await stamp({ tipo_contrato_sat: '09', tipo_regimen_sat: '09' });
    expect(xml).not.toContain('RegistroPatronal');
    expect(attrs(xml, 'nomina12:Receptor').NumSeguridadSocial).toBeUndefined();
  });

  it('and the schemas are the ones that judge: the old spelling and the old class are named by nomina12.xsd', async () => {
    const complement = complementOf(await stamp());
    const old = validateAgainstPayrollComplementXsd(complement.replace('Antigüedad=', 'Antiguedad=').replace('RiesgoPuesto="2"', 'RiesgoPuesto="01"'));
    expect(old.errors.join('\n')).toMatch(/Antiguedad/);
    expect(old.errors.join('\n')).toMatch(/RiesgoPuesto/);
  });
});

describe('MNE-001-928 · a missing or malformed datum of the receiver refuses the stamp', () => {
  const CASES: Array<[string, Record<string, string | null>, string, RegExp, RegExp]> = [
    ['no RFC', { emp_rfc: null }, 'payroll.cfdi.party.employee_rfc',
      /the RFC of employee E-928 .*`mnemosine employee edit E-928 --file <file>`, a JSON object with "rfc"/,
      /el RFC del empleado E-928 .*`mnemosine employee edit E-928 --file <archivo>`, un objeto JSON con "rfc"/],
    ["a company's RFC", { emp_rfc: 'EKU9003173C9' }, 'payroll.cfdi.party.employee_rfc',
      /recorded as "EKU9003173C9"/, /registrado como «EKU9003173C9»/],
    ['no CURP', { emp_curp: ' ' }, 'payroll.cfdi.party.employee_curp',
      /the CURP of employee E-928 .*`mnemosine employee edit E-928 --file <file>`, a JSON object with "curp"/,
      /la CURP del empleado E-928 .*`mnemosine employee edit E-928 --file <archivo>`, un objeto JSON con "curp"/],
    ['a CURP of 17 characters', { emp_curp: 'XOJI740919MQTDMN0' }, 'payroll.cfdi.party.employee_curp',
      /recorded as "XOJI740919MQTDMN0"/, /registrada como «XOJI740919MQTDMN0»/],
    ['no NSS', { emp_nss: null }, 'payroll.cfdi.party.employee_nss',
      /social security number of employee E-928 .*`mnemosine employee edit E-928 --file <file>`, a JSON object with "nss"/,
      /número de seguridad social del empleado E-928 .*`mnemosine employee edit E-928 --file <archivo>`, un objeto JSON con "nss"/],
    ['an NSS of 10 digits', { emp_nss: '1234567890' }, 'payroll.cfdi.party.employee_nss',
      /recorded as "1234567890"/, /registrado como «1234567890»/],
    ['no risk class', { riesgo_puesto: null }, 'payroll.cfdi.party.employee_risk_class',
      /work risk class of employee E-928 .*`mnemosine employee edit E-928 --risk-class <class>`/,
      /clase de riesgo de trabajo del empleado E-928 .*`mnemosine employee edit E-928 --risk-class <clase>`/],
    ['a class 6', { riesgo_puesto: '06' }, 'payroll.cfdi.party.employee_risk_class',
      /recorded as "06"/, /registrada como «06»/],
    ['no work state', { emp_work_state: null }, 'payroll.cfdi.party.employee_work_state',
      /the state where employee E-928 works .*`mnemosine employee edit E-928 --work-state <key>`/,
      /el estado donde trabaja el empleado E-928 .*`mnemosine employee edit E-928 --work-state <clave>`/],
    ['a state of two letters', { emp_work_state: 'JA' }, 'payroll.cfdi.party.employee_work_state',
      /recorded as "JA"/, /registrado como «JA»/],
  ];

  it.each(CASES)('%s: refused by key, en then es, naming it and its command', async (_, over, item, en, es) => {
    const err = await refusal(over);
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.cfdi_parties_missing');
    expect(err.details).toEqual({ missing: [item] });
    expect(err.message).toMatch(/^Paycheck pc-1 was not stamped/);
    expect(err.message).toMatch(en);
    expect(err.localized('es')).toMatch(/^El recibo pc-1 no se timbró/);
    expect(err.localized('es')).toMatch(es);
    nothingWasSent();
  });

  it("with the five missing and the entity's registration too, ONE refusal names the six, the entity's first", async () => {
    const err = await refusal({
      entity_imss_registration: null, emp_rfc: null, emp_curp: null, emp_nss: null, riesgo_puesto: null, emp_work_state: null,
    });
    expect(err.details).toEqual({
      missing: [
        'payroll.entity.imss_registration_missing', 'payroll.cfdi.party.employee_rfc', 'payroll.cfdi.party.employee_curp',
        'payroll.cfdi.party.employee_nss', 'payroll.cfdi.party.employee_risk_class', 'payroll.cfdi.party.employee_work_state',
      ],
    });
    nothingWasSent();
  });

  it('the generator holds no generic receiver: no generic RFC or CURP, no fixed state, class or job title', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../../src/services/payroll/mx/cfdi-nomina-generator.ts'), 'utf8');
    expect(source).not.toMatch(/XAXX010101000/);
    expect(source).not.toMatch(/XAXX010101HDFNNN00/);
    expect(source).not.toMatch(/ClaveEntFed="MEX"/);
    expect(source).not.toMatch(/riesgo_puesto \|\| '01'/);
    expect(source).not.toMatch(/'Empleado'/);
    expect(source).not.toMatch(/emp_nss \|\| ''/);
  });
});

describe('MNE-001-928 · the writer of the receiver data takes what the schemas take', () => {
  it('normalizes each datum: upper case, no blanks, the class as the payroll columns keep it', () => {
    expect(parseEmployeeFiscalPatch({
      rfc: ' xoji740919u48 ', curp: 'xoji740919mqtdmn01', nss: ' 12345678901 ', riesgo_puesto: '2', work_state: 'que',
    }, 'MX')).toEqual({
      rfc: 'XOJI740919U48', curp: 'XOJI740919MQTDMN01', nss: '12345678901', riesgo_puesto: '02', work_state: 'QUE',
    });
    expect(parseEmployeeFiscalPatch({ riesgo_puesto: '99' }, 'MX')).toEqual({ riesgo_puesto: '99' });
    expect(parseEmployeeFiscalPatch({ work_state: 'ca' }, 'US')).toEqual({ work_state: 'CA' });
    // Decision review #1509: a Mexican employee's zone, as typed; a US employee has none.
    expect(parseEmployeeFiscalPatch({ minimum_wage_zone: ' northern_border ' }, 'MX')).toEqual({ minimum_wage_zone: 'northern_border' });
    expect(() => parseEmployeeFiscalPatch({ minimum_wage_zone: 'general' }, 'US')).toThrow(/minimum-wage zone "general"/);
  });

  const BAD: Array<[Record<string, string>, string, string]> = [
    [{ rfc: 'EKU9003173C9' }, 'The RFC "EKU9003173C9" is not the 13 characters of a natural person\'s RFC. Nothing was written.',
      'El RFC «EKU9003173C9» no son los 13 caracteres del RFC de una persona física. No se escribió nada.'],
    [{ curp: 'XOJI740919MQTDMN0' }, 'The CURP "XOJI740919MQTDMN0" is not a CURP of 18 characters. Nothing was written.',
      'La CURP «XOJI740919MQTDMN0» no es una CURP de 18 caracteres. No se escribió nada.'],
    [{ nss: '1234567890' }, 'The social security number "1234567890" is not 11 digits. Nothing was written.',
      'El número de seguridad social «1234567890» no son 11 dígitos. No se escribió nada.'],
    [{ riesgo_puesto: '6' }, 'The work risk class "6" is not 1 to 5 or 99. Nothing was written.',
      'La clase de riesgo de trabajo «6» no es de 1 a 5 ni 99. No se escribió nada.'],
    [{ work_state: 'MX' }, 'The work state "MX" is not a key of a Mexican state in the SAT\'s catalogue (JAL, CMX…). Nothing was written.',
      'El estado de trabajo «MX» no es la clave de un estado de México en el catálogo del SAT (JAL, CMX…). No se escribió nada.'],
    // Decision review #1509: the employee's own minimum-wage zone.
    [{ minimum_wage_zone: 'frontera' }, 'The minimum-wage zone "frontera" is not general or northern_border, or the employee is not Mexican. Nothing was written.',
      'La zona de salario mínimo «frontera» no es general ni northern_border, o el empleado no es de México. No se escribió nada.'],
  ];

  it.each(BAD)('%o is refused by key, en then es', (patch, en, es) => {
    const err = (() => {
      try { parseEmployeeFiscalPatch(patch, 'MX'); return null; } catch (e) { return e as ValidationError; }
    })();
    expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.employee.fiscal_datum_invalid');
    expect(err?.message).toBe(en);
    expect(err?.localized('es')).toBe(es);
  });

  it("the state keys are the Mexican rows of the SAT's c_Estado, read from the vendored catCFDI.xsd", () => {
    const catalog = fs.readFileSync(
      path.resolve(__dirname, '../../../src/services/sat/cfdi40/xsd/cfd/catalogos/catCFDI.xsd'), 'utf8'
    );
    const block = /<xs:simpleType name="c_Estado">([\s\S]*?)<\/xs:simpleType>/.exec(catalog)?.[1] ?? '';
    const listed = [...block.matchAll(/value="([A-Z]{3})"/g)].map((m) => m[1]);
    // Every Mexican state, and only the current key of Mexico City (DIF is the old one).
    expect(MX_STATE_KEYS).toHaveLength(32);
    for (const key of MX_STATE_KEYS) expect(listed).toContain(key);
    expect(MX_STATE_KEYS).not.toContain('DIF');
  });
});
