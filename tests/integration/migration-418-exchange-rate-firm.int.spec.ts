import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import pg from 'pg';

/**
 * MNE-001-656 (#599) · 418 over a database that already holds exchange rates.
 *
 * The bench of migration-365-367-under-rls.int.spec.ts, in a database of its
 * own: the runner is a NOBYPASSRLS role that owns every table and each file
 * runs as migrate.ts runs it. Two firms recorded rates before 418 and one row
 * names a user who is not in the installation. Each rate goes to the firm of
 * whoever recorded it, the unknown one stays shared, and no figure changes.
 */

const ADMIN =
  process.env.TEST_ADMIN_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const TAG = randomBytes(4).toString('hex');
const DATABASE = `mnem_656_${TAG}`;
const MIGRATOR = `it_mig656_${TAG}`;
const DIR = path.join(__dirname, '..', '..', 'src', 'database', 'migrations');
const FILE = '418_an_exchange_rate_belongs_to_the_firm_that_recorded_it.sql';
const sqlOf = (file: string): string => fs.readFileSync(path.join(DIR, file), 'utf-8');
const urlWithDatabase = (url: string, database: string): string => {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
};

let admin: pg.Client;
/** The runner: logs in as the superuser and works as MIGRATOR (SET ROLE). */
let db: pg.Client;
/** A superuser on THIS database: seeds, and judges what the file left. */
let judge: pg.Client;

const firms = { one: randomUUID(), two: randomUUID() };
const users = { one: randomUUID(), two: randomUUID(), gone: randomUUID() };

const rates = async (columns: string): Promise<Array<Record<string, string | null>>> =>
  (await judge.query<Record<string, string | null>>(`SELECT ${columns} FROM exchange_rates ORDER BY effective_date, source`)).rows;

/** Runs the file as the owner, with the floor of migrate.ts, in one transaction. */
async function apply(): Promise<void> {
  await db.query(`SET ROLE ${MIGRATOR}`);
  await db.query('SET row_security = off');
  await db.query('BEGIN');
  try {
    await db.query(sqlOf(FILE));
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  }
}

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

  await db.query('SET row_security = off');
  for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.sql') && f < FILE).sort()) {
    // 071 ends with RESET ROLE: in production that returns to mnemosine_owner, here to the superuser.
    await db.query(`SET ROLE ${MIGRATOR}`);
    await db.query('BEGIN');
    await db.query(sqlOf(file));
    await db.query('COMMIT');
  }
  await db.query(`SET ROLE ${MIGRATOR}`);
  await db.query(fs.readFileSync(path.join(DIR, '..', 'rls-policies.sql'), 'utf-8'));

  for (const name of ['one', 'two'] as const) {
    await judge.query('INSERT INTO tenants (id, name, subdomain, schema_name) VALUES ($1, $2, $3, $4)', [
      firms[name], `Firm ${name}`, `firm-${name}-${TAG}`, `s_${name}_${TAG}`,
    ]);
    await judge.query(
      `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name) VALUES ($1, $2, $3, 'x', 'Test', 'User')`,
      [users[name], firms[name], `clerk-${name}@example.test`]
    );
  }
  for (const [day, source, rate, by] of [
    ['2026-03-02', 'dof', '17.1000', users.one],
    ['2026-03-03', 'dof', '17.2000', users.two],
    ['2026-03-03', 'manual', '17.3000', users.one],
    ['2026-03-04', 'dof', '17.4000', users.gone],
  ]) {
    await judge.query(
      `INSERT INTO exchange_rates (from_currency, to_currency, rate, effective_date, source, created_by)
       VALUES ('USD', 'MXN', $1, $2, $3, $4)`,
      [rate, day, source, by]
    );
  }
}, 900_000);

afterAll(async () => {
  await judge?.end();
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
  await admin?.query(`DROP ROLE IF EXISTS ${MIGRATOR}`);
  await admin?.end();
});

describe('418 run by an owner that cannot bypass RLS, over rates already recorded', () => {
  it('each rate goes to the firm of the user who recorded it, and one of an unknown user stays shared', async () => {
    const figures = 'effective_date::text AS day, source, rate::text, inverse_rate::text, created_by, created_at::text';
    const before = await rates(figures);
    await apply();
    expect(await rates(figures)).toEqual(before);
    expect(await rates('effective_date::text AS day, source, tenant_id')).toEqual([
      { day: '2026-03-02', source: 'dof', tenant_id: firms.one },
      { day: '2026-03-03', source: 'dof', tenant_id: firms.two },
      { day: '2026-03-03', source: 'manual', tenant_id: firms.one },
      { day: '2026-03-04', source: 'dof', tenant_id: null },
    ]);
  });

  it('one figure per firm, pair, date, type and source; the shared rows are held to the same key', async () => {
    const insert = (tenant: string | null, day: string): Promise<unknown> =>
      judge.query(
        `INSERT INTO exchange_rates (from_currency, to_currency, rate, effective_date, source, created_by, tenant_id)
         VALUES ('USD', 'MXN', 18, $1, 'dof', $2, $3)`,
        [day, users.one, tenant]
      );
    await expect(insert(firms.two, '2026-03-02')).resolves.toBeDefined();
    await expect(insert(firms.one, '2026-03-02')).rejects.toMatchObject({ code: '23505' });
    await expect(insert(null, '2026-03-04')).rejects.toMatchObject({ code: '23505' });
  });

  it('the hardening that runs after it gives the table its policy, and get_exchange_rate has one signature', async () => {
    await db.query(`SET ROLE ${MIGRATOR}`);
    await db.query(fs.readFileSync(path.join(DIR, '..', 'rls-policies.sql'), 'utf-8'));
    const { rows: policy } = await judge.query(
      `SELECT c.relforcerowsecurity AS force, p.polname::text AS name
         FROM pg_class c JOIN pg_policy p ON p.polrelid = c.oid WHERE c.oid = 'exchange_rates'::regclass`
    );
    expect(policy).toEqual([{ force: true, name: 'tenant_isolation' }]);
    const { rows: signatures } = await judge.query<{ args: string }>(
      `SELECT pg_get_function_identity_arguments(oid) AS args FROM pg_proc WHERE proname = 'get_exchange_rate'`
    );
    expect(signatures).toHaveLength(1);
    expect(signatures[0].args).toMatch(/^p_tenant_id uuid, /);
  });
});
