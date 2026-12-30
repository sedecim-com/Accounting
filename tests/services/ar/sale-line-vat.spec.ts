import { describe, it, expect, vi } from 'vitest';
import type pg from 'pg';
import { vatOfSaleLines, type StatedSaleVat } from '../../../src/services/ar/sale-line-vat.js';
import { factorOfSaleLine } from '../../../src/services/fiscal/vat-regime.js';
import { ValidationError } from '../../../src/utils/errors.js';
import { t } from '../../../src/i18n/index.js';

// ============================================================
// MNE-001-1305 (#1531) · THE VAT OF A SALE LINE, WITHOUT A DATABASE
//
// LIVA art. 1o.: 16 %. Art. 2o.-A: 0 %. Decree of DOF 31-12-2018, its eleventh
// article: half of it in the northern border region, through 31-12-2027 (DOF 28-12-2026).
// ============================================================

const ENTITY = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

/** A client that answers the three reads of the rule: the entity's books, its region and the dated rates. */
function clientOf(e: { country?: string; standard?: string; region?: string | null; since?: string | null } = {}): pg.PoolClient {
  const rate = (key: string, onDate: string): string | null => {
    if (key === 'vat.standard_rate') return onDate >= '2010-01-01' ? '0.1600' : null;
    if (key === 'vat.border_rate.northern') return onDate >= '2028-01-01' ? null : '0.0800';
    return null;
  };
  return {
    query: vi.fn(async (sql: string, params: string[]) => {
      if (/incorporation_country/.test(sql)) return { rows: [{ incorporation_country: e.country ?? 'MX', accounting_standard: e.standard ?? 'mx_nif' }] };
      if (/border_region/.test(sql)) return { rows: [{ region: e.region ?? null, since: e.since ?? null }] };
      if (/effective_from <= \$3/.test(sql)) {
        const value = rate(params[1], params[2]);
        return { rows: value === null ? [] : [{ jurisdiction: 'MX', key: params[1], value, unit: 'rate', effectiveFrom: '2010-01-01', sourceUrl: '', sourceNote: '' }] };
      }
      throw new Error(`unexpected statement: ${sql}`);
    }),
  } as unknown as pg.PoolClient;
}

const north = { region: 'northern', since: '2026-01-01' };
const read = (line: StatedSaleVat, on = '2026-07-15', e = {}) => vatOfSaleLines(clientOf(e), ENTITY, on, [line]).then((r) => r[0]);
async function refusal(line: StatedSaleVat, on = '2026-07-15', e = {}): Promise<{ key: string; params: Record<string, unknown> }> {
  const err = await read(line, on, e).then(() => null, (x: unknown) => x);
  expect(err).toBeInstanceOf(ValidationError);
  return (err as ValidationError).messageKey as { key: string; params: Record<string, unknown> };
}

describe('the four answers of a Mexican sale line', () => {
  it.each<[string, StatedSaleVat, string, string | null]>([
    ['vat=16', { vat_regime: '16' }, 'tasa', '16'],
    ['tax-rate=16', { tax_rate: '16' }, 'tasa', '16'],
    ['a numeric 16.00 from the API', { tax_rate: 16.0 }, 'tasa', '16'],
    ['vat=0', { vat_regime: '0' }, 'tasa', '0'],
    ['a numeric 0 from the API, which used to be lost', { tax_rate: 0 }, 'tasa', '0'],
    ['vat=exento', { vat_regime: 'exento' }, 'exento', null],
    ['tax-code=exento, as before', { tax_code: 'exento' }, 'exento', null],
    ['tax-code=exento with a rate of 0', { tax_code: ' Exento ', tax_rate: '0' }, 'exento', null],
    ['vat=no_objeto', { vat_regime: 'no_objeto' }, 'no_objeto', null],
    ['vat=16 and tax-rate=16.00 agree', { vat_regime: '16', tax_rate: '16.00' }, 'tasa', '16'],
  ])('%s', async (_label, line, factor, rate) => {
    expect(await read(line)).toEqual({ tipo_factor: factor, tax_rate: rate });
  });

  it('a line that says nothing is refused, whatever the shape of the nothing, naming the line and the answers', async () => {
    for (const nothing of [{}, { tax_rate: null }, { tax_rate: '' }, { vat_regime: '  ' }, { tax_code: 'A1' }]) {
      expect(await refusal(nothing)).toEqual({ key: 'error.VALIDATION_ERROR.invoice.vat_missing', params: { line: 1, allowed: 'vat=16, vat=0' } });
    }
    const said = t('error.VALIDATION_ERROR.invoice.vat_missing', { line: 1, allowed: 'vat=16, vat=0' }, 'es');
    expect(said).toContain('vat=16, vat=0, vat=exento');
    expect(said).toContain('vat=no_objeto');
  });

  it('two answers that contradict each other are refused', async () => {
    for (const line of [
      { vat_regime: '16', tax_rate: '0' }, { vat_regime: 'exento', tax_rate: '16' }, { vat_regime: 'no_objeto', tax_rate: '16' },
      { tax_code: 'exento', tax_rate: '16' }, { tax_code: 'exento', vat_regime: 'no_objeto' }, { tax_code: 'exento', vat_regime: '0' },
    ]) {
      expect((await refusal(line)).key, JSON.stringify(line)).toBe('error.VALIDATION_ERROR.invoice.vat_contradicted');
    }
  });

  it('an unknown regime is refused with the list the bills use', async () => {
    expect(await refusal({ vat_regime: 'zero' })).toMatchObject({ key: 'error.VALIDATION_ERROR.bill.vat_regime_unknown', params: { value: 'zero' } });
  });
});

