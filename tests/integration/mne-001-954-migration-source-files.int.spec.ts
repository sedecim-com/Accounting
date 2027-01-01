import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import pg from 'pg';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, reopenOpeningMonth, closeReopenedOpeningMonths, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations, voidJournalEntry } from '../../src/services/accounting/posting.js';
import { importSatChart } from '../../src/services/accounting/sat-chart-import.js';
import { importOpeningBalance } from '../../src/services/accounting/opening-balance.js';
import { registerAnexo24MigrationCommands } from '../../src/cli/anexo24-migration-command.js';
import { registerAuditCommand } from '../../src/cli/audit-command.js';

// ============================================================
// MNE-001-954 · #1078 — THE FILES A MIGRATION LOAD WAS BUILT FROM, AGAINST POSTGRES.
//
// Migration 371: `chart import` and `opening-balance import` keep the bytes
// they read and their sha256 in migration_source_files, one row per file and
// entity, in the load's own transaction; the audit row of the load carries the
// fingerprint and `audit show` prints it. The table is append-only and isolated
// by tenant. Two tenants; all data synthetic.
//
// The suite runs as a superuser, for whom RLS filters nothing, so the policy is
// judged under a NOBYPASSRLS probe role, as rls-por-su-predicado does.
// ============================================================

const RFC = 'XAXX010101000';
const NS_CAT = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3/CatalogoCuentas';
const NS_BAL = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3/BalanzaComprobacion';

/** The small, complete migration of the 099 spec: one bank, one capital account. */
const ACCOUNTS = [
  { num: '100', desc: 'Activo', agrup: '100', nivel: 1, natur: 'D', saldo: '50000.00' },
  { num: '102', desc: 'Bancos', padre: '100', agrup: '102', nivel: 2, natur: 'D', saldo: '50000.00' },
  { num: '102-001', desc: 'Banco del Bajío', padre: '102', agrup: '102.01', nivel: 3, natur: 'D', saldo: '50000.00' },
  { num: '300', desc: 'Capital contable', agrup: '300', nivel: 1, natur: 'A', saldo: '50000.00' },
  { num: '301', desc: 'Capital social', padre: '300', agrup: '301', nivel: 2, natur: 'A', saldo: '50000.00' },
] as const;

const CHART_XML =
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<catalogocuentas:Catalogo xmlns:catalogocuentas="${NS_CAT}" Version="1.3" RFC="${RFC}" Mes="12" Anio="2025">` +
  ACCOUNTS.map(
    (c) =>
      `<catalogocuentas:Ctas CodAgrup="${c.agrup}" NumCta="${c.num}" Desc="${c.desc}"` +
      `${'padre' in c ? ` SubCtaDe="${c.padre}"` : ''} Nivel="${c.nivel}" Natur="${c.natur}"/>`
  ).join('') +
  `</catalogocuentas:Catalogo>\n`;

const BALANCE_XML =
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<BCE:Balanza xmlns:BCE="${NS_BAL}" Version="1.3" RFC="${RFC}" Mes="12" Anio="2025" TipoEnvio="N">` +
  ACCOUNTS.map(
    (c) => `<BCE:Ctas NumCta="${c.num}" SaldoIni="${c.saldo}" Debe="0.00" Haber="0.00" SaldoFin="${c.saldo}"/>`
  ).join('') +
  `</BCE:Balanza>\n`;

const DIR = mkdtempSync(path.join(tmpdir(), 'mne954-'));
const CHART_FILE = path.join(DIR, 'catalogo.xml');
const BALANCE_FILE = path.join(DIR, 'balanza-2025-12.xml');
writeFileSync(CHART_FILE, CHART_XML);
writeFileSync(BALANCE_FILE, BALANCE_XML);

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const ctxOf = (fx: Fixture) => ({ tenantId: fx.tenantId, entityId: fx.entityId });
const PROBE = `mnemosine_954_probe_${randomBytes(4).toString('hex')}`;

let a: Fixture;
let b: Fixture;
let admin: pg.Client;

