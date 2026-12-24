import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { importAccountMappings, setAccountMapping } from '../../src/services/accounting/account-service.js';
import { hayCatalogoVigente, sembrarCatalogoAgrupadores } from '../../src/services/accounting/sat-agrupadores.js';
import { officialEnumeration } from '../../src/services/sat/anexo24/official-enumerations.js';
import { t } from '../../src/i18n/index.js';

/**
 * MNE-001-1280 · A memorandum account takes its grouping code, and the
 * catalogue an installation already loaded gets the 20 codes it lacked.
 */

const YEAR_END = '2026-12-31';
const ADDED = [
  '000', '811.02', '812', '812.01', '812.02', '813', '813.01', '813.02', '814', '814.01', '814.02',
  '815', '815.01', '815.02', '816', '816.01', '816.02', '899', '899.01', '899.02',
];

let f: Fixture;

apartarCatalogos('sat_codigos_agrupadores');

beforeAll(async () => {
  f = await crearInquilino('Grouping code catalogue');
});

beforeEach(async () => {
  await query('DELETE FROM sat_codigos_agrupadores');
});

afterAll(async () => {
  await closeDatabase();
});

async function codes(): Promise<string[]> {
  const r = await query<{ code: string }>('SELECT codigo AS code FROM sat_codigos_agrupadores');
  return r.rows.map((row) => row.code).sort();
}

/** The migration, by its name: its number is the coordinator's to give. */
function migrationSql(): string {
  const dir = 'src/database/migrations';
  const file = readdirSync(dir).find((n) => n.endsWith('_the_grouping_code_catalogue_has_its_last_codes.sql'));
  return readFileSync(join(dir, String(file)), 'utf-8');
}

describe('a memorandum account takes 899.01', () => {
  it('assigned one by one and in bulk, and the code stays on the account', async () => {
    await sembrarCatalogoAgrupadores();
    await setAccountMapping(f.cuentas['1120'], 'sat-agrupador', '899.01', f.userId, { fecha: YEAR_END });
    const r = await query<{ v: string }>('SELECT codigo_agrupador_sat AS v FROM accounts WHERE id = $1', [f.cuentas['1120']]);
    expect(r.rows[0].v).toBe('899.01');

    const [row] = await importAccountMappings(f.entityId, 'sat-agrupador', [{ code: '1120', value: '814.02' }], f.userId, { fecha: YEAR_END });
    expect(row.resultado).toBe('aplicado');
  });

  it('a heading is written, and the notice reaches whoever assigned it', async () => {
    await sembrarCatalogoAgrupadores();
    const told: string[] = [];
    await setAccountMapping(f.cuentas['1120'], 'sat-agrupador', '105', f.userId, {
      fecha: YEAR_END,
      onAviso: (r) => { if (r.headingNotice) told.push(t(r.headingNotice.key, r.headingNotice.params, 'en')); },
    });
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('105.01');

    const [row] = await importAccountMappings(f.entityId, 'sat-agrupador', [{ code: '1120', value: '105' }], f.userId, { fecha: YEAR_END });
    expect(row.resultado).toBe('aplicado');
    expect(row.headingNotice?.params).toMatchObject({ code: '105' });
  });
});

describe('the migration', () => {
  it('adds the 20 codes to the list loaded before, and a second run adds none', async () => {
    await sembrarCatalogoAgrupadores();
    await query('DELETE FROM sat_codigos_agrupadores WHERE codigo = ANY($1)', [ADDED]);
    expect(await codes()).toHaveLength(1060);

    await query(migrationSql());
    expect(await codes()).toEqual([...officialEnumeration('c_CodAgrup')].sort());
    const parents = await query<{ code: string; parent: string | null; level: number }>(
      `SELECT codigo AS code, codigo_padre AS parent, nivel AS level FROM sat_codigos_agrupadores WHERE codigo IN ('899', '899.01', '000') ORDER BY codigo COLLATE "C"`
    );
    expect(parents.rows).toEqual([
      { code: '000', parent: null, level: 1 },
      { code: '899', parent: null, level: 1 },
      { code: '899.01', parent: '899', level: 2 },
    ]);

    await query(migrationSql());
    expect(await codes()).toHaveLength(1080);
  });

  it('writes the same rows the loader writes', async () => {
    await sembrarCatalogoAgrupadores();
    const loaded = await query('SELECT * FROM sat_codigos_agrupadores WHERE codigo = ANY($1) ORDER BY codigo', [ADDED]);
    await query('DELETE FROM sat_codigos_agrupadores WHERE codigo = ANY($1)', [ADDED]);
    await query(migrationSql());
    const migrated = await query('SELECT * FROM sat_codigos_agrupadores WHERE codigo = ANY($1) ORDER BY codigo', [ADDED]);
    expect(migrated.rows).toEqual(loaded.rows);
  });

  it('leaves an empty catalogue empty: 20 codes alone would refuse the other 1,060', async () => {
    await query(migrationSql());
    expect(await codes()).toEqual([]);
    expect(await hayCatalogoVigente(YEAR_END)).toBe(false);
  });
});
