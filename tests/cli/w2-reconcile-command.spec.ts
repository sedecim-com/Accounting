import { afterEach, describe, expect, it } from 'vitest';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { parseW2Reconcile, reconcileRows } from '../../src/cli/w2-reconcile-command.js';
import { CliError } from '../../src/cli/kernel/cli-error.js';
import { resetLanguage, setLanguage, t } from '../../src/i18n/index.js';
import type { W3Reconciliation } from '../../src/services/payroll/usa/forms/w3-generator.js';
import { describedIn, expectEveryKeyInFormat, expectSpanishHelp, node, unkeyedInFamilies } from './helpers/help-by-key.js';

// ============================================================
// MNE-001-982 (#1084), part 2 · `mnemosine w2 reconcile`
//
// --year becomes the year or is refused by key with exit 2 before any query;
// the rows are the reconciliation's lines in the order of the General
// Instructions for Forms W-2 and W-3 (2026), https://www.irs.gov/pub/irs-pdf/iw2w3.pdf,
// read 2026-12-07 (box 1 against line 2, then boxes 2, 3, 5, 7, and 4 and 6),
// each with its difference. The figures and the exit code are the service's,
// run against Postgres in mne-001-982-w3-reconcile.int.spec.ts.
// ============================================================

afterEach(() => resetLanguage());

const refusal = (opts: Record<string, unknown>): { exit: number; key: string | undefined } => {
  try {
    parseW2Reconcile(opts);
  } catch (e) {
    const err = e as CliError;
    return { exit: err.exitCode, key: err.key };
  }
  throw new Error('expected a refusal');
};

describe('parseW2Reconcile', () => {
  it('turns --year into the year', () => {
    expect(parseW2Reconcile({ year: ' 2026 ' })).toBe(2026);
  });

  it.each<[string, Record<string, unknown>]>([
    ['no --year', {}],
    ['a two-digit year', { year: '26' }],
    ['a quarter', { year: '2026-Q4' }],
  ])('refuses %s with exit 2 by key', (_, opts) => {
    expect(refusal(opts)).toEqual({ exit: 2, key: 'w2.reconcile.year_invalid' });
  });
});

/** The integration spec's year with 25.00 planted on Q2's line 3. */
const planted = (): W3Reconciliation => ({
  tax_year: 2026, quarters: ['Q1', 'Q2', 'Q3', 'Q4'], missing_quarters: [], foots: false,
  lines: [
    { item: 'wages', w3_box: '1', form_941_line: '2', w3: '19000.00', form_941: '19000.00', difference: '0.00' },
    { item: 'fit', w3_box: '2', form_941_line: '3', w3: '1200.00', form_941: '1225.00', difference: '-25.00' },
    { item: 'ss_wages', w3_box: '3', form_941_line: '5a', w3: '19000.00', form_941: '19000.00', difference: '0.00' },
    { item: 'medicare_wages', w3_box: '5', form_941_line: '5c', w3: '19000.00', form_941: '19000.00', difference: '0.00' },
    { item: 'ss_tips', w3_box: '7', form_941_line: '5b', w3: '0.00', form_941: '0.00', difference: '0.00' },
    { item: 'withheld', w3_box: '4 + 6', form_941_line: '5a–5d employee share + 7', w3: '1453.50', form_941: '1453.50', difference: '0.00' },
  ],
});

describe('reconcileRows', () => {
  it('prints each line with its W-3 box, its 941 line and the difference', () => {
    const rows = reconcileRows(planted());
    expect(rows.map((r) => [r.w3_box, r.form_941_line, r.difference].join(' | '))).toEqual([
      '1 | 2 | 0.00', '2 | 3 | -25.00', '3 | 5a | 0.00', '5 | 5c | 0.00', '7 | 5b | 0.00', '4 + 6 | 5a–5d employee share + 7 | 0.00',
    ]);
    expect(rows[1]).toEqual({
      line: 'federal income tax withheld', w3_box: '2', form_941_line: '3', w3: '1200.00', form_941: '1225.00', difference: '-25.00',
    });
  });

  it('names the lines in Spanish too', () => {
    setLanguage('es');
    expect(reconcileRows(planted()).map((r) => r.line)).toEqual([
      'sueldos, propinas y otras compensaciones', 'impuesto federal sobre la renta retenido', 'sueldos del Seguro Social',
      'sueldos y propinas de Medicare', 'propinas del Seguro Social', 'Seguro Social y Medicare retenidos',
    ]);
  });
});

describe('the refusal of a W-3 with a worker missing', () => {
  it('names the workers, counts the rest, in both languages', () => {
    const params = { year: '2026', count: 12, workers: 'Carla Missing (US-982-RC)', more: 2 };
    expect(t('payroll.w3.missing_w2', params, 'en')).toContain('12 workers paid by approved runs have no W-2: Carla Missing (US-982-RC) and 2 more.');
    expect(t('payroll.w3.missing_w2', { ...params, count: 1, more: 0 }, 'es')).toContain('1 trabajador pagado en una corrida aprobada no tiene W-2: Carla Missing (US-982-RC).');
  });
});

describe('mnemosine w2 reconcile, help by key', () => {
  it('the lane finds no description without key in the family', () => {
    expect(unkeyedInFamilies(['w2'])).toEqual([]);
  });

  it('speaks by key, in Spanish too, under its alias conciliar', () => {
    expectEveryKeyInFormat(describedIn(node('w2')), 'w2');
    expectSpanishHelp('w2 reconcile', 'help.w2.reconcile.description');
    expectSpanishHelp('w2 reconcile', 'help.w2.reconcile.option.year');
    resetLanguage();
    expect(node('w2 reconcile').aliases()).toEqual(['conciliar']);
  });

  it('is a read the agent may run, with --year, --entity and --json', () => {
    const leaf = node('w2 reconcile');
    expect(riskOf(leaf)).toMatchObject({ risk: 'lectura', agentAllowed: true });
    expect(leaf.options.map((o) => o.long)).toEqual(expect.arrayContaining(['--year', '--json', '--entity']));
  });
});
