import type { PoolClient } from 'pg';
import type { JurisdictionCode } from './jurisdiction.js';
import { findLegalParametersAt, type LegalParameter } from './legal-parameters.js';

// ============================================================
// THE FIGURES THAT TAKE A NEW VALUE EVERY YEAR (MNE-001-1116, #1302)
//
// legal_parameters has no end date: a dated lookup answers with the last row in force, so
// a figure nobody loaded for the new year lets last year's rule in silence. For a figure
// whose publisher states a value for every year the day it is due is known, and a row that
// started before that day is not the figure of the year asked about, even if the value did
// not change: a year is loaded when somebody read its publication.
//
// This only says so. Each reader decides what it means: the US state payroll refuses the
// run (state-figures.ts), and the Mexican one names the value it used and goes on
// (payroll/mx/annual-parameters.ts, MNE-001-636).
// ============================================================

/** A key of legal_parameters with the day each year ('MM-DD') its new value is due. */
export interface AnnualFigureKey {
  key: string;
  dueEachYear: string;
}

/** The row in force of an annual figure, and the due day it has not met. */
export interface AnnualFigure {
  row: LegalParameter;
  /** 'YYYY-MM-DD': the last due day, when the row started before it; null when the row is of its year. */
  missedDue: string | null;
}

/** The last `MM-DD` on or before `onDate` ('YYYY-MM-DD'). */
export function lastDueOnOrBefore(dueEachYear: string, onDate: string): string {
  const year = Number(onDate.slice(0, 4));
  return onDate.slice(5) >= dueEachYear ? `${year}-${dueEachYear}` : `${year - 1}-${dueEachYear}`;
}

/** The row in force on `onDate` of each key that has one, by key, in one statement. */
export async function annualFiguresAt(
  jurisdiction: JurisdictionCode,
  keys: readonly AnnualFigureKey[],
  onDate: string,
  client?: PoolClient
): Promise<Map<string, AnnualFigure>> {
  const rows = await findLegalParametersAt(jurisdiction, keys.map((k) => k.key), onDate, client);
  const figures = new Map<string, AnnualFigure>();
  for (const { key, dueEachYear } of keys) {
    const row = rows.get(key);
    if (row === undefined) continue;
    const due = lastDueOnOrBefore(dueEachYear, onDate);
    figures.set(key, { row, missedDue: row.effectiveFrom < due ? due : null });
  }
  return figures;
}
