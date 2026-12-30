import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pg from 'pg';
import { config } from '../../src/config/index.js';
import { closeDatabase, withTenant } from '../../src/database/connection.js';
import { applyMigrations } from '../../src/database/migrate.js';
import { LEDGER_CHECK_NAMES, runLedgerChecks } from '../../src/services/accounting/ledger-checks.js';
import { createDatabaseSortingAsCi } from '../../src/database/ci-collation.js';
import { contractBreaches, readLiveSchema } from './helpers/schema-contract.js';

/**
 * A DATABASE OF THE PREVIOUS RELEASE CUT, WITH DATA, CLIMBS TO THE TIP
 * (#1080 · MNE-001-972).
 *
 * CI migrates an EMPTY database to the last migration, every time, and so does
 * the rest of this suite. A firm that updates its installation does something
 * else: its database was born at an earlier release and has books in it. A
 * migration that adds a NOT NULL column without a default, or a CHECK the old
 * rows do not meet, passes the first and stops the second halfway.
 *
 * tests/fixtures/release-points/ keeps one file per cut, the output of
 *
 *   git ls-tree <cut> src/database/migrations/ > tests/fixtures/release-points/<cut>.txt
 *
 * because CI's checkout has no history to ask. The next tag adds its file by
 * the same command and this spec moves to it: it starts from the newest cut,
 * the one that lists the most files, and never jumps more than one. If the seed
 * below is no longer valid in that schema, it is the seed that changes.
 *
 * The runner is `applyMigrations`, the one `npm run migrate` runs, with today's
 * rls-policies.sql after each of the two passes (the runner applies it, and the
 * copy of 711ad88f differs only in its append-only list, which skips the tables
 * not born yet). It is mnemosyne_owner who runs it, as #1293 asks and as
 * docs/migraciones.md says of an installation: a superuser ignores RLS, and a
 * migration that reads a firm's table without its tenant loop would pass here
 * and stop there. The first pass ends with the hardening, so the second meets
 * FORCE ROW LEVEL SECURITY already on, which a run from empty never does.
 *
 * The blob ids of 22 files of 711ad88f are not the ones git gave them then: the
 * owner authorized one edit of the applied migrations, for the name of the
 * product (MNE-001-1459), and those ids are the ones of the edited files. The
 * rest of the file is as the command above printed it.
 *
 * OUT OF SCOPE: a jump of more than one cut, and restoring a backup made by
 * another version.
 */

const ADMIN =
  process.env.TEST_ADMIN_DATABASE_URL ||
  process.env.MIGRATION_DATABASE_URL ||
  process.env.DATABASE_URL;

const ROOT = path.join(__dirname, '..', '..');
const RELEASE_POINTS = path.join(ROOT, 'tests', 'fixtures', 'release-points');
const MIGRATIONS = path.join(ROOT, 'src', 'database', 'migrations');
const HARDENING = path.join(ROOT, 'src', 'database', 'rls-policies.sql');
/** NOBYPASSRLS: under RLS, 172 stopped this climb until it opened each tenant. */
const OWNER = 'mnemosyne_owner';
const DATABASE = `mnem_upgrade_${randomBytes(4).toString('hex')}`;

const TENANT = randomUUID();
const ENTITY = randomUUID();
const USER = randomUUID();
const ENTRY = randomUUID();

/** Every table the seed writes, with the column that orders its rows. */
const SEEDED = {
  tenants: 'id',
  users: 'id',
  organizations: 'id',
  legal_entities: 'id',
  fiscal_years: 'id',
  fiscal_periods: 'id',
  accounts: 'id',
  journal_entries: 'id',
  journal_entry_lines: 'id',
  account_balances: 'account_id',
  audit_log: 'id',
} as const;
type SeededTable = keyof typeof SEEDED;
type Row = Record<string, unknown>;

interface CutFile {
  name: string;
  /** The blob id git gave the file at the cut. */
  blob: string;
}