interface Kept {
  tenant_id: string;
  kind: string;
  content: Buffer;
  content_sha256: string;
  size_bytes: number;
  archived_by: string;
}

const keptBy = async (entityId: string): Promise<Kept[]> =>
  (await query<Kept>(
    `SELECT tenant_id, kind, content, content_sha256, size_bytes, archived_by
       FROM migration_source_files WHERE entity_id = $1 ORDER BY kind`,
    [entityId]
  )).rows;

/** Runs the real commands in-process and returns what they wrote. */
async function runCli(fx: Fixture, argv: string[]): Promise<{ exitCode?: number; out: string; err: string }> {
  let exitCode: number | undefined;
  const out: string[] = [];
  const err: string[] = [];
  const stdoutOriginal = process.stdout.write.bind(process.stdout);
  const stderrOriginal = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    const plain = {
      dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
      red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
    };
    const deps = {
      palette: plain,
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); },
    };
    registerAnexo24MigrationCommands(p, deps);
    registerAuditCommand(p, deps);
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', fx.entityId, '-t', fx.tenantId]);
  } finally {
    process.stdout.write = stdoutOriginal;
    process.stderr.write = stderrOriginal;
  }
  return { exitCode, out: out.join(''), err: err.join('') };
}

const emailOf = async (fx: Fixture): Promise<string> =>
  (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [fx.userId])).rows[0].email;

