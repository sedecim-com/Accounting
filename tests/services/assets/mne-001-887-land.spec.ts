import { describe, it, expect } from 'vitest';
import { depreciableLife } from '../../../src/services/assets/depreciation.js';
import { refuseLifeOnLand } from '../../../src/services/assets/asset-service.js';
import { ValidationError } from '../../../src/utils/errors.js';

/**
 * MNE-001-887 part 2 (#1069) · land has no life (migration 401). The two
 * guards the services share; the run, the plan, the close box and the sale
 * are proven against Postgres in
 * tests/integration/mne-001-887-land-not-depreciated.int.spec.ts.
 */

function refusal(fn: () => unknown): { key?: string; field?: string; params?: Record<string, unknown> } {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ValidationError);
    const v = e as ValidationError;
    return { key: v.messageKey?.key, field: v.field, params: v.messageKey?.params as Record<string, unknown> };
  }
  throw new Error('expected a refusal');
}

describe('depreciableLife', () => {
  it('gives the months a schedule divides by', () => {
    expect(depreciableLife({ asset_number: 'AF-1', useful_life_months: 40 })).toBe(40);
  });

  it('refuses land by key instead of dividing by nothing', () => {
    expect(refusal(() => depreciableLife({ asset_number: 'AF-2', useful_life_months: null }))).toMatchObject({
      key: 'error.VALIDATION_ERROR.asset.non_depreciable_no_schedule',
      params: { asset: 'AF-2' },
    });
  });
});

describe('refuseLifeOnLand', () => {
  it('lets through what does not depreciate', () => {
    expect(() => refuseLifeOnLand('Terrenos', {})).not.toThrow();
  });

  it('names every typed field that depreciates, the first as the field', () => {
    expect(refusal(() => refuseLifeOnLand('Terrenos', { useful_life_months: 120, tax_rate: '0.05', macrs_class: '15-year' }))).toEqual({
      key: 'error.VALIDATION_ERROR.asset.non_depreciable_with_life',
      field: 'useful_life_months',
      params: { name: 'Terrenos', fields: 'useful_life_months, tax_rate, macrs_class' },
    });
  });

  it('refuses the automobile cap too: land is no car (MNE-001-916)', () => {
    expect(refusal(() => refuseLifeOnLand('Terrenos', { automobile: 'combustion' as never })).params).toEqual({ name: 'Terrenos', fields: 'automobile' });
  });
});
