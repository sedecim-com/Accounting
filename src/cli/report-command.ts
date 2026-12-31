import type { Command } from 'commander';
import { Decimal } from '../services/reporting/ledger-decimal.js';
import { bootstrapTenant, type AgentContext } from '../ai/context.js';
import {
  resolvePeriodRange,
  getTrialBalance,
  getBalanceSheet,
  getIncomeStatement,
  getGeneralLedger,
  getAgedReceivables,
  getAgedPayables,
  comparedCutoff,
  comparedPeriodRange,
  type BalanceSheetReport,
  type ComparedPeriod,
  type IncomeStatementReport,
  type PeriodRange,
  type TrialBalanceOptions,
} from '../services/reporting/report-service.js';
import { compareBasisOf, withComparative, type CompareBasis } from '../services/reporting/comparative.js';
import { INCOME_STATEMENT_LAYOUT, isIncomeStatementLevel } from '../services/reporting/income-statement-levels.js';
import {
  getComprehensiveIncome,
  hasOtherComprehensiveIncome,
  type ComprehensiveIncome,
} from '../services/reporting/comprehensive-income.js';
import {
  refreshReportingViews,
  getReportingViewStatus,
  REPORTING_VIEWS,
} from '../services/reporting/materialized-view-service.js';
import { resolveAccount } from '../services/accounting/account-service.js';
import { todayForEntity } from '../services/policy/today.js';
import { getLanguage, t } from '../i18n/index.js';
import { reportGroupLabel, reportSectionLabel, reportSubsectionLabel, unsweptPriorYearsWarning } from '../i18n/report-labels.js';

// ============================================================
// A REPORT LABEL IS COMPOSED WHEN PRINTED, NOT WHEN THE ROW IS BUILT
//
// The row stores identity: `section` and `category` carry the key, and a
// subtotal line stores no prose at all — «Total current assets» is just
// `line` and `category` said in words, and storing the sentence is what would
// make a csv answer differently in each language.
//
// These four compose it for the human branches (the aligned table and
// markdown). Every other format receives the row as stored.
// ============================================================

/** The key stored in a column, or '' when the column holds anything else. */
const keyOf = (value: unknown): string => (typeof value === 'string' ? value : '');

const sectionOf = (value: string): string => (value === '' ? '' : reportSectionLabel(value));
/** Which of the two statements a row belongs to (MNE-001-870): only under `two_statements`. */
const statementOf = (value: string): string =>
  value === 'income_statement' ? t('report.title.income_statement') : t('report.title.other_comprehensive_income');
const categoryOf = (value: string): string => (value === '' ? '' : reportSubsectionLabel(value, getLanguage()));
/**
 * The balance sheet's `category`: a `group` row stores the key of its group,
 * which is spelled like a category (`earned_capital`), so it is labelled from
 * the group namespace (MNE-001-652).
 */
const categoryOrGroupOf = (value: string, row: Row): string =>
  row.line === 'group' ? reportGroupLabel(value) : categoryOf(value);

/** The balance sheet's `name`: account names pass through, subtotals get composed. */
function balanceSheetName(value: string, row: Row): string {
  if (row.line === 'subtotal') {
    return t('report.total_of', { name: reportSubsectionLabel(keyOf(row.category), getLanguage()) });
  }
  if (row.line === 'group') {
    return t('report.total_of', { name: reportGroupLabel(keyOf(row.category)) });
  }
  if (row.line === 'total') {
    return row.section === ''
      ? t('report.total_liabilities_and_equity')
      : t('report.total_of', { name: reportSectionLabel(keyOf(row.section)) });
  }
  return value;
}

/** The income statement's `name`: a level (MNE-001-870), the section total, or the bottom line. */
function incomeStatementName(value: string, row: Row): string {
  if (row.line === 'level') return reportSectionLabel(keyOf(row.section));
  if (row.line !== 'total') return value;
  return row.section === ''
    ? t('report.net_income')
    : t('report.total_of', { name: reportSectionLabel(keyOf(row.section)) });
}
import type { Palette } from './palette.js';
import {
  declareRisk,
  describeCommand,
  optionByKey,
  render,
  withContext,
  withOutput,
  withSelection,
  withTime,
  resolveActiveEntity,
  usageError,
  validationFailed,
  exitCodeFor,
  dateOnly as isoDate,
  type Row,
} from './kernel/index.js';

// ============================================================
// mnemosine report
//
// The financial statements from the terminal. Until now they existed
// only as HTTP endpoints and as agent tools, which means the only way a
// human could get a trial balance was to ASK A LANGUAGE MODEL FOR ONE.
// Every command here goes through services/reporting/report-service.ts,
// the same path /v1/reports/* takes, so the numbers cannot drift between
// the API, the chat and the terminal.
//
// Three decisions run through the whole family:
//
//   EVERY AMOUNT IS A STRING. It comes out of Postgres as a decimal
//   string and it reaches stdout as the same string. Nothing here parses
//   money into a JS number, so nothing here can lose a cent to a float.
//
//   TRUNCATION IS NEVER SILENT. Every command that accepts --limit hands
//   render() the true `total`, so a short answer says it is short. A
//   trial balance quietly showing 50 of 412 accounts is not a short trial
//   balance, it is a WRONG one. That is also why no statement carries a
//   default limit: only the general ledger does, because it is unbounded
//   by nature, and it announces the cut.
//
//   TOTALS ARE FOOTED OVER EVERYTHING, THEN THE PAGE IS CUT. --limit
//   changes what you SEE, never what the statement SAYS.
//
// Statements print their subtotals in band (a balance sheet without its
// section totals is not a balance sheet), while the trial balance prints
// its footing on stderr: its rows are uniform and machine-shaped, its
// footing is exactly their sum, and a stray TOTAL row is a landmine in
// a csv someone imports.
// ============================================================

