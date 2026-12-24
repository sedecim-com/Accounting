import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import pg from 'pg';

/**
 * The migration of MNE-001-1266 · the record of filed returns gains the annual
 * ISR, the IMSS, the INFONAVIT and the payroll tax of a state, over a database
 * that already keeps the monthly returns of two firms.
 *
 * The bench of migration-420: a database of its own whose tables belong to a
 * NOBYPASSRLS role, hardened, and the file run as migrate.ts runs it. A row the
 * constraints of 337 and 408 refuse can only be there with one of them replaced
 * by hand, so that is how the second firm gets one. All data is synthetic.
 */

const ADMIN =
  process.env.TEST_ADMIN_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const TAG = randomBytes(4).toString('hex');
const DATABASE = `mnem_1266_${TAG}`;
const MIGRATOR = `it_mig1266_${TAG}`;
const DIR = path.join(__dirname, '..', '..', 'src', 'database', 'migrations');
const FILES = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
const FILE = FILES.find((f) => f.endsWith('_every_filed_return_is_kept_with_its_own_period.sql'))!;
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

interface Row { ack: string; obligation?: string; period: string; filedOn: string; inFavor?: string; replaces?: string; months?: number; state?: string }
async function file(f: Firm, x: Row): Promise<string> {
  const wide = x.months === undefined && x.state === undefined
    ? { columns: '', values: '', params: [] } : { columns: ', period_months, state_code', values: ', $9, $10', params: [x.months ?? 1, x.state ?? null] };
  const { rows } = await judge.query<{ id: string }>(
    `INSERT INTO filed_tax_returns (entity_id, obligation, period, return_type, replaces_return_id, filed_on,
                                    acknowledgement_number, balance_in_favor${wide.columns})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8${wide.values}) RETURNING id`,
    [f.entity, x.obligation ?? 'iva_monthly', x.period, x.replaces ? 'amended' : 'original', x.replaces ?? null, x.filedOn,
     x.ack, x.inFavor ?? '0', ...wide.params]);
  return rows[0].id;
}

/** Every row of the record as text, without the two columns the file adds, and the constraints: what must not move. */
const state = async () => ({
  rows: (await judge.query(`SELECT (to_jsonb(r) - 'period_months' - 'state_code')::text AS row, r.xmin::text AS written FROM filed_tax_returns r ORDER BY seq`)).rows,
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

describe('the migration of MNE-001-1266', () => {
  it('over a row the record does not admit it stops, names it and changes nothing, for the owner and for a superuser', async () => {
    await judge.query('ALTER TABLE filed_tax_returns DROP CONSTRAINT filed_tax_returns_obligation_check');
    stray = await file(two, { ack: 'OP-SYN-X', obligation: 'infonavit', period: '2026-07-01', filedOn: '2026-09-17' });
    await judge.query(
      `ALTER TABLE filed_tax_returns ADD CONSTRAINT filed_tax_returns_obligation_check
         CHECK (obligation IN ('iva_monthly', 'isr_provisional')) NOT VALID`);
    const before = [await state(), await rules()];
    for (const role of [MIGRATOR, null]) {
      const error = await stopped(sqlOf(FILE), role);
      expect(error.code).toBe('23514');
      expect(error.message).toContain('holds 1 row(s)');
      expect(error.message).toContain(`${stray} (entity ${two.entity}, infonavit, period 2026-07-01, filed 2026-09-17, number OP-SYN-X)`);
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
    const { rows } = await judge.query('SELECT DISTINCT period_months, state_code FROM filed_tax_returns');
    expect(rows).toEqual([{ period_months: 1, state_code: null }]);
    await expect(judge.query('DELETE FROM filed_tax_returns')).rejects.toThrow(/append-only: DELETE refused/);
  });

  it('the table keeps each return with its own period, and refuses the ones it cannot have', async () => {
    const tax = { obligation: 'state_payroll_tax', period: '2026-08-01', filedOn: '2026-09-11' };
    const jalisco = await file(one, { ...tax, ack: 'ST-1', state: 'JAL' });
    await file(one, { ...tax, ack: 'ST-1', state: 'CMX' });
    const amended = await file(one, { ...tax, ack: 'ST-2', state: 'JAL', replaces: jalisco });
    await file(one, { ack: 'IN-1', obligation: 'infonavit', period: '2026-07-01', filedOn: '2026-09-17', months: 2 });
    await file(one, { ack: 'AN-1', obligation: 'isr_annual', period: '2026-01-01', filedOn: '2027-03-30', months: 12 });

    const cases: Array<[Row, RegExp]> = [
      [{ ...tax, ack: 'ST-3', state: 'JAL' }, /filed_tax_return_one_original/],
      [{ ...tax, ack: 'ST-1', state: 'JAL', period: '2026-09-01', filedOn: '2026-10-11' }, /filed_tax_return_acknowledgement_once/],
      [{ ...tax, ack: 'ST-4', state: 'CMX', replaces: amended }, /filed_tax_return_replaces_its_own_state/],
      [{ ...tax, ack: 'ST-5', months: 1 }, /filed_tax_return_state_is_the_payroll_taxes/],
      [{ ack: 'OP-SYN-0901', period: '2026-09-01', filedOn: '2026-10-15', state: 'JAL' }, /filed_tax_return_state_is_the_payroll_taxes/],
      [{ ack: 'OP-SYN-0801', period: '2026-09-01', filedOn: '2026-10-15' }, /filed_tax_return_acknowledgement_once/],
      [{ ack: 'OP-SYN-0803', period: '2026-08-01', filedOn: '2026-10-15' }, /filed_tax_return_one_original/],
      [{ ack: 'OP-SYN-0901', period: '2026-09-01', filedOn: '2026-11-15', months: 2 }, /filed_tax_return_period_is_its_obligations/],
      [{ ack: 'IN-2', obligation: 'infonavit', period: '2026-07-01', filedOn: '2026-10-17', months: 2 }, /filed_tax_return_one_original/],
      [{ ack: 'IN-2', obligation: 'infonavit', period: '2026-08-01', filedOn: '2026-10-17', months: 2 }, /filed_tax_return_period_starts_where_it_can/],
      [{ ack: 'IN-2', obligation: 'infonavit', period: '2026-09-01', filedOn: '2026-10-17', months: 2 }, /filed_tax_return_filed_after_its_period/],
      [{ ack: 'AN-2', obligation: 'isr_annual', period: '2025-01-01', filedOn: '2025-12-31', months: 12 }, /filed_tax_return_filed_after_its_period/],
    ];
    for (const [row, rule] of cases) await expect(file(one, row), String(rule)).rejects.toThrow(rule);
  });
});
