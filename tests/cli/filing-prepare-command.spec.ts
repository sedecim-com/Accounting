import { afterEach, describe, expect, it } from 'vitest';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { form940Rows, form941Rows, parseFilingPrepare } from '../../src/cli/filing-prepare-command.js';
import { CliError } from '../../src/cli/kernel/cli-error.js';
import { resetLanguage } from '../../src/i18n/index.js';
import { form941Lines } from '../../src/services/payroll/usa/forms/form-941-generator.js';
import type { Form941Data } from '../../src/services/payroll/usa/forms/form-941-generator.js';
import { form940Lines, type Form940Data } from '../../src/services/payroll/usa/forms/form-940-generator.js';
import { describedIn, expectEveryKeyInFormat, expectSpanishHelp, node, unkeyedInFamilies } from './helpers/help-by-key.js';

// ============================================================
// MNE-001-980 (#1084), part 1 · `mnemosine filing prepare --form 941`
//
// The flags become the quarter, or the first one that fails is refused by key
// with exit 2 before any query; the leaf is a write the agent cannot call and
// speaks by key in en and es; the rows are the form's lines in order. The
// figures are the service's (tests/payroll/usa/form-941-lines.spec.ts) and the
// leaf's service runs against Postgres in mne-001-980-form-941-lines.int.spec.ts.
// ============================================================

afterEach(() => resetLanguage());

const refusal = (opts: Record<string, unknown>): { exit: number; key: string | undefined } => {
  try {
    parseFilingPrepare(opts);
  } catch (e) {
    const err = e as CliError;
    return { exit: err.exitCode, key: err.key };
  }
  throw new Error('expected a refusal');
};

describe('parseFilingPrepare', () => {
  it('turns --form 941 --quarter 2026-Q3 into the quarter, a lower-case q too', () => {
    expect(parseFilingPrepare({ form: '941', quarter: '2026-Q3' })).toEqual({ form: '941', year: 2026, quarter: 3 });
    expect(parseFilingPrepare({ form: ' 941 ', quarter: '2024-q4' })).toEqual({ form: '941', year: 2024, quarter: 4 });
  });

  it('turns --form 940 --year 2026 into the calendar year (MNE-001-981)', () => {
    expect(parseFilingPrepare({ form: '940', year: '2026' })).toEqual({ form: '940', year: 2026 });
    expect(parseFilingPrepare({ form: '940', year: ' 2025 ' })).toEqual({ form: '940', year: 2025 });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['no --form', { quarter: '2026-Q3' }, 'filing.prepare.form_invalid'],
    ['the 944', { form: '944', quarter: '2026-Q3' }, 'filing.prepare.form_invalid'],
    ['no --quarter', { form: '941' }, 'filing.prepare.quarter_invalid'],
    ['a fifth quarter', { form: '941', quarter: '2026-Q5' }, 'filing.prepare.quarter_invalid'],
    ['a month', { form: '941', quarter: '2026-07' }, 'filing.prepare.quarter_invalid'],
    ['a 941 with --year', { form: '941', quarter: '2026-Q3', year: '2026' }, 'filing.prepare.year_not_for_941'],
    ['a 940 without --year', { form: '940' }, 'filing.prepare.year_invalid'],
    ['a 940 of a two-digit year', { form: '940', year: '26' }, 'filing.prepare.year_invalid'],
    ['a 940 with --quarter', { form: '940', year: '2026', quarter: '2026-Q4' }, 'filing.prepare.quarter_not_for_940'],
  ])('refuses %s with exit 2 by key', (_, opts, key) => {
    expect(refusal(opts)).toEqual({ exit: 2, key });
  });
});

const sample = (): ReturnType<typeof form941Lines> =>
  form941Lines({
    employees: 1, wages: '20000.00', fit: '2400.00',
    ss: { wages: '20000.00', employee: '1240.00', employer: '1240.00' },
    medicare: { wages: '20000.00', employee: '290.00', employer: '290.00' },
    additionalMedicare: { wages: '0', employee: '0' }, deposits: '5000.00',
    rates: {
      ssRateEmployee: 0.062, ssRateEmployer: 0.062, medicareRateEmployee: 0.0145, medicareRateEmployer: 0.0145,
      additionalMedicareRate: 0.009, additionalMedicareThreshold: 200000,
    },
  });

