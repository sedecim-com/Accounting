import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

// ============================================================
// MNE-001-931 (#1340) · EACH PERCEPTION'S SAT KEY COMES FROM ITS TYPE, AND
// THE NODE ITS KEY ASKS FOR IS WRITTEN OR THE KEY IS REFUSED
//
// TipoPercepcion was the key typed on the line or 001 for every line, so an
// aguinaldo with no key was declared as wages; no line carried HorasExtra, and
// TotalSueldos was the whole gross. The keys are read from the vendored
// catNomina.xsd (c_TipoPercepcion, c_TipoHoras); their meaning from the SAT's
// catalogue catNomina.xls and the standard of the complement (rev. C,
// 29 Dec 2021), both on omawww.sat.gob.mx, read 2026-12-17.
//
// Test data: the SAT's published test RFCs and a synthetic CURP, NSS and
// registration, as in MNE-001-928's spec. Figures by hand.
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
import {
  generateAndStampCfdiNomina,
  PERCEPTION_KEY_BY_EARNING_TYPE,
  PERCEPTION_TYPE_KEYS,
  perceptionTotals,
} from '../../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { validateAgainstPayrollComplementXsd } from '../../../src/services/sat/cfdi40/official-xsd.js';
import { validateUnsealedCfdi } from '../../../src/services/sat/cfdi40/income-cfdi.js';
import { query } from '../../../src/database/connection.js';
import { pacRouter } from '../../../src/services/integrations/mexico/pac/pac-router.js';
import { ValidationError } from '../../../src/utils/errors.js';
import { checkEarningDays } from '../../../src/services/payroll/common/paycheck-service.js';

const mockQuery = query as unknown as Mock;
const mockStamp = pacRouter.stamp as unknown as Mock;

const PAYROLL_CATALOGUE_XSD = path.resolve(__dirname, '../../../src/services/sat/cfdi40/xsd/cfd/catalogos/Nomina/catNomina.xsd');

/** The enumeration of one simple type of the vendored catNomina.xsd. */
function catalogue(name: string): string[] {
  const xsd = fs.readFileSync(PAYROLL_CATALOGUE_XSD, 'utf8');
  const block = new RegExp(`<xs:simpleType name="${name}">([\\s\\S]*?)</xs:simpleType>`).exec(xsd);
  if (!block) throw new Error(`catNomina.xsd has no ${name}`);
  return [...block[1].matchAll(/<xs:enumeration value="([^"]+)"\/>/g)].map((m) => m[1]);
}

/**
 * A fortnight with no deduction: ISR 0.00 and IMSS 0.00, so the net pay is
 * the gross and the receipt carries no Deducciones node. Each case sets the
 * gross to the sum of its lines.
 */
const ROW = {
  cfdi_uuid: null, cfdi_status: null, cfdi_stamped_at: null, paycheck_id: 'pc-1', tenant_id: 't-1',
  gross_earnings: '6000.00', net_pay: '6000.00', isr_withheld: '0.00', subsidio_empleo: '0.00',
  subsidio_entregado_efectivo: '0.0000', imss_employee: '0.00', infonavit_withheld: '0.00',
  period_start: '2026-11-16', period_end: '2026-11-30', pay_date: '2026-11-30', tax_year: 2026,
  emp_first: 'INGRID', emp_middle: null, emp_last: 'XODAR', emp_second_last: 'JIMENEZ',
  emp_rfc: 'XOJI740919U48', emp_curp: 'XOJI740919MQTDMN01', emp_nss: '12345678901', emp_number: 'E-931',
  emp_sbc: '400.0000',
  tipo_regimen_sat: '02', tipo_contrato_sat: '01', tipo_jornada_sat: '01', riesgo_puesto: '02',
  puesto: 'Auxiliar contable', hire_date: '2025-01-06', emp_postal_code: '76028', emp_work_state: 'QUE',
  entity_tax_id: 'EKU9003173C9', entity_name: 'ESCUELA KEMPER URGATE', entity_tax_regime: '601',
  entity_postal_code: '42501', entity_imss_registration: 'B5510768100',
  run_id: 'run-1', run_status: 'approved', run_type: 'regular', pay_frequency: 'quincenal',
};

type Line = {
  earning_type: string; cfdi_clave_sat: string | null; amount: string; description: string | null;
  is_taxable_isr: boolean; isr_exempt_amount: string; isr_taxable_amount: string;
  hours?: string | null; days?: number | null;
};

