import { query } from '../../../src/database/connection.js';

/**
 * Copies the 2026 figures migration 439 loads for `state` to 1 January of `year`: synthetic,
 * for a spec that pays a worker of that state in a year whose figures no migration loads
 * (MNE-001-514 part 2). The spec declares `apartarCatalogos('legal_parameters')`, which
 * gives the table back after the file.
 */
export async function copyStateFigures(state: string, year: number): Promise<void> {
  await query(
    `INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
     SELECT jurisdiction, key, make_date($2, 1, 1), value, unit, source_url, 'Synthetic: the 2026 row, copied by a test.'
       FROM legal_parameters
      WHERE jurisdiction = 'US' AND right(key, 3) = '.' || $1 AND effective_from = DATE '2026-01-01'
        AND key ~ '^(suta|sdi|sit)[.]'`,
    [state, year]
  );
}
