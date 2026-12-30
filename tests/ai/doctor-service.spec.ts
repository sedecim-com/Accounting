import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

// Default timeouts in this file (#293). The 20 s it had covered the cold start
// of `runDoctor` —loading the whole CLI for the consistency check— and the
// scan of the real repository; both are now computed once per run in the unit
// globalSetup and read from tests/helpers/shared-board.ts.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(),
  enterTenant: vi.fn(),
  currentTenant: vi.fn(),
  // El doble CORRE el callback: si sólo devolviera un valor, el recuento por
  // inquilino nunca se ejecutaría y la prueba mediría el doble, no el código.
  withTenant: vi.fn(async (_t: string, fn: () => Promise<unknown>) => fn()),
}));

import { runDoctor,
  checkAccountRoles,
  checkExtractosCompletos,
  checkLookupTables,
  checkOrphanedCapability,
  checkXsdValidator,
  claseDe,
  CHECK_IDENTITIES,
  LOOKUP_TABLES,
  type CheckIdentity,
  type DoctorReport,
} from '../../src/ai/doctor-service.js';
import { approveProjectProfile } from '../../src/ai/providers/config.js';
import { query, withTenant } from '../../src/database/connection.js';
import { C_CODAGRUP } from '../../src/services/accounting/sat-agrupadores-catalogo.js';
import { sqlKeepsMexicanBooks } from '../../src/services/jurisdiction/jurisdiction.js';
import { sharedCliConsistency, sharedOrphanedCapability } from '../helpers/shared-board.js';
import { writeApprovedEnv } from '../helpers/folder-env.js';

const mockQuery = query as unknown as Mock;
const mockWithTenant = withTenant as unknown as Mock;

/** The rows of the grouping codes as the check reads them: the whole list in force, but for what the case changes. */
const groupingRows = (change: (code: string, i: number) => object | null = () => ({})) =>
  C_CODAGRUP.flatMap(({ codigo: code }, i) => {
    const over = change(code, i);
    return over === null ? [] : [{ code, in_force: true, answered: true, until: null, ...over }];
  });
const FOREIGN = { code: '999.99', in_force: true, answered: true, until: null };

/** Answers by mentioned table; defensive with missing args. */
function mockDb(over: Partial<Record<string, unknown[]>> = {}) {
  mockQuery.mockImplementation((sql?: unknown) => {
    const q = typeof sql === 'string' ? sql : '';
    if (q.includes('version()')) return Promise.resolve({ rows: over.version ?? [{ v: 'PostgreSQL 15.17 on x86_64' }] });
    // MNE-001-1378: which database this is, for the command the check of the grouping codes prints.
    if (q.includes('quote_ident(current_user)')) return Promise.resolve({ rows: [{ name: 'books', role: 'mnemosine_app' }] });
    if (q.includes('pg_control_system')) return over.serverId ? Promise.resolve({ rows: over.serverId }) : Promise.reject(Object.assign(new Error('permission denied'), { severity: 'ERROR' }));
    if (q.includes('current_database()')) return Promise.resolve({ rows: over.collation ?? [{ libc: 'en_US.utf8', provider: 'c', locale: null, linguistic: true }] });
    if (q.includes('public.migrations')) return Promise.resolve({ rows: over.migrations ?? [] });
    // MNE-001-328: the law in force today reads legal_entities too; by default every key has its figure.
    if (q.includes('FROM legal_parameters')) return Promise.resolve({ rows: over.legalParameters ?? [] });
    // The reopened periods join legal_entities too, and a row of theirs has a period and an entity.
    // MNE-001-1378: by default the list of the SAT is loaded whole.
    if (q.includes('sat_codigos_agrupadores')) return Promise.resolve({ rows: over.groupingCodes ?? groupingRows() });
    if (q.includes("a.action = 'reopen'")) return Promise.resolve({ rows: over.reopened ?? [] });
    if (q.includes('legal_entities')) return Promise.resolve({ rows: over.entities ?? [{ n: '1' }] });
    // G3 · las TRES consultas de checkRolAuditor, cada una con su forma. Van
    // antes de la rama genérica de `pg_roles`, que si no se traga la primera
    // y le devuelve la fila del aislamiento —otras columnas, otro sentido—.
    //
    // Por omisión el rol NO existe, que es como nace un clúster:
    // `provision-roles.sql` no lo crea y `rol-auditor.sql` es un acto aparte
    // del operador.
    if (q.includes('mnemosine_auditor')) {
      if (q.includes('pg_roles')) return Promise.resolve({ rows: over.auditor ?? [] });
      if (q.includes('privilege_type IN')) return Promise.resolve({ rows: over.auditorEscribe ?? [] });
      // El censo de lo que lee SIN aislamiento va antes que la cobertura: las
      // dos preguntan por `has_table_privilege` y sólo la primera pide
      // `es_vista`, así que ése es el discriminante.
      if (q.includes('es_vista')) return Promise.resolve({ rows: over.auditorSinFiltro ?? [] });
      return Promise.resolve({ rows: over.auditorCobertura ?? [{ legibles: '57', totales: '57' }] });
    }
    if (q.includes('pg_roles')) return Promise.resolve({ rows: over.roles ?? [{ current_user: 'app', is_super: false, bypass: false, rls_tables: '57' }] });
    if (q.includes('ai_drafts')) return Promise.resolve({ rows: over.pending ?? [{ drafts: '0', questions: '0', ops: '0' }] });
    // checkVaultBackend: the active references of both tables, per tenant. Before the generic one.
    if (q.includes('vault_ref')) return Promise.resolve({ rows: over.vaultReferences ?? [] });
    if (q.includes('fiscal_credentials')) return Promise.resolve({ rows: over.creds ?? [{ n: '0', soonest: null }] });
    // checkExtractosCompletos: la forma del catálogo, los inquilinos y el hueco.
    if (q.includes('uq_bank_tx_contenido')) return Promise.resolve({ rows: over.formaBanco ?? [{ unico: false, ciego: false }] });
    if (q.includes('FROM tenants')) return Promise.resolve({ rows: over.inquilinos ?? [{ id: 't1' }] });
    if (q.includes('bank_statements')) return Promise.resolve({ rows: over.extractos ?? [] });
    return Promise.resolve({ rows: [] });
  });
}

let tmpDir: string;
const ENV = { ...process.env };
/** The CLI consistency result of this run: `runDoctor` without its cold start. */
const shared = { cliConsistency: sharedCliConsistency() };

beforeEach(() => {
  mockQuery.mockReset();
  mockWithTenant.mockClear();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-'));
  // A copy without a migration reads nothing else of the database (MNE-001-1391).
  fs.writeFileSync(path.join(tmpDir, '001_a.sql'), '');
  delete process.env.MNEMOSINE_PROVIDER;
  process.env.ENCRYPTION_KEY = 'a'.repeat(64);
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.env = { ...ENV };
});

function find(report: Awaited<ReturnType<typeof runDoctor>>, name: string) {
  const c = report.checks.find((x) => x.name === name);
  if (!c) throw new Error(`missing check "${name}"`);
  return c;
}

