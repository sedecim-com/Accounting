import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pg from 'pg';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { APP_ROLE, asTheApp, poolAsTheApp } from './helpers/as-the-app.js';
import { useThrowawayBackupKey } from '../helpers/backup-key.js';
import { closeDatabase, query } from '../../src/database/connection.js';
import { checkGroupingCodes } from '../../src/ai/doctor-service.js';
import { setAccountMapping } from '../../src/services/accounting/account-service.js';
import { crearRespaldo, restaurarRespaldo, restoreNextSteps } from '../../src/services/backup/backup-service.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { generarCatalogoCuentas } from '../../src/services/sat/anexo24/catalogo-cuentas.js';
import { validateAgainstOfficialXsd } from '../../src/services/sat/anexo24/official-xsd.js';

// ============================================================
// MNE-001-1378 (#1428) · Who loads the SAT's grouping codes, and what it
// leaves alone: a clean installation with the role of the schema's owner, an
// upgrade over accounts that already have a code, a restored backup, a role
// that may not create anything, and a load that fails.
//
// Whole runs of the migrator go to databases of their own, copied from one
// that is migrated once. What needs the program's pool uses the suite's.
// ============================================================

const LIST = 'sat_codigos_agrupadores';
const OWNER = 'mnemosine_owner';
const ADMIN = process.env.TEST_ADMIN_DATABASE_URL || (process.env.MIGRATION_DATABASE_URL as string);
const TAG = randomBytes(4).toString('hex');
const CLEAN = `mnem_1378_clean_${TAG}`;
const COPY = `mnem_1378_copy_${TAG}`;
const RESTORED = `mnem_1378_restored_${TAG}`;
const OPTS = { fecha: '2026-12-24' };

const at = (base: string, role?: string): string => {
  const u = new URL(ADMIN);
  u.pathname = `/${base}`;
  if (role) u.searchParams.set('options', `-c role=${role}`);
  return u.toString();
};

async function rows<T extends pg.QueryResultRow>(url: string, sql: string, values: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query<T>(sql, values)).rows;
  } finally {
    await c.end();
  }
}
const drop = (base: string) => rows(at('postgres'), `DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);

/** `npm run migrate` against one database, as whoever the URL says. */
function migrate(url: string): { code: number | null; out: string } {
  const r = spawnSync('npx', ['tsx', 'src/database/migrate.ts'], {
    encoding: 'utf-8', env: { ...process.env, DATABASE_URL: url, MIGRATION_DATABASE_URL: url },
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

/** How many rows, and the content of every one: a count does not see a row that was changed. */
const PRINT = (table: string, order: string) =>
  `SELECT count(*)::int AS n, md5(coalesce(string_agg(t::text, E'\\n' ORDER BY ${order}), '')) AS md5 FROM ${table} t`;
type Print = { n: number; md5: string };
const listIn = async (base: string): Promise<Print> => (await rows<Print>(at(base), PRINT(LIST, 'codigo, vigente_desde')))[0];

/** A copy of the clean installation, damaged as the case says. */
async function copy(sql?: string): Promise<void> {
  await drop(COPY);
  await rows(at('postgres'), `CREATE DATABASE ${COPY} TEMPLATE ${CLEAN} OWNER ${OWNER}`);
  if (sql) await rows(at(COPY), sql);
}

let first: { code: number | null; out: string };

beforeAll(async () => {
  await rows(at('postgres'), `CREATE DATABASE ${CLEAN} TEMPLATE template0 OWNER ${OWNER}`);
  await rows(at(CLEAN), `GRANT USAGE, CREATE ON SCHEMA public TO ${OWNER}, mnemosine_refresher; GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
  first = migrate(at(CLEAN, OWNER));
}, 300_000);

afterAll(async () => {
  for (const base of [COPY, RESTORED, CLEAN]) await drop(base);
  await closeDatabase();
});

