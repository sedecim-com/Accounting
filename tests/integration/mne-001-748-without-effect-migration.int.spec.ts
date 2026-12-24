import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import pg from 'pg';

/**
 * Migration 422 (MNE-001-748) · the record of filed returns gains the return
 * that leaves an obligation without effect, over a database that already keeps
 * the returns of two firms.
 *
 * The bench of migration-420: a database of its own whose tables belong to a
 * NOBYPASSRLS role, hardened, and the file run as migrate.ts runs it. A row the
 * constraints of 337 refuse can only be there with one of them replaced
 * by hand, so that is how the second firm gets one. All data is synthetic.
 */

const ADMIN =
  process.env.TEST_ADMIN_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const TAG = randomBytes(4).toString('hex');
const DATABASE = `mnem_748_${TAG}`;
const MIGRATOR = `it_mig748_${TAG}`;
const DIR = path.join(__dirname, '..', '..', 'src', 'database', 'migrations');
const FILES = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
const FILE = FILES.find((f) => f.endsWith('_a_return_can_leave_an_obligation_without_effect.sql'))!;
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

interface Firm { tenant: string; entity: string }
let one: Firm;
let two: Firm;

async function firm(name: string): Promise<Firm> {
  const f = { tenant: randomUUID(), entity: randomUUID() };
  const org = randomUUID();
  await judge.query('INSERT INTO tenants (id, name, subdomain, schema_name) VALUES ($1, $2, $3, $4)',
    [f.tenant, name, `${name}-${TAG}`, `s_${name}_${TAG}`]);
  await judge.query(`INSERT INTO organizations (id, tenant_id, name, type) VALUES ($1, $2, $3, 'holding')`, [org, f.tenant, name]);
  await judge.query(
    `INSERT INTO legal_entities (id, tenant_id, organization_id, name, entity_type, tax_id, tax_id_type, incorporation_country, functional_currency)
     VALUES ($1, $2, $3, $4, 'corporation', 'XAXX010101000', 'rfc', 'MX', 'MXN')`, [f.entity, f.tenant, org, name]);
  return f;
}

interface Row {
  ack: string; type?: string; obligation?: string; period: string; filedOn: string; inFavor?: string; payable?: string;
  replaces?: string; line?: string; paid?: string;
}
async function file(f: Firm, x: Row): Promise<string> {
  const { rows } = await judge.query<{ id: string }>(
    `INSERT INTO filed_tax_returns (entity_id, obligation, period, return_type, replaces_return_id, filed_on,
                                    acknowledgement_number, balance_in_favor, amount_payable, capture_line, amount_paid, paid_on)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::numeric, CASE WHEN $11::numeric IS NULL THEN NULL ELSE $6::date END) RETURNING id`,
    [f.entity, x.obligation ?? 'iva_monthly', x.period, x.type ?? (x.replaces ? 'amended' : 'original'), x.replaces ?? null, x.filedOn,
     x.ack, x.inFavor ?? '0', x.payable ?? '0', x.line ?? null, x.paid ?? null]);
  return rows[0].id;
}

/** Every row of the record as text, with the transaction that wrote it: what must not move. */
const state = async () => ({
  rows: (await judge.query(`SELECT to_jsonb(r)::text AS row, r.xmin::text AS written FROM filed_tax_returns r ORDER BY seq`)).rows,
  credits: (await judge.query('SELECT to_jsonb(c)::text AS row FROM filed_tax_return_credits c ORDER BY seq')).rows,
  uses: (await judge.query('SELECT to_jsonb(u)::text AS row FROM tax_balance_uses u ORDER BY seq')).rows,
});
const rules = async () =>
  (await judge.query(
    `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'filed_tax_returns'::regclass
     UNION ALL SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'filed_tax_returns' ORDER BY 1, 2`)).rows;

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
  for (const f of FILES.filter((x) => x < FILE)) await apply(sqlOf(f));
  await db.query(`SET ROLE ${MIGRATOR}`);
  await db.query(fs.readFileSync(path.join(DIR, '..', 'rls-policies.sql'), 'utf-8'));

  one = await firm('one');
  two = await firm('two');
  for (const f of [one, two]) {
    // July leaves 5,000.00, amended to 4,200.00; August credits 3,000.00 of it and 100.00 were offset.
    const july = await file(f, { ack: 'OP-SYN-0701', period: '2026-07-01', filedOn: '2026-08-14', inFavor: '5000' });
    await file(f, { ack: 'OP-SYN-0702', period: '2026-07-01', filedOn: '2026-09-10', inFavor: '4200', replaces: july });
    const august = await file(f, { ack: 'OP-SYN-0801', period: '2026-08-01', filedOn: '2026-09-15' });
    await file(f, { ack: 'OP-SYN-0801', obligation: 'isr_provisional', period: '2026-08-01', filedOn: '2026-09-15' });
    await judge.query(
      `INSERT INTO filed_tax_return_credits (entity_id, obligation, return_id, return_period, source_return_id, source_period, amount)
       VALUES ($1, 'iva_monthly', $2, '2026-08-01', $3, '2026-07-01', 3000)`, [f.entity, august, july]);
    await judge.query(
      `INSERT INTO tax_balance_uses (entity_id, obligation, kind, source_return_id, source_period, used_on, amount, reference, offset_period)
       VALUES ($1, 'iva_monthly', 'compensation', $2, '2026-07-01', '2026-10-01', 100, 'SYN', '2026-09-01')`, [f.entity, july]);
  }
}, 900_000);

