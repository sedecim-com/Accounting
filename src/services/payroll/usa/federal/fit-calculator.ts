import type { ITaxCalculator, TaxInput, TaxOutput, FilingStatus } from '../../tax-engine/tax-engine.interface.js';
import { getBrackets, applyBrackets, periodsPerYear, requireBrackets, paymentYear } from '../../tax-engine/tax-tables.js';

// ============================================================
// US Federal Income Tax — IRS Publication 15-T
// Percentage Method for automated payroll systems (post-2020 W-4).
// ============================================================

/** Los cuatro estados civiles que el Anexo del IRS tabula y la base admite. */
const FILING_STATUSES = ['single', 'married_jointly', 'head_of_household', 'married_separately'] as const;

/**
 * El estado civil con el que se busca la tarifa, o un error con su nombre.
 *
 * `single` sigue siendo el valor por omisión cuando NO se declara ninguno —es
 * el supuesto del propio W-4 cuando el trabajador no marca casilla—, pero un
 * valor DECLARADO y desconocido ya no se acepta: eso era lo que caía a cero.
 *
 * Source of the default: IRS Pub 15-T and the Form W-4 instructions, an
 * employee who has not furnished a W-4 is treated as Single. Callers add a
 * note to their output when this default was used, so it is never silent.
 */
export function validFilingStatus(declarado: string | undefined | null): FilingStatus {
  if (declarado === undefined || declarado === null) return 'single';
  if ((FILING_STATUSES as readonly string[]).includes(declarado)) return declarado as FilingStatus;
  throw new Error(
    `Unknown filing_status «${declarado}»: expected ${FILING_STATUSES.join(', ')}. ` +
    'An unrecognised status used to withhold $0.00 FIT for the whole year, ' +
    'leaving the employer liable as a non-withholding agent.'
  );
}

export class UsFederalFitCalculator implements ITaxCalculator {
  jurisdiction = 'US-FEDERAL';
  taxType = 'fit';

  async calculate(input: TaxInput): Promise<TaxOutput> {
    const { taxable_wages, pay_frequency, w4_data, is_supplemental } = input;
    if (taxable_wages <= 0) {
      return { jurisdiction: this.jurisdiction, tax_type: this.taxType, tax_amount: 0, taxable_wages_used: 0 };
    }

    // Supplemental wages (bonus paid separately): flat 22% (or 37% over $1M YTD)
    if (is_supplemental) {
      const ytdSupp = input.ytd_wages || 0;
      const rate = ytdSupp + taxable_wages > 1_000_000 ? 0.37 : 0.22;
      return {
        jurisdiction: this.jurisdiction,
        tax_type: this.taxType,
        tax_amount: Math.round(taxable_wages * rate * 100) / 100,
        taxable_wages_used: taxable_wages,
        rate_applied: rate,
        notes: `Supplemental flat ${rate * 100}%`,
      };
    }

    // EL ESTADO CIVIL SE VALIDA, NO SE PASA TAL CUAL (T20 punto 4 · #127).
    //
    // Antes cualquier valor llegaba a `getBrackets`, que devolvía una tabla
    // VACÍA, y `applyBrackets` sobre una tabla vacía da cero: un empleado con
    // un `filing_status` fuera de catálogo tenía FIT = $0.00 todo el año, con
    // el patrón como retenedor omiso ante el IRS. El defecto no es que el
    // valor sea raro: es que el cero no se distinga de una retención legítima.
    const declaredStatus = w4_data?.filing_status ?? input.filing_status;
    const filingStatus = validFilingStatus(declaredStatus);
    const undeclaredNote = declaredStatus == null ? '; filing_status undeclared, defaulted to single' : '';
    const ppy = periodsPerYear(pay_frequency);

    // Annualize
    let annualWages = taxable_wages * ppy;

    // Multiple jobs (Step 2c) — no adjustment (annual tables have built-in MFJ setup)
    // Dependents (Step 3), other income (Step 4a), deductions (Step 4b) are annual amounts
    const otherIncome = w4_data?.other_income || 0;
    const deductions = w4_data?.deductions || 0;
    const dependentsCredit = w4_data?.dependents_amount || 0;

    annualWages = annualWages + otherIncome - deductions;
    if (annualWages < 0) annualWages = 0;

    // The table of the year the wages are PAID (MNE-001-327): a period that
    // closes on 31 December and is paid on 5 January withholds by the new one.
    const year = paymentYear(input);
    const brackets = requireBrackets(
      await getBrackets(this.jurisdiction, 'fit', year, filingStatus, 'annual'),
      this.jurisdiction, 'fit', year, filingStatus
    );
    const { tax: annualTax, rate } = applyBrackets(brackets, annualWages);

    const taxAfterCredits = Math.max(0, annualTax - dependentsCredit);
    const perPeriodTax = taxAfterCredits / ppy;

    // Extra withholding (Step 4c) is per-period
    const extra = w4_data?.extra_withholding || 0;
    const total = perPeriodTax + extra;

    return {
      jurisdiction: this.jurisdiction,
      tax_type: this.taxType,
      tax_amount: Math.round(total * 100) / 100,
      taxable_wages_used: taxable_wages,
      rate_applied: rate,
      notes: `Pub 15-T ${filingStatus} annualized ${annualWages.toFixed(2)}${undeclaredNote}`,
    };
  }
}
