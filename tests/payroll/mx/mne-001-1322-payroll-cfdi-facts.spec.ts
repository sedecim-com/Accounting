import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// ============================================================
// MNE-001-1322 (#1526) · THE PAYROLL CFDI ASKS FOR THE DATUM THAT IS MISSING
//
// Three data were supposed: a deduction with no key went as 004, a worker with
// no contract as 01 and one with no regime as 02. Two things went against the
// SAT's filling guide (last change 16 Jan 2026, quoted in
// src/ai/docs/payroll.md): a contract 09 or above stated the start of a labour
// relationship it does not have, and an extraordinary run stated the days of
// its period instead of the days its payment covers, or 1.
//
// Synthetic data; the PAC is a mock and nothing is ever sent.
// ============================================================

vi.mock('../../../src/database/connection.js', () => {
  const query = vi.fn();
  return { query, withTransaction: (fn: (tx: unknown) => unknown) => fn({ query, on: vi.fn(), off: vi.fn() }) };
});
vi.mock('../../../src/services/integrations/mexico/pac/pac-router.js', () => ({
  pacRouter: { stamp: vi.fn() },
}));
vi.mock('../../../src/services/payroll/tax-engine/tax-tables.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/payroll/tax-engine/tax-tables.js')>()),
  getTaxParameters: vi.fn(async () => ({ uma_daily: 117.31 })),
}));

import { generateAndStampCfdiNomina } from '../../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { checkEarningDays } from '../../../src/services/payroll/common/paycheck-service.js';
import { validateAgainstPayrollComplementXsd } from '../../../src/services/sat/cfdi40/official-xsd.js';
import { validateUnsealedCfdi } from '../../../src/services/sat/cfdi40/income-cfdi.js';
import { query } from '../../../src/database/connection.js';
import { pacRouter } from '../../../src/services/integrations/mexico/pac/pac-router.js';
import { ConflictError, ValidationError } from '../../../src/utils/errors.js';
import { parseEmployeeInputs, payRunWarningText } from '../../../src/cli/pay-run-command.js';
import { resetLanguage, setLanguage } from '../../../src/i18n/index.js';

const mockQuery = query as unknown as Mock;
const mockStamp = pacRouter.stamp as unknown as Mock;

/** A fortnight of 6,000.00 with 100.00 of a deduction: 6,000.00 − 450.00 of ISR − 150.00 of IMSS − 100.00 = 5,300.00. */
const ROW = {
  cfdi_uuid: null, cfdi_status: null, cfdi_stamped_at: null, paycheck_id: 'pc-1', tenant_id: 't-1',
  gross_earnings: '6000.00', net_pay: '5300.00', isr_withheld: '450.00', subsidio_empleo: '0.00',
  subsidio_entregado_efectivo: '0.0000', imss_employee: '150.00', infonavit_withheld: '0.00',
  period_start: '2026-11-16', period_end: '2026-11-30', pay_date: '2026-11-30', tax_year: 2026,
  emp_first: 'INGRID', emp_middle: null, emp_last: 'XODAR', emp_second_last: 'JIMENEZ',
  emp_rfc: 'XOJI740919U48', emp_curp: 'XOJI740919MQTDMN01', emp_nss: '12345678901', emp_number: 'E-1322',
  emp_sbc: '400.0000',
  tipo_regimen_sat: '02', tipo_contrato_sat: '01', tipo_jornada_sat: '01', riesgo_puesto: '02',
  puesto: 'Auxiliar contable', hire_date: '2025-01-06', emp_postal_code: '76028', emp_work_state: 'QUE',
  entity_tax_id: 'EKU9003173C9', entity_name: 'ESCUELA KEMPER URGATE', entity_tax_regime: '601',
  entity_postal_code: '42501', entity_imss_registration: 'B5510768100', entity_curp: null,
  run_id: 'run-1', run_status: 'approved', run_type: 'regular', pay_frequency: 'quincenal',
};

type Line = Record<string, unknown>;
const line = (earning_type: string, amount: string, more: Line = {}): Line => ({
  earning_type, amount, cfdi_clave_sat: null, description: null, is_taxable_isr: true,
  isr_exempt_amount: '0.00', isr_taxable_amount: amount, hours: null, days: null, ...more,
});
const SALARY = line('salary', '6000.00');
const deduction = (key: string | null, more: Line = {}): Line => ({
  cfdi_clave_sat: key, amount: '100.00', description: 'Caja de ahorro', deduction_type: 'savings_bank', ...more,
});

