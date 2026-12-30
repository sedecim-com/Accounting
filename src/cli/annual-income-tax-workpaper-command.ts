import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { entityScope } from '../database/scope.js';
import { t } from '../i18n/index.js';
import {
  EXEMPT_PAY_SOURCE,
  KINDS,
  WORKPAPER_ITEM_KINDS,
  buildAnnualIncomeTaxWorkpaper,
  recordWorkpaperItem,
  type AnnualIncomeTaxWorkpaper,
  type WorkpaperItemKind,
} from '../services/fiscal/annual-income-tax.js';
import { factorFloorNote } from '../services/fiscal/pending-tax-losses.js';
import type { Palette } from './palette.js';
import {
  declareRisk,
  describeCommand,
  exitCodeFor,
  gateMutation,
  legible,
  optionByKey,
  render,
  requireExplicitEntity,
  resolveActiveEntity,
  usageError,
  withContext,
  withOutput,
} from './kernel/index.js';

// ============================================================
// mnemosine annual income-tax record · annual income-tax show
// — MNE-001-850 (#1422), part 1
//
// `record` keeps one item of the year's annual ISR paper with its
// source (migration 433, append-only: a correction is a new capture);
// `show` reads the paper: the accounting result of the year, the items
// that reconcile it with the taxable income, the PTU paid and the pending
// losses, the fiscal profit, the fiscal result, the tax and the PTU base
// (src/services/fiscal/annual-income-tax.ts). Every flag is refused here, in
// words, before any query.
// ============================================================

export interface AnnualIncomeTaxWorkpaperDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  year?: string; kind?: string; amount?: string; source?: string; dryRun?: boolean;
}

/** DECIMAL(19,4): at most fifteen digits before the point and four after. */
const AMOUNT = /^(\d{1,15})(?:\.(\d{1,4}))?$/;
const FIRST_YEAR = 2000;
const LAST_YEAR = 2200;

function yearOf(value: string | undefined): number {
  const year = /^\d{4}$/.test(value ?? '') ? Number(value) : NaN;
  if (!(year >= FIRST_YEAR && year <= LAST_YEAR)) {
    throw usageError({ key: 'annual.income_tax.year_invalid', params: { value: value ?? '', min: FIRST_YEAR, max: LAST_YEAR } });
  }
  return year;
}

/** The flags of `record` as one item, or the refusal of the first one that fails. No query. */
export function parseWorkpaperItem(opts: Opts): { year: number; kind: WorkpaperItemKind; amount: string; source: string } {
  const year = yearOf(opts.year);
  const kind = WORKPAPER_ITEM_KINDS.find((k) => k === opts.kind);
  if (!kind) {
    throw usageError({ key: 'annual.income_tax.item.kind_invalid', params: { value: opts.kind ?? '', kinds: WORKPAPER_ITEM_KINDS.join(', ') } });
  }
  const digits = AMOUNT.exec(opts.amount ?? '');
  if (!digits) throw usageError({ key: 'annual.income_tax.figure_invalid', params: { flag: '--amount', value: opts.amount ?? '' } });
  const source = opts.source?.trim();
  if (!source) throw usageError({ key: 'annual.income_tax.source_required' });
  return { year, kind, amount: `${digits[1].replace(/^0+(?=\d)/, '')}.${(digits[2] ?? '').padEnd(4, '0')}`, source };
}

/**
 * The paper as lines: what it reads, what it captures and what it computes, in
 * the order of LISR art. 9. CONTRACT: `exempt_pay_calculated` (MNE-001-944) is
 * there only with pay in the year, and the `_<year>` lines of the losses
 * (MNE-001-921) only when the return was captured by year of origin.
 */
export function workpaperLines(p: AnnualIncomeTaxWorkpaper): Array<Record<string, string | null>> {
  const line = (name: string, amount: string | null, article: string | null = null, source: string | null = null) =>
    ({ line: name, article, amount, source });
  // MNE-001-921 · the losses by year of origin, the oldest first; undefined with the single figure.
  const byYear = p.losses?.by_origin;
  /** The factor applied and its months, and the INPC quotient when it was below 1 and so not the one applied. */
  const update = (l: { factor: string | null; factor_applied: string | null; updated_through: string | null }): string => {
    const floor = l.factor === null ? '' : factorFloorNote(l.factor);
    return `x ${l.factor_applied} ${l.updated_through}..${p.losses?.updated_to}${floor && `; ${floor}`}`;
  };
  return [
    line('book_income', p.book.income, null, 'report-service'),
    line('book_expenses', p.book.expenses, null, 'report-service'),
    line('accounting_result', p.book.result),
    ...p.items.map((i) => line(i.kind, i.amount, i.article, i.source)),
    // Beside the item: what the paychecks give, whoever captured another figure.
    ...(p.exempt_pay ? [line('exempt_pay_calculated', p.exempt_pay.non_deductible, 'LISR 28 fr. XXX',
      `${EXEMPT_PAY_SOURCE} (x ${p.exempt_pay.factor}; ${p.exempt_pay.quotient ?? '?'} / ${p.exempt_pay.previous_quotient ?? '?'})`)] : []),
    line('accumulable_income', p.accumulable_income, 'LISR 9'),
    line('authorized_deductions', p.authorized_deductions, 'LISR 9'),
    line('fiscal_profit', p.fiscal_profit, 'LISR 9 fr. I'),
    line('fiscal_loss', p.fiscal_loss, 'LISR 57'),
    line('pending_losses', p.losses?.updated ?? null, 'LISR 57',
      p.losses && (byYear // each loss has its own line, with its factor
        ? `${p.losses.source_document} (${p.losses.source_fiscal_year})`
        : `${p.losses.source_document} (${p.losses.source_fiscal_year}, ${update(p.losses)})`)),
    ...(byYear ?? []).map((o) => line(`pending_losses_${o.loss_year}`, o.updated, 'LISR 57',
      `${o.source_document} (${update(o)})`)),
    line('losses_applied', p.losses_applied, 'LISR 9 fr. II'),
    ...(byYear ?? []).flatMap((o) => [
      line(`losses_applied_${o.loss_year}`, o.applied, 'LISR 57'),
      line(`losses_left_${o.loss_year}`, o.left, 'LISR 57'),
    ]),
    line('tax_result', p.tax_result, 'LISR 9 fr. II'),
    line('rate', p.rate.value, 'LISR 9', `legal_parameters ${p.rate.key} ${p.rate.effective_from}`),
    line('current_tax', p.current_tax, 'LISR 9'),
    line('ptu_base', p.ptu_base, 'LISR 9, LFT 120'),
    line('findings', null, null, p.findings.map((f) => f.code).join(', ') || null),
  ];
}

