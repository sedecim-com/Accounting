import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import pg from 'pg';

/**
 * 365 AND 367 REACH THE W-2 ROWS OF EVERY TENANT WHEN THE OWNER RUNS THEM
 * (#1293 · MNE-001-1142).
 *
 * Both files walk the tenants with the opt-in of docs/migraciones.md
 * (`SET LOCAL row_security = on` and the tenant GUC per pass), and neither
 * had been run as mnemosine_owner: the rest of the suite migrates as a
 * superuser, which ignores RLS, so a loop that never set the tenant would
 * have passed there and done nothing in production.
 * migracion-bajo-rls.int.spec.ts pins the floor and the opt-in over a scratch
 * table; this file runs the two real migrations.
 *
 * The bench of migration-340-under-rls.int.spec.ts, in a database of its own
 * (nothing here touches the suite's shared database): the runner is a
 * NOBYPASSRLS role that owns every table, the hardening puts FORCE on the
 * policies, and each file runs as migrate.ts runs it, with the
 * `row_security = off` floor and one transaction. A superuser on the same
 * database seeds two tenants and judges what each file left.
 *
 * Each tenant has one employee with two W-2 rows for 2025, both written
 * before 365 with the SSN in clear: a filed one (the SSA has it) and a newer
 * ready one (a second generation, the duplicate 367 is about).
 *
 *   365 masks the SSN of the four rows, two per tenant.
 *   367 marks the ready row of each tenant superseded by the filed one.
 *
 * And the other way round: three mutants of each file, each without the
 * per-tenant loop in one way, must fail here. Without the opt-in the floor
 * throws 42501. A loop that never sets the tenant, or a single pass over one
 * tenant, runs clean on 365 and leaves rows in clear, which the per-tenant
 * count catches; on 367 the unique index after the loop finds the duplicates
 * left behind and throws 23505. All data is synthetic.
 */

const ADMIN =
  process.env.TEST_ADMIN_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const DATABASE = `mnem_1142_${randomBytes(4).toString('hex')}`;
const MIGRATOR = `it_mig1142_${randomBytes(4).toString('hex')}`;
const DIR = path.join(__dirname, '..', '..', 'src', 'database', 'migrations');
const FILE_365 = '365_the_stored_w2_keeps_the_ssn_truncated.sql';
const FILE_366 = '366_the_futa_credit_reduction_states_come_from_schedule_a.sql';
const FILE_367 = '367_one_w2_per_employee_and_year.sql';
const sqlOf = (file: string): string => fs.readFileSync(path.join(DIR, file), 'utf-8');
const urlWithDatabase = (url: string, database: string): string => {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
};

let admin: pg.Client;
/** The runner: logs in as the superuser and works as MIGRATOR (SET ROLE). */
let db: pg.Client;
/** A superuser on THIS database: the runner cannot read what it is judged on. */
let verifier: pg.Client;

type Tenant = 'one' | 'two';
const tenants: Record<Tenant, string> = { one: '', two: '' };
const rows: Record<Tenant, { filed: string; ready: string }> = {
  one: { filed: '', ready: '' },
  two: { filed: '', ready: '' },
};

// ── the mutants: the file without its per-tenant loop, three ways ──────

const OPT_IN = 'SET LOCAL row_security = on;';
const TENANT_GUC = "PERFORM set_config('app.current_tenant', t.id::text, true);";
const LOOP_HEADER = 'FOR t IN SELECT id FROM tenants LOOP';

/** Replaces the one occurrence of `from`; a file whose text drifted fails here, not later. */
function once(sql: string, from: string, to: string): string {
  expect(sql.split(from), `exactly one «${from}»`).toHaveLength(2);
  return sql.replace(from, to);
}

const MUTANTS: Record<
  'without the opt-in' | 'a loop that never sets the tenant' | 'a single pass, over the first tenant only',
  (sql: string) => string
> = {
  'without the opt-in': (sql) => once(sql, OPT_IN, ''),
  'a loop that never sets the tenant': (sql) => once(sql, TENANT_GUC, ''),
  'a single pass, over the first tenant only': (sql) =>
    once(sql, LOOP_HEADER, `FOR t IN SELECT id FROM tenants WHERE id = '${tenants.one}' LOOP`),
};

// ── running a file as migrate.ts does ──────────────────────────────────

/** Applies `sql` as the owner: the floor, then the file in one transaction, committed. */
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

type Trial<T> = { code: string } | { state: T };

/**
 * Runs `sql` as the owner like `apply`, reads `judge` in the same
 * transaction as the superuser, and rolls everything back: a mutant leaves
 * the bench as it found it.
 */
