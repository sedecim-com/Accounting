import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { getLanguage, t } from '../i18n/index.js';
import { textIn } from '../utils/errors.js';
import {
  generateFilingWorkpaper,
  type FilingForm,
  type FilingWorkpaper,
} from '../services/fiscal/filing-workpaper.js';
import type { Palette } from './palette.js';
import {
  ExitCode,
  declareRisk,
  emit,
  describeCommand,
  optionByKey,
  exitCodeFor,
  render,
  resolveActiveEntity,
  usageError,
  withContext,
  withOutput,
  type Row,
} from './kernel/index.js';

// ============================================================
// mnemosine filing workpaper generate · declaracion papel-trabajo generar
//
// The month's workpaper (#308, MNE-001-060): the definitive IVA and the
// provisional ISR of a persona moral, each line in two columns (`cents`, the
// ledger traceable; `whole`, the pesos to capture) with the pólizas behind it.
//
// READ ONLY, AND NOTHING IS FILED: the command computes a paper a person
// reviews and declares in the SAT portal. It writes no row; `-o` writes a
// local file.
//
// `filing` is shared with the other filing leaves: the family is reused when
// it already exists, so this file does not own it.
// ============================================================

export interface FilingWorkpaperDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string;
  tenant?: string;
  user?: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
  period?: string;
  form?: string;
  ptuPaid?: string;
  priorProvisional?: string;
  priorProvisionalReason?: string;
  priorBalance?: string;
  priorBalanceReason?: string;
  withheldVatRemitted?: string[];
}

/** Entries a table cell lists before it says how many more there are. */
const ENTRIES_IN_A_CELL = 8;

const PERIOD = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** `--period YYYY-MM`: the filing is monthly, so no other shape is accepted. */
export function parsePeriod(expr: string | undefined): { year: number; month: number } {
  const m = PERIOD.exec((expr ?? '').trim());
  if (!m) throw usageError({ key: 'filing.workpaper.period_invalid', params: { value: expr ?? '' } });
  return { year: Number(m[1]), month: Number(m[2]) };
}

/** `--form iva|isr|all`: all by default. */
export function parseForms(expr: string | undefined): FilingForm[] {
  const v = (expr ?? 'all').trim().toLowerCase();
  if (v === 'all') return ['iva', 'isr'];
  if (v === 'iva' || v === 'isr') return [v];
  throw usageError({ key: 'filing.workpaper.form_invalid', params: { value: expr ?? '' } });
}

/** `--withheld-vat-remitted`: the month and the acknowledgement, split on the first colon; the service names what it refuses. */
export function parseRemittance(value: string): { period: string; acknowledgement: string } {
  const at = value.indexOf(':');
  return at < 0 ? { period: value, acknowledgement: '' } : { period: value.slice(0, at), acknowledgement: value.slice(at + 1) };
}

/** Entry numbers of a cell, capped in the TABLE only: `--json` keeps every entry. */
function entriesCell(numbers: string[], cap: number | undefined): string {
  if (cap === undefined || numbers.length <= cap) return numbers.join(' ');
  return `${numbers.slice(0, cap).join(' ')} ${t('filing.workpaper.more_entries', { count: numbers.length - cap })}`;
}

/**
 * One row per line: both columns, and the pólizas it rests on by number. The
 * `line` column is `<form>.<key>` and is unique across forms, so `--quiet`
 * prints an id that names one line (a bare key repeats across the two forms).
 * `capture` says what a person types into the SAT's IVA tool for the line
 * from 2024 (MNE-001-631): `value` or `proportion`, empty otherwise.
 */
export function workpaperRows(wp: FilingWorkpaper, cap?: number): Row[] {
  return wp.sections.flatMap((s) => [
    ...s.lines.map((l) => ({
      line: `${s.form}.${l.key}`,
      cents: l.cents,
      whole: l.whole,
      // Its own column only when a line at 8 % is under a border region (MNE-001-1201).
      ...(s.lines.some((x) => x.region) ? { region: l.region ?? '' } : {}),
      source:
        l.source.kind === 'accounts' ? l.source.accounts.join('+')
        : l.source.kind === 'documents' ? `documents(${l.source.accounts.join('+')})`
        : l.source.kind === 'filed_returns'
          ? (l.source.returns?.length ? `filed_returns(${l.source.returns.map((r) => r.acknowledgementNumber).join(' ')})` : 'filed_returns')
        : l.source.ref ? `${l.source.kind}:${l.source.ref}` : l.source.kind,
      entries: entriesCell(l.source.entries.map((e) => e.entryNumber), cap),
      capture: l.capture ?? '',
    })),
    ...(s.resultCents === null
      ? [{ line: `${s.form}.blocked`, cents: '', whole: '', source: s.blockedBy.join(' '), entries: '', capture: '' }]
      : [{ line: `${s.form}.result`, cents: s.resultCents, whole: s.resultWhole ?? '', source: 'derived', entries: '', capture: '' }]),
  ]);
}

