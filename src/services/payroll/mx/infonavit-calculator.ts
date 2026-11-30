import type { ITaxCalculator, TaxInput, TaxOutput } from '../tax-engine/tax-engine.interface.js';
import { contributionMonths, getTaxParameters, requiredParameter } from '../tax-engine/tax-tables.js';
import { AppError } from '../../../utils/errors.js';

// ============================================================
// MX — INFONAVIT
// Two components:
//   1. Employer contribution: 5% of SBC (capped at 25 UMA)
//   2. Employee credit discount (if has active credit), MNE-001-925:
//      - 'factor': rate × the SBC of art. 29 fr. II × days (art. 29 fr. III)
//      - 'pesos':  a monthly fixed quota. Discounts are paid by BIMESTER
//                  (INFONAVIT law art. 35 and the sixth transitory article
//                  of DOF 06-01-1997) and the installment is monthly (the
//                  eleventh transitory article of DOF 21-02-2025), so each
//                  contribution day carries 2 × quota / days of its bimester.
//      - 'vsm':    REFUSED by key. It was minimum wage × factor × days, about
//                  thirty times the installment; the Institute converts the
//                  factor with the UMI, whose value could not be read from an
//                  official source. TODO(#1076): part 2 reads the UMI and the
//                  damage insurance as dated legal_parameters rows.
// The texts, quoted: src/ai/docs/payroll.md.
// ============================================================

interface EmployeeCreditInput {
  credit_type?: 'factor' | 'vsm' | 'pesos';
  credit_value?: number;
  /** Whose credit it is: the refusal names them. */
  employee_id?: string;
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

    let amount = 0;
    let taxableUsed = 0;
    let rate = 0;
    // Each month's days with that month's UMA (#242): see `contributionMonths`.
    for (const { tax_year, date, days } of contributionMonths(input, 15)) {
      const params = await getTaxParameters('MX', tax_year, date);
      const uma = requiredParameter(params, 'uma_daily', 'MX', tax_year);
      rate = requiredParameter(params, 'infonavit_employer_rate', 'MX', tax_year);
      const sbcCapped = Math.min(sbc_daily, uma * 25);
      amount += sbcCapped * rate * days;
      taxableUsed += sbcCapped * days;
    }

    return {
      jurisdiction: 'MX',
      tax_type: this.taxType,
      tax_amount: Math.round(amount * 100) / 100,
      taxable_wages_used: taxableUsed,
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
    if (credit_type === 'pesos' && (!input.period_start || !input.period_end)) {
      throw new AppError(500, 'INFONAVIT_CREDIT_NEEDS_PERIOD', { key: 'error.INFONAVIT_CREDIT_NEEDS_PERIOD' });
    }

    let amount = 0;
    let taxableUsed = 0;
    // Each month's days with that month's UMA (#242).
    for (const { tax_year, date, days } of contributionMonths(input, 15)) {
      const params = await getTaxParameters('MX', tax_year, date);
      const uma = requiredParameter(params, 'uma_daily', 'MX', tax_year);
      const sbcCapped = Math.min(sbc_daily, uma * 25);
      taxableUsed += sbcCapped * days;
      amount +=
        credit_type === 'pesos'
          ? (credit_value * 2 * days) / bimesterDays(date as string)
          : sbcCapped * credit_value * days;
    }

    return {
      jurisdiction: 'MX',
      tax_type: this.taxType,
      tax_amount: Math.round(amount * 100) / 100,
      taxable_wages_used: taxableUsed,
      notes: `INFONAVIT credit type ${credit_type} value ${credit_value}`,
    };
  }
}
