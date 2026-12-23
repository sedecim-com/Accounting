import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { t } from '../i18n/index.js';
import { draftIvaSettlement, planIvaSettlement } from '../services/fiscal/iva-settlement.js';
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
// mnemosine filing post — MNE-001-915 (#308, #1321 part 1)
//
// Proposes the month's IVA determination as ONE draft for `mnemosine review`
// (src/services/fiscal/iva-settlement.ts): the IVA charged settled against the
// IVA creditable, the withholdings and the earlier balance credited, into IVA
// payable or in favour. It posts nothing: a person approves the draft. The
// figures are the IVA workpaper's and the date the panel key's, so the agent
// may run it (the catalogue's ✓): what it writes lands in the review queue.
//
// The flags are refused here, in words, before any query (exit 2). `--dry-run`
// prints the draft a run would propose, refusals included, and writes nothing.
// `--form isr` and the payments are part 2 (release 1.1).
// ============================================================

export interface FilingPostDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  form?: string; period?: string; dryRun?: boolean;
}

const FORMS = ['iva'] as const;
const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The flags as the month to determine, or the refusal of the first one that fails. No query. */
export function parseFilingPost(opts: Opts): { form: (typeof FORMS)[number]; period: string } {
  const form = FORMS.find((f) => f === opts.form?.trim().toLowerCase());
  if (!form) throw usageError({ key: 'filing.post.form_invalid', params: { value: opts.form ?? '', forms: FORMS.join(', ') } });
  const period = opts.period?.trim() ?? '';
  if (!PERIOD.test(period)) throw usageError({ key: 'filing.post.period_invalid', params: { value: period } });
  return { form, period };
}

export function registerFilingPostCommand(program: Command, deps: FilingPostDeps): void {
  const family =
    program.commands.find((c) => c.name() === 'filing') ??
    describeCommand(program.command('filing').alias('declaracion'), 'help.filing.description');
  const leaf = describeCommand(family.command('post').alias('contabilizar'), 'help.filing.post.description');
  withContext(leaf);
  withOutput(leaf);
  optionByKey(leaf, '--form <form>', 'help.filing.post.option.form', { params: { forms: FORMS.join(' | ') } });
  optionByKey(leaf, '--period <YYYY-MM>', 'help.filing.post.option.period');
  optionByKey(leaf, '--dry-run', 'cli.flag.dry_run');
  // Every path ends in a draft awaiting a person, never in the ledger.
  declareRisk(leaf, {
    risk: 'escritura', agent: true, draftOnly: true,
    writes: 'ai_drafts (one IVA determination awaiting review per entity and month); no journal entry',
    remote: 'server',
    fileOutputs: ['output'],
  });
  leaf.addHelpText('after', () => `\n${t('help.filing.post.footer')}\n`);
  leaf.action(async (opts: Opts, cmd: Command) => {
    try {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const { form, period } = parseFilingPost(opts);
      // Tenant FIRST: entity resolution is bounded by it. A write never guesses the entity.
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const scope = { tenantId: ctx.tenantId, entityId: ctx.entityId };
      const { draftId, plan } = dryRun
        ? { draftId: null, plan: await planIvaSettlement(scope, period) }
        : await draftIvaSettlement(scope, period);
      render(
        plan.lines.map((l) => ({
          draft_id: draftId, form, period: plan.month, entry_date: plan.date,
          entry_date_key: `${plan.entryDate.key}=${plan.entryDate.value}`, filed_return: plan.filedReturn?.acknowledgement ?? null,
          role: l.role, account: l.accountCode, debit: l.debit, credit: l.credit,
          result: plan.resultCents, result_whole: plan.resultWhole, dry_run: dryRun,
        })),
        { ...opts, idField: 'draft_id' }
      );
      if (legible(opts)) {
        const note = draftId === null ? t('filing.post.dry_run') : t('filing.post.proposed', { draft: draftId });
        process.stderr.write(deps.palette.dim(`  ${note}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
