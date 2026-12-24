/**
 * MNE-001-733 (#1369), src/services/backup: what `backup create`, `verify
 * --restore` and `restore` refuse, and what the rehearsed restore found, are
 * keys of the catalogue.
 *
 * Postgres and its two programs are doubles here. What each site prints in
 * Spanish is compared with `tests/fixtures/backup/backup-texts-es.json`,
 * recorded by this same spec on the code before the change.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeEach, vi } from 'vitest';

interface World {
  /** What the database answers, by a fragment of the statement; the first match wins. */
  rows: ReadonlyArray<readonly [fragment: string, rows: ReadonlyArray<Record<string, unknown>>]>;
  /** How pg_dump and pg_restore end. */
  ended: { code: number | string | null; signal: string | null; stdout: string; stderr: string };
}
const world: World = vi.hoisted(() => ({ rows: [], ended: { code: 0, signal: null, stdout: '', stderr: '' } }));

vi.mock('pg', () => {
  const query = (sql: string) => {
    const rows = world.rows.find(([fragment]) => sql.includes(fragment))?.[1] ?? [];
    return Promise.resolve({ rows, rowCount: rows.length });
  };
  const Client = vi.fn(function () {
    return { connect: () => Promise.resolve(), end: () => Promise.resolve(), query };
  });
  return { default: { Client, escapeIdentifier: (s: string) => `"${s}"` } };
});
vi.mock('../../../src/config/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/config/index.js')>();
  return { ...real, config: { ...real.config, database: { ...real.config.database, url: '', migrationUrl: undefined } } };
});
vi.mock('../../../src/database/ci-collation.js', () => ({
  collationOf: vi.fn(() => Promise.resolve({ name: 'en_US.utf8' })),
  createDatabaseSortingAsCi: vi.fn(() => Promise.resolve({ name: 'en_US.utf8' })),
}));
vi.mock('../../../src/services/backup/pg-archive.js', () => ({
  dumpSealed: vi.fn((_args: unknown, _env: unknown, opts: { refusal: (e: World['ended']) => Error }) =>
    Promise.reject(opts.refusal(world.ended))
  ),
  PgArchive: {
    open: vi.fn((file: string) =>
      Promise.resolve({ file, sealed: true, restore: () => Promise.resolve(world.ended), close: () => Promise.resolve() })
    ),
  },
}));

import {
  crearRespaldo,
  puedeRespaldar,
  restaurarRespaldo,
  verificarRespaldo,
} from '../../../src/services/backup/backup-service.js';
import { useThrowawayBackupKey } from '../../helpers/backup-key.js';
import { refusal, said, textsByKey, type Said, type Site } from '../../helpers/texts-by-key.js';

const DIR = mkdtempSync(path.join(tmpdir(), 'backup-texts-'));
const DUMP = path.join(DIR, 'books.dump');
writeFileSync(DUMP, 'a dump');
const key = useThrowawayBackupKey();
afterAll(() => {
  rmSync(DIR, { recursive: true, force: true });
  key.restore();
  vi.unstubAllEnvs();
});

const ENTITY = ['FROM legal_entities', [{ id: 'ent-1', name: 'Acme' }]] as const;
const BACKUP_ROLE = ['current_user AS rol', [{ rol: 'backup_role', superusuario: false, salta: true }]] as const;
const RESTORER = ['rolname AS name', [{ name: 'backup_role', bootstrap: false }]] as const;
const ENDED: World['ended'] = { code: 0, signal: null, stdout: '', stderr: '' };

/** What a database has (MNE-001-975): these doubles have nothing in it. */
const EMPTY = ['FROM pg_constraint', [{ tables: 0, policies: 0, keys: 0, checks: 0, triggers: 0 }]] as const;

function backups(rows: World['rows'], ended: Partial<World['ended']> = {}, url = 'postgres://backup_role@db/books'): void {
  world.rows = [...rows, EMPTY];
  world.ended = { ...ENDED, ...ended };
  vi.stubEnv('BACKUP_DATABASE_URL', url);
  vi.stubEnv('DATABASE_URL', '');
}
beforeEach(() => backups([BACKUP_ROLE]));

