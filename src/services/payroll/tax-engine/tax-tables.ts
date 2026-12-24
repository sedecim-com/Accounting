import Decimal from 'decimal.js';
import type { PoolClient } from 'pg';
import { query } from '../../../database/connection.js';
import type { PayFrequency, FilingStatus, TaxInput } from './tax-engine.interface.js';
import { daysBetween, toCalendarDate } from '../../../utils/calendar-date.js';
import { todayFor } from '../../policy/today.js';
import { AppError, type ErrorMessageKey } from '../../../utils/errors.js';
import { logger } from '../../../utils/logger.js';

// ============================================================
// TAX TABLE LOOKUP SERVICE
// Caches brackets + params by jurisdiction, tax type and the date they are read on
// ============================================================

export interface TaxBracket {
  bracket_order: number;
  bracket_low: number;
  bracket_high: number | null;
  rate: number;
  base_tax: number;
  data: Record<string, unknown>;
}

/**
 * MNE-001-822 · A gap in the deployment's payroll data, refused by catalogue
 * key with its own code: a `tax_parameters` row or key, a block of rates, an
 * account mapping, a pay frequency with no published tariff. A 500, not a 422:
 * nothing the request sent can fill it, and the CLI keeps exiting 1
 * (`exitCodeFor` maps no 500). The REST handler logs only what is not an
 * `AppError`, so the gap is logged here, where it is found, as
 * `stampNotRecorded` does.
 */
export function payrollDataGap(code: string, text: ErrorMessageKey): AppError {
  logger.error('payroll_data_gap', { code, key: text.key, ...text.params });
  return new AppError(500, code, text);
}

const bracketCache = new Map<string, TaxBracket[]>();
const paramCache = new Map<string, Record<string, unknown>>();

function cacheKey(jurisdiction: string, taxType: string, onDate: string, filingStatus?: string | null, payFrequency?: string | null): string {
  return `${jurisdiction}|${taxType}|${onDate}|${filingStatus || '-'}|${payFrequency || '-'}`;
}

/**
 * The brackets in force on `onDate` ('YYYY-MM-DD'), the day the wage is PAID
 * (MNE-001-276): the rows whose window holds that day. Two tables can share a
 * year, so the year alone returned the brackets of both, mixed, and the cache
 * answered with whichever was read first.
 *
 * The year still filters, as the year OF THE DATE: some tables have no end
 * date (the 2026 ones of Mexico, California and New York), and without it they
 * would answer for every year whose table nobody loaded. An empty result is
 * for the caller to refuse (`requireBrackets`).
 *
 * Two tables in force on the same day are refused, never chosen between: which
 * one is the law is not for a lookup to say.
 */
export async function getBrackets(
  jurisdiction: string,
  taxType: string,
  onDate: string,
  filingStatus: FilingStatus | null,
  payFrequency: PayFrequency | null
): Promise<TaxBracket[]> {
  const key = cacheKey(jurisdiction, taxType, onDate, filingStatus, payFrequency);
  const cached = bracketCache.get(key);
  if (cached) return cached;

  const result = await query<{
    bracket_order: number;
    bracket_low: string;
    bracket_high: string | null;
    rate: string;
    base_tax: string;
    data: Record<string, unknown>;
    effective_from: string;
  }>(
    `SELECT bracket_order, bracket_low, bracket_high, rate, base_tax, data, effective_from::text AS effective_from
     FROM tax_tables
     WHERE jurisdiction = $1 AND tax_type = $2 AND tax_year = $3
       AND (filing_status = $4 OR (filing_status IS NULL AND $4 IS NULL))
       AND (pay_frequency = $5 OR (pay_frequency IS NULL AND $5 IS NULL))
       AND effective_from <= $6::date AND (effective_to IS NULL OR effective_to >= $6::date)
     ORDER BY bracket_order ASC`,
    [jurisdiction, taxType, Number(onDate.slice(0, 4)), filingStatus, payFrequency, onDate]
  );

  // The brackets of one table share the day it takes effect (tax_tables_bracket_key, 417).
  const tables = [...new Set(result.rows.map((r) => r.effective_from))].sort();
  if (tables.length > 1) {
    throw payrollDataGap('TAX_TABLES_OVERLAP', {
      key: 'error.TAX_TABLES_OVERLAP',
      params: {
        jurisdiction, taxType, day: onDate,
        table: [filingStatus, payFrequency].filter((x) => x !== null).join(' ') || '-',
        starts: tables.join(', '),
      },
    });
  }

  const brackets: TaxBracket[] = result.rows.map((r) => ({
    bracket_order: r.bracket_order,
    bracket_low: parseFloat(r.bracket_low),
    bracket_high: r.bracket_high ? parseFloat(r.bracket_high) : null,
    rate: parseFloat(r.rate),
    base_tax: parseFloat(r.base_tax),
    data: r.data,
  }));

  // An empty result is not cached: once the table is seeded the next call must see it.
  if (brackets.length > 0) bracketCache.set(key, brackets);
  return brackets;
}

