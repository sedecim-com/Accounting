import type { Command } from 'commander';
import { resolveReviewer } from '../ai/draft-service.js';
import { VOID_CHANGED, voidPayRun, type PayRunVoided, type VoidShown } from '../services/payroll/common/pay-run-void.js';
import { getLanguage, t } from '../i18n/index.js';
import { ConflictError } from '../utils/errors.js';
import type { PayRunPostHelpers, PostOpts } from './pay-run-post-command.js';
import {
  abortedByUser,
  argumentByKey,
  declareRisk,
  describeCommand,
  gateMutation,
  legible,
  render,
  withContext,
  withOutput,
  type Row,
} from './kernel/index.js';

// ============================================================
// mnemosine pay-run void — MNE-001-1099 (#1416)
//
// A run not yet paid is voided whole, with its reason: one worker leaves a run
// by calculating it again without them, while it is not approved. The act and
// every refusal live in pay-run-void.ts, the service `ptu void` calls too.
//
// The rehearsal is the real act rolled back, and it runs before the question:
// what the service refuses is refused before anyone confirms. What the question
// shows goes with the act: if the run changed meanwhile, nothing is written and
// the question is asked again.
// ============================================================

/** What voiding did, or would do, as one printable row. */
export function voidedRow(id: string, r: PayRunVoided, dryRun: boolean): Row {
  return {
    id,
    outcome: dryRun ? 'dry_run' : 'voided',
    was: r.from,
    employees: r.workers,
    // The numbers of a rehearsal are rolled back with it: another entry takes them.
    entries_reversed: r.reversals.length,
    reversals: dryRun ? [] : r.reversals,
    tax_rows_removed: r.taxRows,
    month_quotas: r.quotas.map((q) => `${q.taxType} ${q.month}: ${q.was} -> ${q.now ?? '0.00'}`),
    sua_months: r.suaMonths,
    later_runs: r.laterRuns.map((o) => `${o.id} ${o.status} ${o.pay_date}`),
  };
}

/** Shows the run and voids that run, asking again while it changes under the question. `ptu void` uses it too. */
export async function askThenVoid<T extends { shown: VoidShown }>(
  act: (how: { dryRun?: boolean; shown?: VoidShown }) => Promise<T>,
  confirm: (seen: T) => Promise<void>
): Promise<T> {
  for (;;) {
    const seen = await act({ dryRun: true });
    await confirm(seen);
    try {
      return await act({ shown: seen.shown });
    } catch (err) {
      if (!(err instanceof ConflictError) || err.messageKey?.key !== VOID_CHANGED) throw err;
      process.stderr.write(`  ${err.localized(getLanguage())}\n`);
    }
  }
}

export function registerPayRunVoidCommand(payRun: Command, h: PayRunPostHelpers): void {
  const undo = describeCommand(
    argumentByKey(payRun.command('void').alias('anular'), '<id>', 'help.pay_run.void.argument.id'),
    'help.pay_run.void.description'
  );
  withContext(undo);
  withOutput(undo);
  declareRisk(undo, {
    risk: 'irreversible',
    agent: false,
    remote: 'server',
    fileOutputs: ['output'],
    llave: { innecesaria: t('payrun.void.key_not_needed') },
    writes:
      'pay_runs.status (draft, calculated or approved → voided, with voided_at and void_reason); a reversing ' +
      'journal_entry for each entry of the run; employer_tax_liabilities (its pending rows out, and the month-end ' +
      'quotas recomputed without it); audit_log',
  });
  undo.addHelpText('after', () => `\n${t('help.pay_run.void.footer')}\n`);
  undo.action((id: string, opts: PostOpts & { reason?: string }, cmd: Command) =>
    h.run(async () => {
      const { dryRun, reason } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const scope = await h.scopeForWrite(opts);
      const { userId } = await resolveReviewer(scope.tenantId, opts.user);
      const act = (how: { dryRun?: boolean; shown?: VoidShown }) =>
        voidPayRun(scope, id, { userId, reason: reason ?? '', ...how });
      const done = await h.blockedOnConflict(() =>
        dryRun || opts.yes === true
          ? act({ dryRun })
          : askThenVoid(act, async ({ workers, shown }) => {
              const said = { id, status: shown.status, employees: workers, net: shown.net, entries: shown.entries.length };
              if (!(await h.ask(t('payrun.void.confirm', said)))) throw abortedByUser({ key: 'payrun.void.aborted' });
            })
      );
      render([voidedRow(id, done, dryRun)], { ...opts, idField: 'id' });
      if (!legible(opts)) return;
      const p = h.palette;
      const warn = (line: string): void => { process.stderr.write(p.yellow(`  ${line}\n`)); };
      if (done.suaMonths.length > 0) warn(t('payrun.void.sua_generated', { months: done.suaMonths.join(', ') }));
      const again = done.laterRuns.filter((o) => o.status === 'calculated').map((o) => o.id);
      const kept = done.laterRuns.filter((o) => o.status !== 'calculated').map((o) => o.id);
      if (again.length > 0) warn(t('payrun.void.later_calculated', { runs: again.join(', ') }));
      if (kept.length > 0) warn(t('payrun.void.later_approved', { runs: kept.join(', ') }));
      if (done.federalDatesKept) warn(t('payrun.void.federal_dates_kept'));
      process.stderr.write(p.dim(`  ${dryRun ? t('payrun.void.dry_run', { id }) : t('payrun.void.done', { id, period: done.period, type: done.type })}\n`));
    })
  );
}
