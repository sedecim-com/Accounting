import * as readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import Decimal from 'decimal.js';
import type { Command } from 'commander';
import { confirmarConReintento, yesNoPrompt } from './kernel/confirmacion.js';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { resolvePeriod } from '../services/accounting/fiscal-calendar-service.js';
import { getLanguage, t } from '../i18n/index.js';
import { textIn } from '../utils/errors.js';
import {
  CONVENCIONES_AMORTIZACION,
  calcularAmortizacion,
  type AmortizationResult,
} from '../services/accruals/amortization-math.js';
import {
  centsWithoutSchedule,
  deferredRevenueGap,
  listDeferredRevenueSchedules,
  type DeferredRevenueSchedule,
} from '../services/accruals/deferred-revenue-queries.js';
import { todayFor } from '../services/policy/today.js';
import { terminalText } from '../utils/printable-text.js';
import {
  criteriosDeAnticipo,
  medianocheLocal,
  registrarPagoAnticipado,
  revisionDeAmortizacionAlCierre,
} from '../services/accruals/prepaid-service.js';
import { runMonthlyDeferredRevenue } from '../services/accruals/amortization-run.js';
import {
  calendarioDe,
  elegirAnticipo,
  enteroPositivo,
  exigirFecha,
  exigirImporte,
  exigirOrigen,
  exigirPeriodo,
  periodosRestantes,
} from './prepaid-command.js';
import { registerCancelLeaf } from './schedule-cancel-leaf.js';
import type { Palette } from './palette.js';
import {
  ExitCode,
  abortedByUser,
  argumentByKey,
  declareRisk,
  describeCommand,
  exitCodeFor,
  gateMutation,
  optionByKey,
  render,
  requireExplicitEntity,
  resolveActiveEntity,
  usageError,
  validationFailed,
  withContext,
  withOutput,
  type ExitCodeValue,
  type Row,
} from './kernel/index.js';

// ============================================================
// mnemosine deferred-revenue, with its Spanish alias (MNE-001-299, #111)
//
// Revenue billed or collected before the service is rendered is a contract
// liability (NIF D-1), and this family gives it the calendar `prepaid` gives a
// prepaid expense: the same register (migration 347, kind deferred_revenue),
// the same arithmetic and the same run. `create` ADOPTS a credit already on
// the contract liability (its role's account, 2158), as `prepaid
// create` adopts a debit on 1160; it never posts it. `run` recognizes a
// period: DR liability / CR revenue, no IVA (caused at collection, LIVA art.
// 1o.-B). `closing run` runs the same engine in its own step.
//
// `list`, `show` and `gap` (MNE-001-852) read: every schedule with its status,
// cancelled and finished ones too, and what the ledger credits to the
// liability with no schedule behind it, entry by entry. The agent may run
// them. The --json columns are English under every locale; a table says the
// status in the reader's language.
// ============================================================

// Copyable invocations, by key: each one parses against this command tree.
const examples = (key: `help.deferred_revenue.${'create' | 'run' | 'list' | 'show' | 'gap.show'}.footer`): string => `\n${t(key)}\n`;

/** The months of a schedule, as `create --dry-run` and `show` print them. */
const scheduleRows = (months: AmortizationResult[]): Row[] =>
  months.map((r) => ({
    period: r.period_number,
    month: `${r.period_start_date.getFullYear()}-${String(r.period_start_date.getMonth() + 1).padStart(2, '0')}`,
    days: r.days_covered,
    revenue: r.amortization_amount,
    liability_left: r.remaining_balance,
  }));
const SCHEDULE_NUMERIC = ['period', 'days', 'revenue', 'liability_left'];

/** A schedule's status in the reader's language, for a table; --json and csv keep the stored code. */
const statusLabel = (status: string): string =>
  t('deferred_revenue.status', { status: status as DeferredRevenueSchedule['status'] });

export interface DeferredRevenueCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Test seam: answers the confirmation of `deferred-revenue run`. */
  confirm?: (question: string) => Promise<boolean>;
}

