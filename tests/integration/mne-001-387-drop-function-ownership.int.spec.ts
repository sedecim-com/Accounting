import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pg from 'pg';
import { applyMigrations } from '../../src/database/migrate';

/**
 * A MIGRATION THAT DROPS A FUNCTION, RUN BY A ROLE THAT DOES NOT OWN IT
 * (#1293 · MNE-001-387).
 *
 * PostgreSQL lets only the owner of a function drop it or replace it. A
 * database migrated by the administrator and provisioned afterwards has its
 * tables with mnemosine_owner and, until this task, its functions still with
 * the administrator, because scripts/provision-roles.sql moved relations only.
 * The next upgrade, which runs as mnemosine_owner, stopped halfway. The rest of
 * the suite migrates as one superuser and cannot see it.
 *
 * What was measured, and is pinned below: 042 and 084 fail with 42501, and so
 * does 069, because CREATE OR REPLACE asks for the owner too. No applied
 * migration is edited. The script gives the functions to mnemosine_owner, and
 * running it again repairs a database already split.
 *
 * Roles belong to the cluster and the script sets their passwords, so it runs
 * here with its two login roles renamed: the ones of the machine are not
 * touched. Everything else is the shipped text, in a database of its own.
 */

const ADMIN =
  process.env.TEST_ADMIN_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const TAG = randomBytes(4).toString('hex');
const DATABASE = `mnem_387_${TAG}`;
const OWNER = `it_owner387_${TAG}`;
const APP = `it_app387_${TAG}`;
/** Whoever ran the first migrations: neither the administrator nor OWNER. */
const STRANGER = `it_stranger387_${TAG}`;
const PASSWORD = randomBytes(12).toString('hex');

const ROOT = path.join(__dirname, '..', '..');
const MIGRATIONS = path.join(ROOT, 'src', 'database', 'migrations');
const HARDENING = path.join(ROOT, 'src', 'database', 'rls-policies.sql');
const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
const sqlOf = (file: string): string => fs.readFileSync(path.join(MIGRATIONS, file), 'utf-8');

/**
 * Every migration that drops a function, and which one. Each is tried below as
 * mnemosine_owner with the function in other hands, and applied after the
 * script. A new one belongs here once its function exists before 042, or in LATER.
 */
const COVERED: Record<string, string> = {
  '042_el_refresco_sale_del_posteo.sql': 'refresh_materialized_views',
  '084_the_rate_is_not_chosen_by_physical_order.sql': 'get_exchange_rate',
};
/** The ones that drop what a migration after 042 created: each is tried on the database migrated up to it. */
const LATER: Record<string, string> = {
  '418_an_exchange_rate_belongs_to_the_firm_that_recorded_it.sql': 'get_exchange_rate',
};
/** One that replaces a function of an earlier migration: the same rule stops it. */
const REPLACES = { '069_el_predicado_que_se_paga_por_fila.sql': 'app_current_tenant' };
const FIRST_DROP = Object.keys(COVERED).sort()[0];

const url = (database: string, user?: string): string => {
  const u = new URL(ADMIN!);
  u.pathname = `/${database}`;
  if (user) [u.username, u.password] = [user, PASSWORD];
  return u.toString();
};

let cluster: pg.Client;
/** The administrator on this database: migrates first, provisions, and judges. */
let admin: pg.Client;
/** What `npm run migrate` connects as: a login of its own, no superuser. */
let owner: pg.Client;
let firstFiles: string;

/** scripts/provision-roles.sql as psql would send it, with the two login roles renamed. */
const provision = (): Promise<unknown> =>
  admin.query(
    fs.readFileSync(path.join(ROOT, 'scripts', 'provision-roles.sql'), 'utf-8')
      .replace(/^\\set .*$/m, '')
      .replace(/:'(app|owner)_pw'/g, `'${PASSWORD}'`)
      .replace(/\bmnemosine_owner\b/g, OWNER)
      .replace(/\bmnemosine_app\b/g, APP)
  );

/** Function → owner, for the functions of `public` that no extension brought. */
async function functionOwners(): Promise<Record<string, string>> {
  const { rows } = await admin.query<{ fn: string; owner: string }>(
    `SELECT p.proname AS fn, pg_get_userbyid(p.proowner) AS owner
       FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace
        AND NOT EXISTS (SELECT 1 FROM pg_depend d
                         WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`
  );
  return Object.fromEntries(rows.map((r) => [r.fn, r.owner]));
}

const recorded = async (): Promise<string[]> =>
  (await admin.query<{ filename: string }>('SELECT filename FROM public.migrations ORDER BY filename')).rows.map((r) => r.filename);

/** Runs `sql` in a transaction that is always undone; the error code, or null if it ran. */
async function codeOf(sql: string): Promise<{ code: string; message: string } | null> {
  await owner.query('BEGIN');
  try {
    await owner.query(sql);
    return null;
  } catch (err) {
    const { code, message } = err as { code: string; message: string };
    return { code, message };
  } finally {
    await owner.query('ROLLBACK');
  }
}

