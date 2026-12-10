import type { ITaxCalculator, TaxInput, TaxOutput } from '../tax-engine/tax-engine.interface.js';
import { contributionMonths, getTaxParameters, requiredParameter } from '../tax-engine/tax-tables.js';
import Decimal from 'decimal.js';
import { AppError } from '../../../utils/errors.js';
import { legalParameterAt, LegalParameterUnavailableError, notInForce } from '../../jurisdiction/legal-parameters.js';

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
//      - 'vsm':    REFUSED by key. It was minimum wage × factor × days, about
//                  thirty times the installment; the Institute converts the
//                  factor with the UMI, whose value only the Institute
//                  publishes, and its site could not be read (part 2,
//                  2026-12-02). No figure is assumed for it.
//      Every credit computed carries the DAMAGE INSURANCE, a fixed amount a
//      bimester (legal_parameters infonavit.damage_insurance_per_bimester,
//      migration 360), withheld in proportion: amount × days / days of its
//      bimester. And a worker who earns the minimum wage of their zone is
//      discounted at most 20 % of it (infonavit.minimum_wage_discount_ceiling;
//      RIPAED art. 47, LFT art. 97 fr. III): rate × daily minimum × days.
// The texts, quoted: src/ai/docs/payroll.md and migration 360.
// ============================================================

/** The two keys of the law the credit reads (migration 360). */
export const INFONAVIT_CREDIT_LAW_KEYS = {
  damageInsurance: 'infonavit.damage_insurance_per_bimester',
  minimumWageCeiling: 'infonavit.minimum_wage_discount_ceiling',
} as const;

interface EmployeeCreditInput {
  credit_type?: 'factor' | 'vsm' | 'pesos';
  credit_value?: number;
  /** Whose credit it is: the refusal names them. */
  employee_id?: string;
  /**
   * The daily minimum wage the worker earns, when they earn the minimum wage of
   * their zone (`earnsTheMinimumWage`); absent for everyone else, who has no
   * ceiling.
   */
  minimum_wage_daily?: string;
}

/** A figure of the law on a day, or the refusal by key. Never a constant. */
async function lawFigure(key: string, onDate: string): Promise<Decimal> {
  try {
    return new Decimal((await legalParameterAt('MX', key, onDate)).value);
  } catch (err) {
    throw err instanceof LegalParameterUnavailableError ? notInForce(err) : err;
  }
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
      const sbcCapped = Decimal.min(sbc_daily, new Decimal(uma).times(25));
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

    if (credit_type === 'vsm') {
      throw new AppError(422, 'INFONAVIT_CREDIT_IN_TIMES_NOT_COMPUTED', {
        key: 'error.INFONAVIT_CREDIT_IN_TIMES_NOT_COMPUTED',
        params: { employee: input.employee_id ?? '', value: String(credit_value) },
      });
    }
    // The fixed quota and the damage insurance are both paid by bimester: without
    // the dates of the period the days of its bimester are unknown.
    if (!input.period_start || !input.period_end) {
      throw new AppError(500, 'INFONAVIT_CREDIT_NEEDS_PERIOD', { key: 'error.INFONAVIT_CREDIT_NEEDS_PERIOD' });
    }

    let credit = new Decimal(0);
    let insurance = new Decimal(0);
    let ceiling: Decimal | null = null;
    let ceilingRate = new Decimal(0);
    let taxableUsed = 0;
    // Each month's days with that month's UMA (#242) and the law in force that month.
    for (const { tax_year, date, days } of contributionMonths(input, 15)) {
      const day = date as string;
      const params = await getTaxParameters('MX', tax_year, day);
      const uma = requiredParameter(params, 'uma_daily', 'MX', tax_year);
      taxableUsed += Math.min(sbc_daily, uma * 25) * days;
      const bimester = bimesterDays(day);
      credit = credit.plus(
        credit_type === 'pesos'
          ? new Decimal(credit_value).times(2).times(days).dividedBy(bimester)
          : new Decimal(sbc_daily).times(credit_value).times(days)
      );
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
      `INFONAVIT credit type ${credit_type} value ${credit_value} · damage insurance ${toCent(insurance).toFixed(2)}` +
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
