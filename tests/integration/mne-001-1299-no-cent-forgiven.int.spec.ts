import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { closeDatabase, enterTenant, query } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { insertLegacyPostedEntry } from './helpers/legacy-entry.js';
import { createJournalEntry, drainAttestations, postJournalEntry, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { checkExistingEntry } from '../../src/services/accounting/journal-entry-service.js';
import { getPeriodCloseStatus } from '../../src/services/accounting/period-close.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import { JournalEntryType, type JournalEntry } from '../../src/types/index.js';
import type { AccountingError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1299 (#1530) · THE CENT THAT PASSED.
//
// Two places forgave 0.01: the trial balance box of the close (with its
// explanation) and the currency rule of a stored entry. Every door that writes
// a line converts it exactly since MNE-001-862, so the wrong rows here are
// inserted as they would sit in a database, never through an engine.
// Every party is synthetic.
// ============================================================

let f: Fixture;

/** An entry of USD `foreign` at `rate` stored at `booked` pesos, posted or a draft. */
const stored = (foreign: string, rate: string, booked: string, posted: boolean): Promise<JournalEntry> =>
  insertLegacyPostedEntry({
    entityId: f.entityId, date: '2026-03-10', entryType: JournalEntryType.STANDARD, userId: f.userId, posted,
    description: `USD ${foreign} at ${rate}`,
    lines: [
      { account_id: f.cuentas['6100'], debit_amount: booked, credit_amount: null, description: 'expense',
        currency_code: 'USD', foreign_debit: foreign, exchange_rate: rate },
      { account_id: f.cuentas['2140'], debit_amount: null, credit_amount: booked, description: 'accrued' },
    ],
  });
const check = (e: JournalEntry) => checkExistingEntry(f.entityId, e.entry_number, { language: 'en' });
const refusal = (e: JournalEntry): Promise<AccountingError | null> =>
  postJournalEntry(e.id, f.userId).then(() => null, (x: unknown) => x as AccountingError);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1299 no cent forgiven');
  enterTenant(f.tenantId);
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('a stored line in another currency', () => {
  it('1.00 at 18.50 stored at 18.51 is refused by entry check and by entry post, with both figures', async () => {
    const draft = await stored('1.0000', '18.5000', '18.5100', false);
    const said = /Expected 18\.5000, got 18\.5100/;
    expect(await check(draft)).toMatchObject({ isValid: false, errors: [expect.stringMatching(said)] });
    const e = await refusal(draft);
    expect(e?.code).toBe('VALIDATION_FAILED');
    expect(e?.message).toMatch(said);
  });

  it('100.00 at 18.12345 stored at 1,812.35 posts; at 1,812.34 it does not', async () => {
    expect(await refusal(await stored('100.0000', '18.1234500000', '1812.3500', false))).toBeNull();
    expect((await refusal(await stored('100.0000', '18.1234500000', '1812.3400', false)))?.code).toBe('VALIDATION_FAILED');
  });

  it('a line posted at four decimals before the cent rule still checks, and so does its mirror', async () => {
    const before = await stored('100.0000', '18.1234500000', '1812.3450', true);
    expect(await check(before)).toMatchObject({ isValid: true, errors: [] });
    const mirror = await reverseJournalEntry(before.id, f.userId, { reversalDate: '2026-03-11', reason: 'synthetic' });
    expect(await check(mirror)).toMatchObject({ isValid: true, errors: [] });
  });

  it('as a draft it keeps the refusal that names its way out', async () => {
    const draft = await stored('33.3500', '17.1141000000', '570.7552', false);
    expect(await check(draft)).toMatchObject({ isValid: true });
    expect((await refusal(draft))?.messageKey?.key).toBe('error.LINE_FINER_THAN_MINOR_UNIT.draft');
  });
});

describe('the trial balance of the period', () => {
  const read = async () => {
    const status = await getPeriodCloseStatus(f.periodos[5], f.entityId, undefined, 'en');
    return {
      box: status.checklist.find((c) => c.codigo === 'trial-balance'),
      blocking: status.blocking_issues.filter((b) => /out of balance/i.test(b)),
      explained: await explainCloseCheck(f.entityId, f.periodos[5], 'trial-balance', { language: 'en' }),
    };
  };
  const shift = (by: string) =>
    query(
      `UPDATE account_balances SET credit_total = credit_total + $4::numeric
        WHERE entity_id = $1 AND fiscal_period_id = $2 AND account_id = $3`,
      [f.entityId, f.periodos[5], f.cuentas['2140'], by]
    );

  beforeAll(async () => {
    await createJournalEntry(
      f.entityId, '2026-05-10', JournalEntryType.ADJUSTING, 'Synthetic accrual',
      [
        { account_id: f.cuentas['6100'], debit_amount: '100.00', credit_amount: null, description: 'expense' },
        { account_id: f.cuentas['2140'], debit_amount: null, credit_amount: '100.00', description: 'accrued' },
      ],
      f.userId, { sourceType: 'provision', autoPost: true }
    );
  }, 120_000);

  it('100.00 against 100.00 passes', async () => {
    const { box, blocking, explained } = await read();
    expect(box).toMatchObject({ is_complete: true });
    expect(blocking).toEqual([]);
    expect(explained.total).toBe(0);
  });

  it.each(['0.0100', '0.0001'])('a difference of %s blocks, and the explanation gives the same figure', async (gap) => {
    await shift(`-${gap}`);
    try {
      const { box, blocking, explained } = await read();
      expect(box).toMatchObject({ is_complete: false, severity: 'blocking', details: `Out of balance by ${gap}` });
      expect(blocking).toHaveLength(1);
      expect(explained.renglones).toEqual([expect.objectContaining({ debit_total: '100.0000', difference: gap })]);
    } finally {
      await shift(gap);
    }
  });
});