/**
 * The brackets for one (jurisdiction, tax type, year, filing status), or an
 * error naming the gap (MNE-001-353 · #127).
 *
 * An empty table is NOT a zero: `applyBrackets` over no rows returns 0.00, and
 * a withholding of 0.00 because nobody seeded married_separately is
 * indistinguishable from a legitimate one. The employer would stay a
 * non-withholding agent for the whole year with a payslip that looks good.
 * Same rule as `requiredParameter`: a datum that cannot be read is named.
 */
export function requireBrackets(
  brackets: TaxBracket[],
  jurisdiction: string,
  taxType: string,
  taxYear: number,
  filingStatus: string | null
): TaxBracket[] {
  if (brackets.length > 0) return brackets;
  throw new Error(
    `No ${taxType} brackets for ${jurisdiction}, ${taxYear}, filing_status «${filingStatus ?? '-'}»: ` +
    'the table is not seeded for this filing status. Withholding 0.00 here would be ' +
    'indistinguishable from a legitimate zero and would leave the employer as a ' +
    'non-withholding agent; seed the table with its source or fix the status.'
  );
}

/**
 * The legal parameters in force on a given DATE.
 *
 * Two changes over what was here before, both for the same reason.
 *
 * 1. THE DATE, not the tax year. Since migration 073, `tax_parameters` has a
 *    validity window, because one year can hold two sets: the UMA takes effect
 *    on FEBRUARY 1st, so 2026 is 113.14 in January and 117.31 from February.
 *    Asking by YEAR would return one of the two rows at random.
 *
 * 2. IT THROWS instead of returning `{}`. Before, an unseeded year yielded an
 *    empty object in silence and each engine filled the gap its own way:
 *    `isr-calculator` threw, `imss-calculator` used `uma_daily || 113.14` and
 *    `infonavit-calculator` `|| 0.05`. The SAME missing datum produced an error
 *    in one engine and an invented figure in the other two — and the invented
 *    one reaches the payslip, the payroll CFDI and the IMSS payment line. A tax
 *    parameter that cannot be read is named, not substituted (the F08a rule).
 *
 * `effectiveDate` is the date OF THE ACT, not today, and the law fixes which
 * act (#242): each contribution day for IMSS and INFONAVIT
 * (`contributionMonths`); the ISR tables go by the payment date
 * (`getBrackets`). It still defaults to today for the callers that do not pass
 * it: the US engines, and a TaxInput without the period's range.
 *
 * IT LIVES WITH J0.2 (#199), which reached the same place by another road.
 * Its migration 080 adds the two window columns and fills every NULL with
 * 1 January and 31 December of the row's `tax_year` (`COALESCE` under
 * `WHERE effective_from IS NULL OR effective_to IS NULL`, 080:153-156). That
 * DID touch 073's windows: 073 opens the 2026-02-01 window with
 * `effective_to` NULL (073:120), and 080 closed it on 2026-12-31, which is
 * what #996 measured on the migrated database. The window of a new year is
 * opened by its own load, never by stretching an old row: 407 opened January
 * 2027 (MNE-001-637), and a date from 1 February 2027 throws
 * TAX_PARAMETERS_MISSING here until MNE-001-638 loads the next. What J0.2 left
 * for J0.4 —a missing row THROWS instead of returning `{}`— is done here,
 * because it is the F08a rule and because the gap was live: the production
 * callers then called without a date, and with `{}` each engine filled it
 * its own way.
 */
