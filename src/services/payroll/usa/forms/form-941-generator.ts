import Decimal from 'decimal.js';
import { query } from '../../../../database/connection.js';
import { legalParameterAt, LegalParameterUnavailableError, notInForce } from '../../../jurisdiction/legal-parameters.js';
import { getPolicy } from '../../../policy/policy-service.js';
import type { HallazgoNomina } from '../../mx/isn-calculator.js';
import { ficaRates, type UsFicaRates } from '../federal/fica-calculator.js';
import { usDepositScheduleOf } from '../us-deposit-schedule.js';
import { US_DEPOSIT_SCHEDULE_KEY } from '../us-employer-liability.js';
import { saveOneFiling } from './one-filing.js';

// ============================================================
// Form 941 — Employer's QUARTERLY Federal Tax Return, lines 1 to 15
// MNE-001-980 (#1084), part 1.
//
// Form 941 and its Instructions (Rev. March 2026,
// https://www.irs.gov/instructions/i941) and Pub 15 (2026) §13
// (https://www.irs.gov/pub/irs-pdf/p15.pdf), read 2026-12-02:
//  · 1 «the number of employees on your payroll for the pay period including
//    March 12, June 12, September 12, or December 12»;
//  · 2 what box 1 of the W-2 carries; 3 the federal income tax withheld;
//  · 4 checked «If no wages, tips, and other compensation on line 2 are
//    subject to social security or Medicare tax»;
//  · 5a wages subject to social security tax, «Stop … entering an
//    employee’s wages on line 5a when the employee’s taxable wages and tips
//    reach» the wage base, × 0.124; 5c all Medicare wages, × 0.029; 5d «all
//    wages … subject to Additional Medicare Tax withholding», × 0.009; 5e adds
//    column 2; 6 = 3 + 5e + 5f;
//  · 7 «adjustments for fractions of cents (due to rounding) relating to the
//    employee share of social security and Medicare taxes withheld»: Pub 15
//    multiplies the quarter's wages by 6.2 %, 1.45 % and 0.9 % and compares
//    that «employee share» with what was «actually withheld»;
//  · 10 combines 6 to 9; 12 = 10 − 11 and «can’t be less than zero»; 13 the
//    deposits for the quarter; 14 if 12 is more than 13, 15a if 13 is more than
//    12, «Never make an entry on both».
//
// Every figure comes from what the approved runs left in `paycheck_taxes`: the
// capped Social Security base and the Additional Medicare base are the ones the
// calculators used (MNE-001-978). The rates are legal_parameters' on the
// quarter's last day (MNE-001-514), refused by key without a row in force.
// This engine has no tips, third-party sick pay, Section 3121(q) notice or
// Form 8974 credit: 5b, 5f, 8, 9 and 11 are zero. No 941-X: a filed return is
// never rewritten.
//
// LINE 16 AND SCHEDULE B (part 2). The same instructions (Rev. March 2026, as
// irs-prior/i941--2026.pdf), the Schedule B instructions (Rev. June 2025,
// https://www.irs.gov/instructions/i941sb) and Pub 15 (2026) §13, read 2026-12-02:
//  · box 1, «If line 12 is less than $2,500 or line 12 on the prior quarterly
//    return was less than $2,500, and you didn’t incur a $100,000 next-day
//    deposit obligation during the current quarter»;
//    and when box 1 rests on the prior quarter, «If you meet the … exception
//    based on the prior quarter and line 12 for the current quarter is
//    $100,000 or more, you must provide a record»;
//  · box 2, the monthly depositor: the liability «in the month that corresponds
//    to the dates you paid wages»; box 3, the semiweekly one: Schedule B, «the
//    spaces that correspond to the dates you paid wages», and «If you became a
//    semiweekly schedule depositor during the quarter, you must complete
//    Schedule B for the entire quarter»; either total «must equal line 12»;
//  · Pub 15: «Don’t make any changes to your record of federal tax liability …
//    for current period adjustments. The amounts reported on the record reflect
//    the actual amounts you withheld». So a day owes the FIT and the FICA its
//    paychecks withheld, plus the employer share of its wages: that share is
//    the form's own arithmetic (5a and 5c less the employee share) on the
//    wages paid through the day, less the same through the day before, so the
//    days add up to line 12 to the cent and line 7 is never spread.
// The two thresholds come from legal_parameters on the quarter's last day
// (migration 364). The depositor is the panel's `us_federal_deposit_schedule`
// (MNE-001-979; semiweekly by default), made semiweekly by a `941_federal`
// liability that MNE-001-979 marked next_day from 1 January of last year on
// (Pub 15 §11). The prior quarter counts only through a 941 FILED here: a draft's
// figure could drop the record the IRS asks for.
// ============================================================

