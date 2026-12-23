import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

// ============================================================
// MNE-001-1258 (#1340) · A DISABILITY LEAVE, FROM THE PAY RUN'S INPUT TO THE
// RECEIPT AND THE IMSS QUOTAS
//
// Perception 014 and deduction 006 were refused at the stamp: the standard of
// the complement asks for the Incapacidades node with them, and nobody could
// record the days and the type. The line of the run states them now.
//
// Sources, all read on 2026-12-23 and quoted in src/ai/docs/payroll.md: the
// SAT's error matrix rev. C (NOM86, NOM87, NOM94, NOM95, NOM104), its filling
// guide (questions 10 and 16) and LSS art. 31 fr. IV: during a leave the IMSS
// certified only the retirement branch is due.
//
// THE QUOTAS, WORKED BY HAND. SBC 330.00, 1 to 15 December 2026, UMA 117.31,
// risk premium 0.54355 %, and a certified leave from the 4th to the 8th: five
// days, so ten days are charged in every branch but retirement.
//   Worker, 2.375 % of 330.00 × 10 = 3 300.00                 78.375  →  78.38
//   Employer:
//     fixed quota            20.40 % × 117.31 × 10           239.3124
//     cash benefits           0.700 % × 3 300.00              23.1000
//     pensioners' care        1.050 %                         34.6500
//     disability and life     1.750 %                         57.7500
//     day care                1.000 %                         33.0000
//     work risk               0.54355 %                       17.93715
//     severance and old age   6.026 %                        198.8580
//     retirement              2.000 % × 330.00 × 15           99.0000
//                                                            703.60755 → 703.61
// With no leave the same fortnight is 117.56 and 1 005.91 (MNE-001-658).
//
// A WEEK ACROSS TWO MONTHS, 26 November to 2 December, on leave from the 27th
// to the 30th: one day is charged in November and two in December. A day costs
// the employer 60.460755 without retirement, and 6.60 of retirement.
//     November  1 × 60.460755 + 5 × 6.60 =  93.460755
//     December  2 × 60.460755 + 2 × 6.60 = 134.121510
//                                          227.582265 → 227.58
// Split by those weights: 93.46 and 134.12 (by calendar days it was 162.56
// and 65.02).
//
// Test data: the SAT's published test RFCs and a synthetic CURP, NSS and
// registration, as in MNE-001-928's spec.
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
  getTaxParameters: vi.fn(async () => FIGURES_2026),
}));
import { generateAndStampCfdiNomina } from '../../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { MexicoImssEmployeeCalculator, MexicoImssEmployerCalculator } from '../../../src/services/payroll/mx/imss-calculator.js';
import {
  DISABILITY_TYPE_KEYS,
  disabilityLeavesOf,
  imssShareInMonth,
  leaveNotices,
  quotaFreeDates,
} from '../../../src/services/payroll/mx/disability-leave.js';
import { validateAgainstPayrollComplementXsd } from '../../../src/services/sat/cfdi40/official-xsd.js';
import { validateUnsealedCfdi } from '../../../src/services/sat/cfdi40/income-cfdi.js';
import { parseEmployeeInputs, payRunWarningText } from '../../../src/cli/pay-run-command.js';
import { query } from '../../../src/database/connection.js';
import { pacRouter } from '../../../src/services/integrations/mexico/pac/pac-router.js';
import { ValidationError } from '../../../src/utils/errors.js';

const mockQuery = query as unknown as Mock;
const mockStamp = pacRouter.stamp as unknown as Mock;

const FIGURES_2026 = {
  uma_daily: 117.31,
  salario_minimo_general_diario: 315.04,
  salario_minimo_frontera_diario: 440.87,
  imss_employee: {
    enfermedades_maternidad: 0.004, prestaciones_dinero: 0.0025, gastos_medicos_pensionados: 0.00375,
    invalidez_vida: 0.00625, cesantia_vejez: 0.01125,
  },
  imss_employer: {
    enfermedades_maternidad_fija: 0.204, enfermedades_maternidad_excedente: 0.011, prestaciones_dinero: 0.007,
    gastos_medicos_pensionados: 0.0105, invalidez_vida: 0.0175, guarderias: 0.01, retiro: 0.02,
  },
};