/** The usage text: the intro and the examples, keyed, resolved when the help is shown. */
const helpFooter = (): string => `\n${t('help.filing.workpaper.generate.footer')}\n`;

export function registerFilingWorkpaperCommand(program: Command, deps: FilingWorkpaperDeps): void {
  const family =
    program.commands.find((c) => c.name() === 'filing') ??
    describeCommand(program.command('filing').alias('declaracion'), 'help.filing.description');
  const workpaper = describeCommand(
    family.command('workpaper').alias('papel-trabajo'),
    'help.filing.workpaper.description'
  );
  const generate = describeCommand(
    workpaper.command('generate').alias('generar'),
    'help.filing.workpaper.generate.description'
  );
  withContext(generate);
  withOutput(generate);
  optionByKey(generate, '--period <YYYY-MM>', 'help.filing.workpaper.generate.option.period');
  optionByKey(generate, '--form <iva|isr|all>', 'help.filing.workpaper.generate.option.form', { defaultValue: 'all' });
  optionByKey(generate, '--ptu-paid <amount>', 'help.filing.workpaper.generate.option.ptu_paid');
  optionByKey(generate, '--prior-provisional <amount>', 'help.filing.workpaper.generate.option.prior_provisional');
  optionByKey(generate, '--prior-provisional-reason <text>', 'help.filing.workpaper.generate.option.prior_provisional_reason');
  optionByKey(generate, '--prior-balance <amount>', 'help.filing.workpaper.generate.option.prior_balance');
  optionByKey(generate, '--prior-balance-reason <text>', 'help.filing.workpaper.generate.option.prior_balance_reason');
  optionByKey(generate, '--withheld-vat-remitted <YYYY-MM:acuse>', 'help.filing.workpaper.generate.option.withheld_vat_remitted', {
    parser: (value: string, previous: unknown) => [...((previous as string[] | undefined) ?? []), value],
  });
  declareRisk(generate, { risk: 'lectura', agent: true });
  generate.addHelpText('after', helpFooter);
  generate.action(async (opts: Opts) => {
    try {
      const { year, month } = parsePeriod(opts.period);
      const forms = parseForms(opts.form);
      bootstrapTenant(opts.tenant);
      const { ctx } = await resolveActiveEntity({ entity: opts.entity }, { home: deps.home });
      const wp = await generateFilingWorkpaper({
        tenantId: ctx.tenantId, entityId: ctx.entityId, year, month, forms,
        ptuPaidInYear: opts.ptuPaid, priorProvisionalPayments: opts.priorProvisional,
        priorProvisionalReason: opts.priorProvisionalReason,
        priorBalanceInFavor: opts.priorBalance, priorBalanceReason: opts.priorBalanceReason,
        withheldVatRemittances: opts.withheldVatRemitted?.map(parseRemittance),
      });
      const language = getLanguage();
      if (opts.json || opts.format === 'json') {
        // Each finding's message leaves as text in the reader's language, as it always left as text (MNE-001-830).
        const shown = { ...wp, sections: wp.sections.map((s) => ({
          ...s, findings: s.findings.map((h) => ({ ...h, mensaje: textIn(h.mensaje, language) })),
        })) };
        emit(JSON.stringify(shown, null, 2) + '\n', opts);
      } else {
        const tableCell = (opts.format ?? 'table') === 'table' && !opts.quiet;
        render(workpaperRows(wp, tableCell ? ENTRIES_IN_A_CELL : undefined), { ...opts, idField: 'line' });
      }
      for (const s of wp.sections) {
        for (const h of s.findings) {
          process.stderr.write(`${h.severidad === 'bloqueante' ? deps.palette.red(t('filing.workpaper.label_blocks')) : t('filing.workpaper.label_warning')} [${s.form}] ${h.codigo}: ${textIn(h.mensaje, language)}\n`);
        }
      }
      process.stderr.write(deps.palette.dim(`${t('filing.workpaper.not_a_filing')}\n`));
      await deps.shutdown(wp.sections.some((s) => s.blockedBy.length > 0) ? ExitCode.VALIDATION : ExitCode.OK);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