/** The legal_parameters keys of line 16 (docs/jurisdicciones.md §3.4). */
export const FORM_941_KEYS = {
  exception: 'form_941.de_minimis_threshold',
  record: 'form_941.de_minimis_record_threshold',
} as const;

export interface Form941Lines {
  line_1_num_employees: number;
  line_2_wages_tips: number;
  line_3_fit_withheld: number;
  line_4_no_ss_medicare: boolean;
  line_5a_ss_wages: number;
  line_5a_ss_tax: number;
  line_5b_ss_tips: number;
  line_5b_ss_tips_tax: number;
  line_5c_medicare_wages: number;
  line_5c_medicare_tax: number;
  line_5d_additional_medicare_wages: number;
  line_5d_additional_medicare_tax: number;
  line_5e_total_ss_medicare_tax: number;
  line_5f_section_3121q_tax: number;
  line_6_total_taxes_before_adjustments: number;
  line_7_fractions_of_cents: number;
  line_8_sick_pay: number;
  line_9_tips_and_group_term_life: number;
  line_10_total_taxes_after_adjustments: number;
  line_11_qualified_small_business_credit: number;
  /** Line 12: after adjustments and nonrefundable credits (the name predates line 11). */
  line_12_total_taxes_after_adjustments: number;
  line_13_total_deposits: number;
  line_14_balance_due: number;
  line_15_overpayment: number;
  /** The employer share the runs booked, and the one the form figures (5e less the employee share). */
  employer_share_booked: number;
  employer_share_on_form: number;
}

/** A day wages were paid and what it owes (Schedule B, or the month of line 16). */
export interface Form941DayLiability {
  day: string;
  liability: number;
}

/** Line 16: the box checked and, when the form asks for it, the record of the quarter's liability. */
export interface Form941Line16 {
  box: 1 | 2 | 3;
  /** The monthly depositor's liability of each month of the quarter. */
  months: [number, number, number] | null;
  /** The semiweekly depositor's Schedule B: each day wages were paid. */
  schedule_b: Form941DayLiability[] | null;
  /** The record's total, line 12; null when box 1 asks for no record. */
  total: number | null;
}

export interface Form941Data extends Form941Lines {
  line_16: Form941Line16;
  tax_year: number;
  quarter: 1 | 2 | 3 | 4;
  employer: { ein: string; name: string };
  findings: HallazgoNomina[];
  /** The one filing of the entity and quarter this call created or refreshed. */
  filing: { id: string; action: 'created' | 'refreshed' };
}

/** What the quarter's paychecks carry, as decimal strings. */
export interface Form941Inputs {
  employees: number;
  wages: string;
  fit: string;
  ss: { wages: string; employee: string; employer: string };
  medicare: { wages: string; employee: string; employer: string };
  additionalMedicare: { wages: string; employee: string };
  deposits: string;
  rates: UsFicaRates;
}

const cents = (d: Decimal.Value): Decimal => new Decimal(d).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