describe('form941Rows', () => {
  it('prints lines 1 to 16 in the form’s order, column 1 only where a rate applies', () => {
    const lines = form941Lines({
      employees: 1, wages: '20000.00', fit: '2400.00',
      ss: { wages: '20000.00', employee: '1240.00', employer: '1240.00' },
      medicare: { wages: '20000.00', employee: '290.00', employer: '290.00' },
      additionalMedicare: { wages: '0', employee: '0' }, deposits: '5000.00',
      rates: {
        ssRateEmployee: 0.062, ssRateEmployer: 0.062, medicareRateEmployee: 0.0145, medicareRateEmployer: 0.0145,
        additionalMedicareRate: 0.009, additionalMedicareThreshold: 200000,
      },
    });
    const line16 = { box: 2 as const, months: [2730, 2730, 0] as [number, number, number], schedule_b: null, total: 5460 };
    const form = { ...lines, line_16: line16, tax_year: 2026, quarter: 1, employer: { ein: '', name: '' }, findings: [], filing: { id: 'x', action: 'created' } } as Form941Data;
    const rows = form941Rows(form);
    expect(rows.map((r) => r.line)).toEqual(
      ['1', '2', '3', '4', '5a', '5b', '5c', '5d', '5e', '5f', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15',
        '16', '16', '16', '16', '16']
    );
    expect(rows.find((r) => r.line === '5a')).toEqual({ line: '5a', column_1: '20000.00', column_2: '2480.00' });
    expect(rows.find((r) => r.line === '12')).toEqual({ line: '12', column_1: '', column_2: '5460.00' });
    expect(rows.find((r) => r.line === '14')).toEqual({ line: '14', column_1: '', column_2: '460.00' });
    expect(rows.find((r) => r.line === '4')?.column_2).toBe('');
    // MNE-001-980 part 2: the box checked, then each month of the quarter and its total.
    expect(rows.slice(20)).toEqual([
      { line: '16', column_1: '', column_2: '2' },
      { line: '16', column_1: '2026-01', column_2: '2730.00' },
      { line: '16', column_1: '2026-02', column_2: '2730.00' },
      { line: '16', column_1: '2026-03', column_2: '0.00' },
      { line: '16', column_1: '2026-Q1', column_2: '5460.00' },
    ]);
  });

  it('box 3 prints Schedule B: one row B per day wages were paid, then the quarter’s total (MNE-001-980 part 2)', () => {
    const line16 = {
      box: 3 as const, months: null, total: 105460,
      schedule_b: [{ day: '2026-01-30', liability: 2730 }, { day: '2026-02-27', liability: 2730 }, { day: '2026-03-13', liability: 100000 }],
    };
    const rows = form941Rows({ ...sample(), line_16: line16, tax_year: 2026, quarter: 1 } as Form941Data);
    expect(rows.slice(20)).toEqual([
      { line: '16', column_1: '', column_2: '3' },
      { line: 'B', column_1: '2026-01-30', column_2: '2730.00' },
      { line: 'B', column_1: '2026-02-27', column_2: '2730.00' },
      { line: 'B', column_1: '2026-03-13', column_2: '100000.00' },
      { line: 'B', column_1: '2026-Q1', column_2: '105460.00' },
    ]);
  });

  it('box 1 without a record prints only the box', () => {
    const rows = form941Rows({ ...sample(), line_16: { box: 1, months: null, schedule_b: null, total: null }, tax_year: 2026, quarter: 4 } as Form941Data);
    expect(rows.slice(20)).toEqual([{ line: '16', column_1: '', column_2: '1' }]);
  });
});

describe('form940Rows', () => {
  it('prints lines 3 to 17 in the form’s order, the boxes of line 4 as X, Part 5 blank at 500.00 or less', () => {
    const NO = { a_fringe_benefits: false, b_group_term_life: false, c_retirement_pension: false, d_dependent_care: false, e_other: false };
    const lines = form940Lines({
      rows: [{ employee: 'Joan', quarter: 2, payments: '44000.00', exempt: '2000.00' }],
      boxes: { ...NO, a_fringe_benefits: true }, booked: '42.00', deposits: '0', wageBase: 7000, netRate: 0.006,
    });
    const form = { ...lines, tax_year: 2026, employer: { ein: '', name: '' }, findings: [], filing: { id: 'x', action: 'created' } } as Form940Data;
    const rows = form940Rows(form);
    expect(rows.map((r) => r.line)).toEqual(
      ['3', '4', '4a', '4b', '4c', '4d', '4e', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16a', '16b', '16c', '16d', '17']
    );
    const amount = (line: string): unknown => rows.find((r) => r.line === line)?.amount;
    expect([amount('3'), amount('4'), amount('4a'), amount('4c'), amount('5'), amount('7'), amount('8'), amount('14')])
      .toEqual(['44000.00', '2000.00', 'X', '', '35000.00', '7000.00', '42.00', '42.00']);
    expect([amount('16a'), amount('16d'), amount('17')]).toEqual(['', '', '']);
  });
});

describe('mnemosine filing prepare, help by key', () => {
  it('the lane finds no description without key in the family', () => {
    expect(unkeyedInFamilies(['filing'])).toEqual([]);
  });

  it('speaks by key, in Spanish too, under its alias preparar', () => {
    const leaf = node('filing prepare');
    expectEveryKeyInFormat(describedIn(leaf), 'filing');
    expectSpanishHelp('filing prepare', 'help.filing.prepare.description');
    expectSpanishHelp('filing prepare', 'help.filing.prepare.option.quarter');
    expectSpanishHelp('filing prepare', 'help.filing.prepare.option.year');
    resetLanguage();
    expect(leaf.aliases()).toEqual(['preparar']);
  });

  it('is a write the agent cannot call, with --form, --quarter, --year and --json and no idempotency key', () => {
    const leaf = node('filing prepare');
    expect(riskOf(leaf)).toMatchObject({ risk: 'escritura', agentAllowed: false });
    const longs = leaf.options.map((o) => o.long);
    expect(longs).toEqual(expect.arrayContaining(['--form', '--quarter', '--year', '--json', '--entity']));
    expect(longs).not.toContain('--idempotency-key');
  });
});