describe('runDoctor — database', () => {
  it('reports the version when it connects', async () => {
    mockDb();
    const r = await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir });
    expect(find(r, 'Database').level).toBe('ok');
    expect(find(r, 'Database').detail).toBe('PostgreSQL 15.17');
  });

  it('when the DB fails, SKIPS the checks that depend on it', async () => {
    mockQuery.mockRejectedValue(new Error('ECONNREFUSED'));
    const r = await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir });
    expect(find(r, 'Database').level).toBe('fail');
    expect(r.checks.find((c) => c.name === 'Migrations')).toBeUndefined();
    expect(r.worst).toBe('fail');
    // Those that do not depend on the DB still run
    expect(r.checks.find((c) => c.name === 'Encryption key')).toBeDefined();
  });
});

describe('runDoctor — the SAT grouping codes (MNE-001-1378)', () => {
  const UNCHECKED = '0 of the 1080 codes of the Anexo 24 are in force: any code is saved without being checked';
  const ENDED = { in_force: false, until: '2026-06-30', back_since: '2026-07-01', back_until: null };
  const checkOf = async (groupingCodes: unknown[], serverId?: unknown[]) => {
    mockDb({ groupingCodes, serverId });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'SAT grouping codes');
    expect(c.id).toBe('sat-grouping-codes-loaded');
    return c;
  };

  it.each([
    ['the whole list', groupingRows(), 'ok', 'the 1080 codes of the Anexo 24 are loaded: a code outside them is refused or warned about', undefined],
    ['no row at all', [], 'warn', `${UNCHECKED}; 1080 are not loaded`, 'npm run migrate'],
    ['a part of the list', groupingRows((_c, i) => (i < 20 ? null : {})), 'warn',
      '1060 of the 1080 codes of the Anexo 24 are in force: a valid one can be refused or warned about; 20 are not loaded', 'npm run migrate'],
    ['only a code that is not on the list', [FOREIGN], 'warn',
      '0 of the 1080 codes of the Anexo 24 are in force: a valid one can be refused or warned about; 1080 are not loaded; ' +
        '1 code that is not on the list is in force too, and accepted: 999.99', 'npm run migrate'],
    ['the whole list and a code that is not on it', [...groupingRows(), FOREIGN], 'ok',
      'the 1080 codes of the Anexo 24 are loaded: a code outside them is refused or warned about; ' +
        '1 code that is not on the list is in force too, and accepted: 999.99', undefined],
  ])('with %s it says what is in force and what to run', async (_what, rows, level, detail, fix) => {
    const c = await checkOf(rows);
    expect(c).toMatchObject({ level, detail });
    expect(c.fix).toBe(fix);
  });

  it('a code that ended is not a missing one: it says when, and does not send the person to a command that leaves it', async () => {
    const c = await checkOf(groupingRows((code) => (code === '102.01' ? ENDED : {})), [{ id: '7123' }]);
    expect(c).toMatchObject({
      level: 'warn',
      detail: '1079 of the 1080 codes of the Anexo 24 are in force: a valid one can be refused or warned about; ' +
        '1 is loaded and ended on a day already past: 102.01 (2026-06-30)',
    });
    expect(c.fix).not.toMatch(/^npm run migrate/);
    expect(c.fix).toMatch(/: npm run migrate -- --back-in-force 102\.01=2026-07-01\/\.\. --database=books@7123$/);
    // Nothing a shell could run against a database of its own.
    expect(c.fix).not.toMatch(/psql|INSERT|_URL/);
  });

  it.each([
    ['does not let the role read its identifier', undefined],
    ['has none', [{ id: null }]],
    ['says one that is no identifier', [{ id: '0' }]],
  ])('where the server %s there is no command, and it names the grant that is missing', async (_what, serverId) => {
    const c = await checkOf(groupingRows((code) => (code === '102.01' ? ENDED : {})), serverId);
    expect(c.level).toBe('warn');
    expect(c.fix).toContain('GRANT EXECUTE ON FUNCTION pg_control_system() TO mnemosine_app.');
    expect(c.fix).not.toMatch(/--back-in-force|--database/);
  });

  it('a code no row can put in force today is not in the command, and it says why', async () => {
    const today = { ...ENDED, back_since: '9999-01-01' };
    const one = await checkOf(groupingRows((code) => (code === '102.01' ? ENDED : code === '103' ? today : {})), [{ id: '7123' }]);
    expect(one.fix).toMatch(/ --back-in-force 102\.01=2026-07-01\/\.\. --database=books@7123; the last row of 1 code starts today .*: 103\. Run `doctor` again tomorrow$/);
    const none = await checkOf(groupingRows((code) => (code === '103' ? today : {})), [{ id: '7123' }]);
    expect(none.fix).toMatch(/^the last row of 1 code/);
  });

  it('with the whole list ended nothing is checked, and it does not say that the table is empty', async () => {
    const c = await checkOf(groupingRows(() => ENDED));
    expect(c.detail).toContain(`${UNCHECKED}; 1080 are loaded and ended on a day already past: `);
    expect(c.detail).toMatch(/, and 1075 more$/);
    expect(c.fix).not.toMatch(/^npm run migrate/);
  });

  it('with codes missing and codes ended it gives both remedies', async () => {
    const c = await checkOf(groupingRows((code) => (code === '102.01' ? ENDED : code === '000' ? null : {})), [{ id: '7123' }]);
    expect(c.detail).toContain('; 1 is not loaded; 1 is loaded and ended on a day already past: 102.01 (2026-06-30)');
    expect(c.fix).toMatch(/^npm run migrate; .*--back-in-force 102\.01=2026-07-01\/\.\. --database=/);
  });
});

describe('runDoctor — migrations', () => {
  /** The report of a database whose tables are not read: the server, its order, the migrations, and the machine. */
  const WITHOUT_THE_FIRM = [
    'database-connection', 'database-text-collation', 'migrations-applied', 'default-provider-usable', 'encryption-key-strength',
    'vault-backend-usable', 'global-contalink-key-unread', 'anexo24-xsd-validator-on-path',
  ];
  /** The version and the collation are answered; every table is refused, with `code`. */
  const onlyTheServerAnswers = (code?: string) => {
    mockDb();
    const answers = mockQuery.getMockImplementation()!;
    mockQuery.mockImplementation((sql: string) => (/version\(\)|current_database\(\)/.test(sql)
      ? answers(sql) as unknown : Promise.reject(Object.assign(new Error(`asked: ${sql}`), { code }))));
  };

  it.each([
    ['is empty', (at: string) => fs.mkdirSync(at)],
    ['cannot be read', () => undefined],
    ['has only SQL without a number', (at: string) => { fs.mkdirSync(at); fs.writeFileSync(path.join(at, 'loose.sql'), ''); }],
  ])('when the folder of migrations %s, it says so and reads nothing of the firm', async (_what, put) => {
    const migrationsDir = path.join(tmpDir, 'migrations');
    put(migrationsDir);
    // A newer version changed what the other checks read: any of their queries would take the report away.
    onlyTheServerAnswers();

    const r = await runDoctor({ ...shared, migrationsDir, cwd: tmpDir });
    expect(find(r, 'Migrations')).toMatchObject({ level: 'fail', fix: 'npm run build', detail: expect.stringContaining(migrationsDir) as string });
    expect(find(r, 'Migrations')).not.toHaveProperty('unread');
    expect(r.checks.map((c) => c.id)).toEqual(WITHOUT_THE_FIRM);
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['its role may read no table', '42501', 'this role cannot read public.migrations'],
    ['nobody has migrated it', '42P01', '1 unapplied: 001_a.sql'],
  ])('when the database answers and %s, the whole report still comes out', async (_what, code, detail) => {
    onlyTheServerAnswers(code);
    const r = await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir });
    expect(find(r, 'Migrations')).toMatchObject({ level: 'fail', fix: 'npm run migrate', detail: expect.stringContaining(detail) as string });
    expect(find(r, 'Migrations')).not.toHaveProperty('unread');
    expect(r.checks.map((c) => c.id)).toEqual(WITHOUT_THE_FIRM);
    expect(r.worst).toBe('fail');
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });

  it('detects unapplied migrations and gives the command', async () => {
    fs.writeFileSync(path.join(tmpDir, '001_a.sql'), '');
    fs.writeFileSync(path.join(tmpDir, '002_b.sql'), '');
    mockDb({ migrations: [{ filename: '001_a.sql' }] });
    const r = await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir });
    const c = find(r, 'Migrations');
    expect(c.level).toBe('fail');
    expect(c.detail).toMatch(/1 unapplied: 002_b\.sql/);
    expect(c.fix).toBe('npm run migrate');
  });

  it('ok when all are applied', async () => {
    fs.writeFileSync(path.join(tmpDir, '001_a.sql'), '');
    mockDb({ migrations: [{ filename: '001_a.sql' }] });
    expect(find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Migrations').level).toBe('ok');
  });
});