/** The form's employer share of these wages: 5a and 5c less the employee share (5d has none). */
function employerShare(ssWages: Decimal, medWages: Decimal, r: UsFicaRates): Decimal {
  return cents(ssWages.times(new Decimal(r.ssRateEmployee).plus(r.ssRateEmployer))).minus(cents(ssWages.times(r.ssRateEmployee)))
    .plus(cents(medWages.times(new Decimal(r.medicareRateEmployee).plus(r.medicareRateEmployer))))
    .minus(cents(medWages.times(r.medicareRateEmployee)));
}

/** The arithmetic of lines 2 to 15, to the cent, half up. */
export function form941Lines(i: Form941Inputs): Form941Lines {
  const r = i.rates;
  const ssWages = cents(i.ss.wages);
  const medWages = cents(i.medicare.wages);
  const addlWages = cents(i.additionalMedicare.wages);
  const ssTax = cents(ssWages.times(new Decimal(r.ssRateEmployee).plus(r.ssRateEmployer)));
  const medTax = cents(medWages.times(new Decimal(r.medicareRateEmployee).plus(r.medicareRateEmployer)));
  const addlTax = cents(addlWages.times(r.additionalMedicareRate));
  const line5e = ssTax.plus(medTax).plus(addlTax);
  const fit = cents(i.fit);
  const line6 = fit.plus(line5e);
  const employeeShare = cents(ssWages.times(r.ssRateEmployee)).plus(cents(medWages.times(r.medicareRateEmployee))).plus(addlTax);
  const withheld = new Decimal(i.ss.employee).plus(i.medicare.employee).plus(i.additionalMedicare.employee);
  const line7 = cents(withheld.minus(employeeShare));
  const line10 = line6.plus(line7);
  const line12 = Decimal.max(0, line10);
  const deposits = cents(i.deposits);
  const wages = cents(i.wages);
  const n = (d: Decimal): number => d.toNumber();
  return {
    line_1_num_employees: i.employees,
    line_2_wages_tips: n(wages),
    line_3_fit_withheld: n(fit),
    line_4_no_ss_medicare: wages.gt(0) && ssWages.isZero() && medWages.isZero(),
    line_5a_ss_wages: n(ssWages),
    line_5a_ss_tax: n(ssTax),
    line_5b_ss_tips: 0,
    line_5b_ss_tips_tax: 0,
    line_5c_medicare_wages: n(medWages),
    line_5c_medicare_tax: n(medTax),
    line_5d_additional_medicare_wages: n(addlWages),
    line_5d_additional_medicare_tax: n(addlTax),
    line_5e_total_ss_medicare_tax: n(line5e),
    line_5f_section_3121q_tax: 0,
    line_6_total_taxes_before_adjustments: n(line6),
    line_7_fractions_of_cents: n(line7),
    line_8_sick_pay: 0,
    line_9_tips_and_group_term_life: 0,
    line_10_total_taxes_after_adjustments: n(line10),
    line_11_qualified_small_business_credit: 0,
    line_12_total_taxes_after_adjustments: n(line12),
    line_13_total_deposits: n(deposits),
    line_14_balance_due: n(Decimal.max(0, line12.minus(deposits))),
    line_15_overpayment: n(Decimal.max(0, deposits.minus(line12))),
    employer_share_booked: n(cents(new Decimal(i.ss.employer).plus(i.medicare.employer))),
    employer_share_on_form: n(line5e.minus(employeeShare)),
  };
}

/** What the paychecks of one pay date carry, as decimal strings. */
export interface Form941Day {
  payDate: string;
  fit: string;
  ssWages: string;
  ssWithheld: string;
  medicareWages: string;
  medicareWithheld: string;
  additionalMedicareWithheld: string;
}

/**
 * The liability of each pay date, in order: what was withheld (FIT, Social
 * Security, Medicare, Additional Medicare) plus the employer share by
 * cumulative rounding. The days add up to line 12.
 */
