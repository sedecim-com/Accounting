import { Decimal } from './ledger-decimal.js';
import { query } from '../../database/connection.js';
import { condicionDeCierre } from './criterio-cierre.js';
import { dayBefore } from './comparative.js';
import { getBalanceSheet, LEDGER_SCALE, queryBalanceSheetRows, queryUnclosedEarnings } from './report-service.js';

// ============================================================
// THE STATEMENT OF CHANGES IN EQUITY (MNE-001-871, #1067)
//
// RCFF art. 33, apartado B, fr. VI asks the accounting to prepare the balance
// sheet, the income statement and the statement of changes in equity, among
// others (quoted in the corpus: accounting.md, the bookkeeping duties). Until
// this file no service produced the third one.
//
// The paid text of NIF B-4 is not in the corpus, and no paragraph of it is
// cited here (the corpus's NIF manual, section «B-4», says what is known and
// from where). The shape is the task's acceptance: one column per component of
// equity and one row per kind of movement, the closing balance tied to the
// balance sheet to the cent.
//
// THE COLUMNS come from what the chart already says, never from a code:
//   contributed          fs_category `equity` (migration 346: contributed
//                        capital), and any equity account outside the others
//   reserves             fs_category `earned_capital`, except the three
//                        accounts of the close's roles
//   accumulated_results  the account of the close's role for the accumulated
//                        results (ROLE_COMPONENT below, MNE-001-867)
//   result_of_the_year   the accounts of its roles for the result of the year
//                        and the income summary, plus every revenue and
//                        expense account: the result not yet swept is the
//                        result, as the balance sheet presents it
//   ori                  fs_category `ori` (migration 078)
// A role wins over the category: a migrated 304.01 that a person pointed the
// role at is the result of the year whatever category it was born with.
//
// THE ROWS. Opening balance the day before the range, read from report-service
// (the balance sheet's rows and the result not yet swept: this file sums no
// balance of its own, criterion E4.2), and closing balance the opening plus
// the three kinds of movement in the range. Each line of a posted
// entry on an equity, revenue or expense account falls in exactly one:
//   transfers             a closing entry (or the mirror that undoes one), and
//                         an entry whose every line is on an equity account:
//                         the sweep, the assembly's move of the result to the
//                         accumulated results, a reserve set aside
//   comprehensive_income  otherwise, a revenue or expense line (the net income)
//                         or an ORI line (the other comprehensive income)
//   owners                otherwise, any other equity line: the entry crossed
//                         from equity to an asset or a liability without
//                         passing through the result, as a contribution, a
//                         reimbursement or a dividend declared does
// So the sweep never counts as result, which is what the acceptance asks.
//
// NOTE: a correction of a prior year's error posted against the accumulated
// results reads as `owners`: the book has no row for a retrospective
// adjustment yet (the 2028 B-4 asks it apart, per the corpus). An entry that
// mixes an internal move and a dividend puts both on `owners`; the row's total
// is still the dividend, and every column still rolls forward.
//
// THE TIE. The closing total is compared with `getBalanceSheet` at the end of
// the range, which reads the same ledger by another query. They differ only
// when the books or one of the two readings are wrong, and then the command
// exits 4.
// ============================================================

export const EQUITY_COMPONENTS = ['contributed', 'reserves', 'accumulated_results', 'result_of_the_year', 'ori'] as const;
export type EquityComponent = (typeof EQUITY_COMPONENTS)[number];

export const EQUITY_MOVEMENTS = ['owners', 'transfers', 'comprehensive_income'] as const;
export type EquityMovement = (typeof EQUITY_MOVEMENTS)[number];

/** The statement's rows, in the order it presents them. */
export const EQUITY_LINES = ['opening', ...EQUITY_MOVEMENTS, 'closing'] as const;
export type EquityLine = (typeof EQUITY_LINES)[number];

/** The roles of the close (MNE-001-867) and the column each one is. */
const ROLE_COMPONENT: Readonly<Record<string, EquityComponent>> = {
  resultados_acumulados: 'accumulated_results',
  resultado_del_ejercicio: 'result_of_the_year',
  resumen_de_resultados: 'result_of_the_year',
};

export type EquityStatementRow = { line: EquityLine } & Record<EquityComponent | 'total', string>;

export interface EquityStatement {
  entity_id: string;
  start_date: string;
  end_date: string;
  rows: EquityStatementRow[];
  /** Total equity of the balance sheet at `end_date`, the figure the closing row must equal. */
  balance_sheet_equity: string;
  /** closing total − balance_sheet_equity. Zero when the statement ties. */
  difference: string;
  ties: boolean;
}

/** One amount of the ledger: credit-positive, as equity reads. */
export interface ComponentAmount {
  component: string;
  amount: string;
}

export interface MovementAmount extends ComponentAmount {
  movement: string;
}