async function stamp(over: Line = {}, earnings: Line[] = [SALARY], deductions: Line[] = [deduction('018')]): Promise<string> {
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

/** The one refusal: nothing reached the PAC and nothing was written. */
async function refusal(over: Line = {}, earnings?: Line[], deductions?: Line[]): Promise<ValidationError> {
  const err = await stamp(over, earnings, deductions).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ValidationError);
  expect(mockStamp).not.toHaveBeenCalled();
  expect(mockQuery.mock.calls.some(([sql]) => /UPDATE paychecks/.test(String(sql)))).toBe(false);
  return err as ValidationError;
}

function bothSchemas(xml: string): { voucher: string[]; complement: string[] } {
  const voucher = xml.replace(/\s*<cfdi:Complemento>[\s\S]*<\/cfdi:Complemento>/, '');
  const complement = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml)![0]
    .replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ');
  return { voucher: validateUnsealedCfdi(voucher).errors, complement: validateAgainstPayrollComplementXsd(complement).errors };
}
const VALID = { voucher: [], complement: [] };

/** The attributes of the first `<node ...>`. */
function attrs(xml: string, node: string): Record<string, string> {
  const m = new RegExp(`<${node}\\b([^>]*)>`).exec(xml)!;
  return Object.fromEntries([...m[1].matchAll(/([\wü]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
}

beforeEach(() => {
  mockQuery.mockReset();
  mockStamp.mockReset();
  mockStamp.mockResolvedValue({
    uuid: 'uuid-1', provider_used: 'prueba', fecha_timbrado: '2026-11-30T10:00:00', no_certificado_sat: '0', simulado: true,
  });
});
afterEach(() => resetLanguage());

const CONTRACT = 'payroll.cfdi.party.employee_sat_contract';
const REGIME = 'payroll.cfdi.party.employee_sat_regime';
const NO_KEY = 'payroll.cfdi.deduction.no_key';

describe('MNE-001-1322 · the contract and the regime are asked for', () => {
  it.each([
    [{ tipo_contrato_sat: null }, [CONTRACT]],
    [{ tipo_contrato_sat: '  ' }, [CONTRACT]],
    [{ tipo_regimen_sat: null }, [REGIME]],
    [{ tipo_contrato_sat: null, tipo_regimen_sat: null }, [CONTRACT, REGIME]],
    [{ tipo_contrato_sat: 'XX', tipo_regimen_sat: null }, [CONTRACT, REGIME]],
  ])('%o is refused and named', async (over, items) => {
    const err = await refusal(over);
    expect(err.details).toEqual({ missing: items });
    expect(err.message).toContain('E-1322');
    if (items.includes(CONTRACT)) expect(err.message).toContain('mnemosine employee edit E-1322 --sat-contract <key>');
    if (items.includes(REGIME)) expect(err.message).toContain('mnemosine employee edit E-1322 --sat-regime <key>');
  });

  it('a key outside the catalogue is shown as recorded', async () => {
    const err = await refusal({ tipo_contrato_sat: '1' });
    expect(err.message).toContain('recorded as "1", which is not a key of c_TipoContrato, set with');
    expect(err.localized('es')).toContain('registrado como «1», que no es una clave del catálogo del SAT, que se fija con');
  });

  it('ACCEPTANCE: with no contract, the rest of what a wage earner lacks is named at once', async () => {
    const err = await refusal({
      tipo_contrato_sat: null, emp_nss: null, riesgo_puesto: null, emp_sbc: null, emp_postal_code: null, entity_imss_registration: null,
    });
    expect((err.details as { missing: string[] }).missing).toEqual([
      'payroll.entity.imss_registration_missing', 'payroll.cfdi.party.employee_postal_code',
      'payroll.cfdi.party.employee_nss', 'payroll.cfdi.party.employee_risk_class', 'payroll.cfdi.party.employee_sbc', CONTRACT,
    ]);
  });

  it('with no contract and the regime of an asimilado, what only a wage earner states is not asked for', async () => {
    const err = await refusal({
      tipo_contrato_sat: null, tipo_regimen_sat: '09', emp_nss: null, riesgo_puesto: null, emp_sbc: null, entity_imss_registration: null,
    });
    expect(err.details).toEqual({ missing: [CONTRACT] });
  });
});

describe('MNE-001-1322 · a deduction states its key', () => {
  it.each([[null], [''], ['  ']])('ACCEPTANCE: with the key %o it is refused, naming the concept', async (key) => {
    const err = await refusal({}, [SALARY], [deduction(key)]);
    expect(err.details).toEqual({ refused: [NO_KEY] });
    expect(err.message).toContain('savings_bank');
    expect(err.message).toContain('Caja de ahorro');
    expect(err.message).toContain('E-1322');
    expect(err.localized('es')).toContain('Caja de ahorro');
  });

  it('a key the catalogue does not have is refused too', async () => {
    const err = await refusal({}, [SALARY], [deduction('999')]);
    expect(err.details).toEqual({ refused: ['payroll.cfdi.deduction.key_not_in_catalogue'] });
    expect(err.message).toContain('999');
  });

  it('004 is written when the employer chose it, and a deduction of 0.00 writes no node and needs no key', async () => {
    const xml = await stamp({}, [SALARY], [deduction('004'), deduction(null, { amount: '0.00', deduction_type: 'loan' })]);
    expect([...xml.matchAll(/TipoDeduccion="(\d+)"/g)].map((m) => m[1])).toEqual(['001', '002', '004']);
    expect(bothSchemas(xml)).toEqual(VALID);
  });

  it('the keys are the ones the vendored schema enumerates', async () => {
    const { DEDUCTION_TYPE_KEYS } = await import('../../../src/services/payroll/mx/deduction-key.js');
    const xsd = fs.readFileSync(path.join(__dirname, '../../../src/services/sat/cfdi40/xsd/cfd/catalogos/Nomina/catNomina.xsd'), 'utf8');
    const start = xsd.indexOf('name="c_TipoDeduccion"');
    const keys = [...xsd.slice(start, xsd.indexOf('</xs:simpleType>', start)).matchAll(/enumeration value="([^"]+)"/g)].map((m) => m[1]);
    expect(keys.length).toBeGreaterThan(100);
    expect([...DEDUCTION_TYPE_KEYS]).toEqual(keys);
  });
});

describe('MNE-001-1322 · one refusal', () => {
  it('ACCEPTANCE: a datum of the worker, a perception and a deduction are named together, in both languages', async () => {
    const err = await refusal({ tipo_contrato_sat: null, emp_curp: null }, [SALARY, line('bonus', '500.00')], [deduction(null)]);
    expect(err.details).toEqual({
      missing: ['payroll.cfdi.party.employee_curp', CONTRACT],
      refused: ['payroll.cfdi.perception.no_key', NO_KEY],
    });
    for (const text of [err.localized('en'), err.localized('es')]) {
      for (const named of ['pc-1', 'E-1322', 'TipoContrato', '"curp"', 'bonus', 'savings_bank']) expect(text).toContain(named);
    }
  });

  it('a paycheck already stamped is answered as stamped, whatever its worker lacks today', async () => {
    const err = await stamp({ cfdi_status: 'stamped', cfdi_uuid: 'u-0', tipo_contrato_sat: null }, [SALARY], [deduction(null)])
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(mockStamp).not.toHaveBeenCalled();
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
});

describe('MNE-001-1322 · a contract 09 or above states no labour relationship', () => {
  const FIVE = ['NumSeguridadSocial', 'FechaInicioRelLaboral', 'Antigüedad', 'RiesgoPuesto', 'SalarioDiarioIntegrado'];

  it.each([['09', '09'], ['10', '12'], ['99', '99']])(
    'ACCEPTANCE: contract %s carries none of the five, though they are recorded, and both schemas take it',
    async (contract, regime) => {
      const xml = await stamp({ tipo_contrato_sat: contract, tipo_regimen_sat: regime });
      const receiver = attrs(xml, 'nomina12:Receptor');
      for (const name of [...FIVE, 'SalarioBaseCotApor', 'TipoJornada']) expect(receiver).not.toHaveProperty(name);
      expect(receiver).toMatchObject({ TipoContrato: contract, TipoRegimen: regime, NumEmpleado: 'E-1322' });
      expect(bothSchemas(xml)).toEqual(VALID);
    }
  );

  it('what it does not state is not judged: a malformed NSS and a start date after the period do not stop it', async () => {
    const xml = await stamp({ tipo_contrato_sat: '09', tipo_regimen_sat: '09', emp_nss: '123', riesgo_puesto: '9', hire_date: '2026-12-01' });
    expect(bothSchemas(xml)).toEqual(VALID);
  });

  it('a contract 01 states the five', async () => {
    const xml = await stamp();
    expect(attrs(xml, 'nomina12:Receptor')).toMatchObject({
      NumSeguridadSocial: '12345678901', FechaInicioRelLaboral: '2025-01-06', RiesgoPuesto: '2', SalarioDiarioIntegrado: '400.00', TipoJornada: '01',
    });
    expect(xml).toContain(' Antigüedad="P99W"');
    expect(bothSchemas(xml)).toEqual(VALID);
  });

  it('a working day nobody recorded is left out, not written as daytime', async () => {
    const xml = await stamp({ tipo_jornada_sat: null });
    expect(attrs(xml, 'nomina12:Receptor')).not.toHaveProperty('TipoJornada');
    expect(bothSchemas(xml)).toEqual(VALID);
  });
});

describe('MNE-001-1322 · NumDiasPagados of an extraordinary run', () => {
  const bonus = { run_type: 'bonus' };
  const yearEndBonus = (more: Line = {}): Line => line('aguinaldo', '6000.00', more);
  const days = async (over: Line, earnings: Line[], deductions?: Line[]): Promise<string> => {
    const xml = await stamp(over, earnings, deductions);
    expect(bothSchemas(xml)).toEqual(VALID);
    return attrs(xml, 'nomina12:Nomina').NumDiasPagados;
  };

  it('ACCEPTANCE: a year-end bonus states its days when the line does, and 1 when nobody does', async () => {
    expect(await days(bonus, [yearEndBonus({ days: 10 })])).toBe('10');
    expect(await days(bonus, [yearEndBonus()])).toBe('1');
  });

  it.each([['bonus'], ['final'], ['off_cycle']])('a %s run never states the days of its period', async (run_type) => {
    expect(await days({ run_type }, [yearEndBonus()])).toBe('1');
  });

  it('the days the calculation recorded go first, with their fraction to three decimals', async () => {
    expect(await days({ ...bonus, stated_paid_days: '5.5' }, [yearEndBonus()])).toBe('5.500');
    expect(await days({ ...bonus, stated_paid_days: '40' }, [yearEndBonus()])).toBe('40');
  });

  it('a line with no days adds none, and the days of overtime are not days paid', async () => {
    const premium = line('prima_vacacional', '500.00');
    const overtime = line('overtime', '750.00', { hours: '6.00', days: 2 });
    expect(await days(bonus, [yearEndBonus({ days: 15 }), premium])).toBe('15');
    expect(await days({ run_type: 'off_cycle' }, [overtime])).toBe('1');
    expect(await days({ run_type: 'off_cycle' }, [overtime, line('salary', '1200.00', { days: 3 })])).toBe('3');
  });

  it('a regular run keeps the days of its period, whatever its lines state', async () => {
    expect(await days({}, [SALARY, yearEndBonus({ days: 10 })])).toBe('15');
  });
});

describe('MNE-001-1322 · the days a line pays, when the run is calculated', () => {
  const check = (days: unknown, earning_type = 'aguinaldo') => () =>
    checkEarningDays([{ earning_type, amount: 6000, days } as never], 15);

  it('they may pass the days of the period and carry a fraction of three decimals', () => {
    for (const ok of [15, 30, 5.5, 0.001, 36160]) expect(check(ok)).not.toThrow();
    for (const wrong of [0, -1, 5.5555, 36161, Number.NaN, '15']) expect(check(wrong)).toThrow(ValidationError);
  });

  it('those of overtime are still whole days of the period', () => {
    for (const wrong of [16, 1.5]) expect(check(wrong, 'overtime')).toThrow(/the days on which its hours were worked/);
    for (const wrong of [16, 1.5]) expect(check(wrong, 'overtime_triple')).toThrow(ValidationError);
  });

  it('the file of `pay-run calculate` takes the fraction', () => {
    const text = JSON.stringify([
      { employee_id: '3f0c2a1e-5b7d-4c89-a1e2-6d4f8b9c0a17', earnings: [{ earning_type: 'aguinaldo', amount: 3000, days: 5.5 }] },
    ]);
    expect(parseEmployeeInputs(text, 'aguinaldo.json')[0].earnings[0].days).toBe(5.5);
  });
});

describe('MNE-001-1322 · the run says it before it is approved', () => {
  it('names the employee and the deductions, in both languages', () => {
    const notice = { reason: 'deduction_without_sat_key' as const, employee: 'E-1322', deductions: 'savings_bank, loan' };
    for (const language of ['en', 'es'] as const) {
      setLanguage(language);
      const text = payRunWarningText(notice);
      for (const named of ['E-1322', 'savings_bank, loan', 'cfdi_clave_sat', '004']) expect(text).toContain(named);
    }
  });
});