async function trial<T>(sql: string, judge: (c: pg.Client) => Promise<T>): Promise<Trial<T>> {
  await db.query(`SET ROLE ${MIGRATOR}`);
  await db.query('SET row_security = off');
  await db.query('BEGIN');
  try {
    try {
      await db.query(sql);
    } catch (err) {
      return { code: String((err as { code?: string }).code) };
    }
    await db.query('RESET ROLE');
    return { state: await judge(db) };
  } finally {
    await db.query('ROLLBACK');
    await db.query(`SET ROLE ${MIGRATOR}`);
  }
}

// ── what the judge reads, per tenant ───────────────────────────────────

const perTenant = async (c: pg.Client, sql: string): Promise<Record<Tenant, number>> => {
  const { rows: r } = await c.query<{ tenant_id: string; n: number }>(sql, [[tenants.one, tenants.two]]);
  const n = (t: Tenant): number => r.find((x) => x.tenant_id === tenants[t])?.n ?? 0;
  return { one: n('one'), two: n('two') };
};

/** W-2 rows whose stored SSN is not «XXX-XX-dddd». */
const inClear = (c: pg.Client): Promise<Record<Tenant, number>> =>
  perTenant(c, `SELECT tenant_id, count(*)::int AS n FROM tax_form_filings
                 WHERE tenant_id = ANY($1) AND form_type = 'w2'
                   AND data->'employee'->>'ssn' !~ '^XXX-XX-[0-9]{4}$'
                 GROUP BY tenant_id`);

/** W-2 rows no other row supersedes: what the W-3 sums after 367. */
const live = (c: pg.Client): Promise<Record<Tenant, number>> =>
  perTenant(c, `SELECT tenant_id, count(*)::int AS n FROM tax_form_filings
                 WHERE tenant_id = ANY($1) AND form_type = 'w2' AND superseded_by IS NULL
                 GROUP BY tenant_id`);

// ── the bench ──────────────────────────────────────────────────────────

