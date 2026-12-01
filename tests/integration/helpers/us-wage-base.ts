import { query } from '../../../src/database/connection.js';

/**
 * MNE-001-275 · FICA and the W-2 read `ss.wage_base` from legal_parameters and
 * refuse without it. No migration loads it yet (its SSA source has to be read
 * first), so a spec that runs a US paycheck puts a SYNTHETIC row in force and
 * declares `apartarCatalogos('legal_parameters')`, which gives the table back.
 */
export const SYNTHETIC_WAGE_BASE_URL = 'test://mne-001-275/synthetic-wage-base';

/** Leaves exactly one `ss.wage_base` row, in force from `effectiveFrom`. */
export async function syntheticWageBase(effectiveFrom: string, value: string): Promise<void> {
  await noWageBase();
  await query(
    `INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
     VALUES ('US', 'ss.wage_base', $1, $2, 'USD', $3, 'A synthetic row for a test: not law.')`,
    [effectiveFrom, value, SYNTHETIC_WAGE_BASE_URL]
  );
}

/** No `ss.wage_base` row at all. */
export async function noWageBase(): Promise<void> {
  await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'US' AND key = 'ss.wage_base'`);
}
