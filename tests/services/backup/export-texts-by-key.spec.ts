/**
 * MNE-001-733 (#1369), src/services/backup: every refusal of the export of one
 * tenant (`backup export`) is a key of the catalogue.
 *
 * Each site is driven here with synthetic answers of the database. What it
 * prints in Spanish is compared with `tests/fixtures/backup/export-texts-es.json`,
 * recorded by this same spec on the code before the change, so the Spanish twin
 * is what the site printed, byte for byte. Since MNE-001-654 the file has a
 * temporary name while it is written, and that name is what the last text shows.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ getClient: vi.fn() }));

import { judgeLanguage } from '../../../scripts/language/extract.js';
import { getClient } from '../../../src/database/connection.js';
import { exportarInquilino, type OpcionesExportacion } from '../../../src/services/backup/exportacion-inquilino.js';
import { AppError } from '../../../src/utils/errors.js';
import { useThrowawayBackupKey } from '../../helpers/backup-key.js';

const DIR = mkdtempSync(path.join(tmpdir(), 'export-texts-'));
const key = useThrowawayBackupKey();
afterAll(() => {
  rmSync(DIR, { recursive: true, force: true });
  key.restore();
});

const USER_COLUMNS = [
  'id', 'tenant_id', 'email', 'password_hash', 'first_name', 'last_name', 'is_active', 'roles', 'permissions',
  'accessible_entities', 'last_login_at', 'created_at', 'updated_at', 'is_service_account',
];

/** What the database answers, by a fragment of the statement; the first match wins. */
type Answers = ReadonlyArray<readonly [fragment: string, rows: ReadonlyArray<Record<string, unknown>> | Error]>;

/** A database that lets the export through; a site puts its own answer before. */
const HEALTHY: Answers = [
  ['FROM pg_roles', [{ rol: 'mnemosine_app', ignora: false }]],
  ['current_database()', [{ b: 'books' }]],
  ['FROM tenants WHERE', [{ id: 'ten-1', name: 'Firm' }]],
  ['FROM legal_entities WHERE', [{ id: 'ent-1', name: 'Acme' }]],
  ["'public.users'::regclass", [{ columnas: USER_COLUMNS }]],
  ['FROM public.migrations', [{ ultima: '001.sql', n: '1' }]],
];

/** The two languages of a refusal: the English is what `message` and the machine formats carry. */
interface Said { en: string; es: string }

async function refusal(answers: Answers, opts: Partial<OpcionesExportacion> = {}): Promise<Said> {
  const all = [...answers, ...HEALTHY];
  (getClient as unknown as Mock).mockResolvedValue({
    release: vi.fn(),
    query: vi.fn((sql: string) => {
      const answer = all.find(([fragment]) => sql.includes(fragment))?.[1] ?? [];
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ rows: answer, rowCount: answer.length });
    }),
  });
  const error = await exportarInquilino({ tenantId: 'ten-1', destino: DIR, nombre: 'one', ...opts })
    .then(() => undefined, (e: unknown) => e);
  if (!(error instanceof AppError)) throw new Error(`expected a refusal, got ${String(error)}`);
  expect(error).toMatchObject({ statusCode: 422, code: 'VALIDATION_ERROR' });
  const stable = (text: string) => text.replaceAll(DIR, '<dir>').replace(/\.[0-9a-f-]{36}\.tmp/, '.<id>.tmp');
  return { en: stable(error.message), es: stable(error.localized('es')) };
}

const users = (...columns: string[]): Answers => [["'public.users'::regclass", [{ columnas: columns }]]];
const PRIVILEGED: Answers[number] = ['FROM pg_roles', [{ rol: 'postgres', ignora: true }]];

const SITES: ReadonlyArray<readonly [name: string, act: () => Promise<Said>]> = [
  ['no tenant named', () => refusal([], { tenantId: '' })],
  ['the connection role cannot be read', () => refusal([['FROM pg_roles', []]])],
  ['a privileged role that cannot step down', () => refusal([PRIVILEGED, ['SET LOCAL ROLE', new Error('permission denied to set role')]])],
  ['a role whose name is not an identifier', () => refusal([PRIVILEGED], { rolLector: 'No Such Role' })],
  ['a reader role that also ignores the policies', () => refusal([PRIVILEGED])],
  ['a tenant that does not exist', () => refusal([['FROM tenants WHERE', []]])],
  ['an entity the tenant does not have', () => refusal([['FROM legal_entities WHERE', []]], { entityId: 'ent-9' })],
  ['users with a new column', () => refusal(users(...USER_COLUMNS, 'api_token'))],
  ['users without a column', () => refusal(users(...USER_COLUMNS.slice(1)))],
  ['users with one of each', () => refusal(users(...USER_COLUMNS.slice(1), 'api_token'))],
  ['a child table whose policy cannot be read', () =>
    refusal([["policyname = 'tenant_isolation_child'\n", [{ tabla: 'entry_lines', qual: '(true  AND\n false)' }]]])],
  ['a protected table the export does not see', () => refusal([['SELECT DISTINCT tablename', [{ tabla: 'new_table' }, { tabla: 'other_table' }]]])],
  ['a table whose name is not an identifier', () => refusal([['bool_or', [{ tabla: 'Bad-Name', tiene_tenant: true, tiene_entidad: false }]]])],
  ['a file that cannot be written', () => refusal([], { nombre: path.join('missing', 'one') })],
];

describe('MNE-001-733 · the Spanish is what each site printed before', () => {
  it('matches the texts recorded on the base', async () => {
    const texts: Record<string, string> = {};
    for (const [name, act] of SITES) texts[name] = (await act()).es;
    await expect(`${JSON.stringify(texts, null, 2)}\n`).toMatchFileSnapshot('../../fixtures/backup/export-texts-es.json');
  });
});

describe('MNE-001-733 · the English comes from the catalogue', () => {
  it.each(SITES)('%s', async (_name, act) => {
    const { en, es } = await act();
    expect(en).not.toBe(es);
    // The module the text sends its reader to is typed as it is.
    expect(judgeLanguage(en.replace(/\S*\/\S*/g, '').replace(/\w+_\w+/g, '')).spanish, en).toBe(false);
  });
});
