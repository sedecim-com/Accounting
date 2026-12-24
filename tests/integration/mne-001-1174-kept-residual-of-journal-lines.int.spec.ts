import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations, postJournalEntry } from '../../src/services/accounting/posting.js';
import { crearGrupoDeCotejo, desaplicarCotejo } from '../../src/services/banking/match-service.js';
import { crearAjuste } from '../../src/services/banking/reconciliation-adjustments.js';
import {
  abrirSesion, aprobarSesion, cerrarSesion, clasificarPartidasDeSesion, contabilizarSesion, estadoDeSesion,
} from '../../src/services/banking/reconciliation-service.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-1174 (#1297) · THE RESIDUAL KEPT ON A PAIRING OF JOURNAL LINES.
//
// The refusal of an unbalanced group promises that with `--residual keep` the
// difference «stays alive as a reconciling item». For a pairing of journal
// lines it stayed as bare variance: 1,000.00 of the statement paired with a
// line of 990.00 left the reconciliation 10.00 apart with nothing to chase.
// Hand figures; every party is synthetic.
// ============================================================

let f: Fixture;
let secondUser: string;
const scope = () => entityScope(f.tenantId, f.entityId);

/** A peso account with a GL account of its own, one statement line and one posted book line. */
async function scenario(tag: string, bankAmount: string, bookAmount: string): Promise<{ account: string; tx: string; line: string }> {
  const gl = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1,$2,$3,'asset','current_assets',$4,'debit',$5)`,
    [gl, `1112-74${tag}`, `Banco 1174 ${tag}`, f.entityId, f.userId]
  );
  const account = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1,$2,$3,'Banco',$4,'MXN','checking')`,
    [account, f.entityId, `Operativa 1174 ${tag}`, gl]
  );
  const statement = uuidv4();
  await query(
    `INSERT INTO bank_statements (id, entity_id, bank_account_id, period_start, period_end,
       opening_balance, closing_balance, currency_code, source_format, file_sha256, imported_by)
     VALUES ($1,$2,$3,'2026-07-01','2026-07-31',0,$4,'MXN','csv',$5,$6)`,
    [statement, f.entityId, account, bankAmount, uuidv4().replace(/-/g, '') + 'a'.repeat(32), f.userId]
  );
  const tx = uuidv4();
  await query(
    `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched, statement_id)
     VALUES ($1,$2,'2026-07-15',$3,'credit','DEPOSITO',false,$4)`,
    [tx, account, bankAmount, statement]
  );
  const entry = await createJournalEntry(
    f.entityId, '2026-07-15', JournalEntryType.STANDARD, `Deposit ${tag}`,
    [
      { account_id: gl, debit_amount: bookAmount, credit_amount: null, description: 'Deposit' },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: bookAmount, description: 'Deposit' },
    ],
    f.userId
  );
  await postJournalEntry(entry.id, f.userId);
  const line = await query<{ id: string }>(
    'SELECT id FROM journal_entry_lines WHERE journal_entry_id = $1 AND account_id = $2', [entry.id, gl]
  );
  return { account, tx, line: line.rows[0].id };
}

const pair = (s: { account: string; tx: string; line: string }) =>
  crearGrupoDeCotejo(scope(), { cuentaId: s.account, banco: [s.tx], libros: [{ id: s.line }], residual: 'keep' }, { userId: f.userId });

async function open(account: string, period = '2026-07'): Promise<string> {
  return (await abrirSesion(scope(), { cuenta: account, periodo: period }, { userId: f.userId })).sesionId;
}
const classify = (session: string) => clasificarPartidasDeSesion(scope(), session, { userId: f.userId });

