import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import pg from 'pg';

/**
 * Migration 431 (MNE-001-1270) · the kinds of migration_source_files gain the
 * files of customers, vendors and assets, over a database that already keeps
 * the files of two firms.
 *
 * The bench of migration-420: a database of its own whose tables belong to a
 * NOBYPASSRLS role, hardened, and the file run as migrate.ts runs it. A row of
 * a kind nobody admits can only be there with the CHECK of 371 replaced by
 * hand, so that is how the second firm gets one. All data is synthetic.
 */

const ADMIN =
  process.env.TEST_ADMIN_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const TAG = randomBytes(4).toString('hex');
const DATABASE = `mnem_1270_${TAG}`;
const MIGRATOR = `it_mig1270_${TAG}`;
const DIR = path.join(__dirname, '..', '..', 'src', 'database', 'migrations');
const FILES = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
const FILE = FILES.find((f) => f.endsWith('_the_files_of_customers_vendors_and_assets_are_kept.sql'))!;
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
async function keep(f: Firm, kind: string): Promise<string> {
  const bytes = Buffer.from(`synthetic ${kind} of ${f.entity}`);
  const { rows } = await judge.query<{ id: string }>(
    `INSERT INTO migration_source_files (tenant_id, entity_id, kind, content, content_sha256, size_bytes, archived_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [f.tenant, f.entity, kind, bytes, createHash('sha256').update(bytes).digest('hex'), bytes.length, randomUUID()]);
  return rows[0].id;
}

/** The rows and the CHECK: what a stopped file must leave as it was. */
const state = async () => ({
  rows: (await judge.query('SELECT to_jsonb(m) AS row FROM migration_source_files m ORDER BY id')).rows,
  check: (await judge.query(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'migration_source_files_kind_check'`)).rows,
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
  for (const f of [one, two]) for (const kind of ['chart_of_accounts', 'trial_balance']) await keep(f, kind);
}, 900_000);

afterAll(async () => {
  await judge?.end();
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
  await admin?.query(`DROP ROLE IF EXISTS ${MIGRATOR}`);
  await admin?.end();
});

describe('the kinds of a kept file', () => {
  it('before the file, the three new kinds are refused', async () => {
    for (const kind of ['customers', 'vendors', 'fixed_assets']) {
      await expect(keep(one, kind), kind).rejects.toThrow(/migration_source_files_kind_check/);
    }
  });

  it('over a row no list admits it stops, names it and changes nothing, for the owner and for a superuser', async () => {
    await judge.query(`ALTER TABLE migration_source_files DROP CONSTRAINT migration_source_files_kind_check`);
    stray = await keep(two, 'employees');
    await judge.query(
      `ALTER TABLE migration_source_files ADD CONSTRAINT migration_source_files_kind_check
         CHECK (kind IN ('chart_of_accounts', 'trial_balance')) NOT VALID`);
    const before = await state();
    expect(before.rows).toHaveLength(5);
    for (const role of [MIGRATOR, null]) {
      const error = await stopped(sqlOf(FILE), role);
      expect(error.code).toBe('23514');
      expect(error.message).toContain(`holds 1 row(s) of a kind it does not admit: ${stray} (entity ${two.entity}, kind employees). Nothing was changed.`);
      // A double quote would cut the message in the runner's log (safeErrorLog).
      expect(error.message).not.toContain('"');
      expect(await state()).toEqual(before);
    }
  });

  it('without the opt-in the owner is refused the count, instead of being told there is nothing', async () => {
    const without = sqlOf(FILE).replace('SET LOCAL row_security = on;', '');
    expect((await stopped(without)).code).toBe('42501');
  });

  it('with every row in the list it runs: the rows stay as they were, the three kinds enter, and the employees do not', async () => {
    await judge.query('ALTER TABLE migration_source_files DISABLE TRIGGER migration_source_files_append_only');
    await judge.query('DELETE FROM migration_source_files WHERE id = $1', [stray]);
    await judge.query('ALTER TABLE migration_source_files ENABLE TRIGGER migration_source_files_append_only');
    const before = await state();
    await apply(sqlOf(FILE));
    expect((await state()).rows).toEqual(before.rows);
    for (const kind of ['customers', 'vendors', 'fixed_assets']) await keep(two, kind);
    await expect(keep(two, 'employees')).rejects.toThrow(/migration_source_files_kind_check/);
    await expect(judge.query('DELETE FROM migration_source_files')).rejects.toThrow(/append-only: DELETE refused/);
  });
});
