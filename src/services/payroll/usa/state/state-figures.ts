import { annualFiguresAt, type AnnualFigure } from '../../../jurisdiction/annual-figures.js';
import { isLegalFigure } from '../../../jurisdiction/legal-parameters.js';
import { getBrackets } from '../../tax-engine/tax-tables.js';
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
// A figure answers only for its own year (MNE-001-1116, #1302): the agencies publish them
// for each calendar year, so on a pay date of 2027 a row of 2026 counts as missing, and the
// refusal says since when it rules. What decides is the pay date, not the period's label.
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

/** Every figure is due on 1 January: the states publish them by calendar year. */
const DUE_EACH_YEAR = '01-01';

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

/** The states of NEEDED that withhold income tax by a table of tax_tables, which a year needs too. */
const WITHHOLDS_BY_TABLE = new Set(['CA', 'NY']);

/** What a state has for the year of a pay date: a figure with no usable row of that year is absent, never zero. */
export interface UsStateFigures {
  state: string;
  /** 'YYYY-MM-DD', the day the figures were read on. */
  onDate: string;
  values: Partial<Record<StateFigure, number>>;
  /** 'YYYY-MM-DD': since when the last row rules, for each figure whose last row is of an earlier year. */
  since: Partial<Record<StateFigure, string>>;
  /**
   * The figures the state needs. For a state nobody has loaded, SUTA and the disability
   * rate (a row of 0 says it has none), and the flat rate when a row of it exists.
   */
  needed: readonly StateFigure[];
}

/** The figures of `state` for the year of `onDate`, in force on that day: one statement, once per run and state. */
export async function usStateFigures(state: string, onDate: string): Promise<UsStateFigures> {
  const names = Object.keys(STATE_KEYS) as StateFigure[];
  const rows = await annualFiguresAt('US', names.map((n) => ({ key: stateKey(n, state), dueEachYear: DUE_EACH_YEAR })), onDate);
  const values: UsStateFigures['values'] = {};
  const since: UsStateFigures['since'] = {};
  for (const name of names) {
    const figure = rows.get(stateKey(name, state));
    const value = figure && usableValue(figure);
    if (value === undefined) continue;
    if (figure?.missedDue) since[name] = figure.row.effectiveFrom;
    else values[name] = value;
  }
  const flat: StateFigure[] = rows.has(stateKey('sitFlatRate', state)) ? ['sitFlatRate', 'sitPersonalExemption'] : [];
  return { state, onDate, values, since, needed: NEEDED[state] ?? [...SUTA, 'sdiEmployeeRate', ...flat] };
}

/** The number a row holds; undefined for a repealed row or one that holds no figure. */
function usableValue({ row }: AnnualFigure): number | undefined {
  return row.value != null && isLegalFigure(row.value) ? Number(row.value) : undefined;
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

/**
 * Refuses once with everything the state needs and lacks for the year, its withholding table
 * included, so a person loads it all at once. A table that exists and lacks one filing status
 * is another gap, which names the status (MNE-001-353).
 */
export async function assertStateFigures(figures: UsStateFigures): Promise<void> {
  const missing = figures.needed.filter((n) => figures.values[n] === undefined);
  // The agencies' tables are loaded for `single` first: none for it is none for the year.
  const noTable = WITHHOLDS_BY_TABLE.has(figures.state)
    && (await getBrackets(`US-${figures.state}`, SIT_TABLE, figures.onDate, 'single', 'annual')).length === 0;
  if (missing.length > 0 || noTable) throw stateFiguresNotLoaded(figures, missing, noTable);
}

function stateFiguresNotLoaded(figures: UsStateFigures, missing: readonly StateFigure[], noTable = false): AppError {
  const items = missing.map((n): string | KeyedText => {
    const key = stateKey(n, figures.state);
    const since = figures.since[n];
    return since === undefined ? key : { key: 'error.US_STATE_FIGURES_NOT_LOADED.since', params: { key, since } };
  });
  if (noTable) items.push({ key: 'error.US_STATE_FIGURES_NOT_LOADED.table' });
  const text: KeyedText = {
    key: 'error.US_STATE_FIGURES_NOT_LOADED',
    params: { state: figures.state, year: figures.onDate.slice(0, 4), date: figures.onDate },
    lists: { missing: { join: ', ', items } },
  };
  return new AppError(422, 'US_STATE_FIGURES_NOT_LOADED', text);
}
