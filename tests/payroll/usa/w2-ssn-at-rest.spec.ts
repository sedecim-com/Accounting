import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// MNE-001-282 · The stored W-2 keeps the SSN truncated, as the IRS allows on
// employee copies (General Instructions for Forms W-2 and W-3 (2026): «replace
// the first five digits of the nine-digit number with asterisks (*) or Xs»),
// and the full SSN is decrypted from employees.ssn_encrypted when served.
// Fake test numbers only.
// ============================================================

// The W-2 is saved through saveOneFiling (MNE-001-641), whose transaction
// client runs on the same mocked query.
vi.mock('../../../src/database/connection.js', () => {
  const query = vi.fn();
  return { query, withTransaction: vi.fn((fn: (c: { query: typeof query }) => unknown) => fn({ query })) };
});
vi.mock('../../../src/database/scope.js', () => ({ requireByIdInScope: vi.fn() }));
vi.mock('../../../src/utils/encryption.js', () => ({ decrypt: vi.fn((c: string) => (c === 'enc-0282' ? '000-00-0282' : '000-00-9999')) }));
vi.mock('../../../src/services/jurisdiction/legal-parameters.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/jurisdiction/legal-parameters.js')>(
    '../../../src/services/jurisdiction/legal-parameters.js'
  );
  return { ...actual, legalParameterAt: vi.fn() };
});

import { generateW2, maskSsn, withEmployeeSsn, type W2Data } from '../../../src/services/payroll/usa/forms/w2-generator.js';
import { query } from '../../../src/database/connection.js';
import { requireByIdInScope } from '../../../src/database/scope.js';
import { legalParameterAt } from '../../../src/services/jurisdiction/legal-parameters.js';
import type { Scope } from '../../../src/database/scope.js';

const mockQuery = query as unknown as Mock;
const scope = { tenantId: 't-1', entityIds: ['e-1'] } as unknown as Scope;

beforeEach(() => {
  mockQuery.mockReset();
  (legalParameterAt as unknown as Mock).mockResolvedValue({
    jurisdiction: 'US', key: 'ss.wage_base', value: '184500.0000', unit: 'USD',
    effectiveFrom: '2026-01-01', sourceUrl: 'test://mne-001-282', sourceNote: null,
  });
  (requireByIdInScope as unknown as Mock).mockResolvedValue({
    id: 'emp-1', ssn_encrypted: 'enc-0282', first_name: 'Ana', last_name: 'Sample', address_line1: null, city: null,
    state_province: null, postal_code: null, entity_id: 'e-1', work_state: 'TX', work_city: null,
  });
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM legal_entities')) return { rows: [{ tax_id: '00-0000000', name: 'Sample Co', address_line1: null, city: null, state_province: null, postal_code: null }] };
    if (sql.includes('FROM paychecks')) return { rows: [{
      box1: '1000.00', box2: '100.00', box3: '1000.00', box4: '62.00', box5: '1000.00', box6: '14.50',
      code_d: '0', code_w: '0', code_aa: '0', code_dd: '0', retirement_plan: false, box16: '0', box17: '0', box18: '0', box19: '0', sdi: '0',
    }] };
    if (sql.includes('RETURNING id')) return { rows: [{ id: 'filing-1' }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
});

describe('maskSsn', () => {
  it.each([
    ['000-00-0282', 'XXX-XX-0282'],
    ['000001283', 'XXX-XX-1283'],
    ['XXX-XX-1284', 'XXX-XX-1284'],
    ['***-**-1285', 'XXX-XX-1285'],
    ['', ''],
    ['12', ''],
  ])('%s is stored as «%s»', (ssn, stored) => {
    expect(maskSsn(ssn)).toBe(stored);
  });
});

describe('generateW2 stores the truncated SSN and answers the full one', () => {
  it('the row written to tax_form_filings carries XXX-XX-0282 and no clear SSN', async () => {
    const w2 = await generateW2('emp-1', 2026, scope);
    expect(w2.employee.ssn).toBe('000-00-0282');

    const insert = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO tax_form_filings'));
    expect(insert, 'no W-2 row was written').toBeDefined();
    const stored = JSON.parse(String((insert![1] as unknown[])[5])) as W2Data;
    expect(stored.employee.ssn).toBe('XXX-XX-0282');
    expect(JSON.stringify(stored)).not.toMatch(/\d{3}-?\d{2}-?\d{4}/);
    // Everything else is the W-2 the caller got, which also names its filing (MNE-001-982).
    const { filing, ...served } = w2;
    expect(filing).toEqual({ id: 'filing-1', action: 'created' });
    expect({ ...stored, employee: { ...stored.employee, ssn: w2.employee.ssn } }).toEqual(served);
  });

  it('an employee with no SSN on file stores and answers an empty SSN', async () => {
    (requireByIdInScope as unknown as Mock).mockResolvedValueOnce({
      id: 'emp-1', ssn_encrypted: null, first_name: 'Ana', last_name: 'Sample', address_line1: null, city: null,
      state_province: null, postal_code: null, entity_id: 'e-1', work_state: 'TX', work_city: null,
    });
    const w2 = await generateW2('emp-1', 2026, scope);
    expect(w2.employee.ssn).toBe('');
    const insert = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO tax_form_filings'));
    expect((JSON.parse(String((insert![1] as unknown[])[5])) as W2Data).employee.ssn).toBe('');
  });
});

describe('withEmployeeSsn decrypts at the moment of serving', () => {
  const stored = {
    tax_year: 2026,
    employer: { ein: '00-0000000', name: 'Sample Co', address: '' },
    employee: { ssn: 'XXX-XX-0282', first_name: 'Ana', last_name: 'Sample', address: '' },
    box_1_wages: 1000,
  } as unknown as W2Data;

  it('puts the employee SSN back and leaves the stored object as it was', () => {
    const served = withEmployeeSsn(stored, 'enc-0282');
    expect(served.employee.ssn).toBe('000-00-0282');
    expect(served.box_1_wages).toBe(1000);
    expect(stored.employee.ssn).toBe('XXX-XX-0282');
  });

  it('with no SSN on file it serves an empty SSN, never the stored digits', () => {
    expect(withEmployeeSsn(stored, null).employee.ssn).toBe('');
  });
});
