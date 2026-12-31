/**
 * MNE-001-1433 (#329) · What a month posts for an asset is one rule, the run's,
 * and the readers that ask whether a month is missing take it from there. The
 * figures are worked out by hand, straight line over sixty months: 0.20 to
 * depreciate gives 0.00 in the first month and 0.01 in the second; 0.60, a cent
 * every month.
 */
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn(), currentTenant: vi.fn(() => 'ten-1') }));
vi.mock('../../../src/services/policy/policy-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/policy/policy-service.js')>()),
  getPolicy: vi.fn(async (_scope: unknown, key: string) => ({ value: POLICIES[key], defined: true })),
}));

import { query } from '../../../src/database/connection.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import { monthInstalment, monthOfTheAssets, monthsOwed, type DepreciationFacts } from '../../../src/services/assets/depreciation.js';
import type { FixedAsset } from '../../../src/types/index.js';

const POLICIES: Record<string, string> = { base_depreciacion: 'vida_util_nif', convencion_primer_mes: 'mes_completo' };

const asset = (id: string, over: Record<string, unknown> = {}): FixedAsset => ({
  id, asset_number: id, acquisition_cost: '120000.0000', salvage_value: '119999.8000', opening_accumulated_depreciation: '0.0000',
  useful_life_months: 60, depreciation_start_date: new Date(2025, 11, 1), status: 'active',
  depreciation_method: 'straight_line', book_depreciation_method: null, tax_depreciation_method: null,
  macrs_class: null, tax_rate: '0.30', tax_base: null, tags: null, month_start: new Date(2025, 11, 1), ...over,
} as unknown as FixedAsset);

interface Register { assets: FixedAsset[]; posted?: Array<Record<string, string>> }
const answering = ({ assets, posted = [] }: Register) => async (sql: string) => {
  if (sql.includes('WITH RECURSIVE own')) return { rows: [] };
  if (sql.includes('EXTRACT(MONTH')) return { rows: [{ month: 1 }] };
  if (sql.includes('ds.schedule_type AS book')) return { rows: posted };
  if (sql.includes('DISTINCT ON')) return { rows: [] };
  return { rows: assets };
};
const register = (r: Register): void => { vi.mocked(query).mockImplementation(answering(r) as never); };
const owingNothing = async () => (await monthOfTheAssets('ten-1', 'ent-1', 'p-12')).owingNothing;

beforeEach(() => {
  vi.clearAllMocks();
  POLICIES.base_depreciacion = 'vida_util_nif';
});

describe('the assets a month asks nothing for', () => {
  it('a share of 0.00, a life that is over and a schedule not started; never a cent, nor what the run cannot do', async () => {
    register({
      assets: [
        asset('zero'),
        asset('cent', { salvage_value: '119999.4000' }),
        asset('over', { useful_life_months: 11, depreciation_start_date: new Date(2025, 0, 1) }),
        asset('later', { depreciation_start_date: new Date(2026, 0, 1) }),
        asset('units', { depreciation_method: 'units_of_production' }),
        asset('units, later', { depreciation_method: 'units_of_production', depreciation_start_date: new Date(2026, 0, 1) }),
        asset('no class', { depreciation_method: 'macrs' }),
        asset('locked'),
      ],
      posted: [{ asset_id: 'locked', book: 'tax', start: '2025-11-01', expense: '3000.0000' }],
    });
    expect(await owingNothing()).toEqual(['zero', 'over', 'later', 'units, later']);
  });

  it('on the tax book the salvage value is not taken off, and the schedule starts on its first whole month', async () => {
    POLICIES.base_depreciacion = 'tasa_lisr';
    register({
      assets: [
        asset('30 %'),
        asset('ten cents', { acquisition_cost: '0.1000', salvage_value: '0.0000' }),
        asset('used from the 10th', { tags: { depreciacion: { tax_start: '2026-01-01' } } }),
      ],
    });
    expect(await owingNothing()).toEqual(['ten cents', 'used from the 10th']);
  });

  it('with an answer of the panel the run stops on, every month is still asked for, and any other failure is not hidden', async () => {
    POLICIES.base_depreciacion = 'a typing error';
    register({ assets: [asset('zero')] });
    expect(await owingNothing()).toEqual([]);
    const month = { id: 'p-12', start: '2025-12-01', in_useful_life: true };
    const client = { query: vi.fn(answering({ assets: [asset('zero')] })) } as unknown as pg.PoolClient;
    expect(await monthsOwed('ten-1', 'ent-1', 'zero', [month, { ...month, in_useful_life: false }], client)).toEqual([month]);
    vi.mocked(getPolicy).mockRejectedValueOnce(new Error('connection lost'));
    await expect(owingNothing()).rejects.toThrow('connection lost');
  });

  it('with no asset in use, nothing else is read', async () => {
    register({ assets: [] });
    expect(await owingNothing()).toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(getPolicy).not.toHaveBeenCalled();
  });
});

describe('the months of one asset a run would post', () => {
  const client = (r: Register) => ({ query: vi.fn(answering(r)) }) as unknown as pg.PoolClient;
  const months = [{ id: 'p-12', start: '2025-12-01', in_useful_life: true }, { id: 'p-1', start: '2026-01-01', in_useful_life: true }];

  it('December rounds to 0.00 and January to a cent; all of it on the connection of the caller', async () => {
    expect(await monthsOwed('ten-1', 'ent-1', 'zero', months, client({ assets: [asset('zero')] }))).toEqual([months[1]]);
    expect(await monthsOwed('ten-1', 'ent-1', 'cent', months, client({ assets: [asset('cent', { salvage_value: '119999.4000' })] }))).toEqual(months);
    expect(query).not.toHaveBeenCalled();
  });

  it('the calendar of the book decides, longer or shorter than the useful life; where it cannot say, that life does', async () => {
    const after = months.map((m) => ({ ...m, in_useful_life: false }));
    POLICIES.base_depreciacion = 'tasa_lisr';
    expect(await monthsOwed('ten-1', 'ent-1', '30 %', after, client({ assets: [asset('30 %')] }))).toEqual(after);
    POLICIES.base_depreciacion = 'vida_util_nif';
    const units = asset('units', { depreciation_method: 'units_of_production', book_depreciation_method: 'units_of_production' });
    expect(await monthsOwed('ten-1', 'ent-1', 'units', [months[0], after[1]], client({ assets: [units] }))).toEqual([months[0]]);
  });

  it('with no month to ask about, nothing is read', async () => {
    const nobody = client({ assets: [] });
    expect(await monthsOwed('ten-1', 'ent-1', 'zero', [], nobody)).toEqual([]);
    expect(nobody.query).not.toHaveBeenCalled();
  });
});

describe('the row of the month', () => {
  const facts: DepreciationFacts = {
    criteria: { base: 'vida_util_nif', baseDefinida: true, convencion: 'mes_completo', convencionDefinida: true },
    taxYearStart: 1, posted: new Map(), startedBases: new Map(),
  };
  it.each([
    ['before its service', new Date(2025, 10, 1), 'aun_no_en_servicio', undefined],
    ['the first month', new Date(2025, 11, 1), 'importe_cero', undefined],
    ['the second', new Date(2026, 0, 1), null, '0.0100'],
    ['after its life', new Date(2030, 11, 1), 'vida_terminada', undefined],
  ])('%s', (_name, start, none, expense) => {
    const month = monthInstalment(asset('zero'), facts, start);
    expect([month.none, month.row?.depreciation_expense]).toEqual([none, expense]);
  });
});