/** A movement with the account it was posted to: the income statement lists the ORI by account (MNE-001-870). */
export interface AccountMovement extends MovementAmount {
  account: { id: string; code: string; name: string };
}

/** What decides an account's column: its type, its category and the role of the close it holds. */
export interface EquityAccount {
  account_type: string;
  fs_category: string | null;
  role?: string;
}

const TEMPORARY_TYPES: readonly string[] = ['revenue', 'expense'];

/** The column of an account. One mapping, for the opening and for the movements alike. */
export function componentOf(account: EquityAccount): EquityComponent {
  if (TEMPORARY_TYPES.includes(account.account_type)) return 'result_of_the_year';
  if (account.role && ROLE_COMPONENT[account.role]) return ROLE_COMPONENT[account.role];
  if (account.fs_category === 'ori') return 'ori';
  if (account.fs_category === 'earned_capital') return 'reserves';
  return 'contributed';
}

/**
 * The row of a movement that is not a transfer: a revenue, expense or ORI line
 * is comprehensive income, any other equity line is the owners'.
 */
export function movementOf(account: EquityAccount): EquityMovement {
  const component = componentOf(account);
  return TEMPORARY_TYPES.includes(account.account_type) || component === 'ori' ? 'comprehensive_income' : 'owners';
}

/**
 * The account each role of the close points at. Two roles on one account
 * cannot split its balance, so the accumulated results win: it is where the
 * result ends up either way.
 */
export async function queryCloseRoles(entityId: string): Promise<Map<string, string>> {
  const result = await query<{ account_id: string; role: string }>(
    `SELECT ar.account_id, ar.role
       FROM account_roles ar
       JOIN accounts a ON a.id = ar.account_id AND a.entity_id = ar.entity_id
      WHERE ar.entity_id = $1 AND ar.qualifier IS NULL
        AND ar.role = ANY($2::text[])
      ORDER BY ar.account_id, (ar.role = 'resultados_acumulados') DESC, ar.role`,
    [entityId, Object.keys(ROLE_COMPONENT)]
  );
  const roles = new Map<string, string>();
  for (const r of result.rows) if (!roles.has(r.account_id)) roles.set(r.account_id, r.role);
  return roles;
}

/**
 * Each component's balance through `asOfDate`, read from report-service: the
 * balance sheet's rows of the equity accounts and the result not yet swept,
 * both debit-positive there and credit-positive here.
 */
export async function equityBalances(
  entityId: string,
  asOfDate: string,
  roles: Map<string, string>
): Promise<ComponentAmount[]> {
  const rows = await queryBalanceSheetRows(entityId, asOfDate);
  const unswept = await queryUnclosedEarnings(entityId, asOfDate);
  return [
    ...rows
      .filter((r) => r.account_type === 'equity' || r.account_type === 'contra_equity')
      .map((r) => ({
        component: componentOf({ ...r, role: roles.get(r.id) }),
        amount: new Decimal(r.balance).negated().toString(),
      })),
    { component: 'result_of_the_year', amount: new Decimal(unswept).negated().toString() },
  ];
}

/** One account's movement in the range: what was a transfer, and the rest. */
interface AccountMovementRow {
  account_id: string;
  code: string;
  name: string;
  account_type: string;
  fs_category: string | null;
  transfers: string | null;
  other: string | null;
}

/**
 * Each equity, revenue and expense account's movement in the range, split as
 * the header says: a closing entry or an entry with only equity lines is a
 * transfer; the rest goes to its row by `movementOf`. Not a balance: the
 * split needs every line of each entry, which no balance query keeps.
 *
 * It is also where the ORI of the period is decided for both statements: the
 * comprehensive income one reads it from here (comprehensive-income.ts), so
 * the two cannot print a different ORI for the same range.
 */
