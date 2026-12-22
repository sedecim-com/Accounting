import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  currentTenant: vi.fn(() => 'tenant-1'),
}));
vi.mock('../../../src/services/jurisdiction/legal-parameters.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/jurisdiction/legal-parameters.js')>()),
  legalParameterAt: vi.fn(async (_j: string, key: string) => ({ value: key.endsWith('deferred_expenses') ? '0.15' : '0.05' })),
}));

import { createAssetClass, type NewAssetClass } from '../../../src/services/assets/asset-class-create.js';
import { legalParameterAt } from '../../../src/services/jurisdiction/legal-parameters.js';
import { DepreciationMethod } from '../../../src/types/index.js';
import { ValidationError } from '../../../src/utils/errors.js';
import { clienteFalso, type ReglaConsulta } from '../../helpers/fake-pg.js';

/**
 * MNE-001-887 (#1069) · `createAssetClass` against a fake client: what it
 * refuses before writing, and the row it writes. The figures through the
 * monthly run are proven against Postgres in
 * tests/integration/mne-001-887-asset-class-create.int.spec.ts.
 */

const ENTITY = 'e0000000-0000-0000-0000-000000000001';
const USER = 'u0000000-0000-0000-0000-000000000001';
const LICENCES: NewAssetClass = {
  name: 'Licencias de software', lifeMonths: 36, assetAccount: '1320', accumulatedAccount: '1329', expenseAccount: '6150',
};

function harness(country: 'MX' | 'US', taken: string[] = []) {
  const rules: ReglaConsulta[] = [
    {
      cuando: /FROM legal_entities WHERE id = \$1/,
      responde: { rows: [country === 'MX'
        ? { incorporation_country: 'MX', accounting_standard: 'mx_nif' }
        : { incorporation_country: 'US', accounting_standard: 'us_gaap' }] },
    },
    { cuando: /FROM accounts WHERE entity_id = \$1 AND is_header = false/, responde: (_s, p) => ({ rows: [{ id: `id-${String(p[1])}`, code: String(p[1]) }] }) },
    { cuando: /pg_advisory_xact_lock/, responde: { rows: [{}] } },
    { cuando: /SELECT name FROM asset_categories/, responde: { rows: taken.map((name) => ({ name })) } },
    { cuando: /INSERT INTO asset_categories/, responde: { rows: [{ id: 'cat-new' }] } },
    { cuando: /tenant_id FROM legal_entities/, responde: { rows: [{ tenant_id: 'tenant-1' }] } },
    { cuando: /INSERT INTO audit_log/, responde: { rows: [] } },
  ];
  return clienteFalso(rules);
}

async function refused(p: Promise<unknown>): Promise<{ key?: string; field?: string }> {
  const e = await p.catch((x: unknown) => x);
  expect(e).toBeInstanceOf(ValidationError);
  return { key: (e as ValidationError).messageKey?.key, field: (e as ValidationError).field };
}

