import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));
vi.mock('../../src/services/accounting/posting.js', () => ({ createJournalEntry: vi.fn(), attestEntryAsync: vi.fn() }));

import {
  validateDraftPayload,
  createDraft,
  approveDraft,
  canonicalDraftHash,
  diffDraftPayloads,
  DraftValidationError,
  type DraftPayload,
} from '../../src/ai/draft-service.js';
import { buildDraftTools } from '../../src/ai/tools/draft-tools.js';
import { query, withTransaction } from '../../src/database/connection.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import type { AgentContext } from '../../src/ai/context.js';

/**
 * MNE-001-1025 (#1066) · the agent's draft carries a line's foreign origin.
 *
 * By hand, MNE-001-864's loan: USD 10,000.00 at 18.50 is 10,000.00 × 18.50 =
 * 185,000.00 MXN on the bank and on the loan. 185,000.01 is refused naming
 * line 1 and the three figures, by the same check `entry create` runs.
 */

const mockQuery = query as unknown as Mock;
const mockWithTransaction = withTransaction as unknown as Mock;
const mockCreateJE = createJournalEntry as unknown as Mock;

const CTX: AgentContext = {
  entityId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  entityName: 'Acme MX',
  tenantId: 'tttttttt-tttt-tttt-tttt-tttttttttttt',
  currency: 'MXN',
  country: 'MX',
  accountingStandard: 'mx_nif',
  taxId: 'AME010101AAA',
};

const USD = { currency: 'USD', foreign_amount: 10000, exchange_rate: 18.5 };
const loan = (functional = 185000): DraftPayload => ({
  entry_date: '2026-08-10',
  description: 'USD loan received',
  lines: [
    { account_code: '1102', debit: functional, description: 'Bank', ...USD },
    { account_code: '2510', credit: functional, description: 'Loan', ...USD },
  ],
});
const FUNCTIONAL_ONLY: DraftPayload = {
  entry_date: '2026-08-10',
  description: 'Rent',
  lines: [
    { account_code: '1102', debit: 100 },
    { account_code: '2510', credit: 100 },
  ],
};

const ACCOUNTS = {
  rows: [
    { id: 'acc-1102', code: '1102', is_active: true, is_header: false, allow_manual_entries: true },
    { id: 'acc-2510', code: '2510', is_active: true, is_header: false, allow_manual_entries: true },
  ],
};
/** Period, catalog and, only when a line states an origin, the entity's functional currency. */
function mockValidation(origin = true) {
  mockQuery.mockResolvedValueOnce({ rows: [{ id: 'fp-8' }] });
  mockQuery.mockResolvedValueOnce(ACCOUNTS);
  if (origin) mockQuery.mockResolvedValueOnce({ rows: [{ functional_currency: 'MXN' }] });
}

beforeEach(() => {
  mockQuery.mockReset();
  mockCreateJE.mockReset();
  mockWithTransaction.mockReset();
});

describe('MNE-001-1025 · draft_journal_entry takes the three origin fields', () => {
  it('the tool keeps currency, foreign_amount and exchange_rate on each line', () => {
    const tool = buildDraftTools(CTX, { model: 'm' } as never).find((t) => t.name === 'draft_journal_entry')!;
    const parsed = tool.parse({ ...loan(), confidence: 0.9, reasoning: 'loan contract' }) as DraftPayload;
    expect(parsed.lines[0]).toMatchObject(USD);
    const told = JSON.stringify((tool as unknown as { input_schema: unknown }).input_schema);
    for (const field of ['currency', 'foreign_amount', 'exchange_rate']) expect(told).toContain(`"${field}"`);
  });
});

