import { afterEach, describe, it, expect } from 'vitest';
import {
  judgeImport,
  officialSource,
  parseLegalParameterRows,
  type LegalParameterRow,
} from '../../../src/services/jurisdiction/legal-parameter-book.js';
import { AppError } from '../../../src/utils/errors.js';
import { resetLanguage, setLanguage } from '../../../src/i18n/index.js';

// ============================================================
// MNE-001-328 (#123) · WHAT `legal-parameter import` ACCEPTS, AND WHAT IS AN OVERLAP
//
// The pure half of the import, with no database. The table is a timeline
// (migration 080): a row rules from its date until the next one. So an overlap
// is a second value on a date that has one, or a row that falls strictly between
// two loaded rows and cuts a validity the law already closed. The figures are
// synthetic and written by hand.
// ============================================================

afterEach(() => resetLanguage());

const KEY = 'test.m328.rate';
const row = (over: Partial<LegalParameterRow> = {}): LegalParameterRow => ({
  jurisdiction: 'MX', key: KEY, effectiveFrom: '2027-01-01', value: '0.1700', unit: 'rate', sourceNote: null, ...over,
});
/** Two loaded rows of KEY: 10 % from 2024 and 16 % from 2026. */
const LOADED = [
  { jurisdiction: 'MX', key: KEY, effectiveFrom: '2024-01-01', value: '0.1000', unit: 'rate' },
  { jurisdiction: 'MX', key: KEY, effectiveFrom: '2026-01-01', value: '0.1600', unit: 'rate' },
];

function refusal(fn: () => unknown): AppError {
  try {
    fn();
  } catch (e) {
    if (e instanceof AppError) return e;
    throw e;
  }
  throw new Error('it did not refuse');
}

describe('parseLegalParameterRows', () => {
  it('a key may end in the two capitals of a US state, and nowhere else hold one (MNE-001-1116)', () => {
    const raw = (key: string) => [{ jurisdiction: 'US', key, effective_from: '2027-01-01', value: '9000', unit: 'USD' }];
    for (const key of ['suta.wage_base.TX', 'futa.credit_reduction.CA']) {
      expect(parseLegalParameterRows(raw(key))[0].key).toBe(key);
    }
    for (const key of ['TX', 'suta.TX.wage_base', 'suta.wage_base.Tx', 'suta.wage_base.TXS', 'suta.wage_base.']) {
      expect(refusal(() => parseLegalParameterRows(raw(key))).messageKey?.params, key).toMatchObject({ row: 1, value: key });
    }
  });

  it('reads a row as written, and null as a repeal', () => {
    expect(
      parseLegalParameterRows([
        { jurisdiction: 'MX', key: KEY, effective_from: '2027-01-01', value: '0.1700', unit: 'rate', source_note: 'DOF 2026-12-01' },
        { jurisdiction: 'US', key: 'test.m328.cap', effective_from: '2028-01-01', value: null, unit: 'USD' },
      ])
    ).toEqual([
      row({ sourceNote: 'DOF 2026-12-01' }),
      { jurisdiction: 'US', key: 'test.m328.cap', effectiveFrom: '2028-01-01', value: null, unit: 'USD', sourceNote: null },
    ]);
  });

  it.each([
    [{ a: 1 }, 'file_not_list', {}],
    [[], 'file_empty', {}],
    [['x'], 'row_not_object', { row: 1 }],
    [[{ jurisdiction: 'MX', key: KEY, effective_from: '2027-01-01', value: '1', unit: 'rate', source_url: 'https://x' }], 'unknown_field', { row: 1, field: 'source_url' }],
    [[{ jurisdiction: 'CA', key: KEY, effective_from: '2027-01-01', value: '1', unit: 'rate' }], 'jurisdiction', { row: 1, value: 'CA' }],
    [[{ jurisdiction: 'MX', key: 'Uma Daily', effective_from: '2027-01-01', value: '1', unit: 'rate' }], 'key', { row: 1, value: 'Uma Daily' }],
    [[{ jurisdiction: 'MX', key: KEY, effective_from: '2027-02-30', value: '1', unit: 'rate' }], 'effective_from', { row: 1, value: '2027-02-30' }],
    [[{ jurisdiction: 'MX', key: KEY, effective_from: '2027-01-01', value: ' ', unit: 'rate' }], 'value', { row: 1, value: ' ' }],
    [[{ jurisdiction: 'MX', key: KEY, effective_from: '2027-01-01', value: 0.17, unit: 'rate' }], 'value', { row: 1, value: '0.17' }],
    [[{ jurisdiction: 'MX', key: KEY, effective_from: '2027-01-01', value: '1', unit: '' }], 'unit', { row: 1, value: '' }],
    [[{ jurisdiction: 'MX', key: KEY, effective_from: '2027-01-01', value: '1', unit: 'rate', source_note: 7 }], 'source_note', { row: 1 }],
  ])('refuses %j by key (%s), naming the row', (raw, rule, params) => {
    const e = refusal(() => parseLegalParameterRows(raw));
    expect(e.statusCode).toBe(422);
    expect(e.messageKey?.key).toBe(`error.VALIDATION_ERROR.legal_parameter.${rule}`);
    expect(e.messageKey?.params).toMatchObject(params);
  });

  it('says it in Spanish too', () => {
    const e = refusal(() => parseLegalParameterRows([{ jurisdiction: 'CA', key: KEY, effective_from: '2027-01-01', value: '1', unit: 'rate' }]));
    expect(e.message).toContain('Row 1');
    setLanguage('es');
    expect(e.localized()).toContain('Fila 1');
  });
});

