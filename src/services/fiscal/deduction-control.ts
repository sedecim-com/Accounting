import Decimal from 'decimal.js';
import type pg from 'pg';
import type { EntityScope } from '../../database/scope.js';
import type { MessageParams, TranslationKey } from '../../i18n/index.js';
import { AccountingError } from '../../utils/errors.js';
import { LegalParameterUnavailableError, legalParameterAt } from '../jurisdiction/legal-parameters.js';
import { getPolicy, type PolicyContext } from '../policy/policy-service.js';
import type { Hallazgo } from '../sat/diot/index.js';
import {
  annualReturnTotalOf,
  lastFiledAnnualReturnYear,
  provisionalPaymentDueOn,
  type ProvisionalPayment,
} from './provisional-income-tax-inputs.js';

// ============================================================
// THE DEDUCTION CONTROL IN THE PROVISIONAL ISR (#1486)
//
// The LISR reform of DOF 13-11-2026, in force on 1 January 2027 (its single
// transitory article), adds Chapter X to Title II: the control mechanism of
// authorized deductions and tax losses. Two of its rules reach the monthly
// payment of art. 14 (the agent corpus quotes them verbatim, in its section
// on NIF D-4):
//
//   · THE DECREE'S SECOND ARTICLE, FR. I, for the payments of fiscal year
//     2027, when the LAST ANNUAL RETURN FILED shows accumulable income of
//     Title II above MXN 50 million: a) the art. 14 fr. I coefficient is
//     multiplied by 1.0658 when the authorized deductions of that return are
//     at most 0.9667 × its accumulable income, by 2.6162 otherwise; b) pending
//     losses reduce at most 0.5000 × the provisional profit computed with
//     that resulting coefficient.
//   · ART. 78-D, from 2027 on, when the accumulable income of the previous
//     year passed MXN 50 million: pending losses reduce at most the profit
//     of art. 14 fr. II a) and b) × 0.5000.
//
// Both caps are the same share of the same profit, so when both apply the
// cap is taken ONCE: twice would halve the half, which neither rule says.
//
// Art. 78-E takes out of the whole chapter, and fr. I of the decree out of
// its own rule, the taxpayers it lists: the panel key
// `isr_deduction_control_exclusion`, `none` by default (the higher payment).
//
// The law's figures are dated rows of legal_parameters, read on the last day
// of the month the payment covers, as the rate is. A factor or share of
// 1.0000 is the law before the reform, so before 2027 nothing here is read
// beyond those three rows and the payment computes as it always did.
// ============================================================

export const COEFFICIENT_FACTOR_WITHIN_KEY = 'income_tax.provisional_2027.coefficient_factor.within_share';
export const COEFFICIENT_FACTOR_ABOVE_KEY = 'income_tax.provisional_2027.coefficient_factor.above_share';
export const DEDUCTION_TEST_SHARE_KEY = 'income_tax.provisional_2027.deduction_test_share';
export const LOSS_SHARE_KEY = 'income_tax.deduction_control.loss_share_of_profit';
export const INCOME_THRESHOLD_KEY = 'income_tax.deduction_control.income_threshold';

export const DEDUCTION_CONTROL_EXCLUSION_POLICY = 'isr_deduction_control_exclusion';

/** LISR art. 78-E: `none`, or the fraction that takes the company out (I to III are regimes the product does not keep). */
export type DeductionControlExclusion =
  | 'none'
  | 'fr_iv_bankruptcy'
  | 'fr_vi_under_five_years'
  | 'fr_vii_merger_or_split'
  | 'fr_viii_insurer'
  | 'fr_ix_fuel_retailer';

const KNOWN_EXCLUSIONS: readonly DeductionControlExclusion[] = [
  'none', 'fr_iv_bankruptcy', 'fr_vi_under_five_years', 'fr_vii_merger_or_split', 'fr_viii_insurer', 'fr_ix_fuel_retailer',
];

/** Closed on declaring, as the other readers of the paper: a value this reader does not know is named. */
export async function readDeductionControlExclusion(
  ctx: PolicyContext,
  client?: pg.PoolClient
): Promise<DeductionControlExclusion> {
  const policy = await getPolicy(ctx, DEDUCTION_CONTROL_EXCLUSION_POLICY, client);
  const value = KNOWN_EXCLUSIONS.find((v) => v === policy.value);
  if (!value) {
    throw new AccountingError('DEDUCTION_CONTROL_EXCLUSION_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN.fiscal_reader',
      params: { policy: DEDUCTION_CONTROL_EXCLUSION_POLICY, value: String(policy.value), known: KNOWN_EXCLUSIONS.join(', ') },
    });
  }
  return value;
}

/** What the reform did to one payment. Null in the workpaper when the law in force is art. 14 alone. */
export interface DeductionControl {
  exclusion: DeductionControlExclusion;
  /** The threshold of accumulable income, MXN; null when excluded. */
  incomeThreshold: string | null;
  /** The decree's second article, fr. I, when the last return filed passed the threshold. */
  decree2027: {
    returnYear: number;
    accumulableIncome: string;
    authorizedDeductions: string | null;
    testShare: string | null;
    /** The factor the coefficient is multiplied by; null while the deductions are missing. */
    coefficientFactor: string | null;
  } | null;
  /** Art. 78-D, when the previous year's accumulable income passed the threshold. */
  art78D: { returnYear: number; accumulableIncome: string } | null;
  /** The share of the profit pending losses may reduce, once; null when no rule caps them. */
  lossShare: string | null;
}

