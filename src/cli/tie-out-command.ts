import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolvePeriodRange } from '../services/reporting/report-service.js';
import {
  getStatementTies,
  type InapplicableReason,
  type StatementTie,
  type StatementTieName,
  type TieSource,
  type TieStatus,
} from '../services/reporting/statement-ties.js';
import { t, type TranslationKey } from '../i18n/index.js';
import type { Palette } from './palette.js';
import {
  checkExitCode,
  declareRisk,
  describeCommand,
  exitCodeFor,
  optionByKey,
  render,
  resolveActiveEntity,
  usageError,
  validationFailed,
  withContext,
  withOutput,
  withStrict,
  withTime,
  type Row,
} from './kernel/index.js';

// ============================================================
// mnemosine tie-out check --scope statements (and its Spanish aliases)
//
// MNE-001-874 (#1067). The catalogue reserves `tie-out check --scope` for the
// ties of a subledger against its control account. The ties of the financial
// statements to each other are one more scope of the same command, and the
// only one built: any other name the catalogue reserves is refused by name,
// because a scope answered with nothing would read as a scope that ties.
//
// Exit codes, the kernel's: 0 when no tie differs, 4 when one does, and 4
// under --strict when one does not apply. The rows go out before the exit, so
// whoever reads the csv has both figures in hand. It reads, and corrects
// nothing.
// ============================================================

export interface TieOutCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface CheckOpts {
  scope: string;
  entity?: string;
  tenant?: string;
  user?: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
  period?: string;
  since?: string;
  until?: string;
  strict?: boolean;
}

/** The one scope that is built. */
export const BUILT_SCOPE = 'statements';

/** The scopes the catalogue reserves and nothing answers yet, `all` included: it would promise the rest. */
export const UNBUILT_SCOPES = [
  'ar',
  'ap',
  'bank',
  'inventory',
  'fixed-assets',
  'payroll',
  'tax',
  'intercompany',
  'disclosure',
  'all',
] as const;

const TIE_KEYS: Readonly<Record<StatementTieName, TranslationKey>> = {
  profit_cash_flow: 'tie_out.tie.profit_cash_flow',
  profit_balance_sheet: 'tie_out.tie.profit_balance_sheet',
  cash_change: 'tie_out.tie.cash_change',
  closing_equity: 'tie_out.tie.closing_equity',
  trial_balance: 'tie_out.tie.trial_balance',
};

const SOURCE_KEYS: Readonly<Record<TieSource, TranslationKey>> = {
  income_statement: 'tie_out.source.income_statement',
  balance_sheet: 'tie_out.source.balance_sheet',
  cash_flow_statement: 'tie_out.source.cash_flow_statement',
  cash_accounts: 'tie_out.source.cash_accounts',
  equity_statement: 'tie_out.source.equity_statement',
  trial_balance_debits: 'tie_out.source.trial_balance_debits',
  trial_balance_credits: 'tie_out.source.trial_balance_credits',
};

const STATUS_KEYS: Readonly<Record<TieStatus, TranslationKey>> = {
  ties: 'tie_out.status.ties',
  differs: 'tie_out.status.differs',
  not_applicable: 'tie_out.status.not_applicable',
};

const REASON_KEYS: Readonly<Record<InapplicableReason, TranslationKey>> = {
  nothing_posted: 'tie_out.reason.nothing_posted',
  no_balance: 'tie_out.reason.no_balance',
  cash_flow_method_direct: 'tie_out.reason.cash_flow_method_direct',
  no_fiscal_year: 'tie_out.reason.no_fiscal_year',
  closing_counted_in_income_statement: 'tie_out.reason.closing_counted_in_income_statement',
  result_not_shown_apart: 'tie_out.reason.result_not_shown_apart',
};

/** A cell stores its key, and the table says it in the reader's language; a csv keeps the key. */
const labelled =
  (keys: Readonly<Record<string, TranslationKey>>) =>
  (value: string): string =>
    keys[value] ? t(keys[value]) : value;

/** One row per tie. A tie that does not apply leaves its three figures empty: a zero would read as a match. */
export function statementTieRows(ties: readonly StatementTie[]): Row[] {
  return ties.map((tie) => ({
    tie: tie.tie,
    statement: tie.statement,
    amount: tie.amount ?? '',
    against: tie.against,
    against_amount: tie.against_amount ?? '',
    difference: tie.difference ?? '',
    status: tie.status,
    since: tie.since,
    until: tie.until,
    reason: tie.inapplicable?.reason ?? '',
  }));
}