describe('MNE-001-1378 · installing', () => {
  it('ACCEPTANCE: the owner of the schema, who is no superuser, ends a clean installation with the 1,080 codes', async () => {
    expect(first.out).toContain('SAT grouping codes (Anexo 24): 1080 listed, 1080 added now.');
    expect(first.code).toBe(0);
    expect((await listIn(CLEAN)).n).toBe(1080);
  });

  it('a second run adds nothing and changes nothing', async () => {
    const before = await listIn(CLEAN);
    const again = migrate(at(CLEAN, OWNER));
    expect(again.out).toContain('1080 listed, 0 added now.');
    expect(again.code).toBe(0);
    expect(await listIn(CLEAN)).toEqual(before);
  }, 120_000);

  it('with a part of the list it adds the rest, and leaves a corrected row and one of another year as they are', async () => {
    await copy(`
      DELETE FROM ${LIST} WHERE codigo LIKE '6%' OR codigo = '000';
      UPDATE ${LIST} SET nombre = 'Corrected by hand' WHERE codigo = '102.01';
      INSERT INTO ${LIST} (codigo, nombre, nivel, vigente_desde, vigente_hasta) VALUES ('999.99', 'Of another year', 2, '2020-01-01', '2025-12-31');`);
    const kept = `SELECT codigo, nombre, vigente_desde::text, vigente_hasta::text FROM ${LIST} WHERE codigo IN ('102.01', '999.99') ORDER BY codigo`;
    const before = await rows(at(COPY), kept);
    const missing = 1081 - (await listIn(COPY)).n;
    expect(missing).toBeGreaterThan(0);

    expect(migrate(at(COPY, OWNER)).out).toContain(`1080 listed, ${missing} added now.`);
    expect((await listIn(COPY)).n).toBe(1081);
    expect(await rows(at(COPY), kept)).toEqual(before);
  }, 120_000);

  it('a role that may not create anything loads nothing: the run ends in red', async () => {
    await copy(`DELETE FROM ${LIST}`);
    const r = migrate(at(COPY, APP_ROLE));
    expect(r.code).toBe(1);
    expect(r.out).toContain('Migration failed:');
    expect(r.out).not.toContain('SAT grouping codes');
    expect((await listIn(COPY)).n).toBe(0);
  }, 120_000);

  it('while the command loads the list it holds the lock of the migrations, so no other run can enter', async () => {
    await copy(`
      DELETE FROM ${LIST};
      CREATE FUNCTION wait() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(1378); RETURN NULL; END $$;
      CREATE TRIGGER wait BEFORE INSERT ON ${LIST} FOR EACH STATEMENT EXECUTE FUNCTION wait();`);
    const other = new pg.Client({ connectionString: at(COPY) });
    await other.connect();
    try {
      await other.query('SELECT pg_advisory_lock(1378)');
      const run = spawn('npx', ['tsx', 'src/database/migrate.ts'], {
        env: { ...process.env, DATABASE_URL: at(COPY, OWNER), MIGRATION_DATABASE_URL: at(COPY, OWNER) }, stdio: 'ignore',
      });
      const ended = new Promise<number | null>((resolve) => run.on('close', resolve));
      const loading = async () =>
        (await other.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 1378 AND NOT granted`)).rowCount === 1;
      while (run.exitCode === null && !(await loading())) await new Promise((r) => setTimeout(r, 50));
      expect((await listIn(COPY)).n).toBe(0);
      expect((await other.query(`SELECT pg_try_advisory_lock(hashtextextended('mnemosine:migrate', 0)) AS ok`)).rows).toEqual([{ ok: false }]);
      await other.query('SELECT pg_advisory_unlock(1378)');
      expect(await ended).toBe(0);
      expect((await listIn(COPY)).n).toBe(1080);
    } finally {
      await other.end();
    }
  }, 120_000);

  it('a load that fails is a red run that says so, and does not say that the isolation policies are missing', async () => {
    await copy(`
      DELETE FROM ${LIST};
      CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no room'; END $$;
      CREATE TRIGGER refuse BEFORE INSERT ON ${LIST} FOR EACH ROW EXECUTE FUNCTION refuse();`);
    const r = migrate(at(COPY, OWNER));
    expect(r.code).toBe(1);
    expect(r.out).toContain('Loading the SAT grouping codes failed:');
    expect(r.out).toContain('Run `npm run migrate` again to load the list.');
    expect(r.out).not.toContain('did not run');
  }, 120_000);
});

describe('MNE-001-1378 · a code that ended, in an installation with its two roles', () => {
  const ENDED = `UPDATE ${LIST} SET vigente_hasta = '2026-06-30' WHERE codigo = '102.01'`;
  const env = () => ({ ...process.env, DATABASE_URL: at(COPY, APP_ROLE), MIGRATION_DATABASE_URL: at(COPY, OWNER) });
  /** `mnemosine doctor`, as the role of the program. */
  function doctor(): { level: string; detail: string; fix?: string } {
    const r = spawnSync('npx', ['tsx', 'src/cli/mnemosine.ts', 'doctor', '--json'], { encoding: 'utf-8', env: env() });
    const { checks } = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))) as { checks: { id: string; level: string; detail: string; fix?: string }[] };
    return checks.find((c) => c.id === 'sat-grouping-codes-loaded') as { level: string; detail: string; fix?: string };
  }
  /** What a person pastes: the whole command, through npm, which connects as the owner of the schema. */
  function paste(command: string): { code: number | null; out: string } {
    const r = spawnSync('bash', ['-c', command], { encoding: 'utf-8', env: env() });
    return { code: r.status, out: r.stdout + r.stderr };
  }
  const commandIn = (fix = '') => fix.slice(fix.indexOf('npm run --silent migrate -- '));

  it.each(['ISO, MDY', 'SQL, DMY'])('ACCEPTANCE: with DateStyle %s doctor gives the command as mnemosine_app, and the migrator does it as mnemosine_owner', async (style) => {
    await copy(`${ENDED}; ALTER DATABASE ${COPY} SET datestyle = ${style}`);
    const { fix } = doctor();
    expect(fix).toMatch(new RegExp(`npm run --silent migrate -- --back-in-force 102\\.01=2026-07-01/\\.\\. --database=${COPY}@\\d+$`));
    const r = paste(commandIn(fix));
    expect(r.out).toContain('102.01: 2026-07-01 – …');
    expect(r.code).toBe(0);
    expect((await listIn(COPY)).n).toBe(1081);
    expect(doctor().level).toBe('ok');
  }, 180_000);

  it('ACCEPTANCE: where the server hides its identifier from both roles there is no command and nothing is written, until both have the grant doctor and the migrator name', async () => {
    await copy(ENDED);
    const right = commandIn(doctor().fix);
    const grant = (role: string) => `GRANT EXECUTE ON FUNCTION pg_control_system() TO ${role}`;
    await rows(at(COPY), 'REVOKE EXECUTE ON FUNCTION pg_control_system() FROM PUBLIC');
    const before = await listIn(COPY);

    const { level, fix } = doctor();
    expect(level).toBe('warn');
    expect(fix).toContain(`${grant(APP_ROLE)}.`);
    expect(fix).not.toMatch(/--back-in-force|--database/);
    // The command that names the database alone, and the right one, copied before.
    expect(paste(right.replace(/@\d+$/, ''))).toMatchObject({ code: 1, out: expect.stringContaining('is not the identity of a database') as string });
    expect(paste(right)).toMatchObject({ code: 1, out: expect.stringContaining(`${grant(OWNER)}.`) as string });

    // With the grant for one of the two, the other still stops it.
    await rows(at(COPY), grant(APP_ROLE));
    expect(commandIn(doctor().fix)).toBe(right);
    expect(paste(right)).toMatchObject({ code: 1, out: expect.stringContaining(`${grant(OWNER)}.`) as string });
    expect(await listIn(COPY)).toEqual(before);

    await rows(at(COPY), grant(OWNER));
    expect(paste(right).code).toBe(0);
    expect((await listIn(COPY)).n).toBe(before.n + 1);
  }, 300_000);
});

describe('MNE-001-1378 · a backup restored into a new database', () => {
  it.each([
    ['of this version brings the list, and the command adds nothing', undefined, 1080],
    ['made before the list was loaded brings none, and the command its last step names loads it', `DELETE FROM ${LIST}`, 0],
  ])('%s', async (_what, damage, brought) => {
    await copy(damage);
    await drop(RESTORED);
    const key = useThrowawayBackupKey();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-1378-'));
    const saved = { url: process.env.DATABASE_URL, backup: process.env.BACKUP_DATABASE_URL };
    process.env.DATABASE_URL = at(COPY);
    process.env.BACKUP_DATABASE_URL = at(COPY);
    try {
      const backup = await crearRespaldo({ destino: path.join(dir, 'backups'), nombre: 'codes' });
      await restaurarRespaldo(backup.archivo, RESTORED);
      // What `backup restore` tells the backup role of the installation page to run next.
      expect(restoreNextSteps(RESTORED, 'mnemosine_backup', false).map((s) => s.run)).toContain('npm run migrate');
      const restored = await listIn(RESTORED);
      expect(restored).toEqual(await listIn(COPY));
      expect(restored.n).toBe(brought);

      const run = migrate(at(RESTORED));
      expect(run.out).toContain(`1080 listed, ${1080 - brought} added now.`);
      expect((await listIn(RESTORED)).n).toBe(1080);
    } finally {
      process.env.DATABASE_URL = saved.url;
      if (saved.backup === undefined) delete process.env.BACKUP_DATABASE_URL;
      else process.env.BACKUP_DATABASE_URL = saved.backup;
      key.restore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);
});

describe('MNE-001-1378 · upgrading a firm whose accounts already have codes', () => {
  let f: Fixture;
  const POLICY = 'agrupador_valor_fuera_de_catalogo';
  apartarCatalogos(LIST);

  const codeOf = async (account: string) =>
    (await query<{ v: string | null }>('SELECT codigo_agrupador_sat AS v FROM accounts WHERE id = $1', [f.cuentas[account]])).rows[0].v;
  const accounts = async () =>
    (await query<Print>(`SELECT count(*)::int AS n, md5(string_agg(a::text, E'\\n' ORDER BY a.id)) AS md5 FROM accounts a WHERE entity_id = $1`, [f.entityId])).rows[0];
  const chart = () =>
    generarCatalogoCuentas({ tenantId: f.tenantId, entityId: f.entityId }, { entityId: f.entityId, anio: 2026, mes: 3, userId: f.userId, dryRun: true });
  /** The accounts the chart of accounts is stopped for. The refusal of the whole file, by the XSD, names none. */
  const stopped = async () => [
    ...new Set((await chart()).hallazgos.filter((h) => h.severidad === 'bloquea' && h.numCta !== undefined).map((h) => h.numCta)),
  ];

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1378 upgrade');
    await seedPolicies({ tenantId: f.tenantId });
    // An account with no code and no figure stays out of the file with a warning, so what stops it is the code.
    await resolvePolicy({ tenantId: f.tenantId }, 'anexo24_cuenta_sin_agrupador', 'omitir_y_avisar', f.userId);
    // Every account has a valid code, but one with a code that is not on the list and one with none.
    await query(`UPDATE accounts SET codigo_agrupador_sat = '102.01' WHERE entity_id = $1`, [f.entityId]);
    await query(`UPDATE accounts SET codigo_agrupador_sat = '199.99' WHERE id = $1`, [f.cuentas['1140']]);
    await query('UPDATE accounts SET codigo_agrupador_sat = NULL WHERE id = $1', [f.cuentas['4100']]);
    await query(`DELETE FROM ${LIST}`);
  });

  it('ACCEPTANCE: the command changes no account, and the Anexo 24 file is stopped for the same accounts as before', async () => {
    expect(await checkGroupingCodes(new Date('2026-12-24T18:00:00Z'))).toMatchObject({ level: 'warn', fix: 'npm run migrate' });
    // The defect: the panel is on refuse, and any code goes in.
    await setAccountMapping(f.cuentas['1120'], 'sat-agrupador', '999.99', f.userId, OPTS);
    await setAccountMapping(f.cuentas['1120'], 'sat-agrupador', '102.01', f.userId, OPTS);
    const before = { accounts: await accounts(), stopped: await stopped() };
    expect(before.stopped).toEqual(['1140']);

    expect(migrate(process.env.MIGRATION_DATABASE_URL as string).code).toBe(0);

    expect(await checkGroupingCodes(new Date('2026-12-24T18:00:00Z'))).toMatchObject({ level: 'ok' });
    expect({ accounts: await accounts(), stopped: await stopped() }).toEqual(before);
    expect([await codeOf('1120'), await codeOf('1140'), await codeOf('4100')]).toEqual(['102.01', '199.99', null]);
  }, 120_000);

  it('with the panel on refuse a code outside the list is refused, and on warn it is saved; a valid one goes in under both', async () => {
    const set = (code: string) => setAccountMapping(f.cuentas['4100'], 'sat-agrupador', code, f.userId, OPTS);
    await resolvePolicy({ tenantId: f.tenantId }, POLICY, 'rechazar', f.userId);
    await expect(set('199.99')).rejects.toThrow(/199\.99/);
    expect(await codeOf('4100')).toBeNull();
    await set('401.01');
    expect(await codeOf('4100')).toBe('401.01');

    await reopenPolicy({ tenantId: f.tenantId }, POLICY, f.userId);
    await resolvePolicy({ tenantId: f.tenantId }, POLICY, 'avisar', f.userId);
    await set('199.99');
    expect(await codeOf('4100')).toBe('199.99');
    // To warn is to save it: the file for the SAT still refuses it.
    expect(await stopped()).toEqual(['1140', '4100']);
    await set('401.01');
  });

  it('with the last code corrected the file is delivered, with no notice of a missing list, and the official XSD accepts it', async () => {
    await setAccountMapping(f.cuentas['1140'], 'sat-agrupador', '105.01', f.userId, OPTS);
    const r = await chart();
    expect(r.hallazgos.filter((h) => h.severidad === 'bloquea')).toEqual([]);
    expect(r.hallazgos.map((h) => h.regla)).not.toContain('CAT-AGRUPADOR-SIN-CATALOGO');
    expect(r.puedeEntregarse).toBe(true);
    expect(validateAgainstOfficialXsd(r.xml as string, 'chart')).toEqual({ valid: true, errors: [] });
  });

  it('every firm reads the same list with the role of the program, which is the one doctor counts with', async () => {
    const other = await crearInquilino('MNE-001-1378 other firm');
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    try {
      const seen = [];
      for (const tenant of [f.tenantId, other.tenantId, null]) {
        seen.push((await asTheApp<Print>(admin, tenant, PRINT(LIST, 'codigo, vigente_desde'))).rows[0]);
      }
      expect(seen[0].n).toBe(1080);
      expect(seen[1]).toEqual(seen[0]);
      expect(seen[2]).toEqual(seen[0]);
    } finally {
      await admin.end();
    }
    const back = await poolAsTheApp();
    try {
      expect(await checkGroupingCodes(new Date('2026-12-24T18:00:00Z'))).toMatchObject({ level: 'ok' });
    } finally {
      await back();
    }
  });
});
