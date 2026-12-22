import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// MNE-001-1029 (#92) · THE PAYROLL CFDI STATES SalarioDiarioIntegrado
//
// The standard of the complement (rev. C, 29 Dec 2021, read 2026-12-01),
// RegistroPatronal: «Si existe este atributo deben existir los atributos …
// nomina12:Receptor:SalarioDiarioIntegrado.» The generator wrote the
// registration of a contract 01 to 08 and no integrated wage. It now states
// `employees.sbc`, the integrated daily wage the run already takes for the
// IMSS quotas, to two decimals; without it the stamp is refused by key,
// naming `employee edit --sbc`. A contract 09 or above states none.
//
// Hand figures. A daily wage of 500.00 with the minimum benefits (aguinaldo
// 15 days, vacation premium 25 % of the 12 days of the first year):
// 500 × (365 + 15 + 12 × 0.25) / 365 = 500 × 383 / 365 = 524.657534…, stored
// as 524.6575 (NUMERIC(14,4)) and stated as 524.66. Half up: 524.6450 → 524.65.
//
// Test data as in MNE-001-928's spec: the SAT's test RFCs, a synthetic CURP,
// NSS and registration.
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
import { factorDeIntegracion } from '../../../src/services/payroll/mx/finiquito-math.js';
import { validateAgainstPayrollComplementXsd } from '../../../src/services/sat/cfdi40/official-xsd.js';
import { validateUnsealedCfdi } from '../../../src/services/sat/cfdi40/income-cfdi.js';
import { query } from '../../../src/database/connection.js';
import { pacRouter } from '../../../src/services/integrations/mexico/pac/pac-router.js';
import { ValidationError } from '../../../src/utils/errors.js';
import { parseEmployeeFiscalPatch } from '../../../src/services/payroll/common/employee-service.js';

const mockQuery = query as unknown as Mock;
const mockStamp = pacRouter.stamp as unknown as Mock;

