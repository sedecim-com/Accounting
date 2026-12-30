/**
 * MNE-001-1226 (#1373, part 4), src/services/accounting: what the close
 * checklist says of each box and warns about, and the rule an entry cites when
 * it is refused or warned, are keys of the catalogue.
 *
 * The checklist reads a month where every box it can fail is failed. The
 * language is the last argument, Spanish when nobody says: that is what the
 * close stores in `close_checklist`. The Spanish is compared with
 * `tests/fixtures/accounting/close-texts-es.json`, recorded by this same spec
 * on the code before the change.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(), withTransaction: vi.fn(), currentTenant: vi.fn(() => 'ten-1'), getClient: vi.fn(),
}));
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));
vi.mock('../../../src/services/accounting/ledger-checks.js', () => ({ runLedgerChecks: vi.fn(() => Promise.resolve([])) }));
vi.mock('../../../src/services/accounting/rep-expected.js', () => ({
  listPaymentsAwaitingRep: vi.fn(() => Promise.resolve({ unknownIssuedMethod: [{}, {}] })),
  watchedAtClose: vi.fn(() => [{ direction: 'received' }, { direction: 'issued' }, { direction: 'issued' }]),
}));
vi.mock('../../../src/services/accounting/account-service.js', () => ({
  checkMappingCoverageDetallada: vi.fn(() => Promise.resolve({ poblacion: 0, huecos: [] })),
}));
vi.mock('../../../src/services/ar/ar-controls.js', () => ({
  arReconcile: vi.fn(() => Promise.resolve({ control_balance: '0', subledger_net: '0', delta: '0', balanced: true })),
}));
vi.mock('../../../src/services/ap/ap-controls.js', () => ({
  apReconcile: vi.fn(() => Promise.resolve({ mayor: '0', subdiario: '0', diferencia: '0', cuadra: true })),
}));
vi.mock('../../../src/services/inventory/reconcile.js', () => ({ reconcileInventory: vi.fn(() => Promise.resolve({ applies: false })) }));
vi.mock('../../../src/services/sat-census/reconcile.js', async (original) => ({
  ...(await original<object>()), reconcileCensus: vi.fn(() => Promise.resolve({ hasLoads: false })),
}));
vi.mock('../../../src/services/accounting/withholding-accounts.js', () => ({ censusWithholdingLayout: vi.fn(() => Promise.resolve([])) }));
vi.mock('../../../src/services/payroll/mx/risk-premium-of-next-period.js', () => ({
  censusRiskPremiumOfNextPeriod: vi.fn(() => Promise.resolve({ entities: 0, missing: [] })),
}));
vi.mock('../../../src/services/accruals/prepaid-service.js', () => ({
  revisionDeAmortizacionAlCierre: vi.fn(() => Promise.resolve({ periodo: 'July 2026', pendientes: [], reaccion: 'avisar' })),
  deferredRevenueBacking: vi.fn(() => Promise.resolve([])),
}));
vi.mock('../../../src/services/assets/asset-reconcile.js', () => ({
  reconcileAssetRegister: vi.fn(() => Promise.resolve({ rows: [], as_of: '2026-07-31' })),
}));
vi.mock('../../../src/services/accounting/fx-revaluation.js', () => ({ unrevaluedBalancesAtClose: vi.fn(() => Promise.resolve([])) }));
vi.mock('../../../src/services/accruals/provisions-run.js', () => ({ planMonthlyProvisions: vi.fn() }));

import { query } from '../../../src/database/connection.js';
import type { Language } from '../../../src/i18n/index.js';
import { checkMappingCoverageDetallada } from '../../../src/services/accounting/account-service.js';
import {
  benefitsAccruedParts,
  boxFinding,
  MEXICAN_CLOSE_CHECKS,
  getPeriodCloseStatus,
  type CloseCheckCode,
  type PeriodCloseStatus,
} from '../../../src/services/accounting/period-close.js';
import { validateJournalEntry } from '../../../src/services/accounting/validation.js';
import { explainCloseCheck } from '../../../src/services/accounting/close-explain.js';
import { censusWithholdingLayout } from '../../../src/services/accounting/withholding-accounts.js';
import { reconcileCensus } from '../../../src/services/sat-census/reconcile.js';
import { planMonthlyProvisions } from '../../../src/services/accruals/provisions-run.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import type { JournalEntry, JournalEntryLine } from '../../../src/types/index.js';
import { textIn } from '../../../src/utils/errors.js';
import { textsByKey, type Said, type Site } from '../../helpers/texts-by-key.js';

type Rows = ReadonlyArray<Record<string, unknown>>;

const LANGUAGES: readonly Language[] = ['en', 'es'];
const both = async (read: (language: Language) => Promise<string>): Promise<Said> => {
  const [en, es] = await Promise.all(LANGUAGES.map(read));
  return { en, es };
};

// ---- the checklist ----------------------------------------------------

/** What a stopped worker reads as: the run's own sentence, by key. */
const STOPPED = {
  key: 'payroll.accrue.worker_failed',
  params: { worker: 'E-1 Ana Ruiz' },
  lists: { reason: { join: '', items: [{ key: 'error.VALIDATION_ERROR.provisions.worker_without_salary' }] } },
} as const;

