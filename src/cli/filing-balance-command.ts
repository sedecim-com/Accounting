import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { entityScope } from '../database/scope.js';
import { t } from '../i18n/index.js';
import { recordBalanceUse, type BalanceUseInput } from '../services/fiscal/filed-returns.js';
import { todayFor } from '../services/policy/today.js';
import { OBLIGATION_OF, amount, day, rehearse } from './filing-record-command.js';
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
// mnemosine filing balance record
// MNE-001-630 (#1405)
//
// What a person already did with the balance in favour of a recorded return,
// apart from crediting it: asked it back, or offset it against another month
// of the same tax. One append-only row of tax_balance_uses; nothing is sent to
// the SAT and nothing is posted. From then on the IVA workpaper and `filing
// record --credit` find that balance taken.
//
// The leaf says every flag in words before any query (exit 2) and refuses a
// day after today; what each tax allows, and how much is left, are the
// service's (exit 4; exit 6 for an offset already recorded). `--dry-run` runs
// the whole write and rolls it back.
// ============================================================

export interface FilingBalanceDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  form?: string; kind?: string; 'acuse'?: string; usedOn?: string; reference?: string;
  amount?: string; offsetPeriod?: string; dryRun?: boolean;
}

/** The returns that leave a balance in favour. */
const FORMS = ['iva', 'isr', 'ieps'] as const;
const KINDS = { refund: 'refund_request', compensation: 'compensation' } as const;
const KIND_NAMES = Object.keys(KINDS) as Array<keyof typeof KINDS>;

/** The flags as a use, or the refusal of the first one that fails. No query. */
function parseUse(opts: Opts): { form: string; kind: string; use: BalanceUseInput } {
  const form = FORMS.find((x) => x === opts.form?.trim().toLowerCase());
  if (!form) throw usageError({ key: 'filing.balance.form_invalid', params: { value: opts.form ?? '', forms: FORMS.join(', ') } });
  const kind = KIND_NAMES.find((x) => x === opts.kind?.trim().toLowerCase());
  if (!kind) throw usageError({ key: 'filing.balance.kind_invalid', params: { value: opts.kind ?? '', kinds: KIND_NAMES.join(', ') } });
  const sourceAcknowledgement = opts['acuse']?.trim() ?? '';
  if (sourceAcknowledgement === '') throw usageError({ key: 'filing.record.acuse_required' });
  const reference = opts.reference?.trim() ?? '';
  if (reference === '') throw usageError({ key: 'filing.balance.reference_required' });
  const common = { obligation: OBLIGATION_OF[form], sourceAcknowledgement, usedOn: day('--used-on', opts.usedOn), reference };
  if (kind === 'refund') {
    if (opts.amount !== undefined || opts.offsetPeriod !== undefined) throw usageError({ key: 'filing.balance.refund_takes_all' });
    return { form, kind, use: { ...common, kind: KINDS[kind] } };
  }
  const offsetPeriod = opts.offsetPeriod?.trim() ?? '';
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(offsetPeriod)) {
    throw usageError({ key: 'filing.balance.offset_period_invalid', params: { value: offsetPeriod } });
  }
  return { form, kind, use: { ...common, kind: KINDS[kind], amount: amount('--amount', opts.amount ?? '')!, offsetPeriod } };
}

export function registerFilingBalanceCommand(program: Command, deps: FilingBalanceDeps): void {
  const family =
    program.commands.find((c) => c.name() === 'filing') ??
    describeCommand(program.command('filing').alias('declaracion'), 'help.filing.description');
  const balance = describeCommand(family.command('balance').alias('saldo'), 'help.filing.balance.description');
  const leaf = describeCommand(balance.command('record').alias('registrar'), 'help.filing.balance.record.description');
  withOutput(withContext(leaf));
  optionByKey(leaf, '--form <form>', 'help.filing.balance.record.option.form', { params: { forms: FORMS.join(' | ') } });
  optionByKey(leaf, '--kind <kind>', 'help.filing.balance.record.option.kind', { params: { kinds: KIND_NAMES.join(' | ') } });
  optionByKey(leaf, '--acuse <number>', 'help.filing.balance.record.option.acuse');
  optionByKey(leaf, '--used-on <date>', 'help.filing.balance.record.option.used_on');
  optionByKey(leaf, '--reference <number>', 'help.filing.balance.record.option.reference');
  optionByKey(leaf, '--amount <amount>', 'help.filing.balance.record.option.amount');
  optionByKey(leaf, '--offset-period <YYYY-MM>', 'help.filing.balance.record.option.offset_period');
  optionByKey(leaf, '--dry-run', 'cli.flag.dry_run');
  // Not open to the agent: a person says what they asked the SAT for.
  declareRisk(leaf, {
    risk: 'escritura', agent: false, remote: 'server', fileOutputs: ['output'],
    writes: 'tax_balance_uses (one row per use, append-only)',
  });
  leaf.addHelpText('after', () => `\n${t('help.filing.balance.record.footer')}\n`);
  leaf.action(async (opts: Opts, cmd: Command) => {
    try {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const { form, kind, use } = parseUse(opts);
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const who = await resolveReviewer(ctx.tenantId, opts.user);
      const today = await todayFor({ tenantId: ctx.tenantId, entityId: ctx.entityId });
      if (use.usedOn > today) {
        throw validationFailed({ key: 'filing.balance.used_on_in_future', params: { value: use.usedOn, today } });
      }
      const scope = entityScope(ctx.tenantId, ctx.entityId);
      const full = { ...use, recordedBy: who.userId };
      const saved = dryRun ? await rehearse((c) => recordBalanceUse(scope, full, c)) : await recordBalanceUse(scope, full);
      render(
        [{
          id: dryRun ? '' : saved.id, form, kind, acuse: saved.sourceAcknowledgement, period: saved.sourcePeriod,
          used_on: use.usedOn, amount: saved.amount, reference: use.reference,
          offset_period: use.kind === 'compensation' ? use.offsetPeriod : null, left: saved.left,
          recorded_by: who.email, recorded_at: dryRun ? '' : saved.recordedAt, dry_run: dryRun,
        }],
        { ...opts, idField: 'id', numeric: ['amount', 'left'] }
      );
      if (form === 'ieps' && kind === 'refund') {
        process.stderr.write(deps.palette.yellow(`  ${t('filing.balance.ieps_refund')}\n`));
      }
      if (legible(opts)) {
        process.stderr.write(deps.palette.dim(`  ${t(dryRun ? 'filing.balance.dry_run' : 'filing.balance.recorded')}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