function incomeTaxGroup(program: Command): Command {
  const family =
    program.commands.find((c) => c.name() === 'annual') ??
    describeCommand(program.command('annual').alias('anual'), 'help.annual.description');
  return family.commands.find((c) => c.name() === 'income-tax') ??
    describeCommand(family.command('income-tax').alias('isr'), 'help.annual.income_tax.description');
}

export function registerAnnualIncomeTaxWorkpaperCommand(program: Command, deps: AnnualIncomeTaxWorkpaperDeps): void {
  const group = incomeTaxGroup(program);

  const record = describeCommand(group.command('record').alias('registrar'), 'help.annual.income_tax.record.description');
  withContext(record);
  withOutput(record);
  optionByKey(record, '--year <yyyy>', 'help.annual.income_tax.record.option.year');
  optionByKey(record, '--kind <kind>', 'help.annual.income_tax.record.option.kind', { params: { kinds: WORKPAPER_ITEM_KINDS.join(' | ') } });
  optionByKey(record, '--amount <amount>', 'help.annual.income_tax.record.option.amount');
  optionByKey(record, '--source <text>', 'help.annual.income_tax.record.option.source');
  optionByKey(record, '--dry-run', 'cli.flag.dry_run');
  // The items are the accountant's attestation, and this table is not a review queue.
  declareRisk(record, {
    risk: 'escritura', agent: false, remote: 'server', fileOutputs: ['output'],
    writes: 'income_tax_annual_workpaper_items (one row per capture, append-only)',
  });
  record.addHelpText('after', () => `\n${t('help.annual.income_tax.record.footer')}\n`);
  record.action(async (opts: Opts, cmd: Command) => {
    try {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const capture = parseWorkpaperItem(opts);
      // Tenant FIRST: entity resolution is bounded by it. A write never guesses the entity.
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const who = await resolveReviewer(ctx.tenantId, opts.user);
      const saved = dryRun ? null
        : await recordWorkpaperItem(entityScope(ctx.tenantId, ctx.entityId), { ...capture, recordedBy: who.userId });
      render(
        [{
          id: saved?.id ?? '', year: capture.year, kind: capture.kind, article: KINDS[capture.kind].article,
          effect: KINDS[capture.kind].effect, amount: capture.amount, source: capture.source,
          recorded_by: who.email, recorded_at: saved?.recorded_at ?? '', dry_run: dryRun,
        }],
        { ...opts, idField: 'id' }
      );
      if (legible(opts)) {
        process.stderr.write(deps.palette.dim(`  ${t(dryRun ? 'annual.income_tax.item.dry_run' : 'annual.income_tax.item.next', { year: capture.year })}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });

  const paper = describeCommand(group.command('show').alias('ver'), 'help.annual.income_tax.show.description');
  withContext(paper);
  withOutput(paper);
  optionByKey(paper, '--year <yyyy>', 'help.annual.income_tax.show.option.year');
  declareRisk(paper, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  paper.addHelpText('after', () => `\n${t('help.annual.income_tax.show.footer')}\n`);
  paper.action(async (opts: Opts) => {
    try {
      const year = yearOf(opts.year);
      bootstrapTenant(opts.tenant);
      const { ctx } = await resolveActiveEntity(
        { entity: opts.entity },
        { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
      );
      const p = await buildAnnualIncomeTaxWorkpaper(entityScope(ctx.tenantId, ctx.entityId), year);
      render(workpaperLines(p), { ...opts, idField: 'line', numeric: ['amount'] });
      if (legible(opts)) {
        for (const f of p.findings) {
          const text = `  ${t(f.text.key, f.text.params)}\n`;
          process.stderr.write(f.blocking ? deps.palette.red(text) : deps.palette.yellow(text));
        }
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