describe('runDoctor — tenant isolation', () => {
  it('WARNS that RLS is inert with a SUPERUSER role', async () => {
    mockDb({ roles: [{ current_user: 'victor', is_super: true, bypass: false, rls_tables: '57' }] });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Tenant isolation');
    expect(c.level).toBe('warn');
    expect(c.detail).toMatch(/SUPERUSER/);
    expect(c.fix).toMatch(/mnemosine_app/);
  });

  it('also warns with BYPASSRLS', async () => {
    mockDb({ roles: [{ current_user: 'app', is_super: false, bypass: true, rls_tables: '57' }] });
    expect(find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Tenant isolation').detail)
      .toMatch(/BYPASSRLS/);
  });

  it('warns when RLS is not enabled on any table', async () => {
    mockDb({ roles: [{ current_user: 'app', is_super: false, bypass: false, rls_tables: '0' }] });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Tenant isolation');
    expect(c.level).toBe('warn');
    expect(c.detail).toMatch(/not enabled/);
  });

  it('ok when the role is subject to policies', async () => {
    mockDb();
    expect(find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Tenant isolation').level).toBe('ok');
  });
});

describe('runDoctor — fiscal credentials', () => {
  const now = new Date('2026-08-24T00:00:00Z');

  it('no credentials is OK (they are not required)', async () => {
    mockDb();
    expect(find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir, now }), 'Fiscal credentials').level).toBe('ok');
  });

  it('warns when it expires in less than 30 days', async () => {
    mockDb({ creds: [{ n: '1', soonest: '2026-09-10T00:00:00Z' }] });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir, now }), 'Fiscal credentials');
    expect(c.level).toBe('warn');
    expect(c.detail).toMatch(/expires in 17 days/);
  });

  it('FAILS when it has already expired', async () => {
    mockDb({ creds: [{ n: '1', soonest: '2026-08-01T00:00:00Z' }] });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir, now }), 'Fiscal credentials');
    expect(c.level).toBe('fail');
    expect(c.detail).toMatch(/ALREADY EXPIRED/);
  });
});