/** The newest cut: migrations are only ever added, so it is the one that lists the most. */
function newestCut(): { cut: string; files: CutFile[] } {
  const cuts = fs.readdirSync(RELEASE_POINTS).filter((f) => f.endsWith('.txt')).map((f) => ({
    cut: path.basename(f, '.txt'),
    files: fs.readFileSync(path.join(RELEASE_POINTS, f), 'utf-8').trim().split('\n').map((line) => {
      const m = /^100644 blob ([0-9a-f]{40})\tsrc\/database\/migrations\/([^/]+\.sql)$/.exec(line);
      if (!m) throw new Error(`${f}: not a line of git ls-tree: ${line}`);
      return { blob: m[1], name: m[2] };
    }),
  }));
  cuts.sort((a, b) => b.files.length - a.files.length);
  if (!cuts[0]) throw new Error(`no release point in ${RELEASE_POINTS}`);
  return cuts[0];
}

const { cut, files: cutFiles } = newestCut();
const todaysFiles = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();

/** The id git gives a file's bytes: `git hash-object`, without asking git. */
function blobOf(file: string): string {
  const bytes = fs.readFileSync(file);
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

const urlOf = (database: string): string => {
  const u = new URL(ADMIN as string);
  u.pathname = `/${database}`;
  return u.toString();
};

let admin: pg.Client | undefined;
/** The superuser on the disposable database: it seeds, and it judges past RLS. */
let db: pg.Client | undefined;
let tmp: string | undefined;
let before: Record<SeededTable, Row[]>;
/** Whether the second pass reached the tip: halfway there, the later steps would judge another schema. */
let atTheTip = false;
const needsTheTip = (): void => expect(atTheTip, 'the climb stopped before the tip: see the step that failed first').toBe(true);

/** A directory with only these migrations, for a runner that applies a whole directory. */
function directoryWith(name: string, files: string[]): string {
  const dir = path.join(tmp as string, name);
  fs.mkdirSync(dir);
  for (const f of files) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f));
  return dir;
}

/** One `npm run migrate` as mnemosyne_owner, on a connection of its own. Its error, or null. */
async function migrate(migrationsDir: string): Promise<string | null> {
  const runner = new pg.Client({ connectionString: urlOf(DATABASE) });
  await runner.connect();
  // The runner narrates each file, and reports what stopped it, on the console:
  // heard here, so a red says which migration instead of `false`.
  let executing = 'before the first file';
  const errors: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    executing = /Executing (\S+?)\.\.\./.exec(String(line))?.[1] ?? executing;
  });
  const error = vi.spyOn(console, 'error').mockImplementation((what: unknown, e: unknown) => {
    const { code, message, detail } = (e ?? {}) as { code?: string; message?: string; detail?: string };
    errors.push(`${String(what)} ${executing}: ${[code, message, detail].filter(Boolean).join(' · ')}`);
  });
  try {
    // SESSION AUTHORIZATION, not ROLE: 071 ends with a RESET ROLE, which has to
    // return to mnemosyne_owner as it does when it is he who connects.
    await runner.query(`SET SESSION AUTHORIZATION ${OWNER}`);
    const ok = await applyMigrations(runner, { migrationsDir, hardeningPath: HARDENING });
    return ok ? null : errors.join('\n') || 'the runner returned false and said nothing';
  } finally {
    log.mockRestore();
    error.mockRestore();
    await runner.end();
  }
}

/** Every row of a table, whole, as JSON. */
async function rowsOf(table: SeededTable): Promise<Row[]> {
  const { rows } = await db!.query<{ row: Row }>(
    `SELECT to_jsonb(t) AS row FROM public.${table} t ORDER BY t.${SEEDED[table]}`
  );
  return rows.map((r) => r.row);
}

/**
 * A firm with one posted entry, by the statements 711ad88f's own engine wrote
 * (posting.ts: a draft with its lines, posted by UPDATE, its balances and its
 * two rows in the log), in plain SQL because that engine is not here to call.
 */