export interface ReportCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface CommonOpts {
  entity?: string;
  tenant?: string;
  user?: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
  limit?: number;
  offset?: number;
  all?: boolean;
  status?: string[];
  period?: string;
  since?: string;
  until?: string;
  asOf?: string;
  dateBasis?: string;
  /** `--compare [basis]` (MNE-001-872): true when given bare. */
  compare?: string | boolean;
}


/**
 * The balance sheet as rows. A balance sheet is its subtotals. They travel in
 * band, tagged by `line`, so csv, json and the table all carry the same
 * statement. A function of the report alone, so the comparative column is
 * built from the prior report by the same code (MNE-001-872).
 */
function balanceSheetRows(bs: BalanceSheetReport): Row[] {
  const rows: Row[] = [];
  for (const section of [bs.assets, bs.liabilities, bs.equity]) {
    for (const sub of section.subsections) {
      for (const account of sub.accounts) {
        rows.push({
          // The KEY, not the label: csv and json must not change with the
          // reader's language. Only the table renders it, through the
          // kernel's `labelled` hook (I11 · #153).
          section: section.key,
          category: sub.key,
          code: account.code,
          name: account.name,
          amount: account.balance,
          line: 'account',
        });
      }
      rows.push({
        section: section.key, category: sub.key, code: '',
        name: '', amount: sub.total, line: 'subtotal',
      });
      // Earned capital spans several subsections (NIF C-11): its total
      // follows the last of them. Its own `line`, so a script that sums
      // the subtotals does not count it twice (MNE-001-652).
      if (section === bs.equity && sub.key === bs.earned_capital.subsections.at(-1)) {
        rows.push({
          section: section.key, category: bs.earned_capital.key, code: '',
          name: '', amount: bs.earned_capital.total, line: 'group',
        });
      }
    }
    rows.push({
      section: section.key, category: '', code: '',
      name: '', amount: section.total, line: 'total',
    });
  }
  rows.push({
    section: '', category: '', code: '',
    name: '',
    amount: bs.total_liabilities_and_equity,
    line: 'total',
  });
  return rows;
}

/**
 * The income statement as rows, in the NIF B-3 levels the panel chose
 * (MNE-001-870): each section's accounts and its total, each level after what
 * it closes, the financing result as a level of its own, and the net last.
 * MNE-001-872 reuses it for the prior report. What goes below the net is
 * `comprehensiveIncomeRows`.
 */
function incomeStatementRows(is: IncomeStatementReport): Row[] {
  const rows: Row[] = [];
  const { sections, levels } = is.presentation;
  const levelOf: Record<string, string | null> = {
    gross_profit: levels.gross_profit,
    operating_profit: levels.operating_profit,
    profit_before_tax: levels.profit_before_tax,
  };
  for (const key of INCOME_STATEMENT_LAYOUT[is.presentation.classification]) {
    if (isIncomeStatementLevel(key)) {
      rows.push({ section: key, code: '', name: '', amount: levelOf[key] ?? '', line: 'level' });
      continue;
    }
    const section = sections.find((s) => s.key === key);
    if (!section) continue;
    for (const account of section.accounts) {
      rows.push({
        section: section.key, code: account.code, name: account.name,
        amount: account.amount, line: 'account',
      });
    }
    rows.push({
      section: section.key, code: '', name: '',
      amount: section.total, line: section.key === 'financing' ? 'level' : 'total',
    });
  }
  rows.push({ section: '', code: '', name: '', amount: is.net_income, line: 'total' });
  return rows;
}

/**
 * The ORI by account, the ORI and the comprehensive income (MNE-001-870).
 * The two amounts are levels: they print under their own name, at zero too.
 */
function comprehensiveIncomeRows(income: ComprehensiveIncome): Row[] {
  const { key, accounts, total } = income.other_comprehensive_income;
  return [
    ...accounts.map((a) => ({ section: key, code: a.code, name: a.name, amount: a.amount, line: 'account' })),
    { section: key, code: '', name: '', amount: total, line: 'level' },
    { section: 'comprehensive_income', code: '', name: '', amount: income.total, line: 'level' },
  ];
}

/** One statement, two, or the income statement alone. */
type StatementForm = 'income_statement' | 'single_statement' | 'two_statements';

/**
 * The form both columns print in. The current period's answer decides; under
 * two statements the second one prints only when a period shown has ORI.
 */
