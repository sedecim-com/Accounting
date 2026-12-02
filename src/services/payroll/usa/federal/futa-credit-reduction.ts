import Decimal from 'decimal.js';
import { ValidationError } from '../../../../utils/errors.js';
import {
  findLegalParameterAt,
  isLegalFigure,
  LegalParameterUnavailableError,
  notInForce,
  type LegalParameter,
} from '../../../jurisdiction/legal-parameters.js';
import { getPolicy, type PolicyContext } from '../../../policy/policy-service.js';

// ============================================================
// MNE-001-981 (#1084), part 2 · THE FUTA CREDIT REDUCTION OF A STATE, BY YEAR
//
// IRC §3302(c)(2)(A), https://uscode.house.gov/us/usc/t26/s3302/, read
// 2026-12-02: when a state's unemployment account holds a balance of federal
// advances on a second consecutive January 1, the credit of a taxpayer subject
// to its law «shall be reduced … by 5 percent of the tax imposed by section 3301
// with respect to the wages paid by such taxpayer during such taxable year which
// are attributable to such State», 5 more each following year. The rates of each
// year are the Schedule A (Form 940)'s (migration 366 quotes them):
//  · `futa.credit_reduction.<state>` — the rate of a state on the year's list;
//  · `futa.credit_reduction.list` — the year's list was loaded.
//
// Two readings, for two questions:
//  · THE FORM (Schedule A, line 11) uses the YEAR's official rate. A row of that
//    year is what the list says; a state with no row of that year is not on it;
//    a year whose list row is not of that year is refused by key, no fallback.
//  · THE ACCRUAL of a run (panel key us_futa_credit_reduction_accrual) uses the
//    LAST KNOWN rate: the row in force on the pay date, which in a year whose
//    list is not out yet is the previous year's. A state never listed is 0.
// ============================================================

/** The legal_parameters keys of the credit reduction: the prefix of a state's rate and the year's list. */
export const FUTA_CREDIT_REDUCTION_KEYS = {
  statePrefix: 'futa.credit_reduction.',
  list: 'futa.credit_reduction.list',
} as const;

/** The states migration 366 loads (Schedule A (Form 940) of 2024, 2025 and 2026); any other is read the same way. */
export const FUTA_CREDIT_REDUCTION_STATES_LOADED = ['CA', 'NY', 'VI'] as const;

const stateKey = (state: string): string => `${FUTA_CREDIT_REDUCTION_KEYS.statePrefix}${state}`;

/** A row that holds no figure is refused, never read as zero (legal-parameters.ts, `malformed`). */
function figureOf(row: LegalParameter, onDate: string): string | null {
  if (row.value === null) return null;
  if (!isLegalFigure(row.value)) {
    throw notInForce(new LegalParameterUnavailableError('US', row.key, onDate, 'malformed', `${row.key} holds no figure`));
  }
  return row.value;
}

/**
 * The year's credit reduction rate of each of `states` that is on the year's
 * list (Schedule A, step 2), as decimal strings; a state off the list is left
 * out. One read of the list and one per state, on 31 December. Without the
 * year's own list row it refuses by key (`LEGAL_PARAMETER_NOT_IN_FORCE`, gap
 * `never_loaded`: the list of THAT year was never loaded, whatever an earlier
 * year's says).
 */
export async function creditReductionRatesOf(year: number, states: readonly string[]): Promise<Record<string, string>> {
  const onDate = `${year}-12-31`;
  const from = `${year}-01-01`;
  const list = await findLegalParameterAt('US', FUTA_CREDIT_REDUCTION_KEYS.list, onDate);
  if (list?.effectiveFrom !== from) {
    throw notInForce(
      new LegalParameterUnavailableError('US', FUTA_CREDIT_REDUCTION_KEYS.list, onDate, 'never_loaded', `no list of credit reduction states for ${year}`)
    );
  }
  const rates: Record<string, string> = {};
  for (const state of [...new Set(states)].sort()) {
    const row = await findLegalParameterAt('US', stateKey(state), onDate);
    if (row?.effectiveFrom !== from) continue;
    const value = figureOf(row, onDate);
    if (value !== null && !new Decimal(value).isZero()) rates[state] = value;
  }
  return rates;
}

/** The last known credit reduction rate of a state on a pay date: the row in force, 0 for a state never listed. */
export async function lastKnownCreditReduction(state: string, payDate: string): Promise<number> {
  const row = await findLegalParameterAt('US', stateKey(state), payDate);
  const value = row ? figureOf(row, payDate) : null;
  return value === null ? 0 : Number(value);
}

/** The panel key that says when a run accrues the credit reduction (ADR-0006). */
export const US_FUTA_CREDIT_REDUCTION_ACCRUAL_KEY = 'us_futa_credit_reduction_accrual';

/** Its answers: each run at the last known rate (the default), or nothing until the year's Form 940. */
export type UsFutaCreditReductionAccrual = 'each_run_at_last_known_rate' | 'at_year_end';

const ACCRUALS: Record<string, UsFutaCreditReductionAccrual> = {
  each_run_at_last_known_rate: 'each_run_at_last_known_rate',
  at_year_end: 'at_year_end',
};

/** The panel's answer, read closed: an answer this engine does not know is refused, never read as the default. */
export function usFutaCreditReductionAccrualOf(value: string): UsFutaCreditReductionAccrual {
  const accrual = ACCRUALS[value];
  if (!accrual) {
    const known = Object.keys(ACCRUALS);
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.payroll.policy.us_futa_credit_reduction_accrual',
        params: { value, known: known.join(', '), choices: known.join('|') },
      },
      US_FUTA_CREDIT_REDUCTION_ACCRUAL_KEY
    );
  }
  return accrual;
}

/** What one run reads of the credit reduction: the panel's answer once, each work state's rate once. */
export interface FutaCreditReductionReadings {
  accrual?: Promise<UsFutaCreditReductionAccrual>;
  rates: Map<string, Promise<number>>;
}

/** The credit reduction rate a paycheck accrues on top of the net FUTA rate: 0 at year end or with no work state. */
export async function creditReductionRateToAccrue(
  run: FutaCreditReductionReadings,
  ctx: PolicyContext,
  state: string | null,
  payDate: string
): Promise<number> {
  if (!state) return 0;
  run.accrual ??= getPolicy(ctx, US_FUTA_CREDIT_REDUCTION_ACCRUAL_KEY).then((p) => usFutaCreditReductionAccrualOf(p.value));
  if ((await run.accrual) === 'at_year_end') return 0;
  let rate = run.rates.get(state);
  if (!rate) {
    rate = lastKnownCreditReduction(state, payDate);
    run.rates.set(state, rate);
  }
  return rate;
}