export async function getTaxParameters(
  jurisdiction: string,
  taxYear: number,
  effectiveDate?: string | Date
): Promise<Record<string, unknown>> {
  const found = await findTaxParameters(jurisdiction, taxYear, effectiveDate);
  if (!found.params) {
    throw payrollDataGap('TAX_PARAMETERS_MISSING', {
      key: 'error.TAX_PARAMETERS_MISSING',
      params: { jurisdiction, day: found.day, taxYear },
    });
  }
  return found.params;
}

/**
 * `getTaxParameters` without the refusal when no row is in force: `params` is
 * null and nothing is logged. Only for a reader that explains a figure and
 * changes none (MNE-001-1008: the paycheck that says why art. 96 of the LISR
 * was not measured), so a missing row costs the explanation and never refuses
 * a paycheck that does not otherwise read it. A mismatched year and date is
 * still refused: that is the caller's contradiction, not a missing row.
 */
export async function findTaxParameters(
  jurisdiction: string,
  taxYear: number,
  effectiveDate?: string | Date
): Promise<{ day: string; params: Record<string, unknown> | null }> {
  // THE YEAR IS NOT DECORATION (WIT-03). The window is what selects the row,
  // but `taxYear` is what the CALLER asked for, and dropping it opened two
  // holes: a 2025 recomputation handed a 2026 date got 2026 parameters, and an
  // omitted date fell back to TODAY — so recomputing a 2025 payslip in 2026
  // silently used this year's UMA.
  //
  // So: the cache key carries the year, and when no date is given the default
  // stays INSIDE the requested year — today if today belongs to it, and its
  // last day otherwise. A historical exercise never borrows the present.
  // The date arrives as a string or as a Date: J0.2 builds it with
  // `new Date(Date.UTC(...))` and the rest of the subsystem speaks
  // `YYYY-MM-DD`. It is normalised here rather than at every call site, which
  // is how timezone conversions creep in.
  const requested =
    effectiveDate instanceof Date ? effectiveDate.toISOString().slice(0, 10) : effectiveDate;
  // #242: "today" is the day in the `zona_horaria` default, not the UTC day —
  // no entity is in hand here, so the panel's declared default answers.
  const today = await todayFor(null);
  const day = requested ?? (today.startsWith(`${taxYear}-`) ? today : `${taxYear}-12-31`);

  // AND THE TWO ARGUMENTS MUST AGREE (WIT-04).
  //
  // The window is what selects the row, and it is NOT filtered by `tax_year`
  // on purpose: `tax_year` labels the exercise a row was seeded for, and a
  // window legitimately crosses the calendar — the 2026 UMA runs from
  // 1 February 2026 to 31 January 2027, so a January-2027 date is correctly
  // served by a row labelled 2026. Adding `AND tax_year = $3` would break that.
  //
  // What must NOT happen is the caller asking for one exercise and handing a
  // date from another: `getTaxParameters('MX', 2025, '2026-03-15')` used to
  // answer with the 2026 row. That is not a lookup, it is a contradiction, and
  // neither answer is right — so it is refused instead of resolved.
  if (!day.startsWith(`${taxYear}-`)) {
    throw payrollDataGap('TAX_PARAMETERS_YEAR_MISMATCH', { key: 'error.TAX_PARAMETERS_YEAR_MISMATCH', params: { jurisdiction, taxYear, day } });
  }

  const key = `${jurisdiction}|${taxYear}|${day}`;
  const cached = paramCache.get(key);
  if (cached) return { day, params: cached };

  const result = await query<{ params: Record<string, unknown> }>(
    `SELECT params FROM tax_parameters
      WHERE jurisdiction = $1
        AND effective_from <= $2::date
        AND (effective_to IS NULL OR effective_to >= $2::date)
      ORDER BY effective_from DESC
      LIMIT 1`,
    [jurisdiction, day]
  );

  const row = result.rows[0];
  if (!row) return { day, params: null };
  paramCache.set(key, row.params);
  return { day, params: row.params };
}