export function form941Liabilities(days: readonly Form941Day[], rates: UsFicaRates): Form941DayLiability[] {
  let ss = new Decimal(0);
  let med = new Decimal(0);
  let shareSoFar = new Decimal(0);
  return [...days].sort((a, b) => a.payDate.localeCompare(b.payDate)).map((d) => {
    ss = ss.plus(d.ssWages);
    med = med.plus(d.medicareWages);
    const share = employerShare(ss, med, rates);
    const liability = new Decimal(d.fit).plus(d.ssWithheld).plus(d.medicareWithheld).plus(d.additionalMedicareWithheld)
      .plus(share.minus(shareSoFar));
    shareSoFar = share;
    return { day: d.payDate, liability: liability.toNumber() };
  });
}

export interface Form941Line16Inputs {
  liabilities: readonly Form941DayLiability[];
  line12: number;
  /** Line 12 of the prior quarter's 941 filed here; null when none is. */
  priorQuarterLine12: string | null;
  thresholds: { exception: string; record: string };
  nextDayInQuarter: boolean;
  /** The panel says semiweekly, or a next-day deposit made the entity semiweekly. */
  semiweekly: boolean;
}

/** The box of line 16 and the record that goes with it. */
export function form941Line16(i: Form941Line16Inputs): Form941Line16 {
  const line12 = new Decimal(i.line12);
  const under = (v: Decimal.Value): boolean => new Decimal(v).lt(i.thresholds.exception);
  const boxOne = !i.nextDayInQuarter && (under(line12) || (i.priorQuarterLine12 !== null && under(i.priorQuarterLine12)));
  const box: 1 | 2 | 3 = boxOne ? 1 : i.semiweekly ? 3 : 2;
  if (boxOne && line12.lt(i.thresholds.record)) return { box, months: null, schedule_b: null, total: null };
  const total = i.liabilities.reduce((s, d) => s.plus(d.liability), new Decimal(0)).toNumber();
  if (i.semiweekly) return { box, months: null, schedule_b: i.liabilities.map((d) => ({ ...d })), total };
  const months = [new Decimal(0), new Decimal(0), new Decimal(0)];
  for (const d of i.liabilities) {
    const m = (Number(d.day.slice(5, 7)) - 1) % 3;
    months[m] = months[m].plus(d.liability);
  }
  return { box, months: [months[0].toNumber(), months[1].toNumber(), months[2].toNumber()], schedule_b: null, total };
}

/** Both line 16 thresholds in force on the quarter's last day; without a row in force it refuses by key. */
async function form941Thresholds(onDate: string): Promise<{ exception: string; record: string }> {
  try {
    const exception = await legalParameterAt('US', FORM_941_KEYS.exception, onDate);
    const record = await legalParameterAt('US', FORM_941_KEYS.record, onDate);
    return { exception: exception.value, record: record.value };
  } catch (err) {
    throw err instanceof LegalParameterUnavailableError ? notInForce(err) : err;
  }
}

/** The quarter's first and last day, and the 12th of its last month (line 1). */
export function quarterOf(year: number, q: 1 | 2 | 3 | 4): { start: string; end: string; twelfth: string } {
  const day = (m: number, d: number): string => new Date(Date.UTC(year, m, d)).toISOString().slice(0, 10);
  return { start: day((q - 1) * 3, 1), end: day(q * 3, 0), twelfth: day(q * 3 - 1, 12) };
}

const FEDERAL_941 = ['fit', 'fica_ss', 'fica_medicare', 'additional_medicare'];