export interface DeductionControlArgs {
  scope: EntityScope;
  payment: ProvisionalPayment;
  /** The last day of the month the payment covers: the date the law is read on. */
  through: string;
  /** The return the pending losses come from, when the paper applies some; null otherwise. */
  losses: { sourceFiscalYear: number; amount: string } | null;
  findings: Hallazgo[];
  client?: pg.PoolClient;
}

const isOne = (v: string): boolean => new Decimal(v).equals(1);
const law = async (key: string, through: string, client?: pg.PoolClient): Promise<string> =>
  (await legalParameterAt('MX', key, through, client)).value;

/**
 * The deduction control of one payment, or null when the law in force is
 * art. 14 alone. A figure the rule needs and nobody captured blocks the paper
 * by its code, naming the command that captures it; a law row missing throws
 * (LegalParameterUnavailableError), for the caller to block on.
 */
export async function deductionControlFor(a: DeductionControlArgs): Promise<DeductionControl | null> {
  const { scope, payment, through, client, findings } = a;
  const within = await law(COEFFICIENT_FACTOR_WITHIN_KEY, through, client);
  const above = await law(COEFFICIENT_FACTOR_ABOVE_KEY, through, client);
  const share = await law(LOSS_SHARE_KEY, through, client);
  const decreeInForce = !isOne(within) || !isOne(above);
  if (!decreeInForce && isOne(share)) return null;

  const exclusion = await readDeductionControlExclusion({ tenantId: scope.tenantId, entityId: scope.entityId }, client);
  const control: DeductionControl = { exclusion, incomeThreshold: null, decree2027: null, art78D: null, lossShare: null };
  if (exclusion !== 'none') {
    findings.push({ codigo: 'ISR-WP-DEDUCTION-CONTROL-EXCLUDED', severidad: 'aviso', politica: DEDUCTION_CONTROL_EXCLUSION_POLICY,
      mensaje: { key: 'isr_workpaper.finding.deduction_control_excluded', params: { exclusion } } });
    return control;
  }
  const threshold = await law(INCOME_THRESHOLD_KEY, through, client);
  control.incomeThreshold = threshold;
  const block = (code: string, key: TranslationKey, params: MessageParams): void => {
    findings.push({ codigo: code, severidad: 'bloqueante', mensaje: { key, params } });
  };

  if (decreeInForce) {
    const dueOn = provisionalPaymentDueOn(payment);
    const year = await lastFiledAnnualReturnYear(scope, payment, client);
    const income = year === null ? null : await annualReturnTotalOf(scope, 'accumulable_income', year, client);
    if (year === null || income === null) {
      block('ISR-WP-NO-ACCUMULABLE-INCOME', year === null
        ? 'isr_workpaper.finding.no_return_filed'
        : 'isr_workpaper.finding.no_accumulable_income_filed', { year: year ?? '', dueOn, payment: payment.fiscalYear });
      return control;
    }
    if (new Decimal(income.value).greaterThan(threshold)) {
      const deductions = await annualReturnTotalOf(scope, 'authorized_deductions', year, client);
      control.decree2027 = { returnYear: year, accumulableIncome: income.value, authorizedDeductions: null, testShare: null, coefficientFactor: null };
      // Fr. I b) caps the losses whatever the test gives.
      control.lossShare = share;
      if (deductions === null) {
        block('ISR-WP-NO-AUTHORIZED-DEDUCTIONS', 'isr_workpaper.finding.no_authorized_deductions', { year });
        return control;
      }
      const testShare = await law(DEDUCTION_TEST_SHARE_KEY, through, client);
      const withinShare = new Decimal(deductions.value).lessThanOrEqualTo(new Decimal(income.value).times(testShare));
      control.decree2027 = { ...control.decree2027, authorizedDeductions: deductions.value, testShare,
        coefficientFactor: withinShare ? within : above };
    }
  }

  // Art. 78-D only matters when there are losses to cap and fr. I b) did not cap them already.
  if (control.lossShare === null && !isOne(share) && a.losses && new Decimal(a.losses.amount).greaterThan(0)) {
    const year = a.losses.sourceFiscalYear;
    const income = await annualReturnTotalOf(scope, 'accumulable_income', year, client);
    if (income === null) {
      block('ISR-WP-NO-ACCUMULABLE-INCOME', 'isr_workpaper.finding.no_accumulable_income_previous', { year });
    } else if (new Decimal(income.value).greaterThan(threshold)) {
      control.art78D = { returnYear: year, accumulableIncome: income.value };
      control.lossShare = share;
    }
  }
  return control;
}

/**
 * MNE-001-850 · The threshold of accumulable income of LISR art. 78-A, in
 * force on the last day of a fiscal year, for the annual paper; null when the
 * chapter did not rule yet (before 2027). Any other gap throws, as `law` does.
 */
export async function annualIncomeThresholdAt(yearEnd: string, client?: pg.PoolClient): Promise<string | null> {
  try {
    return await law(INCOME_THRESHOLD_KEY, yearEnd, client);
  } catch (e) {
    if (e instanceof LegalParameterUnavailableError && e.gap === 'not_yet_in_force') return null;
    throw e;
  }
}