afterAll(async () => {
  await judge?.end();
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
  await admin?.query(`DROP ROLE IF EXISTS ${MIGRATOR}`);
  await admin?.end();
});

describe('the migration of MNE-001-748', () => {
  it('over a row the record does not admit it stops, names it and changes nothing, for the owner and for a superuser', async () => {
    await judge.query('ALTER TABLE filed_tax_returns DROP CONSTRAINT filed_tax_return_amendment_names_what_it_replaces');
    stray = await file(two, { ack: 'OP-SYN-X', type: 'amended', period: '2026-06-01', filedOn: '2026-07-17' });
    await judge.query(
      `ALTER TABLE filed_tax_returns ADD CONSTRAINT filed_tax_return_amendment_names_what_it_replaces
         CHECK (replaces_return_id IS DISTINCT FROM id) NOT VALID`);
    const before = [await state(), await rules()];
    for (const role of [MIGRATOR, null]) {
      const error = await stopped(sqlOf(FILE), role);
      expect(error.code).toBe('23514');
      expect(error.message).toContain('holds 1 row(s)');
      expect(error.message).toContain(`${stray} (entity ${two.entity}, iva_monthly, period 2026-06-01, type amended, number OP-SYN-X)`);
      expect(error.message).toContain('Nothing was changed.');
      // A double quote would cut the message in the runner's log (safeErrorLog).
      expect(error.message).not.toContain('"');
      expect([await state(), await rules()]).toEqual(before);
    }
  });

  it('without the opt-in the owner is refused the count, instead of being told there is nothing', async () => {
    expect((await stopped(sqlOf(FILE).replace('SET LOCAL row_security = on;', ''))).code).toBe('42501');
  });

  it('over the returns already filed it runs, and every row stays as it was written', async () => {
    await judge.query('ALTER TABLE filed_tax_returns DISABLE TRIGGER filed_tax_returns_append_only');
    await judge.query('DELETE FROM filed_tax_returns WHERE id = $1', [stray]);
    await judge.query('ALTER TABLE filed_tax_returns ENABLE TRIGGER filed_tax_returns_append_only');
    const before = await state();
    expect([before.rows, before.credits, before.uses].map((x) => x.length)).toEqual([8, 2, 2]);
    await apply(sqlOf(FILE));
    // `written` is the transaction of each row's version: the same one, so the file rewrote none.
    expect(await state()).toEqual(before);
    await expect(judge.query('DELETE FROM filed_tax_returns')).rejects.toThrow(/append-only: DELETE refused/);
  });

  it('the table keeps the return that leaves an obligation without effect, which names one and declares nothing', async () => {
    const june = { period: '2026-06-01', filedOn: '2026-07-17' };
    const filed = await file(one, { ...june, ack: 'OP-SYN-0601', inFavor: '700' });
    const none = { ...june, type: 'no_effect', ack: 'OP-SYN-0602', replaces: filed };
    const diot = await file(one, { ...june, obligation: 'diot', ack: 'DI-1' });
    const cases: Array<[Row, RegExp]> = [
      [{ ...none, replaces: undefined }, /filed_tax_return_amendment_names_what_it_replaces/],
      [{ ...none, type: 'original' }, /filed_tax_return_amendment_names_what_it_replaces/],
      [{ ...none, type: 'void', replaces: undefined }, /filed_tax_returns_return_type_check/],
      ...[{ inFavor: '1' }, { payable: '1' }, { line: 'LC-1' }, { paid: '0' }].map((x): [Row, RegExp] =>
        [{ ...none, ...x }, /filed_tax_return_without_effect_declares_nothing/]),
      [{ ...none, obligation: 'diot', replaces: diot }, /filed_tax_return_without_effect_declares_nothing/],
      [{ ...none, period: '2026-05-01' }, /filed_tax_return_replaces_its_own_period/],
    ];
    for (const [row, rule] of cases) await expect(file(one, row), String(rule)).rejects.toThrow(rule);
    const left = await file(one, none);
    await expect(file(one, { ...none, ack: 'OP-SYN-0603' })).rejects.toThrow(/filed_tax_return_replaced_once/);
    await file(one, { ...june, ack: 'OP-SYN-0604', inFavor: '650', replaces: left });
  });
});
