import { describe, it, expect, vi, beforeEach } from 'vitest';
import { clienteFalso, type ClienteFalso } from '../helpers/fake-pg.js';
import { asientoFalso, lineaFalsa, ID } from '../helpers/entidades.js';
import type { AccountingError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-866 · THE ENGINE REFUSES A LINE WITHOUT ITS ORIGIN ON A MARKED ACCOUNT.
//
// An account the firm marked as a monetary item in its currency
// (`account set <code> monetary=true`, accounts.fx_monetary, migration 369)
// is revalued at the close from its lines' FX columns. A line on it without
// its amount in that currency, or in another one, would leave a balance the
// revaluation cannot measure, so it is refused by key before a folio is drawn.
// The marked accounts come with the period statement: no entry pays one more.
// Three writers are exempt by marks only the engine sets: a reversal, the
// revaluation's own entry, and a line of the sub-cent adjustment.
// ============================================================

const { harness } = vi.hoisted(() => ({ harness: { current: null as ClienteFalso | null } }));

vi.mock('../../src/database/connection.js', () => ({
  withTransaction: vi.fn(async (fn: (c: unknown) => unknown) => fn(harness.current!.client)),
  query: vi.fn(),
  currentTenant: vi.fn(() => 'tenant-1'),
}));
// Whose accounts a draft may name is tests/database/scope-ids-of-entity.spec.ts.
vi.mock('../../src/database/scope.js', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  requireIdsOfEntity: vi.fn(async () => {}),
}));
vi.mock('../../src/services/blockchain/orchestrator.js', () => ({
  blockchainOrchestrator: { attestJournalEntry: vi.fn(async () => undefined) },
}));

import { createJournalEntry } from '../../src/services/accounting/posting.js';
import {
  SUBCENT_ADJUSTMENT_PRODUCER,
  subcentAdjustmentReference,
} from '../../src/services/accounting/subcent-census.js';

const LOAN = { id: ID.cuentaB, code: '2510', currency: 'USD' };

/** A draft's whole path; the period statement brings the functional currency and the marked accounts. */
function rules(monetary: unknown[] = [LOAN]) {
  return clienteFalso([
    { cuando: /FROM fiscal_periods/, responde: { rows: [{ id: ID.periodo, functional_currency: 'MXN', monetary }] } },
    { cuando: /INSERT INTO entity_sequences/, responde: { rows: [{ value: '7' }] } },
    { cuando: /INSERT INTO journal_entries/, responde: {} },
    { cuando: /INSERT INTO journal_entry_lines/, responde: {} },
    { cuando: /SELECT \* FROM journal_entries WHERE id/, responde: { rows: [asientoFalso()] } },
    { cuando: /SELECT \* FROM journal_entry_lines WHERE journal_entry_id/, responde: { rows: [lineaFalsa()] } },
    { cuando: /SELECT tenant_id FROM legal_entities/, responde: { rows: [{ tenant_id: 'tenant-1' }] } },
    { cuando: /INSERT INTO audit_log/, responde: {} },
  ]);
}

// By hand: USD 10,000.00 at 18.50 is 185,000.00.
const usd = { currency_code: 'USD', foreign_credit: '10000.0000', exchange_rate: '18.5000000000' };
const loan = (origin: Record<string, string> = usd) => [
  { account_id: ID.cuentaA, debit_amount: '185000.00', credit_amount: null, description: 'bank' },
  { account_id: ID.cuentaB, debit_amount: null, credit_amount: '185000.00', description: 'USD loan', ...origin },
];

const create = (lines: Parameters<typeof createJournalEntry>[4], options?: Parameters<typeof createJournalEntry>[6]) =>
  createJournalEntry(ID.entidad, '2026-08-10', 'standard' as never, 'USD loan', lines, ID.usuario, options);

const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as AccountingError);

beforeEach(() => {
  harness.current = null;
});

describe('createJournalEntry · a line on an account marked monetary in its currency', () => {
  it('without its origin is refused by key, naming the line, the account and the currency, before a folio is drawn', async () => {
    const cf = (harness.current = rules());
    const e = await refusal(create(loan({})));
    expect(e).toMatchObject({
      code: 'LINE_WITHOUT_ORIGIN_ON_MONETARY_ACCOUNT',
      messageKey: {
        key: 'error.LINE_WITHOUT_ORIGIN_ON_MONETARY_ACCOUNT',
        params: { line: 2, account: '2510', currency: 'USD', stated: 'none', description: 'USD loan' },
      },
    });
    expect(e!.message).toMatch(/^Line 2 of "USD loan" posts to 2510, marked as a monetary item in USD, and states no amount in a foreign currency\./);
    expect(e!.localized('es')).toMatch(/^El renglón 2 de «USD loan» va a la cuenta 2510/);
    expect(cf.coincidencias(/INSERT INTO entity_sequences/)).toHaveLength(0);
    expect(cf.coincidencias(/INSERT INTO journal_entr/)).toHaveLength(0);
  });

  it('in another currency is refused the same way, naming the currency it states', async () => {
    harness.current = rules();
    const e = await refusal(create(loan({ currency_code: 'EUR', foreign_credit: '10000.0000', exchange_rate: '18.5000000000' })));
    expect(e?.messageKey).toMatchObject({ params: { line: 2, currency: 'USD', stated: 'EUR' } });
  });

  it('in its currency is posted, and the marks ride on the period statement', async () => {
    const cf = (harness.current = rules());
    await create(loan());
    expect(cf.coincidencias(/INSERT INTO journal_entry_lines/)).toHaveLength(2);
    expect(cf.coincidencias(/fx_monetary/)).toHaveLength(1);
    expect(cf.coincidencias(/FROM fiscal_periods/)[0].sql).toMatch(/fx_monetary IS TRUE/);
  });

  it('with no marked account among the lines, a peso entry posts as before', async () => {
    const cf = (harness.current = rules([]));
    await create(loan({}));
    expect(cf.coincidencias(/INSERT INTO journal_entry_lines/)).toHaveLength(2);
  });

  it('exempts the mirror of a posted entry, the revaluation entry and the sub-cent adjustment line', async () => {
    let cf = (harness.current = rules());
    await create(loan({}), { isReversal: true, reversesEntryId: ID.asiento, reference: 'JE-2026-00001' });
    expect(cf.coincidencias(/INSERT INTO journal_entry_lines/)).toHaveLength(2);

    cf = harness.current = rules();
    await create(loan({}), { sourceType: 'fx_revaluation', sourceId: ID.periodo });
    expect(cf.coincidencias(/INSERT INTO journal_entry_lines/)).toHaveLength(2);

    cf = harness.current = rules();
    const tagged = loan({}).map((l) => ({ ...l, tags: { producer: SUBCENT_ADJUSTMENT_PRODUCER } }));
    await create(tagged, { reference: subcentAdjustmentReference(ID.entidad) });
    expect(cf.coincidencias(/INSERT INTO journal_entry_lines/)).toHaveLength(2);
  });

  it('does not exempt another source type, nor the adjustment producer without its reference', async () => {
    harness.current = rules();
    expect((await refusal(create(loan({}), { sourceType: 'closing' })))?.code).toBe('LINE_WITHOUT_ORIGIN_ON_MONETARY_ACCOUNT');

    harness.current = rules();
    const tagged = loan({}).map((l) => ({ ...l, tags: { producer: SUBCENT_ADJUSTMENT_PRODUCER } }));
    expect((await refusal(create(tagged)))?.code).toBe('LINE_WITHOUT_ORIGIN_ON_MONETARY_ACCOUNT');
  });
});