const line = (earning_type: string, amount: string, exempt = '0.00', more: Partial<Line> = {}): Line => ({
  earning_type, cfdi_clave_sat: null, amount, description: null, is_taxable_isr: true,
  isr_exempt_amount: exempt, isr_taxable_amount: (Number(amount) - Number(exempt)).toFixed(2), ...more,
});

const SALARY = line('salary', '6000.00');
/** 6 double hours on 2 days at 125.00 an hour, by hand: 750.00, half of it exempt (LISR art. 93 fr. I). */
const OVERTIME = line('overtime', '750.00', '375.00', { hours: '6.00', days: 2 });

async function stamp(lines: Line[], deductions: unknown[] = []): Promise<string> {
  const gross = lines.reduce((s, l) => s + Number(l.amount), 0).toFixed(2);
  mockQuery.mockImplementation(async (sql: string) => {
    if (/FROM paychecks p/.test(sql)) return { rows: [{ ...ROW, gross_earnings: gross, net_pay: gross }] };
    if (/FROM paycheck_earnings/.test(sql)) return { rows: lines };
    if (/FROM paycheck_deductions/.test(sql)) return { rows: deductions };
    return { rows: [], rowCount: 1 };
  });
  const r = await generateAndStampCfdiNomina(
    'pc-1', { tenantId: 't-1', userId: 'u-1' }, { kind: 'entity', tenantId: 't-1', entityId: 'ent-1' }
  );
  return r.xml;
}

async function refusal(lines: Line[], deductions: unknown[] = []): Promise<ValidationError> {
  const err = await stamp(lines, deductions).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ValidationError);
  expect(mockStamp).not.toHaveBeenCalled();
  expect(mockQuery.mock.calls.some(([sql]) => /UPDATE paychecks/.test(String(sql)))).toBe(false);
  return err as ValidationError;
}

function complementOf(xml: string): string {
  const node = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml);
  if (!node) throw new Error('the XML carries no nomina12:Nomina');
  return node[0].replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ');
}

function bothSchemas(xml: string): { voucher: string[]; complement: string[] } {
  const voucher = xml.replace(/\s*<cfdi:Complemento>[\s\S]*<\/cfdi:Complemento>/, '');
  return { voucher: validateUnsealedCfdi(voucher).errors, complement: validateAgainstPayrollComplementXsd(complementOf(xml)).errors };
}

