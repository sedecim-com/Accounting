import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import pg from 'pg';

/**
 * Migration 428 (MNE-001-1285) · the trace of an entry gains the columns of
 * money that comes in, of a transfer between own accounts, of another currency
 * and of another means of payment, over a database that already keeps the
 * traces of two firms.
 *
 * The bench of migration-420: a database of its own whose tables belong to a
 * NOBYPASSRLS role, hardened, and the file run as migrate.ts runs it. A row
 * 370 does not admit can only be there with its CHECK replaced by hand, so that
 * is how the second firm gets one. All data is synthetic.
 */

const ADMIN =
  process.env.TEST_ADMIN_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const TAG = randomBytes(4).toString('hex');
const DATABASE = `mnem_1285_${TAG}`;
const MIGRATOR = `it_mig1285_${TAG}`;
const DIR = path.join(__dirname, '..', '..', 'src', 'database', 'migrations');
const FILES = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
const FILE = FILES.find((f) => f.endsWith('_the_trace_of_a_typed_entry_covers_every_way_money_moves.sql'))!;
const sqlOf = (file: string): string => fs.readFileSync(path.join(DIR, file), 'utf-8');
const urlWithDatabase = (url: string, database: string): string => {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
};

let admin: pg.Client;
/** The runner: logs in as the superuser and works as MIGRATOR (SET ROLE). */
let db: pg.Client;
/** A superuser on this database: seeds, and judges what the file left. */
let judge: pg.Client;

interface Firm { tenant: string; entity: string; user: string; bank: string; other: string }
let one: Firm;
let two: Firm;

/** Runs `fn` with the foreign keys and triggers of other tables aside: the entries and their author are not judged here. */
async function aside<T>(fn: () => Promise<T>): Promise<T> {
  await judge.query("SET session_replication_role = 'replica'");
  try {
    return await fn();
  } finally {
    await judge.query("SET session_replication_role = 'origin'");
  }
}

async function firm(name: string): Promise<Firm> {
  const f = { tenant: randomUUID(), entity: randomUUID(), user: randomUUID(), bank: randomUUID(), other: randomUUID() };
  const org = randomUUID();
  await judge.query('INSERT INTO tenants (id, name, subdomain, schema_name) VALUES ($1, $2, $3, $4)',
    [f.tenant, name, `${name}-${TAG}`, `s_${name}_${TAG}`]);
  await judge.query(`INSERT INTO organizations (id, tenant_id, name, type) VALUES ($1, $2, $3, 'holding')`, [org, f.tenant, name]);
  await judge.query(
    `INSERT INTO legal_entities (id, tenant_id, organization_id, name, entity_type, tax_id, tax_id_type, incorporation_country, functional_currency)
     VALUES ($1, $2, $3, $4, 'corporation', 'XAXX010101000', 'rfc', 'MX', 'MXN')`, [f.entity, f.tenant, org, name]);
  await aside(async () => {
    for (const id of [f.bank, f.other]) {
      await judge.query(
        `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code)
         VALUES ($1, $2, $3, 'Banco', $4, 'MXN')`, [id, f.entity, `cuenta ${id.slice(0, 4)}`, randomUUID()]);
    }
  });
  return f;
}

const PARTY = { beneficiario: 'Equipos Sinteticos SA de CV', beneficiario_rfc: 'ESI010101AB1' };
const TRANSFER = { method: 'transfer', cuenta_destino: '014180000000002228', banco_destino_sat: '014', ...PARTY };
const CHECK = { method: 'check', check_number: '000123', ...PARTY };