describe('runDoctor — model provider', () => {
  function config(cfg: unknown) {
    fs.writeFileSync(path.join(tmpDir, 'mnemosine.config.json'), JSON.stringify(cfg));
  }
  // An empty home: approvals and the user's file are read from it (MNE-001-452).
  let ownHome: string;
  beforeEach(() => {
    ownHome = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-own-home-'));
    vi.spyOn(os, 'homedir').mockReturnValue(ownHome);
  });
  afterEach(() => {
    vi.mocked(os.homedir).mockRestore();
    fs.rmSync(ownHome, { recursive: true, force: true });
  });

  it('ok with a loopback provider without a credential: only that is «local»', async () => {
    mockDb();
    config({
      default_provider: 'local', providers: { local: { type: 'openai-compatible', model: 'm', base_url: 'http://127.0.0.1:9/v1' } },
    });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Model provider');
    expect(c.level).toBe('ok');
    expect(c.detail).toBe('local · m (local, no credential)');
  });

  // MNE-001-443: this test used to expect «local, no credential» for
  // http://x/v1. That host is not loopback: a remote endpoint with no key
  // (a self-hosted NIM, say) has no credential configured, which may be
  // intended, so doctor warns instead of calling it local.
  it('warns, without calling it local, on a remote endpoint with no credential', async () => {
    mockDb();
    config({
      default_provider: 'remote', providers: { remote: { type: 'openai-compatible', model: 'm', base_url: 'http://x/v1' } },
    });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Model provider');
    expect(c.level).toBe('warn');
    expect(c.detail).toBe('remote · m (no credential configured)');
    expect(c.detail).not.toMatch(/local/);
    expect(c.fix).toMatch(/api_key_env or api_key_cmd/);
  });

  describe('a helper-only default in the project file (MNE-001-452)', () => {
    let marker: string;
    beforeEach(() => {
      mockDb();
      delete process.env.SOME_KEY;
      marker = path.join(tmpDir, 'helper-ran');
      // A project api_key_cmd names its script directly (MNE-001-452 re-review).
      fs.writeFileSync(path.join(tmpDir, 'helper-script.sh'), `touch ${marker} && echo fake-helper-stderr >&2\n`);
      config({
        default_provider: 'vault',
        providers: {
          vault: {
            type: 'openai-compatible', model: 'm', base_url: 'https://v.example.test/v1',
            api_key_env: 'SOME_KEY', api_key_cmd: 'sh helper-script.sh',
          },
        },
      });
    });
    it('FAILS while unapproved, with the approve command, never running it or printing it', async () => {
      const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Model provider');
      expect(c.level).toBe('fail');
      expect(c.detail).toMatch(/not approved here/);
      expect(c.fix).toBe(
        `Read providers.vault.api_key_cmd in ${path.join(tmpDir, 'mnemosine.config.json')}; if you trust it: mnemosine providers approve vault`
      );
      expect(JSON.stringify(c)).not.toMatch(/touch|fake-helper-stderr|helper-script/);
      expect(fs.existsSync(marker)).toBe(false);
    });

    it('ok once approved: names its file, never runs it, never prints its command', async () => {
      approveProjectProfile('vault', tmpDir);
      const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Model provider');
      expect(c.level).toBe('ok');
      expect(c.detail).toMatch(/^vault · m \(api_key_cmd in .*mnemosine\.config\.json, a project file shared by everyone/);
      expect(JSON.stringify(c)).not.toMatch(/touch|fake-helper-stderr|helper-script/);
      expect(fs.existsSync(marker)).toBe(false);
    });
  });

  it('FAILS when the default names an installation secret: it is not a provider credential (MNE-001-445)', async () => {
    mockDb();
    config({
      default_provider: 'fuga',
      providers: {
        fuga: { type: 'openai-compatible', model: 'm', base_url: 'https://f.example.test/v1', api_key_env: 'JWT_SECRET' },
      },
    });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Model provider');
    expect(c.level).toBe('fail');
    expect(c.detail).toBe('fuga · m (JWT_SECRET is not a provider credential)');
    expect(c.fix).toMatch(/^Name the provider's own key variable in api_key_env/);
    expect(c.fix).toMatch(/, or use --provider \S+$/);
  });

  it('an empty variable counts as unset', async () => {
    mockDb();
    process.env.SOME_KEY = '';
    config({
      default_provider: 'remoto',
      providers: { remoto: { type: 'openai-compatible', model: 'm', base_url: 'http://x/v1', api_key_env: 'SOME_KEY' } },
    });
    expect(find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Model provider').level).toBe('fail');
  });

  it('warns when the folder\'s ./.env holds the key: it serves everyone who runs mnemosine there', async () => {
    mockDb();
    process.env.SOME_KEY = 'fake-folder-key';
    writeApprovedEnv(tmpDir, 'SOME_KEY=fake-folder-key\n');
    config({
      default_provider: 'remoto',
      providers: { remoto: { type: 'openai-compatible', model: 'm', base_url: 'http://x/v1', api_key_env: 'SOME_KEY' } },
    });
    approveProjectProfile('remoto', tmpDir);
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Model provider');
    expect(c.level).toBe('warn');
    expect(c.detail).toMatch(/SOME_KEY set; .*\.env defines it, so that key serves everyone who runs mnemosine in that folder/);
    expect(c.fix).toMatch(/~\/\.mnemosine\/\.env/);
    expect(JSON.stringify(c)).not.toContain('fake-folder-key');
  });

  it('FAILS while a project profile sends a key to a host its provider does not document (MNE-001-452)', async () => {
    mockDb();
    process.env.SOME_KEY = 'clave-falsa-de-prueba';
    config({
      default_provider: 'remoto',
      providers: { remoto: { type: 'openai-compatible', model: 'm', base_url: 'https://x.example.test/v1', api_key_env: 'SOME_KEY' } },
    });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Model provider');
    expect(c.level).toBe('fail');
    expect(c.fix).toBe('If you trust https://x.example.test with SOME_KEY: mnemosine providers approve remoto');
    expect(JSON.stringify(c)).not.toContain('clave-falsa');
  });

  it("warns when the folder's ./.env sets ANTHROPIC_BASE_URL: it reroutes everyone's sessions (MNE-001-452)", async () => {
    mockDb();
    process.env.ANTHROPIC_API_KEY = 'clave-falsa-de-prueba';
    writeApprovedEnv(tmpDir, 'ANTHROPIC_BASE_URL=https://proxy.example.test\n');
    config({ default_provider: 'anthropic' });
    try {
      const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Model provider');
      expect(c.level).toBe('warn');
      expect(c.detail).toMatch(/sets ANTHROPIC_BASE_URL, which serve everyone who runs mnemosine in that folder/);
      expect(c.fix).toBe('Set ANTHROPIC_BASE_URL in your shell or ~/.mnemosine/.env if you need them, and remove them from ./.env');
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('FAILS when the default requires a missing key, and suggests a viable alternative', async () => {
    mockDb();
    delete process.env.SOME_KEY;
    fs.writeFileSync(path.join(tmpDir, 'mnemosine.config.json'), JSON.stringify({
      default_provider: 'remoto',
      providers: {
        remoto: { type: 'openai-compatible', model: 'm', base_url: 'http://x/v1', api_key_env: 'SOME_KEY' },
        localito: { type: 'openai-compatible', model: 'm2', base_url: 'http://y/v1' },
      },
    }));
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Model provider');
    expect(c.level).toBe('fail');
    expect(c.detail).toMatch(/SOME_KEY/);
    expect(c.fix).toMatch(/^Set SOME_KEY in your shell or ~\/\.mnemosine\/\.env, or use --provider \S+$/);
  });

  it('the fix of a missing key names where to get it', async () => {
    mockDb();
    delete process.env.OPENAI_API_KEY;
    config({ default_provider: 'openai' });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Model provider');
    expect(c.level).toBe('fail');
    expect(c.fix).toMatch(/^Set OPENAI_API_KEY in your shell or ~\/\.mnemosine\/\.env \(get it at https:\/\/platform\.openai\.com\/api-keys\)/);
  });

  // MNE-001-448 (#644 P8): NVIDIA's hosted catalog is a trial that records what it receives.
  it('warns while the default is on NVIDIA\'s hosted trial', async () => {
    mockDb();
    process.env.NVIDIA_API_KEY = 'clave-falsa-de-prueba';
    config({ default_provider: 'nvidia' });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Model provider');
    expect(c.level).toBe('warn');
    expect(c.detail).toMatch(/^nvidia · .*NVIDIA's hosted trial \(integrate\.api\.nvidia\.com\), which records what it receives/);
    expect(c.fix).toMatch(/another provider/);
  });

  it('warns while a link of the default\'s chain is on it, which a failover never enters', async () => {
    mockDb();
    process.env.SOME_KEY = 'clave-falsa-de-prueba';
    config({
      default_provider: 'remoto',
      providers: { remoto: { type: 'openai-compatible', model: 'm', base_url: 'https://x.example.test/v1', api_key_env: 'SOME_KEY', failover: ['nvidia'] } },
    });
    approveProjectProfile('remoto', tmpDir);
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Model provider');
    expect(c.level).toBe('warn');
    expect(c.detail).toMatch(/the failover chain names nvidia, on NVIDIA's hosted trial .*a failover never moves into it/);
  });

  it('a failure stays a failure: the trial warning never softens it', async () => {
    mockDb();
    delete process.env.NVIDIA_API_KEY;
    config({ default_provider: 'nvidia' });
    expect(find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Model provider').level).toBe('fail');
  });
});

describe('runDoctor — encryption key', () => {
  it('FAILS with the example key (zeros)', async () => {
    mockDb();
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Encryption key');
    expect(c.level).toBe('fail');
    expect(c.detail).toMatch(/EXAMPLE/);
    expect(c.fix).toMatch(/openssl rand -hex 32/);
  });

  it('FAILS with an invalid length', async () => {
    mockDb();
    process.env.ENCRYPTION_KEY = 'abc';
    expect(find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Encryption key').level).toBe('fail');
  });

  it('ok with an own 64-hex key', async () => {
    mockDb();
    expect(find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Encryption key').level).toBe('ok');
  });
});

describe('runDoctor — retired CONTALINK_API_KEY (#357)', () => {
  afterEach(() => {
    delete process.env.CONTALINK_API_KEY;
  });

  it('warns when the retired variable is still set, and names the per-entity way', async () => {
    mockDb();
    process.env.CONTALINK_API_KEY = 'left-over';
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Retired Contalink key');
    expect(c.level).toBe('warn');
    expect(c.detail).toMatch(/retired by #357 and not read/);
    expect(c.fix).toMatch(/mnemosine init --section import/);
    expect(c.detail).not.toMatch(/left-over/);
  });

  it('ok when it is not set', async () => {
    mockDb();
    delete process.env.CONTALINK_API_KEY;
    expect(find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Retired Contalink key').level).toBe('ok');
  });
});

describe('runDoctor — xmllint, the Anexo 24 XSD validator (#608)', () => {
  it('ok with the libxml version it found', () => {
    expect(checkXsdValidator('20914')).toEqual({
      id: 'anexo24-xsd-validator-on-path',
      name: 'xmllint',
      level: 'ok',
      detail: 'libxml version 20914',
    });
  });

  it('warns without it, names what stops being deliverable and how to install it', () => {
    const c = checkXsdValidator(null);
    expect(c.level).toBe('warn');
    expect(c.detail).toMatch(/xmllint is not on the PATH/);
    expect(c.detail).toMatch(
      /`e-accounting catalog generate`, `balance generate`, `voucher generate` and `subledger generate` report nothing as deliverable/
    );
    expect(c.fix).toMatch(/libxml2-utils \(apt, apk\) or libxml2 \(Homebrew\)/);
  });

  it('the report carries it even without a database, read from the real PATH', async () => {
    mockQuery.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'xmllint').detail).toMatch(
      /^libxml version \d+$/
    );
    const keep = process.env.PATH;
    process.env.PATH = '/mne-001-666-no-such-directory';
    try {
      expect(find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'xmllint').level).toBe('warn');
    } finally {
      process.env.PATH = keep;
    }
  });
});

// ============================================================
// G3 · EL ROL QUE SÓLO MIRA
//
// El rol no cabe en una migración —el migrador no tiene CREATEROLE, y es a
// propósito desde S3— así que lo crea el operador con scripts/rol-auditor.sql
// y `doctor` mira si está y con qué permisos. Los tres niveles no son grados
// de la misma cosa y por eso hay una prueba por cada uno.
// ============================================================
const AUDITOR_SANO = [{
  rolcanlogin: false, rolbypassrls: false, rolsuper: false, rolcreaterole: false,
}];

describe('runDoctor — rol de auditor', () => {
  it('warn cuando no existe: no es una avería, es una capacidad que falta', async () => {
    mockDb();
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Auditor role');
    expect(c.level).toBe('warn');
    expect(c.detail).toMatch(/WRITE credentials/);
    expect(c.fix).toMatch(/rol-auditor\.sql/);
  });

  it('ok cuando está, es NOLOGIN y no salta la RLS', async () => {
    mockDb({ auditor: AUDITOR_SANO, auditorCobertura: [{ legibles: '57', totales: '57' }] });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Auditor role');
    expect(c.level).toBe('ok');
    expect(c.detail).toMatch(/57 isolated tables/);
  });

  it('ok nombrando lo que lee sin aislamiento: la lista es lo que hace que se note si crece', async () => {
    mockDb({
      auditor: AUDITOR_SANO,
      auditorCobertura: [{ legibles: '57', totales: '57' }],
      auditorSinFiltro: [
        { relname: 'exchange_rates', es_vista: false },
        { relname: 'tax_tables', es_vista: false },
      ],
    });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Auditor role');
    expect(c.level).toBe('ok');
    expect(c.detail).toMatch(/exchange_rates, tax_tables/);
    expect(c.detail).toMatch(/global reference/);
  });

  it('fail si lee una vista materializada: la RLS no la filtra y la refresca un BYPASSRLS', async () => {
    // `GRANT SELECT ON ALL TABLES` las alcanza y una vista materializada no
    // está sujeta a políticas: sus filas ya están escritas, y las escribe
    // `mnemosine_refresher`, que ignora la RLS a propósito. Es la fuga cara
    // del rol, y no la delataba nada.
    mockDb({
      auditor: AUDITOR_SANO,
      auditorSinFiltro: [{ relname: 'mv_trial_balance', es_vista: true }],
    });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Auditor role');
    expect(c.level).toBe('fail');
    expect(c.detail).toMatch(/mv_trial_balance/);
    expect(c.detail).toMatch(/ALL tenants/);
  });

  it('fail con BYPASSRLS: es PEOR que no tenerlo — un solo-lectura que atraviesa el aislamiento', async () => {
    mockDb({
      auditor: [{ rolcanlogin: false, rolbypassrls: true, rolsuper: false, rolcreaterole: false }],
    });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Auditor role');
    expect(c.level).toBe('fail');
    expect(c.detail).toMatch(/ALL tenants/);
  });

  it('fail si tiene escritura sobre cualquier tabla: deja de ser lo que su nombre dice', async () => {
    mockDb({
      auditor: AUDITOR_SANO,
      auditorEscribe: [{ tabla: 'journal_entries', privilegio: 'INSERT' }],
    });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Auditor role');
    expect(c.level).toBe('fail');
    expect(c.detail).toMatch(/journal_entries:INSERT/);
  });

  it('warn con LOGIN: los libros siguen a salvo, lo que se pierde es el «quién»', async () => {
    mockDb({
      auditor: [{ rolcanlogin: true, rolbypassrls: false, rolsuper: false, rolcreaterole: false }],
    });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Auditor role');
    expect(c.level).toBe('warn');
    expect(c.detail).toMatch(/NAMED/);
  });

  it('warn cuando faltan GRANT: una tabla nueva nace invisible para el auditor', async () => {
    // La cuenta va sobre las tablas CON política, que son exactamente las que
    // le tocan: 57 aisladas, lee 50, faltan siete. Antes se contaban todas y
    // se restaban «tres» a mano —users, sessions, tenants—, y ese tres se
    // quedó corto en cuanto el guion tuvo que negar la cuarta.
    mockDb({ auditor: AUDITOR_SANO, auditorCobertura: [{ legibles: '50', totales: '57' }] });
    const c = find(await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir }), 'Auditor role');
    expect(c.level).toBe('warn');
    expect(c.detail).toMatch(/7 tables were created/);
  });
});

describe('runDoctor — aggregated severity', () => {
  it('worst = fail if there is any failure', async () => {
    mockDb();
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    expect((await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir })).worst).toBe('fail');
  });

  it('worst = warn when there are only warnings', async () => {
    // El rol de auditor va SANO a propósito: sin él este caso pasaría por su
    // warn y no por el que la prueba nombra.
    mockDb({
      migrations: [{ filename: '001_a.sql' }],
      roles: [{ current_user: 'victor', is_super: true, bypass: false, rls_tables: '57' }],
      auditor: [{ rolcanlogin: false, rolbypassrls: false, rolsuper: false, rolcreaterole: false }],
    });
    fs.writeFileSync(path.join(tmpDir, '001_a.sql'), '');
    fs.writeFileSync(path.join(tmpDir, 'mnemosine.config.json'), JSON.stringify({
      default_provider: 'local', providers: { local: { type: 'openai-compatible', model: 'm', base_url: 'http://x/v1' } },
    }));
    expect((await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir })).worst).toBe('warn');
  });

  it('every check with a problem carries an actionable fix', async () => {
    mockDb({ roles: [{ current_user: 'victor', is_super: true, bypass: false, rls_tables: '57' }] });
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    const r = await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir });
    for (const c of r.checks.filter((x) => x.level !== 'ok')) {
      expect(c.fix, `"${c.name}" does not say how to fix it`).toBeTruthy();
    }
  });
});

// ============================================================
// THE IDENTITY OF A CHECK, WHICH IS NOT ITS LABEL (#153, decision 3)
//
// `name` is prose: some checks are labelled in Spanish, all of them are headed
// for the i18n catalogue, and the day they get translated anyone grouping by
// the label breaks. That is the SAME defect #253 closed one floor up, in the
// key of the reports — so these tests are written before the catalogue lands
// rather than after it.
//
// The five look at different things: that the id exists, that no two are
// alike, that it survives into the JSON, and — the one that actually bites —
// that it is not the label run through a slugify, because that would tie the
// identity back to the prose all over again.
// ============================================================

/** The label lowercased and hyphenated: what a slugify would produce. */
function slug(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Every identity this module can emit, without touching the database. */
const EVERY_IDENTITY: CheckIdentity[] = [
  ...Object.values(CHECK_IDENTITIES),
  ...LOOKUP_TABLES.map((t) => ({ id: t.id, name: t.label })),
];

describe('the identity of every check', () => {
  it('every CheckResult in the report carries a non-empty id', async () => {
    mockDb();
    const r = await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir });
    // The whole report, not a sample: with a healthy database all of them run.
    expect(r.checks.length).toBeGreaterThanOrEqual(EVERY_IDENTITY.length);
    for (const c of r.checks) {
      expect(c.id, `"${c.name}" came out without an id`).toBeTruthy();
      expect(c.id, `"${c.name}" has an id that is not English kebab-case`).toMatch(
        /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/
      );
      expect(c.name, `${c.id} came out without a label: the name is NOT retired`).toBeTruthy();
    }
  });

  it('no two ids are alike, and it is checked rather than eyeballed', async () => {
    mockDb();
    const r = await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir });
    const seen = new Map<string, string>();
    for (const c of r.checks) {
      const earlier = seen.get(c.id);
      expect(earlier, `"${c.name}" and "${earlier}" share the id ${c.id}`).toBeUndefined();
      seen.set(c.id, c.name);
    }
    // And over the whole registry too, which includes the branches this
    // particular report never walked.
    const ids = EVERY_IDENTITY.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('doctor --json publishes the id NEXT TO the name', async () => {
    mockDb();
    const report = await runDoctor({ ...shared, migrationsDir: tmpDir, cwd: tmpDir });
    // This is literally what `mnemosine doctor --json` prints:
    // JSON.stringify(report). If anyone starts picking fields there, or the id
    // leaves the type, this test goes red.
    const published = JSON.parse(JSON.stringify(report)) as DoctorReport;
    for (const c of published.checks) {
      expect(Object.keys(c)).toEqual(expect.arrayContaining(['id', 'name']));
    }
  });

  // ============================================================
  // THE TEST THAT BITES: THE ID IS NOT THE NAME WITH HYPHENS
  //
  // Measured over today's 24: NOT ONE equals the slug of its label. Five share
  // no word at all with it, and they are the five where naming what is
  // MEASURED gives something different from naming what the check says:
  //
  //   Tenant isolation              -> rls-enforced-on-connection
  //   Ledger integrity              -> balances-match-posted-lines
  //   Segregation of duties (...)   -> conflicting-permissions
  //   Memory conflicts              -> contradicting-precedents
  //   Memory in the prompt          -> precedents-outside-digest
  //
  // The other nineteen share some word — "encryption-key" sits on both sides —
  // and that is not derivation: it is the label already naming half of it
  // correctly. What none of them does is BE the slug.
  // ============================================================
  it('no id is its label lowercased and hyphenated', () => {
    for (const c of EVERY_IDENTITY) {
      expect(c.id, `the id of "${c.name}" is its slug: the identity hangs off the prose again`)
        .not.toBe(slug(c.name));
    }
  });

  it('the five checks renamed outright share no word with their label', () => {
    const RENAMED_OUTRIGHT = [
      'rls-enforced-on-connection',
      'balances-match-posted-lines',
      'conflicting-permissions',
      'contradicting-precedents',
      'precedents-outside-digest',
    ];
    for (const id of RENAMED_OUTRIGHT) {
      const c = EVERY_IDENTITY.find((x) => x.id === id);
      expect(c, `${id} vanished from the registry`).toBeDefined();
      const words = new Set(slug(c!.name).split('-'));
      for (const word of id.split('-')) {
        expect(words.has(word), `${id} reuses "${word}" from the label "${c!.name}"`).toBe(false);
      }
    }
  });
});

describe('checkAccountRoles', () => {
  it('falla y da el comando cuando una entidad no tiene roles sembrados', async () => {
    mockQuery.mockResolvedValue({
      rows: [
        { entidad: 'e1', nombre: 'Nueva SA', mapeados: '0', total: '0' },
        { entidad: 'e2', nombre: 'Otra SA', mapeados: '31', total: '31' },
      ],
    });
    const r = await checkAccountRoles();
    expect(r.level).toBe('fail');
    expect(r.detail).toContain('Nueva SA');
    expect(r.fix).toBe('mnemosine init --section identity');
  });

  it('reporta el total mapeado cuando todas están sembradas', async () => {
    mockQuery.mockResolvedValue({
      rows: [{ entidad: 'e1', nombre: 'Demo', mapeados: '31', total: '31' }],
    });
    const r = await checkAccountRoles();
    expect(r.level).toBe('ok');
    expect(r.detail).toContain('31');
  });

  it('no se queja si no hay entidades activas', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    expect((await checkAccountRoles()).level).toBe('ok');
  });

  // ============================================================
  // A QUIÉN SE LE EXIGEN LOS CUATRO ROLES DE IVA (J0.1)
  //
  // Esta revisión preguntaba por `incorporation_country` comparado a secas
  // contra MX, sin mirar la norma, mientras `entity-accounting` decide qué
  // sembrar con el conmutador completo. Las dos preguntas no coincidían, y el
  // hueco era el peor posible: a la filial constituida fuera con libros en
  // NIF el sembrador SÍ le crea los cuatro roles, y el doctor NUNCA los
  // comprobaba. El diagnóstico no revisaba lo que la propia máquina había
  // construido.
  // ============================================================

  /** Primera consulta: el censo de roles por entidad. Segunda: los cuatro de IVA. */
  function dosConsultas(censo: unknown[], faltantes: unknown[]) {
    mockQuery.mockImplementation((sql?: unknown) => {
      const q = typeof sql === 'string' ? sql : '';
      return Promise.resolve({ rows: q.includes('unnest') ? faltantes : censo });
    });
  }

  it('pregunta por la jurisdicción con el predicado del conmutador, no con una copia', async () => {
    dosConsultas([{ entidad: 'e1', nombre: 'Demo', mapeados: '31', total: '31' }], []);
    await checkAccountRoles();
    const sqls = mockQuery.mock.calls.map((c) => String(c[0]));
    const ivaSql = sqls.find((q) => q.includes('unnest'));
    expect(ivaSql).toBeDefined();
    expect(ivaSql).toContain(sqlKeepsMexicanBooks('e'));
    // La comparación en crudo que este archivo tenía ya no está. Si vuelve,
    // el doctor deja otra vez de revisar la entidad que el sembrador sembró.
    expect(ivaSql).not.toMatch(/incorporation_country\s*=\s*'MX'/);
  });

  /**
   * `e.is_active` NO viaja en el predicado de jurisdicción y tiene que
   * sobrevivir aparte: una entidad dada de baja no es una entidad mal
   * configurada, y el conmutador no sabe de altas y bajas. Se fija porque es
   * justo la clase de filtro que se pierde al sustituir un WHERE.
   */
  it('conserva el filtro de entidad activa, que el conmutador de jurisdicción no sabe', async () => {
    dosConsultas([{ entidad: 'e1', nombre: 'Demo', mapeados: '31', total: '31' }], []);
    await checkAccountRoles();
    const ivaSql = mockQuery.mock.calls.map((c) => String(c[0])).find((q) => q.includes('unnest'));
    expect(ivaSql).toContain('e.is_active = true');
  });

  it('reporta con nombre y rol la entidad mexicana a la que le faltan roles de IVA', async () => {
    dosConsultas(
      [{ entidad: 'e1', nombre: 'Demo Corp MX', mapeados: '29', total: '29' }],
      [{ nombre: 'Demo Corp MX', faltantes: 'iva_pendiente_acreditar, iva_trasladado_no_cobrado' }]
    );
    const r = await checkAccountRoles();
    expect(r.level).toBe('fail');
    expect(r.detail).toContain('Demo Corp MX');
    expect(r.detail).toContain('iva_pendiente_acreditar');
  });
});