/** One key of the `tax_parameters` row in force on a date, and since when its value rules. */
export interface TaxParameterSince {
  key: string;
  value: string;
  /** 'YYYY-MM-DD': the first window, going back, that already held this value. */
  since: string;
}

/**
 * The value of each key in the `tax_parameters` row in force on `onDate`, and
 * the date that VALUE has been in force since (MNE-001-636, #953).
 *
 * The row is chosen with `getTaxParameters`' own predicate. The start is not
 * the row's: one row holds every parameter, and the window that opens on
 * 1 February for the UMA carries the minimum wage that rules since 1 January.
 * So it goes back over the earlier windows while the key keeps its value. One
 * statement for all the keys; a key the row does not hold is left out, and no
 * row in force gives an empty list (`getTaxParameters` is the one that throws).
 */
export async function taxParameterValuesSince(
  jurisdiction: string,
  keys: readonly string[],
  onDate: string,
  client?: PoolClient
): Promise<TaxParameterSince[]> {
  const sql = `WITH annual_windows AS (
       SELECT effective_from, effective_to, params FROM tax_parameters
        WHERE jurisdiction = $1 AND effective_from <= $2::date
     ), in_force AS (
       SELECT effective_from, params FROM annual_windows
        WHERE effective_to IS NULL OR effective_to >= $2::date
        ORDER BY effective_from DESC
        LIMIT 1
     )
     SELECT k.key, f.params ->> k.key AS value,
            to_char((SELECT MIN(w.effective_from) FROM annual_windows w
                      WHERE w.effective_from <= f.effective_from
                        AND w.effective_from > COALESCE(
                              (SELECT MAX(o.effective_from) FROM annual_windows o
                                WHERE o.effective_from < f.effective_from
                                  AND (o.params ->> k.key) IS DISTINCT FROM (f.params ->> k.key)),
                              '-infinity'::date)),
                    'YYYY-MM-DD') AS since
       FROM in_force f CROSS JOIN unnest($3::text[]) WITH ORDINALITY AS k(key, n)
      WHERE f.params ? k.key
      ORDER BY k.n`;
  const params = [jurisdiction, onDate, [...keys]];
  const r = client ? await client.query<TaxParameterSince>(sql, params) : await query<TaxParameterSince>(sql, params);
  return r.rows;
}

/**
 * The exercise whose tables a withholding uses: the year of the PAYMENT.
 *
 * ISR and the employment subsidy are caused when the wage is paid (LISR 94 and
 * 96), and the payroll CFDI states that day as `FechaPago`. `tax_year` is the
 * period's label, and a period that closes on December 31st and is paid on
 * January 5th belongs, for ISR, to the new year. Without a payment date — a
 * caller that does not thread it yet — the label is all there is.
 */
export function paymentYear(input: Pick<TaxInput, 'tax_year' | 'pay_date'>): number {
  return input.pay_date ? Number(toCalendarDate(input.pay_date).slice(0, 4)) : input.tax_year;
}

/**
 * The day a US federal figure (MNE-001-275, MNE-001-327) and any tax table
 * (MNE-001-276) is read on: the PAY date, because the wage bases cap the wages
 * paid in a calendar year and the rates are those of the day the wages are paid. Without one, the last day of
 * the tax year, never today.
 */
