import { describe, it, expect, vi, beforeEach } from 'vitest';
import type pg from 'pg';

/**
 * MNE-001-1047 · What each door says of an entry with a reconciled bank line,
 * and the way out it names, in the two languages. The queries themselves are
 * proved on Postgres (tests/integration/mne-001-1047-*).
 */
const { pool, disposedAssetOfEntry } = vi.hoisted(() => ({ pool: vi.fn(), disposedAssetOfEntry: vi.fn() }));
vi.mock('../../../src/database/connection.js', () => ({ query: (...a: unknown[]) => pool(...a) }));
vi.mock('../../../src/services/assets/asset-disposal-link.js', () => ({ disposedAssetOfEntry }));

import { requireUnreconciledLines, type UndoDoor } from '../../../src/services/accounting/reconciled-entry-door.js';
import { translateDomainError } from '../../../src/cli/entry-command.js';
import { CliError } from '../../../src/cli/kernel/index.js';
import { JournalEntryStatus } from '../../../src/types/index.js';
import type { AccountingError } from '../../../src/utils/errors.js';

const SCOPE = { tenantId: 't-1', entityId: 'e-1' };
const entry = (o: Record<string, unknown> = {}) => ({
  id: 'je-1', entity_id: 'e-1', entry_number: 'JE-1', status: JournalEntryStatus.POSTED, reversed_by_entry_id: null, source_type: null, source_id: null, ...o,
});
const line = (o: Record<string, unknown> = {}) => ({
  entry: 'JE-1', account: 'Operativa', currency: 'MXN', seal: 'g-1', match: 'm-1', day: '2026-07-15', amount: '-58.00',
  session: null, session_status: null, posted_by_session: false, ...o,
});
const refusal = async (rows: unknown[], door: UndoDoor): Promise<AccountingError> => {
  pool.mockResolvedValue({ rows });
  return (await requireUnreconciledLines(null, SCOPE, [entry()], door).catch((e: unknown) => e)) as AccountingError;
};

beforeEach(() => {
  pool.mockReset();
  disposedAssetOfEntry.mockReset().mockResolvedValue(null);
});

describe('requireUnreconciledLines', () => {
  it('names the account, the movement and the match, and the two ways out', async () => {
    const e = await refusal([line()], 'reverse');
    expect(e).toMatchObject({ code: 'ENTRY_LINE_RECONCILED', statusCode: 422 });
    expect(e.message).toContain('JE-1, in Operativa, the movement 2026-07-15 -58.00 MXN (match m-1)');
    expect(e.message).toContain('mnemosine bank match unapply m-1 --reason <code>');
    expect(e.message).toContain('repeat with --keep-match (keep_match over REST)');
    expect(e.message).toContain('Nothing was written.');
    expect(e.localized('es')).toContain('JE-1, en Operativa, el movimiento 2026-07-15 -58.00 MXN (cotejo m-1)');
  });

  it('a void has no option: it points to the reversal that has it', async () => {
    const e = await refusal([line()], 'void');
    expect(e.message).toContain('mnemosine entry reverse JE-1 --keep-match');
    expect(e.message).not.toContain('repeat with');
  });

  it('a signed session is reopened first, and named', async () => {
    const e = await refusal([line({ session: 's-1', session_status: 'approved' })], 'restore');
    expect(e.message).toContain('(reconciliation s-1, approved)');
    expect(e.message).toMatch(/bank reconciliation reopen s-1 .*bank match unapply m-1/);
    const open = await refusal([line({ session: 's-1', session_status: 'balanced' })], 'restore');
    expect(open.message).not.toContain('reconciliation reopen');
  });

  it('an entry its reconciliation posted is undone by reopening it, with no match to undo by hand', async () => {
    const e = await refusal([line({ session: 's-1', session_status: 'posted', posted_by_session: true })], 'reverse');
    expect(e.message).toContain('bank reconciliation reopen s-1');
    expect(e.message).not.toContain('match unapply');
  });

  it('a seal with no live match gives no command that would fail', async () => {
    const e = await refusal([line({ match: null, day: null, amount: null })], 'reverse');
    expect(e.message).toContain('JE-1, in Operativa, sealed with no live match');
    expect(e.message).toContain('The line of JE-1 has no match to undo.');
    expect(e.message).not.toContain('unapply');
    const inSession = await refusal([line({ match: null, day: null, amount: null, session: 's-1', session_status: 'in_progress' })], 'reverse');
    expect(inSession.message).toContain('sealed with no live match (reconciliation s-1, in_progress)');
  });

  it('two accounts are both named; one group of two movements asks for one command', async () => {
    const e = await refusal([
      line(), line({ match: 'm-2', day: '2026-07-16', amount: '-2.00' }), line(),
      line({ account: 'Nómina', seal: 'g-2', match: 'm-3' }),
    ], 'reverse');
    expect(e.message).toContain('Operativa, the movements 2026-07-15 -58.00 MXN, 2026-07-16 -2.00 MXN');
    expect(e.message).toContain('in Nómina');
    expect(e.message.match(/match unapply/g)).toHaveLength(2);
  });

  it('keepMatch answers every match that stays, once', async () => {
    pool.mockResolvedValue({ rows: [line(), line(), line({ match: 'm-2' })] });
    expect(await requireUnreconciledLines(null, SCOPE, [entry()], 'reverse', true)).toEqual([
      { entry: 'JE-1', bank_account: 'Operativa', group: 'g-1', matches: ['m-1', 'm-2'] },
    ]);
  });

  it('leaves to the core what the core refuses: a draft, an entry already reversed, the sale of an asset', async () => {
    const asked = (o: Record<string, unknown>) => requireUnreconciledLines(null, SCOPE, [entry(o)], 'reverse');
    expect(await asked({ status: JournalEntryStatus.DRAFT })).toEqual([]);
    expect(await asked({ reversed_by_entry_id: 'je-2' })).toEqual([]);
    expect(pool).not.toHaveBeenCalled();
    pool.mockResolvedValue({ rows: [line()] });
    disposedAssetOfEntry.mockResolvedValue('AF-1');
    expect(await asked({ source_type: 'ai_draft', source_id: 'd-1' })).toEqual([]);
    await expect(requireUnreconciledLines(null, SCOPE, [entry()], 'restore')).rejects.toMatchObject({ code: 'ENTRY_LINE_RECONCILED' });
  });

  it('on a client it locks every line, sealed or not, before it reads the seals', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ is_reconciled: false }] });
    const client = { query } as unknown as pg.PoolClient;
    expect(await requireUnreconciledLines(client, SCOPE, [entry()], 'reverse')).toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toMatch(/ORDER BY jel\.id\s+FOR UPDATE OF jel/);
    expect(query.mock.calls[0][0]).not.toMatch(/WHERE[^]*is_reconciled/);
    expect(pool).not.toHaveBeenCalled();
  });

  it('the terminal exits 5 and reads the lists of the refusal in the language of the person', async () => {
    const shown = translateDomainError(await refusal([line()], 'reverse')) as CliError;
    expect(shown).toBeInstanceOf(CliError);
    expect(shown.exitCode).toBe(5);
    expect(shown.localized('es')).toContain('JE-1, en Operativa, el movimiento 2026-07-15 -58.00 MXN (cotejo m-1)');
    expect(shown.localized('es')).toContain('deshaz primero su cotejo');
    expect(shown.localized('en')).toContain('undo its match first');
  });
});
