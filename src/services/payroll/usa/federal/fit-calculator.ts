import Decimal from 'decimal.js';
import type { ITaxCalculator, TaxInput, TaxOutput, FilingStatus } from '../../tax-engine/tax-engine.interface.js';
import {
  getBrackets,
  periodsPerYear,
  requireBrackets,
  paymentYear,
  payDateOrYearEnd,
  type TaxBracket,
} from '../../tax-engine/tax-tables.js';
import { legalParameterAt, LegalParameterUnavailableError, notInForce } from '../../../jurisdiction/legal-parameters.js';
import { AppError } from '../../../../utils/errors.js';
import { readW4 } from './w4.js';

// ============================================================
// US Federal Income Tax — IRS Publication 15-T, Worksheet 1A
// (Employer's Withholding Worksheet for Percentage Method Tables for Automated
// Payroll Systems), line by line, for a Form W-4 of 2020 or later and for one of
// 2019 or earlier (MNE-001-976, #91). The tables are those of the year the wages
// are PAID (MNE-001-327): the STANDARD schedules under tax type 'fit' (migration
// 359) and the Form W-4 Step 2 checkbox schedules under their own (migration 362).
// The amounts of lines 1g and 1k come from legal_parameters on the pay date.
// ============================================================

/** The tax type of the Form W-4, Step 2, Checkbox, Withholding Rate Schedules in tax_tables (migration 362). */
export const FIT_STEP2_CHECKBOX_TABLE = 'fit_w4_step2_checkbox';

/** The legal_parameters keys of the Worksheet 1A amounts (docs/jurisdicciones.md §3.4), read in this order. */
export const FIT_W4_KEYS = {
  line1gMarriedJointly: 'fit.w4_line_1g.married_jointly',
  line1gOther: 'fit.w4_line_1g.other',
  allowance: 'fit.w4_line_1k.allowance',
} as const;

/** The Worksheet 1A amounts in force on a pay date. */
export type UsFitWorksheetFigures = { -readonly [K in keyof typeof FIT_W4_KEYS]: number };

/**
 * The Worksheet 1A amounts in force on `onDate`: three indexed reads, once per
 * run. Without a row in force for any of them it refuses by key
 * (`LEGAL_PARAMETER_NOT_IN_FORCE`, naming the key and the day), in the order of
 * FIT_W4_KEYS: an amount from another year withholds a wrong figure that balances.
 */
export async function fitWorksheetFigures(onDate: string): Promise<UsFitWorksheetFigures> {
  const figures = {} as UsFitWorksheetFigures;
  try {
    for (const [name, key] of Object.entries(FIT_W4_KEYS) as Array<[keyof UsFitWorksheetFigures, string]>) {
      figures[name] = Number((await legalParameterAt('US', key, onDate)).value);
    }
  } catch (err) {
    throw err instanceof LegalParameterUnavailableError ? notInForce(err) : err;
  }
  return figures;
}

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

/** An amount of the form (Steps 3, 4(a), 4(b), 4(c), line 6), as a Decimal; zero when absent. */
const amount = (w4: Record<string, unknown>, field: string): Decimal => new Decimal(Number(w4[field] ?? 0) || 0);

/** Worksheet 2b: the row in which the amount «is at least the amount in column A but less than the amount in column B». */
function rowOf(brackets: TaxBracket[], annual: Decimal): TaxBracket {
  const row = brackets.find((b) => annual.gte(b.bracket_low) && (b.bracket_high === null || annual.lt(b.bracket_high)));
  if (!row) throw new Error(`No FIT row holds the adjusted annual wage amount ${annual.toFixed(2)}: the table has a gap.`);
  return row;
}

/**
 * Whether the Form W-4 claims exemption from withholding and the claim is in force on the pay date:
 * the same reading as `calculate` (the W-4's `exempt` or employees.is_exempt_fit; Pub 15 §9: the
 * claim holds through February 15 of the year after the form's). Supplemental wages need it
 * (MNE-001-1123).
 */