/** A July where every box that can fail does; `over` answers first. */
function july(over: ReadonlyArray<readonly [fragment: string, rows: Rows]> = [], mexicanBooks = true): void {
  const answers: ReadonlyArray<readonly [fragment: string, rows: Rows]> = [
    ...over,
    ['closes_year', [{
      tenant_id: 'ten-1', jurisdiction: 'MX', mexican_books: mexicanBooks, start_date: '2026-07-01', end_date: '2026-07-31', status: 'open',
      period_type: 'regular', closes_year: false,
    }]],
    ['status NOT IN (\'soft_close\'', [{ period_name: 'June 2026', status: 'open' }]],
    ['AS sin_sesion', [{ total: '0', sin_conciliar: '0', sin_sesion: [] }]],
    ['AS sin_aritmetica', [
      { account_name: 'Bank A', variance: '0.0000', sin_aritmetica: true },
      { account_name: 'Bank B', variance: '3.5000', sin_aritmetica: false },
    ]],
    ['FROM reconciling_items ri\n      WHERE ri.entity_id', [{ count: '2', importe: '150.0000' }]],
    ['FROM bank_transactions bt', [{ count: '3', importe: '90.0000' }]],
    ['por_unidades', [{ total: '0', registered: '0', sin_depreciar: '0', por_unidades: [], out_of_use: [] }]],
    ['FROM pre_registrations', [{ count: '4' }]],
    ['COUNT(*) as count', [{ count: '0' }]],
    ['AS start_date FROM fiscal_periods', [{ start_date: '2026-07-01' }]],
  ];
  (query as unknown as Mock).mockImplementation((sql: string) => {
    const rows = answers.find(([fragment]) => sql.includes(fragment))?.[1] ?? [];
    return Promise.resolve({ rows, rowCount: rows.length });
  });
}

const status = (language?: Language): Promise<PeriodCloseStatus> =>
  language === undefined ? getPeriodCloseStatus('p-7', 'ent-1') : getPeriodCloseStatus('p-7', 'ent-1', undefined, language);
const box = (code: CloseCheckCode) => () =>
  both(async (language) => (await status(language)).checklist.find((c) => c.codigo === code)!.details!);
const line = (list: 'warnings' | 'blocking_issues', start: RegExp) => () =>
  both(async (language) => (await status(language))[list].find((w) => start.test(w))!);

// ---- the entry --------------------------------------------------------

const ENTRY = {
  id: 'je-1', entity_id: 'ent-1', fiscal_period_id: 'p-7', description: 'Anticipo de cliente', status: 'draft', entry_date: '2026-07-03',
} as unknown as JournalEntry;
const entryLine = (over: Partial<JournalEntryLine>): JournalEntryLine => ({
  id: 'l', journal_entry_id: 'je-1', line_number: 1, account_id: 'a-1', debit_amount: null, credit_amount: null,
  description: null, cost_center_id: null, project_id: null, currency_code: null, exchange_rate: null,
  foreign_debit: null, foreign_credit: null, ...over,
} as JournalEntryLine);

