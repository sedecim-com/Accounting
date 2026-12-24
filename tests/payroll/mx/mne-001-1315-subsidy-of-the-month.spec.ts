import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import {
  incomeOfMonth,
  laterPayDateInMonth,
  monthOnFile,
  subsidyDueInMonth,
  subsidyOverCap,
  type SubsidyMonthPayDates,
} from '../../../src/services/payroll/mx/employment-subsidy-month.js';
import { payrollDeductionsNode, subsidyRecoveryNodes } from '../../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { validateAgainstPayrollComplementXsd } from '../../../src/services/sat/cfdi40/official-xsd.js';

// MNE-001-1315 (#1776) · The month decides the employment subsidy, and its last
// paycheck takes back what was not due and gives what was missing. The figures of the
// receipt are the SAT's own, from appendix 7 of its payroll guide.

const CAP = '11492.66';
const d = (v: Decimal.Value): Decimal => new Decimal(v);
const month = (taxable: string, notWithheldIsr: string) =>
  ({ taxable: d(taxable), notWithheldIsr: d(notWithheldIsr), inCash: d(0) });

describe('the subsidy of a paycheck whose month is over the cap', () => {
  const at = (ownTaxable: string, m: ReturnType<typeof month>, last: boolean) =>
    subsidyOverCap({ ownSubsidy: '264.30', income: m.taxable.plus(ownTaxable), month: m, cap: CAP, last });

  it('the cap itself is not over it: 5,500.00 + 5,992.66 = 11,492.66 changes nothing, one cent more does', () => {
    expect(at('5992.66', month('5500', '264.30'), true)).toBeNull();
    expect(at('5992.67', month('5500', '264.30'), true)?.recovered?.total.toFixed(2)).toBe('264.30');
  });

  it('takes it back in the last paycheck of the month and causes none in any', () => {
    const last = at('6500', month('5500', '264.30'), true);
    expect([last?.income.toFixed(2), last?.subsidy.toFixed(2), last?.recovered?.total.toFixed(2)]).toEqual(['12000.00', '0.00', '264.30']);
    const before = at('6500', month('5500', '264.30'), false);
    expect([before?.subsidy.toFixed(2), before?.recovered]).toEqual(['0.00', null]);
  });

  it('gives back no more than another paycheck took in excess, and never above its own subsidy', () => {
    expect(at('5500', month('6500', '-264.30'), true)?.subsidy.toFixed(2)).toBe('264.30');
    expect(at('5500', month('6500', '-528.60'), true)?.subsidy.toFixed(2)).toBe('264.30');
    expect(at('5500', month('6500', '-100'), true)?.subsidy.toFixed(2)).toBe('100.00');
  });

  it('leaves the separation payments out of the income of the month, by their key', () => {
    const income = (key: string): string =>
      incomeOfMonth(month('5500', '0'), '6500', [{ cfdi_clave_sat: '001', taxable: d('5500') }, { cfdi_clave_sat: key, taxable: d('1000') }]).toFixed(2);
    expect(['022', '023', '025', '038', '003'].map(income)).toEqual(['11000.00', '11000.00', '11000.00', '12000.00', '12000.00']);
  });
});

describe('what a month under the cap is due', () => {
  // 2026 from February: 535.65 a month, 264.30 a fortnight, 123.34 a week.
  const figures = async (frequency: string) =>
    ({ monthly: d('535.65'), period: d(frequency === 'weekly' ? '123.34' : '264.30') });

  it('is the subsidy of each pay period, up to the monthly amount', async () => {
    expect((await subsidyDueInMonth(['quincenal', 'quincenal'], 'quincenal', figures)).toFixed(2)).toBe('528.60');
    expect((await subsidyDueInMonth(['weekly', 'weekly', 'weekly', 'weekly'], 'weekly', figures)).toFixed(2)).toBe('493.36');
    expect((await subsidyDueInMonth(['weekly', 'weekly', 'weekly', 'weekly', 'weekly'], 'weekly', figures)).toFixed(2)).toBe('535.65');
    expect((await subsidyDueInMonth(['weekly', 'weekly', 'quincenal'], 'quincenal', figures)).toFixed(2)).toBe('510.98');
    expect((await subsidyDueInMonth([], 'quincenal', figures)).toFixed(2)).toBe('0.00');
  });

  it('is known only with the month on file from its first pay date, or from the first day of the worker', () => {
    const onFile = (payDate: string, period: [string, string], firstDay: string | null, hired = '2024-01-01'): boolean =>
      monthOnFile(payDate, {
        firstDay, payDates: { left: false, open: false, latest: null, hired, period: { start: period[0], end: period[1] } },
      });
    expect(onFile('2026-07-31', ['2026-07-16', '2026-07-31'], '2026-07-01')).toBe(true);
    expect(onFile('2026-07-31', ['2026-07-16', '2026-07-31'], null)).toBe(false);
    expect(onFile('2026-07-31', ['2026-07-16', '2026-07-31'], null, '2026-07-16')).toBe(true);
    // Paid five days after it ends: the fortnight of 16 to 30 June, paid on 5 July, is July's first.
    expect(onFile('2026-07-20', ['2026-07-01', '2026-07-15'], null)).toBe(false);
    expect(onFile('2026-07-20', ['2026-07-01', '2026-07-15'], '2026-06-16')).toBe(true);
    // Without the dates of the worker and the period nothing is given.
    expect(monthOnFile('2026-07-31', { firstDay: null, payDates: { left: false, open: false, latest: null } })).toBe(false);
  });
});

