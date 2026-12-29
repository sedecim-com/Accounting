import { stdin, stdout } from 'node:process';
import readline from 'node:readline/promises';
import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { entityScope, type EntityScope } from '../database/scope.js';
import { t } from '../i18n/index.js';
import { calculatePayRun, getPayRun } from '../services/payroll/common/pay-run-service.js';
import type { PtuRole } from '../services/payroll/mx/ptu-distribution.js';
import type { VoidShown } from '../services/payroll/common/pay-run-void.js';
import { voidPtuRun } from '../services/payroll/mx/ptu-void.js';
import { ConflictError } from '../utils/errors.js';
import { confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';
import { payRunRow } from './pay-run-command.js';
import { askThenVoid } from './pay-run-void-command.js';
import type { PtuDeps } from './ptu-command.js';
import {
  abortedByUser, argumentByKey, blockedByState, declareRisk, describeCommand, exitCodeFor, gateMutation, legible,
  optionByKey, render, requireExplicitEntity, withContext, withOutput,
} from './kernel/index.js';

// ============================================================
// mnemosine ptu run · ptu void — MNE-001-943 (#1419), part 2
//
// `ptu run` calculates a run of type `bonus` from the distribution sheet that
// `ptu allocate` shows; no amount is typed. The run is then approved, posted,
// stamped and paid by the `pay-run` leaves, as any other. `ptu void` undoes it
// before it is paid and gives the PTU provision back.
// ============================================================

interface RunOpts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  year?: string; excluded?: string; eventual?: string; confidence?: string; positionAverage?: string; unclaimed?: string;
  dryRun?: boolean; yes?: boolean; reason?: string;
}

type ParseSheet = (opts: RunOpts) => { year: number; roles: Map<string, Exclude<PtuRole, 'ordinary'>>; positionAverages: Map<string, string> };

/** A state refusal of the service is exit 5 (blocked by state), as in the `pay-run` family. */
async function blockedOnConflict<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ConflictError) throw blockedByState(err.messageKey ?? err.message);
    throw err;
  }
}

async function ask(deps: PtuDeps, question: string): Promise<boolean> {
  if (deps.confirm) return deps.confirm(question);
  if (!stdin.isTTY) throw abortedByUser({ key: 'ptu.void.no_terminal' });
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    const answer = await confirmarConReintento(
      (q) => rl.question(q).catch(() => null), deps.palette.cyan(yesNoPrompt(question)));
    if (answer.incomprendida !== undefined) process.stderr.write(`${noEntendi(answer.incomprendida)}\n`);
    return answer.si;
  } finally {
    rl.close();
  }
}

export function registerPtuRun(family: Command, deps: PtuDeps, parseSheet: ParseSheet): void {
  const act = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };
  /** The tenant FIRST: entity resolution is bounded by it. A write never guesses the entity. */
  const writer = async (opts: RunOpts): Promise<{ scope: EntityScope; userId: string }> => {
    bootstrapTenant(opts.tenant);
    const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
    const who = await resolveReviewer(ctx.tenantId, opts.user);
    return { scope: entityScope(ctx.tenantId, ctx.entityId), userId: who.userId };
  };
  const dim = (line: string): void => { process.stderr.write(deps.palette.dim(`  ${line}\n`)); };

  const pay = describeCommand(
    argumentByKey(family.command('run').alias('ejecutar'), '<pay-run>', 'help.ptu.run.argument.pay_run'), 'help.ptu.run.description');
  withContext(pay);
  withOutput(pay);
  optionByKey(pay, '--year <yyyy>', 'help.ptu.run.option.year');
  optionByKey(pay, '--excluded <numbers>', 'help.ptu.allocate.option.excluded');
  optionByKey(pay, '--eventual <numbers>', 'help.ptu.allocate.option.eventual');
  optionByKey(pay, '--confidence <numbers>', 'help.ptu.allocate.option.confidence');
  optionByKey(pay, '--position-average <number=amount,...>', 'help.ptu.allocate.option.position_average');
  optionByKey(pay, '--unclaimed <numbers>', 'help.ptu.run.option.unclaimed');
  // Who is excluded and who has not collected are the employer's facts, so the agent does not type them.
  declareRisk(pay, {
    risk: 'escritura', agent: false, remote: 'server', fileOutputs: ['output'],
    writes: 'paychecks of the run, one per worker with a share, replacing the ones it had; pay_runs totals; NEVER journal_entries',
  });
  pay.addHelpText('after', () => `\n${t('help.ptu.run.footer')}\n`);
  pay.action((id: string, opts: RunOpts, cmd: Command) => act(async () => {
    gateMutation(cmd, opts as unknown as Record<string, unknown>);
    const { year, roles, positionAverages } = parseSheet(opts);
    const unclaimed = (opts.unclaimed ?? '').split(',').map((n) => n.trim()).filter((n) => n !== '');
    const { scope, userId } = await writer(opts);
    const before = await getPayRun(id, scope);
    await blockedOnConflict(() => calculatePayRun(
      id, { tenant_id: scope.tenantId, pay_period_id: before.pay_period_id, employee_inputs: [], created_by: userId },
      scope, { scope, year, roles, positionAverages, unclaimed }));
    render([{ ...payRunRow(await getPayRun(id, scope)), ptu_year: year }], {
      ...opts, idField: 'id', numeric: ['gross', 'employee_taxes', 'employer_taxes', 'net_pay', 'employer_cost'],
    });
    if (legible(opts)) dim(t('ptu.run.next', { id }));
  }));

  const undo = describeCommand(
    argumentByKey(family.command('void').alias('anular'), '<pay-run>', 'help.ptu.void.argument.pay_run'), 'help.ptu.void.description');
  withContext(undo);
  withOutput(undo);
  declareRisk(undo, {
    risk: 'irreversible', agent: false, remote: 'server', fileOutputs: ['output'],
    llave: { innecesaria: t('ptu.void.key_not_needed') },
    writes: 'pay_runs.status, a reversing journal_entry for each entry of the run, employer_tax_liabilities (its pending rows), audit_log',
  });
  undo.addHelpText('after', () => `\n${t('help.ptu.void.footer')}\n`);
  undo.action((id: string, opts: RunOpts, cmd: Command) => act(async () => {
    const { dryRun, reason } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
    const { scope, userId } = await writer(opts);
    const go = (how: { dryRun?: boolean; shown?: VoidShown }) => voidPtuRun(scope, id, { userId, reason: reason ?? '', ...how });
    // The rehearsal is the real act, rolled back: what the service refuses is refused before anyone confirms.
    const r = await blockedOnConflict(() =>
      dryRun || opts.yes
        ? go({ dryRun })
        : askThenVoid(go, async ({ year, workers, amount, shown }) => {
            const said = { run: id, year, workers, amount, entries: shown.entries.length };
            if (!(await ask(deps, t('ptu.void.confirm', said)))) throw abortedByUser();
          })
    );
    render([{ id, outcome: dryRun ? 'dry_run' : 'voided', ptu_year: r.year, employees: r.workers, ptu: r.amount, reversals: dryRun ? [] : r.reversals }],
      { ...opts, idField: 'id', numeric: ['ptu'] });
    if (legible(opts)) dim(t(dryRun ? 'ptu.void.dry_run' : 'ptu.void.done', { year: r.year }));
  }));
}
