import { afterEach, describe, expect, it } from 'vitest';
import { periodRangeNote } from '../../src/cli/period-note.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';

// MNE-001-1034 (#1354). The one sentence of the five commands that announce a
// range `--period` did not match to a single fiscal period.
const range = { start_date: '2026-07-01', end_date: '2027-06-30', period_name: '2027', matched_fiscal_period: false };

afterEach(() => resetLanguage());

describe('periodRangeNote', () => {
  it('says nothing when a period matched', () => {
    expect(periodRangeNote({ ...range, matched_fiscal_period: true }, '2027')).toBeNull();
  });

  it('the fiscal year of the entity is stated with both dates, never as a calendar range', () => {
    setLanguage('en');
    expect(periodRangeNote({ ...range, fiscal_year: true }, '2027')).toBe(
      '"2027" is read by this entity\'s fiscal year: 2026-07-01 → 2027-06-30.'
    );
    setLanguage('es');
    expect(periodRangeNote({ ...range, fiscal_year: true }, '2027')).toBe(
      '"2027" se lee con el ejercicio fiscal de esta entidad: 2026-07-01 → 2027-06-30.'
    );
  });

  it('a calendar range keeps the sentence it had, byte for byte', () => {
    const calendar = { ...range, start_date: '2026-01-01', end_date: '2026-12-31', period_name: '2026' };
    setLanguage('en');
    expect(periodRangeNote(calendar, '2026')).toBe(
      '"2026" matched no single fiscal period; using the calendar range 2026-01-01 → 2026-12-31.'
    );
    setLanguage('es');
    expect(periodRangeNote(calendar, '2026')).toBe(
      '"2026" no coincide con un solo periodo fiscal; se usa el rango de calendario 2026-01-01 → 2026-12-31.'
    );
  });
});
