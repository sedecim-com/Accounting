import { createHash } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import Decimal from 'decimal.js';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, withTransaction } from '../../src/database/connection.js';
import { entityScope, olvidarAlcances } from '../../src/database/scope.js';
import { registerEntryCommand } from '../../src/cli/entry-command.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry, voidJournalEntry } from '../../src/services/accounting/posting.js';
import { requireUnreconciledLines } from '../../src/services/accounting/reconciled-entry-door.js';
import { checkBatch, postBatch, reverseBatch } from '../../src/services/accounting/batch-service.js';
import { setBankGlMapping } from '../../src/services/banking/bank-account-service.js';
import { listarPartidasDeLibros } from '../../src/services/banking/book-items.js';
import { crearGrupoDeCotejo, desaplicarCotejo } from '../../src/services/banking/match-service.js';
import {
  abrirSesion, aprobarSesion, cerrarSesion, clasificarPartidasDeSesion, contabilizarSesion, reopenSession,
} from '../../src/services/banking/reconciliation-service.js';
import { crearAjuste, type TipoDeAjuste } from '../../src/services/banking/reconciliation-adjustments.js';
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

/** The audit row of an act that fails, counted from now: what was written before it in the same act has to go with it. */
const audit = vi.hoisted(() => ({ failsAt: 0 }));
vi.mock('../../src/services/audit/audit-log.js', async (original) => {
  const real = await original<typeof import('../../src/services/audit/audit-log.js')>();
  return {
    ...real,
    registrarAuditoria: async (...args: Parameters<typeof real.registrarAuditoria>) => {
      if (audit.failsAt > 0 && (audit.failsAt -= 1) === 0) throw new Error('the audit row could not be written');
      return real.registrarAuditoria(...args);
    },
  };
});

const DAY = '2026-07-15';
const WHY = 'Captured on the wrong account';
let f: Fixture;
let secondUser: string;
let email: string;
let serial = 0;
const scope = () => entityScope(f.tenantId, f.entityId);
const by = () => ({ userId: f.userId });
interface Bank { id: string; gl: string; code: string; name: string }

/** A ledger account no bank account reads. */
async function ledgerAccount(): Promise<Bank> {
  serial += 1;
  const bank = { id: uuidv4(), gl: uuidv4(), code: `1112-47${serial}`, name: `Operativa 1047 ${serial}` };
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1,$2,$3,'asset','current_assets',$4,'debit',$5)`,
    [bank.gl, bank.code, bank.name, f.entityId, f.userId]
  );
  return bank;
}

async function account(currency = 'MXN', type = 'checking'): Promise<Bank> {
  const bank = await ledgerAccount();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1,$2,$3,'Banco de prueba',$4,$5,$6)`,
    [bank.id, f.entityId, bank.name, bank.gl, currency, type]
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

