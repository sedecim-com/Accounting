import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

// ============================================================
// MNE-001-278 (#92) · THE PAYROLL CFDI'S ISSUER AND RECEIVER CARRY THEIR OWN DATA
//
// The generator wrote LugarExpedicion="00000", RegimenFiscal="601" for every
// issuer, DomicilioFiscalReceptor="00000" and RegistroPatronal="B0000000000".
// They come from the entity and the employee now, and a missing one refuses
// the stamp by key, naming the datum and the command that fills it, before
// anything is sent to the PAC.
//
// Test data: the SAT's published test RFCs (EKU9003173C9, XOJI740919U48) and
// synthetic postal codes, CURP, NSS and registration. The receiver's surnames
// sit in `emp_last`; MNE-001-928's spec splits them and adds the work state.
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
import { query } from '../../../src/database/connection.js';
import { pacRouter } from '../../../src/services/integrations/mexico/pac/pac-router.js';
import { ValidationError } from '../../../src/utils/errors.js';
import { parseEmployeePostalCode } from '../../../src/services/payroll/common/employee-service.js';

const mockQuery = query as unknown as Mock;
const mockStamp = pacRouter.stamp as unknown as Mock;

const PARTIES = {
  entity_tax_id: 'EKU9003173C9', entity_name: 'ESCUELA KEMPER URGATE',
  entity_tax_regime: '601', entity_postal_code: '42501', entity_imss_registration: 'B5510768108',
  emp_first: 'INGRID', emp_last: 'XODAR JIMENEZ', emp_second_last: null,
  emp_rfc: 'XOJI740919U48', emp_curp: 'XOJI740919MQTDMN01', emp_nss: '12345678901', emp_sbc: '400.0000', emp_postal_code: '76028',
  emp_work_state: 'QUE',
};

async function stamp(over: Record<string, string | null>): Promise<string> {
  mockQuery.mockImplementation(async (sql: string) => {
    if (/FROM paychecks p/.test(sql)) {
      return {
        rows: [{
          cfdi_uuid: null, cfdi_status: null, cfdi_stamped_at: null,
          paycheck_id: 'pc-1', tenant_id: 't-1', gross_earnings: '3000.00', net_pay: '3000.00',
          isr_withheld: '0', subsidio_empleo: '0', subsidio_entregado_efectivo: '0',
          imss_employee: '0', infonavit_withheld: '0',
          period_start: '2026-11-16', period_end: '2026-11-30', pay_date: '2026-11-30', tax_year: 2026,
          emp_number: 'E-278', tipo_regimen_sat: '02', tipo_contrato_sat: '01',
          tipo_jornada_sat: '01', riesgo_puesto: '1', puesto: null, hire_date: '2025-01-06',
          run_id: 'run-1', run_status: 'approved', run_type: 'regular', pay_frequency: 'quincenal',
          ...PARTIES, ...over,
        }],
      };
    }
    if (/FROM paycheck_earnings/.test(sql)) {
      return { rows: [{ cfdi_clave_sat: '001', amount: '3000.00', description: null, earning_type: 'salary',
        is_taxable_isr: true, isr_exempt_amount: '0.00', isr_taxable_amount: '3000.00' }] };
    }
    return { rows: [], rowCount: 1 };
  });
  const r = await generateAndStampCfdiNomina(
    'pc-1', { tenantId: 't-1', userId: 'u-1' }, { kind: 'entity', tenantId: 't-1', entityId: 'ent-1' }
  );
  return r.xml;
}

/** The attributes of the first `<prefix:node ...>`, in a map. */
function attrs(doc: string, node: string): Record<string, string> {
  const m = new RegExp(`<${node}\\b([^>]*)>`).exec(doc);
  if (!m) throw new Error(`no ${node} in the document`);
  return Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
}

async function refusal(over: Record<string, string | null>): Promise<ValidationError> {
  const err = await stamp(over).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ValidationError);
  return err as ValidationError;
}

/** What the refusal must leave untouched: no PAC, and no read past the paycheck. */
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