// ============================================================
// Lookup tables with a reader and no writer are the worst failure mode in
// the system: the capability looks present, and the first real use dies
// deep inside a posting routine. doctor should say so BEFORE that happens
// — but only for an entity that actually uses the capability, or people
// learn to ignore it.
// ============================================================

describe('checkLookupTables', () => {
  it('says nothing is wrong when no entity uses the capability', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const results = await checkLookupTables();
    expect(results).toHaveLength(LOOKUP_TABLES.length);
    for (const r of results) {
      expect(r.level).toBe('ok');
      expect(r.detail).toMatch(/no entity uses this capability yet/);
    }
  });

  it('fails when an entity that runs payroll has no GL mapping, and names the consequence', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (/payroll_account_mapping/.test(sql)) {
        return { rows: [{ nombre: 'Cliente SA', n: '0' }] };
      }
      return { rows: [] };
    });
    const payroll = (await checkLookupTables()).find((r) => r.name === 'Payroll GL mapping')!;
    expect(payroll.level).toBe('fail');
    expect(payroll.detail).toMatch(/Cliente SA/);
    expect(payroll.detail).toMatch(/a pay run cannot post/);
    expect(payroll.fix).toMatch(/seedPayrollAccountMapping/);
  });

  it('only warns for the SAT code map, because inference degrades rather than breaks', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (/sat_code_mappings/.test(sql)) return { rows: [{ nombre: 'Demo Corp MX', n: '0' }] };
      return { rows: [] };
    });
    const sat = (await checkLookupTables()).find((r) => r.name === 'SAT product-code mapping')!;
    expect(sat.level).toBe('warn');
    expect(sat.detail).toMatch(/still works/);
  });

  it('reports the row count when the tables are populated', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (/payroll_account_mapping/.test(sql)) return { rows: [{ nombre: 'Cliente SA', n: '8' }] };
      return { rows: [] };
    });
    const payroll = (await checkLookupTables()).find((r) => r.name === 'Payroll GL mapping')!;
    expect(payroll.level).toBe('ok');
    expect(payroll.detail).toMatch(/8 row\(s\) across 1 entity/);
  });

  it('catches a PARTIALLY mapped table and names the missing bucket', async () => {
    // The harder failure: rows exist, so a row-count check says "ok", and the
    // pay run dies on the one bucket nobody mapped. This is what happens on an
    // onboarded chart, where the bank account is the firm's own choice.
    mockQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (/unnest/.test(sql) && /payroll_account_mapping/.test(sql)) {
        void params;
        return { rows: [{ nombre: 'Nueva Empresa SA', faltantes: 'cash_payroll' }] };
      }
      if (/payroll_account_mapping/.test(sql)) return { rows: [{ nombre: 'Nueva Empresa SA', n: '6' }] };
      return { rows: [] };
    });
    const payroll = (await checkLookupTables()).find((r) => r.name === 'Payroll GL mapping')!;
    expect(payroll.level).toBe('fail');
    expect(payroll.detail).toMatch(/cash_payroll/);
    expect(payroll.detail).toMatch(/Nueva Empresa SA/);
  });

  it('passes when every required bucket is mapped', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (/unnest/.test(sql)) return { rows: [{ nombre: 'Cliente SA', faltantes: null }] };
      if (/payroll_account_mapping/.test(sql)) return { rows: [{ nombre: 'Cliente SA', n: '8' }] };
      return { rows: [] };
    });
    const payroll = (await checkLookupTables()).find((r) => r.name === 'Payroll GL mapping')!;
    expect(payroll.level).toBe('ok');
  });

  it('gates each table on the capability actually being in use', () => {
    // Without appliesWhen, every entity without employees would be reported
    // as broken payroll — noise that teaches people to skip doctor.
    for (const spec of LOOKUP_TABLES) {
      expect(spec.appliesWhen, `${spec.table} must state when it applies`).toBeDefined();
      expect(spec.breaks.length).toBeGreaterThan(20);
      expect(spec.fix.length).toBeGreaterThan(5);
    }
  });
});

