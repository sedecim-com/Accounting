import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { getLanguage, t } from '../i18n/index.js';
import { textIn } from '../utils/errors.js';
import { generateForm941, type Form941Data } from '../services/payroll/usa/forms/form-941-generator.js';
import { generateForm940, type Form940Data } from '../services/payroll/usa/forms/form-940-generator.js';
import type { Palette } from './palette.js';
import {
  declareRisk,
  describeCommand,
  emit,
  exitCodeFor,
  legible,
  optionByKey,
  render,
  requireExplicitEntity,
  usageError,
  withContext,
  withOutput,
  type Row,
} from './kernel/index.js';

// ============================================================
// mnemosine filing prepare — MNE-001-980 (#1084), part 1
//
// The Form 941 of a quarter, line by line (1 to 15), from what the entity's
// approved US runs withheld (form-941-generator.ts); part 2, line 16 and
// Schedule B by the day wages were paid. It keeps ONE filing per
// quarter, refreshed until a person files it; a filed one is refused by key.
// MNE-001-981, part 1: the Form 940 of a calendar year (`--form 940 --year`),
// lines 3 to 17 (form-940-generator.ts), one filing per year the same way;
// part 2 adds Part 1 (1a, 1b, 2) and Schedule A after line 17.
// Nothing is sent to the IRS. A write a person answers for: not the agent's.
// ============================================================

export interface FilingPrepareDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  form?: string; quarter?: string; year?: string;
}

const FORMS = ['941', '940'] as const;
const QUARTER = /^(\d{4})-Q([1-4])$/;
const YEAR = /^\d{4}$/;

type Prepared = { form: '941'; year: number; quarter: 1 | 2 | 3 | 4 } | { form: '940'; year: number };

/** `--form 941 --quarter YYYY-QN` or `--form 940 --year YYYY`, or the refusal of the first flag that fails. No query. */
export function parseFilingPrepare(opts: Opts): Prepared {
  const form = FORMS.find((f) => f === opts.form?.trim());
  if (!form) throw usageError({ key: 'filing.prepare.form_invalid', params: { value: opts.form ?? '', forms: FORMS.join(', ') } });
  if (form === '940') {
    const year = opts.year?.trim() ?? '';
    if (!YEAR.test(year)) throw usageError({ key: 'filing.prepare.year_invalid', params: { value: opts.year ?? '' } });
    if (opts.quarter !== undefined) throw usageError({ key: 'filing.prepare.quarter_not_for_940' });
    return { form, year: Number(year) };
  }
  const m = QUARTER.exec(opts.quarter?.trim().toUpperCase() ?? '');
  if (!m) throw usageError({ key: 'filing.prepare.quarter_invalid', params: { value: opts.quarter ?? '' } });
  if (opts.year !== undefined) throw usageError({ key: 'filing.prepare.year_not_for_941' });
  return { form, year: Number(m[1]), quarter: Number(m[2]) as 1 | 2 | 3 | 4 };
}

/**
 * The form as it is printed: line, column 1 (the wages a rate applies to), column 2 (the amount).
 * Line 16 (part 2): the box checked, then the record when the form asks for it: rows 16 by
 * month (YYYY-MM) for a monthly depositor, rows B (Schedule B) by the day wages were paid for
 * a semiweekly one, and the quarter's total (YYYY-QN), which is line 12.
 */
export function form941Rows(f: Form941Data): Row[] {
  const m = (n: number): string => n.toFixed(2);
  const row = (line: string, column2: string, column1 = ''): Row => ({ line, column_1: column1, column_2: column2 });
  const l16 = f.line_16;
  const quarter = `${f.tax_year}-Q${f.quarter}`;
  const month = (i: number): string => `${f.tax_year}-${String((f.quarter - 1) * 3 + i + 1).padStart(2, '0')}`;
  const record: Row[] = l16.total === null ? [] : [
    ...(l16.months ?? []).map((amount, i) => row('16', m(amount), month(i))),
    ...(l16.schedule_b ?? []).map((d) => row('B', m(d.liability), d.day)),
    row(l16.months ? '16' : 'B', m(l16.total), quarter),
  ];
  return [
    row('1', String(f.line_1_num_employees)),
    row('2', m(f.line_2_wages_tips)),
    row('3', m(f.line_3_fit_withheld)),
    row('4', f.line_4_no_ss_medicare ? 'X' : ''),
    row('5a', m(f.line_5a_ss_tax), m(f.line_5a_ss_wages)),
    row('5b', m(f.line_5b_ss_tips_tax), m(f.line_5b_ss_tips)),
    row('5c', m(f.line_5c_medicare_tax), m(f.line_5c_medicare_wages)),
    row('5d', m(f.line_5d_additional_medicare_tax), m(f.line_5d_additional_medicare_wages)),
    row('5e', m(f.line_5e_total_ss_medicare_tax)),
    row('5f', m(f.line_5f_section_3121q_tax)),
    row('6', m(f.line_6_total_taxes_before_adjustments)),
    row('7', m(f.line_7_fractions_of_cents)),
    row('8', m(f.line_8_sick_pay)),
    row('9', m(f.line_9_tips_and_group_term_life)),
    row('10', m(f.line_10_total_taxes_after_adjustments)),
    row('11', m(f.line_11_qualified_small_business_credit)),
    row('12', m(f.line_12_total_taxes_after_adjustments)),
    row('13', m(f.line_13_total_deposits)),
    row('14', m(f.line_14_balance_due)),
    row('15', m(f.line_15_overpayment)),
    row('16', String(l16.box)),
    ...record,
  ];
}

