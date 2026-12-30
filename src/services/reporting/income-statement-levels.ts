import { Decimal } from './ledger-decimal.js';
import type pg from 'pg';
import { currentTenant, query } from '../../database/connection.js';
import { getPolicy } from '../policy/policy-service.js';
import { AccountingError } from '../../utils/errors.js';
import type { IncomeStatementSection } from '../../types/index.js';

// ============================================================
// THE LEVELS OF THE INCOME STATEMENT (MNE-001-870, #1067, part 1 of 2)
//
// The statement printed two blocks, revenue and expenses, and a net. NIF B-3
// presents it in levels. What the corpus has read (the B-3 section of the NIF
// registry under src/ai/docs/), and so what this file builds:
//   · costs and expenses by function or by nature, an accounting policy the
//     entity chooses and keeps (project of the new B-3, 52.2.8 and 52.2.11);
//     by function presents the cost of sales apart (52.2.15) and the gross
//     profit is its subtotal (52.2.16); by nature presents no cost of sales;
//   · the operating profit, which takes the other income and expenses too
//     (52.2.2, 52.2.7, 52.7.2); a financing result outside it (the RIF of the
//     B-3 in force, the financing category of the new one, IN8 and 52.4);
//     the profit before income taxes (52.7.5) and the net (52.7.7).
// The paragraphs of the B-3 in force were not read in an open source; the
// corpus says so, and nothing here cites one. What goes below the net, the ORI
// and the comprehensive income, is in comprehensive-income.ts (part 2).
//
// The panel decides function or nature (`income_statement_classification`,
// ADR-0006); the account decides whether it is financing
// (`accounts.income_statement_category`, migration 397). Every figure is the
// one the two blocks gave: only where it is presented changes.
// ============================================================

export const INCOME_STATEMENT_CLASSIFICATION_POLICY = 'income_statement_classification';
/** The answers of `income_statement_classification`. Its values are persisted. */
export const INCOME_STATEMENT_CLASSIFICATIONS = ['by_function', 'by_nature'] as const;
export type IncomeStatementClassification = (typeof INCOME_STATEMENT_CLASSIFICATIONS)[number];

type SectionKey =
  | 'revenue' | 'cost_of_sales' | 'operating_expenses' | 'costs_and_expenses'
  | 'other_income' | 'other_expenses' | 'financing' | 'income_tax';
type LevelKey = 'gross_profit' | 'operating_profit' | 'profit_before_tax';

/**
 * The order a statement prints in: sections, and each level after what it
 * closes. The financing section is its own level, the financing result; the
 * net closes the statement after the last entry.
 */
export const INCOME_STATEMENT_LAYOUT: Record<IncomeStatementClassification, readonly (SectionKey | LevelKey)[]> = {
  by_function: [
    'revenue', 'cost_of_sales', 'gross_profit', 'operating_expenses', 'other_income', 'other_expenses',
    'operating_profit', 'financing', 'profit_before_tax', 'income_tax',
  ],
  by_nature: [
    'revenue', 'costs_and_expenses', 'other_income', 'other_expenses',
    'operating_profit', 'financing', 'profit_before_tax', 'income_tax',
  ],
};

const LEVEL_KEYS: ReadonlySet<string> = new Set<LevelKey>(['gross_profit', 'operating_profit', 'profit_before_tax']);

/** Sections whose amounts are credits (what adds to the profit); the others are charges. */
const CREDIT_SECTIONS: ReadonlySet<SectionKey> = new Set(['revenue', 'other_income', 'financing']);

export interface IncomeStatementLevelRow {
  id: string;
  code: string;
  name: string;
  account_type: string;
  fs_category: string | null;
  /** Migration 397: `financing` places the account in the financing result; null or `operating` keeps it by category. */
  income_statement_category?: string | null;
  debit_total: string;
  credit_total: string;
}

export interface IncomeStatementLevels {
  /** Null by nature: no cost of sales, so no gross profit. */
  gross_profit: string | null;
  operating_profit: string;
  /** Signed: what the financing section adds to the profit, negative when it costs. */
  financing_result: string;
  profit_before_tax: string;
  net_income: string;
}

export interface IncomeStatementPresentation {
  classification: IncomeStatementClassification;
  /** Each section that holds an account, in the layout's order; `financing` always, since it is a level. */
  sections: IncomeStatementSection[];
  levels: IncomeStatementLevels;
}

