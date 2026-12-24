import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import pg from 'pg';

/**
 * Migration 435 (MNE-001-1342) · the panel keeps every answer, over a database
 * that already holds the answers of two firms.
 *
 * The bench of migration-420: a database of its own whose tables belong to a
 * NOBYPASSRLS role, hardened, and the file run as migrate.ts runs it. Each firm
 * has one answer, one dismissal and one open question. The two that decided
 * something enter as their own first row, with what the panel still says of
 * who, when and why; nothing is made up for what came before, and
 * policy_decisions stays as it was. All data is synthetic.
 */

const ADMIN =
  process.env.TEST_ADMIN_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const TAG = randomBytes(4).toString('hex');
const DATABASE = `mnem_1342_${TAG}`;
const MIGRATOR = `it_mig1342_${TAG}`;
const DIR = path.join(__dirname, '..', '..', 'src', 'database', 'migrations');
const FILES = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
const FILE = FILES.find((f) => f.endsWith('_the_panel_keeps_every_answer_it_was_given.sql'))!;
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
const firms: Array<{ tenant: string; entity: string }> = [];

async function firm(name: string): Promise<void> {
  const [tenant, entity, org] = [randomUUID(), randomUUID(), randomUUID()];
  await judge.query('INSERT INTO tenants (id, name, subdomain, schema_name) VALUES ($1, $2, $3, $4)', [tenant, name, `${name}-${TAG}`, `s_${name}_${TAG}`]);
  await judge.query(`INSERT INTO organizations (id, tenant_id, name, type) VALUES ($1, $2, $3, 'holding')`, [org, tenant, name]);
  await judge.query(
    `INSERT INTO legal_entities (id, tenant_id, organization_id, name, entity_type, tax_id, tax_id_type, incorporation_country, functional_currency)
     VALUES ($1, $2, $3, $4, 'corporation', 'XAXX010101000', 'rfc', 'MX', 'MXN')`, [entity, tenant, org, name]);
  await judge.query(
    `INSERT INTO policy_decisions (tenant_id, entity_id, jurisdiction, key, category, question, impact, default_value, status,
                                   resolved_value, resolved_by, resolved_at, resolution_notes)
     VALUES ($1, $2, NULL, 'key_answered', 'fiscal', 'q', 'i', 'avisar', 'resolved', 'bloquear', 'ana@example.test', '2026-03-05T18:00:00Z', 'In March'),
            ($1, NULL, 'MX', 'key_dismissed', 'fiscal', 'q', 'i', 'avisar', 'dismissed', NULL, NULL, '2026-01-10T18:00:00Z', NULL),
            ($1, NULL, NULL, 'key_open', 'fiscal', 'q', 'i', 'avisar', 'pending', NULL, NULL, NULL, NULL)`, [tenant, entity]);
  firms.push({ tenant, entity });
}

/** Runs the file with the floor of migrate.ts, in one transaction, as the owner. */
async function apply(sql: string): Promise<void> {
  await db.query(`SET ROLE ${MIGRATOR}`);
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
const panel = async () => (await judge.query(`SELECT to_jsonb(p)::text AS row, p.xmin::text AS written FROM policy_decisions p ORDER BY id`)).rows;
const seeded = async (sql: string) => {
  await db.query(`SET ROLE ${MIGRATOR}`);
  await db.query('SET row_security = off');
  await db.query('BEGIN');
  try {
    await db.query(sql);
    await db.query('RESET ROLE');
    return (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM policy_decision_history')).rows[0].n;
  } finally {
    await db.query('ROLLBACK');
  }
};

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
  await firm('one');
  await firm('two');
}, 900_000);

afterAll(async () => {
  await judge?.end();
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
  await admin?.query(`DROP ROLE IF EXISTS ${MIGRATOR}`);
  await admin?.end();
});

describe('the migration of MNE-001-1342', () => {
  it('without the opt-in the owner is stopped, and without the tenant of each pass it reads no answer', async () => {
    const sql = sqlOf(FILE);
    const once = (from: string): string => {
      expect(sql.split(from), `exactly one «${from}»`).toHaveLength(2);
      return sql.replace(from, '');
    };
    await expect(seeded(once('SET LOCAL row_security = on;'))).rejects.toMatchObject({ code: '42501' });
    expect(await seeded(once("PERFORM set_config('app.current_tenant', t.id::text, true);"))).toBe(0);
  }, 240_000);

  it('each answer and dismissal of both firms enters as its first row, as the panel holds it, and the panel does not move', async () => {
    const before = await panel();
    await apply(sqlOf(FILE));
    const { rows } = await judge.query(
      `SELECT tenant_id, entity_id, jurisdiction, key, event, value, decided_by, reason, effective_from, carried_over
         FROM policy_decision_history ORDER BY seq`
    );
    const carried = (f: { tenant: string; entity: string }) => [
      { tenant_id: f.tenant, entity_id: null, jurisdiction: 'MX', key: 'key_dismissed', event: 'dismissed', value: null,
        decided_by: null, reason: null, effective_from: new Date('2026-01-10T18:00:00Z'), carried_over: true },
      { tenant_id: f.tenant, entity_id: f.entity, jurisdiction: null, key: 'key_answered', event: 'answered', value: 'bloquear',
        decided_by: 'ana@example.test', reason: 'In March', effective_from: new Date('2026-03-05T18:00:00Z'), carried_over: true },
    ];
    expect(rows).toEqual([...firms].sort((a, b) => (a.tenant < b.tenant ? -1 : 1)).flatMap(carried));
    expect(await panel()).toEqual(before);
  }, 240_000);

  it('hardened, its owner changes no row, reads one firm at a time, and a new row says who and what', async () => {
    await db.query(`SET ROLE ${MIGRATOR}`);
    await db.query(fs.readFileSync(path.join(DIR, '..', 'rls-policies.sql'), 'utf-8'));
    await db.query('SET row_security = on');
    await db.query(`SELECT set_config('app.current_tenant', $1, false)`, [firms[0].tenant]);
    expect((await db.query('SELECT DISTINCT tenant_id FROM policy_decision_history')).rows).toEqual([{ tenant_id: firms[0].tenant }]);
    for (const sql of ["UPDATE policy_decision_history SET value = 'x'", 'DELETE FROM policy_decision_history', 'TRUNCATE policy_decision_history']) {
      await expect(db.query(sql)).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('append-only') });
    }
    const add = (by: string | null, value: string | null) => db.query(
      `INSERT INTO policy_decision_history (tenant_id, key, event, value, decided_by) VALUES ($1, 'key_open', 'reopened', $2, $3)`,
      [firms[0].tenant, value, by]
    );
    await expect(add(null, 'avisar')).rejects.toMatchObject({ code: '23514' });
    await expect(add('ana@example.test', null)).rejects.toMatchObject({ code: '23514' });
    await expect(add('ana@example.test', 'avisar')).resolves.toMatchObject({ rowCount: 1 });
  }, 240_000);
});