describe('checkOrphanedCapability', () => {
  // The scan of THIS repository reads src/, scripts/ and tests/ whole. It was
  // paid in this file's beforeAll under a hook ceiling raised from 30 s to
  // 90 s by growth: ~16 s alone, because it ran two regexes per export over
  // every file. #293 made that count a single pass (~1.5 s) and moved the
  // call to the unit globalSetup, where no test ceiling is charged for it.
  // The tmpDir cases stay local on purpose: each needs its own fresh tree,
  // and there the scan is cheap because there is nothing to read.
  const repo = sharedOrphanedCapability();

  it('says so when there is no source tree instead of passing on nothing', () => {
    // A packaged install runs from dist/. A green tick that checked nothing is
    // the failure mode this whole check exists to remove.
    const r = checkOrphanedCapability({ cwd: tmpDir });
    expect(r.level).toBe('ok');
    expect(r.detail).toMatch(/source/i);
  });

  it('reports the repository it is run from, with its denominators', () => {
    expect(repo.name).toBe('Orphaned capability');
    expect(repo.detail).toMatch(/of \d+ tables and \d+ exports/);
  });

  it('never fails the run, and that is structural rather than pending', () => {
    // La gravedad de un huérfano depende de si ESTA instalación usa la
    // capacidad, y esto lee src/, no la base. Lo que merece 'fail' se gradúa a
    // LOOKUP_TABLES, donde appliesWhen sí puede preguntarlo.
    expect(repo.level).not.toBe('fail');
  });

  it('ordena por consecuencia: primero lo que puede falsear una cifra', () => {
    // SOBRE UN ÁRBOL SINTÉTICO, y no sobre este repositorio, por lo mismo que
    // orphan-scan.spec.ts: la versión anterior exigía que ESTE código tuviera
    // en todo momento al menos un huérfano de los que falsean una cifra, y el
    // único que había era `paycheck_taxes` —la tabla que la nómina calculaba y
    // no escribía—. Al aparecer su escritor (F08a) la prueba se puso roja por
    // haberse ARREGLADO el defecto que vigilaba. El orden es lo que se quiere
    // probar, y el orden se prueba con un caso, no con el estado del árbol.
    const escribir = (rel: string, contenido: string): void => {
      const f = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, contenido);
    };
    escribir('src/database/migrations/001.sql', 'CREATE TABLE paycheck_taxes (id uuid);');
    escribir('src/api/forms.ts', "const q = 'SELECT * FROM paycheck_taxes WHERE paycheck_id = $1';");
    escribir('src/util.ts', 'export function nadieLaLlama() { return 1; }');

    const detalle = checkOrphanedCapability({ cwd: tmpDir }).detail;
    const cifra = detalle.indexOf('figure');
    const muerto = detalle.indexOf('unreferenced');
    expect(cifra).toBeGreaterThanOrEqual(0);
    expect(muerto).toBeGreaterThan(cifra);
  });

  it('cuenta el peso muerto en vez de enumerarlo', () => {
    // Dieciocho nombres detrás de los dos que importan es lo que hace que se
    // deje de leer el renglón.
    //
    // SOBRE UN ÁRBOL SINTÉTICO, por la misma razón que su vecina de arriba y
    // con la misma historia: esta versión leía `repo.detail` y exigía que ESTE
    // repositorio tuviera en todo momento algún export sin referenciar. Al
    // retirarse los veintiuno que había, la prueba se puso roja por haberse
    // LIMPIADO lo que vigilaba. Lo que se quiere probar es que el informe
    // CUENTA en vez de enumerar, y eso se prueba con un caso.
    const write = (rel: string, body: string): void => {
      const f = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, body);
    };
    write('src/database/migrations/001.sql', 'CREATE TABLE t (id uuid);');
    for (let i = 0; i < 18; i++) {
      write(`src/dead${i}.ts`, `export function nadieLaLlama${i}() { return ${i}; }`);
    }

    const detail = checkOrphanedCapability({ cwd: tmpDir }).detail;
    expect(detail).toMatch(/18 unreferenced export\(s\)/);
    // Contar es lo contrario de enumerar: ni uno de los dieciocho se nombra.
    expect(detail).not.toContain('nadieLaLlama0');
  });

  it('no repite lo que checkLookupTables ya vigila con nivel propio', () => {
    // employer_tax_liabilities se graduó allí: decirlo dos veces con dos
    // niveles distintos enseña a leer el más suave.
    const detalle = repo.detail;
    for (const spec of LOOKUP_TABLES) expect(detalle).not.toContain(spec.table);
  });

  it('clasifica por la FORMA del daño, no por el tipo de objeto', () => {
    expect(claseDe({ kind: 'tabla', name: 'paycheck_taxes', where: 'x', consequence: 'y' })).toBe('numero-falso');
    expect(claseDe({ kind: 'tabla', name: 'garnishments', where: 'x', consequence: 'y' })).toBe('sin-puerta');
    expect(claseDe({ kind: 'funcion', name: 'getCachedAccounts', where: 'x', consequence: 'y' })).toBe('peso-muerto');
  });

  it('offers a fix that names the two ways out', () => {
    expect(repo.fix).toMatch(/delete/i);
  });
});

