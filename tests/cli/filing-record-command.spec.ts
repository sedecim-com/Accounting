import { afterEach, describe, expect, it } from 'vitest';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { creditsLeftOutCell, creditsLeftOutNotes, leftWithoutEffectNotes, parseFilingCorrect, parseFilingRecord } from '../../src/cli/filing-record-command.js';
import { creditsLeftOut, type FiledReturnCredit } from '../../src/services/fiscal/filed-returns.js';
import { setLanguage } from '../../src/i18n/index.js';
import { CliError } from '../../src/cli/kernel/cli-error.js';
import { resetLanguage } from '../../src/i18n/index.js';
import { describedIn, expectEveryKeyInFormat, expectSpanishHelp, node, unkeyedInFamilies } from './helpers/help-by-key.js';

// ============================================================
// MNE-001-577 (#308, part 3/3) · `mnemosine filing record`
//
// The flags become the filing recordFiledReturn takes, or the first one that
// fails is refused by key with exit 2, before any query. The leaf is a write
// the agent cannot call, and its help speaks by key in en and es. The rules
// of the return itself are the service's (tests/services/fiscal), and the
// whole leaf runs against Postgres in mne-001-577-filing-record.int.spec.ts.
//
// MNE-001-629 · `mnemosine filing correct` is the same leaf for an amended
// return: the same flags, and `--replaces`, the acuse of the return in force
// it replaces. It runs against Postgres in mne-001-629-filing-correct.int.spec.ts.
// ============================================================

afterEach(() => resetLanguage());

/** The August return of the plan: 8,000.00 of IVA less 3,000.00 credited from July = 5,000.00 payable. */
const AUGUST = {
  form: 'iva', period: '2026-08', filedOn: '2026-09-15', acuse: 'OP-SYN-0801', captureLine: 'LC-SYN-0801',
  payable: '5000.00', paid: '5000.00', paidOn: '2026-09-16', credit: ['OP-SYN-0701:3000.00'],
};

const refusal = (
  opts: Record<string, unknown>, parse: (o: Record<string, unknown>) => unknown = parseFilingRecord
): { exit: number; key: string | undefined } => {
  try {
    parse(opts);
  } catch (e) {
    const err = e as CliError;
    return { exit: err.exitCode, key: err.key };
  }
  throw new Error('expected a refusal');
};