/**
 * The Form 940 as it is printed: line and amount; boxes as X; Part 5 blank at
 * 500.00 or less; then Schedule A: a box per state (step 1) and, for each credit
 * reduction state, its wages, rate and reduction (step 2).
 */
export function form940Rows(f: Form940Data): Row[] {
  const m = (n: number | null | undefined): string => (n === null || n === undefined ? '' : n.toFixed(2));
  const x = (b: boolean): string => (b ? 'X' : '');
  const row = (line: string, amount: string): Row => ({ line, amount });
  const q = f.quarterly_liabilities;
  return [
    row('1a', f.line_1a_state ?? ''),
    row('1b', x(f.line_1b_multi_state)),
    row('2', x(f.line_2_credit_reduction)),
    row('3', m(f.line_3_total_payments)),
    row('4', m(f.line_4_exempt_payments)),
    row('4a', x(f.line_4_boxes.a_fringe_benefits)),
    row('4b', x(f.line_4_boxes.b_group_term_life)),
    row('4c', x(f.line_4_boxes.c_retirement_pension)),
    row('4d', x(f.line_4_boxes.d_dependent_care)),
    row('4e', x(f.line_4_boxes.e_other)),
    row('5', m(f.line_5_payments_over_7000)),
    row('6', m(f.line_6_subtotal)),
    row('7', m(f.line_7_total_taxable_wages)),
    row('8', m(f.line_8_futa_before_adjustments)),
    row('9', m(f.line_9_all_wages_excluded_from_state)),
    row('10', m(f.line_10_some_wages_excluded_or_late)),
    row('11', m(f.line_11_credit_reduction)),
    row('12', m(f.line_12_total_futa)),
    row('13', m(f.line_13_deposits)),
    row('14', m(f.line_14_balance_due)),
    row('15', m(f.line_15_overpayment)),
    row('16a', m(q?.q1)),
    row('16b', m(q?.q2)),
    row('16c', m(q?.q3)),
    row('16d', m(q?.q4)),
    row('17', m(f.line_17_total_liability)),
    ...f.schedule_a.states.map((state) => row(`A ${state}`, 'X')),
    ...f.schedule_a.credit_reduction.flatMap((r) => [
      row(`A ${r.state} wages`, m(r.futa_taxable_wages)),
      row(`A ${r.state} rate`, r.rate),
      row(`A ${r.state} reduction`, m(r.credit_reduction)),
    ]),
  ];
}

export function registerFilingPrepareCommand(program: Command, deps: FilingPrepareDeps): void {
  const family =
    program.commands.find((c) => c.name() === 'filing') ??
    describeCommand(program.command('filing').alias('declaracion'), 'help.filing.description');
  const leaf = describeCommand(family.command('prepare').alias('preparar'), 'help.filing.prepare.description');
  withContext(leaf);
  withOutput(leaf);
  optionByKey(leaf, '--form <form>', 'help.filing.prepare.option.form', { params: { forms: FORMS.join(' | ') } });
  optionByKey(leaf, '--quarter <YYYY-QN>', 'help.filing.prepare.option.quarter');
  optionByKey(leaf, '--year <YYYY>', 'help.filing.prepare.option.year');
  declareRisk(leaf, {
    risk: 'escritura', agent: false,
    writes: 'tax_form_filings (one 941 per entity and quarter, one 940 per entity and year, refreshed until filed)',
  });
  leaf.addHelpText('after', () => `\n${t('help.filing.prepare.footer')}\n`);
  leaf.action(async (opts: Opts) => {
    try {
      const asked = parseFilingPrepare(opts);
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const form: Form941Data | Form940Data = asked.form === '941'
        ? await generateForm941(ctx.tenantId, ctx.entityId, asked.year, asked.quarter)
        : await generateForm940(ctx.tenantId, ctx.entityId, asked.year);
      const language = getLanguage();
      if (opts.json || opts.format === 'json') {
        const shown = { ...form, findings: form.findings.map((h) => ({ ...h, mensaje: textIn(h.mensaje, language) })) };
        emit(JSON.stringify(shown, null, 2) + '\n', opts);
      } else {
        render(asked.form === '941' ? form941Rows(form as Form941Data) : form940Rows(form as Form940Data), { ...opts, idField: 'line' });
      }
      for (const h of form.findings) {
        process.stderr.write(`${t('filing.workpaper.label_warning')} [${asked.form}] ${h.codigo}: ${textIn(h.mensaje, language)}\n`);
      }
      if (legible(opts)) {
        const note = asked.form === '941'
          ? t('filing.prepare.saved', { period: `${asked.year}-Q${asked.quarter}`, action: form.filing.action, id: form.filing.id })
          : t('filing.prepare.saved_940', { year: String(asked.year), action: form.filing.action, id: form.filing.id });
        process.stderr.write(deps.palette.dim(`  ${note}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