function requireBuiltScope(scope: string): void {
  if (scope === BUILT_SCOPE) return;
  const reserved = (UNBUILT_SCOPES as readonly string[]).includes(scope);
  throw usageError({
    key: reserved ? 'tie_out.scope_not_built' : 'tie_out.scope_unknown',
    params: { scope, built: BUILT_SCOPE },
    // Two subledgers have a reconciliation of their own; it is another command, not this scope.
    ...(scope === 'ar' || scope === 'ap'
      ? { lines: [{ prefix: '  → ', key: 'tie_out.scope_subledger_remedy', params: { command: `${scope} reconcile` } }] }
      : {}),
  });
}

export function registerTieOutCommand(program: Command, deps: TieOutCommandDeps): void {
  const tieOut = describeCommand(program.command('tie-out').alias('amarre'), 'help.tie_out.description');
  const check = describeCommand(tieOut.command('check').alias('verificar'), 'help.tie_out.check.description');
  withOutput(withStrict(withTime(withContext(check))));
  optionByKey(check, '--scope <scope>', 'help.tie_out.check.option.scope', {
    params: { built: BUILT_SCOPE },
    mandatory: true,
  });
  declareRisk(check, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  check.addHelpText('after', () => `\n${t('help.tie_out.check.footer')}\n`);

  const note = (message: string) => process.stderr.write(deps.palette.dim(`${message}\n`));
  const warn = (message: string) => process.stderr.write(deps.palette.yellow(`${message}\n`));

  check.action(async (opts: CheckOpts) => {
    try {
      requireBuiltScope(opts.scope);
      bootstrapTenant(opts.tenant);
      const { ctx } = await resolveActiveEntity({ entity: opts.entity }, { home: deps.home, warn });

      let startDate = opts.since;
      let endDate = opts.until;
      if (opts.period) {
        const range = await resolvePeriodRange(ctx.entityId, opts.period);
        if (!range.matched_fiscal_period) {
          note(t('report.period.calendar_fallback', { period: opts.period, start: range.start_date, end: range.end_date }));
        }
        startDate = range.start_date;
        endDate = range.end_date;
      }
      // Three of the five ties compare movements: without two dates in order
      // there is nothing to look at, and that is a usage error, never a 4.
      if (!startDate || !endDate) throw usageError({ key: 'tie_out.period_required' });
      if (startDate > endDate) throw usageError({ key: 'tie_out.range_reversed', params: { start: startDate, end: endDate } });

      const ties = await getStatementTies(ctx.entityId, { startDate, endDate });
      const rows = statementTieRows(ties);

      note(`${t('report.title.statement_ties')} · ${ctx.entityName} · ${ctx.currency} · ${startDate} → ${endDate}`);
      render(rows, {
        ...opts,
        total: rows.length,
        idField: 'tie',
        numeric: ['amount', 'against_amount', 'difference'],
        labelled: {
          tie: labelled(TIE_KEYS),
          statement: labelled(SOURCE_KEYS),
          against: labelled(SOURCE_KEYS),
          status: labelled(STATUS_KEYS),
        },
      });

      const differing = ties.filter((x) => x.status === 'differs');
      const inapplicable = ties.filter((x) => x.status === 'not_applicable');
      // The reason cell keeps its code; the sentence, with the amount, is this one.
      for (const x of inapplicable) {
        const { reason, amount } = x.inapplicable!;
        warn(
          t('tie_out.not_applicable', {
            tie: t(TIE_KEYS[x.tie]),
            reason: t(REASON_KEYS[reason], { since: x.since, until: x.until, amount: amount ?? '' }),
          })
        );
      }
      for (const x of differing) {
        warn(
          t('tie_out.differs', {
            tie: t(TIE_KEYS[x.tie]),
            statement: t(SOURCE_KEYS[x.statement]),
            amount: x.amount!,
            against: t(SOURCE_KEYS[x.against]),
            against_amount: x.against_amount!,
            difference: x.difference!,
          })
        );
      }
      if (differing.length > 0) {
        // The ties by key: the identifier is what a script and a person both search for.
        throw validationFailed(
          { key: 'tie_out.failed', params: { count: differing.length, ties: differing.map((x) => x.tie).join(', ') } },
          { ties: differing.map((x) => ({ tie: x.tie, difference: x.difference })) }
        );
      }
      note(
        t('tie_out.summary', {
          held: ties.length - inapplicable.length,
          total: ties.length,
          inapplicable: inapplicable.length,
        })
      );
      await deps.shutdown(checkExitCode({ blocking: 0, warning: inapplicable.length }, { strict: opts.strict === true }));
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