/** A trace of an entry of its own. */
async function keep(f: Firm, values: Record<string, unknown>): Promise<string> {
  const row: Record<string, unknown> = {
    tenant_id: f.tenant, entity_id: f.entity, journal_entry_id: randomUUID(), bank_account_id: f.bank, created_by: f.user, ...values,
  };
  const columns = Object.keys(row);
  const { rows } = await aside(() => judge.query<{ id: string }>(
    `INSERT INTO journal_entry_payment_traces (${columns.join(', ')})
     VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(row)));
  return rows[0].id;
}

/** The rows and the constraints: what a stopped file must leave as it was. */
const state = async () => ({
  rows: (await judge.query<{ row: Record<string, unknown> }>(
    'SELECT to_jsonb(m) AS row FROM journal_entry_payment_traces m ORDER BY id')).rows,
  checks: (await judge.query(
    `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'journal_entry_payment_traces'::regclass ORDER BY conname`)).rows,
});

/** Runs the file with the floor of migrate.ts, in one transaction; as the owner unless told otherwise. */
async function apply(sql: string, role: string | null = MIGRATOR): Promise<void> {
  await db.query(role === null ? 'RESET ROLE' : `SET ROLE ${role}`);
  await db.query('SET row_security = off');
  await db.query('BEGIN');
  try {
    await db.query(sql);
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  }
}
const stopped = (sql: string, role?: string | null): Promise<pg.DatabaseError> =>
  apply(sql, role).then(() => { throw new Error('it did not stop'); }, (e: pg.DatabaseError) => e);

let stray: string;

beforeAll(async () => {
  if (!ADMIN) throw new Error('missing TEST_ADMIN_DATABASE_URL / MIGRATION_DATABASE_URL / DATABASE_URL');
  admin = new pg.Client({ connectionString: urlWithDatabase(ADMIN, 'postgres') });
  await admin.connect();
  await admin.query(`CREATE ROLE ${MIGRATOR} NOLOGIN NOBYPASSRLS`);
  await admin.query(`GRANT ${MIGRATOR} TO CURRENT_USER`);
  await admin.query(`CREATE DATABASE ${DATABASE} OWNER ${MIGRATOR}`);
  db = new pg.Client({ connectionString: urlWithDatabase(ADMIN, DATABASE) });
  await db.connect();
  judge = new pg.Client({ connectionString: urlWithDatabase(ADMIN, DATABASE) });
  await judge.connect();
  // 071 ends with RESET ROLE: in production that returns to mnemosine_owner, here to the superuser.
  for (const file of FILES.filter((f) => f < FILE)) await apply(sqlOf(file));
  await db.query(`SET ROLE ${MIGRATOR}`);
  await db.query(fs.readFileSync(path.join(DIR, '..', 'rls-policies.sql'), 'utf-8'));

  one = await firm('one');
  two = await firm('two');
  for (const f of [one, two]) for (const trace of [TRANSFER, CHECK]) await keep(f, trace);
}, 900_000);

afterAll(async () => {
  await judge?.end();
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
  await admin?.query(`DROP ROLE IF EXISTS ${MIGRATOR}`);
  await admin?.end();
});

describe('the traces kept before, and the ones the file lets in', () => {
  it('over a row 370 does not admit it stops, names it and changes nothing, for the owner and for a superuser', async () => {
    const NAME = 'journal_entry_payment_trace_by_method';
    const [{ def }] = (await judge.query<{ def: string }>(
      'SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1', [NAME])).rows;
    await judge.query(`ALTER TABLE journal_entry_payment_traces DROP CONSTRAINT ${NAME}`);
    stray = await keep(two, { ...TRANSFER, banco_destino_sat: null });
    await judge.query(`ALTER TABLE journal_entry_payment_traces ADD CONSTRAINT ${NAME} ${def} NOT VALID`);
    const before = await state();
    expect(before.rows).toHaveLength(5);
    for (const role of [MIGRATOR, null]) {
      const error = await stopped(sqlOf(FILE), role);
      expect(error.code).toBe('23514');
      expect(error.message).toContain(`holds 1 row(s) of a shape it does not admit: ${stray} (entity ${two.entity}, entry `);
      expect(error.message).toContain('Nothing was changed.');
      // A double quote would cut the message in the runner's log (safeErrorLog).
      expect(error.message).not.toContain('"');
      expect(await state()).toEqual(before);
    }
  });

  it('without the opt-in the owner is refused the count, instead of being told there is nothing', async () => {
    expect((await stopped(sqlOf(FILE).replace('SET LOCAL row_security = on;', ''))).code).toBe('42501');
  });

  it('with every row in shape it runs: each keeps its values, reads as money out in pesos, and stays insert-only', async () => {
    await aside(() => judge.query('DELETE FROM journal_entry_payment_traces WHERE id = $1', [stray]));
    const before = (await state()).rows;
    await apply(sqlOf(FILE));
    const added = {
      direction: 'out', currency_code: 'MXN', to_bank_account_id: null, payer_account: null, payer_bank_code: null,
      payer_foreign_bank: null, sat_method_code: null, exchange_rate: null, foreign_amount: null,
    };
    expect((await state()).rows).toEqual(before.map(({ row }) => ({ row: { ...row, ...added } })));
    await expect(judge.query('DELETE FROM journal_entry_payment_traces')).rejects.toThrow(/insert-only: DELETE refused/);
    await expect(judge.query("UPDATE journal_entry_payment_traces SET direction = 'in'")).rejects.toThrow(/insert-only: UPDATE refused/);
  });

  it('every shape the command writes enters', async () => {
    const payer = { payer_bank_code: '072', payer_account: '072180000000003331' };
    const usd = { currency_code: 'USD', exchange_rate: '18.5', foreign_amount: '500' };
    for (const shape of [
      TRANSFER, CHECK, { ...TRANSFER, ...usd },
      { direction: 'in', method: 'transfer', ...payer, ...PARTY },
      { direction: 'in', method: 'transfer', payer_foreign_bank: 'Synthetic Bank NA', ...PARTY, ...usd },
      { direction: 'in', method: 'check', check_number: '1', ...payer, ...PARTY },
      { direction: 'own', method: 'transfer', to_bank_account_id: one.other, ...PARTY },
      { method: 'other', sat_method_code: '99', ...PARTY },
      { direction: 'in', method: 'other', sat_method_code: '01', ...PARTY },
    ]) await keep(one, shape);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['money in with a destination', { ...TRANSFER, direction: 'in' }, 'by_method'],
    ['money in with no bank of the payer', { direction: 'in', method: 'transfer', ...PARTY }, 'by_method'],
    ['a cheque received with no account', { direction: 'in', method: 'check', check_number: '1', payer_bank_code: '072', ...PARTY }, 'by_method'],
    ['between own accounts with no second account', { direction: 'own', method: 'transfer', ...PARTY }, 'by_method'],
    ['another means with no code', { method: 'other', ...PARTY }, 'by_method'],
    ['another means told as a transfer (03)', { method: 'other', sat_method_code: '03', ...PARTY }, 'by_method'],
    ['a transfer with a method code', { ...TRANSFER, sat_method_code: '99' }, 'by_method'],
    ['a direction off the list', { ...TRANSFER, direction: 'up' }, 'journal_entry_payment_trace_'],
    ['dollars with no rate', { ...TRANSFER, currency_code: 'USD', foreign_amount: '500' }, 'currency'],
    ['pesos with a rate', { ...TRANSFER, exchange_rate: '1' }, 'currency'],
  ])('%s is refused', async (_case, values, check) => {
    await expect(keep(two, values)).rejects.toThrow(new RegExp(`violates check constraint .*${check}`));
  });
});