/** What the rules say of an entry against a revenue and an equity account. */
const judged = (what: 'warnings' | 'errors', start: RegExp, credit: Partial<JournalEntryLine> = {}) => () =>
  both(async (language) => {
    (query as unknown as Mock).mockImplementation((sql: string) =>
      Promise.resolve({
        rows: sql.includes('FROM fiscal_periods')
          ? [{ status: 'future', period_name: 'July 2026', covers_date: true, tenant_id: 'ten-1' }]
          : [
              { id: 'a-1', code: '3000', account_type: 'equity', normal_balance: 'credit', is_active: true, is_header: false, allow_manual_entries: true },
              { id: 'a-2', code: '4000', account_type: 'revenue', normal_balance: 'credit', is_active: true, is_header: false, allow_manual_entries: true },
            ],
      })
    );
    const result = await validateJournalEntry(
      ENTRY,
      [entryLine({ debit_amount: '100.00' }), entryLine({ line_number: 2, account_id: 'a-2', credit_amount: '100.00', ...credit })],
      { language }
    );
    return result[what].find((w) => start.test(w))!;
  });

const SITES: readonly Site[] = [
  ['the period before is open, box', box('previous-period-closed')],
  ['the period before is open, warning', line('warnings', /June 2026/)],
  ['no bank account', box('bank-reconciled')],
  ['a session without its arithmetic', box('bank-variance-frozen')],
  ['a session without its arithmetic, finding', line('blocking_issues', /'balanced'/)],
  ['a frozen variance', line('warnings', /^1 (sesi|session)/)],
  ['items past their date, box', box('bank-items-overdue')],
  ['items past their date, warning', line('warnings', /^2 (partida|reconciling)/)],
  ['bank lines nobody explains, box', box('bank-lines-unexplained')],
  ['bank lines nobody explains, finding', line('warnings', /^3 /)],
  ['no fixed asset', box('depreciation-posted')],
  ['a worker the accrual could not take, box', box('benefits-accrued')],
  ['a worker the accrual could not take, finding', () => Promise.resolve(LANGUAGES.map((language) =>
    textIn(boxFinding('benefits-accrued', benefitsAccruedParts(PLAN)), language))).then(([en, es]) => ({ en, es }))],
  ['REP parked, box', box('rep-parked')],
  ['REP parked, warning', line('warnings', /needs_review/)],
  ['REP missing, box', box('rep-missing')],
  ['REP missing from a vendor', line('warnings', /PPD.*REP/)],
  ['collections with no known method', line('warnings', /rep missing list/)],
  ['no account with movement', box('sat-agrupador-missing')],
  ['accounts without their grouping code, box', () => {
    vi.mocked(checkMappingCoverageDetallada).mockResolvedValue({
      poblacion: 9, huecos: Array.from({ length: 6 }, (_, i) => ({ code: `110${i}`, name: 'Cash' })),
    } as never);
    return box('sat-agrupador-missing')();
  }],
  ['an entry against the natural side', judged('warnings', /which normally|normally has/)],
  ['an entry in a future period', judged('warnings', /future|futuro/)],
  ['revenue on an advance', judged('warnings', /NIF D-1/)],
  ['an entry against equity', judged('warnings', /NIF C-11/)],
  ['an entry off balance', judged('errors', /NIF A-1/, { credit_amount: '90.00' })],
  ['a currency without its rate', judged('errors', /NIF B-15/, { currency_code: 'USD', foreign_credit: '5' })],
];

const PLAN = {
  rows: [], errors: [STOPPED], total: '0.0000', periodo: { nombre: 'July 2026' },
} as unknown as Awaited<ReturnType<typeof planMonthlyProvisions>>;

beforeEach(() => july());
vi.mocked(getPolicy).mockImplementation((_ctx, key) =>
  Promise.resolve({ value: key === 'previous_period_open_at_close' ? 'warn' : 'avisar', defined: true } as never)
);
vi.mocked(planMonthlyProvisions).mockResolvedValue(PLAN);

/** The sites share one month: each starts from it. */
const fresh = SITES.map(([name, act]): Site => [name, () => {
  july();
  vi.mocked(checkMappingCoverageDetallada).mockResolvedValue({ poblacion: 0, huecos: [] } as never);
  return act();
}]);

textsByKey('MNE-001-1226', '../../fixtures/accounting/close-texts-es.json', fresh);

