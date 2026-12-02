import { afterEach, describe, expect, it } from 'vitest';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { form941Rows, parseFilingPrepare } from '../../src/cli/filing-prepare-command.js';
import { CliError } from '../../src/cli/kernel/cli-error.js';
import { resetLanguage } from '../../src/i18n/index.js';
import { form941Lines } from '../../src/services/payroll/usa/forms/form-941-generator.js';
import type { Form941Data } from '../../src/services/payroll/usa/forms/form-941-generator.js';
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

  it.each<[string, Record<string, unknown>, string]>([
    ['no --form', { quarter: '2026-Q3' }, 'filing.prepare.form_invalid'],
    ['the 940', { form: '940', quarter: '2026-Q3' }, 'filing.prepare.form_invalid'],
    ['no --quarter', { form: '941' }, 'filing.prepare.quarter_invalid'],
    ['a fifth quarter', { form: '941', quarter: '2026-Q5' }, 'filing.prepare.quarter_invalid'],
    ['a month', { form: '941', quarter: '2026-07' }, 'filing.prepare.quarter_invalid'],
  ])('refuses %s with exit 2 by key', (_, opts, key) => {
    expect(refusal(opts)).toEqual({ exit: 2, key });
  });
});

describe('form941Rows', () => {
  it('prints lines 1 to 15 in the form’s order, column 1 only where a rate applies', () => {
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
    const form = { ...lines, tax_year: 2026, quarter: 1, employer: { ein: '', name: '' }, findings: [], filing: { id: 'x', action: 'created' } } as Form941Data;
    const rows = form941Rows(form);
    expect(rows.map((r) => r.line)).toEqual(
      ['1', '2', '3', '4', '5a', '5b', '5c', '5d', '5e', '5f', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15']
    );
    expect(rows.find((r) => r.line === '5a')).toEqual({ line: '5a', column_1: '20000.00', column_2: '2480.00' });
    expect(rows.find((r) => r.line === '12')).toEqual({ line: '12', column_1: '', column_2: '5460.00' });
    expect(rows.find((r) => r.line === '14')).toEqual({ line: '14', column_1: '', column_2: '460.00' });
    expect(rows.find((r) => r.line === '4')?.column_2).toBe('');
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
    resetLanguage();
    expect(leaf.aliases()).toEqual(['preparar']);
  });

  it('is a write the agent cannot call, with --form, --quarter and --json and no idempotency key', () => {
    const leaf = node('filing prepare');
    expect(riskOf(leaf)).toMatchObject({ risk: 'escritura', agentAllowed: false });
    const longs = leaf.options.map((o) => o.long);
    expect(longs).toEqual(expect.arrayContaining(['--form', '--quarter', '--json', '--entity']));
    expect(longs).not.toContain('--idempotency-key');
  });
});