describe('MNE-001-1025 · the draft is checked to the cent, as entry create', () => {
  it('accepts the loan: 10,000.00 × 18.50 = 185,000.00', async () => {
    mockValidation();
    const v = await validateDraftPayload(CTX.entityId, loan());
    expect(v.errors).toEqual([]);
  });

  it('refuses 185,000.01, naming line 1 and the three figures', async () => {
    mockValidation();
    const v = await validateDraftPayload(CTX.entityId, loan(185000.01));
    expect(v.errors.join('\n')).toMatch(
      /Line 1: 10000 USD at 18\.5 is 185000\.00 MXN, rounded half-up to the minor unit, but the line states 185000\.01\./
    );
  });

  it('refuses an incomplete origin, naming what is missing', async () => {
    mockValidation();
    const payload = loan();
    delete payload.lines[1].exchange_rate;
    const v = await validateDraftPayload(CTX.entityId, payload);
    expect(v.errors.join('\n')).toMatch(/Line 2.*exchange_rate/);
  });

  it('a draft in pesos reads no functional currency', async () => {
    mockValidation(false);
    const v = await validateDraftPayload(CTX.entityId, FUNCTIONAL_ONLY);
    expect(v.errors).toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it('a draft linked to a CFDI states no origin: its CFDI is the origin', async () => {
    mockValidation();
    await expect(
      createDraft(CTX, { payload: loan(), confidence: 0.9, reasoning: 'r', model: 'm', preRegistrationId: 'pre-1' })
    ).rejects.toThrow(DraftValidationError);
    mockValidation();
    const v = await validateDraftPayload(CTX.entityId, loan(), { linkedToCfdi: true });
    expect(v.errors.join('\n')).toMatch(/Line 1: .*CFDI/);
  });
});

describe('MNE-001-1025 · approving the draft posts the origin', () => {
  const mockClientQuery = vi.fn();
  const approve = async (payload: DraftPayload) => {
    mockClientQuery.mockReset();
    mockWithTransaction.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) => fn({ query: mockClientQuery }));
    mockClientQuery.mockResolvedValueOnce({ rows: [{ id: 'd-1', entity_id: CTX.entityId, status: 'pending_review', payload }] });
    mockCreateJE.mockResolvedValueOnce({ id: 'je-1', entry_number: 'JE-2026-00001' });
    mockClientQuery.mockResolvedValueOnce({ rowCount: 1, rows: [] });
    await approveDraft(CTX, 'd-1', { userId: 'u-1', email: 'a@b.mx' });
    return mockCreateJE.mock.calls[0][4] as unknown;
  };

  it('each line posts its four FX columns, the dollars on its own side', async () => {
    mockValidation();
    expect(await approve(loan())).toEqual([
      { account_id: 'acc-1102', debit_amount: '185000.00', credit_amount: null, description: 'Bank',
        currency_code: 'USD', foreign_debit: '10000', foreign_credit: null, exchange_rate: '18.5' },
      { account_id: 'acc-2510', debit_amount: null, credit_amount: '185000.00', description: 'Loan',
        currency_code: 'USD', foreign_debit: null, foreign_credit: '10000', exchange_rate: '18.5' },
    ]);
  });

  it('a line in pesos posts the same object as before', async () => {
    mockValidation(false);
    expect(await approve(FUNCTIONAL_ONLY)).toEqual([
      { account_id: 'acc-1102', debit_amount: '100.00', credit_amount: null, description: 'Rent' },
      { account_id: 'acc-2510', debit_amount: null, credit_amount: '100.00', description: 'Rent' },
    ]);
  });
});

describe('MNE-001-1025 · the reviewer approves the origin too', () => {
  it('a draft without an origin hashes as before (the pinned digest of a peso draft)', () => {
    // Recorded on develop 464af0bf, before the origin existed.
    const before = 'f034f342f99da253d89bd66e86249d6d2d8f9d9ed430e6f99ec81ca360af682c';
    expect(canonicalDraftHash(FUNCTIONAL_ONLY)).toBe(before);
    expect(canonicalDraftHash({ ...FUNCTIONAL_ONLY, lines: FUNCTIONAL_ONLY.lines.map((l) => ({ ...l, currency: undefined })) })).toBe(before);
  });

  it('a changed rate changes the hash and shows in the diff', () => {
    const moved = loan();
    moved.lines[0] = { ...moved.lines[0], exchange_rate: 18.6 };
    expect(canonicalDraftHash(moved)).not.toBe(canonicalDraftHash(loan()));
    expect(diffDraftPayloads(loan(), moved)).toEqual(['line 1 exchange_rate: 18.5 → 18.6']);
    expect(diffDraftPayloads(loan(), loan())).toEqual([]);
  });

  it('adding an origin to a peso line changes the hash', () => {
    const stated = { ...FUNCTIONAL_ONLY, lines: [{ ...FUNCTIONAL_ONLY.lines[0], ...USD }, FUNCTIONAL_ONLY.lines[1]] };
    expect(canonicalDraftHash(stated)).not.toBe(canonicalDraftHash(FUNCTIONAL_ONLY));
    expect(diffDraftPayloads(FUNCTIONAL_ONLY, stated)).toEqual([
      'line 1 currency: (none) → "USD"', 'line 1 foreign_amount: (none) → 10000', 'line 1 exchange_rate: (none) → 18.5',
    ]);
  });
});