describe('the last paycheck of the month', () => {
  const none: SubsidyMonthPayDates = { left: false, open: false, latest: null };
  const latest = (frequency: 'weekly' | 'quincenal', end: string, pay = end): SubsidyMonthPayDates =>
    ({ ...none, latest: { end, pay, frequency } });

  it('an open pay date later in the month, or the next one of the schedule, is a paycheck to come', () => {
    expect(laterPayDateInMonth('2026-07-15', { ...none, open: true }, 'regular')).toBe(true);
    expect(laterPayDateInMonth('2026-07-15', latest('quincenal', '2026-07-15'), 'regular')).toBe(true);
    expect(laterPayDateInMonth('2026-07-31', latest('quincenal', '2026-07-31'), 'regular')).toBe(false);
    // October 2026 has five Fridays: the fourth is not the last.
    expect(laterPayDateInMonth('2026-10-23', latest('weekly', '2026-10-23'), 'regular')).toBe(true);
    expect(laterPayDateInMonth('2026-10-30', latest('weekly', '2026-10-30'), 'regular')).toBe(false);
  });

  it('the month is the pay date\'s: a fortnight paid five days after it ends', () => {
    // 1 to 15 July is paid on the 20th; 16 to 31 July on 5 August.
    expect(laterPayDateInMonth('2026-07-20', latest('quincenal', '2026-07-15', '2026-07-20'), 'regular')).toBe(false);
    expect(laterPayDateInMonth('2026-07-05', latest('quincenal', '2026-06-30', '2026-07-05'), 'regular')).toBe(true);
  });

  it('a final run, or a worker who left within the period, has none to come', () => {
    expect(laterPayDateInMonth('2026-07-15', { ...none, open: true }, 'final')).toBe(false);
    expect(laterPayDateInMonth('2026-07-15', { ...none, open: true, left: true }, 'regular')).toBe(false);
  });
});

describe('the receipt of appendix 7 of the SAT payroll guide', () => {
  // The guide's example: 160.35 caused, 145.80 against the ISR and 14.55 in cash;
  // the second receipt has 150.00 of social security and 405.95 of ISR.
  const nodes = subsidyRecoveryNodes({ subsidy: '-160.35', cashTakenBack: '14.55', regime: '02', employee: 'E1' })!;
  const deductions = payrollDeductionsNode({
    socialSecurity: '150.00', housingCredit: '0', isrRetained: '405.95', subsidyRecovery: nodes.deductions, stored: [],
  });

  it('states the guide\'s nodes and totals: 876.65 of deductions, 551.75 of ISR and 160.35 of other payments', () => {
    const of = (xml: string, node: string): string[] =>
      [...xml.matchAll(new RegExp(`Tipo${node}="(\\d+)"[^>]* Importe="([0-9.]+)"`, 'g'))].map((m) => `${m[1]} ${m[2]}`);
    expect(of(deductions.xml, 'Deduccion')).toEqual(['001 150.00', '002 405.95', '002 145.80', '107 160.35', '071 14.55']);
    expect(of(nodes.otherPayments.xml, 'OtroPago')).toEqual(['007 145.80', '008 14.55']);
    expect(deductions.total.toFixed(2)).toBe('876.65');
    expect(deductions.xml).toContain('TotalOtrasDeducciones="324.90" TotalImpuestosRetenidos="551.75"');
    expect(nodes.otherPayments.total).toBe('160.35');
    // 4,900.00 + 160.35 - 876.65: the guide's net.
    expect(d('4900').plus(nodes.otherPayments.total).minus(deductions.total).toFixed(2)).toBe('4183.70');
  });

  it('passes the SAT nomina12.xsd', () => {
    const verdict = validateAgainstPayrollComplementXsd(
      `<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" Version="1.2" TipoNomina="O"
  FechaPago="2026-03-31" FechaInicialPago="2026-03-16" FechaFinalPago="2026-03-31" NumDiasPagados="16"
  TotalDeducciones="876.65" TotalOtrosPagos="160.35">
  <nomina12:Receptor Curp="AAAA800101HDFBBB09" TipoContrato="01" TipoRegimen="02"
    NumEmpleado="E1" PeriodicidadPago="04" ClaveEntFed="MEX"/>
  ${deductions.xml}${nodes.otherPayments.xml}</nomina12:Nomina>`
    );
    expect(verdict.errors).toEqual([]);
  });

  it('with no cash it states no 071 and no 008; with nothing taken back there is no such node; outside regime 02 it is refused', () => {
    const sinceMay2024 = subsidyRecoveryNodes({ subsidy: '-264.30', cashTakenBack: '0', regime: '02', employee: 'E1' })!;
    expect(sinceMay2024.otherPayments.xml).toContain('TipoOtroPago="007"');
    expect(sinceMay2024.otherPayments.xml).not.toContain('TipoOtroPago="008"');
    expect(subsidyRecoveryNodes({ subsidy: '264.30', cashTakenBack: '0', regime: '02', employee: 'E1' })).toBeNull();
    expect(() => subsidyRecoveryNodes({ subsidy: '-264.30', cashTakenBack: '0', regime: '09', employee: 'E1' })).toThrow(/E1.*264\.30.*NOM106/);
  });
});