export function payDateOrYearEnd(input: Pick<TaxInput, 'tax_year' | 'pay_date'>): string {
  return input.pay_date ? toCalendarDate(input.pay_date) : `${input.tax_year}-12-31`;
}

export interface ContributionMonth {
  tax_year: number;
  /** First contribution day of the stretch: the date of the act for its parameters. */
  date?: string;
  days: number;
}

/**
 * The contribution days of a period, one stretch per calendar month.
 *
 * IMSS contributions are caused by elapsed months (LSS art. 39) and INFONAVIT
 * is paid on the same contribution days: each day contributes with the UMA and minimum wage in force THAT day, never
 * with those of the payment date. A week from January 29th to February 4th is
 * three days at January's UMA and four at February's — the UMA changes on
 * February 1st. The legal parameters only change on the first of a month, so
 * reading them once per stretch, at its first day, is reading them per day.
 *
 * Without the range, the period is a single stretch of `days_in_period` under
 * `tax_year` and no date — what every caller got before (#242).
 */
export function contributionMonths(
  input: Pick<TaxInput, 'tax_year' | 'days_in_period' | 'period_start' | 'period_end'>,
  defaultDays: number
): ContributionMonth[] {
  if (!input.period_start || !input.period_end) {
    return [{ tax_year: input.tax_year, days: input.days_in_period ?? defaultDays }];
  }
  const end = toCalendarDate(input.period_end);
  let first = toCalendarDate(input.period_start);
  if (first > end) {
    throw new Error(`The period starts on ${first}, after it ends on ${end}: it has no contribution days.`);
  }
  const stretches: ContributionMonth[] = [];
  for (;;) {
    const [y, m] = first.split('-').map(Number);
    const monthEnd = toCalendarDate(new Date(y, m, 0));
    const last = end < monthEnd ? end : monthEnd;
    stretches.push({ tax_year: y, date: first, days: daysBetween(first, last) + 1 });
    if (last === end) return stretches;
    first = toCalendarDate(new Date(y, m, 1));
  }
}

export interface MonthShare {
  /** First and last contribution day of the stretch, 'YYYY-MM-DD'. */
  start: string;
  end: string;
  days: number;
  /** The stretch's part of the amount, to the cent. */
  amount: Decimal;
}

/**
 * One payslip amount, split across the calendar months its period spans by
 * the contribution days of each month (#231, owner decision MNE-001-131).
 *
 * The law fixes this, so it is not a panel key: IMSS contributions are caused
 * by elapsed months (LSS art. 39) and INFONAVIT rides on the same contribution
 * days, so a week from February 25th to March 3rd is four days of February and
 * three of March. The quota sheet and the employer liability BOTH attribute
 * through this one function: two readers with two rules is how that week ended
 * up declared in no month while the books carried it in March.
 *
 * Each stretch but the last is rounded half-up to the cent and the last takes
 * the remainder, so the shares always add back to the payslip exactly. A
 * period inside one month is a single stretch carrying the whole amount.
 */
export function splitByContributionMonth(
  periodStart: string,
  periodEnd: string,
  amount: Decimal.Value
): MonthShare[] {
  const stretches = contributionMonths(
    { tax_year: 0, period_start: periodStart, period_end: periodEnd },
    0
  );
  const total = new Decimal(amount);
  const totalDays = stretches.reduce((sum, s) => sum + s.days, 0);
  let assigned = new Decimal(0);
  return stretches.map((s, i) => {
    const share =
      i === stretches.length - 1
        ? total.minus(assigned)
        : total.times(s.days).dividedBy(totalDays).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    assigned = assigned.plus(share);
    const start = s.date as string;
    const [y, m, d] = start.split('-').map(Number);
    const end = new Date(Date.UTC(y, m - 1, d + s.days - 1)).toISOString().slice(0, 10);
    return { start, end, days: s.days, amount: share };
  });
}

