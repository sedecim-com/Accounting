import {
  LegalParameterUnavailableError,
  type LegalParameterInForce,
} from '../../src/services/jurisdiction/legal-parameters.js';
import { LEGAL_PARAMETERS_SEED } from '../../src/services/jurisdiction/legal-parameters-seed.js';

/**
 * MNE-001-326 · The Mexican rows of the law seed, read in memory with the rule of
 * `legalParameterAt`: the greatest date of entry not after the date asked, or it
 * throws. For a unit test that classifies a CFDI whose questions read the LISR
 * (the cash limit, the restaurant rate) without a database.
 */
export async function seedLawReader(key: string, onDate: string): Promise<LegalParameterInForce> {
  const rows = LEGAL_PARAMETERS_SEED.filter((p) => p.jurisdiction === 'MX' && p.key === key);
  const row = rows.filter((p) => p.effectiveFrom <= onDate).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
  if (!row) {
    throw new LegalParameterUnavailableError('MX', key, onDate, rows.length ? 'not_yet_in_force' : 'never_loaded', `${key} not in the seed on ${onDate}`);
  }
  return {
    jurisdiction: 'MX', key, value: row.value, unit: row.unit, effectiveFrom: row.effectiveFrom,
    sourceUrl: row.sourceUrl, sourceNote: row.sourceNote,
  };
}