async function seedTheFirm(client: pg.Client): Promise<void> {
  const [organization, year, period, bank, sales] = Array.from({ length: 5 }, () => randomUUID());
  const statements: Array<[string, unknown[]]> = [
    [`INSERT INTO tenants (id, name, subdomain, schema_name, plan, is_active)
      VALUES ($1, 'Despacho de prueba', $2, $3, 'enterprise', true)`,
    [TENANT, `up-${TENANT.slice(0, 8)}`, `up_${TENANT.slice(0, 8)}`]],
    [`INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name, roles, permissions, accessible_entities, is_active)
      VALUES ($1, $2, 'upgrade@example.test', 'x', 'Prueba', 'Subida', '["owner"]', '["*"]', $3::jsonb, true)`,
    [USER, TENANT, JSON.stringify([ENTITY])]],
    [`INSERT INTO organizations (id, tenant_id, name, type) VALUES ($1, $2, 'Despacho de prueba', 'holding')`,
      [organization, TENANT]],
    [`INSERT INTO legal_entities (id, tenant_id, organization_id, name, entity_type, tax_id, tax_id_type,
        incorporation_country, functional_currency, accounting_standard, fiscal_year_start_month, is_active)
      VALUES ($1, $2, $3, 'Entidad de prueba', 'corporation', 'XAXX010101000', 'rfc', 'MX', 'MXN', 'mx_nif', 1, true)`,
    [ENTITY, TENANT, organization]],
    [`INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
      VALUES ($1, $2, 2026, '2026-01-01', '2026-12-31', true, 'open')`, [year, ENTITY]],
    [`INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, status)
      VALUES ($1, $2, $3, 8, 'Agosto 2026', '2026-08-01', '2026-08-31', 'open')`, [period, year, ENTITY]],
    [`INSERT INTO accounts (id, entity_id, code, name, account_type, fs_category, normal_balance, created_by)
      VALUES ($1, $3, '1102', 'Bancos', 'asset', 'current_assets', 'debit', $4),
             ($2, $3, '4101', 'Ventas', 'revenue', 'revenue', 'credit', $4)`, [bank, sales, ENTITY, USER]],
    [`INSERT INTO journal_entries (id, entry_number, entry_type, entity_id, fiscal_period_id, reference, entry_date,
        status, description, created_by)
      VALUES ($1, 'JE-2026-000001', 'standard', $2, $3, 'UPGRADE', '2026-08-15', 'draft', 'Venta de contado', $4)`,
    [ENTRY, ENTITY, period, USER]],
    [`INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit_amount, credit_amount, description)
      VALUES ($1, 1, $2, 1234.56, NULL, 'Cobro'), ($1, 2, $3, NULL, 1234.56, 'Venta')`, [ENTRY, bank, sales]],
    [`INSERT INTO audit_log (user_id, tenant_id, action, entity_type, entity_id, new_values)
      VALUES ($1, $2, 'create', 'journal_entries', $3, '{"entry_number": "JE-2026-000001", "status": "draft"}')`,
    [USER, TENANT, ENTRY]],
    [`UPDATE journal_entries SET status = 'posted', posted_date = now(), posted_by = $2 WHERE id = $1`, [ENTRY, USER]],
    [`INSERT INTO account_balances (account_id, fiscal_period_id, entity_id, debit_total, credit_total, ending_balance)
      VALUES ($1, $3, $4, 1234.56, 0, 1234.56), ($2, $3, $4, 0, 1234.56, -1234.56)`, [bank, sales, period, ENTITY]],
    [`INSERT INTO audit_log (user_id, tenant_id, action, entity_type, entity_id, old_values, new_values)
      VALUES ($1::uuid, $2, 'post', 'journal_entries', $3, '{"status": "draft"}',
              jsonb_build_object('status', 'posted', 'posted_by', $1::uuid))`, [USER, TENANT, ENTRY]],
  ];
  await client.query('BEGIN');
  for (const [sql, params] of statements) await client.query(sql, params);
  await client.query('COMMIT');
}

beforeAll(async () => {
  if (!ADMIN) throw new Error('missing TEST_ADMIN_DATABASE_URL / MIGRATION_DATABASE_URL / DATABASE_URL');
  admin = new pg.Client({ connectionString: urlOf('postgres') });
  await admin.connect();
  const role = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [OWNER]);
  if (role.rowCount === 0) {
    throw new Error(`this cluster has no ${OWNER}: run scripts/provision-roles.sql, as CI's integration job and scripts/setup.sh do`);
  }
  await createDatabaseSortingAsCi(admin, DATABASE, `CREATE DATABASE ${DATABASE} OWNER ${OWNER}`);
  db = new pg.Client({ connectionString: urlOf(DATABASE) });
  await db.connect();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mnem-upgrade-'));
}, 60_000);