/** The items still open of a session: type, amount and the book line they hang from. */
async function openItems(session: string): Promise<Array<[string, string, string | null]>> {
  const r = await query<{ type: string; amount: string; line: string | null }>(
    `SELECT tipo AS type, importe::text AS amount, journal_entry_line_id AS line FROM reconciling_items
      WHERE reconciliation_session_id = $1 AND resuelta_at IS NULL ORDER BY importe`,
    [session]
  );
  return r.rows.map((x) => [x.type, x.amount, x.line]);
}
const variance = async (session: string) => (await estadoDeSesion(scope(), { sesionId: session })).aritmetica.variacion;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1174 kept residual of journal lines');
  secondUser = uuidv4();
  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name, roles, permissions, accessible_entities, is_active)
     VALUES ($1,$2,$3,'x','Second','Signer','["owner"]'::jsonb,'["*"]'::jsonb,$4::jsonb,true)`,
    [secondUser, f.tenantId, `it1174-${secondUser.slice(0, 8)}@example.test`, JSON.stringify([f.entityId])]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('1,000.00 of the statement paired with a book line of 990.00 and --residual keep', () => {
  it('leaves an item of 10.00 on that line, still open on a second pass, until its adjustment is posted', async () => {
    const s = await scenario('a', '1000.00', '990.00');
    expect((await pair(s)).residual).toBe('10.0000');

    const session = await open(s.account);
    expect((await classify(session)).levantadas).toHaveLength(1);
    expect(await openItems(session)).toEqual([['abono-del-banco', '10.0000', s.line]]);
    // Books 990.00 + 10.00 = bank 1,000.00: explained by a named item, not by a variance.
    expect(await variance(session)).toBe('0.00');

    const again = await classify(session);
    expect([again.levantadas.length, again.resueltas]).toEqual([0, 0]);
    expect(await openItems(session)).toHaveLength(1);

    const item = (await query<{ id: string }>('SELECT id FROM reconciling_items WHERE reconciliation_session_id = $1', [session])).rows[0].id;
    await query(`UPDATE reconciling_items SET fecha_esperada = '2026-08-15', responsable = 'tesoreria' WHERE id = $1`, [item]);
    const interest = await query<{ code: string }>('SELECT code FROM accounts WHERE id = $1', [f.cuentas['4100']]);
    await crearAjuste(f.entityId, session, { tipo: 'interes', cuenta: interest.rows[0].code, importe: '10.00' }, f.userId, { reconcilingItemId: item });
    await cerrarSesion(scope(), session, {}, { userId: f.userId });
    await aprobarSesion(scope(), session, { motivo: 'July' }, { userId: secondUser });
    expect((await contabilizarSesion(scope(), session, {}, { userId: secondUser })).posteados).toBe(1);
    expect(await openItems(session)).toEqual([]);
    expect(await variance(session)).toBe('0.00');

    // August does not raise again what the adjustment put in the books.
    await query(
      `INSERT INTO bank_statements (id, entity_id, bank_account_id, period_start, period_end,
         opening_balance, closing_balance, currency_code, source_format, file_sha256, imported_by)
       VALUES ($1,$2,$3,'2026-08-01','2026-08-31',1000,1000,'MXN','csv',$4,$5)`,
      [uuidv4(), f.entityId, s.account, 'b'.repeat(64), f.userId]
    );
    const august = await open(s.account, '2026-08');
    expect((await classify(august)).levantadas).toEqual([]);
  }, 60_000);

  it('the items of an earlier pass are resolved by the pairing; only the 10.00 stays', async () => {
    const s = await scenario('b', '1000.00', '990.00');
    const session = await open(s.account);
    expect((await classify(session)).levantadas).toHaveLength(2);
    await pair(s);
    const r = await classify(session);
    expect([r.levantadas.length, r.resueltas]).toEqual([1, 2]);
    expect(await openItems(session)).toEqual([['abono-del-banco', '10.0000', s.line]]);
  }, 60_000);

  it('undone, the 10.00 is resolved and both full amounts are items again; paired again, the 10.00 comes back', async () => {
    const s = await scenario('c', '1000.00', '990.00');
    const group = await pair(s);
    const session = await open(s.account);
    await classify(session);
    await desaplicarCotejo(scope(), group.cotejos[0].matchId, { userId: f.userId, motivo: 'cotejo-erroneo' });

    await classify(session);
    expect((await openItems(session)).map(([type, amount]) => [type, amount])).toEqual([
      ['deposito-en-transito', '990.0000'],
      ['abono-del-banco', '1000.0000'],
    ]);

    await pair(s);
    await classify(session);
    expect(await openItems(session)).toEqual([['abono-del-banco', '10.0000', s.line]]);
  }, 60_000);

  it('a pairing that balances to the cent raises nothing', async () => {
    const s = await scenario('d', '1000.00', '1000.00');
    await crearGrupoDeCotejo(scope(), { cuentaId: s.account, banco: [s.tx], libros: [{ id: s.line }] }, { userId: f.userId });
    const session = await open(s.account);
    expect((await classify(session)).levantadas).toEqual([]);
  }, 60_000);
});
