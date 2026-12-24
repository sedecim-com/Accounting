import type { ITaxCalculator, TaxInput, TaxOutput, PayFrequency } from '../tax-engine/tax-engine.interface.js';
import Decimal from 'decimal.js';
import { getBrackets, applyBrackets, payDateOrYearEnd, payrollDataGap, periodsPerYear } from '../tax-engine/tax-tables.js';
import { legalParameterAt } from '../../jurisdiction/legal-parameters.js';
import { toCalendarDate } from '../../../utils/calendar-date.js';
import {
  EMPLOYMENT_SUBSIDY_ROUNDING_POLICY,
  EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASE_POLICY,
  DAYS_PER_MONTH,
  employmentSubsidyForPeriod,
  subsidyDaysInPeriod,
  type EmploymentSubsidyEligibilityBase,
  type EmploymentSubsidyFigures,
  type EmploymentSubsidyRounding,
} from './employment-subsidy.js';

// ============================================================
// MX — ISR (Impuesto Sobre la Renta)
// LISR Art. 96 — monthly / biweekly (quincenal) withholding on wages and salaries
// ============================================================

/**
 * Qué tarifa del Anexo 8 le toca a cada periodo de pago.
 *
 * EL DEFECTO QUE ESTO CIERRA (T4 · #91): esta línea decía
 * `pay_frequency === 'quincenal' ? 'quincenal' : 'monthly'`, así que weekly,
 * biweekly y semimonthly recibían la tarifa MENSUAL aplicada a la base de UNA
 * SEMANA. Medido antes del arreglo: 3 000 semanales retenían 0.00 y 7 000
 * retenían 190.96 — las mismas cifras que si el sueldo fuera mensual.
 *
 * El art. 96 LISR grava por MES. Los arts. 175 y 176 de su Reglamento permiten
 * OPTAR por la tarifa del periodo «que para tal efecto publique en el Diario
 * Oficial de la Federación el SAT», y el Anexo 8 publica cinco: diaria, 7, 10
 * y 15 días, y mensual. No publica catorcenal.
 *
 * POR ESO ESTO LANZA EN VEZ DE ADIVINAR. `biweekly` es la catorcena —26 pagos
 * al año— y no tiene tabla publicada; `semimonthly` es una etiqueta
 * estadounidense que en México correspondería a la quincena, pero esa
 * equivalencia no está escrita en ninguna norma que se haya podido verificar.
 * Sustituirlas por la mensual es exactamente el defecto que este tramo repara,
 * y sustituirlas por la quincenal sin fuente sería repetirlo con otro número.
 * Un periodo cuya tarifa no se puede saber se NOMBRA.
 */
export function tarifaDelPeriodo(freq: PayFrequency): PayFrequency {
  switch (freq) {
    case 'weekly': return 'weekly';
    case 'quincenal': return 'quincenal';
    case 'monthly': return 'monthly';
    case 'annual': return 'monthly';
    default:
      throw payrollDataGap('ISR_TARIFF_PERIOD_UNSUPPORTED', { key: 'error.ISR_TARIFF_PERIOD_UNSUPPORTED', params: { frequency: freq } });
  }
}

export class MexicoIsrCalculator implements ITaxCalculator {
  jurisdiction = 'MX';
  taxType = 'isr';

  async calculate(input: TaxInput): Promise<TaxOutput> {
    const { taxable_wages, pay_frequency } = input;
    // The tariff in force the day the wage is PAID, not the one of the period's label (#242, MNE-001-276).
    const payDay = payDateOrYearEnd(input);

    if (taxable_wages <= 0) {
      return {
        jurisdiction: this.jurisdiction,
        tax_type: this.taxType,
        tax_amount: 0,
        taxable_wages_used: 0,
        notes: 'Taxable base = 0',
      };
    }

    const freq = tarifaDelPeriodo(pay_frequency);
    const brackets = await getBrackets('MX', 'isr', payDay, null, freq);

    if (brackets.length === 0) {
      throw new Error(`No ISR brackets found on ${payDay}, freq ${freq}`);
    }

    const { tax, rate } = applyBrackets(brackets, taxable_wages);

    return {
      jurisdiction: this.jurisdiction,
      tax_type: this.taxType,
      tax_amount: Math.round(tax * 100) / 100,
      taxable_wages_used: taxable_wages,
      rate_applied: rate,
      notes: `Art. 96 LISR ${freq}`,
    };
  }
}

// ============================================================
// MX — Subsidio al Empleo (credit against ISR)
// A share of the monthly UMA for monthly income up to a cap, both read from
// `legal_parameters` on the payment date (#298). See ./employment-subsidy.ts.
// ============================================================

/**
 * How many periods of this frequency fit in a month: periods per year ÷ 12
 * (24 fortnights a year, two a month). One of the two answers of the panel
 * key `employment_subsidy_eligibility_base` (see `monthlyIncomeForEligibility`).
 */
export function periodosPorMes(freq: PayFrequency): number {
  return periodsPerYear(freq) / 12;
}

/**
 * The monthly income a paycheck's wage is compared with the subsidy's cap on,
 * by the answer of `employment_subsidy_eligibility_base` (#1076, MNE-001-942;
 * see ./employment-subsidy.ts). A monthly paycheck is its own wage under both.
 */