describe('MNE-001-1226 · what the close stores stays in Spanish', () => {
  it('a status nobody asks a language of is the Spanish one', async () => {
    expect(await status()).toEqual(await status('es'));
  });
});

describe('MNE-001-1299 · the trial balance box asks for zero', () => {
  /** A July whose balances add up to `debit` and `credit`: what the box and its explanation read. */
  const adding = (debit: string, credit: string, diff: string): void =>
    july([
      ['ABS(SUM(COALESCE(debit_total', [{ diff }]],
      ['ABS(COALESCE(SUM', [{ d: debit, c: credit, diff }]],
      ['mexican_books\n       FROM fiscal_periods', [{ mexican_books: true }]],
    ]);

  it.each([
    ['100.0000', '99.9900', '0.0100'],
    ['100.0000', '99.9999', '0.0001'],
  ])('%s against %s blocks and says the difference, in the box and in its explanation', async (debit, credit, diff) => {
    adding(debit, credit, diff);
    const read = await status('en');
    expect(read.checklist.find((c) => c.codigo === 'trial-balance')).toMatchObject({
      is_complete: false, severity: 'blocking', details: `Out of balance by ${diff}`,
    });
    expect(read.can_close).toBe(false);
    expect(read.blocking_issues.filter((b) => b.includes(diff))).toHaveLength(1);
    const explained = await explainCloseCheck('ent-1', 'p-7', 'trial-balance');
    expect(explained).toMatchObject({ total: 1, renglones: [{ debit_total: debit, credit_total: credit, difference: diff }] });
  });

  it('equal sums pass, and there is nothing to explain', async () => {
    adding('100.0000', '100.0000', '0.0000');
    expect((await status('en')).checklist.find((c) => c.codigo === 'trial-balance')).toMatchObject({ is_complete: true });
    expect(await explainCloseCheck('ent-1', 'p-7', 'trial-balance')).toMatchObject({ total: 0, renglones: [] });
  });
});

describe('MNE-001-995 · the boxes of Mexican law are for Mexican books', () => {
  const CENSUS = { hasLoads: true, toFetch: [], toPost: [], cancelledBooked: [], covered: { issued: true, received: false } };
  /** The same failing July, with a census loaded: on Mexican books all six boxes are there. */
  const books = async (mexican: boolean): Promise<PeriodCloseStatus> => {
    vi.mocked(getPolicy).mockClear();
    vi.mocked(censusWithholdingLayout).mockClear();
    vi.mocked(reconcileCensus).mockClear().mockResolvedValue(CENSUS as never);
    vi.mocked(checkMappingCoverageDetallada).mockClear();
    july([], mexican);
    return status('en');
  };

  it('Mexican books have the six', async () => {
    const codes = (await books(true)).checklist.map((c) => c.codigo);
    expect([...MEXICAN_CLOSE_CHECKS].filter((code) => !codes.includes(code as CloseCheckCode))).toEqual([]);
  });

  it('other books have the rest, in the same order, and nothing is read for the six', async () => {
    const all = (await books(true)).checklist.map((c) => c.codigo);
    const other = await books(false);
    expect(other.checklist.map((c) => c.codigo)).toEqual(all.filter((code) => !MEXICAN_CLOSE_CHECKS.has(code)));
    expect(other.warnings.join('\n')).not.toMatch(/REP|LISR|SAT|rep missing/);
    expect(vi.mocked(getPolicy).mock.calls.map(([, key]) => key)).not.toContain('agrupador_faltante_al_cierre');
    for (const read of [checkMappingCoverageDetallada, censusWithholdingLayout, reconcileCensus]) expect(read).not.toHaveBeenCalled();
  });

  it.each([...MEXICAN_CLOSE_CHECKS])('explaining %s on other books gives its reason and no row', async (code) => {
    july([['mexican_books\n       FROM fiscal_periods', [{ mexican_books: false }]]]);
    (query as unknown as Mock).mockClear();
    expect(await explainCloseCheck('ent-1', 'p-7', code)).toMatchObject({
      codigo: code, not_applicable_key: 'accounting.close.not_of_these_books', total: 0, renglones: [],
    });
    expect(query).toHaveBeenCalledTimes(1);
  });
});
