import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { entityScope } from '../database/scope.js';
import { t } from '../i18n/index.js';
import { recordPendingLoss } from '../services/fiscal/pending-tax-losses.js';
import { recordIncomeTaxInput, recordNoProfitCoefficient } from '../services/fiscal/provisional-income-tax-inputs.js';
import { todayFor } from '../services/policy/today.js';
import { isRealCalendarDate } from '../utils/calendar-date.js';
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
  usageError,
  validationFailed,
  withContext,
  withOutput,
} from './kernel/index.js';

// ============================================================
// mnemosine annual figure record · anual cifra registrar — MNE-001-457,
// MNE-001-420 (#622)
//
// The accountant attests a figure read off an annual return ALREADY FILED:
// the profit coefficient, without which the provisional ISR of `filing
// workpaper generate` blocks (ISR-WP-NO-COEFFICIENT), or the pending tax
// losses, with the INPC month they are updated through. From 2027 also the
// return's accumulable income and authorized deductions, which the deduction
// control of the LISR reform of DOF 13-11-2026 reads (#1486, migration 379).
// And that a return gave NO coefficient (`--kind no_profit_coefficient`, no
// --value; migration 389), so the payments pass over it to the last return
// that gave one (LISR art. 14 fr. I; decision review #1507). That is the
// only way to say it: a coefficient of zero is refused (MNE-001-913), since a
// year with no profit gives no coefficient and a zero would settle every
// payment of the year at nothing.
// `--loss-year` captures the pending loss of ONE year of that return (LISR
// art. 57; MNE-001-921, migration 440): what is in force is the latest capture
// of each year, and a loss used up is captured as 0. CONTRACT: its `--json` row
// carries `loss_year`; without the flag the row is as it was.
// The row keeps the return as its source and the user who captured it.
// Nothing is filed or overwritten: every table is append-only, so an
// amendment is a new capture and the reader takes the latest.
//
// EVERY REFUSAL IS THE LEAF'S, IN WORDS, BEFORE ANY QUERY: exit 2 for a flag
// missing or malformed, then exit 4 for a rule of the return itself. Only the
// future-date rule waits for the entity, whose day decides what "today" is.
// `annual` is reused when another leaf already made the family.
// ============================================================

export interface AnnualFigureDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  kind?: string; value?: string; year?: string; filedOn?: string; source?: string; dryRun?: boolean;
  updatedThrough?: string; lossYear?: string;
}

/** The persisted kinds (migrations 166, 379 and 389) this leaf records; an identifier is never respelled. */
const KINDS = ['profit_coefficient', 'pending_tax_losses', 'accumulable_income', 'authorized_deductions', 'no_profit_coefficient'] as const;
/** #1507 · a return that gave no coefficient has no figure: it goes to its own table (389). */
const NO_COEFFICIENT = 'no_profit_coefficient';
/** DECIMAL(19,4): at most fifteen digits before the point and four after. */
const VALUE = /^(\d{1,15})(?:\.(\d{1,4}))?$/;
/** The CHECK of source_fiscal_year in migration 166. */
const FIRST_YEAR = 2000;
const LAST_YEAR = 2200;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

interface Capture {
  /** Empty for no_profit_coefficient, which states no figure. */
  kind: (typeof KINDS)[number]; value: string; year: number; filedOn: string; source: string;
  /** Pending tax losses only: the INPC month they are updated through. */
  updatedThrough?: string;
  /** Pending tax losses only: the year the loss occurred in, when the return is captured by year of origin. */
  lossYear?: number;
}