const PAYROLL_CATALOGUE_XSD = path.resolve(__dirname, '../../../src/services/sat/cfdi40/xsd/cfd/catalogos/Nomina/catNomina.xsd');

/** A fortnight with no ISR and no IMSS, as in MNE-001-931's spec; each case sets the gross to the sum of its lines. */
const ROW = {
  cfdi_uuid: null, cfdi_status: null, cfdi_stamped_at: null, paycheck_id: 'pc-1', tenant_id: 't-1',
  gross_earnings: '6000.00', net_pay: '6000.00', isr_withheld: '0.00', subsidio_empleo: '0.00',
  subsidio_entregado_efectivo: '0.0000', imss_employee: '0.00', infonavit_withheld: '0.00',
  period_start: '2026-11-16', period_end: '2026-11-30', pay_date: '2026-11-30', tax_year: 2026,
  emp_first: 'INGRID', emp_middle: null, emp_last: 'XODAR', emp_second_last: 'JIMENEZ',
  emp_rfc: 'XOJI740919U48', emp_curp: 'XOJI740919MQTDMN01', emp_nss: '12345678901', emp_number: 'E-1258',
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
  disability_type?: string | null; disability_from?: string | null; disability_imss_certified?: boolean | null;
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
  const net = (Number(gross) - (deductions as { amount: string }[]).reduce((s, d) => s + Number(d.amount), 0)).toFixed(2);
  mockQuery.mockImplementation(async (sql: string) => {
    if (/FROM paychecks p/.test(sql)) return { rows: [{ ...ROW, gross_earnings: gross, net_pay: net }] };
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

/** A leave of 3 days paid by the employer: 400.00 a day, exempt whole. */
const LEAVE_PAID = line('social_welfare', '1200.00', '1200.00', {
  cfdi_clave_sat: '014', days: 3, disability_type: '02', disability_from: '2026-11-18', disability_imss_certified: true,
});
const discount = (more: Record<string, unknown> = {}) => ({
  cfdi_clave_sat: '006', amount: '800.00', description: null, deduction_type: 'disability_leave',
  days: 2, disability_type: '01', ...more,
});

describe('MNE-001-1258 · the receipt writes the Incapacidades node', () => {
  it('ACCEPTANCE: a paycheck with overtime and a leave carries both nodes with their keys and passes both schemas', async () => {
    const xml = await stamp([SALARY, OVERTIME, LEAVE_PAID]);
    expect(all(xml, 'nomina12:HorasExtra')).toEqual([{ Dias: '2', TipoHoras: '01', HorasExtra: '6', ImportePagado: '750.00' }]);
    expect(all(xml, 'nomina12:Incapacidad')).toEqual([{ DiasIncapacidad: '3', TipoIncapacidad: '02', ImporteMonetario: '1200.00' }]);
    const perception = all(xml, 'nomina12:Percepcion').find((p) => p.TipoPercepcion === '014');
    expect(perception).toMatchObject({ ImporteGravado: '0.00', ImporteExento: '1200.00' });
    expect(xml.indexOf('<nomina12:Incapacidades>')).toBeGreaterThan(xml.indexOf('</nomina12:Percepciones>'));
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('NOM95: deduction 006 is the sum of its leaves, and the node goes after the deductions', async () => {
    const xml = await stamp([SALARY], [discount(), discount({ amount: '400.00', days: 1, disability_type: '02' })]);
    expect(all(xml, 'nomina12:Deduccion')).toEqual([expect.objectContaining({ TipoDeduccion: '006', Importe: '1200.00' })]);
    expect(all(xml, 'nomina12:Incapacidad')).toEqual([
      { DiasIncapacidad: '2', TipoIncapacidad: '01', ImporteMonetario: '800.00' },
      { DiasIncapacidad: '1', TipoIncapacidad: '02', ImporteMonetario: '400.00' },
    ]);
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('NOM87: two leaves paid by the employer are one perception 014, whose taxed and exempt parts add up to both', async () => {
    const second = line('social_welfare', '400.00', '100.00', {
      cfdi_clave_sat: '014', days: 1, disability_type: '01', disability_from: '2026-11-25', disability_imss_certified: true,
    });
    const xml = await stamp([SALARY, LEAVE_PAID, second]);
    const perceptions = all(xml, 'nomina12:Percepcion').filter((p) => p.TipoPercepcion === '014');
    expect(perceptions).toHaveLength(1);
    expect(perceptions[0]).toMatchObject({ ImporteGravado: '300.00', ImporteExento: '1300.00' });
    expect(all(xml, 'nomina12:Incapacidad').map((i) => i.ImporteMonetario)).toEqual(['1200.00', '400.00']);
    expect(bothSchemas(xml)).toEqual({ voucher: [], complement: [] });
  });

  it('a receipt with no leave carries no node', async () => {
    expect(await stamp([SALARY, OVERTIME])).not.toContain('Incapacidad');
  });

  it('a line written before the leave data existed is refused by key, en then es', async () => {
    const err = await refusal([SALARY, line('social_welfare', '500.00', '500.00', { cfdi_clave_sat: '014' })]);
    expect(err.details).toEqual({ refused: ['payroll.cfdi.line.leave_not_recorded'] });
    expect(err.message).toContain('the perception of type social_welfare carries the key 014');
    expect(err.localized('es')).toContain('la percepción de tipo social_welfare lleva la clave 014');
    const other = await refusal([SALARY], [discount({ days: null, disability_type: null })]);
    expect(other.details).toEqual({ refused: ['payroll.cfdi.line.leave_not_recorded'] });
  });

  it('014 and 006 on one receipt are refused: the SAT asks for two (filling guide, question 16)', async () => {
    const err = await refusal([SALARY, LEAVE_PAID], [discount()]);
    expect(err.details).toEqual({ refused: ['payroll.leave.two_keys'] });
  });
});

const PERIOD = { start: '2026-12-01', end: '2026-12-15' };
const paid = (more: Record<string, unknown> = {}) => ({
  earning_type: 'social_welfare', amount: 1650, cfdi_clave_sat: '014',
  days: 5, disability_type: '02', disability_from: '2026-12-04', disability_imss_certified: true, ...more,
});
const taken = (more: Record<string, unknown> = {}) => ({
  deduction_type: 'disability_leave', is_pre_tax: false, amount: 1650, cfdi_clave_sat: '006',
  days: 5, disability_type: '02', disability_from: '2026-12-04', disability_imss_certified: true, ...more,
});
const leavesOf = (earnings: unknown[], deductions: unknown[] = []) =>
  disabilityLeavesOf('E-1258', earnings as never, deductions as never, PERIOD);

function keysRefused(earnings: unknown[], deductions: unknown[] = []): unknown {
  try {
    leavesOf(earnings, deductions);
  } catch (e) {
    expect(e).toBeInstanceOf(ValidationError);
    const err = e as ValidationError;
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.disability_leave_refused');
    expect(err.localized('es')).not.toBe(err.message);
    return err.details?.refused;
  }
  return null;
}

describe('MNE-001-1258 · the line of the run states the leave', () => {
  it("the types are the XSD's c_TipoIncapacidad", () => {
    const xsd = fs.readFileSync(PAYROLL_CATALOGUE_XSD, 'utf8');
    const block = /<xs:simpleType name="c_TipoIncapacidad">([\s\S]*?)<\/xs:simpleType>/.exec(xsd)![1];
    expect([...block.matchAll(/value="(\d+)"/g)].map((m) => m[1])).toEqual([...DISABILITY_TYPE_KEYS]);
  });

  it('a whole leave is read from either key', () => {
    const read = { type: '02', from: '2026-12-04', to: '2026-12-08', days: 5, certified: true, amount: '1650.00' };
    expect(leavesOf([paid()])).toEqual([{ key: '014', ...read }]);
    expect(leavesOf([], [taken()])).toEqual([{ key: '006', ...read }]);
    expect(leavesOf([{ earning_type: 'salary', amount: 4950 }])).toEqual([]);
  });

  it.each([
    ['no days', { days: undefined }, 'payroll.leave.days'],
    ['days that are not whole', { days: 1.5 }, 'payroll.leave.days'],
    ['no type', { disability_type: undefined }, 'payroll.leave.type'],
    ['a type outside the catalogue', { disability_type: '05' }, 'payroll.leave.type'],
    ['no first day', { disability_from: undefined }, 'payroll.leave.from'],
    ['a first day that does not exist', { disability_from: '2026-02-30' }, 'payroll.leave.from'],
    ['a leave that ends after the period', { days: 13 }, 'payroll.leave.outside_period'],
    ['a leave that begins before it', { disability_from: '2026-11-30' }, 'payroll.leave.outside_period'],
    ['nobody says whether the IMSS certified it', { disability_imss_certified: undefined }, 'payroll.leave.certified'],
    ['an amount of zero (NOM96)', { amount: 0 }, 'payroll.leave.amount'],
  ])('refused by key: %s', (_case, more, key) => {
    expect(keysRefused([paid(more)])).toEqual([key]);
    expect(keysRefused([], [taken(more)])).toEqual([key]);
  });

  it('every missing datum of a line is named at once', () => {
    expect(keysRefused([{ earning_type: 'social_welfare', amount: 1650, cfdi_clave_sat: '014' }])).toEqual([
      'payroll.leave.days', 'payroll.leave.type', 'payroll.leave.from', 'payroll.leave.certified',
    ]);
  });

  it('two leaves that share a day, leave data on another line, and 014 with 006 are refused', () => {
    expect(keysRefused([paid(), paid({ disability_from: '2026-12-08', days: 2 })])).toEqual(['payroll.leave.overlap']);
    expect(keysRefused([paid({ cfdi_clave_sat: '001' })])).toEqual(['payroll.leave.wrong_line']);
    expect(keysRefused([], [taken({ is_employer_contribution: true })])).toEqual(['payroll.leave.wrong_line']);
    expect(keysRefused([paid()], [taken({ disability_from: '2026-12-10' })])).toEqual(['payroll.leave.two_keys']);
  });

  it('the file of pay-run calculate takes the data on both kinds of line, and refuses a type that is not text', () => {
    const file = (over: Record<string, unknown>) => JSON.stringify([
      { employee_id: '3f0c2a1e-5b7d-4c89-a1e2-6d4f8b9c0a17', earnings: [paid(over)], deductions: [taken(over)] },
    ]);
    expect(parseEmployeeInputs(file({}), 'f.json')[0].earnings[0]).toMatchObject({ disability_type: '02', disability_from: '2026-12-04' });
    expect(() => parseEmployeeInputs(file({ disability_type: 2 }), 'f.json')).toThrow(/disability_type/);
    expect(() => parseEmployeeInputs(file({ disability_imss_certified: 'yes' }), 'f.json')).toThrow(/disability_imss_certified/);
  });
});

describe('MNE-001-1258 · which days leave the quotas, and what the run says of the rest', () => {
  it('a leave the IMSS certified, of type 01, 02 or 03, takes its days out (LSS art. 31 fr. IV)', () => {
    for (const disability_type of ['01', '02', '03']) {
      const leaves = leavesOf([paid({ disability_type })]);
      expect(quotaFreeDates(leaves)).toEqual(['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08']);
      expect(leaveNotices('E-1258', leaves)).toEqual([]);
    }
  });

  it('one the IMSS did not certify, and a licence for a child (type 04), keep every day and are named with their days', () => {
    const own = leavesOf([paid({ disability_imss_certified: false })]);
    expect(quotaFreeDates(own)).toEqual([]);
    expect(leaveNotices('E-1258', own)).toEqual([expect.objectContaining({ reason: 'not_certified', from: '2026-12-04', to: '2026-12-08', days: 5 })]);
    const licence = leavesOf([paid({ disability_type: '04' })]);
    expect(quotaFreeDates(licence)).toEqual([]);
    const [notice] = leaveNotices('E-1258', licence);
    expect(notice).toMatchObject({ reason: 'child_care_licence' });
    expect(payRunWarningText(notice)).toMatch(/E-1258.*2026-12-04.*2026-12-08/s);
  });

  it('a discount says that the ISR base does not take it off', () => {
    const leaves = leavesOf([], [taken()]);
    expect(leaveNotices('E-1258', leaves)).toEqual([expect.objectContaining({ reason: 'discount_in_the_isr_base', amount: '1650.00' })]);
  });
});

const CLASS_I = {
  registration: 'B5510768100',
  windows: [{ seq: 1, kind: 'class_mean' as const, riskClass: 1, premiumPercent: '0.54355', from: '2026-03-01', to: '2027-02-28', source: 'synthetic' }],
};
const quotaInput = (start: string, end: string, leave: string[]) => ({
  pay_frequency: 'quincenal' as const, tax_year: 2026, taxable_wages: 0, period_start: start, period_end: end, sbc_daily: 330,
  imss_quota_rounding: 'total_to_the_cent' as const, imss_old_age_band_edge: 'above_upper_edge' as const,
  imss_minimum_wage_area: { zone: 'general' as const, rule: 'employer_registration_area' as const, declared: true },
  imss_risk_premiums: CLASS_I, imss_quota_free_dates: leave,
});

describe('MNE-001-1258 · LSS art. 31 fr. IV: only retirement is due on a certified day', () => {
  beforeEach(() => {
    mockQuery.mockImplementation(async (sql: string, args: unknown[]) => {
      if (!sql.includes('FROM legal_parameters')) throw new Error(`unexpected query: ${sql}`);
      if (sql.includes('MIN(effective_from)')) return { rows: [{ effectiveFrom: '2023-01-01' }] };
      const key = String(args[1]);
      return { rows: [{ key, value: '0.06026', unit: 'rate', effectiveFrom: '2026-01-01', sourceUrl: 'dof' }] };
    });
  });

  it('ACCEPTANCE: 5 certified days of 15 charge 78.38 and 703.61, as worked by hand', async () => {
    const input = quotaInput('2026-12-01', '2026-12-15', quotaFreeDates(leavesOf([paid()])));
    const ee = await new MexicoImssEmployeeCalculator().calculate(input);
    const er = await new MexicoImssEmployerCalculator().calculate(input);
    expect(ee.tax_amount).toBe(78.38);
    expect(ee.taxable_wages_used).toBe(3300);
    expect(er.tax_amount).toBe(703.61);
    expect(er.breakdown).toMatchObject({ retiro: 99, em_fija: 239.3124, cesantia_vejez: 198.858, riesgo_trabajo: 17.93715 });
    // Retirement and INFONAVIT are charged on the fifteen days.
    expect(er.taxable_wages_used).toBe(4950);
    expect(er.notes).toMatch(/5 days of a leave the IMSS certified/);
  });

  it('with no leave the figures are the ones they were, and nothing is said', async () => {
    const er = await new MexicoImssEmployerCalculator().calculate(quotaInput('2026-12-01', '2026-12-15', []));
    expect(er.tax_amount).toBe(1005.91);
    expect(er.notes).not.toMatch(/leave/);
    expect(er.quota_months).toBeUndefined();
  });

  it('a fortnight whole on leave charges the worker nothing and the employer the retirement: 99.00', async () => {
    const whole = quotaFreeDates(leavesOf([paid({ disability_from: '2026-12-01', days: 15 })]));
    expect((await new MexicoImssEmployeeCalculator().calculate(quotaInput('2026-12-01', '2026-12-15', whole))).tax_amount).toBe(0);
    expect((await new MexicoImssEmployerCalculator().calculate(quotaInput('2026-12-01', '2026-12-15', whole))).tax_amount).toBe(99);
  });

  it('a week across two months gives each month what its own days owe', async () => {
    const er = await new MexicoImssEmployerCalculator().calculate(
      quotaInput('2026-11-26', '2026-12-02', ['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30'])
    );
    expect(er.tax_amount).toBe(227.58);
    expect(er.quota_months).toEqual([
      { month: '2026-11', days: 1, amount: '93.460755' },
      { month: '2026-12', days: 2, amount: '134.12151' },
    ]);
    const detail = { own_dates: [], months: er.quota_months!.map((m) => ({ month: m.month, days: m.days, employee: '0', employer: m.amount })) };
    expect(imssShareInMonth(detail, 'employer', '227.58', '2026-11')!.toFixed(2)).toBe('93.46');
    expect(imssShareInMonth(detail, 'employer', '227.58', '2026-12')!.toFixed(2)).toBe('134.12');
    expect(imssShareInMonth(null, 'employer', '227.58', '2026-12')).toBeNull();
  });
});
