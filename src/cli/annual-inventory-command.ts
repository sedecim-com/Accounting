import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { entityScope } from '../database/scope.js';
import { t } from '../i18n/index.js';
import { proposeYearEndCount } from '../services/inventory/year-end-count.js';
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
// mnemosine annual inventory close · anual inventario cerrar — MNE-001-884
// (#1464)
//
// The accountant types the inventory counted at year end, at cost, with its
// source; the leaf proposes the adjustment that takes the inventory account
// to it as a draft for `mnemosine review`
// (src/services/inventory/year-end-count.ts) and posts nothing. It sits in
// `annual`, beside `annual income-tax close`, and not in `inventory`: that
// family is the cost engine's, which keeps the inventory by item, and this
// leaf serves the entities that do not. Every flag is refused here, in
// words, before any query.
// ============================================================

export interface AnnualInventoryDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  year?: string; counted?: string; source?: string; dryRun?: boolean;
}

/** Zero or more, at the cent: the draft posts two decimals. */
const AMOUNT = /^(\d{1,15})(?:\.(\d{1,2}))?$/;
const FIRST_YEAR = 2000;
const LAST_YEAR = 2200;

/** The flags as the year, the count and its source, or the refusal of the first one that fails. No query. */
export function parseInventoryClose(opts: Opts): { year: number; counted: string; source: string } {
  const year = /^\d{4}$/.test(opts.year ?? '') ? Number(opts.year) : NaN;
  if (!(year >= FIRST_YEAR && year <= LAST_YEAR)) {
    throw usageError({ key: 'annual.inventory.year_invalid', params: { value: opts.year ?? '', min: FIRST_YEAR, max: LAST_YEAR } });
  }
  const digits = AMOUNT.exec(opts.counted ?? '');
  if (!digits) throw usageError({ key: 'annual.inventory.counted_invalid', params: { value: opts.counted ?? '' } });
  const source = opts.source?.trim();
  if (!source) throw usageError({ key: 'annual.inventory.source_required' });
  return { year, counted: `${digits[1].replace(/^0+(?=\d)/, '')}.${(digits[2] ?? '').padEnd(2, '0')}`, source };
}

export function registerAnnualInventoryCommand(program: Command, deps: AnnualInventoryDeps): void {
  const family =
    program.commands.find((c) => c.name() === 'annual') ??
    describeCommand(program.command('annual').alias('anual'), 'help.annual.description');
  const group = describeCommand(family.command('inventory').alias('inventario'), 'help.annual.inventory.description');
  const close = describeCommand(group.command('close').alias('cerrar'), 'help.annual.inventory.close.description');
  withContext(close);
  withOutput(close);
  optionByKey(close, '--year <yyyy>', 'help.annual.inventory.close.option.year');
  optionByKey(close, '--counted <amount>', 'help.annual.inventory.close.option.counted');
  optionByKey(close, '--source <text>', 'help.annual.inventory.close.option.source');
  optionByKey(close, '--dry-run', 'cli.flag.dry_run');
  // The count is the accountant's attestation, so the agent does not type it.
  declareRisk(close, { risk: 'escritura', agent: false, writes: 'ai_drafts (one draft awaiting review per entity and year)', remote: 'server' });
  close.addHelpText('after', () => `\n${t('help.annual.inventory.close.footer')}\n`);
  close.action(async (opts: Opts, cmd: Command) => {
    try {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const input = parseInventoryClose(opts);
      // Tenant FIRST: entity resolution is bounded by it. A write never guesses the entity.
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const r = await proposeYearEndCount(entityScope(ctx.tenantId, ctx.entityId), { ...input, dryRun });
      const { figures, ...calculation } = r.calculation;
      render(
        [{
          outcome: r.outcome, draft_id: r.draft?.id ?? null, draft_status: r.draft?.status ?? null,
          ...calculation, ...figures, findings: r.findings.map((f) => f.code),
        }],
        { ...opts, idField: 'draft_id' }
      );
      if (legible(opts)) {
        for (const f of r.findings) process.stderr.write(deps.palette.yellow(`  ${t(f.text.key, f.text.params)}\n`));
        const next = t(`annual.inventory.${r.outcome}`, { draft: r.draft?.id ?? '', year: input.year, account: calculation.inventory_account });
        process.stderr.write(deps.palette.dim(`  ${next}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