export async function equityMovements(
  entityId: string,
  range: { startDate: string; endDate: string },
  roles: Map<string, string>
): Promise<AccountMovement[]> {
  const result = await query<AccountMovementRow>(
    `WITH lines AS (
       SELECT je.id AS entry_id,
              ${condicionDeCierre('je')} AS closing,
              a.id AS account_id, a.code, a.name, a.account_type, a.fs_category,
              COALESCE(jel.credit_amount, 0) - COALESCE(jel.debit_amount, 0) AS amount
         FROM journal_entries je
         JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
         JOIN accounts a ON a.id = jel.account_id AND a.entity_id = $1
        WHERE je.entity_id = $1 AND je.status = 'posted'
          AND je.entry_date BETWEEN $2 AND $3
     ),
     entries AS (
       SELECT entry_id, bool_and(account_type IN ('equity', 'contra_equity')) AS within_equity
         FROM lines
        GROUP BY entry_id
     )
     SELECT l.account_id, l.code, l.name, l.account_type, l.fs_category,
            (SUM(l.amount) FILTER (WHERE l.closing OR e.within_equity))::text AS transfers,
            (SUM(l.amount) FILTER (WHERE NOT (l.closing OR e.within_equity)))::text AS other
       FROM lines l
       JOIN entries e ON e.entry_id = l.entry_id
      WHERE l.account_type IN ('equity', 'contra_equity', 'revenue', 'expense')
      GROUP BY l.account_id, l.code, l.name, l.account_type, l.fs_category
      ORDER BY l.code COLLATE "C"`,
    [entityId, range.startDate, range.endDate]
  );
  const movements: AccountMovement[] = [];
  for (const row of result.rows) {
    const placed = { ...row, role: roles.get(row.account_id) };
    const component = componentOf(placed);
    const account = { id: row.account_id, code: row.code, name: row.name };
    if (row.transfers !== null) movements.push({ account, component, movement: 'transfers', amount: row.transfers });
    if (row.other !== null) movements.push({ account, component, movement: movementOf(placed), amount: row.other });
  }
  return movements;
}

const zeros = (): Record<EquityComponent, Decimal> =>
  Object.fromEntries(EQUITY_COMPONENTS.map((c) => [c, new Decimal(0)])) as Record<EquityComponent, Decimal>;

function asRow(line: EquityLine, amounts: Record<EquityComponent, Decimal>, scale: number): EquityStatementRow {
  const total = EQUITY_COMPONENTS.reduce((sum, c) => sum.plus(amounts[c]), new Decimal(0));
  const row = { line } as EquityStatementRow;
  for (const c of EQUITY_COMPONENTS) row[c] = amounts[c].toFixed(scale);
  row.total = total.toFixed(scale);
  return row;
}

function isComponent(value: string): value is EquityComponent {
  return (EQUITY_COMPONENTS as readonly string[]).includes(value);
}

/**
 * The statement from what the ledger said: pure, so the arithmetic is tested
 * without a database. The closing row is the opening plus the movements,
 * never a third reading; that is what makes the tie to the balance sheet a
 * check and not a copy.
 */
export function assembleEquityStatement(input: {
  opening: ComponentAmount[];
  movements: MovementAmount[];
  balanceSheetEquity: string;
  scale?: number;
}): Pick<EquityStatement, 'rows' | 'balance_sheet_equity' | 'difference' | 'ties'> {
  const scale = input.scale ?? LEDGER_SCALE;
  const opening = zeros();
  for (const o of input.opening) {
    if (!isComponent(o.component)) throw new Error(`Unknown equity component: ${o.component}`);
    opening[o.component] = opening[o.component].plus(o.amount);
  }
  const byMovement = Object.fromEntries(EQUITY_MOVEMENTS.map((m) => [m, zeros()])) as Record<
    EquityMovement,
    Record<EquityComponent, Decimal>
  >;
  for (const m of input.movements) {
    if (!isComponent(m.component)) throw new Error(`Unknown equity component: ${m.component}`);
    if (!(EQUITY_MOVEMENTS as readonly string[]).includes(m.movement)) throw new Error(`Unknown equity movement: ${m.movement}`);
    const bucket = byMovement[m.movement as EquityMovement];
    bucket[m.component] = bucket[m.component].plus(m.amount);
  }
  const closing = zeros();
  for (const c of EQUITY_COMPONENTS) {
    closing[c] = EQUITY_MOVEMENTS.reduce((sum, m) => sum.plus(byMovement[m][c]), opening[c]);
  }

  const rows = [
    asRow('opening', opening, scale),
    ...EQUITY_MOVEMENTS.map((m) => asRow(m, byMovement[m], scale)),
    asRow('closing', closing, scale),
  ];
  const balanceSheetEquity = new Decimal(input.balanceSheetEquity);
  const difference = new Decimal(rows[rows.length - 1].total).minus(balanceSheetEquity);
  return {
    rows,
    balance_sheet_equity: balanceSheetEquity.toFixed(scale),
    difference: difference.toFixed(scale),
    ties: difference.isZero(),
  };
}

/** The statement of changes in equity of `[startDate, endDate]`, tied to the balance sheet at `endDate`. */
export async function getEquityStatement(
  entityId: string,
  range: { startDate: string; endDate: string }
): Promise<EquityStatement> {
  const roles = await queryCloseRoles(entityId);
  const opening = await equityBalances(entityId, dayBefore(range.startDate), roles);
  const movements = await equityMovements(entityId, range, roles);
  const balanceSheet = await getBalanceSheet(entityId, { asOfDate: range.endDate });
  return {
    entity_id: entityId,
    start_date: range.startDate,
    end_date: range.endDate,
    ...assembleEquityStatement({ opening, movements, balanceSheetEquity: balanceSheet.equity.total }),
  };
}
