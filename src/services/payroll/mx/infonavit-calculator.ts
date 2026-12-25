import type { ITaxCalculator, TaxInput, TaxOutput } from '../tax-engine/tax-engine.interface.js';
import { contributionMonths, getTaxParameters, requiredParameter } from '../tax-engine/tax-tables.js';
import Decimal from 'decimal.js';
import { AppError } from '../../../utils/errors.js';
import { cappedContributionBase } from './contribution-base.js';
import {
  legalParameterAt,
  LegalParameterUnavailableError,
  notInForce,
  type LegalParameterInForce,
} from '../../jurisdiction/legal-parameters.js';

// ============================================================
// MX — INFONAVIT
// Two components:
//   1. Employer contribution: 5% of SBC (capped at 25 UMA), in Decimal and
//      half-up to the cent (MNE-001-945)
//   2. Employee credit discount (if has active credit), MNE-001-925:
//      - 'factor': rate × the SBC of art. 29 fr. II × days (art. 29 fr. III),
//                  the SBC with NO upper limit on the salary
//                  (RIPAED art. 42), as the SUA takes it for a percentage.
//      - 'pesos':  a monthly fixed quota. Discounts are paid by BIMESTER
//                  (INFONAVIT law art. 35 and the sixth transitory article
//                  of DOF 06-01-1997) and the installment is monthly (the
//                  eleventh transitory article of DOF 21-02-2025), so each
//                  contribution day carries 2 × quota / days of its bimester.
//      - 'vsm':    a MONTHLY factor of the UMI (the SUA manual of the IMSS
//                  on workers, p. 32, lists the discount factor as monthly):
//                  the month owes factor × UMI, and each contribution day
//                  carries 2 × factor × UMI / days of its bimester, as a fixed
//                  quota does (part 3). The UMI is a row of ITS YEAR
//                  (infonavit.umi_daily; migration 378, the INFONAVIT value
//                  table of the IMSS's SUA, and 428, the 2027 one by the law
//                  that froze the installment): a day whose year has no row is
//                  refused by key, never converted with an earlier year's.
//                  It was minimum wage × factor × days, about thirty times the
//                  installment.
//      Every credit computed carries the DAMAGE INSURANCE, a fixed amount a
//      bimester (legal_parameters infonavit.damage_insurance_per_bimester,
//      migration 360), withheld in proportion: amount × days / days of its
//      bimester. And a worker who earns the minimum wage of their zone is
//      discounted at most 20 % of it (infonavit.minimum_wage_discount_ceiling;
//      RIPAED art. 47, LFT art. 97 fr. III): rate × daily minimum × days.
// The texts, quoted: src/ai/docs/payroll.md and migrations 360, 378 and 428.
// ============================================================

/** The keys of the law the credit reads (migrations 360, 378 and 428). */
export const INFONAVIT_CREDIT_LAW_KEYS = {
  damageInsurance: 'infonavit.damage_insurance_per_bimester',
  minimumWageCeiling: 'infonavit.minimum_wage_discount_ceiling',
  umiDaily: 'infonavit.umi_daily',
} as const;

interface EmployeeCreditInput {
  credit_type?: 'factor' | 'vsm' | 'pesos';
  credit_value?: number;
  /** Whose credit it is. Part 1's refusal of a credit in times named them; nothing reads it since part 3. */
  employee_id?: string;
  /**
   * The daily minimum wage the worker earns, when they earn the minimum wage of
   * their zone (`earnsTheMinimumWage`); absent for everyone else, who has no
   * ceiling.
   */
  minimum_wage_daily?: string;
}

/** The row of the law in force on a day, or the refusal by key. Never a constant. */
async function lawRow(key: string, onDate: string): Promise<LegalParameterInForce> {
  try {
    return await legalParameterAt('MX', key, onDate);
  } catch (err) {
    throw err instanceof LegalParameterUnavailableError ? notInForce(err) : err;
  }
}

/** A figure of the law on a day, or the refusal by key. */
async function lawFigure(key: string, onDate: string): Promise<Decimal> {
  return new Decimal((await lawRow(key, onDate)).value);
}

/**
 * The UMI of the year of `onDate`. It is a value of its year (the SUA's table
 * gives one row from each 1 January), so the row in force must start in that
 * year: the row of 2027 still in force on a day of 2028 only means the 2028 value
 * was never loaded, and it is refused by key, as futa-credit-reduction.ts does
 * with a year's list (gap `never_loaded`).
 */
async function umiOfYear(onDate: string): Promise<LegalParameterInForce> {
  const key = INFONAVIT_CREDIT_LAW_KEYS.umiDaily;
  const row = await lawRow(key, onDate);
  if (row.effectiveFrom.slice(0, 4) !== onDate.slice(0, 4)) {
    throw notInForce(
      new LegalParameterUnavailableError(
        'MX',
        key,
        onDate,
        'never_loaded',
        `No UMI of ${onDate.slice(0, 4)} is loaded: the row in force on ${onDate} is the one from ${row.effectiveFrom}, ` +
          'of another year, and it is not carried over.'
      )
    );
  }
  return row;
}

/** Days of the bimester (Jan–Feb, Mar–Apr, …) that holds a 'YYYY-MM-DD' day. */
function bimesterDays(day: string): number {
  const [y, m] = day.split('-').map(Number);
  const first = m % 2 === 1 ? m : m - 1;
  // Day 0 of a month is the last day of the one before it.
  return new Date(Date.UTC(y, first, 0)).getUTCDate() + new Date(Date.UTC(y, first + 1, 0)).getUTCDate();
}