export function fitExemptionInEffect(input: Omit<TaxInput, 'taxable_wages'>): boolean {
  const w4 = (input.w4_data ?? {}) as Record<string, unknown>;
  if (input.fit_exempt !== true && w4.exempt !== true) return false;
  const status = validFilingStatus((w4.filing_status as string | undefined) ?? input.filing_status);
  const form = readW4(w4, status, true);
  return payDateOrYearEnd(input) <= `${form.formYear! + 1}-02-15`;
}

export class UsFederalFitCalculator implements ITaxCalculator {
  jurisdiction = 'US-FEDERAL';
  taxType = 'fit';

  async calculate(input: TaxInput): Promise<TaxOutput> {
    // Supplemental wages are not withheld here: Pub 15 §7 needs the worker's history and the
    // panel's method, and supplemental-wages.ts calls this worksheet for the regular part and
    // for the aggregate method (MNE-001-977).
    const { taxable_wages, pay_frequency } = input;
    if (taxable_wages <= 0) {
      return { jurisdiction: this.jurisdiction, tax_type: this.taxType, tax_amount: 0, taxable_wages_used: 0 };
    }

    // EL ESTADO CIVIL SE VALIDA, NO SE PASA TAL CUAL (T20 punto 4 · #127).
    //
    // Antes cualquier valor llegaba a `getBrackets`, que devolvía una tabla
    // VACÍA, y `applyBrackets` sobre una tabla vacía da cero: un empleado con
    // un `filing_status` fuera de catálogo tenía FIT = $0.00 todo el año, con
    // el patrón como retenedor omiso ante el IRS. El defecto no es que el
    // valor sea raro: es que el cero no se distinga de una retención legítima.
    let w4 = (input.w4_data ?? {}) as Record<string, unknown>;
    let declaredStatus = (w4.filing_status as string | undefined) ?? input.filing_status;
    let filingStatus = validFilingStatus(declaredStatus);

    // Which form, from when, and whether it claims exemption (`exempt`, or employees.is_exempt_fit).
    // Without a form_year, a form of 2020 or later: Pub 15-T treats a new employee who furnishes
    // none as Single with no entries in Steps 2-4. The rules are those of the capture (w4.ts).
    const exempt = input.fit_exempt === true || w4.exempt === true;
    let form = readW4(w4, filingStatus, exempt);
    const payDay = payDateOrYearEnd(input);
    // «Don't adjust withholding for pay periods before the effective date of the new form» (Pub 15 §9).
    if (form.inEffectFrom !== undefined && payDay < form.inEffectFrom) {
      throw new AppError(422, 'FIT_W4_NOT_YET_IN_EFFECT', {
        key: 'error.FIT_W4_NOT_YET_IN_EFFECT',
        params: { effective: form.inEffectFrom, payDate: payDay },
      });
    }
    // A nonresident alien is withheld on the wages plus the amount of Pub 15-T's Table 1 or 2
    // («Withholding Adjustment for Nonresident Alien Employees», entered on line 1a). Those
    // amounts are not loaded yet, and Worksheet 1A without them withholds as a resident: too
    // little, with nothing to tell it apart. So the FIT is refused by key (#1515).
    // TODO(#1515): load the Table 1 and Table 2 amounts per year and add them to line 1a.
    if (form.nonresidentAlien) {
      throw new AppError(422, 'FIT_NRA_ADJUSTMENT_NOT_APPLIED', {
        key: 'error.FIT_NRA_ADJUSTMENT_NOT_APPLIED',
        params: { payDate: payDay },
      });
    }
    let exemptionNote = '';
    if (exempt) {
      // Pub 15-T: «shall have no federal income tax withheld»; Pub 15 §9: the claim holds for the
      // year of the form, and without a new form by February 15 of the next year, «begin
      // withholding as if they had checked the box for Single or Married filing separately in
      // Step 1(c) and made no entries in Step 2, Step 3, or Step 4».
      const lastDay = `${form.formYear! + 1}-02-15`;
      if (payDay <= lastDay) {
        return {
          jurisdiction: this.jurisdiction,
          tax_type: this.taxType,
          tax_amount: 0,
          taxable_wages_used: taxable_wages,
          notes: `Form W-4 of ${form.formYear} claims exemption from withholding (Pub 15-T): no FIT withheld through ${lastDay}`,
        };
      }
      exemptionNote = `; the exemption of the Form W-4 of ${form.formYear} expired on ${form.formYear! + 1}-02-16 (Pub 15 §9): withheld as single with no entries in Steps 2 to 4`;
      w4 = {};
      declaredStatus = 'single';
      filingStatus = 'single';
      form = readW4(w4, filingStatus, false);
    }
    const undeclaredNote = declaredStatus == null ? '; filing_status undeclared, defaulted to single' : '';
    const { pre2020, allowances, checked } = form;

    // The table and the amounts of the year the wages are PAID (MNE-001-327): a period that
    // closes on 31 December and is paid on 5 January withholds by the new ones.
    const year = paymentYear(input);
    const figures = input.fit_w4 ?? (await fitWorksheetFigures(payDay));
    const brackets = await this.schedule(payDay, filingStatus, checked);

    // Step 1. 1a × 1b = 1c.
    const periods = periodsPerYear(pay_frequency);
    const line1c = new Decimal(taxable_wages).times(periods);
    let adjusted: Decimal;
    let lineNote: string;
    if (pre2020) {
      // 1j-1l: 1c − allowances × the line 1k amount.
      const line1k = new Decimal(allowances ?? 0).times(figures.allowance);
      adjusted = line1c.minus(line1k);
      lineNote = `Form W-4 of 2019 or earlier, line 1k ${line1k.toFixed(2)}`;
    } else {
      // 1d-1i: 1c + 4(a) − (4(b) + line 1g); line 1g is zero when the Step 2 box is checked.
      const line1g = new Decimal(
        checked ? 0 : filingStatus === 'married_jointly' ? figures.line1gMarriedJointly : figures.line1gOther
      );
      adjusted = line1c.plus(amount(w4, 'other_income')).minus(amount(w4, 'deductions')).minus(line1g);
      lineNote = `line 1g ${line1g.toFixed(2)}, ${checked ? 'Step 2 checkbox' : 'STANDARD'} schedule`;
    }
    if (adjusted.isNegative()) adjusted = new Decimal(0);

    // Step 2. 2g = C + D × (2a − A); 2h = 2g ÷ 1b.
    const row = rowOf(brackets, adjusted);
    const line2g = new Decimal(row.base_tax).plus(adjusted.minus(row.bracket_low).times(row.rate));
    // Step 3. 3c = 2h − Step 3 ÷ 1b, not below zero (Step 3 only on a 2020-or-later form).
    const line3a = pre2020 ? new Decimal(0) : amount(w4, 'dependents_amount');
    const line3c = Decimal.max(0, line2g.dividedBy(periods).minus(line3a.dividedBy(periods)));
    // Step 4. 4b = 3c + 4(c) (line 6 of an earlier form), per pay period.
    const total = line3c.plus(amount(w4, 'extra_withholding'));

    return {
      jurisdiction: this.jurisdiction,
      tax_type: this.taxType,
      tax_amount: total.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber(),
      taxable_wages_used: taxable_wages,
      rate_applied: row.rate,
      notes: `Pub 15-T Worksheet 1A ${year}, ${filingStatus}: ${lineNote}; adjusted annual ${adjusted.toFixed(2)}${undeclaredNote}${exemptionNote}`,
    };
  }

  /** The STANDARD schedule, or the Step 2 checkbox one when the box is checked; an empty table is named, never a 0.00. */
  private async schedule(payDay: string, filingStatus: FilingStatus, checked: boolean): Promise<TaxBracket[]> {
    const year = Number(payDay.slice(0, 4));
    if (checked) {
      return requireBrackets(
        await getBrackets(this.jurisdiction, FIT_STEP2_CHECKBOX_TABLE, payDay, filingStatus, 'annual'),
        this.jurisdiction, FIT_STEP2_CHECKBOX_TABLE, year, filingStatus
      );
    }
    const brackets = requireBrackets(
      await getBrackets(this.jurisdiction, 'fit', payDay, filingStatus, 'annual'),
      this.jurisdiction, 'fit', year, filingStatus
    );
    return brackets;
  }
}
