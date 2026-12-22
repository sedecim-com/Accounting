import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolvePeriodRange } from '../services/reporting/report-service.js';
import {
  EQUITY_COMPONENTS,
  getEquityStatement,
  type EquityStatement,
} from '../services/reporting/equity-statement.js';
import { t, type TranslationKey } from '../i18n/index.js';
import type { Palette } from './palette.js';
import {
  declareRisk,
  describeCommand,
  exitCodeFor,
  render,
  resolveActiveEntity,
  usageError,
  validationFailed,
  withContext,
  withOutput,
  withTime,
  type Row,
} from './kernel/index.js';

// ============================================================
// mnemosine statement equity show (and its Spanish aliases)
//
// The statement of changes in equity (MNE-001-871, #1067): the catalogue's
// row of that name, which had no engine. The figures come from
// services/reporting/equity-statement.ts; this file is the door, and does no
// arithmetic.
//
// One column per component of equity and one row per kind of movement:
// opening balance, movements of the owners, transfers, comprehensive income,
// closing balance. The rows store keys (`line`) and the table says them in the
// reader's language, as the balance sheet does, so a csv answers the same
// bytes in every language.
//
// The closing balance is tied to the balance sheet's equity at the end of the
// range: the note says both figures, and a difference exits 4 after the rows
// are printed, so whoever reads the csv still has the statement in hand.
// ============================================================

export interface StatementCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface ShowOpts {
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
}

const LINE_KEYS: Readonly<Record<string, TranslationKey>> = {
  opening: 'report.equity.line.opening',
  owners: 'report.equity.line.owners',
  transfers: 'report.equity.line.transfers',
  comprehensive_income: 'report.equity.line.comprehensive_income',
  closing: 'report.equity.line.closing',
};

const lineLabel = (value: string): string => (LINE_KEYS[value] ? t(LINE_KEYS[value]) : value);

/** The statement as rows: the line's key, then one amount per component and the total. */
export function equityStatementRows(statement: Pick<EquityStatement, 'rows'>): Row[] {
  return statement.rows.map((r) => ({ ...r }));
}

export function registerStatementCommand(program: Command, deps: StatementCommandDeps): void {
  // Help by key (#314): help.statement.<leaf>.{description,option.<flag>}.
  const statement = describeCommand(program.command('statement').alias('estado-financiero'), 'help.statement.description');
  const equity = describeCommand(statement.command('equity').alias('capital'), 'help.statement.equity.description');
  const show = describeCommand(equity.command('show').alias('ver'), 'help.statement.equity.show.description');
  withOutput(withTime(withContext(show)));
  declareRisk(show, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  show.addHelpText('after', () => `\n${t('help.statement.equity.show.footer')}\n`);

  const note = (message: string) => process.stderr.write(deps.palette.dim(`${message}\n`));
  const warn = (message: string) => process.stderr.write(deps.palette.yellow(`${message}\n`));

  show.action(async (opts: ShowOpts) => {
    try {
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
      // A statement of changes is a movement between two dates: without them
      // it refuses rather than invent the month that looks authoritative.
      if (!startDate || !endDate) throw usageError({ key: 'report.equity.period_required' });

      const statementOf = await getEquityStatement(ctx.entityId, { startDate, endDate });
      const rows = equityStatementRows(statementOf);

      note(`${t('report.title.equity_statement')} · ${ctx.entityName} · ${ctx.currency} · ${startDate} → ${endDate}`);
      render(rows, {
        ...opts,
        total: rows.length,
        idField: 'line',
        numeric: [...EQUITY_COMPONENTS, 'total'],
        labelled: { line: lineLabel },
      });

      const closing = statementOf.rows[statementOf.rows.length - 1].total;
      if (!statementOf.ties) {
        throw validationFailed(
          {
            key: 'report.equity.untied',
            params: { closing, equity: statementOf.balance_sheet_equity, difference: statementOf.difference, date: endDate },
          },
          { difference: statementOf.difference, as_of: endDate }
        );
      }
      note(t('report.equity.ties', { closing, date: endDate }));
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
