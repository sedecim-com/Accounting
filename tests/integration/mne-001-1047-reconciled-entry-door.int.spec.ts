import { createHash } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import Decimal from 'decimal.js';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, withTransaction } from '../../src/database/connection.js';
import { entityScope, olvidarAlcances } from '../../src/database/scope.js';
import { registerEntryCommand } from '../../src/cli/entry-command.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry, voidJournalEntry } from '../../src/services/accounting/posting.js';
import { requireUnreconciledLines } from '../../src/services/accounting/reconciled-entry-door.js';
import { checkBatch, postBatch, reverseBatch } from '../../src/services/accounting/batch-service.js';
import { crearGrupoDeCotejo, desaplicarCotejo } from '../../src/services/banking/match-service.js';
import { abrirSesion, aprobarSesion, cerrarSesion } from '../../src/services/banking/reconciliation-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { restoreDisposedAsset } from '../../src/services/assets/asset-restore.js';
import { recordCustomerPayment, reverseCustomerPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import type { AppError } from '../../src/utils/errors.js';
import { JournalEntryType, type JournalEntry } from '../../src/types/index.js';
import journalEntriesRouter from '../../src/api/rest/routes/journal-entries.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe } from './helpers/servidor.js';

// ============================================================
// MNE-001-1047 (#1320) · AN ENTRY WITH A RECONCILED BANK LINE IS NOT UNDONE
// UNTIL ITS MATCH IS UNDONE, OR THE PERSON SAYS THE MATCH STANDS.
//
// RCFF art. 33 A-IV and B-XIV: the reconciliation of deposits and withdrawals
// against the entries is part of the accounting. The doors posted the mirror
// and left the movement matched to an entry that no longer stands, in silence.
//
// THE FIGURES, BY HAND. A fee of 58.00 on 15 July: the bank line is -58.00, and
// its mirror +58.00, a loose book item. A van sold for 50,000.00 to an account
// whose deposit of 50,000.00 is matched: undone, -50,000.00 waits for the
// refund. Every party is synthetic.
// ============================================================

const DAY = '2026-07-15';
const WHY = 'Captured on the wrong account';
let f: Fixture;
let secondUser: string;
let email: string;
let serial = 0;
const scope = () => entityScope(f.tenantId, f.entityId);
const by = () => ({ userId: f.userId });
interface Bank { id: string; gl: string; code: string; name: string }

async function account(currency = 'MXN'): Promise<Bank> {
  serial += 1;
  const bank = { id: uuidv4(), gl: uuidv4(), code: `1112-47${serial}`, name: `Operativa 1047 ${serial}` };
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1,$2,$3,'asset','current_assets',$4,'debit',$5)`,
    [bank.gl, bank.code, bank.name, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1,$2,$3,'Banco de prueba',$4,$5,'checking')`,
    [bank.id, f.entityId, bank.name, bank.gl, currency]
  );
  return bank;
}