beforeAll(async () => {
  if (!ADMIN) throw new Error('missing TEST_ADMIN_DATABASE_URL / MIGRATION_DATABASE_URL / DATABASE_URL');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  cluster = new pg.Client({ connectionString: url('postgres') });
  await cluster.connect();
  await cluster.query(`CREATE DATABASE ${DATABASE}`);
  admin = new pg.Client({ connectionString: url(DATABASE) });
  await admin.connect();
  await admin.query(`CREATE ROLE ${STRANGER} NOLOGIN`);

  // The administrator migrates up to the file before the first DROP FUNCTION…
  firstFiles = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-387-'));
  for (const f of files.filter((x) => x < FIRST_DROP)) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(firstFiles, f));
  expect(await applyMigrations(admin, { migrationsDir: firstFiles, hardeningPath: null })).toBe(true);
  await admin.query('RESET ROLE');
  // …and provisions the roles afterwards.
  await provision();
  owner = new pg.Client({ connectionString: url(DATABASE, OWNER) });
  await owner.connect();
}, 600_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await owner?.end();
  await admin?.end();
  await cluster?.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
  await cluster?.query(`DROP ROLE IF EXISTS ${OWNER}, ${APP}, ${STRANGER}`);
  await cluster?.end();
  if (firstFiles) fs.rmSync(firstFiles, { recursive: true, force: true });
});

describe('the census of migrations that drop a function', () => {
  it('every one is covered here', () => {
    // Comments go first: a header that explains a DROP drops nothing.
    const drops = files.filter((f) => /\bDROP\s+(FUNCTION|PROCEDURE|ROUTINE)\b/i.test(sqlOf(f).replace(/--.*$/gm, '')));
    expect(
      drops,
      'a migration that drops a function is not in COVERED: run as mnemosine_owner it fails wherever the function has another owner'
    ).toEqual([...Object.keys(COVERED), ...Object.keys(LATER)].sort());
  });
});

describe('a database the administrator migrated and provision-roles.sql provisioned', () => {
  it('the script leaves every function with mnemosine_owner, and the ones of an extension as they were', async () => {
    const owners = await functionOwners();
    expect(Object.keys(owners)).toEqual(expect.arrayContaining(Object.values({ ...COVERED, ...REPLACES })));
    expect(new Set(Object.values(owners))).toEqual(new Set([OWNER]));
    const { rows } = await admin.query<{ owner: string }>(
      `SELECT DISTINCT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname IN ('uuid_generate_v4', 'similarity')`
    );
    expect(rows.map((r) => r.owner)).not.toContain(OWNER);
  });

  it('the script leaves the application reading the tax tables and writing its own (MNE-001-655)', async () => {
    // Only the script has run here, not rls-policies.sql: this is what it grants on its own.
    const { rows } = await admin.query<{ tbl: string; verbs: string }>(
      `SELECT t AS tbl, (SELECT string_agg(v, ',' ORDER BY v COLLATE "C")
                           FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) v
                          WHERE has_table_privilege($1, t, v)) AS verbs
         FROM unnest(ARRAY['tax_tables','tax_parameters','accounts']) t`,
      [APP]
    );
    expect(Object.fromEntries(rows.map((r) => [r.tbl, r.verbs]))).toEqual({
      tax_tables: 'SELECT', tax_parameters: 'SELECT', accounts: 'DELETE,INSERT,SELECT,UPDATE',
    });
  });

  it('with a function in other hands, each DROP and a CREATE OR REPLACE fail with 42501 and leave nothing', async () => {
    for (const fn of Object.keys(await functionOwners())) {
      await admin.query(`ALTER ROUTINE public.${fn} OWNER TO ${STRANGER}`);
    }
    const before = await recorded();
    for (const [file, fn] of Object.entries({ ...COVERED, ...REPLACES })) {
      expect(await codeOf(sqlOf(file)), file).toEqual({ code: '42501', message: `must be owner of function ${fn}` });
    }
    expect(await recorded()).toEqual(before);
  });

  it.each(Object.entries(LATER))('%s stops the same way on the database migrated up to it', async (file, fn) => {
    await provision();
    for (const f of files.filter((x) => x < file)) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(firstFiles, f));
    expect(await applyMigrations(owner, { migrationsDir: firstFiles, hardeningPath: null })).toBe(true);
    await admin.query(`ALTER ROUTINE public.${fn} OWNER TO ${STRANGER}`);
    const before = await recorded();
    expect(await codeOf(sqlOf(file))).toEqual({ code: '42501', message: `must be owner of function ${fn}` });
    expect(await recorded()).toEqual(before);
  }, 600_000);

  it('running the script again repairs it: the owner migrates to the tip, hardening included', async () => {
    await provision();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ok = await applyMigrations(owner, { migrationsDir: MIGRATIONS, hardeningPath: HARDENING });
    expect(errors.mock.calls).toEqual([]);
    expect(ok).toBe(true);
    expect(await recorded()).toEqual(files);

    const owners = await functionOwners();
    expect(owners).not.toHaveProperty('refresh_materialized_views');
    expect(owners.get_exchange_rate).toBe(OWNER);
    expect(new Set(Object.values(owners))).toEqual(new Set([OWNER]));
  }, 600_000);

  it('the SECURITY DEFINER refresh still works with its new owner', async () => {
    const { rows } = await owner.query<{ done: string[] }>(
      `SELECT refresh_reporting_views(p_concurrently => false) AS done`
    );
    expect(rows[0].done).toEqual(['mv_trial_balance', 'mv_account_balance_summary']);
  });
});
