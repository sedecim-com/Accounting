import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { entityScope } from '../database/scope.js';
import { t } from '../i18n/index.js';
import { proposeIncomeTaxAtClose, type IncomeTaxFigures } from '../services/accruals/income-tax-provision.js';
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
  withContext,
  withOutput,
} from './kernel/index.js';

// ============================================================
// mnemosine annual income-tax close — MNE-001-300 (#111, option (b)), part 1
//
// The accountant types the fiscal result of the year and the provisional
// payments made, with their source; the leaf proposes the year's current
// income tax as a draft for `mnemosine review`
// (src/services/accruals/income-tax-provision.ts) and posts nothing. Every
// flag is refused here, in words, before any query.
// ============================================================

export interface IncomeTaxProvisionDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  year?: string; taxableResult?: string; provisionalPayments?: string; source?: string; dryRun?: boolean;
}

/** DECIMAL(19,4): at most fifteen digits before the point and four after. */
const FIGURE = /^(\d{1,15})(?:\.(\d{1,4}))?$/;
const FIRST_YEAR = 2000;
const LAST_YEAR = 2200;

function figure(flag: string, value: string | undefined): string {
  const digits = FIGURE.exec(value ?? '');
  if (!digits) throw usageError({ key: 'annual.income_tax.figure_invalid', params: { flag, value: value ?? '' } });
  return `${digits[1].replace(/^0+(?=\d)/, '')}.${(digits[2] ?? '').padEnd(4, '0')}`;
}

/** The flags as the year and its figures, or the refusal of the first one that fails. No query. */
export function parseIncomeTaxClose(opts: Opts): { year: number; figures: IncomeTaxFigures } {
  const year = /^\d{4}$/.test(opts.year ?? '') ? Number(opts.year) : NaN;
  if (!(year >= FIRST_YEAR && year <= LAST_YEAR)) {
    throw usageError({ key: 'annual.income_tax.year_invalid', params: { value: opts.year ?? '', min: FIRST_YEAR, max: LAST_YEAR } });
  }
  const taxableResult = figure('--taxable-result', opts.taxableResult);
  const provisionalPayments = figure('--provisional-payments', opts.provisionalPayments);
  const source = opts.source?.trim();
  if (!source) throw usageError({ key: 'annual.income_tax.source_required' });
  return { year, figures: { taxableResult, provisionalPayments, source } };
}

export function registerIncomeTaxProvisionCommand(program: Command, deps: IncomeTaxProvisionDeps): void {
  const family =
    program.commands.find((c) => c.name() === 'annual') ??
    describeCommand(program.command('annual').alias('anual'), 'help.annual.description');
  const group = describeCommand(family.command('income-tax').alias('isr'), 'help.annual.income_tax.description');
  const close = describeCommand(group.command('close').alias('cerrar'), 'help.annual.income_tax.close.description');
  withContext(close);
  withOutput(close);
  optionByKey(close, '--year <yyyy>', 'help.annual.income_tax.close.option.year');
  optionByKey(close, '--taxable-result <amount>', 'help.annual.income_tax.close.option.taxable_result');
  optionByKey(close, '--provisional-payments <amount>', 'help.annual.income_tax.close.option.provisional_payments');
  optionByKey(close, '--source <text>', 'help.annual.income_tax.close.option.source');
  optionByKey(close, '--dry-run', 'cli.flag.dry_run');
  // The figures are the accountant's attestation, so the agent does not type them.
  declareRisk(close, { risk: 'escritura', agent: false, writes: 'ai_drafts (one draft awaiting review per entity and year)' });
  close.addHelpText('after', () => `\n${t('help.annual.income_tax.close.footer')}\n`);
  close.action(async (opts: Opts, cmd: Command) => {
    try {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const { year, figures } = parseIncomeTaxClose(opts);
      // Tenant FIRST: entity resolution is bounded by it. A write never guesses the entity.
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const r = await proposeIncomeTaxAtClose(entityScope(ctx.tenantId, ctx.entityId), { year, figures, dryRun });
      const c = r.calculation;
      render(
        [{
          year, outcome: r.outcome, draft_id: r.draft?.id ?? null, draft_status: r.draft?.status ?? null,
          taxable_result: c.figures.taxable_result, provisional_payments: c.figures.provisional_payments, source: c.figures.source,
          rate: c.rate.value, rate_effective_from: c.rate.effective_from, current_tax: c.current_tax,
          recognized: c.recognized, adjustment: c.adjustment, net_payable: c.net_payable, payable_after: c.payable_after,
          deferred_tax: c.deferred_tax, findings: r.findings.map((f) => f.code),
        }],
        { ...opts, idField: 'draft_id' }
      );
      if (legible(opts)) {
        for (const f of r.findings) process.stderr.write(deps.palette.yellow(`  ${t(f.text.key, f.text.params)}\n`));
        const next = r.outcome === 'proposed' ? t('annual.income_tax.proposed', { draft: r.draft?.id ?? '' })
          : r.outcome === 'exists' ? t('annual.income_tax.exists', { year, draft: r.draft?.id ?? '' })
          : t(r.outcome === 'dry_run' ? 'annual.income_tax.dry_run' : 'annual.income_tax.nothing_to_propose');
        process.stderr.write(deps.palette.dim(`  ${next}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