describe('parseFilingRecord', () => {
  it('turns the August flags into the monthly IVA filing, credits in order', () => {
    expect(parseFilingRecord({ ...AUGUST, credit: ['OP-SYN-0601:1200', 'OP-SYN-0701:2000.00'] })).toEqual({
      obligation: 'iva_monthly', period: '2026-08', filedOn: '2026-09-15', acknowledgementNumber: 'OP-SYN-0801',
      captureLine: 'LC-SYN-0801', amountPayable: '5000.00', amountPaid: '5000.00', paidOn: '2026-09-16',
      credits: [
        { sourceAcknowledgement: 'OP-SYN-0601', amount: '1200' },
        { sourceAcknowledgement: 'OP-SYN-0701', amount: '2000.00' },
      ],
    });
  });

  it('a balance in favour with no payment and no credit leaves those fields out', () => {
    expect(parseFilingRecord({ form: 'IVA', period: '2026-07', filedOn: '2026-08-14', acuse: ' OP-SYN-0701 ', inFavor: '5000' }))
      .toEqual({
        obligation: 'iva_monthly', period: '2026-07', filedOn: '2026-08-14', acknowledgementNumber: 'OP-SYN-0701',
        balanceInFavor: '5000',
      });
  });

  it('MNE-001-912 · --form isr is the provisional ISR return of the record', () => {
    expect(parseFilingRecord({ ...AUGUST, form: 'ISR', credit: undefined })).toEqual({
      obligation: 'isr_provisional', period: '2026-08', filedOn: '2026-09-15', acknowledgementNumber: 'OP-SYN-0801',
      captureLine: 'LC-SYN-0801', amountPayable: '5000.00', amountPaid: '5000.00', paidOn: '2026-09-16',
    });
  });

  it('MNE-001-912 part 2 · the DIOT and the electronic accounting state no amount; a shared submission is said', () => {
    const filed = { period: '2026-06', filedOn: '2026-07-17', acuse: 'OP-SYN-X' };
    const base = { period: '2026-06', filedOn: '2026-07-17', acknowledgementNumber: 'OP-SYN-X' };
    expect(parseFilingRecord({ ...filed, form: 'diot' })).toEqual({ ...base, obligation: 'diot' });
    expect(parseFilingRecord({ ...filed, form: 'e-accounting' })).toEqual({ ...base, obligation: 'e_accounting' });
    expect(parseFilingRecord({ ...filed, form: 'ieps', payable: '80.00', sameSubmission: true }))
      .toEqual({ ...base, obligation: 'ieps_monthly', amountPayable: '80.00', sameSubmission: true });
  });

  it('MNE-001-912 part 2 · --form withholdings is the remittance of the month, with the part of it that is IVA', () => {
    const march = { form: 'withholdings', period: '2026-03', filedOn: '2026-04-17', acuse: 'OP-SYN-RET0301', payable: '2067.00', withheldVat: '1067.00' };
    expect(parseFilingRecord(march)).toEqual({
      obligation: 'withholdings', period: '2026-03', filedOn: '2026-04-17', acknowledgementNumber: 'OP-SYN-RET0301',
      amountPayable: '2067.00', withheldVatPayable: '1067.00',
    });
    expect(parseFilingRecord({ ...march, withheldVat: '0' })).toMatchObject({ withheldVatPayable: '0' });
    expect(refusal({ ...march, withheldVat: undefined })).toEqual({ exit: 2, key: 'filing.record.withheld_vat_required' });
    expect(refusal({ ...march, withheldVat: '-1' })).toEqual({ exit: 2, key: 'filing.record.amount_invalid' });
  });

  it('MNE-001-1266 · each of the new forms takes its own period, and the payroll tax its state', () => {
    const paid = { filedOn: '2027-03-30', acuse: 'OP-SYN-Y', payable: '10.00' };
    const base = { filedOn: '2027-03-30', acknowledgementNumber: 'OP-SYN-Y', amountPayable: '10.00' };
    expect(parseFilingRecord({ ...paid, form: 'isr-annual', period: 'fy2026' })).toEqual({ ...base, obligation: 'isr_annual', period: 'FY2026' });
    expect(parseFilingRecord({ ...paid, form: 'imss', period: '2026-08' })).toEqual({ ...base, obligation: 'imss_fees', period: '2026-08' });
    expect(parseFilingRecord({ ...paid, form: 'rcv', period: '2026-B4' })).toEqual({ ...base, obligation: 'imss_retirement_fees', period: '2026-B4' });
    expect(parseFilingRecord({ ...paid, form: 'infonavit', period: '2026-b4' })).toEqual({ ...base, obligation: 'infonavit', period: '2026-B4' });
    expect(parseFilingRecord({ ...paid, form: 'isn', period: '2026-Q3', state: ' nle ' }))
      .toEqual({ ...base, obligation: 'state_payroll_tax', period: '2026-Q3', stateCode: 'NLE' });
  });

  it('a return at zero is stated with --payable 0', () => {
    expect(parseFilingRecord({ ...AUGUST, payable: '0', paid: undefined, paidOn: undefined, credit: undefined }))
      .toMatchObject({ amountPayable: '0' });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['no --form', { form: undefined }, 'filing.record.form_invalid'],
    ['a return this leaf does not record', { form: 'annual' }, 'filing.record.form_invalid'],
    ['an amount on a return that only informs', { form: 'diot' }, 'filing.record.informative_amount'],
    ['no --period', { period: undefined }, 'filing.record.period_invalid'],
    ['a period that is not a month', { period: '2026-13' }, 'filing.record.period_invalid'],
    ['a period of another form', { period: '2026-B4' }, 'filing.record.period_invalid'],
    ['a state on a return that has none', { state: 'JAL' }, 'filing.record.state_only_isn'],
    ['a payroll tax without --state', { form: 'isn' }, 'filing.record.state_invalid'],
    ['no --filed-on', { filedOn: undefined }, 'filing.record.date_invalid'],
    ['a filing date that is not a day', { filedOn: '2026-02-30' }, 'filing.record.date_invalid'],
    ['no --acuse', { acuse: undefined }, 'filing.record.acuse_required'],
    ['an acuse of spaces', { acuse: '   ' }, 'filing.record.acuse_required'],
    ['a blank capture line', { captureLine: ' ' }, 'filing.record.capture_line_blank'],
    ['--payable and --in-favor together', { inFavor: '0' }, 'filing.record.result_both'],
    ['neither --payable nor --in-favor', { payable: undefined }, 'filing.record.result_required'],
    ['three decimals', { payable: '5000.001' }, 'filing.record.amount_invalid'],
    ['a negative balance', { payable: undefined, inFavor: '-1' }, 'filing.record.amount_invalid'],
    ['--paid without --paid-on', { paidOn: undefined }, 'filing.record.payment_incomplete'],
    ['--paid-on without --paid', { paid: undefined }, 'filing.record.payment_incomplete'],
    ['a payment date that is not a day', { paidOn: '2026-09-31' }, 'filing.record.date_invalid'],
    ['a paid amount with a comma', { paid: '5,000.00' }, 'filing.record.amount_invalid'],
    ['a credit without its amount', { credit: ['OP-SYN-0701'] }, 'filing.record.credit_invalid'],
    ['a credit without its acuse', { credit: [':3000.00'] }, 'filing.record.credit_invalid'],
    ['a credit whose amount is not one', { credit: ['OP-SYN-0701:tres mil'] }, 'filing.record.credit_invalid'],
  ])('refuses %s with exit 2 by key', (_, change, key) => {
    expect(refusal({ ...AUGUST, ...change })).toEqual({ exit: 2, key });
  });
});