/** The attributes of every `<prefix:node ...>`, in maps. */
function all(doc: string, node: string): Record<string, string>[] {
  return [...doc.matchAll(new RegExp(`<${node}\\b([^>]*?)/?>`, 'g'))].map((m) =>
    Object.fromEntries([...m[1].matchAll(/([\wü]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]))
  );
}

beforeEach(() => {
  mockQuery.mockReset();
  mockStamp.mockReset();
  mockStamp.mockResolvedValue({
    uuid: 'uuid-1', provider_used: 'prueba', fecha_timbrado: '2026-11-30T10:00:00', no_certificado_sat: '0', simulado: true,
  });
});

describe('MNE-001-931 · the table of keys, against catNomina.xsd', () => {
  it('ACCEPTANCE: salary is 001, overtime 019 (double hours), aguinaldo 002 and prima_vacacional 021', () => {
    expect(PERCEPTION_KEY_BY_EARNING_TYPE.salary).toEqual({ key: '001' });
    expect(PERCEPTION_KEY_BY_EARNING_TYPE.overtime).toEqual({ key: '019', hoursType: '01' });
    expect(PERCEPTION_KEY_BY_EARNING_TYPE.aguinaldo).toEqual({ key: '002' });
    expect(PERCEPTION_KEY_BY_EARNING_TYPE.prima_vacacional).toEqual({ key: '021' });
  });

  it("every key of the table is in c_TipoPercepcion and every hours type in c_TipoHoras; the code's catalogue is the XSD's", () => {
    const perceptions = catalogue('c_TipoPercepcion');
    expect([...PERCEPTION_TYPE_KEYS]).toEqual(perceptions);
    for (const [type, entry] of Object.entries(PERCEPTION_KEY_BY_EARNING_TYPE)) {
      expect(perceptions, type).toContain(entry.key);
      if (entry.hoursType !== undefined) expect(catalogue('c_TipoHoras'), type).toContain(entry.hoursType);
      expect(entry.hoursType !== undefined, type).toBe(entry.key === '019');
    }
  });
});

describe('MNE-001-931 · TipoPercepcion comes from the type', () => {
  it('ACCEPTANCE: an aguinaldo stored with no key is declared 002, not wages', async () => {
    const xml = await stamp([SALARY, line('aguinaldo', '3000.00', '3000.00')]);
    expect(all(xml, 'nomina12:Percepcion').map((p) => `${p.Clave}:${p.TipoPercepcion}`)).toEqual(['salary:001', 'aguinaldo:002']);
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('a type outside the table keeps the key stored on its line when the catalogue has it', async () => {
    const xml = await stamp([SALARY, line('bonus', '500.00', '0.00', { cfdi_clave_sat: '038' })]);
    expect(all(xml, 'nomina12:Percepcion').map((p) => p.TipoPercepcion)).toEqual(['001', '038']);
  });

  it('ACCEPTANCE: a type with no key in the table and none stored is refused by key, en then es', async () => {
    const err = await refusal([SALARY, line('rest_day_worked', '1000.00')]);
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.cfdi_perceptions_refused');
    expect(err.details).toEqual({ refused: ['payroll.cfdi.perception.no_key'] });
    expect(err.message).toMatch(/^Paycheck pc-1 was not stamped/);
    expect(err.message).toMatch(/the line of type rest_day_worked has no key of c_TipoPercepcion/);
    expect(err.localized('es')).toMatch(/^El recibo pc-1 no se timbró/);
    expect(err.localized('es')).toMatch(/la línea de tipo rest_day_worked no tiene clave de c_TipoPercepcion/);
  });

  it('a stored key the catalogue does not have is refused, naming it', async () => {
    const err = await refusal([SALARY, line('bonus', '500.00', '0.00', { cfdi_clave_sat: '040' })]);
    expect(err.details).toEqual({ refused: ['payroll.cfdi.perception.key_not_in_catalogue'] });
    expect(err.message).toMatch(/the line of type bonus carries the key 040, which c_TipoPercepcion does not have/);
  });

  it("a stored key that contradicts the type's is refused, naming both: the stamp is not taken back", async () => {
    const err = await refusal([line('aguinaldo', '6000.00', '0.00', { cfdi_clave_sat: '001' })]);
    expect(err.details).toEqual({ refused: ['payroll.cfdi.perception.key_contradicts_type'] });
    expect(err.message).toMatch(/the line of type aguinaldo carries the key 001, and its type is 002/);
    expect(err.localized('es')).toMatch(/la línea de tipo aguinaldo lleva la clave 001, y su tipo es 002/);
  });

  it('a stored key equal to the type\'s is taken', async () => {
    const xml = await stamp([{ ...SALARY, cfdi_clave_sat: '001' }]);
    expect(all(xml, 'nomina12:Percepcion')[0].TipoPercepcion).toBe('001');
  });
});

describe('MNE-001-931 · HorasExtra', () => {
  it('ACCEPTANCE: 6 double hours carry their HorasExtra node with days, type, hours and amount, and pass the XSD', async () => {
    const xml = await stamp([SALARY, OVERTIME]);
    expect(all(xml, 'nomina12:Percepcion')[1]).toMatchObject({
      TipoPercepcion: '019', Clave: 'overtime', ImporteGravado: '375.00', ImporteExento: '375.00',
    });
    expect(all(xml, 'nomina12:HorasExtra')).toEqual([{ Dias: '2', TipoHoras: '01', HorasExtra: '6', ImportePagado: '750.00' }]);
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('a line of triple hours is 019 with TipoHoras 02; only 019 carries the node', async () => {
    const triple = line('overtime_triple', '375.00', '0.00', { hours: '2.00', days: 1 });
    const xml = await stamp([SALARY, OVERTIME, triple]);
    expect(all(xml, 'nomina12:HorasExtra').map((h) => `${h.TipoHoras}/${h.HorasExtra}/${h.Dias}`)).toEqual(['01/6/2', '02/2/1']);
    expect(xml.match(/<nomina12:Percepcion /g)).toHaveLength(3);
    expect(bothSchemas(xml).complement).toEqual([]);
  });

  it('hours with a fraction are rounded to whole hours, as the filling guide asks', async () => {
    const xml = await stamp([SALARY, { ...OVERTIME, hours: '6.50' }]);
    expect(all(xml, 'nomina12:HorasExtra')[0].HorasExtra).toBe('7');
  });

  it('an overtime line with no days or no hours is refused by key, naming what is missing', async () => {
    const err = await refusal([SALARY, { ...OVERTIME, days: null, hours: null }]);
    expect(err.details).toEqual({ refused: ['payroll.cfdi.perception.overtime_days', 'payroll.cfdi.perception.overtime_hours'] });
    expect(err.message).toMatch(/the days on which the overtime of the line of type overtime was worked/);
    expect(err.localized('es')).toMatch(/los días en que se trabajaron las horas extra de la línea de tipo overtime/);
  });

  it('a key 019 stored on a type outside the table is refused: it does not say whether the hours are double or triple', async () => {
    const err = await refusal([SALARY, line('extra', '750.00', '0.00', { cfdi_clave_sat: '019', hours: '6.00', days: 2 })]);
    expect(err.details).toEqual({ refused: ['payroll.cfdi.perception.overtime_hours_type'] });
  });
});

describe('MNE-001-931 · a key whose node is not written yet is refused', () => {
  it.each([
    ['014', 'Incapacidades'], ['022', 'SeparacionIndemnizacion'], ['023', 'SeparacionIndemnizacion'],
    ['025', 'SeparacionIndemnizacion'], ['039', 'JubilacionPensionRetiro'], ['044', 'JubilacionPensionRetiro'],
    ['045', 'AccionesOTitulos'],
  ])('perception %s (%s)', async (key, node) => {
    const err = await refusal([SALARY, line('other', '500.00', '0.00', { cfdi_clave_sat: key })]);
    expect(err.details).toEqual({ refused: ['payroll.cfdi.line.node_not_written'] });
    expect(err.message).toContain(`the perception of type other carries the key ${key}, which needs the node ${node}`);
  });

  it('deduction 006 (incapacity discount) needs Incapacidades too', async () => {
    const err = await refusal([SALARY], [{ cfdi_clave_sat: '006', amount: '200.00', description: null, deduction_type: 'incapacity' }]);
    expect(err.details).toEqual({ refused: ['payroll.cfdi.line.node_not_written'] });
    expect(err.message).toContain('the deduction of type incapacity carries the key 006, which needs the node Incapacidades');
    expect(err.localized('es')).toContain('la deducción de tipo incapacity lleva la clave 006, que necesita el nodo Incapacidades');
  });
});

describe('MNE-001-931 · TotalSueldos, TotalSeparacionIndemnizacion and TotalJubilacionPensionRetiro add up their nodes', () => {
  it('ACCEPTANCE: each total is the sum of its keys, and a total with no key of its own is not written', () => {
    const p = (key: string, taxable: string, exempt: string) => ({ key, taxable, exempt });
    expect(perceptionTotals([p('001', '6000.00', '0.00'), p('019', '375.00', '375.00')])).toEqual({
      wages: '6750.00', separation: null, retirement: null,
    });
    expect(perceptionTotals([p('001', '6000.00', '0.00'), p('022', '1000.00', '500.00'), p('025', '200.00', '0.00'), p('039', '100.00', '50.00')])).toEqual({
      wages: '6000.00', separation: '1700.00', retirement: '150.00',
    });
    expect(perceptionTotals([p('023', '1000.00', '0.00')])).toEqual({ wages: null, separation: '1000.00', retirement: null });
  });

  it('ACCEPTANCE: on the receipt TotalSueldos is its nodes, and the other two totals are not written', async () => {
    const xml = await stamp([SALARY, OVERTIME, line('aguinaldo', '3000.00', '3000.00')]);
    const totals = all(xml, 'nomina12:Percepciones')[0];
    expect(totals).toEqual({ TotalSueldos: '9750.00', TotalGravado: '6375.00', TotalExento: '3375.00' });
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });
});

describe('MNE-001-931 · the run takes the days of an overtime line', () => {
  it('whole days from 1 to the calendar days of the period, or none; anything else is refused by key', () => {
    expect(() => checkEarningDays([{ earning_type: 'overtime', amount: 750, hours: 6, days: 2 }], 15)).not.toThrow();
    expect(() => checkEarningDays([{ earning_type: 'salary', amount: 6000 }], 15)).not.toThrow();
    for (const days of [0, 1.5, 16]) {
      const err = (() => {
        try {
          checkEarningDays([{ earning_type: 'overtime', amount: 750, hours: 6, days }], 15);
          return null;
        } catch (e) {
          return e;
        }
      })();
      expect(err, String(days)).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.earning_days_invalid');
      expect((err as ValidationError).message).toContain(`sends days = ${days}`);
    }
  });
});