/** The folder of this run is not part of what the site says. */
const placed = async (what: Promise<Said>): Promise<Said> => {
  const { en, es } = await what;
  return { en: en.replaceAll(DIR, '/backups'), es: es.replaceAll(DIR, '/backups') };
};
const invalid = (act: () => unknown): Promise<Said> => placed(refusal(act, 'VALIDATION_ERROR', 422));
const create = (ended: Partial<World['ended']>, rows: World['rows'] = [BACKUP_ROLE]) => {
  backups(rows, ended);
  return invalid(() => crearRespaldo({ destino: DIR }));
};
const verify = async (ended: Partial<World['ended']>, rows: World['rows'] = [ENTITY]) => {
  backups(rows, ended);
  return verificarRespaldo(DUMP);
};
const restore = (rows: World['rows'], ended: Partial<World['ended']> = {}) => {
  backups(rows, ended);
  return invalid(() => restaurarRespaldo(DUMP, 'restored_db'));
};

const OFF_ENTRY = ['HAVING COALESCE(SUM(jel.debit_amount)', [{ entry_number: 'PD-1', debitos: '100.0000', creditos: '90.0000' }]] as const;
const OFF_BALANCE = ['FROM account_balances ab', [
  { code: '1120', periodo: '0f9f3a52-0000-4000-8000-000000000000', guardado: '10.0000', real: '12.0000' },
]] as const;

const SITES: readonly Site[] = [
  ['no database to back up', () => {
    vi.stubEnv('BACKUP_DATABASE_URL', '');
    return invalid(() => crearRespaldo({ destino: DIR }));
  }],
  ['no URL names a database', () => {
    backups([], {}, 'postgres://backup_role@db');
    return invalid(() => crearRespaldo({ destino: DIR }));
  }],
  ['a role nobody can read', async () => {
    backups([]);
    return said((await puedeRespaldar('postgres://nobody@db/books')).motivo);
  }],
  ['a superuser', async () => {
    backups([['current_user AS rol', [{ rol: 'postgres', superusuario: true, salta: true }]]]);
    return said((await puedeRespaldar('postgres://postgres@db/books')).motivo);
  }],
  ['a role the policies limit', () => create({}, [['current_user AS rol', [{ rol: 'app', superusuario: false, salta: false }]]])],
  ['pg_dump is not installed', () => create({ code: 'ENOENT' })],
  ['pg_dump says why it failed', () => create({ code: 1, stderr: 'connection lost\n' })],
  ['pg_dump dies by a signal', () => create({ code: null, signal: 'SIGKILL' })],
  ['pg_dump ends without a word', () => create({ code: 3 })],
  ['pg_dump ends without a word or a code', () => create({ code: null })],
  ['verify, no such file', () => invalid(() => verificarRespaldo(path.join(DIR, 'missing.dump')))],
  ['verify, restored and reviewed', async () => said((await verify({})).detalle)],
  ['verify, pg_restore died by a signal', async () => said((await verify({ code: null, signal: 'SIGKILL' })).detalle)],
  ['verify, an entry off balance', async () => said((await verify({}, [OFF_ENTRY, ENTITY])).hallazgos[0].detalle)],
  ['verify, a balance the lines deny', async () => said((await verify({}, [OFF_BALANCE, ENTITY])).hallazgos[0].detalle)],
  ['restore, no such file', () => invalid(() => restaurarRespaldo(path.join(DIR, 'missing.dump'), 'restored_db'))],
  ['restore, a name Postgres would quote', () => invalid(() => restaurarRespaldo(DUMP, 'Restored-DB'))],
  ['restore, over a database that exists', () => restore([['FROM pg_database', [{ one: 1 }]]])],
  ['restore, nothing came out', () => restore([RESTORER])],
  ['restore, nothing came out and pg_restore says why', () => restore([RESTORER], { code: 1, stderr: 'not an archive' })],
  ['restore, nothing came out and pg_restore says nothing', () => restore([RESTORER], { code: 2 })],
];

textsByKey('MNE-001-733', '../../fixtures/backup/backup-texts-es.json', SITES);