// Employer 5% (every pay period)
export class MexicoInfonavitEmployerCalculator implements ITaxCalculator {
  jurisdiction = 'MX';
  taxType = 'infonavit_employer';

  async calculate(input: TaxInput): Promise<TaxOutput> {
    const { sbc_daily = 0 } = input;
    if (sbc_daily <= 0) {
      return { jurisdiction: 'MX', tax_type: this.taxType, tax_amount: 0, taxable_wages_used: 0 };
    }

    // In Decimal and half-up (MNE-001-945): `number` held 301.78 × 15 × 5 % =
    // 226.335 as 226.33499999999998 and rounded it to 226.33. One branch, so
    // the policy imss_quota_rounding gives the same cent either way.
    let amount = new Decimal(0);
    let taxableUsed = new Decimal(0);
    let rate = 0;
    // Each month's days with that month's UMA (#242): see `contributionMonths`.
    for (const { tax_year, date, days } of contributionMonths(input, 15)) {
      const params = await getTaxParameters('MX', tax_year, date);
      const uma = requiredParameter(params, 'uma_daily', 'MX', tax_year);
      rate = requiredParameter(params, 'infonavit_employer_rate', 'MX', tax_year);
      const sbcCapped = cappedContributionBase(sbc_daily, uma);
      amount = amount.plus(sbcCapped.times(rate).times(days));
      taxableUsed = taxableUsed.plus(sbcCapped.times(days));
    }

    return {
      jurisdiction: 'MX',
      tax_type: this.taxType,
      tax_amount: amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber(),
      taxable_wages_used: taxableUsed.toNumber(),
      rate_applied: rate,
      notes: `Employer contribution 5% on SBC capped at 25 UMA`,
    };
  }
}

// Employee credit discount (only if employee has active credit)
export class MexicoInfonavitCreditCalculator implements ITaxCalculator {
  jurisdiction = 'MX';
  taxType = 'infonavit_credit';

  async calculate(input: TaxInput & EmployeeCreditInput): Promise<TaxOutput> {
    const { sbc_daily = 0, credit_type, credit_value } = input;
    if (!credit_type || !credit_value || credit_value <= 0 || sbc_daily <= 0) {
      return { jurisdiction: 'MX', tax_type: this.taxType, tax_amount: 0, taxable_wages_used: 0 };
    }

    // The fixed quota, the factor in times and the damage insurance are all paid by bimester: without
    // the dates of the period the days of its bimester are unknown.
    if (!input.period_start || !input.period_end) {
      throw new AppError(500, 'INFONAVIT_CREDIT_NEEDS_PERIOD', { key: 'error.INFONAVIT_CREDIT_NEEDS_PERIOD' });
    }

    let credit = new Decimal(0);
    let insurance = new Decimal(0);
    let ceiling: Decimal | null = null;
    let ceilingRate = new Decimal(0);
    const umiUsed: string[] = [];
    let taxableUsed = 0;
    // Each month's days with that month's UMA (#242) and the law in force that month.
    for (const { tax_year, date, days } of contributionMonths(input, 15)) {
      const day = date as string;
      const params = await getTaxParameters('MX', tax_year, day);
      const uma = requiredParameter(params, 'uma_daily', 'MX', tax_year);
      taxableUsed += Math.min(sbc_daily, uma * 25) * days;
      const bimester = bimesterDays(day);
      if (credit_type === 'pesos' || credit_type === 'vsm') {
        // A monthly installment, two a bimester, spread over its days: the quota itself, or factor × UMI.
        let monthly = new Decimal(credit_value);
        if (credit_type === 'vsm') {
          const umi = await umiOfYear(day);
          monthly = monthly.times(umi.value);
          const used = `UMI ${new Decimal(umi.value).toFixed(2)} a day from ${umi.effectiveFrom}`;
          if (!umiUsed.includes(used)) umiUsed.push(used);
        }
        credit = credit.plus(monthly.times(2).times(days).dividedBy(bimester));
      } else {
        credit = credit.plus(new Decimal(sbc_daily).times(credit_value).times(days));
      }
      const perBimester = await lawFigure(INFONAVIT_CREDIT_LAW_KEYS.damageInsurance, day);
      insurance = insurance.plus(perBimester.times(days).dividedBy(bimester));
      if (input.minimum_wage_daily) {
        ceilingRate = await lawFigure(INFONAVIT_CREDIT_LAW_KEYS.minimumWageCeiling, day);
        ceiling = (ceiling ?? new Decimal(0)).plus(ceilingRate.times(input.minimum_wage_daily).times(days));
      }
    }

    const toCent = (d: Decimal) => d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const discount = toCent(credit.plus(insurance));
    const capped = ceiling !== null && discount.greaterThan(toCent(ceiling));
    const amount = capped ? toCent(ceiling as Decimal) : discount;
    const notes =
      `INFONAVIT credit type ${credit_type} value ${credit_value}` +
      (umiUsed.length ? ` × ${umiUsed.join(', ')} (infonavit.umi_daily) a month` : '') +
      ` · damage insurance ${toCent(insurance).toFixed(2)}` +
      (capped
        ? ` · ${discount.toFixed(2)} capped at ${amount.toFixed(2)}, ${ceilingRate.times(100).toString()} % of the ` +
          'minimum wage the worker earns ' +
          `(${new Decimal(input.minimum_wage_daily as string).toFixed(2)} a day; RIPAED art. 47, LFT art. 97 fr. III)`
        : '');

    return {
      jurisdiction: 'MX',
      tax_type: this.taxType,
      tax_amount: amount.toNumber(),
      taxable_wages_used: taxableUsed,
      notes,
    };
  }
}
