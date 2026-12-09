import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// MNE-001-275 · Box 3 of the W-2 is capped at the wage base of
// legal_parameters, the same row FICA reads, and refuses by key without it.
// ============================================================

// The W-2 is saved through saveOneFiling (MNE-001-641), whose transaction
// client runs on the same mocked query.
vi.mock('../../../src/database/connection.js', () => {
  const query = vi.fn();
  return { query, withTransaction: vi.fn((fn: (c: { query: typeof query }) => unknown) => fn({ query })) };
});
vi.mock('../../../src/database/scope.js', () => ({ requireByIdInScope: vi.fn() }));
vi.mock('../../../src/utils/encryption.js', () => ({ decrypt: vi.fn(() => '000-00-0000') }));
vi.mock('../../../src/services/jurisdiction/legal-parameters.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/jurisdiction/legal-parameters.js')>(
    '../../../src/services/jurisdiction/legal-parameters.js'
  );
  return { ...actual, legalParameterAt: vi.fn() };
});

import { generateW2 } from '../../../src/services/payroll/usa/forms/w2-generator.js';
import { query } from '../../../src/database/connection.js';
import { requireByIdInScope } from '../../../src/database/scope.js';
import {
  legalParameterAt,
  LegalParameterUnavailableError,
} from '../../../src/services/jurisdiction/legal-parameters.js';
import type { Scope } from '../../../src/database/scope.js';

const mockQuery = query as unknown as Mock;
const mockLaw = legalParameterAt as unknown as Mock;
const scope = { tenantId: 't-1', entityIds: ['e-1'] } as unknown as Scope;

/** Twenty paychecks of 10,000.00 in 2026 at 6.2 % up to 184,500: 11,439.00 withheld. */
const totals = {
  box1: '200000.00', box2: '30000.00', box3: '200000.00', box4: '11439.00',
  box5: '200000.00', box6: '2900.00', code_d: '0', code_w: '0', code_aa: '0', code_dd: '0', retirement_plan: false,
  box16: '0', box17: '0', box18: '0', box19: '0', sdi: '0',
};

beforeEach(() => {
  mockQuery.mockReset();
  mockLaw.mockReset();
  (requireByIdInScope as unknown as Mock).mockResolvedValue({
    id: 'emp-1', ssn_encrypted: 'x', first_name: 'Ana', last_name: 'Sample', address_line1: null, city: null,
    state_province: null, postal_code: null, entity_id: 'e-1', work_state: 'TX', work_city: null,
  });
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM legal_entities')) return { rows: [{ tax_id: '00-0000000', name: 'Sample Co', address_line1: null, city: null, state_province: null, postal_code: null }] };
    if (sql.includes('FROM paychecks')) return { rows: [totals] };
    if (sql.includes('RETURNING id')) return { rows: [{ id: 'filing-1' }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
});

describe('W-2 box 3 and the wage base (MNE-001-275)', () => {
  it('a 2026 W-2 of 200,000 gives box 3 = 184,500.00 and box 4 = 11,439.00', async () => {
    mockLaw.mockResolvedValue({
      jurisdiction: 'US', key: 'ss.wage_base', value: '184500.0000', unit: 'USD',
      effectiveFrom: '2026-01-01', sourceUrl: 'test://mne-001-275', sourceNote: null,
    });
    const w2 = await generateW2('emp-1', 2026, scope);
    expect(w2.box_3_ss_wages).toBe(184500);
    expect(w2.box_3_ss_wages.toFixed(2)).toBe('184500.00');
    expect(w2.box_4_ss_withheld.toFixed(2)).toBe('11439.00');
    expect(w2.box_5_medicare_wages).toBe(200000);
    expect(mockLaw).toHaveBeenCalledWith('US', 'ss.wage_base', '2026-12-31');
  });

  it('reads the wage base of the W-2 year, on its last day', async () => {
    mockLaw.mockResolvedValue({
      jurisdiction: 'US', key: 'ss.wage_base', value: '176100.0000', unit: 'USD',
      effectiveFrom: '2025-01-01', sourceUrl: 'test://mne-001-275', sourceNote: null,
    });
    const w2 = await generateW2('emp-1', 2025, scope);
    expect(mockLaw).toHaveBeenCalledWith('US', 'ss.wage_base', '2025-12-31');
    expect(w2.box_3_ss_wages).toBe(176100);
  });

  it('without a wage base in force it refuses by key and files nothing', async () => {
    mockLaw.mockRejectedValue(new LegalParameterUnavailableError('US', 'ss.wage_base', '2024-12-31', 'never_loaded', 'none'));
    await expect(generateW2('emp-1', 2024, scope)).rejects.toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE',
      messageKey: { key: 'error.LEGAL_PARAMETER_NOT_IN_FORCE', params: { key: 'ss.wage_base', jurisdiction: 'US', date: '2024-12-31' } },
    });
    const sqls = mockQuery.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => s.includes('INSERT INTO tax_form_filings'))).toBe(false);
    expect(sqls.some((s) => s.includes('FROM paychecks'))).toBe(false);
  });
});