async function movement(bank: Bank, amount: string, day = DAY, statement: string | null = null): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched, statement_id)
     VALUES ($1,$2,$3::date,$4::numeric,$5,'Movimiento',false,$6)`,
    [id, bank.id, day, amount, amount.startsWith('-') ? 'debit' : 'credit', statement]
  );
  return id;
}

/** An expense of `amount` paid from each of the accounts, posted on 15 July. */
async function expense(amount: string, ...banks: Bank[]): Promise<JournalEntry> {
  return createJournalEntry(
    f.entityId, DAY, JournalEntryType.STANDARD, 'Bank fee',
    banks.flatMap((b) => [
      { account_id: f.cuentas['6100'], debit_amount: amount, credit_amount: null, description: 'Fee' },
      { account_id: b.gl, debit_amount: null, credit_amount: amount, description: 'Fee' },
    ]),
    f.userId, { autoPost: true }
  );
}

const lineOf = async (entryId: string, bank: Bank) => (await query<{ id: string; sealed: boolean; seal: string | null; amount: string }>(
  `SELECT id, is_reconciled AS sealed, reconciliation_id AS seal,
          (COALESCE(debit_amount, 0) - COALESCE(credit_amount, 0))::numeric(19,2)::text AS amount
     FROM journal_entry_lines WHERE journal_entry_id = $1 AND account_id = $2`,
  [entryId, bank.gl]
)).rows[0];

/** Matches the entry's line on `bank` with a movement of the same amount; returns the match. */
async function matched(entryId: string, bank: Bank, session?: string, statement: string | null = null): Promise<string> {
  const line = await lineOf(entryId, bank);
  const tx = await movement(bank, line.amount, DAY, statement);
  const g = await crearGrupoDeCotejo(scope(), { cuentaId: bank.id, banco: [tx], libros: [{ id: line.id }], ...(session ? { sesionId: session } : {}) }, by());
  return g.cotejos[0].matchId;
}

/** A fee of 58.00 reconciled in a session of July that a second person signed. */
async function signedFee(): Promise<{ entry: JournalEntry; match: string; session: string }> {
  const bank = await account();
  const statement = uuidv4();
  await query(
    `INSERT INTO bank_statements (id, entity_id, bank_account_id, period_start, period_end,
       opening_balance, closing_balance, currency_code, source_format, file_sha256, imported_by)
     VALUES ($1,$2,$3,'2026-07-01','2026-07-31',0,-58,'MXN','csv',$4,$5)`,
    [statement, f.entityId, bank.id, (uuidv4() + uuidv4()).replace(/-/g, ''), f.userId]
  );
  const entry = await expense('58.00', bank);
  const session = (await abrirSesion(scope(), { cuenta: bank.id, periodo: '2026-07' }, by())).sesionId;
  const match = await matched(entry.id, bank, session, statement);
  expect((await cerrarSesion(scope(), session, {}, by())).estado).toBe('balanced');
  await aprobarSesion(scope(), session, { motivo: 'July statement' }, { userId: secondUser });
  return { entry, match, session };
}

const count = async () => Number((await query<{ n: string }>(
  `SELECT (SELECT count(*) FROM journal_entries WHERE entity_id = $1) + (SELECT count(*) FROM audit_log WHERE legal_entity_id = $1) AS n`,
  [f.entityId]
)).rows[0].n);
const mirrorOf = async (entryId: string) => (await query<{ m: string | null }>(
  'SELECT reversed_by_entry_id AS m FROM journal_entries WHERE id = $1', [entryId]
)).rows[0].m;
const keptIn = async (entryId: string) => (await query<{ kept: unknown }>(
  `SELECT new_values->'matches_kept' AS kept FROM audit_log
    WHERE legal_entity_id = $1 AND entity_id = $2 AND new_values ? 'reversed_by_entry_id'`,
  [f.entityId, entryId]
)).rows.map((r) => r.kept);

/** The act is refused by the key, and neither the ledger nor the audit log gains a row. */
async function refused(act: () => Promise<unknown>, key: string): Promise<string> {
  const before = await count();
  const e = (await act().then(() => new Error('it was not refused'), (x: unknown) => x)) as AppError;
  expect([e.message, e.messageKey?.key]).toEqual([expect.any(String), key]);
  expect(await count()).toBe(before);
  return e.message;
}

/** One typed `mnemosine entry …`, answered yes. */
async function entryCli(...argv: string[]): Promise<{ exit?: number; code?: string; message: string }> {
  const program = new Command('mnemosine').exitOverride();
  const r: { exit?: number; code?: string; message: string } = { message: '' };
  const id = (s: string) => s;
  const write = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)] as const;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    registerEntryCommand(program, {
      palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id } as never,
      shutdown: (c: number) => { r.exit = c; },
      reportError: (e: unknown) => {
        const err = e as { message: string; detail?: { code?: string } };
        Object.assign(r, { message: err.message, code: err.detail?.code });
      },
      confirm: () => Promise.resolve(true),
      home: '/nonexistent',
    } as Parameters<typeof registerEntryCommand>[1]);
    await program.parseAsync(['node', 'mnemosine', 'entry', ...argv, '--user', email, '--entity', f.entityId, '--tenant', f.tenantId]);
  } finally {
    [process.stdout.write, process.stderr.write] = write;
  }
  return r;
}

beforeAll(async () => {
  olvidarAlcances();
  f = await crearInquilino('MNE-001-1047 reconciled entry');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  secondUser = uuidv4();
  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name, roles, permissions, accessible_entities, is_active)
     VALUES ($1,$2,$3,'x','Second','Signer','["owner"]'::jsonb,'["*"]'::jsonb,$4::jsonb,true)`,
    [secondUser, f.tenantId, `it2-${secondUser.slice(0, 8)}@example.test`, JSON.stringify([f.entityId])]
  );
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('entry reverse and entry void of an entry with a reconciled bank line', () => {
  it('a fee of 58.00 matched on 15 July: both refused naming account, movement and match; undone the match, it is reversed', async () => {
    const bank = await account();
    const entry = await expense('58.00', bank);
    const match = await matched(entry.id, bank);

    const said = await refused(() => reverseJournalEntry(entry.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED');
    expect(said).toContain(`${entry.entry_number}, in ${bank.name}, the movement 2026-07-15 -58.00 MXN (match ${match})`);
    expect(said).toContain(`mnemosine bank match unapply ${match} --reason`);
    await refused(() => voidJournalEntry(entry.id, f.userId, WHY), 'error.ENTRY_LINE_RECONCILED.void');

    await desaplicarCotejo(scope(), match, { ...by(), motivo: 'cotejo-erroneo' });
    const mirror = await reverseJournalEntry(entry.id, f.userId, { reason: WHY });
    expect(await mirrorOf(entry.id)).toBe(mirror.id);
    expect(await keptIn(entry.id)).toEqual([null]);
  });

  it('with keepMatch it posts: the original stays sealed, +58.00 is a loose book item, and the audit row names the match', async () => {
    const bank = await account();
    const entry = await expense('58.00', bank);
    const match = await matched(entry.id, bank);
    const mirror = await reverseJournalEntry(entry.id, f.userId, { reason: 'The transfer bounced', keepMatch: true });

    const original = await lineOf(entry.id, bank);
    expect(original).toMatchObject({ sealed: true, amount: '-58.00' });
    expect(await lineOf(mirror.id, bank)).toMatchObject({ sealed: false, seal: null, amount: '58.00' });
    expect(await keptIn(entry.id)).toEqual([
      [{
        entry: entry.entry_number, bank_account: bank.name, amount: '-58.00', matches: [match],
        group: { id: original.seal, matches: [match], movements: [expect.any(String)] },
      }],
    ]);
  });

  it('one movement split between two entries is one, and each entry says its part; two movements of one day and one amount are two', async () => {
    const bank = await account();
    const [fee, tax] = [await expense('50.00', bank), await expense('8.00', bank)];
    const lines = await Promise.all([fee, tax].map(async (e) => ({ id: (await lineOf(e.id, bank)).id })));
    const charge = await movement(bank, '-58.00');
    const split = await crearGrupoDeCotejo(scope(), { cuentaId: bank.id, banco: [charge], libros: lines }, by());
    expect(split.cotejos).toHaveLength(2);
    const said = await refused(() => reverseJournalEntry(tax.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED');
    expect(said).toContain(`${tax.entry_number}, in ${bank.name}, -8.00 MXN that one group matches, together with another book item, to the movement 2026-07-15 -58.00 MXN (`);
    expect(said.match(/-58\.00 MXN/g)).toHaveLength(1);
    await reverseJournalEntry(tax.id, f.userId, { reason: 'The bank gave it back', keepMatch: true });
    const own = await query<{ id: string }>('SELECT id FROM reconciliation_matches WHERE group_id = $1 AND matched_entity_id = $2', [split.groupId, lines[1].id]);
    expect(await keptIn(tax.id)).toEqual([[{
      entry: tax.entry_number, bank_account: bank.name, amount: '-8.00', matches: [own.rows[0].id],
      group: { id: split.groupId, matches: expect.arrayContaining(split.cotejos.map((c) => c.matchId)), movements: [charge] },
    }]]);

    const other = await account();
    const twice = await expense('116.00', other);
    const charges = [await movement(other, '-58.00'), await movement(other, '-58.00')];
    await crearGrupoDeCotejo(scope(), { cuentaId: other.id, banco: charges, libros: [{ id: (await lineOf(twice.id, other)).id }] }, by());
    expect(await refused(() => reverseJournalEntry(twice.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED'))
      .toContain(`${twice.entry_number}, in ${other.name}, the movements 2026-07-15 -58.00 MXN, 2026-07-15 -58.00 MXN (`);
    await reverseJournalEntry(twice.id, f.userId, { reason: 'The bank gave it back', keepMatch: true });
    const [[kept]] = (await keptIn(twice.id)) as Array<Array<{ group: { movements: string[] } }>>;
    expect([...kept.group.movements].sort()).toEqual([...charges].sort());
  });

  it('the shares of a deposit in another currency add up to it: 2.01 and 1.00 of one of 3.01, and what has less than a cent is said whole', async () => {
    const bank = await account('USD');
    const sale = (...usd: string[]) => createJournalEntry(
      f.entityId, DAY, JournalEntryType.STANDARD, 'Sale in dollars',
      usd.flatMap((u) => {
        const mxn = new Decimal(u).times(20).toFixed(2);
        return [
          { account_id: bank.gl, debit_amount: mxn, credit_amount: null, description: 'Sale', currency_code: 'USD', foreign_debit: u, exchange_rate: '20' },
          { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: mxn, description: 'Sale' },
        ];
      }),
      f.userId, { autoPost: true }
    );
    const linesOf = async (id: string) => (await query<{ id: string }>(
      'SELECT id FROM journal_entry_lines WHERE journal_entry_id = $1 AND account_id = $2', [id, bank.gl]
    )).rows;
    const [first, second] = [await sale('1.0050', '1.0050'), await sale('1.0000')];
    const deposit = await movement(bank, '3.01');
    await crearGrupoDeCotejo(scope(), { cuentaId: bank.id, banco: [deposit], libros: [...await linesOf(first.id), ...await linesOf(second.id)] }, by());
    expect(await refused(() => reverseJournalEntry(first.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED'))
      .toMatch(/, 2\.01 USD that one group matches, .* to the movement 2026-07-15 3\.01 USD \(/);
    for (const e of [first, second]) await reverseJournalEntry(e.id, f.userId, { reason: 'The bank gave it back', keepMatch: true });
    const kept = await Promise.all([first, second].map(async (e) => ((await keptIn(e.id)) as Array<Array<{ amount: string }>>)[0][0].amount));
    expect(kept).toEqual(['2.01', '1.00']);

    const odd = await sale('1.0050');
    await crearGrupoDeCotejo(scope(), { cuentaId: bank.id, banco: [await movement(bank, '1.0050')], libros: await linesOf(odd.id) }, by());
    expect(await refused(() => reverseJournalEntry(odd.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED')).toContain('the movement 2026-07-15 1.005 USD (');
    await reverseJournalEntry(odd.id, f.userId, { reason: 'The bank gave it back', keepMatch: true });
    expect(await keptIn(odd.id)).toEqual([[expect.objectContaining({ amount: '1.005' })]]);
  });

  it('the same key again answers the recorded act, with no second mirror; with or without --keep-match it is another act', async () => {
    const bank = await account();
    const entry = await expense('58.00', bank);
    await matched(entry.id, bank);
    const key = ['--idempotency-key', `K-${entry.id}`, '--yes'];
    const undo = ['reverse', entry.entry_number, '--reason', WHY];
    expect(await entryCli(...undo, '--keep-match', ...key)).toEqual({ exit: 0, message: '' });
    const after = await count();
    expect(await entryCli(...undo, '--keep-match', ...key)).toEqual({ exit: 0, message: '' });
    expect(await entryCli(...undo, ...key)).toMatchObject({ exit: 6 });
    // Without the key the state answers, as before.
    expect(await entryCli(...undo, '--keep-match', '--yes')).toMatchObject({ exit: 5 });
    expect(await count()).toBe(after);

    // A key recorded before the option existed: the hash of the entry and the act alone.
    const plain = await expense('12.00', await account());
    const mirror = await reverseJournalEntry(plain.id, f.userId, { reason: WHY });
    await query(
      `INSERT INTO idempotency_keys (tenant_id, entity_id, scope, clave, payload_hash, resultado) VALUES ($1,$2,'entry reverse','K-old',$3,$4)`,
      [f.tenantId, f.entityId, createHash('sha256').update(`${plain.id}|reverse|`).digest('hex'),
        JSON.stringify({ entry_number: mirror.entry_number, reversal_of: plain.entry_number })]
    );
    const old = ['reverse', plain.entry_number, '--reason', WHY, '--idempotency-key', 'K-old', '--yes'];
    const before = await count();
    expect(await entryCli(...old)).toEqual({ exit: 0, message: '' });
    expect(await entryCli(...old, '--keep-match')).toMatchObject({ exit: 6 });
    expect(await count()).toBe(before);

    // `entry void` keeps the same promise.
    const wrong = await expense('13.00', await account());
    const annul = ['void', wrong.entry_number, '--reason', WHY, '--idempotency-key', 'K-void', '--yes'];
    expect(await entryCli(...annul)).toEqual({ exit: 0, message: '' });
    const voided = await count();
    expect(await entryCli(...annul)).toEqual({ exit: 0, message: '' });
    expect(await entryCli(...annul, '--date', '2026-07-20')).toMatchObject({ exit: 6 });
    expect(await count()).toBe(voided);
  });

  it('typed: the preview, the question and the void exit 5 with the code; --keep-match posts', async () => {
    const bank = await account();
    const entry = await expense('58.00', bank);
    await matched(entry.id, bank);
    for (const argv of [
      ['reverse', entry.entry_number, '--reason', WHY, '--dry-run'],
      ['reverse', entry.entry_number, '--reason', WHY, '--yes'],
      ['reverse', entry.id.toUpperCase(), '--reason', WHY, '--yes'],
      ['void', entry.entry_number, '--reason', WHY, '--dry-run'],
      ['void', entry.entry_number, '--reason', WHY, '--yes'],
    ]) {
      expect([argv, await entryCli(...argv)]).toEqual([argv, { exit: 5, code: 'ENTRY_LINE_RECONCILED', message: expect.stringContaining(bank.name) }]);
    }
    expect(await mirrorOf(entry.id)).toBeNull();
    // The command the void gives, typed as it says, gets as far as posting.
    const said = (await entryCli('void', entry.entry_number, '--reason', WHY, '--yes')).message;
    const given = /mnemosine entry (reverse \S+ --keep-match) --reason "<why>"/.exec(said);
    expect(given).not.toBeNull();
    expect(await entryCli(...given![1].split(' '), '--reason', WHY, '--yes')).toEqual({ exit: 0, message: '' });
    expect(await mirrorOf(entry.id)).not.toBeNull();
  });

  it('over REST: 422 on /reverse and /void; keep_match reverses it', async () => {
    const bank = await account();
    const entry = await expense('58.00', bank);
    await matched(entry.id, bank);
    const s = await levantar([['/v1/journal-entries', journalEntriesRouter]], sesionDe(f));
    try {
      const ask = (door: string, body: unknown) => pedir(s, 'POST', `/v1/journal-entries/${entry.id}/${door}`, body);
      expect((await ask('reverse', {})).status).toBe(422);
      expect((await ask('void', { reason: WHY })).status).toBe(422);
      expect(await mirrorOf(entry.id)).toBeNull();
      expect((await ask('reverse', { keep_match: true })).status).toBe(201);
    } finally {
      await s.cerrar();
    }
  });

  it('a signed session is named, and reopened before the match is undone', async () => {
    const { entry, match, session } = await signedFee();
    const said = await refused(() => reverseJournalEntry(entry.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED');
    expect(said).toContain(`(reconciliation ${session}, approved)`);
    expect(said).toMatch(new RegExp(`bank reconciliation reopen ${session} .*bank match unapply ${match}`));
  });

  it('an entry on two bank accounts names both', async () => {
    const [one, two] = [await account(), await account()];
    const entry = await expense('58.00', one, two);
    const matches = [await matched(entry.id, one), await matched(entry.id, two)];
    const said = await refused(() => reverseJournalEntry(entry.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED');
    for (const text of [one.name, two.name, ...matches]) expect(said).toContain(text);
  });

  it('a match still being written when the reversal arrives is seen: the reversal waits for it', async () => {
    const bank = await account();
    const entry = await expense('58.00', bank);
    const line = await lineOf(entry.id, bank);
    let reversal!: Promise<unknown>;
    await withTransaction(async (client) => {
      // The seal of a match, not committed yet, by the statement a match writes; it does not lock the entry.
      await client.query(
        `UPDATE journal_entry_lines SET is_reconciled = true, reconciled_at = NOW(), reconciliation_id = $2 WHERE id = $1`,
        [line.id, uuidv4()]
      );
      reversal = reverseJournalEntry(entry.id, f.userId, { reason: WHY }).then(() => 'posted', (e: AppError) => e.messageKey?.key);
      expect(await Promise.race([reversal, new Promise((ok) => setTimeout(() => ok('waiting'), 1500))])).toBe('waiting');
    });
    expect(await reversal).toBe('error.ENTRY_LINE_RECONCILED');
    // Nothing forbids a seal with no group: the refusal gives no command that would fail.
    const said = await refused(() => reverseJournalEntry(entry.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED');
    expect(said).toContain('sealed with no live match');
    expect(said).not.toContain('unapply');
  });

  it('an old seal on a line that is no money of the account, a revaluation, blocks nothing', async () => {
    const dollars = await account('USD');
    const entry = await expense('58.00', dollars);
    await query(
      `UPDATE journal_entry_lines SET is_reconciled = true, reconciled_at = NOW(), reconciliation_id = $2 WHERE id = $1`,
      [(await lineOf(entry.id, dollars)).id, uuidv4()]
    );
    await expect(reverseJournalEntry(entry.id, f.userId, { reason: WHY })).resolves.toMatchObject({ status: 'posted' });
  });

  it('an entry with no reconciled line, and one already reversed, answer as before', async () => {
    const entry = await expense('58.00', await account());
    await reverseJournalEntry(entry.id, f.userId, { reason: WHY, keepMatch: true });
    expect(await keptIn(entry.id)).toEqual([null]);
    await refused(() => reverseJournalEntry(entry.id, f.userId, { reason: WHY }), 'error.ALREADY_REVERSED');
  });

  it('the seals are read inside one tenant and one entity', async () => {
    const bank = await account();
    const entry = await expense('58.00', bank);
    await matched(entry.id, bank);
    const asked = (tenantId: string, entityId: string) => requireUnreconciledLines(null, { tenantId, entityId }, [entry], 'reverse');
    expect(await asked(uuidv4(), f.entityId)).toEqual([]);
    expect(await asked(f.tenantId, uuidv4())).toEqual([]);
    await expect(asked(f.tenantId, f.entityId)).rejects.toMatchObject({ code: 'ENTRY_LINE_RECONCILED' });
  });
});

describe('the other doors', () => {
  it('batch reverse names every reconciled entry, not the first, and mirrors none', async () => {
    const bank = await account();
    const batchId = uuidv4();
    await query(
      `INSERT INTO journal_entry_import_batches (id, tenant_id, entity_id, layout, file_name, file_hash, rows_total, rows_invalid, status, created_by)
       VALUES ($1, $2, $3, 'ndjson', 'july.ndjson', $4, 3, 0, 'staged', $5)`,
      [batchId, f.tenantId, f.entityId, 'e'.repeat(64), f.userId]
    );
    for (const [i, amount] of ['10.00', '20.00', '30.00'].entries()) {
      await query(
        `INSERT INTO journal_entry_import_rows (id, tenant_id, batch_id, row_number, payload, parse_error) VALUES ($1, $2, $3, $4, $5, NULL)`,
        [uuidv4(), f.tenantId, batchId, i + 1, JSON.stringify({
          date: DAY, description: 'July import', lines: [{ account: '6100', debit: amount }, { account: bank.code, credit: amount }],
        })]
      );
    }
    const ctx = { tenantId: f.tenantId, entityId: f.entityId };
    await checkBatch(ctx, batchId, f.userId);
    await postBatch(ctx, batchId, f.userId);
    const posted = (await query<{ id: string; entry_number: string }>(
      `SELECT je.id, je.entry_number FROM journal_entries je JOIN journal_entry_import_rows r ON r.id = je.source_id AND r.batch_id = $1
        WHERE je.entity_id = $2 ORDER BY r.row_number`,
      [batchId, f.entityId]
    )).rows;
    const matches = [await matched(posted[0].id, bank), await matched(posted[2].id, bank)];

    const undo = () => reverseBatch(ctx, batchId, f.userId, { reason: WHY });
    const said = await refused(undo, 'error.ENTRY_LINE_RECONCILED.batch');
    for (const text of [posted[0].entry_number, posted[2].entry_number, ...matches]) expect(said).toContain(text);
    expect(said).not.toContain(posted[1].entry_number);
    for (const m of matches) await desaplicarCotejo(scope(), m, { ...by(), motivo: 'cotejo-erroneo' });
    expect((await undo()).espejos).toHaveLength(3);
  });

  it('asset restore of a sale of 50,000.00 whose deposit is matched: refused, still disposed; with keepMatch it is back and -50,000.00 waits', async () => {
    const bank = await account();
    const category = (await query<{ id: string }>(
      `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Transporte'`, [f.entityId]
    )).rows[0].id;
    const van = await crearActivo(f.entityId, {
      asset_name: 'Synthetic van', category_id: category, acquisition_date: '2026-07-01', acquisition_cost: '300000.00',
      contabilizacion: 'ya_contabilizado',
    }, f.userId);
    const d = await disposeAsset(f.entityId, van.asset_number, DAY, 'Sold to a synthetic buyer', f.userId, {
      proceeds: '50000.00', proceedsAccount: bank.code, vatTreatment: 'cfdi_to_follow',
    });
    await approveDraft(
      { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1047', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' },
      d.draft_id, { userId: f.userId, email }
    );
    const sale = (await query<{ id: string }>('SELECT journal_entry_id AS id FROM ai_drafts WHERE id = $1', [d.draft_id])).rows[0].id;
    const match = await matched(sale, bank);
    const status = async () => (await query<{ status: string }>('SELECT status FROM fixed_assets WHERE id = $1', [van.id])).rows[0].status;
    const restore = (keepMatch?: boolean) =>
      restoreDisposedAsset(f.entityId, van.asset_number, 'The buyer backed out', f.userId, { date: '2026-07-20', keepMatch });

    expect(await refused(() => restore(), 'error.ENTRY_LINE_RECONCILED.restore')).toContain(`2026-07-15 50000.00 MXN (match ${match})`);
    expect(await status()).toBe('disposed');
    // The sale's own entry keeps its own refusal, which names `asset restore`.
    await refused(() => reverseJournalEntry(sale, f.userId, { reason: WHY }), 'error.ASSET_DISPOSAL_NOT_REVERSIBLE');

    await restore(true);
    expect(await status()).toBe('active');
    expect(await lineOf(sale, bank)).toMatchObject({ sealed: true });
    expect(await lineOf((await mirrorOf(sale))!, bank)).toMatchObject({ sealed: false, amount: '-50000.00' });
    expect(await keptIn(sale)).toMatchObject([[{ matches: [match] }]]);
  });

  it('receipt reverse of a returned payment whose deposit is matched posts as before: its document has its own question', async () => {
    const customer = uuidv4();
    await query(
      `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by) VALUES ($1,$2,'C-1047','Cliente','MXN',$3)`,
      [customer, f.entityId, f.userId]
    );
    const bank = await account();
    const receipt = await recordCustomerPayment(
      { entityId: f.entityId, counterpartyId: customer, paymentAmount: '1160.00', paymentDate: DAY, paymentMethod: 'spei', bankAccountId: bank.id, applications: [], onAccount: true },
      f.userId
    );
    const entryId = receipt.journalEntry!.id;
    await matched(entryId, bank);
    await reverseCustomerPayment(f.entityId, receipt.paymentId, { reason: 'Returned by the bank' }, f.userId);
    expect(await mirrorOf(entryId)).not.toBeNull();
    expect(await lineOf(entryId, bank)).toMatchObject({ sealed: true });
  });
});