async function firm(name: Tenant): Promise<void> {
  const [tenant, user, org, entity, employee] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  tenants[name] = tenant;
  await verifier.query('INSERT INTO tenants (id, name, subdomain, schema_name) VALUES ($1, $2, $3, $4)', [
    tenant, `Firm ${name}`, `firm-${name}-${DATABASE}`, `s_${name}_${DATABASE}`,
  ]);
  await verifier.query(
    `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name) VALUES ($1, $2, $3, 'x', 'Test', 'User')`,
    [user, tenant, `clerk-${name}@example.test`]
  );
  await verifier.query(`INSERT INTO organizations (id, tenant_id, name, type) VALUES ($1, $2, 'Org', 'holding')`, [org, tenant]);
  await verifier.query(
    `INSERT INTO legal_entities (id, tenant_id, organization_id, name, entity_type, tax_id, tax_id_type, incorporation_country)
     VALUES ($1, $2, $3, 'Synthetic Inc', 'corporation', '00-0000000', 'ein', 'US')`,
    [entity, tenant, org]
  );
  await verifier.query(
    // A US employee needs ssn_encrypted (008's CHECK); 365 and 367 never read it.
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, country_code, ssn_encrypted)
     VALUES ($1, $2, $3, 'E-1', 'Pat', 'Example', '2024-01-02', 'US', 'not-a-ciphertext')`,
    [employee, tenant, entity]
  );
  // Two W-2 rows of 2025 for the same employee, as generateW2 stored them
  // before 365 (SSN in clear) and before 367 (no unique key behind them).
  const w2 = async (status: string, createdAt: string, ssn: string): Promise<string> => {
    const id = randomUUID();
    await verifier.query(
      `INSERT INTO tax_form_filings (id, tenant_id, entity_id, form_type, tax_year, status, data, employee_id, created_at)
       VALUES ($1, $2, $3, 'w2', 2025, $4, $5, $6, $7)`,
      [id, tenant, entity, status, { employee: { name: 'Pat Example', ssn }, boxes: { '1': '50000.00' } }, employee, createdAt]
    );
    return id;
  };
  rows[name].filed = await w2('filed', '2026-01-20T12:00:00Z', '123-45-6789');
  rows[name].ready = await w2('ready', '2026-02-03T12:00:00Z', '987654321');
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
  verifier = new pg.Client({ connectionString: urlWithDatabase(ADMIN, DATABASE) });
  await verifier.connect();

  await db.query('SET row_security = off');
  for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.sql') && f < FILE_365).sort()) {
    // 071 ends with RESET ROLE: in production that returns to mnemosine_owner, here to the superuser.
    await db.query(`SET ROLE ${MIGRATOR}`);
    await db.query('BEGIN');
    await db.query(sqlOf(file));
    await db.query('COMMIT');
  }
  // THE HARDENING, as the runner, which makes this an upgrade and not a fresh install.
  await db.query(`SET ROLE ${MIGRATOR}`);
  await db.query(fs.readFileSync(path.join(DIR, '..', 'rls-policies.sql'), 'utf-8'));
  await db.query(`SET ROLE ${MIGRATOR}`);

  await firm('one');
  await firm('two');
}, 900_000);

afterAll(async () => {
  await verifier?.end();
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
  await admin?.query(`DROP ROLE IF EXISTS ${MIGRATOR}`);
  await admin?.end();
});

describe('365 and 367 under FORCE RLS, run by an owner that cannot bypass it', () => {
  it('the bench bites: the runner is no superuser and a bare UPDATE of tax_form_filings throws 42501', async () => {
    await db.query(`SET ROLE ${MIGRATOR}`);
    const { rows: who } = await db.query<{ sup: boolean; bypass: boolean }>(
      'SELECT rolsuper AS sup, rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user'
    );
    expect(who[0]).toEqual({ sup: false, bypass: false });
    const { rows: forced } = await verifier.query<{ force: boolean }>(
      `SELECT relforcerowsecurity AS force FROM pg_class WHERE oid = 'public.tax_form_filings'::regclass`
    );
    expect(forced[0].force).toBe(true);
    await db.query('SET row_security = off');
    await expect(db.query('UPDATE tax_form_filings SET data = data')).rejects.toMatchObject({ code: '42501' });
  });

  it('before 365, each tenant holds two W-2 rows with the SSN in clear', async () => {
    expect(await inClear(verifier)).toEqual({ one: 2, two: 2 });
  });

  it.each([
    ['without the opt-in', { code: '42501' }],
    ['a loop that never sets the tenant', { state: { one: 2, two: 2 } }],
    ['a single pass, over the first tenant only', { state: { one: 0, two: 2 } }],
  ] as const)('365 %s does not mask the rows of both tenants: %o', async (name, expected) => {
    expect(await trial(MUTANTS[name](sqlOf(FILE_365)), inClear)).toEqual(expected);
  });

  it('365 as shipped masks the SSN of every W-2 row of both tenants, and nothing else in data', async () => {
    const data = async (): Promise<Record<string, Record<string, unknown>>> => Object.fromEntries(
      (await verifier.query<{ id: string; data: Record<string, unknown> }>(
        `SELECT id, data FROM tax_form_filings WHERE tenant_id = ANY($1)`, [[tenants.one, tenants.two]]
      )).rows.map((r) => [r.id, r.data])
    );
    const before = await data();
    await apply(sqlOf(FILE_365));
    expect(await inClear(verifier)).toEqual({ one: 0, two: 0 });
    const after = await data();
    for (const t of ['one', 'two'] as const) {
      expect(after[rows[t].filed], t).toEqual({ ...before[rows[t].filed], employee: { name: 'Pat Example', ssn: 'XXX-XX-6789' } });
      expect(after[rows[t].ready], t).toEqual({ ...before[rows[t].ready], employee: { name: 'Pat Example', ssn: 'XXX-XX-4321' } });
    }
  });

  it('366 follows in the chain, as the owner', async () => {
    await apply(sqlOf(FILE_366));
  });

  // 42501: the floor. 23505: the unique index after the loop finds the
  // duplicates the loop did not mark, 367's own self-check.
  it.each([
    ['without the opt-in', { code: '42501' }],
    ['a loop that never sets the tenant', { code: '23505' }],
    ['a single pass, over the first tenant only', { code: '23505' }],
  ] as const)('367 %s fails instead of leaving a tenant with two live W-2 rows: %o', async (name, expected) => {
    expect(await trial(MUTANTS[name](sqlOf(FILE_367)), live)).toEqual(expected);
  });

  it('367 as shipped leaves one live W-2 per tenant, the filed one, and the ready one superseded by it', async () => {
    await apply(sqlOf(FILE_367));
    expect(await live(verifier)).toEqual({ one: 1, two: 1 });
    for (const t of ['one', 'two'] as const) {
      const { rows: r } = await verifier.query<{ id: string; superseded_by: string | null }>(
        `SELECT id, superseded_by FROM tax_form_filings WHERE id = ANY($1)`, [[rows[t].filed, rows[t].ready]]
      );
      const by = Object.fromEntries(r.map((x) => [x.id, x.superseded_by]));
      expect(by, t).toEqual({ [rows[t].filed]: null, [rows[t].ready]: rows[t].filed });
    }
  });
});

// ============================================================
// THE CENSUS: EVERY MIGRATION WITH THE OPT-IN, AND WHETHER AN OWNER RAN IT
//
// The opt-in is the line `SET LOCAL row_security = on`. A migration is
// benched when an integration spec applies it, with data in at least one
// tenant, as a NOBYPASSRLS role that owns the tables of a hardened database.
// The specs that replay a migration as the suite's superuser do not count:
// RLS filters nothing for them.
//
// MNE-001-1142 brings 365 and 367 in. The rest of the unbenched list stays
// out of this task: it is the record of which ones no owner has run, so the
// next task picks from it instead of re-deriving it. A new migration with
// the opt-in fails the last test until it is written in one list or the
// other.
// ============================================================

const THIS_SPEC = 'migration-365-367-under-rls.int.spec.ts';

/** Number → the spec that runs it as the owner. */
const BENCHED: Record<string, string> = {
  '071': 'migracion-071-actualizacion-bajo-rls.int.spec.ts',
  '075': 'migracion-075-embargo-bajo-rls.int.spec.ts',
  '085': 'migration-085-under-rls.int.spec.ts',
  '102': 'migration-102-under-rls.int.spec.ts',
  '104': 'migration-104-under-rls.int.spec.ts',
  '172': 'upgrade-from-previous-cut.int.spec.ts',
  '325': 'migration-325-under-rls.int.spec.ts',
  '328': 'migration-328-under-rls.int.spec.ts',
  '334': 'migration-334-under-rls.int.spec.ts',
  '340': 'migration-340-under-rls.int.spec.ts',
  '346': 'mne-001-651-earned-capital-category.int.spec.ts',
  '365': THIS_SPEC,
  '367': THIS_SPEC,
  '420': 'migration-420-cfdi-stored-once.int.spec.ts',
  '429': 'mne-001-1266-filed-periods-migration.int.spec.ts',
  '430': 'mne-001-748-without-effect-migration.int.spec.ts',
  '431': 'mne-001-1270-kinds-of-kept-files.int.spec.ts',
  '434': 'mne-001-1285-migration-over-kept-traces.int.spec.ts',
  '435': 'mne-001-1342-panel-history-migration.int.spec.ts',
};

/** Number → what it writes, for migrations no spec runs as the owner. */
const NOT_BENCHED: Record<string, string> = {
  '025': 'entity_sequences seed (it seeded nothing; 026 re-seeds it)',
  '026': 'entity_sequences re-seed',
  '043': 'entity_sequences: the folio series by fiscal year',
  '048': 'the repair of 037, 040 and 043 (bills, customers, vendors, attestations, sequences)',
  '051': 'bank_transactions: the content hash (its spec runs as the superuser)',
  '053': 'accounts and payroll_account_mapping: payroll stops posting to purchase returns',
  '060': 'ai_ingest_runs',
  '063': 'accounts: the SAT grouping code',
  '072': 'the remedy of 051 (its spec runs as the superuser: the defects are of catalog and data)',
  '077': 'journal_entry_lines: the child predicate',
  '176': 'entity_sequences: the bill and vendor counters',
  '368': 'account_roles: the equity accounts of the annual close',
  '382': 'account_roles: merchandise and cost of sales',
  '390': 'account_roles: the inventory adjustment and its allowance',
  '391': 'payroll_account_mapping: wages payable and the ISN',
};

describe('the census of the migrations with the opt-in', () => {
  const withOptIn = fs.readdirSync(DIR)
    .filter((f) => f.endsWith('.sql') && sqlOf(f).includes('SET LOCAL row_security = on'))
    .map((f) => f.slice(0, 3))
    .sort();

  it('every benched number names a spec that runs it as a NOBYPASSRLS owner', () => {
    for (const [n, spec] of Object.entries(BENCHED)) {
      const text = fs.readFileSync(path.join(__dirname, spec), 'utf-8');
      expect(text, `${n} → ${spec}`).toContain('NOBYPASSRLS');
      expect(text, `${n} → ${spec}`).toMatch(new RegExp(`\\b${n}\\b`));
      expect(withOptIn, `${n} has the opt-in`).toContain(n);
    }
  });

  it('no number is in both lists', () => {
    expect(Object.keys(BENCHED).filter((n) => n in NOT_BENCHED)).toEqual([]);
  });

  it('every migration with the opt-in is in one list or the other', () => {
    expect(withOptIn.filter((n) => !(n in BENCHED) && !(n in NOT_BENCHED))).toEqual([]);
    expect(Object.keys(NOT_BENCHED).filter((n) => !withOptIn.includes(n))).toEqual([]);
  });
});