describe('parseFilingCorrect', () => {
  /** August amended on 2026-10-02: 8,500.00 of IVA less the same 3,000.00 = 5,500.00 payable; 500.00 more paid. */
  const AMENDED = {
    ...AUGUST, filedOn: '2026-10-02', acuse: 'OP-SYN-0802', captureLine: 'LC-SYN-0802', payable: '5500.00',
    paid: '500.00', paidOn: '2026-10-02', replaces: ' OP-SYN-0801 ',
  };

  it('is the filing of the same flags, naming the return it replaces', () => {
    expect(parseFilingCorrect(AMENDED)).toEqual({
      obligation: 'iva_monthly', period: '2026-08', filedOn: '2026-10-02', acknowledgementNumber: 'OP-SYN-0802',
      captureLine: 'LC-SYN-0802', amountPayable: '5500.00', amountPaid: '500.00', paidOn: '2026-10-02',
      credits: [{ sourceAcknowledgement: 'OP-SYN-0701', amount: '3000.00' }], replacesAcknowledgement: 'OP-SYN-0801',
    });
  });

  it('MNE-001-748 · --without-effect is a filing with no figure, and says what stays for the person', () => {
    expect(parseFilingCorrect({ form: 'isr-annual', period: 'FY2025', filedOn: '2026-05-04', acuse: 'OP-SYN-A2', replaces: 'OP-SYN-A1', withoutEffect: true }))
      .toEqual({
        obligation: 'isr_annual', period: 'FY2025', filedOn: '2026-05-04', acknowledgementNumber: 'OP-SYN-A2', withoutEffect: true,
        replacesAcknowledgement: 'OP-SYN-A1',
      });
    expect(leftWithoutEffectNotes(undefined, 'OP-SYN-A1')).toEqual([]);
    expect(leftWithoutEffectNotes({ amountPaid: '0.00', refundRequested: '0.00' }, 'OP-SYN-A1')).toEqual([]);
    const both = { amountPaid: '900.00', refundRequested: '70.00' };
    setLanguage('en');
    expect(leftWithoutEffectNotes(both, 'OP-SYN-A1')).toEqual([
      expect.stringContaining('900.00 was paid with OP-SYN-A1'), expect.stringContaining('refund of the balance of OP-SYN-A1, 70.00'),
    ]);
    setLanguage('es');
    expect(leftWithoutEffectNotes(both, 'OP-SYN-A1')).toEqual([
      expect.stringContaining('pago de lo indebido'), expect.stringContaining('devolución del saldo de OP-SYN-A1, 70.00'),
    ]);
    resetLanguage();
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['no --replaces', { replaces: undefined }, 'filing.correct.replaces_required'],
    ['a --replaces of spaces', { replaces: '  ' }, 'filing.correct.replaces_required'],
    ['a flag of the return itself', { period: '2026-13' }, 'filing.record.period_invalid'],
    ['MNE-001-748 · a figure with --without-effect', { withoutEffect: true }, 'filing.correct.without_effect_amount'],
  ])('refuses %s with exit 2 by key', (_, change, key) => {
    expect(refusal({ ...AMENDED, ...change }, parseFilingCorrect)).toEqual({ exit: 2, key });
  });
});

