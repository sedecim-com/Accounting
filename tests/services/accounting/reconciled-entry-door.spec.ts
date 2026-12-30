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
  entry: 'JE-1', account: 'Operativa', account_type: 'checking', currency: 'MXN', seal: 'g-1', line: 'l-1', line_amount: '-58.00',
  match: 'm-1', match_amount: '58.0000', movement: 'b-1', item: 'l-1', own: true, day: '2026-07-15', amount: '-58.00',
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
    expect(e.message).toContain('mnemosine entry reverse JE-1 --keep-match --reason "<why>"');
    expect(e.localized('es')).toContain('mnemosine entry reverse JE-1 --keep-match --reason "<por qué>"');
    expect(e.message).not.toContain('repeat with');
    const batch = await refusal([line()], 'batch');
    expect(batch.message).toContain('mnemosine entry reverse <number> --keep-match --reason "<why>"');
    expect(batch.localized('es')).toContain('mnemosine entry reverse <número> --keep-match --reason "<por qué>"');
  });

  it('a signed session is reopened first, and named', async () => {
    const e = await refusal([line({ session: 's-1', session_status: 'approved' })], 'restore');
    expect(e.message).toContain('(reconciliation s-1, approved)');
    expect(e.message).toMatch(/bank reconciliation reopen s-1 .*bank match unapply m-1/);
    const open = await refusal([line({ session: 's-1', session_status: 'balanced' })], 'restore');
    expect(open.message).not.toContain('reconciliation reopen');
    // Reopening a posted one reverses more than the person asked for: it is said.
    const posted = await refusal([line({ session: 's-1', session_status: 'posted' })], 'reverse');
    expect(posted.message).toMatch(/reopen s-1 --reason "<why>", which also reverses the entries it posted, and then undo the match with mnemosine bank match unapply m-1/);
    expect(posted.localized('es')).toContain('que también reversa las pólizas que contabilizó');
    expect(e.message).not.toContain('also reverses');
  });

  it('an entry its reconciliation posted is undone by reopening it, with no match to undo by hand', async () => {
    const e = await refusal([line({ session: 's-1', session_status: 'posted', posted_by_session: true })], 'reverse');
    expect(e.message).toContain('bank reconciliation reopen s-1 --reason "<why>" reverses it together with its match, and with it every other entry that reconciliation posted.');
    expect(e.message).not.toContain('match unapply');
  });

  it('one reopening per reconciliation, though its entries are in groups of their own; each match is undone', async () => {
    const signed = { session: 's-1', session_status: 'approved' };
    const second = { entry: 'JE-2', seal: 'g-2', line: 'l-2', item: 'l-2', match: 'm-2', movement: 'b-2' };
    const e = await refusal([line(signed), line({ ...signed, ...second })], 'batch');
    expect(e.message.match(/reconciliation reopen s-1/g)).toHaveLength(1);
    expect(e.localized('es')?.match(/reconciliation reopen s-1/g)).toHaveLength(1);
    expect(e.message).toMatch(/reopen s-1 .*match unapply m-1 .*match unapply m-2 /);
    // Another reconciliation is reopened too, and one still open is not.
    const two = await refusal([line(signed), line({ ...signed, ...second, session: 's-2' })], 'batch');
    expect(two.message).toMatch(/reopen s-1 .*match unapply m-1 .*reopen s-2 .*match unapply m-2 /);
    // One that posted an entry of the batch undoes it on being reopened, so it is reopened first and once.
    const posted = { session: 's-1', session_status: 'posted' };
    const own = await refusal([line(posted), line({ ...posted, ...second, posted_by_session: true })], 'batch');
    expect(own.message.match(/reconciliation reopen s-1/g)).toHaveLength(1);
    expect(own.message).toMatch(/The reconciliation s-1 posted JE-2: .*reopen s-1 .*match unapply m-1 /);
  });

  it('a seal with no live match gives no command that would fail', async () => {
    const e = await refusal([line({ match: null, movement: null, item: null, own: null, day: null, amount: null })], 'reverse');
    expect(e.message).toContain('JE-1, in Operativa, sealed with no live match');
    expect(e.message).toContain('The line of JE-1 has no match to undo.');
    expect(e.message).not.toContain('unapply');
    const inSession = await refusal([line({ match: null, movement: null, item: null, own: null, day: null, amount: null, session: 's-1', session_status: 'in_progress' })], 'reverse');
    expect(inSession.message).toContain('sealed with no live match of its own (reconciliation s-1, in_progress)');
  });

  it('two accounts are both named; one group of two movements asks for one command', async () => {
    const e = await refusal([
      line({ line_amount: '-60.00' }), line({ line_amount: '-60.00', match: 'm-2', match_amount: '2.0000', movement: 'b-2', day: '2026-07-16', amount: '-2.00' }), line({ line_amount: '-60.00' }),
      line({ account: 'Nómina', seal: 'g-2', match: 'm-3', movement: 'b-3' }),
    ], 'reverse');
    expect(e.message).toContain('Operativa, the movements 2026-07-15 -58.00 MXN, 2026-07-16 -2.00 MXN');
    expect(e.message).toContain('in Nómina');
    expect(e.message.match(/match unapply/g)).toHaveLength(2);
  });

  it('one deposit split between two entries is one movement: each says its part and that it shares the group, and one command undoes it', async () => {
    const deposit = { movement: 'b-1', day: '2026-06-16', amount: '58000.00' };
    const [sale, vat] = [{ ...deposit, match: 'm-1', match_amount: '50000.00', item: 'l-1' }, { ...deposit, match: 'm-2', match_amount: '8000.00', item: 'l-2' }];
    const [mine, its] = [{ line: 'l-1', line_amount: '50000.00' }, { entry: 'JE-2', line: 'l-2', line_amount: '8000.00' }];
    const rows = [
      line({ ...mine, ...sale }), line({ ...mine, ...vat, own: false }),
      line({ ...its, ...sale, own: false }), line({ ...its, ...vat }),
    ];
    const e = await refusal(rows, 'restore');
    expect(e.message).toContain('JE-1, in Operativa, 50000.00 MXN of the movement 2026-06-16 58000.00 MXN, in one group with another book item (match m-1)');
    expect(e.message).toContain('JE-2, in Operativa, 8000.00 MXN of the movement 2026-06-16 58000.00 MXN, in one group with another book item (match m-2)');
    expect(e.localized('es')).toContain('JE-1, en Operativa, 50000.00 MXN del movimiento 2026-06-16 58000.00 MXN, en un mismo grupo con otra partida de libros (cotejo m-1)');
    expect(e.message).not.toContain('the movements');
    expect(e.message.match(/match unapply m-\d/g)).toEqual(['match unapply m-1']);
    expect(e.message).toContain('That undoes its whole group');
    pool.mockResolvedValue({ rows });
    const group = { id: 'g-1', matches: ['m-1', 'm-2'], movements: ['b-1'] };
    expect(await requireUnreconciledLines(null, SCOPE, [entry()], 'restore', true)).toEqual([
      { entry: 'JE-1', bank_account: 'Operativa', amount: '50000.00', matched_amount: '50000.00', matches: ['m-1'], group },
      { entry: 'JE-2', bank_account: 'Operativa', amount: '8000.00', matched_amount: '8000.00', matches: ['m-2'], group },
    ]);
  });

  it('two deposits of one day and one amount are two movements', async () => {
    const e = await refusal([line({ line_amount: '-116.00' }), line({ line_amount: '-116.00', match: 'm-2', movement: 'b-2' })], 'reverse');
    expect(e.message).toContain('in Operativa, the movements 2026-07-15 -58.00 MXN, 2026-07-15 -58.00 MXN (match m-1)');
    expect(e.message).not.toContain('whole group');
  });

  // A fee adjusted in the group: the books say 100.00 and the matcher gives out the 98.00 the bank moved, in the order given.
  it.each([
    ['the first entry whole', '50.0000', '48.0000'],
    ['the second entry whole', '48.0000', '50.0000'],
    ['no adjustment, the control', '50.0000', '50.0000'],
  ])('a deposit two entries of 50.00 share says what each match takes, and apart what the books say: %s', async (_case, one, two) => {
    const deposit = { movement: 'b-1', amount: one === two ? '100.0000' : '98.0000' };
    const [m1, m2] = [{ ...deposit, match: 'm-1', match_amount: one, item: 'l-1' }, { ...deposit, match: 'm-2', match_amount: two, item: 'l-2' }];
    const [mine, its] = [{ line: 'l-1', line_amount: '50.0000' }, { entry: 'JE-2', line: 'l-2', line_amount: '50.0000' }];
    const rows = [line({ ...mine, ...m1 }), line({ ...mine, ...m2, own: false }), line({ ...its, ...m1, own: false }), line({ ...its, ...m2 })];
    const e = await refusal(rows, 'batch');
    const whole = one === two ? '100.00' : '98.00';
    for (const [n, took] of [[1, one], [2, two]] as const) {
      const [en, es] = took === '50.0000' ? ['', ''] : [' (in the books, 50.00 MXN)', ' (en libros, 50.00 MXN)'];
      const part = took.slice(0, 5);
      expect(e.message).toContain(`JE-${n}, in Operativa, ${part} MXN of the movement 2026-07-15 ${whole} MXN${en}, in one group with another book item (match m-${n})`);
      expect(e.localized('es')).toContain(`JE-${n}, en Operativa, ${part} MXN del movimiento 2026-07-15 ${whole} MXN${es}, en un mismo grupo con otra partida de libros (cotejo m-${n})`);
    }
    pool.mockResolvedValue({ rows });
    expect(await requireUnreconciledLines(null, SCOPE, [entry()], 'reverse', true)).toMatchObject([
      { entry: 'JE-1', amount: '50.00', matched_amount: one.slice(0, 5), matches: ['m-1'] },
      { entry: 'JE-2', amount: '50.00', matched_amount: two.slice(0, 5), matches: ['m-2'] },
    ]);
  });

  it('a purchase on a credit card, which its statement writes positive, is said as the statement reads and kept as the ledger does', async () => {
    const rows = [line({ account_type: 'credit-card', amount: '60.0000' })];
    const e = await refusal(rows, 'reverse');
    expect(e.message).toContain('JE-1, in Operativa, 58.00 MXN of the movement 2026-07-15 60.00 MXN (match m-1)');
    pool.mockResolvedValue({ rows });
    expect(await requireUnreconciledLines(null, SCOPE, [entry()], 'reverse', true)).toMatchObject([{ amount: '-58.00', matched_amount: '-58.00' }]);
  });

  const DOORS: UndoDoor[] = ['reverse', 'void', 'batch', 'restore'];
  // A posted reconciliation seals its adjustments together: here -20.00, which no movement explains, beside the matched fee.
  const unexplained = { line: 'l-9', line_amount: '-20.0000', own: false };
  it.each(DOORS)('an entry sealed in the group of another one is said to have no match of its own, at the door of %s', async (door) => {
    const rows = [line({ ...unexplained, session: 's-1', session_status: 'posted', posted_by_session: true })];
    const e = await refusal(rows, door);
    expect(e.message).toContain('JE-1, in Operativa, sealed with no live match of its own (reconciliation s-1, posted)');
    expect(e.message).toContain('bank reconciliation reopen s-1 --reason "<why>" reverses it, and with it every other entry');
    expect(e.message).toContain('--keep-match');
    expect(e.localized('es')).toContain('JE-1, en Operativa, sellada sin un cotejo vivo propio (conciliación s-1, posted)');
    expect(e.localized('es')).toContain('bank reconciliation reopen s-1 --reason "<por qué>" la reversa, y con ella todas las demás pólizas');
    for (const text of [/58\.00/, /\bm-1\b/, /movement/, /match stays/, /its match/]) expect(e.message).not.toMatch(text);
    for (const text of [/58\.00/, /\bm-1\b/, /movimiento/, /el cotejo se queda/, /su cotejo/]) expect(e.localized('es')).not.toMatch(text);
    pool.mockResolvedValue({ rows });
    expect(await requireUnreconciledLines(null, SCOPE, [entry()], door, true)).toEqual([{
      entry: 'JE-1', bank_account: 'Operativa', amount: '-20.00', matched_amount: '0.00', matches: [],
      group: { id: 'g-1', matches: ['m-1'], movements: ['b-1'] },
    }]);
  });

  it('sealed by a group outside a posted reconciliation, with no match of its own: the match of the group releases it, and it is not called its own', async () => {
    const e = await refusal([line(unexplained)], 'reverse');
    expect(e.message).toContain('undo the match of the group that seals it first: mnemosine bank match unapply m-1');
    expect(e.message).toContain('That undoes its whole group');
    const signed = await refusal([line({ ...unexplained, session: 's-1', session_status: 'approved' })], 'reverse');
    expect(signed.message).toMatch(/reopen s-1 .*undo the match of the group that seals it with mnemosine bank match unapply m-1/);
  });

  it('keepMatch answers every match that stays, once, and the money of each line once', async () => {
    const second = { line: 'l-2', line_amount: '-2.00' };
    const [first, other] = [{ amount: '-60.00' }, { amount: '-60.00', match: 'm-2', match_amount: '2.0000', item: 'l-2' }];
    pool.mockResolvedValue({ rows: [line(first), line(other), line({ ...second, ...first }), line({ ...second, ...other })] });
    expect(await requireUnreconciledLines(null, SCOPE, [entry()], 'reverse', true)).toEqual([
      { entry: 'JE-1', bank_account: 'Operativa', amount: '-60.00', matched_amount: '-60.00', matches: ['m-1', 'm-2'],
        group: { id: 'g-1', matches: ['m-1', 'm-2'], movements: ['b-1'] } },
    ]);
  });

  const left = { moved: true, ledger: '1111', reader: null };
  it.each(DOORS)('its bank account reads another ledger account today: the match is not offered to be kept at the door of %s, and the way back is named', async (door) => {
    const free = await refusal([line(left)], door);
    expect(free.message).toContain('JE-1, in Operativa, the movement 2026-07-15');
    expect(free.message).toContain('mnemosine bank match unapply m-1');
    expect(free.message).toContain('Operativa no longer reads ledger account 1111, where the mirror of JE-1 would stay.');
    expect(free.message).toContain('mnemosine bank account set "Operativa" --gl-account 1111 --force --reason "<why>", and then reverse the entry with --keep-match.');
    expect(free.message).not.toMatch(/waits|entry reverse (JE-1|<number>) --keep-match|repeat with/);
    const taken = await refusal([line({ ...left, reader: 'Nomina' })], door);
    expect(taken.message).toContain('Nomina reads it today, so the return could not be matched on Operativa');
    expect(taken.message).not.toMatch(/--keep-match|bank account set/);
    expect(taken.localized('es')).toContain('Operativa ya no lee la cuenta de mayor 1111');
    // Its reconciliation posted it: reopening is the way, and the match is not kept either.
    const posted = await refusal([line({ ...left, session: 's-1', session_status: 'posted', posted_by_session: true })], door);
    expect(posted.message).toContain('bank reconciliation reopen s-1');
    expect(posted.message).not.toContain('repeat with');
  });

  it('asked to keep a match whose bank account moved, it refuses all the same; one line left behind is enough', async () => {
    pool.mockResolvedValue({ rows: [line({ ledger: '1112', moved: false }), line({ ...left, line: 'l-2' })] });
    const e = (await requireUnreconciledLines(null, SCOPE, [entry()], 'reverse', true).catch((x: unknown) => x)) as AccountingError;
    expect(e).toMatchObject({ code: 'ENTRY_LINE_RECONCILED' });
    expect(e.message).toContain('no longer reads ledger account 1111');
  });

  it.each(DOORS)('a seal nothing says the bank account of is told by its ledger account at the door of %s, and never of the one that reads it today', async (door) => {
    const bare = { account: null, account_type: null, currency: null, ledger: '1111', moved: false, match: null, movement: null, item: null, own: null, day: null, amount: null };
    const free = await refusal([line({ ...bare, reader: null })], door);
    expect(free.message).toContain('JE-1, on ledger account 1111, sealed as reconciled with no match, and nothing says for which bank account');
    expect(free.message).toContain('no bank account reads today');
    expect(free.message).toContain('--keep-match');
    expect(free.message).not.toMatch(/waits|unapply|\bnull\b/);
    const taken = await refusal([line({ ...bare, reader: 'Nomina' })], door);
    expect(taken.message).toContain('which Nomina reads today, whichever account it was sealed for');
    expect(taken.localized('es')).toContain('hoy lee Nomina, sea cual sea la cuenta para la que se selló');
    pool.mockResolvedValue({ rows: [line({ ...bare, reader: 'Nomina' })] });
    expect(await requireUnreconciledLines(null, SCOPE, [entry()], door, true)).toMatchObject([{ bank_account: null, ledger_account: '1111', amount: '-58.00', matches: [] }]);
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

  it('on a client it reads there and not in the pool, and locks no line: a match takes the line first and the entry after', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    expect(await requireUnreconciledLines({ query } as unknown as pg.PoolClient, SCOPE, [entry()], 'reverse')).toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]).toEqual([expect.not.stringContaining('FOR UPDATE'), ['e-1', 't-1', ['je-1']]]);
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
