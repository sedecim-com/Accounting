import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// MNE-001-1064 (#1340) · THE PAYROLL CFDI STATES SalarioBaseCotApor
//
// MNE-001-1029 left the receiver with SalarioDiarioIntegrado and without
// SalarioBaseCotApor. The SAT's filling guide (CFDI 4.0, complement 1.2, last
// change 16 Jan 2026, read 2026-12-18): «Se debe registrar cuando se esté
// obligado conforme a las disposiciones aplicables», «Por excepción, este dato
// no aplica cuando el empleador realice el pago a contribuyentes asimilados a
// salarios, no se sitúe en los supuestos contemplados en los artículos 12 y 13
// de la Ley del Seguro Social […]», «Fundamento Legal: Artículo 27 de la Ley
// del Seguro Social.» So a contract 01 to 08 (or none recorded), the worker
// with the employer registration whose quotas the run computes, states it; a
// contract 09 or above does not. The standard (rev. C, 29 Dec 2021) declares
// it optional and does NOT list it among the attributes its RegistroPatronal
// rule requires (src/ai/docs/payroll.md quotes both).
//
// It is `employees.sbc`, the very figure the IMSS engines read (`sbc_daily`
// in paycheck-service), to two decimals rounded half up: the same value as
// SalarioDiarioIntegrado. Without it the stamp is refused by MNE-001-1029's
// key, `payroll.cfdi.party.employee_sbc`, and nothing is sent.
//
// Hand figures as in MNE-001-1029's spec: 500.00 a day with the minimum
// benefits integrates to 500 × 383 / 365 = 524.6575, stated as 524.66; half
// up, 524.6450 is 524.65. Synthetic data: the SAT's test RFCs, an invented
// CURP, NSS and registration.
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
import { generateAndStampCfdiNomina, payrollCfdiParties } from '../../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { validateAgainstPayrollComplementXsd } from '../../../src/services/sat/cfdi40/official-xsd.js';
import { validateUnsealedCfdi } from '../../../src/services/sat/cfdi40/income-cfdi.js';
import { query } from '../../../src/database/connection.js';
import { pacRouter } from '../../../src/services/integrations/mexico/pac/pac-router.js';
import { ValidationError } from '../../../src/utils/errors.js';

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
  entity_postal_code: '42501', entity_imss_registration: 'B5510768100', entity_curp: null,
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

describe('MNE-001-1064 · the payroll CFDI states SalarioBaseCotApor', () => {
  it('ACCEPTANCE: a contract 01 states the stored SBC to two decimals, with the registration, and passes both schemas', async () => {
    const xml = await stamp();
    expect(xml).toContain('<nomina12:Emisor RegistroPatronal="B5510768100"/>');
    expect(receiver(xml)).toMatchObject({ SalarioBaseCotApor: '524.66', SalarioDiarioIntegrado: '524.66' });
    // The standard's order: SalarioBaseCotApor, then SalarioDiarioIntegrado.
    expect(xml).toMatch(/SalarioBaseCotApor="524\.66" SalarioDiarioIntegrado="524\.66"/);
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  }, 60_000);

  it('rounds half up at the cent, as the integrated wage: 524.6450 is 524.65, and 400.0000 is 400.00', async () => {
    expect(receiver(await stamp({ emp_sbc: '524.6450' })).SalarioBaseCotApor).toBe('524.65');
    expect(receiver(await stamp({ emp_sbc: '400.0000' })).SalarioBaseCotApor).toBe('400.00');
  });

  // MNE-001-1217 moved the figure out of the parties: it is the SBC capped at 25 UMA, read with the period's UMA.
  it('every contract 01 to 08, and none recorded, states it below the cap as the integrated wage', async () => {
    for (const contract of ['01', '02', '05', '08', null]) {
      const parties = payrollCfdiParties({ ...ROW, tipo_contrato_sat: contract });
      expect(parties.integratedWage, String(contract)).toBe('524.66');
      expect(receiver(await stamp({ tipo_contrato_sat: contract })).SalarioBaseCotApor, String(contract)).toBe('524.66');
    }
  });

  it('without the SBC the stamp is refused by MNE-001-1029\'s key alone, naming employee edit --sbc; nothing is sent', async () => {
    for (const sbc of [null, '0.0000']) {
      mockStamp.mockClear();
      const err = await refusal({ emp_sbc: sbc });
      expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.cfdi_parties_missing');
      expect(err.details).toEqual({ missing: ['payroll.cfdi.party.employee_sbc'] });
      expect(err.message).toContain('`mnemosine employee edit E-928 --sbc <amount>`');
      expect(mockStamp).not.toHaveBeenCalled();
    }
  });

  it('the refusal names both attributes the SBC fills, en then es', async () => {
    const err = await refusal({ emp_sbc: null });
    expect(err.message).toContain('(SalarioBaseCotApor and SalarioDiarioIntegrado, the SBC the IMSS quotas are computed on,');
    expect(err.localized('es')).toContain('(SalarioBaseCotApor y SalarioDiarioIntegrado, el SBC con el que se calculan las cuotas del IMSS,');
  });

  it('a contract 09 or above (asimilados, the guide\'s exception) states none, recorded or not, and passes both schemas', async () => {
    for (const sbc of ['400.0000', null]) {
      const xml = await stamp({
        emp_sbc: sbc, tipo_contrato_sat: '09', tipo_regimen_sat: '09', emp_nss: null, riesgo_puesto: null,
      });
      expect(xml).not.toContain('SalarioBaseCotApor');
      expect(payrollCfdiParties({ ...ROW, emp_sbc: sbc, tipo_contrato_sat: '09', tipo_regimen_sat: '09' }).integratedWage).toBeNull();
      expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
    }
  }, 60_000);
});