function statementForm(current: ComprehensiveIncome | null, prior: ComprehensiveIncome | null): StatementForm {
  if (current === null) return 'income_statement';
  if (current.presentation === 'single_statement') return 'single_statement';
  return hasOtherComprehensiveIncome(current) || hasOtherComprehensiveIncome(prior) ? 'two_statements' : 'income_statement';
}

/**
 * The rows of one period in that form. Under two statements each row says
 * which one it belongs to, and the second starts from the net of the first.
 */
function periodRows(is: IncomeStatementReport, income: ComprehensiveIncome | null, form: StatementForm): Row[] {
  const rows = incomeStatementRows(is);
  if (income === null || form === 'income_statement') return rows;
  if (form === 'single_statement') return [...rows, ...comprehensiveIncomeRows(income)];
  const second = [
    { section: 'net_income', code: '', name: '', amount: is.net_income, line: 'level' },
    ...comprehensiveIncomeRows(income),
  ];
  return [
    ...rows.map((r) => ({ statement: 'income_statement', ...r })),
    ...second.map((r) => ({ statement: 'other_comprehensive_income', ...r })),
  ];
}

const FORM_TITLES = {
  income_statement: 'report.title.income_statement',
  single_statement: 'report.title.comprehensive_income',
  two_statements: 'report.title.two_statements',
} as const;

/**
 * Normalises an amount to the ledger's four decimals for DISPLAY only.
 * Postgres returns the outer COALESCE(...,0) of an empty account as the
 * integer `0`, so a raw column mixes "0" with "2469.1200" and the eye stops
 * being able to compare them. Decimal in, string out: no float ever exists.
 */
function money(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '';
  return new Decimal(value).toFixed(4);
}

/**
 * withSelection carries --status because most list commands need it; no
 * report here filters by lifecycle state, and silently ignoring a flag the
 * user typed is how someone ends up trusting a filter that never ran.
 */
function rejectStatus(opts: CommonOpts, name: string): void {
  if (opts.status?.length) {
    throw usageError({ key: 'report.status_not_applicable', params: { command: name } });
  }
}

/** --all means "no default limit"; otherwise the command's own default applies. */
function pageLimit(opts: CommonOpts, fallback?: number): number | undefined {
  if (opts.all) return undefined;
  return opts.limit ?? fallback;
}

/**
 * Cuts the page an ASSEMBLED statement displays. The reports that page in
 * SQL get this from the service; a balance sheet and an income statement are
 * built in memory and are paged here, over rows already footed in full.
 *
 * `--offset` is honoured on its own, without `--limit`. Dropping it in that
 * case would be exactly the defect `rejectStatus` exists to prevent: a flag
 * the user typed that quietly does nothing.
 */
function pageOf<T>(rows: T[], opts: CommonOpts): T[] {
  const from = opts.offset ?? 0;
  const shown = pageLimit(opts);
  return shown === undefined ? rows.slice(from) : rows.slice(from, from + shown);
}

// ============================================================
// EJEMPLOS · invocaciones copiables, con datos mexicanos
//
// Aquí la duda cara no es la sintaxis sino CUÁL VENTANA se está pidiendo:
// `--period` y `--since/--until` dan la ACTIVIDAD de un tramo, `--as-of` da
// el ACUMULADO hasta una fecha. Una balanza pedida con la bandera equivocada
// cuadra igual y contesta otra pregunta, así que los ejemplos enseñan las dos.
//
// `--period` de esta familia acepta 2026-07, 2026-Q3, FY2026 y 2026-01..2026-06
// (resolvePeriodRange). Prosa en inglés (idioma del nodo), datos mexicanos.
// ============================================================
const EJEMPLOS = {
  trialBalance: `
Examples:
  # The activity of July 2026, by account, with the footing.
  mnemosine report trial-balance show --period 2026-07
  # Cumulative to a cutoff date, rolled up to two levels, zero balances omitted.
  mnemosine report trial-balance show --as-of 2026-07-31 --level 2 --exclude-zero
  # The same figures as CSV, to hand over with the close.
  mnemosine report trial-balance show --period 2026-07 --format csv --output balanza-2026-07.csv
`,
  balanceSheet: `
Examples:
  # Assets, liabilities and equity at the cutoff date, in natural sign.
  mnemosine report balance-sheet show --as-of 2026-07-31
  # At the end of a fiscal period, as JSON.
  mnemosine report balance-sheet show --period 2026-07 --json
`,
  incomeStatement: `
Examples:
  # Revenue, expenses and net income for one month (with NIF books, the comprehensive income too).
  mnemosine report income-statement show --period 2026-07
  # The first half of the year, as markdown for the board pack.
  mnemosine report income-statement show --since 2026-01-01 --until 2026-06-30 --format md
`,
  generalLedger: `
Examples:
  # Every posted movement of the peso bank account during July 2026.
  mnemosine report general-ledger show --account 1111 --period 2026-07
  # The receivables control account over a date range, as CSV.
  mnemosine report general-ledger show --account 1120 --since 2026-07-01 --until 2026-07-31 --format csv
`,
  agedReceivable: `
Examples:
  # What customers owe, bucketed by age, as of today.
  mnemosine report aged-receivable show
  # As of the close date, as CSV for the AR working paper.
  mnemosine report aged-receivable show --as-of 2026-07-31 --format csv
`,
  agedPayable: `
Examples:
  # What we owe vendors, bucketed by age, as of today.
  mnemosine report aged-payable show
  # As of the close date, as CSV for the AP working paper.
  mnemosine report aged-payable show --as-of 2026-07-31 --format csv
`,
  viewShow: `
Examples:
  # Whether each reporting view still agrees with the ledger, and by how much.
  mnemosine report view show
  # As JSON, to gate a pipeline on the drift.
  mnemosine report view show --json
`,
  viewSync: `
Examples:
  # Rebuild every reporting view from the ledger. It is firm-wide, not per entity.
  mnemosine report view sync
  # Only the trial balance view, with an exclusive lock — needed the first time.
  mnemosine report view sync --view mv_trial_balance --no-concurrently
`,
} as const;

