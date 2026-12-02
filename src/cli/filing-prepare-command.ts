import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { getLanguage, t } from '../i18n/index.js';
import { textIn } from '../utils/errors.js';
import { generateForm941, type Form941Data } from '../services/payroll/usa/forms/form-941-generator.js';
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
// approved US runs withheld (form-941-generator.ts). It keeps ONE filing per
// quarter, refreshed until a person files it; a filed one is refused by key.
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
  form?: string; quarter?: string;
}

const FORMS = ['941'] as const;
const QUARTER = /^(\d{4})-Q([1-4])$/;

/** `--form 941 --quarter YYYY-QN`, or the refusal of the first flag that fails. No query. */
export function parseFilingPrepare(opts: Opts): { form: '941'; year: number; quarter: 1 | 2 | 3 | 4 } {
  const form = FORMS.find((f) => f === opts.form?.trim());
  if (!form) throw usageError({ key: 'filing.prepare.form_invalid', params: { value: opts.form ?? '', forms: FORMS.join(', ') } });
  const m = QUARTER.exec(opts.quarter?.trim().toUpperCase() ?? '');
  if (!m) throw usageError({ key: 'filing.prepare.quarter_invalid', params: { value: opts.quarter ?? '' } });
  return { form, year: Number(m[1]), quarter: Number(m[2]) as 1 | 2 | 3 | 4 };
}

/** The form as it is printed: line, column 1 (the wages a rate applies to), column 2 (the amount). */
export function form941Rows(f: Form941Data): Row[] {
  const m = (n: number): string => n.toFixed(2);
  const row = (line: string, column2: string, column1 = ''): Row => ({ line, column_1: column1, column_2: column2 });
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
  declareRisk(leaf, {
    risk: 'escritura', agent: false,
    writes: 'tax_form_filings (one 941 per entity and quarter, refreshed until it is filed)',
  });
  leaf.addHelpText('after', () => `\n${t('help.filing.prepare.footer')}\n`);
  leaf.action(async (opts: Opts) => {
    try {
      const { year, quarter } = parseFilingPrepare(opts);
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const form = await generateForm941(ctx.tenantId, ctx.entityId, year, quarter);
      const language = getLanguage();
      if (opts.json || opts.format === 'json') {
        const shown = { ...form, findings: form.findings.map((h) => ({ ...h, mensaje: textIn(h.mensaje, language) })) };
        emit(JSON.stringify(shown, null, 2) + '\n', opts);
      } else {
        render(form941Rows(form), { ...opts, idField: 'line' });
      }
      for (const h of form.findings) {
        process.stderr.write(`${t('filing.workpaper.label_warning')} [941] ${h.codigo}: ${textIn(h.mensaje, language)}\n`);
      }
      if (legible(opts)) {
        const note = t('filing.prepare.saved', { period: `${year}-Q${quarter}`, action: form.filing.action, id: form.filing.id });
        process.stderr.write(deps.palette.dim(`  ${note}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