afterAll(async () => {
  try {
    await db?.end();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  } finally {
    await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
  }
});

// The steps are one story on one database: each one needs the one before it.
describe(`a database born at ${cut}, with a posted entry, climbs to the tip`, () => {
  it('the migrations of the cut are still here, byte for byte', () => {
    // A file that changed after its release is one thing in the installations
    // and another here: this bench would not be building the firm's database.
    const changed = cutFiles
      .filter(({ name, blob }) => !todaysFiles.includes(name) || blobOf(path.join(MIGRATIONS, name)) !== blob)
      .map((f) => f.name);
    expect(changed, `released at ${cut} and edited, renamed or deleted since`).toEqual([]);
  });

  it('the runner applies the cut alone, and the firm of that schema goes in', async () => {
    expect(await migrate(directoryWith('cut', cutFiles.map((f) => f.name)))).toBeNull();
    const applied = await db!.query<{ filename: string }>('SELECT filename FROM public.migrations');
    expect(applied.rows.map((r) => r.filename).sort()).toEqual(cutFiles.map((f) => f.name).sort());

    await seedTheFirm(db!);
    before = {} as typeof before;
    for (const table of Object.keys(SEEDED) as SeededTable[]) before[table] = await rowsOf(table);
    expect(before.journal_entries).toMatchObject([
      { id: ENTRY, status: 'posted', total_debits: 1234.56, total_credits: 1234.56 },
    ]);
    expect(before.audit_log.map((r) => r.action).sort()).toEqual(['create', 'post']);
  }, 120_000);

  it('no later migration fails on it', async () => {
    expect(await migrate(MIGRATIONS)).toBeNull();
    const applied = await db!.query<{ filename: string }>('SELECT filename FROM public.migrations');
    expect(applied.rows.map((r) => r.filename).sort()).toEqual(todaysFiles);
    atTheTip = true;
  }, 120_000);

  it('no row the firm had is gone or says something else', async () => {
    needsTheTip();
    // A migration may add columns and rows. Of what was there, it may change nothing.
    for (const table of Object.keys(SEEDED) as SeededTable[]) {
      const now = await rowsOf(table);
      const kept = before[table].map((old) => {
        const row = now.find((r) => r[SEEDED[table]] === old[SEEDED[table]]);
        return row && Object.fromEntries(Object.keys(old).map((column) => [column, row[column]]));
      });
      expect(kept, table).toEqual(before[table]);
    }
  });

  it('the code asks its schema for nothing it does not have', async () => {
    needsTheTip();
    const schema = await readLiveSchema((sql) => db!.query(sql));
    expect(schema.tables.has('journal_entries')).toBe(true);
    expect(contractBreaches(schema)).toEqual({ tables: [], selectColumns: [], insertColumns: [] });
  });

  it('every ledger check passes on its books', async () => {
    needsTheTip();
    // The checks read through the application's pool, which opens on its first
    // query: it is pointed here for them, and put back whatever they say.
    const database = config.database as { url: string };
    const suiteUrl = database.url;
    await closeDatabase();
    database.url = urlOf(DATABASE);
    try {
      expect(await withTenant(TENANT, () => runLedgerChecks(ENTITY, [...LEDGER_CHECK_NAMES]))).toEqual([]);
    } finally {
      await closeDatabase();
      database.url = suiteUrl;
    }
  });

  it('and it bites: a migration that only an empty database takes is a red here', async () => {
    needsTheTip();
    const next = String(Math.max(...todaysFiles.map((f) => Number(f.slice(0, 3)))) + 1).padStart(3, '0');
    const dir = directoryWith('tip-and-one-that-breaks', todaysFiles);
    fs.writeFileSync(path.join(dir, `${next}_breaks.sql`), 'ALTER TABLE journal_entries ADD COLUMN breaks text NOT NULL;');
    const failure = await migrate(dir);
    expect(failure).toContain(`${next}_breaks.sql: 23502`);
  });
});