/** A seal written by hand on the entry's line of `bank`: `seal` is its group, or an id no group has. */
const sealedBy = async (entryId: string, bank: Bank, seal: string): Promise<void> => {
  await query('UPDATE journal_entry_lines SET is_reconciled = true, reconciled_at = NOW(), reconciliation_id = $2 WHERE id = $1', [(await lineOf(entryId, bank)).id, seal]);
};
async function emptyGroup(bank: Bank): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO reconciliation_match_groups (id, entity_id, bank_account_id, total_banco, total_libros, total_ajustes, residual, residual_mode, origen, created_by)
     VALUES ($1, $2, $3, 0, 0, 0, 0, 'keep', 'manual', $4)`,
    [id, f.entityId, bank.id, f.userId]
  );
  return id;
}

/** The statement of July, whose only movement is a charge of 58.00. */
async function julyStatement(bank: Bank): Promise<string> {
  const statement = uuidv4();
  await query(
    `INSERT INTO bank_statements (id, entity_id, bank_account_id, period_start, period_end,
       opening_balance, closing_balance, currency_code, source_format, file_sha256, imported_by)
     VALUES ($1,$2,$3,'2026-07-01','2026-07-31',0,-58,'MXN','csv',$4,$5)`,
    [statement, f.entityId, bank.id, (uuidv4() + uuidv4()).replace(/-/g, ''), f.userId]
  );
  return statement;
}

/** A fee of 58.00 reconciled in a session of July that a second person signed. */
async function signedFee(): Promise<{ entry: JournalEntry; match: string; session: string }> {
  const bank = await account();
  const statement = await julyStatement(bank);
  const entry = await expense('58.00', bank);
  const session = (await abrirSesion(scope(), { cuenta: bank.id, periodo: '2026-07' }, by())).sesionId;
  const match = await matched(entry.id, bank, session, statement);
  expect((await cerrarSesion(scope(), session, {}, by())).estado).toBe('balanced');
  await aprobarSesion(scope(), session, { motivo: 'July statement' }, { userId: secondUser });
  return { entry, match, session };
}

type Posted = Pick<JournalEntry, 'id' | 'entry_number'>;
/**
 * A July whose only movement, a charge of 58.00, is booked by the adjustment
 * of its reconciliation. Two more adjustments of it, -20.00 and +20.00, cancel
 * each other and no movement explains them. Posting it seals the three together.
 */
async function postedReconciliation(): Promise<{ bank: Bank; session: string; charge: string; fee: Posted; minus: Posted; plus: Posted }> {
  const bank = await account();
  const charge = await movement(bank, '-58.00', DAY, await julyStatement(bank));
  const session = (await abrirSesion(scope(), { cuenta: bank.id, periodo: '2026-07' }, by())).sesionId;
  await clasificarPartidasDeSesion(scope(), session, by());
  const item = (await query<{ id: string }>(
    `UPDATE reconciling_items SET fecha_esperada = '2026-08-15', responsable = 'treasury' WHERE reconciliation_session_id = $1 RETURNING id`,
    [session]
  )).rows[0].id;
  const adjust = async (type: TipoDeAjuste, amount: string, reconcilingItemId?: string) =>
    (await crearAjuste(f.entityId, session, { tipo: type, cuenta: '6100', importe: amount }, f.userId, { reconcilingItemId })).id;
  const ids = [await adjust('comision', '-58.00', item), await adjust('error', '-20.00'), await adjust('error', '20.00')];
  await cerrarSesion(scope(), session, {}, by());
  await aprobarSesion(scope(), session, { motivo: 'July statement' }, { userId: secondUser });
  const posted = await contabilizarSesion(scope(), session, {}, { userId: secondUser });
  const [fee, minus, plus] = await Promise.all(ids.map(async (id) => (await query<Posted>(
    'SELECT id, entry_number FROM journal_entries WHERE id = $1', [posted.asientos.find((a) => a.ajusteId === id)!.journalEntryId]
  )).rows[0]));
  return { bank, session, charge, fee, minus, plus };
}

const who = () => ({ tenantId: f.tenantId, entityId: f.entityId });
/** An imported batch of 15 July, posted: one expense of each amount, paid from its account. */
async function batchOf(...paid: Array<[Bank, string]>): Promise<{ batchId: string; posted: Posted[] }> {
  const batchId = uuidv4();
  await query(
    `INSERT INTO journal_entry_import_batches (id, tenant_id, entity_id, layout, file_name, file_hash, rows_total, rows_invalid, status, created_by)
     VALUES ($1, $2, $3, 'ndjson', 'july.ndjson', $4, $6, 0, 'staged', $5)`,
    [batchId, f.tenantId, f.entityId, (uuidv4() + uuidv4()).replace(/-/g, ''), f.userId, paid.length]
  );
  for (const [i, [bank, amount]] of paid.entries()) {
    await query(
      `INSERT INTO journal_entry_import_rows (id, tenant_id, batch_id, row_number, payload, parse_error) VALUES ($1, $2, $3, $4, $5, NULL)`,
      [uuidv4(), f.tenantId, batchId, i + 1, JSON.stringify({
        date: DAY, description: 'July import', lines: [{ account: '6100', debit: amount }, { account: bank.code, credit: amount }],
      })]
    );
  }
  await checkBatch(who(), batchId, f.userId);
  await postBatch(who(), batchId, f.userId);
  const { rows } = await query<Posted>(
    `SELECT je.id, je.entry_number FROM journal_entries je JOIN journal_entry_import_rows r ON r.id = je.source_id AND r.batch_id = $1
      WHERE je.entity_id = $2 ORDER BY r.row_number`,
    [batchId, f.entityId]
  );
  return { batchId, posted: rows };
}

interface Kept { entry: string; bank_account: string; amount: string; matched_amount: string; matches: string[]; group: { id: string; matches: string[]; movements: string[] } }
/**
 * The words of the refusal, written from what the act recorded: the audit row
 * of the reversal and the rows its matches name. If the two are equal, the
 * person was told what then stayed, movement by movement and amount by amount.
 */
async function wordsOf(kept: Kept, bank: Bank, frame: 1 | -1 = 1): Promise<string> {
  const { rows } = await query<{ movement: string; day: string; amount: string; takes: string }>(
    `SELECT bt.id AS movement, bt.transaction_date::text AS day, bt.amount::text AS amount, SUM(rm.matched_amount * sign(bt.amount))::text AS takes
       FROM reconciliation_matches rm JOIN bank_transactions bt ON bt.id = rm.bank_transaction_id
      WHERE rm.id = ANY($1::uuid[]) AND rm.unapplied_at IS NULL GROUP BY bt.id ORDER BY MIN(rm.id::text)`,
    [kept.matches]
  );
  const total = (amounts: string[]) => amounts.reduce((s, a) => s.plus(a), new Decimal(0));
  const takes = total(rows.map((m) => m.takes));
  expect(takes.times(frame).toFixed(2)).toBe(kept.matched_amount);
  const books = new Decimal(kept.amount).times(frame);
  // A book item that two movements share has two matches: it is one item.
  const items = await query<{ others: number }>(
    'SELECT COUNT(DISTINCT matched_entity_id) FILTER (WHERE NOT id = ANY($2::uuid[]))::int AS others FROM reconciliation_matches WHERE id = ANY($1::uuid[])',
    [kept.group.matches, kept.matches]
  );
  const { others } = items.rows[0];
  return [
    `${kept.entry}, in ${bank.name}, `,
    takes.equals(total(rows.map((m) => m.amount))) ? '' : `${takes.toFixed(2)} ${CURRENCY} of `,
    rows.length === 1 ? 'the movement ' : 'the movements ',
    rows.map((m) => `${m.day} ${new Decimal(m.amount).toFixed(2)} ${CURRENCY}`).sort().join(', '),
    takes.equals(books) ? '' : ` (in the books, ${books.toFixed(2)} ${CURRENCY})`,
    others === 0 ? '' : `, in one group with ${others === 1 ? 'another book item' : `${others} other book items`}`,
    ' (match ',
  ].join('');
}
const CURRENCY = 'MXN';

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

/** Everything an undo may touch, of the whole entity. */
const picture = async () => (await query(
  `SELECT (SELECT jsonb_agg(to_jsonb(je) ORDER BY je.id) FROM journal_entries je WHERE je.entity_id = $1) AS entries,
          (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id WHERE je.entity_id = $1) AS lines,
          (SELECT jsonb_agg(to_jsonb(b) ORDER BY to_jsonb(b)::text) FROM account_balances b JOIN accounts a ON a.id = b.account_id WHERE a.entity_id = $1) AS balances,
          (SELECT jsonb_agg(to_jsonb(rm) ORDER BY rm.id) FROM reconciliation_matches rm JOIN bank_transactions bt ON bt.id = rm.bank_transaction_id
             JOIN bank_accounts ba ON ba.id = bt.bank_account_id WHERE ba.entity_id = $1) AS matches,
          (SELECT jsonb_agg(to_jsonb(bt) ORDER BY bt.id) FROM bank_transactions bt JOIN bank_accounts ba ON ba.id = bt.bank_account_id WHERE ba.entity_id = $1) AS movements,
          (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM reconciliation_sessions s WHERE s.entity_id = $1) AS sessions,
          (SELECT jsonb_agg(to_jsonb(fa) ORDER BY fa.id) FROM fixed_assets fa WHERE fa.entity_id = $1) AS assets,
          (SELECT count(*) FROM audit_log WHERE legal_entity_id = $1) AS audit`,
  [f.entityId]
)).rows[0];

/** The act fails at each audit row it writes, one after another, and nothing of it stays; asked again with none failing, it is done. */
async function whole<T>(act: () => Promise<T>): Promise<{ done: T; failures: number }> {
  const before = await picture();
  for (let failures = 0; ; failures += 1) {
    audit.failsAt = failures + 1;
    const done = await act().then((value) => ({ value }), (e: Error) => e).finally(() => { audit.failsAt = 0; });
    if (!(done instanceof Error)) return { done: done.value, failures };
    expect(done.message).toBe('the audit row could not be written');
    expect(await picture()).toEqual(before);
  }
}

/** What the last typed command printed. */
let printed = '';
/** One typed `mnemosine entry …`, answered yes. */
async function entryCli(...argv: string[]): Promise<{ exit?: number; code?: string; message: string }> {
  const program = new Command('mnemosine').exitOverride();
  const r: { exit?: number; code?: string; message: string } = { message: '' };
  const id = (s: string) => s;
  const write = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)] as const;
  printed = '';
  process.stdout.write = ((text: string) => { printed += text; return true; }) as typeof process.stdout.write;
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
        entry: entry.entry_number, bank_account: bank.name, amount: '-58.00', matched_amount: '-58.00', matches: [match],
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
    expect(said).toContain(`${tax.entry_number}, in ${bank.name}, -8.00 MXN of the movement 2026-07-15 -58.00 MXN, in one group with another book item (match `);
    expect(said.match(/-58\.00 MXN/g)).toHaveLength(1);
    await reverseJournalEntry(tax.id, f.userId, { reason: 'The bank gave it back', keepMatch: true });
    const own = await query<{ id: string }>('SELECT id FROM reconciliation_matches WHERE group_id = $1 AND matched_entity_id = $2', [split.groupId, lines[1].id]);
    expect(await keptIn(tax.id)).toEqual([[{
      entry: tax.entry_number, bank_account: bank.name, amount: '-8.00', matched_amount: '-8.00', matches: [own.rows[0].id],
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
      .toMatch(/, 2\.01 USD of the movement 2026-07-15 3\.01 USD, in one group with another book item \(/);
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
    // The audit row keeps the reason of the first: another one is another act, not a silent success.
    const reworded = ['reverse', entry.entry_number, '--reason', 'Another reason', '--keep-match', ...key];
    expect(await entryCli(...reworded)).toMatchObject({ exit: 6 });
    // Without the key the state answers, as before.
    expect(await entryCli(...undo, '--keep-match', '--yes')).toMatchObject({ exit: 5 });
    expect(await count()).toBe(after);

    // A key recorded before the option existed, or before the reason counted: the hash of the entry and the act alone.
    // It never said which reason it was, so it answers as it did.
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
    expect(await entryCli(...old.map((word) => (word === WHY ? 'Another reason' : word)))).toEqual({ exit: 0, message: '' });
    expect(await entryCli(...old, '--keep-match')).toMatchObject({ exit: 6 });
    expect(await count()).toBe(before);

    // `entry void` keeps the same promise.
    const wrong = await expense('13.00', await account());
    const annul = ['void', wrong.entry_number, '--reason', WHY, '--idempotency-key', 'K-void', '--yes'];
    expect(await entryCli(...annul)).toEqual({ exit: 0, message: '' });
    const voided = await count();
    expect(await entryCli(...annul)).toEqual({ exit: 0, message: '' });
    expect(await entryCli(...annul, '--date', '2026-07-20')).toMatchObject({ exit: 6 });
    expect(await entryCli(...annul.map((word) => (word === WHY ? 'Another reason' : word)))).toMatchObject({ exit: 6 });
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

  it('a signed session is named, and reopened before the match is undone; done as it says, the entry is reversed', async () => {
    const { entry, match, session } = await signedFee();
    const said = await refused(() => reverseJournalEntry(entry.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED');
    expect(said).toContain(`(reconciliation ${session}, approved)`);
    expect(said).toMatch(new RegExp(`bank reconciliation reopen ${session} .*bank match unapply ${match}`));
    expect(said).not.toContain('also reverses');
    await contabilizarSesion(scope(), session, {}, { userId: secondUser });
    expect(await refused(() => reverseJournalEntry(entry.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED'))
      .toContain('which also reverses the entries it posted, and then undo the match');
    await reopenSession(scope(), session, { reason: WHY }, by());
    await desaplicarCotejo(scope(), match, { ...by(), motivo: 'cotejo-erroneo' });
    await reverseJournalEntry(entry.id, f.userId, { reason: WHY });
    expect(await keptIn(entry.id)).toEqual([null]);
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
      // The seal of a match, not committed yet, by the statement a match writes: its trigger holds the entry's row.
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
    expect(said).toContain(`${entry.entry_number}, on ledger account ${bank.code}, sealed as reconciled with no match`);
    expect(said).not.toContain('unapply');
  });

  it.each(['in a group', 'in no group'])('an old seal on a line that is no money of the account, a revaluation, blocks nothing: sealed %s', async (sealed) => {
    const dollars = await account('USD');
    const entry = await createJournalEntry(
      f.entityId, DAY, JournalEntryType.ADJUSTING, 'Revaluation of July',
      [
        { account_id: f.cuentas['6100'], debit_amount: '58.00', credit_amount: null, description: 'Revaluation' },
        { account_id: dollars.gl, debit_amount: null, credit_amount: '58.00', description: 'Revaluation' },
      ],
      f.userId, { autoPost: true, sourceType: 'fx_revaluation' }
    );
    await sealedBy(entry.id, dollars, sealed === 'in a group' ? await emptyGroup(dollars) : uuidv4());
    await expect(reverseJournalEntry(entry.id, f.userId, { reason: WHY })).resolves.toMatchObject({ status: 'posted' });
  });

  describe('the bank account reads another ledger account than when the line was sealed', () => {
    /** The two acts of the terminal, `bank account set`: A leaves its ledger account and, `taken`, B takes it. */
    const move = (bank: Bank, code: string) => setBankGlMapping(scope(), bank.id, code, { ...by(), force: true, reason: 'New chart of accounts' });
    const moved = async (state: 'unchanged' | 'free' | 'taken') => {
      const bank = await account();
      const other = await account();
      const spare = await ledgerAccount();
      return {
        bank, other,
        go: async () => {
          if (state === 'unchanged') return;
          await move(bank, spare.code);
          if (state === 'taken') await move(other, bank.code);
        },
      };
    };
    const loose = async (bank: Bank) => (await listarPartidasDeLibros(f.entityId, bank.id)).map((p) => p.importe);

    it.each(['unchanged', 'free', 'taken'] as const)('sealed in no group, its ledger account %s: refused by every door, told by its ledger account and never as of another bank account', async (state) => {
      const { bank, other, go } = await moved(state);
      const entry = await expense('58.00', bank);
      await sealedBy(entry.id, bank, uuidv4());
      await go();
      const said = await refused(() => reverseJournalEntry(entry.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED');
      expect(said).toContain(`${entry.entry_number}, on ledger account ${bank.code}, sealed as reconciled with no match, and nothing says for which bank account`);
      expect(said).toContain({ unchanged: `which ${bank.name} reads today`, free: 'no bank account reads today', taken: `which ${other.name} reads today` }[state]);
      await refused(() => voidJournalEntry(entry.id, f.userId, WHY), 'error.ENTRY_LINE_RECONCILED.void');
      await expect(requireUnreconciledLines(null, who(), [entry], 'batch')).rejects.toMatchObject({ messageKey: { key: 'error.ENTRY_LINE_RECONCILED.batch' } });
      expect(await mirrorOf(entry.id)).toBeNull();
      // Said that it stands, it posts, and its trail names no bank account.
      await reverseJournalEntry(entry.id, f.userId, { reason: WHY, keepMatch: true });
      expect(await keptIn(entry.id)).toMatchObject([[{ bank_account: null, ledger_account: bank.code, amount: '-58.00', matches: [] }]]);
    });

    it.each(['free', 'taken'] as const)('matched, its ledger account %s: the match is not kept, since nobody would find the mirror on that bank account; undone, it is reversed', async (state) => {
      const { bank, other, go } = await moved(state);
      const entry = await expense('58.00', bank);
      const match = await matched(entry.id, bank);
      await go();
      for (const keepMatch of [false, true]) {
        const said = await refused(() => reverseJournalEntry(entry.id, f.userId, { reason: WHY, keepMatch }), 'error.ENTRY_LINE_RECONCILED');
        expect(said).toContain(`${entry.entry_number}, in ${bank.name}, the movement 2026-07-15 -58.00 MXN (match ${match})`);
        expect(said).toContain(`${bank.name} no longer reads ledger account ${bank.code}`);
        expect(said).not.toContain('the mirror waits');
        if (state === 'taken') expect(said).toContain(`${other.name} reads it today`);
        else expect(said).toContain(`bank account set "${bank.name}" --gl-account ${bank.code} --force`);
      }
      expect(await mirrorOf(entry.id)).toBeNull();
      await desaplicarCotejo(scope(), match, { ...by(), motivo: 'cotejo-erroneo' });
      await expect(reverseJournalEntry(entry.id, f.userId, { reason: WHY })).resolves.toMatchObject({ status: 'posted' });
    });

    it('the way back it names, done as it says: the mirror is a book item of the bank account, and the return is matched with it', async () => {
      const { bank, go } = await moved('free');
      const entry = await expense('58.00', bank);
      await matched(entry.id, bank);
      await go();
      await refused(() => reverseJournalEntry(entry.id, f.userId, { reason: WHY, keepMatch: true }), 'error.ENTRY_LINE_RECONCILED');
      await move(bank, bank.code);
      const mirror = await reverseJournalEntry(entry.id, f.userId, { reason: 'The transfer bounced', keepMatch: true });
      expect((await loose(bank)).map(Number)).toEqual([58]);
      await matched(mirror.id, bank);
      expect(await loose(bank)).toEqual([]);
    });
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

describe('what is matched to what, and what stays', () => {
  it('two adjustments no movement explains, sealed beside a matched fee: neither borrows its match, and reopening undoes the three', async () => {
    const { bank, session, charge, fee, minus, plus } = await postedReconciliation();
    const feeMatch = (await query<{ id: string }>('SELECT id FROM reconciliation_matches WHERE bank_transaction_id = $1', [charge])).rows[0].id;
    const seal = (await lineOf(minus.id, bank)).seal;
    expect([(await lineOf(fee.id, bank)).seal, (await lineOf(plus.id, bank)).seal]).toEqual([seal, seal]);

    const own = await refused(() => reverseJournalEntry(fee.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED');
    expect(own).toContain(`${fee.entry_number}, in ${bank.name}, the movement 2026-07-15 -58.00 MXN (reconciliation ${session}, posted)`);
    expect(own).toContain('reverses it together with its match, and with it every other entry');
    for (const [entry, act, key] of [
      [minus, () => reverseJournalEntry(minus.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED'],
      [plus, () => voidJournalEntry(plus.id, f.userId, WHY), 'error.ENTRY_LINE_RECONCILED.void'],
    ] as const) {
      const said = await refused(act, key);
      expect(said).toContain(`${entry.entry_number}, in ${bank.name}, sealed with no live match of its own (reconciliation ${session}, posted)`);
      expect(said).toContain(`bank reconciliation reopen ${session} --reason "<why>" reverses it, and with it every other entry that reconciliation posted.`);
      for (const text of [/58\.00/, new RegExp(feeMatch), /movement/, /its match/]) expect(said).not.toMatch(text);
      const spoken = (await act().catch((e: AppError) => e.localized('es'))) as string;
      expect(spoken).toContain(`${entry.entry_number}, en ${bank.name}, sellada sin un cotejo vivo propio (conciliación ${session}, posted)`);
      for (const text of [/58\.00/, new RegExp(feeMatch), /movimiento/, /su cotejo/]) expect(spoken).not.toMatch(text);
    }

    await reverseJournalEntry(minus.id, f.userId, { reason: 'It was not owed', keepMatch: true });
    expect(await keptIn(minus.id)).toEqual([[{
      entry: minus.entry_number, bank_account: bank.name, amount: '-20.00', matched_amount: '0.00', matches: [],
      group: { id: seal, matches: [feeMatch], movements: [charge] },
    }]]);
    expect(await lineOf(minus.id, bank)).toMatchObject({ sealed: true, seal });

    // The way out it named does what it said: every entry of that reconciliation, the one already reversed not twice.
    const { reversals } = await reopenSession(scope(), session, { reason: WHY }, by());
    expect(reversals.map((x) => [x.entryNumber, x.reusedReversal]).sort()).toEqual(
      [[fee.entry_number, false], [minus.entry_number, true], [plus.entry_number, false]].sort()
    );
    expect((await query('SELECT 1 FROM reconciliation_matches WHERE id = $1 AND unapplied_at IS NOT NULL', [feeMatch])).rowCount).toBe(1);
  });

  /** The bank movements, the lines of each entry, in the order the matcher takes them, and the adjustment declared. */
  const GROUPS: Array<{ title: string; bank: string[]; books: Array<{ of: number; amount: string }>; adjust?: string; takes: string[]; card?: true }> = [
    { title: 'a deposit of 98.00, two items of 50.00 and a fee of 2.00', bank: ['98.00'], books: [{ of: 0, amount: '50.00' }, { of: 1, amount: '50.00' }], adjust: '-2.00', takes: ['50.00', '48.00'] },
    { title: 'the same in the other order', bank: ['98.00'], books: [{ of: 1, amount: '50.00' }, { of: 0, amount: '50.00' }], adjust: '-2.00', takes: ['48.00', '50.00'] },
    { title: 'the same with no adjustment, the control', bank: ['100.00'], books: [{ of: 0, amount: '50.00' }, { of: 1, amount: '50.00' }], takes: ['50.00', '50.00'] },
    { title: 'one entry alone, 100.00 against 98.00', bank: ['98.00'], books: [{ of: 0, amount: '100.00' }], adjust: '-2.00', takes: ['98.00'] },
    {
      title: 'two deposits, three entries, one of them with two lines, and a fee',
      bank: ['70.00', '27.00'],
      books: [{ of: 0, amount: '30.00' }, { of: 1, amount: '45.00' }, { of: 0, amount: '15.00' }, { of: 2, amount: '10.00' }], adjust: '-3.00',
      takes: ['45.00', '45.00', '7.00'],
    },
    { title: 'purchases on a credit card, which its statement writes positive', bank: ['58.00'], books: [{ of: 0, amount: '-50.00' }, { of: 1, amount: '-10.00' }], adjust: '2.00', takes: ['-50.00', '-8.00'], card: true },
  ];
  it.each(GROUPS)('the refusal says what the reversal then keeps: $title', async ({ bank: moves, books, adjust, takes, card }) => {
    const bank = await account('MXN', card ? 'credit-card' : 'checking');
    const entries: JournalEntry[] = [];
    for (const n of [...new Set(books.map((b) => b.of))].sort()) {
      entries.push(await createJournalEntry(f.entityId, DAY, JournalEntryType.STANDARD, 'Sale', books.filter((b) => b.of === n).flatMap(({ amount }) => {
        const [money, out] = [amount.replace('-', ''), amount.startsWith('-')];
        return [
          { account_id: bank.gl, debit_amount: out ? null : money, credit_amount: out ? money : null, description: amount },
          { account_id: f.cuentas['4100'], debit_amount: out ? money : null, credit_amount: out ? null : money, description: 'Sale' },
        ];
      }), f.userId, { autoPost: true }));
    }
    const items: Array<{ id: string }> = [];
    for (const b of books) {
      items.push((await query<{ id: string }>(
        'SELECT id FROM journal_entry_lines WHERE journal_entry_id = $1 AND account_id = $2 AND description = $3', [entries[b.of].id, bank.gl, b.amount]
      )).rows[0]);
    }
    const moved: string[] = [];
    for (const [i, amount] of moves.entries()) moved.push(await movement(bank, amount, `2026-07-${15 + i}`));
    const g = await crearGrupoDeCotejo(scope(), {
      cuentaId: bank.id, banco: moved, libros: items, ...(adjust ? { ajustes: [{ concepto: 'Bank fee', importe: adjust }] } : {}),
    }, by());

    const said: string[] = [];
    for (const e of entries) said.push(await refused(() => reverseJournalEntry(e.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED'));
    const matchesOf: string[] = [];
    for (const [n, e] of entries.entries()) {
      await reverseJournalEntry(e.id, f.userId, { reason: 'The bank gave it back', keepMatch: true });
      const [[kept]] = (await keptIn(e.id)) as Kept[][];
      const inBooks = books.filter((b) => b.of === n).reduce((s, b) => s.plus(b.amount), new Decimal(0)).toFixed(2);
      expect(kept).toMatchObject({ amount: inBooks, matched_amount: takes[n], group: { id: g.groupId } });
      const line = await wordsOf(kept, bank, card ? -1 : 1);
      expect(said[n]).toContain(line);
      expect(kept.matches).toContain(/\(match (\S+)\)/.exec(said[n])![1]);
      expect([...kept.group.movements].sort()).toEqual([...moved].sort());
      matchesOf.push(...kept.matches);
    }
    // Every match of the group is of one entry, and of one alone.
    expect(matchesOf.sort()).toEqual(g.cotejos.map((c) => c.matchId).sort());
  });

  it('the one command named for a shared deposit frees every entry of its group, also one sealed there with no match', async () => {
    const bank = await account();
    const [one, two, loose] = [await expense('50.00', bank), await expense('50.00', bank), await expense('7.00', bank)];
    const items = await Promise.all([one, two].map(async (e) => ({ id: (await lineOf(e.id, bank)).id })));
    const g = await crearGrupoDeCotejo(scope(), {
      cuentaId: bank.id, banco: [await movement(bank, '-98.00')], libros: items, ajustes: [{ concepto: 'Rounding', importe: '2.00' }],
    }, by());
    // Until a check refused it, a group could seal an item that got no part of its movements.
    await query('UPDATE journal_entry_lines SET is_reconciled = true, reconciled_at = NOW(), reconciliation_id = $2 WHERE id = $1', [(await lineOf(loose.id, bank)).id, g.groupId]);
    const said = await refused(() => reverseJournalEntry(loose.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED');
    expect(said).toContain(`${loose.entry_number}, in ${bank.name}, sealed with no live match of its own.`);
    const named = /undo the match of the group that seals it first: mnemosine bank match unapply (\S+) /.exec(said);
    expect(g.cotejos.map((c) => c.matchId)).toContain(named?.[1]);
    expect(said).not.toContain('98.00');

    const own = await refused(() => reverseJournalEntry(two.id, f.userId, { reason: WHY }), 'error.ENTRY_LINE_RECONCILED');
    expect(own).toContain('That undoes its whole group, the other book items of it included.');
    const command = [...own.matchAll(/bank match unapply (\S+) /g)].map((m) => m[1]);
    expect(command).toEqual([g.cotejos.find((c) => c.entidadId === items[1].id)?.matchId]);
    await desaplicarCotejo(scope(), command[0], { ...by(), motivo: 'cotejo-erroneo' });
    for (const e of [one, two, loose]) {
      expect(await lineOf(e.id, bank)).toMatchObject({ sealed: false, seal: null });
      await reverseJournalEntry(e.id, f.userId, { reason: WHY });
      expect(await keptIn(e.id)).toEqual([null]);
    }
  });

  it('the preview of a reversal that keeps its match is the entry it then posts, line by line; and the trail outlives the match', async () => {
    const bank = await account();
    const entry = await expense('58.00', bank);
    const match = await matched(entry.id, bank);
    const typed = ['reverse', entry.entry_number, '--reason', 'The transfer bounced', '--keep-match', '--date', '2026-07-20'];
    const before = await count();
    expect(await entryCli(...typed, '--dry-run')).toEqual({ exit: 0, message: '' });
    expect(await count()).toBe(before);
    const preview = printed;
    expect(await entryCli(...typed, '--yes')).toEqual({ exit: 0, message: '' });
    const { rows: lines } = await query<{ code: string; day: string; debit: string | null; credit: string | null }>(
      `SELECT a.code, je.entry_date::text AS day, l.debit_amount::numeric(19,2)::text AS debit, l.credit_amount::numeric(19,2)::text AS credit
         FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
        WHERE je.id = $1 ORDER BY l.line_number`,
      [await mirrorOf(entry.id)]
    );
    expect(lines).toHaveLength(2);
    expect(preview).toContain('dated 2026-07-20');
    const table = preview.split('\n');
    const head = table.findIndex((l) => l.startsWith('account'));
    const end = table[head].indexOf('debit') + 'debit'.length;
    const shown = table.slice(head + 2, head + 2 + lines.length + 1).filter((l) => l !== '').map((l) => ({
      code: l.split(' ')[0], day: '2026-07-20', debit: l.slice(end - 'debit'.length, end).trim() || null, credit: l.slice(end).trim() || null,
    }));
    expect(shown).toEqual(lines);

    // The match undone later, as wrong: its row and that of the reversal still say what was, and who.
    await desaplicarCotejo(scope(), match, { ...by(), motivo: 'cotejo-erroneo' });
    expect(await keptIn(entry.id)).toMatchObject([[{ entry: entry.entry_number, matched_amount: '-58.00', matches: [match] }]]);
    const { rows } = await query(
      `SELECT rm.matched_amount::numeric(19,2)::text AS amount, rm.unapply_reason AS why, rm.unapplied_by AS who, m.reverses_entry_id AS mirror_of
         FROM reconciliation_matches rm, journal_entries m WHERE rm.id = $1 AND m.id = $2`,
      [match, await mirrorOf(entry.id)]
    );
    expect(rows).toEqual([{ amount: '58.00', why: 'cotejo-erroneo', who: f.userId, mirror_of: entry.id }]);
  });
});

describe('an undo is whole or it is nothing, and it is done once', () => {
  it('a failure in the middle leaves nothing: the reversal that keeps its match, the undoing of the match, and the reversal after it', async () => {
    const bank = await account();
    const kept = await expense('58.00', bank);
    await matched(kept.id, bank);
    expect((await whole(() => reverseJournalEntry(kept.id, f.userId, { reason: WHY, keepMatch: true }))).failures).toBeGreaterThan(0);
    expect(await keptIn(kept.id)).toHaveLength(1);

    const wrong = await expense('59.00', bank);
    const match = await matched(wrong.id, bank);
    expect((await whole(() => desaplicarCotejo(scope(), match, { ...by(), motivo: 'cotejo-erroneo' }))).failures).toBeGreaterThan(0);
    expect((await whole(() => voidJournalEntry(wrong.id, f.userId, WHY))).failures).toBeGreaterThan(0);
    expect(await mirrorOf(wrong.id)).not.toBeNull();
  });

  it('a failure in the middle of a reopening leaves the three entries, their match and the signature', async () => {
    const { session } = await postedReconciliation();
    const { done, failures } = await whole(() => reopenSession(scope(), session, { reason: WHY }, by()));
    expect(done.reversals).toHaveLength(3);
    // One per mirror at least, and that of the session.
    expect(failures).toBeGreaterThan(3);
  });

  /** Two at once: one does it, the other is told so, and there is one mirror and one trail. */
  async function once(entryId: string, one: () => Promise<unknown>, other: () => Promise<unknown>, refusals: string[]): Promise<void> {
    const outcomes = await Promise.allSettled([one(), other()]);
    const failed = outcomes.flatMap((o) => (o.status === 'rejected' ? [(o.reason as AppError).messageKey?.key] : []));
    expect(failed).toHaveLength(1);
    expect(refusals).toContain(failed[0]);
    expect((await query('SELECT 1 FROM journal_entries WHERE entity_id = $1 AND reverses_entry_id = $2', [f.entityId, entryId])).rowCount).toBe(1);
    expect(await keptIn(entryId)).toHaveLength(1);
  }

  it('two reversals at once post one mirror; a reversal and a void at once, too', async () => {
    const bank = await account();
    const twice = await expense('58.00', bank);
    await matched(twice.id, bank);
    const reverse = (e: JournalEntry, keepMatch: boolean) => () => reverseJournalEntry(e.id, f.userId, { reason: WHY, keepMatch });
    await once(twice.id, reverse(twice, true), reverse(twice, true), ['error.ALREADY_REVERSED']);
    const mixed = await expense('59.00', bank);
    await matched(mixed.id, bank);
    await once(mixed.id, reverse(mixed, true), () => voidJournalEntry(mixed.id, f.userId, WHY), ['error.ENTRY_LINE_RECONCILED.void', 'error.ALREADY_REVERSED']);
  });

  it('the same command typed twice at once, with one key, posts one mirror; typed a third time it answers the recorded one', async () => {
    const bank = await account();
    const entry = await expense('58.00', bank);
    await matched(entry.id, bank);
    const typed = ['reverse', entry.entry_number, '--reason', WHY, '--keep-match', '--idempotency-key', `T-${entry.id}`, '--yes'];
    const streams = [process.stdout.write, process.stderr.write] as const;
    const exits = await Promise.all([entryCli(...typed), entryCli(...typed)]).finally(() => { [process.stdout.write, process.stderr.write] = streams; });
    // The second finds the entry reversed (5) or, when the first already recorded its key, that act (0): either way, one mirror.
    expect([[0, 0], [0, 5]]).toContainEqual(exits.map((e) => e.exit).sort());
    expect((await query('SELECT 1 FROM journal_entries WHERE entity_id = $1 AND reverses_entry_id = $2', [f.entityId, entry.id])).rowCount).toBe(1);
    expect(await entryCli(...typed)).toEqual({ exit: 0, message: '' });
    expect(await keptIn(entry.id)).toHaveLength(1);
  });

  it('a writer that holds the line and then writes its seal, as a match does, and a reversal between the two: no deadlock', async () => {
    const bank = await account();
    const entry = await expense('58.00', bank);
    const { id } = await lineOf(entry.id, bank);
    await withTransaction(async (client) => {
      await client.query('SELECT id FROM journal_entry_lines WHERE id = $1 FOR UPDATE', [id]);
      const reversal = reverseJournalEntry(entry.id, f.userId, { reason: WHY }).then(() => 'posted', (e: AppError) => e.message);
      await Promise.race([reversal, new Promise((ok) => setTimeout(ok, 1500))]);
      await client.query('UPDATE journal_entry_lines SET is_reconciled = true, reconciled_at = NOW(), reconciliation_id = $2 WHERE id = $1', [id, uuidv4()]);
      expect(await reversal).toBe('posted');
    });
    expect(await keptIn(entry.id)).toEqual([null]);
  });

  it('a match undone while its entry is reversed: the reversal is refused by the match or finds the line free, never half', async () => {
    const bank = await account();
    for (let i = 0; i < 15; i += 1) {
      const entry = await expense('58.00', bank);
      const match = await matched(entry.id, bank);
      const [undone, reversal] = await Promise.allSettled([
        desaplicarCotejo(scope(), match, { ...by(), motivo: 'cotejo-erroneo' }),
        reverseJournalEntry(entry.id, f.userId, { reason: WHY }),
      ]);
      // Neither blocks the other for good: a deadlock would end one of them with an error of the database.
      expect(undone.status).toBe('fulfilled');
      expect((await lineOf(entry.id, bank)).sealed).toBe(false);
      if (reversal.status === 'rejected') {
        expect((reversal.reason as AppError).messageKey?.key).toBe('error.ENTRY_LINE_RECONCILED');
        expect(await mirrorOf(entry.id)).toBeNull();
      } else expect(await mirrorOf(entry.id)).not.toBeNull();
    }
  });
});

describe('the other doors', () => {
  it('batch reverse names every reconciled entry, not the first, and mirrors none', async () => {
    const bank = await account();
    const { batchId, posted } = await batchOf([bank, '10.00'], [bank, '20.00'], [bank, '30.00']);
    const matches = [await matched(posted[0].id, bank), await matched(posted[2].id, bank)];

    const undo = () => reverseBatch(who(), batchId, f.userId, { reason: WHY });
    const said = await refused(undo, 'error.ENTRY_LINE_RECONCILED.batch');
    for (const text of [posted[0].entry_number, posted[2].entry_number, ...matches]) expect(said).toContain(text);
    expect(said).not.toContain(posted[1].entry_number);
    for (const m of matches) await desaplicarCotejo(scope(), m, { ...by(), motivo: 'cotejo-erroneo' });
    const { done, failures } = await whole(undo);
    expect(done.espejos).toHaveLength(3);
    expect(failures).toBeGreaterThanOrEqual(3);
    // The same command again mirrors nothing twice.
    const after = await count();
    await expect(undo()).rejects.toThrow();
    expect(await count()).toBe(after);
  });

  it.each(['approved', 'posted'] as const)('entries of a batch in groups of their own, %s with their reconciliation: it is reopened once, each match undone, and the commands as written let the batch go', async (state) => {
    const [bank, other] = [await account(), await account()];
    const { batchId, posted } = await batchOf([bank, '28.00'], [bank, '30.00'], [other, '58.00']);
    const signed = async (of: Bank, entries: Posted[]) => {
      const statement = await julyStatement(of);
      const session = (await abrirSesion(scope(), { cuenta: of.id, periodo: '2026-07' }, by())).sesionId;
      const matches: string[] = [];
      for (const e of entries) matches.push(await matched(e.id, of, session, statement));
      await cerrarSesion(scope(), session, {}, by());
      await aprobarSesion(scope(), session, { motivo: 'July statement' }, { userId: secondUser });
      if (state === 'posted') await contabilizarSesion(scope(), session, {}, { userId: secondUser });
      return { session, matches };
    };
    const [july, alone] = [await signed(bank, posted.slice(0, 2)), await signed(other, posted.slice(2))];

    const undo = () => reverseBatch(who(), batchId, f.userId, { reason: WHY });
    const said = await refused(undo, 'error.ENTRY_LINE_RECONCILED.batch');
    const told = [...said.matchAll(/mnemosine bank (reconciliation reopen|match unapply) (\S+)/g)].map((m) => [m[1], m[2]]);
    const [reopenings, undoings] = ['reconciliation reopen', 'match unapply'].map((verb) => told.filter(([v]) => v === verb).map(([, id]) => id));
    // Two reconciliations, the control: each one is reopened, and none of them twice.
    expect([...reopenings].sort()).toEqual([july.session, alone.session].sort());
    expect([...undoings].sort()).toEqual([...july.matches, ...alone.matches].sort());

    for (const [verb, id] of told) {
      if (verb === 'match unapply') await desaplicarCotejo(scope(), id, { ...by(), motivo: 'cotejo-erroneo' });
      else await reopenSession(scope(), id, { reason: WHY }, by());
    }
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

    expect((await whole(() => restore(true))).failures).toBeGreaterThan(1);
    const after = await count();
    await expect(restore(true)).rejects.toThrow();
    expect(await count()).toBe(after);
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