// MNE-001-749 · August credited June's 2,000.00 and 3,000.00 of July; its amendment is compared with it.
describe('filing correct, a credit the amendment leaves out or lowers', () => {
  const credit = (sourceAcknowledgement: string, sourcePeriod: string, amount: string): FiledReturnCredit =>
    ({ sourceAcknowledgement, sourcePeriod, amount });
  const AUGUST_CREDITS = [credit('OP-SYN-0601', '2026-06', '2000.00'), credit('OP-SYN-0701', '2026-07', '3000.00')];

  it('an omitted credit is a warning naming its acuse, the 2,000.00 the replaced return took and the 0.00 of this one', () => {
    const left = creditsLeftOut(AUGUST_CREDITS, [credit('OP-SYN-0701', '2026-07', '3000.00')]);
    expect(left).toEqual([{ sourcePeriod: '2026-06', sourceAcknowledgement: 'OP-SYN-0601', replaced: '2000.00', amended: '0.00' }]);
    expect(creditsLeftOutCell(left)).toBe('OP-SYN-0601:2000.00->0.00');
    setLanguage('es');
    expect(creditsLeftOutNotes(left, 'OP-SYN-0801')).toEqual([
      'Aviso: la declaración OP-SYN-0801, que ésta sustituye, acreditó 2000.00 del saldo de 2026-06 (OP-SYN-0601); esta ' +
        'complementaria acredita 0.00. Una complementaria vuelve a decir cada acreditamiento (CFF art. 32): lo que deja fuera ' +
        'se lee otra vez como disponible. Si eso es lo que corrige, no hace falta nada más.',
    ]);
  });

  it('a lowered credit is a warning with both amounts', () => {
    const left = creditsLeftOut(AUGUST_CREDITS, [credit('OP-SYN-0601', '2026-06', '2000.00'), credit('OP-SYN-0701', '2026-07', '2500')]);
    expect(left).toEqual([{ sourcePeriod: '2026-07', sourceAcknowledgement: 'OP-SYN-0701', replaced: '3000.00', amended: '2500.00' }]);
    expect(creditsLeftOutNotes(left, 'OP-SYN-0801')[0]).toContain(
      'OP-SYN-0801, which it replaces, credited 3000.00 of the 2026-07 balance (OP-SYN-0701); this amended return credits 2500.00');
  });

  it('the same credits, or more, or one moved to the amended return of the same month, warn of nothing', () => {
    expect(creditsLeftOut(AUGUST_CREDITS, AUGUST_CREDITS)).toEqual([]);
    expect(creditsLeftOut(AUGUST_CREDITS, [credit('OP-SYN-0601', '2026-06', '2000.00'), credit('OP-SYN-0702', '2026-07', '3000.01')]))
      .toEqual([]);
    expect(creditsLeftOut([], [credit('OP-SYN-0701', '2026-07', '1.00')])).toEqual([]);
    expect(creditsLeftOutCell([])).toBe('');
    expect(creditsLeftOutNotes([], 'OP-SYN-0801')).toEqual([]);
  });
});

describe('mnemosine filing, help by key', () => {
  it('the lane finds no description without key in the family', () => {
    expect(unkeyedInFamilies(['filing'])).toEqual([]);
  });

  it('every description has a key in the decided format, or a generic cli.* key', () => {
    const described = describedIn(node('filing record'));
    expect(described.length).toBeGreaterThan(11);
    expectEveryKeyInFormat(described, 'filing');
  });

  it('the leaf shows its description, --acuse and --credit in Spanish', () => {
    expectSpanishHelp('filing record', 'help.filing.record.description');
    expectSpanishHelp('filing record', 'help.filing.record.option.acuse');
    expectSpanishHelp('filing record', 'help.filing.record.option.credit');
  });

  it('the leaf is a write the agent cannot call, with --dry-run and --yes, and no idempotency key', () => {
    const leaf = node('filing record');
    expect(riskOf(leaf)).toMatchObject({ risk: 'escritura', agentAllowed: false });
    const longs = leaf.options.map((o) => o.long);
    expect(longs).toEqual(expect.arrayContaining(['--dry-run', '--yes', '--json']));
    expect(longs).not.toContain('--idempotency-key');
    expect(longs).not.toContain('--replaces');
  });

  it('filing correct speaks by key, and is a write the agent cannot call, with --replaces and no idempotency key', () => {
    const leaf = node('filing correct');
    const described = describedIn(leaf);
    expect(described.length).toBeGreaterThan(12);
    expectEveryKeyInFormat(described, 'filing');
    expectSpanishHelp('filing correct', 'help.filing.correct.description');
    expectSpanishHelp('filing correct', 'help.filing.correct.option.replaces');
    resetLanguage();
    expect(leaf.aliases()).toEqual(['corregir']);
    expect(riskOf(leaf)).toMatchObject({ risk: 'escritura', agentAllowed: false });
    const longs = leaf.options.map((o) => o.long);
    expect(longs).toEqual(expect.arrayContaining(['--replaces', '--dry-run', '--yes', '--json', '--credit']));
    expect(longs).not.toContain('--idempotency-key');
  });
});