/**
 * A legal parameter that MUST be there, or the calculation stops.
 *
 * THE DEFECT THIS CLOSES (T20 point 1 · #127): `getTaxParameters` returns `{}`
 * when the year has no row, and each engine filled the gap its own way —
 * `isr-calculator` threw, `imss-calculator` used `uma_daily || 113.14` and the
 * rates `|| 0`, `infonavit-calculator` `|| 0.05`. The SAME missing datum
 * produced an error in one engine and an INVENTED FIGURE in the other two, and
 * the invented one reaches the payslip, the payroll CFDI and the IMSS payment
 * line with the right `days_worked` — which is what makes it credible.
 *
 * The rule of this repository, already applied to the ISN in F08a: a tax that
 * cannot be computed is NAMED, not zeroed.
 */
export function requiredParameter(
  params: Record<string, unknown>,
  key: string,
  jurisdiction: string,
  taxYear: number
): number {
  const raw = params[key];
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? parseFloat(raw) : NaN;
  if (!Number.isFinite(value)) {
    throw payrollDataGap('TAX_PARAMETER_MISSING', { key: 'error.TAX_PARAMETER_MISSING', params: { parameter: key, jurisdiction, taxYear } });
  }
  return value;
}


/**
 * A block of rates that must be complete, with the missing one NAMED.
 *
 * `params.imss_employee` used to be read as `|| {}` and every rate as `|| 0`,
 * so an unseeded year produced a contribution of ZERO with the right
 * `days_worked` — a payslip that is credible and false. Naming which rate is
 * missing is the difference between a fixable error and a silent one.
 */
export function requiredRates(
  params: Record<string, unknown>,
  block: string,
  keys: readonly string[],
  taxYear: number
): Record<string, number> {
  const raw = params[block];
  if (!raw || typeof raw !== 'object') {
    throw payrollDataGap('TAX_RATES_MISSING', { key: 'error.TAX_RATES_MISSING.block', params: { block, taxYear } });
  }
  const source = raw as Record<string, unknown>;
  const out: Record<string, number> = {};
  const missing: string[] = [];
  for (const k of keys) {
    const v = source[k];
    const n = typeof v === 'number' ? v : typeof v === 'string' ? parseFloat(v) : NaN;
    if (!Number.isFinite(n)) missing.push(k);
    else out[k] = n;
  }
  if (missing.length > 0) {
    const params = { block, taxYear, missing: missing.join(', ') };
    throw payrollDataGap('TAX_RATES_MISSING', { key: 'error.TAX_RATES_MISSING.rates', params });
  }
  return out;
}

/**
 * Apply a progressive tax bracket table.
 * Returns tax owed on the given taxable wages.
 */
export function applyBrackets(brackets: TaxBracket[], taxableWages: number): { tax: number; rate: number } {
  if (taxableWages <= 0) return { tax: 0, rate: 0 };

  for (const b of brackets) {
    const upper = b.bracket_high ?? Infinity;
    if (taxableWages >= b.bracket_low && taxableWages <= upper) {
      const taxOverLow = (taxableWages - b.bracket_low) * b.rate;
      return { tax: b.base_tax + taxOverLow, rate: b.rate };
    }
  }
  // Fallback to top bracket
  const top = brackets[brackets.length - 1];
  if (!top) return { tax: 0, rate: 0 };
  const taxOverLow = (taxableWages - top.bracket_low) * top.rate;
  return { tax: top.base_tax + taxOverLow, rate: top.rate };
}

/**
 * Periods per year for annualization.
 */
export function periodsPerYear(freq: PayFrequency): number {
  switch (freq) {
    case 'weekly': return 52;
    case 'biweekly': return 26;
    case 'semimonthly': return 24;
    case 'monthly': return 12;
    case 'quincenal': return 24;
    case 'annual': return 1;
  }
}