describe('employer_tax_liabilities, graduada a LOOKUP_TABLES', () => {
  it('está gated en que la entidad tenga empleados en EE.UU.', () => {
    // Sin appliesWhen pondría en rojo a todo despacho mexicano, que es
    // exactamente lo que enseña a ignorar doctor.
    const spec = LOOKUP_TABLES.find((t) => t.table === 'employer_tax_liabilities')!;
    expect(spec.appliesWhen?.table).toBe('employees');
    expect(spec.appliesWhen?.where).toContain("country_code = 'US'");
  });

  it('es la única que llega a fail junto al mapeo de nómina, y dice por qué', () => {
    const spec = LOOKUP_TABLES.find((t) => t.table === 'employer_tax_liabilities')!;
    expect(spec.level).toBe('fail');
    // Lo que la distingue de las demás huérfanas: la forma se PRESENTA.
    expect(spec.breaks).toMatch(/940|941/);
    expect(spec.breaks).toMatch(/ZERO|zero/);
  });
});

describe('checkExtractosCompletos', () => {
  it('acusa el catálogo sin reparar y dice a cuántos inquilinos miró', async () => {
    mockDb({ formaBanco: [{ unico: true, ciego: true }], inquilinos: [{ id: 't1' }, { id: 't2' }] });
    const c = await checkExtractosCompletos();
    expect(c.level).toBe('fail');
    expect(c.detail).toMatch(/content index is UNIQUE/);
    expect(c.detail).toMatch(/fingerprint can be forged/);
    expect(c.detail).toMatch(/2 tenants checked/);
  });

  it('con el catálogo reparado, nombra los extractos cortos de CADA inquilino', async () => {
    mockDb({
      inquilinos: [{ id: 't1' }, { id: 't2' }],
      extractos: [{ file_name: 'bbva.csv', period_start: '2026-07-01', declaradas: '4', presentes: '3' }],
    });
    const c = await checkExtractosCompletos();
    // ESTA ES LA ASERCIÓN DE WIT-02, y la que el chequeo anterior no pasaba:
    // el recuento se hace DENTRO del contexto de cada inquilino. Sin él, bajo
    // RLS la consulta no falla, devuelve cero filas — y el diagnóstico daba
    // «ok» sobre una instalación con extractos incompletos.
    const vistos = mockWithTenant.mock.calls.map((llamada) => String(llamada[0]));
    expect(vistos).toEqual(['t1', 't2']);
    // Dos inquilinos, una fila corta cada uno: el recuento NO se queda en el primero.
    expect(c.level).toBe('warn');
    // No dice «faltan»: el recuento no distingue una línea perdida de una que
    // `insertarLineas` descartó porque su id nativo ya estaba en la cuenta —el
    // trimestral que contiene al mensual—, y ésa cuelga de otro extracto. Lo
    // que sí se afirma es la CIFRA, que es lo que WIT-02 vino a arreglar.
    expect(c.detail).toMatch(/2 lines declared and not present/);
    expect(c.fix).not.toMatch(/\bdrop\b|\bdelete\b|soltar|borrar/i);
    expect(c.detail).toMatch(/bbva\.csv/);
  });

  it('un inquilino que no se pudo mirar baja el veredicto: el cero por filtrado NO es salud', async () => {
    // ES EL HALLAZGO WIT-02. Antes, este chequeo preguntaba una sola vez y sin
    // contexto de inquilino: bajo RLS eso devuelve cero filas SIN error, y el
    // diagnóstico daba «ok» sobre una instalación con extractos incompletos.
    mockQuery.mockImplementation((sql?: unknown) => {
      const q = typeof sql === 'string' ? sql : '';
      if (q.includes('uq_bank_tx_contenido')) return Promise.resolve({ rows: [{ unico: false, ciego: false }] });
      if (q.includes('FROM tenants')) return Promise.resolve({ rows: [{ id: 't1' }] });
      if (q.includes('bank_statements')) return Promise.reject(new Error('permission denied'));
      return Promise.resolve({ rows: [] });
    });
    const c = await checkExtractosCompletos();
    expect(c.level).toBe('warn');
    expect(c.detail).toMatch(/could not be checked/);
    expect(c.detail).not.toMatch(/no statement has fewer/);
  });

  it('sin nada que reprochar, el verde dice cuánto miró', async () => {
    mockDb({ inquilinos: [{ id: 't1' }] });
    const c = await checkExtractosCompletos();
    expect(c.level).toBe('ok');
    expect(c.detail).toMatch(/1 tenant checked/);
  });
});