/** The flags as a capture, or the refusal of the first one that fails. No query. */
export function parseAnnualFigure(opts: Opts): Capture {
  const kind = KINDS.find((k) => k === opts.kind);
  if (!kind) {
    throw usageError({ key: 'annual.figure.kind_invalid', params: { value: opts.kind ?? '', kinds: KINDS.join(', ') } });
  }
  const none = kind === NO_COEFFICIENT;
  if (none && opts.value !== undefined) throw usageError({ key: 'annual.figure.value_not_allowed', params: { kind } });
  const digits = VALUE.exec(opts.value ?? '');
  if (!digits && !none) throw usageError({ key: 'annual.figure.value_invalid', params: { value: opts.value ?? '' } });
  // As the column returns it: no leading zeros, four decimals.
  const value = digits ? `${digits[1].replace(/^0+(?=\d)/, '')}.${(digits[2] ?? '').padEnd(4, '0')}` : '';
  const year = /^\d{4}$/.test(opts.year ?? '') ? Number(opts.year) : NaN;
  if (!(year >= FIRST_YEAR && year <= LAST_YEAR)) {
    throw usageError({ key: 'annual.figure.year_invalid', params: { value: opts.year ?? '', min: FIRST_YEAR, max: LAST_YEAR } });
  }
  const filedOn = opts.filedOn ?? '';
  if (!isRealCalendarDate(filedOn)) {
    throw usageError({ key: 'annual.figure.filed_on_invalid', params: { value: filedOn } });
  }
  const source = opts.source?.trim();
  if (!source) throw usageError({ key: 'annual.figure.source_required' });
  const updatedThrough = opts.updatedThrough;
  if (kind === 'pending_tax_losses' && updatedThrough === undefined) {
    throw usageError({ key: 'annual.figure.updated_through_required' });
  }
  if (kind !== 'pending_tax_losses' && updatedThrough !== undefined) {
    throw usageError({ key: 'annual.figure.updated_through_not_allowed', params: { kind } });
  }
  if (updatedThrough !== undefined && !MONTH.test(updatedThrough)) {
    throw usageError({ key: 'annual.figure.updated_through_invalid', params: { value: updatedThrough } });
  }
  const lossYear = opts.lossYear === undefined ? undefined : /^\d{4}$/.test(opts.lossYear) ? Number(opts.lossYear) : NaN;
  if (lossYear !== undefined && kind !== 'pending_tax_losses') {
    throw usageError({ key: 'annual.figure.loss_year_not_allowed', params: { kind } });
  }
  if (lossYear !== undefined && !(lossYear >= FIRST_YEAR && lossYear <= LAST_YEAR)) {
    throw usageError({ key: 'annual.figure.loss_year_invalid', params: { value: opts.lossYear ?? '', min: FIRST_YEAR, max: LAST_YEAR } });
  }
  if (kind === 'profit_coefficient' && value === '0.0000') {
    throw validationFailed({ key: 'annual.figure.coefficient_zero', params: { value: opts.value ?? '' } });
  }
  if (filedOn <= `${year}-12-31`) {
    throw validationFailed({ key: 'annual.figure.filed_on_not_after_year', params: { value: filedOn, year } });
  }
  // A return's losses serve the next year's payments, whose update target is
  // at most that June (LISR art. 57). Past it the paper would take a factor of
  // 1.0000 for a month no payment updates to, so the capture is refused.
  const target = `${year + 1}-06`;
  if (updatedThrough !== undefined && updatedThrough > target) {
    throw validationFailed({ key: 'annual.figure.updated_through_after_target', params: { value: updatedThrough, year, target } });
  }
  if (lossYear !== undefined && lossYear > year) {
    throw validationFailed({ key: 'annual.figure.loss_year_after_return', params: { value: lossYear, year } });
  }
  if (lossYear !== undefined && updatedThrough !== undefined && updatedThrough < `${lossYear}-01`) {
    throw validationFailed({ key: 'annual.figure.updated_through_before_loss', params: { value: updatedThrough, loss_year: lossYear } });
  }
  return {
    kind, value, year, filedOn, source, ...(updatedThrough === undefined ? {} : { updatedThrough }), ...(lossYear === undefined ? {} : { lossYear }),
  };
}

/** The usage text: what the leaf does and its examples, keyed, resolved when the help is shown. */
const helpFooter = (): string => `\n${t('help.annual.figure.record.footer')}\n`;