interface CommonOpts {
  entity?: string;
  tenant?: string;
  user?: string;
  json?: boolean;
  fields?: string;
}

export function registerDeferredRevenueCommand(program: Command, deps: DeferredRevenueCommandDeps): void {
  const family = describeCommand(
    program.command('deferred-revenue').alias('ingreso-diferido'),
    'help.deferred_revenue.description'
  );

  const run = async (fn: () => Promise<ExitCodeValue | void>): Promise<void> => {
    try {
      await deps.shutdown((await fn()) ?? 0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };
  const entityOf = async (opts: CommonOpts) => {
    bootstrapTenant(opts.tenant);
    const { ctx } = await resolveActiveEntity(
      { entity: opts.entity },
      { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
    );
    return ctx;
  };
  const entityForWrite = async (opts: CommonOpts) => {
    bootstrapTenant(opts.tenant);
    return requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
  };
  const ask = async (question: string): Promise<boolean> => {
    if (deps.confirm) return deps.confirm(question);
    if (!stdin.isTTY) return false;
    const rl = readline.createInterface({ input: stdin, output: stdout });
    try {
      const verdict = await confirmarConReintento(
        (p) => rl.question(p).catch(() => null),
        deps.palette.cyan(yesNoPrompt(question))
      );
      return verdict.si;
    } finally {
      rl.close();
    }
  };

  // ---- deferred-revenue create ------------------------------------------
  const create = describeCommand(family.command('create').alias('crear'), 'help.deferred_revenue.create.description');
  argumentByKey(create, '<description>', 'help.deferred_revenue.create.argument.description');
  withContext(create);
  withOutput(create);
  optionByKey(create, '--amount <amount>', 'help.deferred_revenue.create.option.amount');
  optionByKey(create, '--start <date>', 'help.deferred_revenue.create.option.start');
  optionByKey(create, '--end <date>', 'help.deferred_revenue.create.option.end');
  optionByKey(create, '--origin <cfdi|manual|saldo_preexistente>', 'help.deferred_revenue.create.option.origin');
  optionByKey(create, '--source-entry <id>', 'help.deferred_revenue.create.option.source_entry');
  optionByKey(create, '--reference <text>', 'help.deferred_revenue.create.option.reference');
  optionByKey(create, '--dry-run', 'help.deferred_revenue.create.option.dry_run');
  // A master-data write the agent may not make: the register is no review queue.
  declareRisk(create, {
    risk: 'escritura',
    agent: false,
    writes: 'prepaid_expenses (kind deferred_revenue, the schedule header); no journal entry — the credit is already in the ledger',
  });
  create.addHelpText('after', () => examples('help.deferred_revenue.create.footer'));
  create.action(
    (
      description: string,
      opts: CommonOpts & { amount?: string; start?: string; end?: string; origin?: string; sourceEntry?: string; reference?: string; dryRun?: boolean },
      cmd: Command
    ) =>
      run(async () => {
        const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
        const missing = [
          opts.amount ? null : '--amount',
          opts.start ? null : '--start',
          opts.end ? null : '--end',
          opts.origin ? null : '--origin',
        ].filter((f): f is string => f !== null);
        if (missing.length > 0) {
          throw usageError({ key: 'deferred_revenue.create.flags_missing', params: { flags: missing.join(', ') } });
        }
        const amount = exigirImporte('--amount', opts.amount as string);
        const start = exigirFecha('--start', opts.start as string);
        const end = exigirFecha('--end', opts.end as string);
        const origin = exigirOrigen(opts.origin);
        if (origin === 'cfdi' && opts.sourceEntry === undefined) {
          throw usageError({ key: 'deferred_revenue.create.cfdi_needs_source_entry' });
        }
        const ctx = await entityForWrite(opts);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const err = process.stderr;

        if (dryRun) {
          const criteria = await criteriosDeAnticipo(ctx.tenantId, ctx.entityId, 'deferred_revenue');
          const rows = calcularAmortizacion({
            importe: amount,
            inicio: medianocheLocal(start),
            fin: medianocheLocal(end),
            convencion: criteria.convencion,
          });
          render(scheduleRows(rows), { ...opts, idField: 'period', numeric: SCHEDULE_NUMERIC });
          err.write(
            deps.palette.dim(
              `${t('deferred_revenue.create.dry_run_done', { count: rows.length, amount: new Decimal(amount).toFixed(2), convention: criteria.convencion })}\n`
            )
          );
          return ExitCode.OK;
        }

        const created = await registrarPagoAnticipado({
          entityId: ctx.entityId,
          kind: 'deferred_revenue',
          descripcion: description,
          importe: amount,
          inicio: start,
          fin: end,
          origen: origin,
          createdBy: reviewer.userId,
          referencia: opts.reference,
          sourceJournalEntryId: opts.sourceEntry,
        });
        render(
          [
            {
              id: created.anticipo.id,
              description: created.anticipo.description,
              total_amount: created.anticipo.total_amount,
              coverage_start: created.anticipo.coverage_start_date,
              coverage_end: created.anticipo.coverage_end_date,
              convention: created.anticipo.amortization_convention,
              periods: created.calendario.length,
              origin: created.anticipo.origin,
            },
          ],
          { ...opts, idField: 'id', numeric: ['total_amount', 'periods'] }
        );
        err.write(deps.palette.green(`✔ ${t('deferred_revenue.create.done', { count: created.calendario.length })}\n`));
        return ExitCode.OK;
      })
  );

  // ---- deferred-revenue list (MNE-001-852) -------------------------------
  // CONTRACT (MNE-001-852): the rows of `list --json`, `show --json` and `gap --json`.
  const list = describeCommand(family.command('list').alias('listar'), 'help.deferred_revenue.list.description');
  withContext(list);
  withOutput(list);
  optionByKey(list, '-n, --limit <n>', 'help.deferred_revenue.list.option.limit', { parser: enteroPositivo('--limit') });
  optionByKey(list, '--offset <n>', 'help.deferred_revenue.list.option.offset', { parser: enteroPositivo('--offset') });
  optionByKey(list, '--as-of <date>', 'help.deferred_revenue.list.option.as_of');
  declareRisk(list, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  list.addHelpText('after', () => examples('help.deferred_revenue.list.footer'));
  list.action((opts: CommonOpts & { limit?: number; offset?: number; asOf?: string }) =>
    run(async () => {
      const asked = opts.asOf === undefined ? undefined : exigirFecha('--as-of', opts.asOf);
      const ctx = await entityOf(opts);
      const day = medianocheLocal(asked ?? (await todayFor({ tenantId: ctx.tenantId, entityId: ctx.entityId })));
      const all = await listDeferredRevenueSchedules(ctx.entityId);
      const covering =
        asked === undefined
          ? all
          : all.filter((s) => medianocheLocal(s.coverage_start_date) <= day && medianocheLocal(s.coverage_end_date) >= day);
      const from = opts.offset ?? 0;
      const page = covering.slice(from, opts.limit === undefined ? undefined : from + opts.limit);
      render(
        page.map((s) => {
          const months = calendarioDe(s);
          return {
            id: s.id,
            description: s.description,
            status: s.status,
            currency: ctx.currency,
            total_amount: s.total_amount,
            recognized: s.recognized,
            liability_left: s.liability_left,
            coverage_start: s.coverage_start_date,
            coverage_end: s.coverage_end_date,
            convention: s.amortization_convention,
            periods: months?.length ?? '',
            periods_left: months === null ? '' : s.status === 'cancelled' ? 0 : periodosRestantes(months, day),
            origin: s.origin,
            source_entry: s.source_journal_entry_id,
          };
        }),
        {
          ...opts,
          idField: 'id',
          total: covering.length,
          numeric: ['total_amount', 'recognized', 'liability_left', 'periods', 'periods_left'],
          labelled: { status: statusLabel },
        }
      );
      const err = process.stderr;
      if (covering.length === 0) err.write(deps.palette.dim(`${t('deferred_revenue.list.none')}\n`));
      // What no row claims, after what does: on stderr in every format, as `prepaid list` does.
      const gap = await deferredRevenueGap(ctx.entityId);
      if (gap === null) err.write(deps.palette.dim(`${t('deferred_revenue.list.no_account')}\n`));
      else if (gap.hasGap) {
        err.write(
          deps.palette.yellow(`  ⚠ ${t('deferred_revenue.list.gap', { amount: centsWithoutSchedule(gap.gap), currency: ctx.currency })}\n`)
        );
      }
      return ExitCode.OK;
    })
  );

  // ---- deferred-revenue show (MNE-001-852) -------------------------------
  const show = describeCommand(family.command('show').alias('ver'), 'help.deferred_revenue.show.description');
  argumentByKey(show, '<idOrDescription>', 'help.deferred_revenue.show.argument.id_or_description');
  withContext(show);
  withOutput(show);
  declareRisk(show, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  show.addHelpText('after', () => examples('help.deferred_revenue.show.footer'));
  show.action((ref: string, opts: CommonOpts) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const schedule = elegirAnticipo(await listDeferredRevenueSchedules(ctx.entityId), ref, {
        notFound: 'deferred_revenue.show.not_found',
        ambiguous: 'deferred_revenue.show.ambiguous',
      });
      const months = calendarioDe(schedule);
      if (months === null) {
        throw validationFailed({
          key: 'ap.prepaid.show.unknown_convention',
          params: {
            description: schedule.description,
            convention: schedule.amortization_convention,
            conventions: CONVENCIONES_AMORTIZACION.join(', '),
          },
        });
      }
      render(scheduleRows(months), { ...opts, idField: 'period', numeric: SCHEDULE_NUMERIC });
      process.stderr.write(
        deps.palette.dim(
          `${t('deferred_revenue.show.summary', {
            description: terminalText(schedule.description),
            status: schedule.status,
            total: new Decimal(schedule.total_amount).toFixed(2),
            currency: ctx.currency,
            convention: schedule.amortization_convention,
            origin: schedule.origin,
            recognized: new Decimal(schedule.recognized).toFixed(2),
            left: new Decimal(schedule.liability_left).toFixed(2),
          })}\n${t('deferred_revenue.show.rows_are_schedule', { status: schedule.status })}\n`
        )
      );
      return ExitCode.OK;
    })
  );

  // ---- deferred-revenue gap show (MNE-001-852) ---------------------------
  // `gap` is no verb of the closed list (R3), so the leaf is `gap show`; it is the group's default,
  // and `deferred-revenue gap` alone answers it.
  const gapGroup = describeCommand(family.command('gap').alias('hueco'), 'help.deferred_revenue.gap.description');
  const gapLeaf = describeCommand(
    gapGroup.command('show', { isDefault: true }).alias('ver'),
    'help.deferred_revenue.gap.show.description'
  );
  withContext(gapLeaf);
  withOutput(gapLeaf);
  declareRisk(gapLeaf, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  gapLeaf.addHelpText('after', () => examples('help.deferred_revenue.gap.show.footer'));
  gapLeaf.action((opts: CommonOpts) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const gap = await deferredRevenueGap(ctx.entityId);
      if (gap === null) throw validationFailed({ key: 'deferred_revenue.gap.no_account' });
      render(
        gap.entries.map((e) => ({
          id: e.journal_entry_id,
          entry_number: e.entry_number,
          entry_date: e.entry_date,
          description: e.description,
          currency: ctx.currency,
          credited: e.credited,
          scheduled: e.scheduled,
          without_schedule: e.unscheduled,
        })),
        { ...opts, idField: 'id', numeric: ['credited', 'scheduled', 'without_schedule'] }
      );
      const err = process.stderr;
      const money = (amount: string): string => new Decimal(amount).toFixed(2);
      err.write(
        `${t('deferred_revenue.gap.summary', {
          ledger: money(gap.ledger),
          scheduled: money(gap.scheduled),
          gap: gap.hasGap ? centsWithoutSchedule(gap.gap) : money(new Decimal(gap.gap).abs().toFixed(4)),
          currency: ctx.currency,
          state: gap.hasGap ? 'gap' : new Decimal(money(gap.gap)).lessThan(0) ? 'short' : 'other',
        })}\n`
      );
      if (gap.hasGap) {
        if (centsWithoutSchedule(gap.listed) !== centsWithoutSchedule(gap.gap)) {
          err.write(
            deps.palette.yellow(`  ⚠ ${t('deferred_revenue.gap.entries_differ', { listed: centsWithoutSchedule(gap.listed), gap: centsWithoutSchedule(gap.gap), currency: ctx.currency })}\n`)
          );
        }
        err.write(deps.palette.dim(`${t('deferred_revenue.gap.remedy')}\n`));
      }
      return ExitCode.OK;
    })
  );

  // ---- deferred-revenue run ---------------------------------------------
  const runLeaf = describeCommand(family.command('run').alias('ejecutar'), 'help.deferred_revenue.run.description');
  withContext(runLeaf);
  withOutput(runLeaf);
  optionByKey(runLeaf, '--period <expr>', 'help.deferred_revenue.run.option.period');
  // IRREVERSIBLE: it posts to the ledger of 041. The engine refuses a second
  // live row for the same schedule and period (059's UNIQUE, the brake read
  // with the list), so a retry posts nothing: a key would be a fourth guard.
  declareRisk(runLeaf, {
    risk: 'irreversible',
    agent: false,
    writes:
      'journal_entries + journal_entry_lines (one adjusting entry per deferred-revenue schedule), ' +
      'prepaid_amortization_schedules, prepaid_expenses',
    llave: { innecesaria: t('deferred_revenue.run.key_unneeded') },
  });
  runLeaf.addHelpText('after', () => examples('help.deferred_revenue.run.footer'));
  runLeaf.action((opts: CommonOpts & { period?: string; dryRun?: boolean; yes?: boolean }, cmd: Command) =>
    run(async () => {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const ctx = await entityForWrite(opts);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const period = await resolvePeriod(ctx.entityId, exigirPeriodo(opts.period));
      const review = await revisionDeAmortizacionAlCierre(ctx.entityId, period.id, 'deferred_revenue');
      const err = process.stderr;
      render(
        review.pendientes.map((p) => ({ id: p.id, description: p.description, liability_left: p.remaining_amount })),
        { ...opts, idField: 'id', numeric: ['liability_left'] }
      );
      if (review.pendientes.length === 0) {
        err.write(deps.palette.dim(`${t('deferred_revenue.run.nothing', { period: review.periodo })}\n`));
        return ExitCode.OK;
      }
      if (dryRun) {
        err.write(deps.palette.dim(`${t('deferred_revenue.run.dry_run_done', { count: review.pendientes.length, period: review.periodo })}\n`));
        return ExitCode.OK;
      }
      if (opts.yes !== true) {
        const ok = await ask(t('deferred_revenue.run.confirm', { count: review.pendientes.length, period: review.periodo }));
        if (!ok) throw abortedByUser({ key: 'deferred_revenue.run.aborted' });
      }
      const result = await runMonthlyDeferredRevenue(ctx.entityId, period.id, reviewer.userId);
      for (const e of result.errors) err.write(deps.palette.yellow(`  ⚠ ${textIn(e, getLanguage())}\n`));
      err.write(
        deps.palette.green(
          `✔ ${t('deferred_revenue.run.done', { count: result.processed, period: review.periodo, total: result.total })}\n`
        )
      );
      return result.errors.length > 0 ? ExitCode.VALIDATION : ExitCode.OK;
    })
  );

  // ---- deferred-revenue cancel (MNE-001-888) -----------------------------
  registerCancelLeaf(family, 'deferred_revenue', { palette: deps.palette, home: deps.home, run });
}