describe('the class it writes', () => {
  it('a licence: 36 months, three years, straight line, its accounts, no rate, and its audit row', async () => {
    const h = harness('MX');
    const c = await createAssetClass(ENTITY, LICENCES, USER, { client: h.client });
    expect(c).toEqual({
      id: 'cat-new', name: 'Licencias de software', life_years: 3, life_months: 36, method: 'straight_line',
      max_tax_rate: null, legal_basis: null, macrs_class: null,
      accounts: { asset: '1320', accumulated: '1329', expense: '6150' },
      without_lisr_rate: true,
      non_depreciable: false,
    });
    const insert = h.coincidencias(/INSERT INTO asset_categories/)[0];
    expect(insert.params).toEqual([
      ENTITY, 'Licencias de software', 3, 36, 'straight_line', null, null, null, 'id-1320', 'id-1329', 'id-6150', false,
    ]);
    expect(h.coincidencias(/INSERT INTO audit_log/)).toHaveLength(1);
  });

  it('art. 33 fr. III: the rate read from legal_parameters at four decimals, with its basis', async () => {
    const h = harness('MX');
    const c = await createAssetClass(ENTITY, { ...LICENCES, lisrRate: 'deferred_expenses', asOf: '2026-01-01' }, USER, { client: h.client });
    expect(vi.mocked(legalParameterAt).mock.calls.at(-1)?.slice(0, 3)).toEqual([
      'MX', 'income_tax.amortization_max_rate.deferred_expenses', '2026-01-01',
    ]);
    expect(c.max_tax_rate).toBe('0.1500');
    expect(c.legal_basis).toBe('LISR art. 33, fr. III: royalties, technical assistance and other deferred expenses');
  });

  it('land (part 2): no life and no rate, flagged, with its three accounts and no art. 33 warning', async () => {
    const h = harness('MX');
    const land = { name: 'Terrenos', nonDepreciable: true, assetAccount: '1250', accumulatedAccount: '1290', expenseAccount: '6140' };
    const c = await createAssetClass(ENTITY, land, USER, { client: h.client });
    expect(c).toMatchObject({ life_years: null, life_months: null, max_tax_rate: null, without_lisr_rate: false, non_depreciable: true });
    expect(h.coincidencias(/INSERT INTO asset_categories/)[0].params).toEqual([
      ENTITY, 'Terrenos', null, null, 'straight_line', null, null, null, 'id-1250', 'id-1290', 'id-6140', true,
    ]);
  });

  it('a United States class keeps its MACRS class', async () => {
    const h = harness('US');
    const c = await createAssetClass(ENTITY, { ...LICENCES, lifeYears: 15, lifeMonths: undefined, macrsClass: ' 15-year ' }, USER, { client: h.client });
    expect(c).toMatchObject({ life_months: 180, macrs_class: '15-year', max_tax_rate: null });
  });
});

describe('what it refuses, before writing', () => {
  const cases: Array<[string, NewAssetClass, 'MX' | 'US', string, string]> = [
    ['an empty name', { ...LICENCES, name: '  ' }, 'MX', 'error.VALIDATION_ERROR.asset.class_name_empty', 'name'],
    ['no life', { ...LICENCES, lifeMonths: undefined }, 'MX', 'error.VALIDATION_ERROR.asset.class_life_missing', 'life_months'],
    ['units of production', { ...LICENCES, method: DepreciationMethod.UNITS_OF_PRODUCTION }, 'MX',
      'error.VALIDATION_ERROR.asset.units_of_production_unsupported', 'book_depreciation_method'],
    ['a LISR rate on a US entity', { ...LICENCES, lisrRate: 'deferred_expenses' }, 'US', 'error.VALIDATION_ERROR.asset.class_lisr_rate_not_mx', 'lisr_rate'],
    ['a fraction art. 33 does not have here', { ...LICENCES, lisrRate: 'concession' }, 'MX', 'error.VALIDATION_ERROR.asset.class_lisr_rate_unknown', 'lisr_rate'],
    ['a MACRS class on a Mexican entity', { ...LICENCES, macrsClass: '15-year' }, 'MX', 'error.VALIDATION_ERROR.asset.class_macrs_not_us', 'macrs_class'],
    ['a MACRS class Table A-1 does not have', { ...LICENCES, macrsClass: '12-year' }, 'US', 'error.VALIDATION_ERROR.asset.macrs_class_unknown', 'macrs_class'],
    ['land with a life', { ...LICENCES, nonDepreciable: true }, 'MX', 'error.VALIDATION_ERROR.asset.class_non_depreciable_with_life', 'non_depreciable'],
    ['land with a MACRS class', { ...LICENCES, lifeMonths: undefined, nonDepreciable: true, macrsClass: '15-year' }, 'US',
      'error.VALIDATION_ERROR.asset.class_non_depreciable_with_life', 'non_depreciable'],
  ];
  for (const [what, input, country, key, field] of cases) {
    it(what, async () => {
      const h = harness(country);
      expect(await refused(createAssetClass(ENTITY, input, USER, { client: h.client }))).toEqual({ key, field });
      expect(h.coincidencias(/INSERT INTO/)).toEqual([]);
    });
  }

  it('a name the entity already has, whatever its case', async () => {
    const h = harness('MX', ['Licencias de Software']);
    expect(await refused(createAssetClass(ENTITY, LICENCES, USER, { client: h.client }))).toEqual({
      key: 'error.VALIDATION_ERROR.asset.class_name_taken', field: 'name',
    });
    expect(h.coincidencias(/pg_advisory_xact_lock/)).toHaveLength(1);
    expect(h.coincidencias(/INSERT INTO/)).toEqual([]);
  });
});