export function registerAnnualFigureCommand(program: Command, deps: AnnualFigureDeps): void {
  const family =
    program.commands.find((c) => c.name() === 'annual') ??
    describeCommand(program.command('annual').alias('anual'), 'help.annual.description');
  const figure = describeCommand(family.command('figure').alias('cifra'), 'help.annual.figure.description');
  const record = describeCommand(figure.command('record').alias('registrar'), 'help.annual.figure.record.description');
  withContext(record);
  withOutput(record);
  optionByKey(record, '--kind <kind>', 'help.annual.figure.record.option.kind', { params: { kinds: KINDS.join(' | ') } });
  optionByKey(record, '--value <figure>', 'help.annual.figure.record.option.value');
  optionByKey(record, '--year <yyyy>', 'help.annual.figure.record.option.year');
  optionByKey(record, '--filed-on <date>', 'help.annual.figure.record.option.filed_on');
  optionByKey(record, '--source <text>', 'help.annual.figure.record.option.source');
  optionByKey(record, '--updated-through <yyyy-mm>', 'help.annual.figure.record.option.updated_through');
  optionByKey(record, '--loss-year <yyyy>', 'help.annual.figure.record.option.loss_year');
  optionByKey(record, '--dry-run', 'cli.flag.dry_run');
  // Not open to the agent: this table is not a review queue.
  declareRisk(record, {
    risk: 'escritura', agent: false,
    writes: 'income_tax_annual_inputs, income_tax_annual_return_totals, income_tax_returns_without_coefficient or income_tax_pending_losses (one row per capture, append-only)',
  });
  record.addHelpText('after', helpFooter);
  record.action(async (opts: Opts, cmd: Command) => {
    try {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const capture = parseAnnualFigure(opts);
      // Tenant FIRST: entity resolution is bounded by it. A write never guesses the entity.
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const who = await resolveReviewer(ctx.tenantId, opts.user);
      // A return dated after today is not filed yet: the figure with no filed
      // return behind it, which #622 keeps out. The table would let it through.
      const today = await todayFor({ tenantId: ctx.tenantId, entityId: ctx.entityId });
      if (capture.filedOn > today) {
        throw validationFailed({ key: 'annual.figure.filed_on_in_future', params: { value: capture.filedOn, today } });
      }
      const scope = entityScope(ctx.tenantId, ctx.entityId);
      const source = {
        sourceFiscalYear: capture.year, sourceFiledOn: capture.filedOn, sourceDocument: capture.source, recordedBy: who.userId,
      };
      const saved = dryRun
        ? null
        : capture.kind === NO_COEFFICIENT
          ? { ...(await recordNoProfitCoefficient(scope, source)), value: null, updatedThrough: null }
          : capture.lossYear !== undefined
          ? await recordPendingLoss(scope, {
              value: capture.value, ...source, lossYear: capture.lossYear, updatedThrough: capture.updatedThrough as string,
            })
          : await recordIncomeTaxInput(scope, {
              kind: capture.kind, value: capture.value, ...source,
              ...(capture.updatedThrough === undefined ? {} : { updatedThrough: capture.updatedThrough }),
            });
      render(
        [{
          id: saved?.id ?? '', kind: capture.kind, value: saved ? saved.value : capture.value || null,
          source_fiscal_year: capture.year, source_filed_on: capture.filedOn, source_document: capture.source,
          updated_through: saved?.updatedThrough ?? capture.updatedThrough ?? null, recorded_by: who.email,
          recorded_at: saved?.recordedAt ?? '', dry_run: dryRun, ...(capture.lossYear === undefined ? {} : { loss_year: capture.lossYear }),
        }],
        { ...opts, idField: 'id' }
      );
      if (legible(opts)) {
        process.stderr.write(deps.palette.dim(`  ${t(dryRun ? 'annual.figure.dry_run' : 'annual.figure.next')}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