export async function generateForm941(
  tenantId: string,
  entityId: string,
  taxYear: number,
  quarter: 1 | 2 | 3 | 4
): Promise<Form941Data> {
  const { start, end, twelfth } = quarterOf(taxYear, quarter);
  const rates = await ficaRates(end);
  const thresholds = await form941Thresholds(end);
  const policy = await getPolicy({ tenantId, entityId }, US_DEPOSIT_SCHEDULE_KEY);
  const panel = usDepositScheduleOf(policy.value);
  const prior = quarter === 1 ? { year: taxYear - 1, quarter: 4 } : { year: taxYear, quarter: quarter - 1 };

  // ONE read: the entity's US paychecks of approved or paid runs that were paid
  // in the quarter or whose period holds the 12th; from them the federal
  // taxes by type, side and pay date, line 2, line 1, and line 13 (deposited
  // 941 rows of pay dates in the quarter, MNE-001-979); for line 16, line 12 of
  // the prior quarter's filed 941, and the 941 rows MNE-001-979 marked next_day
  // (in the quarter; from 1 January of last year through its end).
  const read = await query<{ item: string; side: string | null; day: string | null; wages: string | null; tax: string | null }>(
    `WITH pc AS (
       SELECT p.id, p.employee_id, p.taxable_wages_fit, p.gross_earnings, pp.pay_date, pp.period_start, pp.period_end
         FROM paychecks p
         JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.status IN ('approved', 'paid')
         JOIN pay_periods pp ON pp.id = pr.pay_period_id
         JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
        WHERE p.tenant_id = $1 AND e.entity_id = $2 AND e.country_code = 'US'
          AND (pp.pay_date BETWEEN $3::date AND $4::date OR $5::date BETWEEN pp.period_start AND pp.period_end)
     )
     SELECT pt.tax_type AS item, pt.employee_employer AS side, pc.pay_date::text AS day,
            SUM(pt.taxable_wages)::text AS wages, SUM(pt.tax_amount)::text AS tax
       FROM pc JOIN paycheck_taxes pt ON pt.paycheck_id = pc.id
      WHERE pc.pay_date BETWEEN $3::date AND $4::date
        AND pt.jurisdiction = 'US-FEDERAL' AND pt.tax_type = ANY($6::text[])
      GROUP BY pt.tax_type, pt.employee_employer, pc.pay_date
     UNION ALL
     SELECT 'line_2', NULL, NULL, COALESCE(SUM(taxable_wages_fit) FILTER (WHERE pay_date BETWEEN $3::date AND $4::date), 0)::text, NULL
       FROM pc
     UNION ALL
     SELECT 'line_1', NULL, NULL,
            (COUNT(DISTINCT employee_id) FILTER (WHERE $5::date BETWEEN period_start AND period_end AND gross_earnings > 0))::text, NULL
       FROM pc
     UNION ALL
     SELECT 'line_13', NULL, NULL, COALESCE(SUM(amount), 0)::text, NULL
       FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND tax_type = '941_federal' AND jurisdiction = 'US-FEDERAL'
        AND deposited_at IS NOT NULL AND period_start BETWEEN $3::date AND $4::date
     UNION ALL
     SELECT 'next_day', NULL, NULL, (COUNT(*) FILTER (WHERE period_start >= $3::date))::text, COUNT(*)::text
       FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND tax_type = '941_federal' AND jurisdiction = 'US-FEDERAL'
        AND deposit_frequency = 'next_day' AND period_start BETWEEN $7::date AND $4::date
     UNION ALL
     (SELECT 'prior_12', NULL, NULL, data->>'line_12_total_taxes_after_adjustments', NULL
        FROM tax_form_filings
       WHERE tenant_id = $1 AND entity_id = $2 AND form_type = '941' AND tax_year = $8 AND period = $9
         AND status IN ('filed', 'accepted', 'amended')
       ORDER BY created_at DESC, id
       LIMIT 1)`,
    [tenantId, entityId, start, end, twelfth, FEDERAL_941, `${taxYear - 1}-01-01`, prior.year, `Q${prior.quarter}`]
  );
  const of = (item: string, side: string | null = null): { wages: string; tax: string } => {
    const rows = read.rows.filter((x) => x.item === item && x.side === side);
    const sum = (k: 'wages' | 'tax'): string => rows.reduce((s, x) => s.plus(x[k] ?? 0), new Decimal(0)).toString();
    return { wages: sum('wages'), tax: sum('tax') };
  };
  const one = (item: string): { wages: string | null; tax: string | null } | undefined => read.rows.find((x) => x.item === item);

  const lines = form941Lines({
    employees: Number(of('line_1').wages),
    wages: of('line_2').wages,
    fit: of('fit', 'EE').tax,
    ss: { wages: of('fica_ss', 'EE').wages, employee: of('fica_ss', 'EE').tax, employer: of('fica_ss', 'ER').tax },
    medicare: {
      wages: of('fica_medicare', 'EE').wages,
      employee: of('fica_medicare', 'EE').tax,
      employer: of('fica_medicare', 'ER').tax,
    },
    additionalMedicare: { wages: of('additional_medicare', 'EE').wages, employee: of('additional_medicare', 'EE').tax },
    deposits: of('line_13').wages,
    rates,
  });

  // Line 16: what each pay date owes, from the same rows.
  const days = new Map<string, Form941Day>();
  for (const x of read.rows) {
    if (!x.day || x.side !== 'EE') continue;
    const d = days.get(x.day) ?? {
      payDate: x.day, fit: '0', ssWages: '0', ssWithheld: '0', medicareWages: '0', medicareWithheld: '0', additionalMedicareWithheld: '0',
    };
    const tax = x.tax ?? '0';
    if (x.item === 'fit') d.fit = tax;
    else if (x.item === 'fica_ss') Object.assign(d, { ssWages: x.wages ?? '0', ssWithheld: tax });
    else if (x.item === 'fica_medicare') Object.assign(d, { medicareWages: x.wages ?? '0', medicareWithheld: tax });
    else if (x.item === 'additional_medicare') d.additionalMedicareWithheld = tax;
    days.set(x.day, d);
  }
  const nextDay = one('next_day');
  const priorLine12 = one('prior_12')?.wages ?? null;
  const nextDayInQuarter = Number(nextDay?.wages ?? 0) > 0;
  const line16 = form941Line16({
    liabilities: form941Liabilities([...days.values()], rates),
    line12: lines.line_12_total_taxes_after_adjustments,
    priorQuarterLine12: priorLine12,
    thresholds,
    nextDayInQuarter,
    semiweekly: panel === 'semiweekly' || Number(nextDay?.tax ?? 0) > 0,
  });

  const span = `${start} a ${end}`;
  const findings: HallazgoNomina[] = [];
  const difference = new Decimal(lines.employer_share_booked).minus(lines.employer_share_on_form);
  if (!difference.isZero()) {
    findings.push({
      codigo: 'form_941_employer_share_rounding',
      severidad: 'aviso',
      periodo: span,
      mensaje: {
        key: 'payroll.finding.form_941_employer_share_rounding',
        params: {
          booked: lines.employer_share_booked.toFixed(2),
          form: lines.employer_share_on_form.toFixed(2),
          difference: difference.toFixed(2),
        },
      },
    });
  }
  if (priorLine12 === null && !nextDayInQuarter && line16.box !== 1) {
    // Box 1 could still be the answer: the prior quarter's line 12 is not on file as filed.
    findings.push({
      codigo: 'form_941_prior_quarter_not_filed',
      severidad: 'aviso',
      periodo: span,
      mensaje: {
        key: 'payroll.finding.form_941_prior_quarter_not_filed',
        params: {
          period: `${taxYear}-Q${quarter}`,
          prior: `${prior.year}-Q${prior.quarter}`,
          threshold: new Decimal(thresholds.exception).toFixed(2),
        },
      },
    });
  }

  const entity = await query<{ tax_id: string; name: string }>(
    `SELECT tax_id, name FROM legal_entities WHERE id = $1 AND tenant_id = $2`,
    [entityId, tenantId]
  );
  const form = {
    tax_year: taxYear,
    quarter,
    employer: { ein: entity.rows[0]?.tax_id ?? '', name: entity.rows[0]?.name ?? '' },
    ...lines,
    line_16: line16,
    findings,
  };
  const filing = await saveOneFiling({
    tenantId, entityId, formType: '941', taxYear, period: `Q${quarter}`, data: form,
    alreadyFiled: { key: 'payroll.form_941.already_filed', params: { period: `${taxYear}-Q${quarter}` } },
  });
  return { ...form, filing };
}
