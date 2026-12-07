import { afterEach, describe, expect, it } from 'vitest';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { parseW2Prepare, w2Rows } from '../../src/cli/w2-prepare-command.js';
import { CliError } from '../../src/cli/kernel/cli-error.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import type { W2Data } from '../../src/services/payroll/usa/forms/w2-generator.js';
import { describedIn, expectEveryKeyInFormat, expectSpanishHelp, node, unkeyedInFamilies } from './helpers/help-by-key.js';

// ============================================================
// MNE-001-982 (#1084), part 1 · `mnemosine w2 prepare`
//
// The flags become the worker and the year, or the first one that fails is
// refused by key with exit 2 before any query; the rows are the W-2's boxes
// in order (General Instructions for Forms W-2 and W-3 (2026),
// https://www.irs.gov/pub/irs-pdf/iw2w3.pdf, read 2026-12-02): box a masked,
// 12a to 12d each with its code («D 5300.00»), the three checkboxes of 13,
// 14a (box 14 «has been split into box 14a and box 14b»), and 15 to 20 only
// when the W-2 carries them. The figures are the service's, run against
// Postgres in mne-001-982-w2-boxes.int.spec.ts.
// ============================================================

afterEach(() => resetLanguage());

const refusal = (opts: Record<string, unknown>): { exit: number; key: string | undefined } => {
  try {
    parseW2Prepare(opts);
  } catch (e) {
    const err = e as CliError;
    return { exit: err.exitCode, key: err.key };
  }
  throw new Error('expected a refusal');
};

describe('parseW2Prepare', () => {
  it('turns --employee and --year into the worker and the year', () => {
    expect(parseW2Prepare({ employee: ' E-0042 ', year: '2026' })).toEqual({ employee: 'E-0042', year: 2026 });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['no --employee', { year: '2026' }, 'w2.prepare.employee_required'],
    ['a blank --employee', { employee: '  ', year: '2026' }, 'w2.prepare.employee_required'],
    ['no --year', { employee: 'E-0042' }, 'w2.prepare.year_invalid'],
    ['a two-digit year', { employee: 'E-0042', year: '26' }, 'w2.prepare.year_invalid'],
    ['a quarter', { employee: 'E-0042', year: '2026-Q4' }, 'w2.prepare.year_invalid'],
  ])('refuses %s with exit 2 by key', (_, opts, key) => {
    expect(refusal(opts)).toEqual({ exit: 2, key });
  });
});

/** The Texas worker of the integration spec, by hand: 10,000.00 with 401(k), HSA, Roth and health lines. */
const texan = (): W2Data => ({
  tax_year: 2026,
  employer: { ein: '00-0000982', name: 'Sample Co', address: '1 Main St, Austin, TX, 78701' },
  employee: { ssn: '000-00-0982', first_name: 'Worker', last_name: 'Synthetic', address: '' },
  box_1_wages: 8400, box_2_fit_withheld: 700, box_3_ss_wages: 8800, box_4_ss_withheld: 545.6,
  box_5_medicare_wages: 8800, box_6_medicare_withheld: 127.6,
  box_12: [{ code: 'D', amount: 400 }, { code: 'W', amount: 1500 }, { code: 'AA', amount: 300 }, { code: 'DD', amount: 800 }],
  box_13: { statutory_employee: false, retirement_plan: true, third_party_sick_pay: false },
  box_14: [],
  box_15_state: '', box_16_state_wages: 0, box_17_state_tax: 0,
  box_18_local_wages: 0, box_19_local_tax: 0, box_20_locality: '',
});

describe('w2Rows', () => {
  it('prints a to f, 1 to 6, 12a to 12d with their codes and the three boxes of 13; a Texas worker has no 15 to 20', () => {
    const rows = w2Rows(texan());
    expect(rows.map((r) => r.box)).toEqual(['a', 'b', 'c', 'e', 'f', '1', '2', '3', '4', '5', '6', '12a', '12b', '12c', '12d', '13', '13', '13']);
    expect(rows[0]).toEqual({ box: 'a', code: '', amount: 'XXX-XX-0982' });
    expect(rows[2].amount).toBe('Sample Co, 1 Main St, Austin, TX, 78701');
    expect(rows.slice(11, 15)).toEqual([
      { box: '12a', code: 'D', amount: '400.00' }, { box: '12b', code: 'W', amount: '1500.00' },
      { box: '12c', code: 'AA', amount: '300.00' }, { box: '12d', code: 'DD', amount: '800.00' },
    ]);
    expect(rows.slice(15)).toEqual([
      { box: '13', code: 'statutory employee', amount: '' },
      { box: '13', code: 'retirement plan', amount: 'X' },
      { box: '13', code: 'third-party sick pay', amount: '' },
    ]);
    expect(JSON.stringify(rows)).not.toContain('000-00-0982');
  });

  it('prints 14a and, where the W-2 carries them, 15 to 17 and 18 to 20', () => {
    const rows = w2Rows({
      ...texan(), box_12: [], box_14: [{ label: 'SDI', amount: 60 }],
      box_15_state: 'NY', box_16_state_wages: 6000, box_17_state_tax: 300,
      box_18_local_wages: 5000, box_19_local_tax: 150, box_20_locality: 'NYC',
    });
    expect(rows.slice(14)).toEqual([
      { box: '14a', code: 'SDI', amount: '60.00' },
      { box: '15', code: '', amount: 'NY' }, { box: '16', code: '', amount: '6000.00' }, { box: '17', code: '', amount: '300.00' },
      { box: '18', code: '', amount: '5000.00' }, { box: '19', code: '', amount: '150.00' }, { box: '20', code: '', amount: 'NYC' },
    ]);
  });

  it('names the checkboxes of 13 in Spanish too', () => {
    setLanguage('es');
    expect(w2Rows(texan()).slice(15).map((r) => r.code)).toEqual(['empleado estatutario', 'plan de retiro', 'pago por enfermedad de terceros']);
  });
});

describe('mnemosine w2 prepare, help by key', () => {
  it('the lane finds no description without key in the family', () => {
    expect(unkeyedInFamilies(['w2'])).toEqual([]);
  });

  it('speaks by key, in Spanish too, under its alias preparar', () => {
    const leaf = node('w2 prepare');
    expectEveryKeyInFormat(describedIn(node('w2')), 'w2');
    expectSpanishHelp('w2 prepare', 'help.w2.prepare.description');
    expectSpanishHelp('w2 prepare', 'help.w2.prepare.option.employee');
    expectSpanishHelp('w2 prepare', 'help.w2.prepare.option.year');
    resetLanguage();
    expect(leaf.aliases()).toEqual(['preparar']);
  });

  it('is a write the agent cannot call, with --employee, --year and --json and no idempotency key', () => {
    const leaf = node('w2 prepare');
    expect(riskOf(leaf)).toMatchObject({ risk: 'escritura', agentAllowed: false });
    const longs = leaf.options.map((o) => o.long);
    expect(longs).toEqual(expect.arrayContaining(['--employee', '--year', '--json', '--entity']));
    expect(longs).not.toContain('--idempotency-key');
  });
});