export function registerReportCommand(program: Command, deps: ReportCommandDeps): void {
  const report = describeCommand(program.command('report').alias('reporte'), 'help.report.description');

  const note = (message: string) => process.stderr.write(deps.palette.dim(`${message}\n`));
  const warn = (message: string) => process.stderr.write(deps.palette.yellow(`${message}\n`));

  const run = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  const entityOf = async (opts: CommonOpts): Promise<AgentContext> => {
    bootstrapTenant(opts.tenant);
    const { ctx } = await resolveActiveEntity(
      { entity: opts.entity },
      { home: deps.home, warn }
    );
    return ctx;
  };

  /** Resolves --period once, and says so when it fell back to the calendar. */
  const windowOf = async (ctx: AgentContext, opts: CommonOpts): Promise<PeriodRange | null> => {
    if (!opts.period) return null;
    const range = await resolvePeriodRange(ctx.entityId, opts.period);
    if (!range.matched_fiscal_period) {
      note(t('report.period.calendar_fallback', { period: opts.period, start: range.start_date, end: range.end_date }));
    }
    return range;
  };

  const header = (ctx: AgentContext, title: string, scope: string) =>
    note(`${title} · ${ctx.entityName} · ${ctx.currency} · ${scope}`);

  /** `--compare` checked before the database is touched: an unknown basis is a usage error. */
  const compareOf = (opts: CommonOpts): CompareBasis | undefined => {
    const basis = compareBasisOf(opts.compare);
    if (basis === null) throw usageError({ key: 'report.compare.unknown', params: { value: String(opts.compare) } });
    return basis;
  };
  /** Which dates the comparative column holds, or that it is empty and why. */
  const comparedNote = (c: ComparedPeriod) => {
    const dates = c.as_of_date ?? `${c.start_date} → ${c.end_date}`;
    note(t(c.available ? 'report.compare.scope' : 'report.compare.unavailable', { basis: c.basis, dates }));
  };

  // ---- report trial-balance show -----------------------------------
  const trialBalance = describeCommand(report.command('trial-balance').alias('balanza'), 'help.report.trial_balance.description');
  const tbShow = describeCommand(trialBalance.command('show').alias('ver'), 'help.report.trial_balance.show.description');
  withOutput(withSelection(withTime(withContext(tbShow))));
  optionByKey(tbShow, '--level <n>', 'help.report.trial_balance.show.option.level');
  optionByKey(tbShow, '--exclude-zero', 'help.report.trial_balance.show.option.exclude_zero');
  declareRisk(tbShow, { risk: 'lectura', agent: true });
  tbShow.addHelpText('after', EJEMPLOS.trialBalance);
  tbShow.action((opts: CommonOpts & { level?: string; excludeZero?: boolean }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      rejectStatus(opts, 'report trial-balance show');
      const range = await windowOf(ctx, opts);

      const filters: TrialBalanceOptions = { excludeZero: opts.excludeZero };
      let scope: string;
      if (opts.asOf) {
        // Cumulative: everything posted up to the cutoff.
        filters.asOfDate = opts.asOf;
        scope = t('report.scope.cumulative', { date: opts.asOf });
      } else if (range?.fiscal_period_id) {
        // The activity of ONE fiscal period, by its id — the strict reading.
        filters.fiscalPeriodId = range.fiscal_period_id;
        scope = t('report.scope.period', { name: range.period_name });
      } else if (range) {
        filters.sinceDate = range.start_date;
        filters.untilDate = range.end_date;
        scope = `${range.start_date} → ${range.end_date}`;
      } else if (opts.since || opts.until) {
        // An empty range foots to zero and would read as balanced (MNE-001-1303).
        if (opts.since && opts.until && opts.since > opts.until) {
          throw usageError({ key: 'tie_out.range_reversed', params: { start: opts.since, end: opts.until } });
        }
        filters.sinceDate = opts.since;
        filters.untilDate = opts.until;
        scope = t('report.scope.open_range', { start: opts.since ?? 'none', end: opts.until ?? 'none' });
      } else {
        scope = t('report.scope.full_history');
      }

      if (opts.level !== undefined) {
        const level = Number(opts.level);
        if (!Number.isInteger(level) || level < 1) {
          throw usageError({ key: 'report.trial_balance.level_invalid', params: { value: opts.level } });
        }
        filters.maxLevel = level;
      }

      const tb = await getTrialBalance(ctx.entityId, {
        ...filters,
        limit: pageLimit(opts),
        offset: opts.offset,
      });

      // F07a · LAS CUATRO COLUMNAS DEL ANEXO 24.
      //
      // El nodo Ctas de la BalanzaComprobacion pide SaldoIni, Debe, Haber y
      // SaldoFin, y esta proyección publicaba tres: la cuarta columna que el
      // servicio calcula se perdía aquí, en el `map`, sin que nada chillara.
      //
      // Se añaden SÓLO cuando la balanza tiene un ANTES —un periodo o un rango
      // con fecha de inicio—, que es cuando existe un saldo inicial que
      // declarar. En la acumulada y en la historia completa las columnas no
      // salen, en vez de salir en cero: un cero ahí se lee como arrastre.
      //
      // NOTE: with a beginning balance, the service's `ending_balance` is the
      // range's NET MOVEMENT (debits minus credits), printed next to the real
      // ending balance, `final_balance`. A column named ending_balance holding
      // 200 beside one holding 1 200 is a label that lies, so here it is
      // published as `net_change` (MNE-001-126 · #327). It is renamed rather
      // than refilled with the final balance: a script that read the old key
      // now fails loudly instead of silently summing balances as movements.
      // Without a beginning (cumulative or full history) the movement since
      // the start IS the ending balance, and the key stays as it always was.
      const rows: Row[] = tb.rows.map((r) => ({
        account_code: r.account_code,
        account_name: r.account_name,
        account_type: r.account_type,
        ...(tb.inicial ? { beginning_balance: money(r.beginning_balance) } : {}),
        debit_total: money(r.debit_total),
        credit_total: money(r.credit_total),
        ...(tb.inicial
          ? { net_change: money(r.ending_balance), final_balance: money(r.final_balance) }
          : { ending_balance: money(r.ending_balance) }),
      }));

      header(ctx, t('report.title.trial_balance'), scope);
      // CONTRACT (MNE-001-1303): `totals` in the --json envelope. The whole
      // balance's, never the page's, and out before the refusal at the end.
      render(rows, { ...opts, total: tb.total, totals: { ...tb.totals }, idField: 'account_code' });

      // The footing goes to stderr so a piped csv stays importable, and it is
      // computed over every matched account, not over the page above.
      // La balanza cuenta el cierre del ejercicio y LO DICE. Es lo que
      // permite atarla con el estado de resultados —que lo deja fuera— sin
      // que los dos documentos parezcan contradecirse.
      if (tb.closing) note(tb.closing.note);

      // De dónde salió el SaldoIni y si ya es firme, por lo mismo que la nota
      // del cierre: la cifra sin su procedencia no se puede atar contra nada.
      // Un inicial derivado sobre un mes ABIERTO es correcto hoy y puede ser
      // otro mañana, y quien firma la entrega tiene que saberlo.
      if (tb.inicial) {
        note(tb.inicial.note);
        // Y las cuentas que NO pasan el recálculo del SAT se NOMBRAN. La nota
        // trae el conteo; un conteo manda a buscar y una lista manda a
        // corregir, y es la lista la que evita que la balanza se imprima con
        // cara de correcta. El corte en cinco es el de las demás listas.
        if (tb.inicial.descuadres.length > 0) {
          const nombradas = tb.inicial.descuadres
            .slice(0, 5)
            .map((d) => `${d.account_code} (${d.diferencia})`)
            .join(', ');
          const resto = tb.inicial.descuadres.length - 5;
          warn(
            t('report.trial_balance.sat_mismatch', { count: tb.inicial.descuadres.length, accounts: nombradas }) +
              (resto > 0 ? ` (+${resto})` : '')
          );
        }
      }

      const { total_debits, total_credits, is_balanced } = tb.totals;
      const footing = t('report.trial_balance.footing', { debits: total_debits, credits: total_credits, count: tb.total });
      if (is_balanced) note(t('report.trial_balance.balanced', { footing }));
      else {
        // CONTRACT (MNE-001-1303): exit 4, as `balance-sheet show` below; it
        // used to warn and exit 0. The rows are already out.
        throw validationFailed({
          key: 'report.trial_balance.out_of_balance',
          params: { footing, difference: new Decimal(total_debits).minus(total_credits).toFixed(4) },
        });
      }
    })
  );

  // ---- report balance-sheet show -----------------------------------
  const balanceSheet = describeCommand(report.command('balance-sheet').alias('balance'), 'help.report.balance_sheet.description');
  const bsShow = describeCommand(balanceSheet.command('show').alias('ver'), 'help.report.balance_sheet.show.description');
  withOutput(withSelection(withTime(withContext(bsShow))));
  optionByKey(bsShow, '--compare [basis]', 'help.report.balance_sheet.show.option.compare');
  declareRisk(bsShow, { risk: 'lectura', agent: true });
  bsShow.addHelpText('after', EJEMPLOS.balanceSheet);
  bsShow.action((opts: CommonOpts) =>
    run(async () => {
      const basis = compareOf(opts);
      const ctx = await entityOf(opts);
      rejectStatus(opts, 'report balance-sheet show');
      const range = await windowOf(ctx, opts);
      const asOf = opts.asOf ?? range?.end_date ?? opts.until ?? (await todayForEntity(ctx.entityId));

      const bs = await getBalanceSheet(ctx.entityId, { asOfDate: asOf });

      let rows = balanceSheetRows(bs);
      // The comparative column: the same service at the compared cutoff, never a stored copy.
      const compared = basis && (await comparedCutoff(ctx.entityId, basis, asOf, range?.start_date ?? opts.since));
      if (compared) {
        const prior = compared.available ? await getBalanceSheet(ctx.entityId, { asOfDate: compared.as_of_date! }) : null;
        rows = withComparative(rows, prior && balanceSheetRows(prior));
      }

      header(ctx, t('report.title.balance_sheet'), t('report.scope.as_of', { date: asOf }));
      if (compared) comparedNote(compared);
      render(pageOf(rows, opts), {
        ...opts,
        total: rows.length,
        idField: 'code',
        labelled: { section: sectionOf, category: categoryOrGroupOf, name: balanceSheetName },
      });
      // An earlier year's result still unswept is its own line, and named (#1504).
      if (bs.unswept_prior_years) warn(unsweptPriorYearsWarning(bs.unswept_prior_years));

      // The accounting identity, enforced rather than explained away.
      //
      // This used to warn and then excuse the difference as "an open period
      // differs by exactly the net income" — which was the defect stating
      // itself as if it were a rule. The result of the period is now inside
      // equity (see queryUnclosedEarnings), so the statement foots whether or
      // not the year has been closed, and any remaining difference is a real
      // defect in the ledger. A balance sheet that does not balance is not a
      // warning, it is a failed check: exit 4, per the diagnostic contract.
      if (bs.is_balanced) {
        note(
          t('report.balance_check', {
            assets: bs.assets.total,
            total: bs.total_liabilities_and_equity,
          })
        );
      } else {
        throw validationFailed(
          {
            key: 'report.balance_sheet.unbalanced',
            params: { assets: bs.assets.total, total: bs.total_liabilities_and_equity, difference: bs.out_of_balance },
          },
          { out_of_balance: bs.out_of_balance, as_of: asOf }
        );
      }
    })
  );

  // ---- report income-statement show --------------------------------
  const incomeStatement = describeCommand(
    report.command('income-statement').alias('resultados'),
    'help.report.income_statement.description'
  );
  const isShow = describeCommand(incomeStatement.command('show').alias('ver'), 'help.report.income_statement.show.description');
  withOutput(withSelection(withTime(withContext(isShow))));
  optionByKey(isShow, '--compare [basis]', 'help.report.income_statement.show.option.compare');
  declareRisk(isShow, { risk: 'lectura', agent: true });
  isShow.addHelpText('after', EJEMPLOS.incomeStatement);
  isShow.action((opts: CommonOpts) =>
    run(async () => {
      const basis = compareOf(opts);
      const ctx = await entityOf(opts);
      rejectStatus(opts, 'report income-statement show');
      const range = await windowOf(ctx, opts);

      const startDate = range?.start_date ?? opts.since;
      const endDate = range?.end_date ?? opts.until;
      if (!startDate || !endDate) {
        // An income statement without a period is not a statement, so this
        // refuses rather than inventing a range that would look authoritative.
        throw usageError({ key: 'report.income_statement.period_required' });
      }

      const is = await getIncomeStatement(ctx.entityId, { startDate, endDate });

      const income = await getComprehensiveIncome(is);
      const compared = basis && (await comparedPeriodRange(ctx.entityId, basis, { startDate, endDate }));
      const prior = compared?.available
        ? await getIncomeStatement(ctx.entityId, { startDate: compared.start_date!, endDate: compared.end_date! })
        : null;
      const priorIncome = prior && (await getComprehensiveIncome(prior));
      const form = statementForm(income, priorIncome);
      let rows = periodRows(is, income, form);
      if (compared) rows = withComparative(rows, prior && periodRows(prior, priorIncome, form));

      header(ctx, t(FORM_TITLES[form]), `${startDate} → ${endDate}`);
      if (compared) comparedNote(compared);
      render(pageOf(rows, opts), {
        ...opts,
        total: rows.length,
        idField: 'code',
        labelled: { statement: statementOf, section: sectionOf, name: incomeStatementName },
      });
      if (is.closing) note(is.closing.note);
      note(
        t(is.presentation.classification === 'by_nature' ? 'report.income_statement.by_nature' : 'report.income_statement.by_function')
      );
      if (income && form === 'income_statement') {
        note(t('report.income_statement.no_other_comprehensive_income', { total: income.total }));
      }
      note(
        t('report.income_summary', {
          revenue: is.revenue.total,
          expenses: is.expenses.total,
          net: is.net_income,
        })
      );
    })
  );

  // ---- report general-ledger show ----------------------------------
  const generalLedger = describeCommand(report.command('general-ledger').alias('mayor'), 'help.report.general_ledger.description');
  const glShow = describeCommand(generalLedger.command('show').alias('ver'), 'help.report.general_ledger.show.description');
  withOutput(withSelection(withTime(withContext(glShow))));
  optionByKey(glShow, '--account <code>', 'help.report.general_ledger.show.option.account');
  declareRisk(glShow, { risk: 'lectura', agent: true });
  glShow.addHelpText('after', EJEMPLOS.generalLedger);
  glShow.action((opts: CommonOpts & { account?: string }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      rejectStatus(opts, 'report general-ledger show');
      const range = await windowOf(ctx, opts);

      // `--as-of` means here exactly what it means on the trial balance:
      // everything posted up to the cutoff, with no lower bound. Accepting the
      // flag and then filtering by nothing handed back the movements from
      // AFTER the date the caller asked about — more data than was asked for,
      // which is the quiet kind of wrong.
      const startDate = opts.asOf ? undefined : (range?.start_date ?? opts.since);
      const endDate = opts.asOf ?? range?.end_date ?? opts.until;

      // Resolved through the account service so a code and an id both work,
      // and so an unknown account is a 3, not an empty ledger.
      const accountId = opts.account
        ? (await resolveAccount(ctx.entityId, opts.account)).id
        : undefined;

      // The ledger is the one report with a default limit: it is unbounded,
      // and `total` below is what keeps the cut visible.
      const limit = pageLimit(opts, 100);
      const gl = await getGeneralLedger(ctx.entityId, {
        accountId,
        startDate,
        endDate,
        limit: limit ?? Number.MAX_SAFE_INTEGER,
        offset: opts.offset,
      });

      const rows: Row[] = gl.rows.map((r) => ({
        entry_date: isoDate(r.entry_date),
        entry_number: r.entry_number,
        account_code: r.account_code,
        account_name: r.account_name,
        line_number: r.line_number,
        debit_amount: money(r.debit_amount),
        credit_amount: money(r.credit_amount),
        description: r.line_description ?? r.entry_description ?? '',
        entry_type: r.entry_type,
        journal_entry_id: r.journal_entry_id,
      }));

      const scope =
        (opts.asOf
          ? t('report.scope.cumulative', { date: opts.asOf })
          : startDate || endDate
            ? t('report.scope.open_range', { start: startDate ?? 'none', end: endDate ?? 'none' })
            : t('report.scope.full_history')) +
        (opts.account ? ` · ${t('report.scope.account', { code: opts.account })}` : '');
      header(ctx, t('report.title.general_ledger'), scope);
      render(rows, {
        ...opts,
        total: gl.total,
        idField: 'entry_number',
        fields: opts.fields ?? 'entry_date,entry_number,account_code,account_name,line_number,debit_amount,credit_amount,description',
      });
      note(
        t('report.general_ledger.page_totals', {
          debits: gl.period_debits, credits: gl.period_credits, shown: gl.rows.length, total: gl.total,
        })
      );
    })
  );

  // ---- report aged-receivable / aged-payable show ------------------
  registerAging(report, 'receivable');
  registerAging(report, 'payable');

  function registerAging(parent: Command, kind: 'receivable' | 'payable'): void {
    const isAr = kind === 'receivable';
    const group = describeCommand(
      parent.command(isAr ? 'aged-receivable' : 'aged-payable').alias(isAr ? 'antiguedad-cobrar' : 'antiguedad-pagar'),
      isAr ? 'help.report.aged_receivable.description' : 'help.report.aged_payable.description'
    );
    const show = describeCommand(
      group.command('show').alias('ver'),
      isAr ? 'help.report.aged_receivable.show.description' : 'help.report.aged_payable.show.description'
    );
    withOutput(withSelection(withTime(withContext(show))));
    declareRisk(show, { risk: 'lectura', agent: true });
    show.addHelpText('after', isAr ? EJEMPLOS.agedReceivable : EJEMPLOS.agedPayable);
    show.action((opts: CommonOpts) =>
      run(async () => {
        const ctx = await entityOf(opts);
        rejectStatus(opts, `report aged-${kind} show`);
        const range = await windowOf(ctx, opts);
        const stated = opts.asOf ?? range?.end_date ?? opts.until;
        const asOf = stated ?? (await todayForEntity(ctx.entityId));

        // MNE-001-648 and 649: a stated date is read as that date, as `customer show --as-of` does.
        const aging = isAr
          ? await getAgedReceivables(ctx.entityId, {
              asOfDate: asOf, order: 'overdue', limit: pageLimit(opts), offset: opts.offset,
              reconstruct: stated !== undefined,
            })
          : await getAgedPayables(ctx.entityId, {
              asOfDate: asOf, order: 'overdue', limit: pageLimit(opts), offset: opts.offset,
              reconstruct: stated !== undefined,
            });

        const rows: Row[] = aging.rows.map((r) => {
          const common = {
            bucket: bucketOf(r.days_overdue),
            days_overdue: r.days_overdue,
            due_date: isoDate(r.due_date),
            currency_code: r.currency_code,
            total_amount: money(r.total_amount),
            amount_due: money(r.amount_due),
            book_amount_due: money(r.book_amount_due),
          };
          return isAr
            ? {
                customer_number: (r as { customer_number: string }).customer_number,
                customer_name: (r as { customer_name: string }).customer_name,
                invoice_number: (r as { invoice_number: string }).invoice_number,
                invoice_date: isoDate((r as { invoice_date: Date | string }).invoice_date),
                ...common,
              }
            : {
                vendor_number: (r as { vendor_number: string }).vendor_number,
                vendor_name: (r as { vendor_name: string }).vendor_name,
                bill_number: (r as { bill_number: string }).bill_number,
                bill_date: isoDate((r as { bill_date: Date | string }).bill_date),
                ...common,
              };
        });

        header(ctx, t(isAr ? 'report.title.aged_receivables' : 'report.title.aged_payables'), t('report.scope.as_of', { date: asOf }));
        render(rows, {
          ...opts,
          total: aging.total,
          idField: isAr ? 'invoice_number' : 'bill_number',
        });
        // MNE-001-647: one line per currency, never one figure that adds two
        // of them; the book value is what puts them side by side.
        const party = isAr ? 'receivable' : 'payable';
        const totals = aging.totals_by_currency.length
          ? aging.totals_by_currency
          : [{ currency_code: ctx.currency, documents: 0, amount_due: money('0'), book_amount_due: money('0') }];
        for (const total of totals) {
          const foreign = total.currency_code !== ctx.currency;
          note(
            t(`report.aging.${foreign ? 'total_foreign' : 'total'}.${party}`, {
              amount: total.amount_due, currency: total.currency_code, count: total.documents,
              book: total.book_amount_due, functional: ctx.currency,
            })
          );
        }
        // MNE-001-898: what a vendor owes the entity, beside the bills and never off their total.
        for (const credit of 'vendor_credits' in aging ? aging.vendor_credits : []) {
          note(t('report.aging.vendor_credit', {
            credit: credit.credit_number, vendor: credit.vendor_name, left: money(credit.amount_left), currency: credit.currency_code,
            bill: credit.bill_number, date: credit.credit_date,
          }));
        }
        if (totals.some((total) => total.currency_code !== ctx.currency)) {
          note(
            t(`report.aging.book_value.${party}`, {
              book: aging.total_book_amount_due, functional: ctx.currency, count: aging.total,
            })
          );
        }
      })
    );
  }

  // ---- report view show / sync -------------------------------------
  const view = describeCommand(report.command('view').alias('vista'), 'help.report.view.description');

  const viewShow = describeCommand(view.command('show').alias('ver'), 'help.report.view.show.description');
  withOutput(withSelection(withContext(viewShow)));
  declareRisk(viewShow, { risk: 'lectura', agent: true });
  viewShow.addHelpText('after', EJEMPLOS.viewShow);
  viewShow.action((opts: CommonOpts) =>
    run(async () => {
      const ctx = await entityOf(opts);
      rejectStatus(opts, 'report view show');
      const statuses = await getReportingViewStatus(ctx.entityId);
      header(ctx, t('report.title.views'), t('report.view.scope'));
      render(pageOf(statuses, opts) as unknown as Row[], {
        ...opts,
        total: statuses.length,
        idField: 'view',
      });
      if (statuses.some((s) => s.is_stale)) {
        warn(t('report.view.stale'));
      } else {
        note(t('report.view.fresh'));
      }
    })
  );

  const viewSync = describeCommand(view.command('sync').alias('sincronizar'), 'help.report.view.sync.description');
  withOutput(withContext(viewSync));
  optionByKey(viewSync, '--view <name...>', 'help.report.view.sync.option.view', {
    params: { views: REPORTING_VIEWS.join(', ') },
  });
  optionByKey(viewSync, '--no-concurrently', 'help.report.view.sync.option.no_concurrently');
  // escritura, and closed to the agent: this takes locks, costs real time on a
  // large ledger and changes what every other reader sees. `report view show`
  // is the preview — it says whether a rebuild would change anything at all.
  declareRisk(viewSync, {
    risk: 'escritura',
    agent: false,
    writes: 'mv_trial_balance, mv_account_balance_summary',
  });
  viewSync.addHelpText('after', EJEMPLOS.viewSync);
  viewSync.action((opts: CommonOpts & { view?: string[]; concurrently?: boolean }) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      // Deliberately not entity-scoped: a materialized view covers the whole
      // installation, so there is no per-entity refresh to resolve.
      const results = await refreshReportingViews({
        views: opts.view,
        concurrently: opts.concurrently !== false,
      });
      const rows: Row[] = results.map((r) => ({
        view: r.view,
        concurrently: r.concurrently,
        duration_ms: r.duration_ms,
      }));
      render(rows, { ...opts, total: rows.length, idField: 'view' });
      note(t('report.view.synced'));
    })
  );
}

/** Ageing buckets, derived from days_overdue alone — the part the cutoff gets right. */
export function bucketOf(daysOverdue: number): string {
  if (daysOverdue <= 0) return 'current';
  if (daysOverdue <= 30) return '1-30';
  if (daysOverdue <= 60) return '31-60';
  if (daysOverdue <= 90) return '61-90';
  return '90+';
}