export function monthlyIncomeForEligibility(
  wage: Decimal.Value,
  freq: PayFrequency,
  base: EmploymentSubsidyEligibilityBase
): Decimal {
  const days = subsidyDaysInPeriod(freq);
  if (days === null || base === 'period_wage_times_periods_per_month') {
    return new Decimal(wage).times(periodosPorMes(freq));
  }
  return new Decimal(wage).dividedBy(days).times(DAYS_PER_MONTH);
}

/** The three `legal_parameters` keys the 2026 subsidy is computed from. */
export const EMPLOYMENT_SUBSIDY_LAW = {
  umaMonthly: 'uma.monthly',
  rate: 'employment_subsidy.uma_monthly_rate',
  incomeCap: 'employment_subsidy.monthly_income_cap',
} as const;

/** The subsidy of a month and of a pay period of `freq`, with the UMA and the rate in force on a date. */
export async function employmentSubsidyAt(
  onDate: string, freq: PayFrequency, rounding: EmploymentSubsidyRounding
): Promise<EmploymentSubsidyFigures & { uma: Decimal.Value; rate: Decimal.Value }> {
  const uma = await legalParameterAt('MX', EMPLOYMENT_SUBSIDY_LAW.umaMonthly, onDate);
  const rate = await legalParameterAt('MX', EMPLOYMENT_SUBSIDY_LAW.rate, onDate);
  const days = subsidyDaysInPeriod(freq);
  return {
    ...employmentSubsidyForPeriod({ umaMonthly: uma.value, rate: rate.value, days, rounding }),
    uma: uma.value,
    rate: rate.value,
  };
}

export class MexicoSubsidioEmpleoCalculator implements ITaxCalculator {
  jurisdiction = 'MX';
  taxType = 'subsidio_empleo';

  async calculate(input: TaxInput): Promise<TaxOutput> {
    const { taxable_wages, pay_frequency } = input;

    // THE LAW OF THE PAYMENT DATE (#242), and the date is required: the UMA
    // changes on February 1st, so a year is not enough to know which one
    // applies, and a default of «today» would recompute January with March.
    if (!input.pay_date) {
      // The input contract of this calculator, for a developer: every caller passes the date.
      throw new Error(
        'The employment subsidy is computed with the law in force on the payment date, and this input ' +
          'carries no payment date: the UMA changes on February 1st and the year is not enough to know which one rules.'
      );
    }
    const rounding = input.employment_subsidy_rounding;
    if (!rounding) {
      throw new Error(
        `The employment subsidy needs the policy ${EMPLOYMENT_SUBSIDY_ROUNDING_POLICY}: the decree does not ` +
          'say how to round, so the firm decides it and not this calculator. Read it with ' +
          'readEmploymentSubsidyRounding and pass it in the input.'
      );
    }
    const days = subsidyDaysInPeriod(pay_frequency);
    const onDate = toCalendarDate(input.pay_date);

    const none: TaxOutput = {
      jurisdiction: 'MX', tax_type: this.taxType, tax_amount: 0,
      taxable_wages_used: taxable_wages, is_credit: true,
    };
    if (taxable_wages <= 0) return none;

    const cap = await legalParameterAt('MX', EMPLOYMENT_SUBSIDY_LAW.incomeCap, onDate);
    // THE MONTHLY INCOME OF A SHORTER PERIOD IS THE PANEL'S (MNE-001-942),
    // asked only when its two answers fall on different sides of the cap.
    const byPeriods = monthlyIncomeForEligibility(taxable_wages, pay_frequency, 'period_wage_times_periods_per_month');
    const byDays = monthlyIncomeForEligibility(taxable_wages, pay_frequency, 'period_wage_over_days_times_30_4');
    let basis: EmploymentSubsidyEligibilityBase | null = null;
    if (byPeriods.greaterThan(cap.value) !== byDays.greaterThan(cap.value)) {
      const answer = input.employment_subsidy_eligibility_base;
      if (!answer) {
        throw new Error(
          `The employment subsidy needs the policy ${EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASE_POLICY}: a wage of ` +
            `${taxable_wages} is ${byPeriods.toFixed(2)} or ${byDays.toFixed(2)} a month, on either side of the cap, ` +
            'and the decree does not say which. Pass it, or its reader, in the input.'
        );
      }
      basis = typeof answer === 'function' ? await answer() : answer;
    }
    const monthlyBase = basis === 'period_wage_over_days_times_30_4' ? byDays : byPeriods;
    const basisTag = basis === null ? '' : ` [${basis}]`;
    if (monthlyBase.greaterThan(cap.value)) {
      return { ...none, notes: `Subsidio al empleo: ingreso mensual ${monthlyBase.toFixed(2)} sobre el tope ${cap.value}${basisTag}` };
    }

    const { monthly, period, uma, rate } = await employmentSubsidyAt(onDate, pay_frequency, rounding);

    return {
      ...none,
      tax_amount: period.toNumber(),
      notes:
        `Subsidio al empleo (credit against ISR): ${new Decimal(rate).toString()} × UMA mensual ` +
        `${new Decimal(uma).toFixed(2)} = ${monthly.toFixed(2)} al mes` +
        (days === null ? '' : `, × ${days} / 30.4`) +
        ` [${rounding}]` +
        (basis === null ? '' : ` · monthly income ${monthlyBase.toFixed(2)}${basisTag}`),
      // The monthly amount, which the monthly ceiling of the paycheck is measured against.
      breakdown: { monthly: monthly.toNumber() },
    };
  }
}