describe('officialSource', () => {
  it('keeps an http(s) URL with a host, trimmed', () => {
    expect(officialSource(' https://www.dof.gob.mx/nota_detalle.php?codigo=1 ')).toBe('https://www.dof.gob.mx/nota_detalle.php?codigo=1');
  });
  it.each(['', 'dof', 'ftp://dof.gob.mx/x', 'https://'])('refuses %j by key', (url) => {
    expect(refusal(() => officialSource(url)).messageKey?.key).toBe('error.VALIDATION_ERROR.legal_parameter.source');
  });
});

describe('judgeImport', () => {
  it('inserts after the last row and before the first, and skips the row already loaded', () => {
    const after = row();
    const before = row({ effectiveFrom: '2023-01-01', value: '0.0900' });
    const same = row({ effectiveFrom: '2026-01-01', value: '0.16' });
    const other = row({ key: 'test.m328.other', effectiveFrom: '2025-06-01', value: '5' });
    expect(judgeImport([after, before, same, other], LOADED)).toEqual({
      toInsert: [after, before, other],
      alreadyLoaded: [same],
    });
  });

  it('a repeal already loaded is the same row', () => {
    const loaded = [{ jurisdiction: 'MX', key: KEY, effectiveFrom: '2030-01-01', value: null, unit: 'rate' }];
    const repeal = row({ effectiveFrom: '2030-01-01', value: null });
    expect(judgeImport([repeal], loaded)).toEqual({ toInsert: [], alreadyLoaded: [repeal] });
  });

  it.each([
    ['another value on a loaded date', row({ effectiveFrom: '2026-01-01', value: '0.1700' }), 'same_date', { loaded: '0.1600 rate' }],
    ['another unit on a loaded date', row({ effectiveFrom: '2026-01-01', value: '0.1600', unit: 'MXN' }), 'same_date', { loaded: '0.1600 rate' }],
    ['a date between two loaded rows', row({ effectiveFrom: '2025-01-01', value: '0.1300' }), 'inside', { from: '2024-01-01', until: '2026-01-01' }],
  ])('refuses %s with 409 by key, and inserts nothing', (_what, r, overlap, params) => {
    const e = refusal(() => judgeImport([row(), r], LOADED));
    expect(e.statusCode).toBe(409);
    expect(e.code).toBe('LEGAL_PARAMETER_OVERLAP');
    expect(e.messageKey).toMatchObject({
      key: 'error.LEGAL_PARAMETER_OVERLAP',
      params: { row: 2, jurisdiction: 'MX', key: KEY, date: r.effectiveFrom, overlap, ...params },
    });
  });

  it('refuses the same date twice in the file', () => {
    const e = refusal(() => judgeImport([row(), row({ value: '0.1800' })], LOADED));
    expect(e.messageKey).toMatchObject({ key: 'error.LEGAL_PARAMETER_OVERLAP', params: { row: 2, overlap: 'duplicate_in_file', first: 1 } });
  });

  it('names the overlap in both languages', () => {
    const e = refusal(() => judgeImport([row({ effectiveFrom: '2025-01-01' })], LOADED));
    expect(e.message).toContain('2024-01-01');
    expect(e.message).toContain('2026-01-01');
    setLanguage('es');
    expect(e.localized()).toContain('No se escribió nada');
  });
});