describe('a rate is one in force on the invoice date', () => {
  it.each(['15', '0.16', '10', '-16', 'sixteen', '160'])('%s is refused, naming the ones that are', async (rate) => {
    expect(await refusal({ tax_rate: rate })).toEqual({
      key: 'error.VALIDATION_ERROR.invoice.vat_rate_not_in_force',
      params: { line: 1, value: rate, date: '2026-07-15', allowed: 'vat=16, vat=0' },
    });
  });

  it('8 % only for an entity that declared its region, from its day, while the decree lasts', async () => {
    expect(await read({ vat_regime: '8' }, '2026-07-15', north)).toEqual({ tipo_factor: 'tasa', tax_rate: '8' });
    const why = async (on: string, e = {}) => {
      const r = await refusal({ tax_rate: '8' }, on, e);
      expect(r.key).toBe('error.VALIDATION_ERROR.invoice.vat_border_rate');
      return r.params.why;
    };
    expect(await why('2026-07-15')).toBe('undeclared');
    expect(await why('2026-07-15', { region: 'none', since: '2026-01-01' })).toBe('none');
    expect(await why('2025-12-31', north)).toBe('starts_later');
    expect(await read({ vat_regime: '8' }, '2027-12-31', north)).toEqual({ tipo_factor: 'tasa', tax_rate: '8' });
    expect(await why('2028-01-01', north)).toBe('not_in_force');
  });

  it('the list of a border entity names its 8 %', async () => {
    expect((await refusal({ tax_rate: '15' }, '2026-07-15', north)).params.allowed).toBe('vat=16, vat=0, vat=8');
  });

  it('a day with no general rate loaded refuses by the key of the law, not with an invented 16 %', async () => {
    const client = clientOf();
    await expect(vatOfSaleLines(client, ENTITY, '2009-12-31', [{ tax_rate: '16' }])).rejects.toThrow();
  });
});

describe('an entity with no Mexican books does not change', () => {
  const us = { country: 'US', standard: 'us_gaap' };
  it('any rate, or none, is stored as before and no regime is asked', async () => {
    expect(await read({ tax_rate: '7.25' }, '2026-07-15', us)).toEqual({ tipo_factor: null, tax_rate: '7.25' });
    expect(await read({}, '2026-07-15', us)).toEqual({ tipo_factor: null, tax_rate: null });
  });
  it('a Mexican regime typed there is refused, not dropped', async () => {
    expect((await refusal({ vat_regime: '16' }, '2026-07-15', us)).key).toBe('error.VALIDATION_ERROR.invoice.vat_regime_not_mexican');
  });
});

describe('factorOfSaleLine: what a stored line says', () => {
  it.each<[Parameters<typeof factorOfSaleLine>[0], string | null]>([
    [{ tipo_factor: 'no_objeto', tax_code: null, tax_rate: null }, 'no_objeto'],
    [{ tipo_factor: 'tasa', tax_code: null, tax_rate: '0.0000' }, 'tasa'],
    [{ tipo_factor: null, tax_code: 'EXENTO', tax_rate: null }, 'exento'],
    [{ tipo_factor: null, tax_code: null, tax_rate: '16.0000' }, 'tasa'],
    [{ tipo_factor: null, tax_code: null, tax_rate: '0.0000' }, null],
    [{ tipo_factor: null, tax_code: null, tax_rate: null }, null],
  ])('%j → %s', (line, factor) => {
    expect(factorOfSaleLine(line)).toBe(factor);
  });
});
