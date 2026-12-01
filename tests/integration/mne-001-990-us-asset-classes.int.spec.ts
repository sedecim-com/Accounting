import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo, sembrarCategoriasDeActivo } from '../../src/services/assets/asset-service.js';
import { DepreciationMethod } from '../../src/types/index.js';
import { ValidationError } from '../../src/utils/errors.js';

/**
 * MNE-001-990 (#124). LISR arts. 34/35 are Mexican law: a United States entity
 * is born with the classes of IRS Pub. 946, Table B-1 (read 2026-12-01), each
 * with its MACRS class and no LISR rate, and `asset category seed` never gives
 * it a LISR class. A Mexican entity comes out identical. Figures by hand.
 */

interface ClassRow {
  name: string;
  years: number;
  months: number;
  method: string;
  max_tax_rate: string | null;
  legal_basis: string;
  asset: string | null;
  accumulated: string | null;
  expense: string | null;
}

async function classesOf(entityId: string): Promise<ClassRow[]> {
  const r = await query<ClassRow>(
    `SELECT ac.name, ac.default_useful_life_years AS years, ac.default_useful_life_months AS months,
            ac.default_depreciation_method AS method, ac.max_tax_rate::text AS max_tax_rate, ac.legal_basis,
            a1.code AS asset, a2.code AS accumulated, a3.code AS expense
       FROM asset_categories ac
       LEFT JOIN accounts a1 ON a1.id = ac.default_asset_account_id AND a1.entity_id = ac.entity_id
       LEFT JOIN accounts a2 ON a2.id = ac.default_depreciation_account_id AND a2.entity_id = ac.entity_id
       LEFT JOIN accounts a3 ON a3.id = ac.default_expense_account_id AND a3.entity_id = ac.entity_id
      WHERE ac.entity_id = $1`,
    [entityId]
  );
  // Ordered here, not by the database's collation (CI and this machine differ).
  return r.rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const b1 = (assetClass: string, years: number) =>
  `IRS Pub. 946 (2025), Table B-1, asset class ${assetClass}: GDS recovery period ${years} years (MACRS ${years}-year property)`;
const us = (name: string, assetClass: string, years: number, asset: string): ClassRow => ({
  name, years, months: years * 12, method: 'straight_line', max_tax_rate: null,
  legal_basis: b1(assetClass, years), asset, accumulated: '1290', expense: '6140',
});

/** Table B-1 by hand: class life is not stored, the GDS period is. */
const US_CLASSES: ClassRow[] = [
  us('Automobiles and Taxis', '00.22', 5, '1230'),
  us('Data Handling Equipment, except Computers', '00.13', 5, '1210'),
  us('Heavy General Purpose Trucks', '00.242', 5, '1230'),
  us('Information Systems (computers and peripheral equipment)', '00.12', 5, '1220'),
  us('Light General Purpose Trucks', '00.241', 5, '1230'),
  us('Office Furniture, Fixtures, and Equipment', '00.11', 7, '1210'),
];

const mx = (name: string, rate: string, basis: string, months: number, asset: string): ClassRow => ({
  name, years: Math.ceil(months / 12), months, method: 'straight_line', max_tax_rate: rate,
  legal_basis: basis, asset, accumulated: '1290', expense: '6140',
});

/** The six LISR rows as develop `503fc3ac` seeds them, written by hand. */
const MX_CLASSES: ClassRow[] = [
  mx('Edificios y Construcciones', '0.0500', 'LISR art. 34, fr. I, inciso b) — construcciones, los demás casos', 240, '1240'),
  mx('Equipo de Cómputo', '0.3000',
    'LISR art. 34, fr. VII — computadoras de escritorio y portátiles, servidores, impresoras, lectores ópticos, ' +
      'digitalizadores y concentradores de red', 40, '1220'),
  mx('Equipo de Transporte', '0.2500',
    'LISR art. 34, fr. VI — automóviles, autobuses, camiones de carga, tractocamiones, montacargas y remolques', 48, '1230'),
  mx('Herramientas, Dados, Troqueles, Moldes y Matrices', '0.3500', 'LISR art. 34, fr. VIII', 35, '1270'),
  mx('Maquinaria y Equipo', '0.1000', 'LISR art. 35, fr. XIV — otras actividades no especificadas', 120, '1260'),
  mx('Mobiliario y Equipo de Oficina', '0.1000', 'LISR art. 34, fr. III', 120, '1210'),
];

let MXE: Fixture;
let USE: Fixture;

beforeAll(async () => {
  MXE = await crearInquilino('990 mexicana');
  USE = await crearInquilino('990 delaware', { pais: 'US' });
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('a United States entity is born with its Table B-1 classes', () => {
  it('six classes, each with its MACRS class, no LISR rate or basis, and the chart\'s accounts', async () => {
    const c = await classesOf(USE.entityId);
    expect(c).toEqual(US_CLASSES);
    expect(c.filter((x) => /LISR/.test(x.legal_basis))).toEqual([]);
  });

  it('`asset category seed` on it creates nothing more, and never a LISR class', async () => {
    enterTenant(USE.tenantId);
    const r = await sembrarCategoriasDeActivo(USE.entityId);
    expect(r.law).toBe('MACRS');
    expect(r.creadas).toEqual([]);
    expect(r.yaExistian).toHaveLength(6);
    expect(await classesOf(USE.entityId)).toEqual(US_CLASSES);
  });

  it('on a US entity born without classes, the seed gives the six and none of the LISR', async () => {
    const B = await crearEntidadHermana(USE, '990 delaware anterior');
    await query(`UPDATE legal_entities SET incorporation_country = 'US', accounting_standard = 'us_gaap' WHERE id = $1`, [B.entityId]);
    await query('DELETE FROM asset_categories WHERE entity_id = $1', [B.entityId]);
    enterTenant(B.tenantId);
    const r = await sembrarCategoriasDeActivo(B.entityId);
    expect(r.creadas).toHaveLength(6);
    expect(r.creadas.find((x) => x.startsWith('Information Systems'))).toBe(
      'Information Systems (computers and peripheral equipment) (MACRS 5-year — IRS Pub. 946, Table B-1, asset class 00.12)'
    );
    expect(await classesOf(B.entityId)).toEqual(US_CLASSES);
  });

  it('an asset of a US class takes the GDS period as its book life and no tax rate', async () => {
    enterTenant(USE.tenantId);
    await seedPolicies({ tenantId: USE.tenantId, entityId: USE.entityId });
    const cat = await query<{ id: string }>(
      `SELECT id FROM asset_categories WHERE entity_id = $1 AND name LIKE 'Information Systems%'`,
      [USE.entityId]
    );
    const r = await crearActivo(
      USE.entityId,
      {
        asset_name: 'Synthetic server',
        category_id: cat.rows[0].id,
        acquisition_date: '2026-03-01',
        acquisition_cost: '10000.00',
        contabilizacion: 'ya_contabilizado',
        tax_depreciation_method: DepreciationMethod.MACRS,
        macrs_class: '5-year',
      },
      USE.userId
    );
    expect(r).toMatchObject({ useful_life_years: 5, useful_life_months: 60, tax_rate: null, macrs_class: '5-year' });
  });
});

describe('a Mexican entity comes out identical', () => {
  it('entity creation: the six LISR rows, as before', async () => {
    expect(await classesOf(MXE.entityId)).toEqual(MX_CLASSES);
  });

  it('`asset category seed` on a Mexican entity born before the seeding: the same six', async () => {
    const B = await crearEntidadHermana(MXE, '990 mexicana anterior');
    await query('DELETE FROM asset_categories WHERE entity_id = $1', [B.entityId]);
    enterTenant(B.tenantId);
    const r = await sembrarCategoriasDeActivo(B.entityId);
    expect(r.law).toBe('LISR');
    expect(r.creadas).toContain('Equipo de Cómputo (30% — ' + MX_CLASSES[1].legal_basis + ')');
    expect(await classesOf(B.entityId)).toEqual(MX_CLASSES);
  });
});

describe('an entity of neither law', () => {
  it('is born without classes, and the seed refuses by key, writing nothing', async () => {
    const C = await crearInquilino('990 canadiense', { pais: 'CA', moneda: 'CAD', norma: 'ifrs' });
    expect(await classesOf(C.entityId)).toEqual([]);
    enterTenant(C.tenantId);
    const e = await sembrarCategoriasDeActivo(C.entityId).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as ValidationError).messageKey?.key).toBe('error.VALIDATION_ERROR.asset.category_seed_no_law');
    expect((e as ValidationError).message).toContain('CA');
    expect(await classesOf(C.entityId)).toEqual([]);
  });
});