/** MNE-001-928's receipt: a fortnight of 6,000.00, ISR 450.00, IMSS 150.00, net 5,400.00. */
const ROW = {
  cfdi_uuid: null, cfdi_status: null, cfdi_stamped_at: null, paycheck_id: 'pc-1', tenant_id: 't-1',
  gross_earnings: '6000.00', net_pay: '5400.00', isr_withheld: '450.00', subsidio_empleo: '0.00',
  subsidio_entregado_efectivo: '0.0000', imss_employee: '150.00', infonavit_withheld: '0.00',
  period_start: '2026-11-16', period_end: '2026-11-30', pay_date: '2026-11-30', tax_year: 2026,
  emp_first: 'INGRID', emp_middle: null, emp_last: 'XODAR', emp_second_last: 'JIMENEZ',
  emp_rfc: 'XOJI740919U48', emp_curp: 'XOJI740919MQTDMN01', emp_nss: '12345678901', emp_number: 'E-928',
  emp_sbc: '524.6575',
  tipo_regimen_sat: '02', tipo_contrato_sat: '01', tipo_jornada_sat: '01', riesgo_puesto: '02',
  puesto: null, hire_date: '2025-01-06', emp_postal_code: '76028', emp_work_state: 'QUE',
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
  const r = await generateAndStampCfdiNomina(
    'pc-1', { tenantId: 't-1', userId: 'u-1' }, { kind: 'entity', tenantId: 't-1', entityId: 'ent-1' }
  );
  return r.xml;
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

/** The attributes of the complement's receiver, in a map. */
function receiver(xml: string): Record<string, string> {
  const m = /<nomina12:Receptor\b([^>]*)>/.exec(xml);
  if (!m) throw new Error('no nomina12:Receptor in the document');
  return Object.fromEntries([...m[1].matchAll(/([\wü]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
}

async function refusal(over: Record<string, string | null>): Promise<ValidationError> {
  const err = await stamp(over).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ValidationError);
  return err as ValidationError;
}

beforeEach(() => {
  mockQuery.mockReset();
  mockStamp.mockReset();
  mockStamp.mockResolvedValue({
    uuid: 'uuid-1', provider_used: 'prueba', fecha_timbrado: '2026-11-30T10:00:00', no_certificado_sat: '0', simulado: true,
  });
});

describe('MNE-001-1029 · the payroll CFDI states SalarioDiarioIntegrado', () => {
  it("the hand figure is the code's own integration: 500.00 with the minimum benefits integrates to 524.6575", () => {
    const factor = factorDeIntegracion({ dias_aguinaldo: 15, dias_vacaciones: 12, prima_vacacional_pct: '0.25' });
    expect(factor.times(500).toFixed(4)).toBe('524.6575');
  });

  it('ACCEPTANCE: a contract 01 states the stored integrated wage to two decimals, with the registration, and passes both schemas', async () => {
    const xml = await stamp();
    expect(xml).toContain('<nomina12:Emisor RegistroPatronal="B5510768108"/>');
    expect(receiver(xml)).toMatchObject({ SalarioDiarioIntegrado: '524.66', RiesgoPuesto: '2', TipoContrato: '01' });
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  }, 60_000);

  it('rounds half up at the cent: 524.6450 is 524.65, and 400.0000 is 400.00', async () => {
    expect(receiver(await stamp({ emp_sbc: '524.6450' })).SalarioDiarioIntegrado).toBe('524.65');
    expect(receiver(await stamp({ emp_sbc: '400.0000' })).SalarioDiarioIntegrado).toBe('400.00');
  });

  it('a contract 01 to 08 without it is refused by key, naming employee edit --sbc; nothing is sent', async () => {
    for (const contract of ['01', '08', null]) {
      mockStamp.mockClear();
      const err = await refusal({ emp_sbc: null, tipo_contrato_sat: contract });
      expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.cfdi_parties_missing');
      expect(err.details).toEqual({ missing: ['payroll.cfdi.party.employee_sbc'] });
      expect(err.message).toContain('`mnemosine employee edit E-928 --sbc <amount>`');
      expect(mockStamp).not.toHaveBeenCalled();
      expect(mockQuery.mock.calls.some(([sql]) => /FROM paycheck_earnings|UPDATE paychecks/.test(String(sql)))).toBe(false);
    }
  });

  it('a recorded wage of zero or below is refused as invalid, naming its value', async () => {
    for (const sbc of ['0.0000', '-1.0000']) {
      const err = await refusal({ emp_sbc: sbc });
      expect(err.details).toEqual({ missing: ['payroll.cfdi.party.employee_sbc'] });
      expect(err.message).toContain(`recorded as "${sbc}"`);
    }
  });

  it('a contract 09 or above states none, recorded or not, and passes both schemas', async () => {
    for (const sbc of ['400.0000', null]) {
      const xml = await stamp({
        emp_sbc: sbc, tipo_contrato_sat: '09', tipo_regimen_sat: '09', emp_nss: null, riesgo_puesto: null,
      });
      expect(xml).not.toMatch(/RegistroPatronal|SalarioDiarioIntegrado/);
      expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
    }
  }, 60_000);
});

describe('MNE-001-1029 · employee edit --sbc takes a plain amount above zero', () => {
  it('keeps the amount as given, trimmed, up to the column\'s four decimals', () => {
    expect(parseEmployeeFiscalPatch({ sbc: '524.6575' }, 'MX')).toEqual({ sbc: '524.6575' });
    expect(parseEmployeeFiscalPatch({ sbc: ' 524.66 ' }, 'MX')).toEqual({ sbc: '524.66' });
    expect(parseEmployeeFiscalPatch({ sbc: '600' }, 'MX')).toEqual({ sbc: '600' });
  });

  it('refuses zero, a negative, a fifth decimal, separators and words, naming the value', () => {
    for (const sbc of ['0', '0.00', '-524.66', '524.65753', '1,000.00', '$524.66', 'abc', '']) {
      const err = (() => {
        try { parseEmployeeFiscalPatch({ sbc }, 'MX'); return null; } catch (e) { return e as ValidationError; }
      })();
      expect(err, sbc).toBeInstanceOf(ValidationError);
      expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.employee.fiscal_datum_invalid');
      expect(err?.messageKey?.params).toEqual({ field: 'sbc', value: sbc });
    }
  });

  it('says so by key, en then es', () => {
    const err = (() => {
      try { parseEmployeeFiscalPatch({ sbc: '524.65753' }, 'MX'); return null; } catch (e) { return e as ValidationError; }
    })();
    expect(err?.message).toBe(
      'The integrated daily wage "524.65753" is not an amount above zero with up to four decimals ' +
        '(no thousands separator or currency sign). Nothing was written.'
    );
    expect(err?.localized('es')).toBe(
      'El salario diario integrado «524.65753» no es un importe mayor que cero con hasta cuatro decimales ' +
        '(sin separador de miles ni signo de moneda). No se escribió nada.'
    );
  });

  it('the refusal of the stamp says what the datum is and how it is set, en then es', async () => {
    const err = await refusal({ emp_sbc: null });
    expect(err.message).toContain(
      'the integrated daily wage of employee E-928 (SalarioBaseCotApor and SalarioDiarioIntegrado, the SBC the IMSS quotas are computed on, ' +
        'which goes with the employer registration of a contract 01 to 08), set with `mnemosine employee edit E-928 --sbc <amount>`'
    );
    expect(err.localized('es')).toContain(
      'el salario diario integrado del empleado E-928 (SalarioBaseCotApor y SalarioDiarioIntegrado, el SBC con el que se calculan las cuotas ' +
        'del IMSS, que acompaña al registro patronal de un contrato 01 a 08), que se fija con ' +
        '`mnemosine employee edit E-928 --sbc <importe>`'
    );
  });
});