beforeAll(async () => {
  a = await crearInquilino('MNE-001-954 A', { runningYearOpen: true });
  b = await crearInquilino('MNE-001-954 B', { runningYearOpen: true });
  admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE ROLE ${PROBE} NOLOGIN NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA public TO ${PROBE}`);
  await admin.query(`GRANT SELECT, INSERT ON migration_source_files TO ${PROBE}`);
  await admin.query(`GRANT EXECUTE ON FUNCTION public.app_current_tenant() TO ${PROBE}`);
}, 180_000);

afterAll(async () => {
  await closeReopenedOpeningMonths();
  if (admin) {
    // The role is a cluster object and outlives the ephemeral database.
    await admin.query(`DROP OWNED BY ${PROBE}`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${PROBE}`).catch(() => undefined);
    await admin.end();
  }
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the files of a migration load are kept by their bytes (migration 371)', () => {
  let openingAudit = '';

  it('T1 · chart import and opening-balance import keep each file once, as it is on disk, and the audit rows name it', async () => {
    const user = await emailOf(a);
    const chart = await runCli(a, ['chart', 'import', CHART_FILE, '--yes', '--user', user]);
    expect(chart.exitCode, chart.err).toBe(0);
    const opening = await runCli(a, ['opening-balance', 'import', BALANCE_FILE, '--yes', '--user', user]);
    expect(opening.exitCode, opening.err).toBe(0);

    const chartBytes = readFileSync(CHART_FILE);
    const balanceBytes = readFileSync(BALANCE_FILE);
    const kept = await keptBy(a.entityId);
    expect(kept).toEqual([
      {
        tenant_id: a.tenantId, kind: 'chart_of_accounts', content: chartBytes,
        content_sha256: sha256(chartBytes), size_bytes: chartBytes.length, archived_by: a.userId,
      },
      {
        tenant_id: a.tenantId, kind: 'trial_balance', content: balanceBytes,
        content_sha256: sha256(balanceBytes), size_bytes: balanceBytes.length, archived_by: a.userId,
      },
    ]);

    const loads = await query<{ id: string; sha: string }>(
      `SELECT id, new_values->>'source_sha256' AS sha FROM audit_log
        WHERE legal_entity_id = $1 AND entity_type = 'opening_balance'`,
      [a.entityId]
    );
    expect(loads.rows.map((r) => r.sha)).toEqual([sha256(balanceBytes)]);
    openingAudit = loads.rows[0].id;
    const accounts = await query<{ code: string; sha: string }>(
      `SELECT new_values->>'code' AS code, new_values->>'source_sha256' AS sha FROM audit_log
        WHERE legal_entity_id = $1 AND entity_type = 'account' AND new_values ? 'source_sha256'
        ORDER BY 1`,
      [a.entityId]
    );
    expect(accounts.rows).toEqual(ACCOUNTS.map((c) => ({ code: c.num, sha: sha256(chartBytes) })).sort(
      (x, y) => (x.code < y.code ? -1 : 1)
    ));
  });

  it('T2 · audit show prints the fingerprint of the load', async () => {
    const shown = await runCli(a, ['audit', 'show', openingAudit, '--json']);
    expect(shown.exitCode, shown.err).toBe(0);
    const doc = JSON.parse(shown.out) as { rows: Array<{ changes: Array<{ field: string; after: unknown }> }> };
    expect(doc.rows).toHaveLength(1);
    expect(doc.rows[0].changes).toContainEqual({ field: 'source_sha256', before: null, after: sha256(readFileSync(BALANCE_FILE)) });
  });

  it('T3 · the same file loaded again (a voided opening reloaded, 087) is not kept twice; its new audit row names it', async () => {
    const first = await query<{ id: string }>(
      `SELECT id FROM journal_entries WHERE entity_id = $1 AND source_type = 'opening_balance' AND status = 'posted'`,
      [a.entityId]
    );
    await voidJournalEntry(first.rows[0].id, a.userId, 'MNE-001-954: loaded again from the same file');
    // MNE-001-1216: the opening closes a sealed 2025; reloading it reopens its December.
    await reopenOpeningMonth(a);
    const again = await importOpeningBalance(ctxOf(a), {
      entityId: a.entityId, xml: readFileSync(BALANCE_FILE), userId: a.userId,
    });
    expect(again.escrito).toBe(true);
    expect((await keptBy(a.entityId)).map((k) => k.kind)).toEqual(['chart_of_accounts', 'trial_balance']);
    const loads = await query<{ sha: string }>(
      `SELECT new_values->>'source_sha256' AS sha FROM audit_log
        WHERE legal_entity_id = $1 AND entity_type = 'opening_balance'`,
      [a.entityId]
    );
    expect(loads.rows.map((r) => r.sha)).toEqual([sha256(readFileSync(BALANCE_FILE)), sha256(readFileSync(BALANCE_FILE))]);
  });

  it('T4 · a dry run keeps nothing; a file with one byte changed is another file', async () => {
    // The CLI runs above entered A's tenant for this process; B's loads run under B's, as the CLI would.
    enterTenant(b.tenantId);
    await importSatChart(ctxOf(b), { entityId: b.entityId, xml: readFileSync(CHART_FILE), userId: b.userId, dryRun: true });
    await importOpeningBalance(ctxOf(b), { entityId: b.entityId, xml: readFileSync(BALANCE_FILE), userId: b.userId, dryRun: true });
    expect(await keptBy(b.entityId)).toEqual([]);

    // The same chart with «Bajío» spelled «Bajio»: one byte less, another fingerprint, its own row in B.
    const changed = Buffer.from(CHART_XML.replace('Bajío', 'Bajio'), 'utf8');
    const r = await importSatChart(ctxOf(b), { entityId: b.entityId, xml: changed, userId: b.userId });
    expect(r.escrito).toBe(true);
    const kept = await keptBy(b.entityId);
    expect(kept.map((k) => [k.tenant_id, k.content_sha256])).toEqual([[b.tenantId, sha256(changed)]]);
    expect(sha256(changed)).not.toBe(sha256(readFileSync(CHART_FILE)));
    expect((await keptBy(a.entityId)).length, "A's rows are A's").toBe(2);
  });

  it('T5 · refuses UPDATE, DELETE and TRUNCATE, even to the schema owner', async () => {
    await expect(query(`UPDATE migration_source_files SET kind = kind WHERE entity_id = $1`, [a.entityId]))
      .rejects.toThrow('migration_source_files is append-only: UPDATE refused');
    await expect(query(`DELETE FROM migration_source_files WHERE entity_id = $1`, [a.entityId]))
      .rejects.toThrow('migration_source_files is append-only: DELETE refused');
    await expect(query('TRUNCATE migration_source_files'))
      .rejects.toThrow('migration_source_files is append-only: TRUNCATE refused');
    expect((await keptBy(a.entityId)).length).toBe(2);
  });

  it('T6 · refuses a row that is not a file of its own tenant and entity', async () => {
    const insert = (tenantId: string, entityId: string, kind: string, content: Buffer, sha: string, size: number) =>
      query(
        `INSERT INTO migration_source_files (tenant_id, entity_id, kind, content, content_sha256, size_bytes, archived_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [tenantId, entityId, kind, content, sha, size, a.userId]
      );
    const bytes = Buffer.from('<synthetic/>');
    await expect(insert(b.tenantId, a.entityId, 'trial_balance', bytes, sha256(bytes), bytes.length), 'another tenant')
      .rejects.toThrow(/fk_migration_source_files_entity/);
    await expect(insert(a.tenantId, a.entityId, 'trial_balance', bytes, sha256(bytes), bytes.length + 1))
      .rejects.toThrow(/ck_migration_source_files_size/);
    await expect(insert(a.tenantId, a.entityId, 'trial_balance', bytes, sha256(bytes).toUpperCase(), bytes.length))
      .rejects.toThrow(/migration_source_files_content_sha256_check/);
    await expect(insert(a.tenantId, a.entityId, 'subledger', bytes, sha256(bytes), bytes.length))
      .rejects.toThrow(/migration_source_files_kind_check/);
    await expect(insert(a.tenantId, a.entityId, 'trial_balance', Buffer.alloc(0), sha256(Buffer.alloc(0)), 0))
      .rejects.toThrow(/migration_source_files_size_bytes_check/);
  });

  it('T7 · isolated by tenant: the policy is forced, and under it a tenant sees and writes only its own rows', async () => {
    const shape = await query<{ rls: boolean; forced: boolean; qual: string }>(
      `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced, p.qual
         FROM pg_class c JOIN pg_policies p ON p.tablename = c.relname AND p.schemaname = 'public'
        WHERE c.relname = 'migration_source_files' AND p.policyname = 'tenant_isolation'`
    );
    expect(shape.rows).toEqual([{ rls: true, forced: true, qual: '(tenant_id = app_current_tenant())' }]);

    const asProbe = async <T extends pg.QueryResultRow>(tenant: string | null, sql: string, params: unknown[] = []) => {
      await admin.query('BEGIN');
      try {
        if (tenant !== null) await admin.query('SELECT set_config($1, $2, true)', ['app.current_tenant', tenant]);
        await admin.query(`SET LOCAL ROLE ${PROBE}`);
        return (await admin.query<T>(sql, params)).rows;
      } finally {
        await admin.query('ROLLBACK');
      }
    };
    const seen = (tenant: string | null) =>
      asProbe<{ entity_id: string }>(tenant, 'SELECT DISTINCT entity_id FROM migration_source_files ORDER BY 1');

    expect(await seen(a.tenantId)).toEqual([{ entity_id: a.entityId }]);
    expect(await seen(b.tenantId)).toEqual([{ entity_id: b.entityId }]);
    expect(await seen(null), 'without a tenant, nothing').toEqual([]);

    const bytes = Buffer.from('<synthetic-b/>');
    const write = `INSERT INTO migration_source_files (tenant_id, entity_id, kind, content, content_sha256, size_bytes, archived_by)
                   VALUES ($1, $2, 'trial_balance', $3, $4, $5, $6)`;
    await expect(asProbe(a.tenantId, write, [b.tenantId, b.entityId, bytes, sha256(bytes), bytes.length, a.userId]),
      "A cannot file a row under B").rejects.toThrow(/row-level security/);
    await expect(asProbe(a.tenantId, write, [a.tenantId, a.entityId, bytes, sha256(bytes), bytes.length, a.userId]))
      .resolves.toEqual([]);
  });
});