function sectionOf(row: IncomeStatementLevelRow, classification: IncomeStatementClassification): SectionKey {
  if (row.income_statement_category === 'financing') return 'financing';
  const costs = classification === 'by_function' ? 'operating_expenses' : 'costs_and_expenses';
  switch (row.fs_category) {
    case 'revenue': return 'revenue';
    case 'cogs': return classification === 'by_function' ? 'cost_of_sales' : 'costs_and_expenses';
    case 'operating_expenses': return costs;
    case 'other_income': return 'other_income';
    case 'other_expenses': return 'other_expenses';
    case 'tax': return 'income_tax';
    // No category, or one of the balance sheet on an income account: by its type.
    default: return row.account_type === 'revenue' ? 'revenue' : costs;
  }
}

/** The statement in levels: a function of the rows and the panel's answer alone. */
export function buildIncomeStatementPresentation(
  rows: readonly IncomeStatementLevelRow[],
  classification: IncomeStatementClassification,
  scale = 4
): IncomeStatementPresentation {
  const bySection = new Map<SectionKey, IncomeStatementSection>();
  const totals = new Map<SectionKey, Decimal>();
  for (const r of rows) {
    const key = sectionOf(r, classification);
    const debitPositive = new Decimal(r.debit_total).minus(r.credit_total);
    const amount = CREDIT_SECTIONS.has(key) ? debitPositive.negated() : debitPositive;
    totals.set(key, (totals.get(key) ?? new Decimal(0)).plus(amount));
    const section = bySection.get(key) ?? { key, name: key, total: '', accounts: [] };
    section.accounts.push({ id: r.id, code: r.code, name: r.name, amount: amount.toFixed(scale) });
    bySection.set(key, section);
  }
  const total = (k: SectionKey): Decimal => totals.get(k) ?? new Decimal(0);

  const gross = total('revenue').minus(total('cost_of_sales'));
  const operating = gross
    .minus(total('operating_expenses'))
    .minus(total('costs_and_expenses'))
    .plus(total('other_income'))
    .minus(total('other_expenses'));
  const beforeTax = operating.plus(total('financing'));

  const sections = INCOME_STATEMENT_LAYOUT[classification]
    .filter((k): k is SectionKey => !LEVEL_KEYS.has(k) && (bySection.has(k as SectionKey) || k === 'financing'))
    .map((k) => ({ ...(bySection.get(k) ?? { key: k, name: k, accounts: [] }), total: total(k).toFixed(scale) }));

  return {
    classification,
    sections,
    levels: {
      gross_profit: classification === 'by_function' ? gross.toFixed(scale) : null,
      operating_profit: operating.toFixed(scale),
      financing_result: total('financing').toFixed(scale),
      profit_before_tax: beforeTax.toFixed(scale),
      net_income: beforeTax.minus(total('income_tax')).toFixed(scale),
    },
  };
}

/** Is this key of the layout a level (a subtotal) rather than a section of accounts? */
export function isIncomeStatementLevel(key: string): boolean {
  return LEVEL_KEYS.has(key);
}

/**
 * Reads `income_statement_classification` for the entity: `by_function`
 * (default) or `by_nature`. The tenant comes from the session, else from the
 * entity, as the closing-entry criterion of the same statement does.
 */
export async function readIncomeStatementClassification(
  entityId: string,
  client?: pg.PoolClient
): Promise<IncomeStatementClassification> {
  const sql = 'SELECT tenant_id FROM legal_entities WHERE id = $1';
  const tenantId =
    currentTenant() ??
    (client
      ? (await client.query<{ tenant_id: string }>(sql, [entityId])).rows[0]?.tenant_id
      : (await query<{ tenant_id: string }>(sql, [entityId])).rows[0]?.tenant_id);
  if (!tenantId) return 'by_function';
  const { value } = await getPolicy({ tenantId, entityId }, INCOME_STATEMENT_CLASSIFICATION_POLICY, client);
  const known = INCOME_STATEMENT_CLASSIFICATIONS.find((c) => c === value);
  if (!known) {
    throw new AccountingError('POLICY_VALUE_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN.fiscal_reader',
      params: { policy: INCOME_STATEMENT_CLASSIFICATION_POLICY, value, known: INCOME_STATEMENT_CLASSIFICATIONS.join(', ') },
    });
  }
  return known;
}
