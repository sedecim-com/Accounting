import { Decimal } from './ledger-decimal.js';
import { currentTenant, query } from '../../database/connection.js';
import { jurisdictionOf } from '../jurisdiction/jurisdiction.js';
import { getPolicy } from '../policy/policy-service.js';
import { AccountingError } from '../../utils/errors.js';
import type { IncomeStatementSection } from '../../types/index.js';
import { equityMovements, queryCloseRoles, type AccountMovement } from './equity-statement.js';
import { LEDGER_SCALE, type IncomeStatementReport } from './report-service.js';

// ============================================================
// THE COMPREHENSIVE INCOME BELOW THE NET (MNE-001-870, #1067, part 2 of 2)
//
// Under NIF B-3 the other comprehensive income (ORI) comes right after the
// net profit, and the two add up to the comprehensive income. What the corpus
// has read (the B-3 section of the NIF registry under src/ai/docs/), all of it
// from the open project of the new B-3 or from its introduction on the one in
// force (IN2): the ORI of the period by nature (53.1), the comprehensive
// income as their sum with the net (53.13), and one statement with the two
// parts or two statements, an accounting policy the entity keeps (51.6, 51.8).
// No paragraph of the B-3 in force is cited: the corpus has none.
//
// THE ORI IS NOT COMPUTED HERE. `equityMovements` says which movements are
// ORI of the period for the statement of changes in equity (MNE-001-871), and
// this file reads the same answer: not the close, and not an entry that only
// moves equity accounts (an ORI taken to accumulated results is a transfer).
// THE NET IS NOT EITHER: it is the one the income statement printed.
//
// Each ORI account prints as the books carry it: the tax of an ORI and what is
// recycled to the result show in the account they were posted to. The share in
// the ORI of other entities (53.11) and the controlling and non-controlling
// split (53.14) have no figure in the ledger, so they have no line.
//
// ONLY AN ENTITY WITH NIF BOOKS (`jurisdictionOf(...).books`). Under US GAAP
// (MNE-001-343) and IFRS (PRD-003 RF-30) the layout is a task of its own, and
// the statement stays as it was.
// ============================================================

export const COMPREHENSIVE_INCOME_PRESENTATION_POLICY = 'comprehensive_income_presentation';
/** The answers of `comprehensive_income_presentation`. Its values are persisted. */
export const COMPREHENSIVE_INCOME_PRESENTATIONS = ['single_statement', 'two_statements'] as const;
export type ComprehensiveIncomePresentation = (typeof COMPREHENSIVE_INCOME_PRESENTATIONS)[number];

export interface ComprehensiveIncome {
  presentation: ComprehensiveIncomePresentation;
  /** The ORI of the period by account, signed as what it adds; empty with a total of zero when there is none. */
  other_comprehensive_income: IncomeStatementSection;
  /** The income statement's net plus the ORI. */
  total: string;
}

/** The ORI section and the comprehensive income: a function of the movements and the net alone. */
export function assembleComprehensiveIncome(
  movements: readonly AccountMovement[],
  netIncome: string,
  presentation: ComprehensiveIncomePresentation
): ComprehensiveIncome {
  // An account that moved and came back is left out, as the income statement leaves its own out.
  const ori = movements.filter(
    (m) => m.component === 'ori' && m.movement === 'comprehensive_income' && !new Decimal(m.amount).isZero()
  );
  const total = ori.reduce((sum, m) => sum.plus(m.amount), new Decimal(0));
  return {
    presentation,
    other_comprehensive_income: {
      key: 'other_comprehensive_income',
      name: 'Other comprehensive income',
      total: total.toFixed(LEDGER_SCALE),
      accounts: ori.map((m) => ({ ...m.account, amount: new Decimal(m.amount).toFixed(LEDGER_SCALE) })),
    },
    total: total.plus(netIncome).toFixed(LEDGER_SCALE),
  };
}

/** Whether a statement carries ORI: with none, the income statement is enough under two statements (project, 51.7). */
export function hasOtherComprehensiveIncome(income: ComprehensiveIncome | null): boolean {
  return income !== null && income.other_comprehensive_income.accounts.length > 0;
}

/**
 * Reads `comprehensive_income_presentation` for the entity: `single_statement`
 * (default) or `two_statements`. Null when the entity does not keep NIF books.
 */
export async function readComprehensiveIncomePresentation(
  entityId: string
): Promise<ComprehensiveIncomePresentation | null> {
  const { rows } = await query<{
    tenant_id: string;
    incorporation_country: string | null;
    accounting_standard: string | null;
  }>('SELECT tenant_id, incorporation_country, accounting_standard FROM legal_entities WHERE id = $1', [entityId]);
  const entity = rows[0];
  if (!entity || jurisdictionOf(entity).books !== 'mx_nif') return null;

  const tenantId = currentTenant() ?? entity.tenant_id;
  const { value } = await getPolicy({ tenantId, entityId }, COMPREHENSIVE_INCOME_PRESENTATION_POLICY);
  const known = COMPREHENSIVE_INCOME_PRESENTATIONS.find((p) => p === value);
  if (!known) {
    throw new AccountingError('POLICY_VALUE_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN.fiscal_reader',
      params: {
        policy: COMPREHENSIVE_INCOME_PRESENTATION_POLICY,
        value,
        known: COMPREHENSIVE_INCOME_PRESENTATIONS.join(', '),
      },
    });
  }
  return known;
}

/** What goes below the net of an income statement already read, for its same entity and dates. */
export async function getComprehensiveIncome(
  statement: Pick<IncomeStatementReport, 'entity_id' | 'start_date' | 'end_date' | 'net_income'>
): Promise<ComprehensiveIncome | null> {
  const presentation = await readComprehensiveIncomePresentation(statement.entity_id);
  if (presentation === null) return null;
  const roles = await queryCloseRoles(statement.entity_id);
  const range = { startDate: statement.start_date, endDate: statement.end_date };
  const movements = await equityMovements(statement.entity_id, range, roles);
  return assembleComprehensiveIncome(movements, statement.net_income, presentation);
}
