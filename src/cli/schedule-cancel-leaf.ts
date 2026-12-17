import type { Command } from 'commander';
import type { PoolClient } from 'pg';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { withTransaction } from '../database/connection.js';
import { t } from '../i18n/index.js';
import type { PrepaidKind } from '../services/accruals/prepaid-service.js';
import { cancelSchedule, REMAINDER_DISPOSITIONS } from '../services/accruals/schedule-cancellation.js';
import { isRealCalendarDate } from '../utils/calendar-date.js';
import type { Palette } from './palette.js';
import {
  ExitCode,
  argumentByKey,
  declareRisk,
  describeCommand,
  gateMutation,
  optionByKey,
  render,
  requireExplicitEntity,
  usageError,
  withContext,
  withOutput,
  type ExitCodeValue,
} from './kernel/index.js';

// ============================================================
// MNE-001-888 (#111) · `prepaid cancel` and `deferred-revenue cancel`, one
// leaf in two families. Leaves a draft in `mnemosine review` for what the
// ledger still holds of a schedule; the approval cancels it and the run then
// skips it (services/accruals/schedule-cancellation.ts). Posts nothing.
// `--reason` comes from the risk kernel, as for every `cancel`; `--dry-run`
// runs the real path and rolls it back. Human-only, as the rest of the
// register: the agent may not end a contract.
// ============================================================

interface CancelOpts {
  entity?: string;
  tenant?: string;
  user?: string;
  json?: boolean;
  fields?: string;
  date: string;
  reason?: string;
  refundAccount?: string;
  remainder?: string;
  dryRun?: boolean;
}

/** The rehearsed act: thrown to abort the transaction of the rehearsal. */
class Rehearsal<T> extends Error {
  constructor(readonly result: T) {
    super('cancellation rehearsal finished');
    this.name = 'Rehearsal';
  }
}

async function rehearse<T>(act: (client: PoolClient) => Promise<T>): Promise<T> {
  try {
    return await withTransaction(async (client) => {
      throw new Rehearsal(await act(client));
    });
  } catch (err) {
    if (!(err instanceof Rehearsal)) throw err;
    return (err as Rehearsal<T>).result;
  }
}

export function registerCancelLeaf(
  family: Command,
  kind: PrepaidKind,
  deps: { palette: Palette; home?: string; run: (fn: () => Promise<ExitCodeValue | void>) => Promise<void> }
): void {
  const revenue = kind === 'deferred_revenue';
  const leaf = describeCommand(
    family.command('cancel').alias('cancelar'),
    revenue ? 'help.deferred_revenue.cancel.description' : 'help.prepaid.cancel.description'
  );
  argumentByKey(leaf, '<id>', revenue ? 'help.deferred_revenue.cancel.argument.id' : 'help.prepaid.cancel.argument.id');
  withContext(leaf);
  withOutput(leaf);
  optionByKey(leaf, '--date <date>', revenue ? 'help.deferred_revenue.cancel.option.date' : 'help.prepaid.cancel.option.date', {
    mandatory: true,
  });
  if (revenue) {
    optionByKey(leaf, `--remainder <${REMAINDER_DISPOSITIONS.join('|')}>`, 'help.deferred_revenue.cancel.option.remainder', {
      mandatory: true,
    });
  }
  optionByKey(
    leaf,
    '--refund-account <code>',
    revenue ? 'help.deferred_revenue.cancel.option.refund_account' : 'help.prepaid.cancel.option.refund_account'
  );
  optionByKey(leaf, '--dry-run', 'cli.flag.dry_run');
  declareRisk(leaf, {
    risk: 'escritura',
    agent: false,
    remote: 'server',
    fileOutputs: ['output'],
    writes:
      'ai_drafts (one journal entry draft for mnemosine review) + audit_log; ' +
      'prepaid_expenses.status → cancelled only when a person approves it',
  });
  leaf.addHelpText('after', () =>
    `\n${t(revenue ? 'help.deferred_revenue.cancel.footer' : 'help.prepaid.cancel.footer')}\n`
  );
  leaf.action((id: string, opts: CancelOpts, cmd: Command) =>
    deps.run(async () => {
      const { dryRun, reason } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const date = opts.date;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isRealCalendarDate(date)) {
        throw usageError({ key: 'ap.prepaid.flag.date_invalid', params: { flag: '--date', value: date } });
      }
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const act = (client?: PoolClient) =>
        cancelSchedule(ctx.entityId, kind, id, date, reason ?? (dryRun ? 'dry run' : ''), reviewer.userId, {
          client,
          refundAccount: opts.refundAccount,
          disposition: opts.remainder,
        });
      const r = dryRun ? await rehearse(act) : await act();

      render([{ ...r }], { ...opts, idField: 'draft_id', numeric: ['total', 'accrued', 'remainder'] });
      const err = process.stderr;
      err.write(
        `${t('accruals.schedule.cancel.done', {
          description: r.description,
          draft: r.draft_id,
          remainder: r.remainder,
          balance_account: r.balance_account,
          account: r.account,
          disposition: r.disposition,
        })}\n`
      );
      if (dryRun) err.write(deps.palette.dim(`${t('dry_run_rolled_back')}\n`));
      return ExitCode.OK;
    })
  );
}