describe('MNE-001-278 · the issuer and the receiver of the payroll CFDI', () => {
  it('ACCEPTANCE: every attribute of both parties comes from the entity and the employee', async () => {
    const doc = await stamp({});
    expect(attrs(doc, 'cfdi:Comprobante').LugarExpedicion).toBe('42501');
    expect(attrs(doc, 'cfdi:Emisor')).toEqual({
      Rfc: 'EKU9003173C9', Nombre: 'ESCUELA KEMPER URGATE', RegimenFiscal: '601',
    });
    expect(attrs(doc, 'cfdi:Receptor')).toEqual({
      Rfc: 'XOJI740919U48', Nombre: 'INGRID XODAR JIMENEZ', DomicilioFiscalReceptor: '76028',
      RegimenFiscalReceptor: '605', UsoCFDI: 'CN01',
    });
    expect(attrs(doc, 'nomina12:Emisor')).toEqual({ RegistroPatronal: 'B5510768108' });
    const receiver = attrs(doc, 'nomina12:Receptor');
    expect(receiver.Curp).toBe('XOJI740919MQTDMN01');
    expect(receiver.NumSeguridadSocial).toBe('12345678901');
  });

  it("the issuer's regime is the one the entity declared, not 601 for everyone", async () => {
    const doc = await stamp({ entity_tax_regime: '626' });
    expect(attrs(doc, 'cfdi:Emisor').RegimenFiscal).toBe('626');
  });

  it('a registration stored with surrounding blanks is written trimmed', async () => {
    const doc = await stamp({ entity_imss_registration: ' B5510768108 ' });
    expect(attrs(doc, 'nomina12:Emisor').RegistroPatronal).toBe('B5510768108');
  });

  const ONE_MISSING: Array<[string, Record<string, string | null>, string, RegExp, RegExp]> = [
    ['the regime of the entity', { entity_tax_regime: null }, 'payroll.cfdi.party.entity_tax_regime',
      /RegimenFiscal.*`mnemosine entity edit EKU9003173C9 --tax-regime <code>`/,
      /régimen fiscal.*`mnemosine entity edit EKU9003173C9 --tax-regime <clave>`/],
    ['the fiscal postal code of the entity', { entity_postal_code: null }, 'payroll.cfdi.party.entity_postal_code',
      /LugarExpedicion.*`mnemosine entity edit EKU9003173C9 --tax-postal-code <cp>`/,
      /código postal fiscal.*`mnemosine entity edit EKU9003173C9 --tax-postal-code <cp>`/],
    ['the IMSS registration of the entity', { entity_imss_registration: '  ' }, 'payroll.entity.imss_registration_missing',
      /employer registration.*`mnemosine entity edit EKU9003173C9 --imss-registration <number>`/,
      /registro patronal.*`mnemosine entity edit EKU9003173C9 --imss-registration <número>`/],
    ["the employee's postal code", { emp_postal_code: null }, 'payroll.cfdi.party.employee_postal_code',
      /DomicilioFiscalReceptor.*`mnemosine employee edit E-278 --postal-code <cp>`/,
      /código postal.*`mnemosine employee edit E-278 --postal-code <cp>`/],
  ];

  it.each(ONE_MISSING)('without %s the stamp is refused by key, naming it and its command', async (_, over, item, en, es) => {
    const err = await refusal(over);
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.cfdi_parties_missing');
    expect(err.details).toEqual({ missing: [item] });
    expect(err.message).toMatch(/^Paycheck pc-1 was not stamped/);
    expect(err.message).toMatch(en);
    expect(err.message).toMatch(/Nothing was sent to the PAC and nothing was written\.$/);
    expect(err.localized('es')).toMatch(/^El recibo pc-1 no se timbró/);
    expect(err.localized('es')).toMatch(es);
    nothingWasSent();
  });

  it('with all four missing, ONE refusal names the four, in the order of the document', async () => {
    const err = await refusal({
      entity_tax_regime: null, entity_postal_code: null, entity_imss_registration: null, emp_postal_code: null,
    });
    expect(err.details).toEqual({
      missing: [
        'payroll.cfdi.party.entity_tax_regime', 'payroll.cfdi.party.entity_postal_code',
        'payroll.entity.imss_registration_missing', 'payroll.cfdi.party.employee_postal_code',
      ],
    });
    const at = (s: string): number => err.message.indexOf(s);
    expect(at('--tax-regime')).toBeGreaterThan(0);
    expect(at('--tax-postal-code')).toBeGreaterThan(at('--tax-regime'));
    expect(at('--imss-registration')).toBeGreaterThan(at('--tax-postal-code'));
    expect(at('--postal-code <cp>`')).toBeGreaterThan(at('--imss-registration'));
    nothingWasSent();
  });

  it("an employee's postal code that is not five digits is refused with its value, never padded", async () => {
    const err = await refusal({ emp_postal_code: '6400' });
    expect(err.details).toEqual({ missing: ['payroll.cfdi.party.employee_postal_code_invalid'] });
    expect(err.message).toMatch(/"6400".*not 5 digits.*`mnemosine employee edit E-278 --postal-code <cp>`/);
    expect(err.localized('es')).toMatch(/«6400».*no son 5 dígitos/);
    nothingWasSent();
  });

  it('the generator holds no placeholder of a party: no 00000, no B0000000000, no fixed 601', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../../src/services/payroll/mx/cfdi-nomina-generator.ts'), 'utf8'
    );
    expect(source).not.toMatch(/00000/);
    expect(source).not.toMatch(/B0000000000/);
    expect(source).not.toMatch(/RegimenFiscal="601"/);
  });
});

describe('MNE-001-278 · the writer of the employee postal code takes five digits and nothing else', () => {
  it('trims a valid code and refuses any other by key, en and es', () => {
    expect(parseEmployeePostalCode(' 76028 ')).toBe('76028');
    for (const bad of ['7602', '760281', 'ABCDE', '']) {
      const err = (() => {
        try { parseEmployeePostalCode(bad); return null; } catch (e) { return e as ValidationError; }
      })();
      expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.employee.postal_code_invalid');
      expect(err?.message).toBe(`The postal code "${bad}" is not 5 digits. Nothing was written.`);
      expect(err?.localized('es')).toBe(`El código postal «${bad}» no son 5 dígitos. No se escribió nada.`);
    }
  });
});
