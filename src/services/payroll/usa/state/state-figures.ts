import { findLegalParametersAt, isLegalFigure, type LegalParameter } from '../../../jurisdiction/legal-parameters.js';
import { AppError, type KeyedText } from '../../../../utils/errors.js';

// ============================================================
// THE FIGURES A STATE PAYROLL TAX IS COMPUTED WITH (MNE-001-514 part 2, #662)
//
// Every figure is a dated row of legal_parameters with the agency's publication as its
// source, read on the PAY date: the SUTA wage base caps the wages paid in a calendar
// year, and the rates are those of the day the wages are paid. The jurisdiction column
// holds 'US', so the state is the last segment of the key (as futa.credit_reduction.CA).
// Migration 439 loads CA, NY, IL, TX and FL; a state with no row is refused by key
// (`US_STATE_FIGURES_NOT_LOADED`), naming every figure it lacks. The rows migration 009
// seeded in tax_parameters without a source are read by nothing.
//
// The withholding schedules are tables, not figures: tax_tables, SIT_TABLE below.
// ============================================================

/** The tax type of the agencies' annual withholding schedules in tax_tables (migration 439). */
export const SIT_TABLE = 'sit_withholding';

/** The legal_parameters keys of a state, each completed with the state's code (docs/jurisdicciones.md §3.4). */
export const STATE_KEYS = {
  sutaWageBase: 'suta.wage_base.',
  sutaNewEmployerRate: 'suta.new_employer_rate.',
  sdiEmployeeRate: 'sdi.employee_rate.',
  sitFlatRate: 'sit.flat_rate.',
  sitPersonalExemption: 'sit.personal_exemption.',
} as const;

export type StateFigure = keyof typeof STATE_KEYS;

const SUTA = ['sutaWageBase', 'sutaNewEmployerRate'] as const;

/**
 * The figures each state's payroll needs. A state is written here when migration 439
 * loads it: California and New York withhold income tax by a table and a disability
 * contribution, Illinois income tax at one rate, Texas and Florida neither.
 */
const NEEDED: Readonly<Record<string, readonly StateFigure[]>> = {
  'CA': [...SUTA, 'sdiEmployeeRate'],
  'NY': [...SUTA, 'sdiEmployeeRate'],
  'IL': [...SUTA, 'sitFlatRate', 'sitPersonalExemption'],
  'TX': SUTA,
  'FL': SUTA,
};

/** What a state has in force on a pay date: a figure with no usable row is absent, never zero. */
export interface UsStateFigures {
  state: string;
  /** 'YYYY-MM-DD', the day the figures were read on. */
  onDate: string;
  values: Partial<Record<StateFigure, number>>;
  /**
   * The figures the state needs. For a state nobody has loaded, SUTA and the disability
   * rate (a row of 0 says it has none), and the flat rate when a row of it exists.
   */
  needed: readonly StateFigure[];
}

/** The figures of `state` in force on `onDate`: one statement, once per run and state. */
export async function usStateFigures(state: string, onDate: string): Promise<UsStateFigures> {
  const names = Object.keys(STATE_KEYS) as StateFigure[];
  const rows = await findLegalParametersAt('US', names.map((n) => stateKey(n, state)), onDate);
  const values: UsStateFigures['values'] = {};
  for (const name of names) {
    const row = rows.get(stateKey(name, state));
    if (usable(row)) values[name] = Number(row.value);
  }
  const flat: StateFigure[] = rows.has(stateKey('sitFlatRate', state)) ? ['sitFlatRate', 'sitPersonalExemption'] : [];
  return { state, onDate, values, needed: NEEDED[state] ?? [...SUTA, 'sdiEmployeeRate', ...flat] };
}

function usable(row: LegalParameter | undefined): row is LegalParameter & { value: string } {
  return row?.value != null && isLegalFigure(row.value);
}

function stateKey(name: StateFigure, state: string): string {
  return `${STATE_KEYS[name]}${state}`;
}

/** The figure, or the refusal that names it: a figure that cannot be read is named, not substituted. */
export function requiredStateFigure(figures: UsStateFigures, name: StateFigure): number {
  const value = figures.values[name];
  if (value === undefined) throw stateFiguresNotLoaded(figures, [name]);
  return value;
}

/** Refuses once with every figure the state needs and lacks, so a person loads them all at once. */
export function assertStateFigures(figures: UsStateFigures): void {
  const missing = figures.needed.filter((n) => figures.values[n] === undefined);
  if (missing.length > 0) throw stateFiguresNotLoaded(figures, missing);
}

function stateFiguresNotLoaded(figures: UsStateFigures, missing: readonly StateFigure[]): AppError {
  const text: KeyedText = {
    key: 'error.US_STATE_FIGURES_NOT_LOADED',
    params: { state: figures.state, year: figures.onDate.slice(0, 4), date: figures.onDate },
    lists: { missing: { join: ', ', items: missing.map((n) => stateKey(n, figures.state)) } },
  };
  return new AppError(422, 'US_STATE_FIGURES_NOT_LOADED', text);
}
