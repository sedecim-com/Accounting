/**
 * MNE-001-733 (#1369), src/services/reporting: the refusal of a trial balance
 * whose opening balances nobody carried is a key of the catalogue.
 */
import { vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), currentTenant: vi.fn(() => 'ten-1') }));
vi.mock('../../../src/services/policy/policy-service.js', () => ({
  getPolicy: vi.fn((_ctx: unknown, key: string) =>
    Promise.resolve({ key, value: key === 'anexo24_balanza_saldo_inicial' ? 'exigir_cierre_duro' : '', defined: true })
  ),
}));

import { query } from '../../../src/database/connection.js';
import { getTrialBalance } from '../../../src/services/reporting/report-service.js';
import { refusal, textsByKey, type Said, type Site } from '../../helpers/texts-by-key.js';

/** A March asked under `exigir_cierre_duro`, with nothing carried into it. */
const march = (previous?: { period_name: string; status: string }) => (): Promise<Said> => {
  (query as unknown as Mock).mockImplementation((sql: string) => {
    if (/ORDER BY end_date DESC|status\s+FROM fiscal_periods/.test(sql)) return Promise.resolve({ rows: previous ? [previous] : [] });
    if (sql.includes('FROM fiscal_periods')) {
      return Promise.resolve({ rows: [{ id: 'fp-3', period_name: 'March 2026', start_date: '2026-03-01', end_date: '2026-03-31' }] });
    }
    return Promise.resolve({ rows: [] });
  });
  return refusal(() => getTrialBalance('ent-1', { fiscalPeriodId: 'fp-3' }), 'VALIDATION_ERROR', 422);
};

const SITES: readonly Site[] = [
  ['the period before is not closed', march({ period_name: 'February 2026', status: 'soft_close' })],
  ['there is no period before', march()],
];

textsByKey('MNE-001-733', '../../fixtures/reporting/opening-balance-texts-es.json', SITES);
