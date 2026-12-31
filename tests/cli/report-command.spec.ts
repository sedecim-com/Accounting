import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

// The CLI is exercised without a database: the service layer is where the SQL
// lives and it has its own spec. What is under test here is the SURFACE —
// names, aliases, flags, risk, and whether truncation reaches the user.
vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: vi.fn(),
  resolveEntity: vi.fn(async () => ({
    entityId: 'ent-1', entityName: 'Demo Corp MX', tenantId: 'ten-1',
    currency: 'MXN', country: 'MX', accountingStandard: 'NIF', taxId: 'X',
  })),
  listEntities: vi.fn(async () => [{ id: 'ent-1' }]),
}));

vi.mock('../../src/services/accounting/account-service.js', () => ({
  resolveAccount: vi.fn(async () => ({ id: 'acc-1', code: '1110' })),
}));

vi.mock('../../src/services/reporting/report-service.js', () => ({
  resolvePeriodRange: vi.fn(),
  getTrialBalance: vi.fn(),
  getBalanceSheet: vi.fn(),
  getIncomeStatement: vi.fn(),
  comparedCutoff: vi.fn(),
  comparedPeriodRange: vi.fn(),
  getGeneralLedger: vi.fn(),
  getAgedReceivables: vi.fn(),
  getAgedPayables: vi.fn(),
}));

// MNE-001-870, part 2: null is an entity whose books are not NIF, which prints
// the income statement and nothing below its net. The cases that care say otherwise.
vi.mock('../../src/services/reporting/comprehensive-income.js', () => ({
  getComprehensiveIncome: vi.fn(async () => null),
  hasOtherComprehensiveIncome: (c: { other_comprehensive_income: { accounts: unknown[] } } | null) =>
    c !== null && c.other_comprehensive_income.accounts.length > 0,
}));

// MNE-001-1303: "today" is the real resolver over the zone the panel answers.
const zone = vi.hoisted(() => ({ value: 'America/Mexico_City' }));
vi.mock('../../src/services/policy/policy-service.js', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  getPolicy: vi.fn(async () => ({ value: zone.value })),
}));
vi.mock('../../src/database/connection.js', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  currentTenant: vi.fn(() => 'ten-1'),
}));

vi.mock('../../src/services/reporting/materialized-view-service.js', () => ({
  REPORTING_VIEWS: ['mv_trial_balance', 'mv_account_balance_summary'],
  refreshReportingViews: vi.fn(async () => []),
  getReportingViewStatus: vi.fn(async () => []),
}));

import { registerReportCommand, bucketOf } from '../../src/cli/report-command.js';
import { auditProgram } from '../../src/cli/kernel/audit.js';
import { riskOf, resetDeclarations } from '../../src/cli/kernel/risk.js';
import { palette } from '../../src/cli/palette.js';
import { render, type Row } from '../../src/cli/kernel/output.js';
import { resetLanguage, setLanguage, t, type Language } from '../../src/i18n/index.js';
import { reportCategoryLabel, reportSectionLabel } from '../../src/i18n/report-labels.js';
import { crudoDe } from '../../src/plan/criterios.js';
import * as reportService from '../../src/services/reporting/report-service.js';
import { buildIncomeStatementPresentation } from '../../src/services/reporting/income-statement-levels.js';
import { getComprehensiveIncome, type ComprehensiveIncome } from '../../src/services/reporting/comprehensive-income.js';

/** The levels of a statement of sales (4100) and wages (5100, an operating expense), by function (MNE-001-870). */
const presentedBy = (sales: string, wages: string) =>
  buildIncomeStatementPresentation(
    [
      { id: 'r', code: '4100', name: 'Ventas', account_type: 'revenue', fs_category: 'revenue', debit_total: '0', credit_total: sales },
      { id: 'e', code: '5100', name: 'Sueldos', account_type: 'expense', fs_category: 'operating_expenses', debit_total: wages, credit_total: '0' },
    ],
    'by_function'
  );

const noColor = palette({ isTTY: false } as NodeJS.WriteStream);

function build(): { program: Command; exit: () => number | undefined; out: string; err: string } {
  resetDeclarations();
  const program = new Command('mnemosine');
  let code: number | undefined;
  registerReportCommand(program, {
    palette: noColor,
    shutdown: (c: number) => { code = c; },
    reportError: () => {},
  });
  return { program, exit: () => code, out: '', err: '' };
}

/** Runs one command with stdout/stderr captured, so the OUTPUT can be asserted. */
async function runCli(argv: string[]): Promise<{ code: number | undefined; out: string; err: string }> {
  resetDeclarations();
  const program = new Command('mnemosine');
  let code: number | undefined;
  registerReportCommand(program, {
    palette: noColor,
    shutdown: (c: number) => { code = c; },
    reportError: (e) => { process.stderr.write(`${(e as Error).message}\n`); },
  });

  let out = '';
  let err = '';
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out += String(chunk); return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err += String(chunk); return true;
  });
  try {
    await program.parseAsync(['node', 'mnemosine', ...argv]);
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
  return { code, out, err };
}

beforeEach(() => { vi.clearAllMocks(); });
// The language is PINNED by each case that cares and handed back here.
// `vitest.config.ts` pins MNEMOSINE_LOCALE=en-US for this suite, so a case
// that forgets to say which language it wants is measuring English without
// admitting it — and a case that forgot to hand it back would decide the
// language of every case that runs after it.
afterEach(() => { resetDeclarations(); resetLanguage(); });

// ============================================================
// THE SURFACE
// ============================================================

describe('the report family obeys the kernel rulebook', () => {
  it('produces no consistency violations', () => {
    const { program } = build();
    expect(auditProgram(program)).toEqual([]);
  });

  it('every leaf ends in a verb from the closed list and stays within three tokens', () => {
    const { program } = build();
    const report = program.commands.find((c) => c.name() === 'report')!;
    const leaves: string[] = [];
    for (const group of report.commands) {
      for (const leaf of group.commands) leaves.push(`report ${group.name()} ${leaf.name()}`);
    }
    expect(leaves.sort()).toEqual([
      'report aged-payable show',
      'report aged-receivable show',
      'report balance-sheet show',
      'report general-ledger show',
      'report income-statement show',
      'report trial-balance show',
      'report view show',
      'report view sync',
    ]);
  });

  it('carries a Spanish alias at every level, and no alias is claimed twice', () => {
    const { program } = build();
    const report = program.commands.find((c) => c.name() === 'report')!;
    expect(report.aliases()).toContain('reporte');

    const groups = Object.fromEntries(report.commands.map((c) => [c.name(), c.aliases()[0]]));
    expect(groups).toEqual({
      'trial-balance': 'balanza',
      'balance-sheet': 'balance',
      'income-statement': 'resultados',
      'general-ledger': 'mayor',
      'aged-receivable': 'antiguedad-cobrar',
      'aged-payable': 'antiguedad-pagar',
      view: 'vista',
    });
    const aliases = Object.values(groups);
    expect(new Set(aliases).size).toBe(aliases.length);

    for (const group of report.commands) {
      for (const leaf of group.commands) {
        expect(leaf.aliases()[0], `${group.name()} ${leaf.name()} has no Spanish alias`)
          .toBe(leaf.name() === 'sync' ? 'sincronizar' : 'ver');
      }
    }
  });

  it('every read is agent-invocable and the rebuild is not', () => {
    const { program } = build();
    const report = program.commands.find((c) => c.name() === 'report')!;
    for (const group of report.commands) {
      for (const leaf of group.commands) {
        const risk = riskOf(leaf);
        expect(risk, `${group.name()} ${leaf.name()} declares no risk`).toBeDefined();
        if (leaf.name() === 'sync') {
          // It takes locks and changes what every other reader sees.
          expect(risk!.risk).toBe('escritura');
          expect(risk!.agentAllowed).toBe(false);
        } else {
          expect(risk!.risk).toBe('lectura');
          expect(risk!.agentAllowed).toBe(true);
        }
      }
    }
  });

  it('every report can be paged and formatted, so none can truncate in silence', () => {
    const { program } = build();
    const report = program.commands.find((c) => c.name() === 'report')!;
    for (const group of report.commands) {
      for (const leaf of group.commands) {
        if (leaf.name() === 'sync') continue; // a rebuild returns two rows, not a report
        const longs = leaf.options.map((o) => o.long);
        expect(longs, `${group.name()} ${leaf.name()}`).toContain('--limit');
        expect(longs, `${group.name()} ${leaf.name()}`).toContain('--format');
        expect(longs, `${group.name()} ${leaf.name()}`).toContain('--json');
      }
    }
  });
});

// ============================================================
// NO DATE GIVEN: THE ENTITY'S DAY, NOT THE UTC ONE (MNE-001-1303)
// ============================================================

describe('a report asked with no date is as of the day in the entity\'s zone, and says which', () => {
  beforeEach(() => {
    // 17:30 of December 31 in Tijuana and 19:30 in Mexico City.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-01T01:30:00Z') });
    const section = (key: string) => ({ key, total: '0.0000', subsections: [] });
    vi.mocked(reportService.getBalanceSheet).mockResolvedValue({
      assets: section('assets'), liabilities: section('liabilities'), equity: section('equity'), earned_capital: section('earned_capital'),
      total_liabilities_and_equity: '0.0000', is_balanced: true, out_of_balance: '0.0000',
    } as never);
    const aging = { rows: [], total: 0, totals_by_currency: [], total_book_amount_due: '0.0000' };
    vi.mocked(reportService.getAgedReceivables).mockResolvedValue(aging as never);
    vi.mocked(reportService.getAgedPayables).mockResolvedValue({ ...aging, vendor_credits: [] } as never);
  });
  afterEach(() => { vi.useRealTimers(); zone.value = 'America/Mexico_City'; });

  it.each([
    ['America/Tijuana', '2026-12-31'],
    ['America/Mexico_City', '2026-12-31'],
    ['Europe/Madrid', '2027-01-01'],
  ])('%s: %s', async (name, day) => {
    zone.value = name;
    const said = async (report: string) => (await runCli(['report', report, 'show', '--entity', 'Demo'])).err;
    for (const report of ['balance-sheet', 'aged-receivable', 'aged-payable']) expect(await said(report)).toContain(`as of ${day}`);
    expect(vi.mocked(reportService.getBalanceSheet).mock.calls[0][1]).toEqual({ asOfDate: day });
    // The day was not stated, so the open balances are read and none is reconstructed.
    for (const read of [reportService.getAgedReceivables, reportService.getAgedPayables]) {
      expect(vi.mocked(read).mock.calls[0][1]).toMatchObject({ asOfDate: day, reconstruct: false });
    }
  });
});

// ============================================================
// THE PROPERTY THAT MATTERS: A SHORT REPORT SAYS SO
// ============================================================

describe('truncation is announced and the footing is not truncated with it', () => {
  it('trial balance: --limit shows a page, reports the true total, foots over all of it', async () => {
    vi.mocked(reportService.getTrialBalance).mockResolvedValue({
      entity_id: 'ent-1',
      rows: [{
        account_id: 'a', account_code: '1110', account_name: 'Caja',
        account_type: 'asset', debit_total: '0', credit_total: '2469.1200',
        ending_balance: '-2469.1200',
      }],
      total: 53,
      totals: { total_debits: '18477.1200', total_credits: '18477.1200', is_balanced: true },
    });

    const { code, out, err } = await runCli(['report', 'trial-balance', 'show', '--entity', 'Demo']);
    expect(code).toBe(0);
    expect(err).toMatch(/Showing 1 of 53 rows/);
    // The footing covers 53 accounts even though one row was printed.
    expect(err).toMatch(/Debits 18477\.1200\s+Credits 18477\.1200\s+\(53 accounts\)\s+balanced/);
    // La tabla es para humanos: el importe sale vestido es-MX (miles y dos
    // decimales); la cadena de almacenamiento sigue siendo el contrato de
    // json/csv y eso lo vigila tests/cli/kernel/presentation.spec.ts.
    expect(out).toMatch(/-2,469\.12/);
  });

  // MNE-001-1303 (Código de Comercio art. 33 E): a cent is a difference, and the exit code says so.
  const twoAccounts = (credit: string, balanced: boolean) =>
    vi.mocked(reportService.getTrialBalance).mockResolvedValue({
      entity_id: 'ent-1',
      rows: [
        { account_id: 'a', account_code: '1111', account_name: 'Banco', account_type: 'asset', debit_total: '100.00', credit_total: '0', ending_balance: '100.00' },
        { account_id: 'b', account_code: '4100', account_name: 'Ventas', account_type: 'revenue', debit_total: '0', credit_total: credit, ending_balance: `-${credit}` },
      ],
      total: 2,
      totals: { total_debits: '100.0000', total_credits: `${credit}00`, is_balanced: balanced },
    });

  it('trial balance 100.00 / 99.99: the rows, the 0.0100 and exit 4', async () => {
    twoAccounts('99.99', false);
    const { code, out, err } = await runCli(['report', 'trial-balance', 'show', '--entity', 'Demo']);
    expect(err).toMatch(/Debits 100\.0000\s+Credits 99\.9900\s+\(2 accounts\)\s+OUT OF BALANCE by 0\.0100/);
    expect(out).toContain('Ventas');
    expect(code).toBe(4);
  });

  it('trial balance 100.00 / 99.99 with --json and a page of one: the whole footing, is_balanced false, exit 4', async () => {
    twoAccounts('99.99', false);
    const { code, out } = await runCli(['report', 'trial-balance', 'show', '--entity', 'Demo', '--json', '--limit', '1']);
    expect((JSON.parse(out) as { totals: unknown }).totals).toEqual({ total_debits: '100.0000', total_credits: '99.9900', is_balanced: false });
    expect(code).toBe(4);
  });

  it('trial balance 100.00 / 100.00: is_balanced true and exit 0', async () => {
    twoAccounts('100.00', true);
    const { code, out, err } = await runCli(['report', 'trial-balance', 'show', '--entity', 'Demo', '--json']);
    expect(JSON.parse(out)).toMatchObject({ totals: { is_balanced: true } });
    expect(err).toMatch(/\s+balanced/);
    expect(code).toBe(0);
  });

  it('trial balance: a range that ends before it starts is refused (2), not an empty balance that foots', async () => {
    twoAccounts('100.00', true);
    const range = (since: string, until: string) => ['report', 'trial-balance', 'show', '--entity', 'Demo', '--since', since, '--until', until];
    const reversed = await runCli(range('2026-07-31', '2026-07-01'));
    expect(reversed.code).toBe(2);
    expect(reversed.err).not.toMatch(/\s+balanced/);
    expect(reportService.getTrialBalance).not.toHaveBeenCalled();
    expect((await runCli(range('2026-07-01', '2026-07-01'))).code).toBe(0);
  });

  it('trial balance: --json keeps every amount a string and never a JSON number', async () => {
    vi.mocked(reportService.getTrialBalance).mockResolvedValue({
      entity_id: 'ent-1',
      rows: [{
        account_id: 'a', account_code: '1110', account_name: 'Caja', account_type: 'asset',
        debit_total: '0', credit_total: '2469.1200', ending_balance: '-2469.1200',
      }],
      total: 1,
      totals: { total_debits: '0.0000', total_credits: '2469.1200', is_balanced: false },
    });
    const { out } = await runCli(['report', 'trial-balance', 'show', '--entity', 'Demo', '--json']);
    const payload = JSON.parse(out);
    for (const field of ['debit_total', 'credit_total', 'ending_balance']) {
      expect(typeof payload.rows[0][field]).toBe('string');
    }
    // "0" from an untouched account is normalised for the eye, not parsed.
    expect(payload.rows[0].debit_total).toBe('0.0000');
  });

  it('general ledger: the page total and the true total are both reported', async () => {
    vi.mocked(reportService.getGeneralLedger).mockResolvedValue({
      rows: [{
        account_id: 'a', account_code: '1110', account_name: 'Caja',
        journal_entry_id: 'je-1', entry_number: 'JE-1', entry_date: new Date(2026, 7, 23),
        entry_type: 'standard', entry_description: 'x', line_number: 1,
        debit_amount: null, credit_amount: '1234.5600', line_description: 'Pago',
        cost_center_id: null, project_id: null,
      }],
      total: 16,
      period_debits: '0.0000',
      period_credits: '1234.5600',
    });
    const { out, err } = await runCli(['report', 'general-ledger', 'show', '--entity', 'Demo', '--limit', '1']);
    expect(err).toMatch(/Showing 1 of 16 rows/);
    expect(err).toMatch(/\(1 of 16 movements\)/);
    // A DATE is printed as the day Postgres stored, not shifted by a timezone.
    expect(out).toMatch(/2026-08-23/);
  });

  it('general ledger: --limit is what the caller asked for, --all removes the default', async () => {
    vi.mocked(reportService.getGeneralLedger).mockResolvedValue({
      rows: [], total: 0, period_debits: '0.0000', period_credits: '0.0000',
    });
    await runCli(['report', 'general-ledger', 'show', '--entity', 'Demo']);
    expect(vi.mocked(reportService.getGeneralLedger).mock.calls[0][1].limit).toBe(100);

    await runCli(['report', 'general-ledger', 'show', '--entity', 'Demo', '--limit', '7']);
    expect(vi.mocked(reportService.getGeneralLedger).mock.calls[1][1].limit).toBe(7);

    await runCli(['report', 'general-ledger', 'show', '--entity', 'Demo', '--all']);
    expect(vi.mocked(reportService.getGeneralLedger).mock.calls[2][1].limit).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('a statement carries NO default limit: cutting one silently is the bug', async () => {
    vi.mocked(reportService.getTrialBalance).mockResolvedValue({
      entity_id: 'ent-1', rows: [], total: 0,
      totals: { total_debits: '0.0000', total_credits: '0.0000', is_balanced: true },
    });
    await runCli(['report', 'trial-balance', 'show', '--entity', 'Demo']);
    expect(vi.mocked(reportService.getTrialBalance).mock.calls[0][1]!.limit).toBeUndefined();
  });

  it('ageing: the total due covers every open document, not the page', async () => {
    vi.mocked(reportService.getAgedPayables).mockResolvedValue({
      entity_id: 'ent-1',
      as_of_date: '2026-08-25',
      balance_basis: 'current',
      rows: [{
        vendor_id: 'v', vendor_name: 'Proveedor', vendor_number: 'V-1',
        bill_id: 'b', bill_number: 'BILL-1', bill_date: new Date(2026, 3, 10),
        due_date: new Date(2026, 4, 10), currency_code: 'MXN', total_amount: '1160.0000',
        amount_due: '1160.0000', book_amount_due: '1160.0000', days_overdue: 107,
      }],
      total: 6,
      totals_by_currency: [{ currency_code: 'MXN', documents: 6, amount_due: '12528.0000', book_amount_due: '12528.0000' }],
      total_book_amount_due: '12528.0000', vendor_credits: [], total_vendor_credits: '0.0000',
    });
    const { out, err } = await runCli(['report', 'aged-payable', 'show', '--entity', 'Demo', '--limit', '1']);
    expect(err).toMatch(/Total due 12528\.0000 MXN across 6 open bills\n/);
    // Pesos only: the book value would repeat the line above.
    expect(err).not.toMatch(/[Bb]ook value/);
    expect(err).toMatch(/Showing 1 of 6 rows/);
    expect(out).toMatch(/90\+/);
  });

  // MNE-001-647 (#596). MXN 2 400 and USD 1 000 at 17.50: the books hold
  // 2 400 + 17 500 = 19 900. The defect printed «Total due 3400.0000».
  const mixedReceivables = () =>
    vi.mocked(reportService.getAgedReceivables).mockResolvedValue({
      entity_id: 'ent-1',
      as_of_date: '2026-08-25',
      balance_basis: 'current',
      rows: [
        {
          customer_id: 'c1', customer_name: 'Alfa', customer_number: 'C-1',
          invoice_id: 'i1', invoice_number: 'INV-1', invoice_date: new Date(2026, 7, 1),
          due_date: new Date(2026, 7, 20), currency_code: 'MXN', total_amount: '2400.0000',
          amount_due: '2400.0000', book_amount_due: '2400.0000', days_overdue: 5,
        },
        {
          customer_id: 'c2', customer_name: 'Beta', customer_number: 'C-2',
          invoice_id: 'i2', invoice_number: 'INV-2', invoice_date: new Date(2026, 7, 1),
          due_date: new Date(2026, 7, 20), currency_code: 'USD', total_amount: '1000.0000',
          amount_due: '1000.0000', book_amount_due: '17500.0000', days_overdue: 5,
        },
      ],
      total: 2,
      totals_by_currency: [
        { currency_code: 'MXN', documents: 1, amount_due: '2400.0000', book_amount_due: '2400.0000' },
        { currency_code: 'USD', documents: 1, amount_due: '1000.0000', book_amount_due: '17500.0000' },
      ],
      total_book_amount_due: '19900.0000',
    });

  it('ageing in two currencies: a total per currency and the book value, never dollars added to pesos', async () => {
    mixedReceivables();
    const { out, err } = await runCli(['report', 'aged-receivable', 'show', '--entity', 'Demo']);
    expect(err).toMatch(/Total due 2400\.0000 MXN across 1 open invoice\n/);
    expect(err).toMatch(/Total due 1000\.0000 USD across 1 open invoice; book value 17500\.0000 MXN\n/);
    expect(err).toMatch(/Book value of the 2 open invoices: 19900\.0000 MXN\n/);
    expect(out + err).not.toContain('3400');
    // The table says which currency each amount is in.
    expect(out).toMatch(/currency_code/);
    expect(out).toMatch(/book_amount_due/);
    expect(out).toMatch(/USD\s+1,000\.00\s+1,000\.00\s+17,500\.00/);
  });

  it('ageing in two currencies: csv and json carry the currency and the book value too', async () => {
    mixedReceivables();
    const csv = await runCli(['report', 'aged-receivable', 'show', '--entity', 'Demo', '--format', 'csv']);
    expect(csv.out.split('\n')[0]).toBe(
      'customer_number,customer_name,invoice_number,invoice_date,bucket,days_overdue,due_date,' +
        'currency_code,total_amount,amount_due,book_amount_due'
    );
    expect(csv.out).toContain('USD,1000.0000,1000.0000,17500.0000');

    mixedReceivables();
    const json = await runCli(['report', 'aged-receivable', 'show', '--entity', 'Demo', '--json']);
    const rows = (JSON.parse(json.out) as { rows: Record<string, string>[] }).rows;
    expect(rows.map((r) => [r.currency_code, r.amount_due, r.book_amount_due])).toEqual([
      ['MXN', '2400.0000', '2400.0000'],
      ['USD', '1000.0000', '17500.0000'],
    ]);
  });

  it('ageing in Spanish: the same lines from the catalogue', async () => {
    setLanguage('es');
    mixedReceivables();
    const { err } = await runCli(['report', 'aged-receivable', 'show', '--entity', 'Demo']);
    expect(err).toMatch(/Total por cobrar 1000\.0000 USD en 1 factura abierta; valor en libros 17500\.0000 MXN\n/);
    expect(err).toMatch(/Valor en libros de las 2 facturas abiertas: 19900\.0000 MXN\n/);
  });

  it('an empty ageing still says the total, in the entity currency', async () => {
    vi.mocked(reportService.getAgedPayables).mockResolvedValue({
      entity_id: 'ent-1', as_of_date: '2026-08-25', balance_basis: 'current', rows: [], total: 0,
      totals_by_currency: [], total_book_amount_due: '0.0000', vendor_credits: [], total_vendor_credits: '0.0000',
    });
    const { err } = await runCli(['report', 'aged-payable', 'show', '--entity', 'Demo']);
    expect(err).toMatch(/Total due 0\.0000 MXN across 0 open bills\n/);
  });

  // MNE-001-898: a balance in the entity's favour is named beside the bills, never off their total.
  it('a vendor credit is named after the total, with the command that applies it', async () => {
    vi.mocked(reportService.getAgedPayables).mockResolvedValue({
      entity_id: 'ent-1', as_of_date: '2026-09-30', balance_basis: 'as_of_date', rows: [], total: 0,
      totals_by_currency: [], total_book_amount_due: '0.0000', total_vendor_credits: '116.0000',
      vendor_credits: [{
        vendor_id: 'v', vendor_name: 'Servicios Integrales SA', vendor_number: 'V-1', credit_number: 'VCR-2026-00001', credit_date: '2026-09-10',
        credit_note_uuid: 'u', bill_number: 'BILL-2026-00007', currency_code: 'MXN', amount: '116.0000', amount_left: '116.0000',
      }],
    });
    const { err } = await runCli(['report', 'aged-payable', 'show', '--entity', 'Demo', '--as-of', '2026-09-30']);
    expect(err).toMatch(/Total due 0\.0000 MXN across 0 open bills\n/);
    expect(err).toMatch(/In the entity's favour: 116\.0000 MXN with Servicios Integrales SA \(VCR-2026-00001, credit note of 2026-09-10 on paid bill BILL-2026-00007\); apply it with: mnemosine payment apply VCR-2026-00001 --bill <bill>\n/);
  });
});

// ============================================================
// WHAT THE COMMANDS REFUSE
// ============================================================

describe('the family refuses rather than guessing', () => {
  it('an income statement without a period is a usage error, not an empty range', async () => {
    const { code, err } = await runCli(['report', 'income-statement', 'show', '--entity', 'Demo']);
    expect(code).toBe(2);
    expect(err).toMatch(/An income statement covers a period/);
    expect(reportService.getIncomeStatement).not.toHaveBeenCalled();
  });

  it('--status is rejected instead of being silently ignored', async () => {
    const { code, err } = await runCli(['report', 'trial-balance', 'show', '--entity', 'Demo', '--status', 'open']);
    expect(code).toBe(2);
    expect(err).toMatch(/--status does not apply/);
  });

  it('--level must be a whole number of at least 1', async () => {
    const { code, err } = await runCli(['report', 'trial-balance', 'show', '--entity', 'Demo', '--level', '0']);
    expect(code).toBe(2);
    expect(err).toMatch(/--level must be a whole number/);
  });

  // MNE-001-649: payables read a stated cutoff as that day too, and the warning is gone from both.
  it('aged payables with a stated cutoff ask for the balances of that day, and say nothing about due dates only', async () => {
    vi.mocked(reportService.getAgedPayables).mockResolvedValue({
      entity_id: 'ent-1', as_of_date: '2020-12-31', balance_basis: 'as_of_date', rows: [], total: 0,
      totals_by_currency: [], total_book_amount_due: '0.0000', vendor_credits: [], total_vendor_credits: '0.0000',
    });
    const { err } = await runCli([
      'report', 'aged-payable', 'show', '--entity', 'Demo', '--as-of', '2020-12-31',
    ]);
    expect(vi.mocked(reportService.getAgedPayables).mock.calls.at(-1)![1]).toMatchObject({
      asOfDate: '2020-12-31', reconstruct: true,
    });
    expect(err).not.toMatch(/ages the due dates only|not the balances as they stood/);

    await runCli(['report', 'aged-payable', 'show', '--entity', 'Demo']);
    expect(vi.mocked(reportService.getAgedPayables).mock.calls.at(-1)![1].reconstruct).toBe(false);
  });

  it('aged receivables with a stated cutoff ask for the balances of that day, and the warning is gone', async () => {
    vi.mocked(reportService.getAgedReceivables).mockResolvedValue({
      entity_id: 'ent-1', as_of_date: '2020-12-31', balance_basis: 'as_of_date', rows: [], total: 0,
      totals_by_currency: [], total_book_amount_due: '0.0000',
    });
    const { err } = await runCli([
      'report', 'aged-receivable', 'show', '--entity', 'Demo', '--as-of', '2020-12-31',
    ]);
    expect(vi.mocked(reportService.getAgedReceivables).mock.calls.at(-1)![1]).toMatchObject({
      asOfDate: '2020-12-31', reconstruct: true,
    });
    expect(err).not.toMatch(/ages the due dates only/);

    await runCli(['report', 'aged-receivable', 'show', '--entity', 'Demo']);
    expect(vi.mocked(reportService.getAgedReceivables).mock.calls.at(-1)![1].reconstruct).toBe(false);
  });
});

describe('period selection', () => {
  it('a matched fiscal period is passed by id, which is the strict reading', async () => {
    vi.mocked(reportService.resolvePeriodRange).mockResolvedValue({
      start_date: '2026-08-01', end_date: '2026-08-31',
      period_name: 'August 2026', fiscal_period_id: 'fp-8', matched_fiscal_period: true,
    });
    vi.mocked(reportService.getTrialBalance).mockResolvedValue({
      entity_id: 'ent-1', rows: [], total: 0,
      totals: { total_debits: '0.0000', total_credits: '0.0000', is_balanced: true },
    });
    const { err } = await runCli([
      'report', 'trial-balance', 'show', '--entity', 'Demo', '--period', 'August 2026',
    ]);
    const passed = vi.mocked(reportService.getTrialBalance).mock.calls[0][1]!;
    expect(passed.fiscalPeriodId).toBe('fp-8');
    expect(passed.sinceDate).toBeUndefined();
    expect(err).not.toMatch(/matched no single fiscal period/);
  });

  it('a calendar fallback is used but ANNOUNCED, so nobody mistakes it for the period', async () => {
    vi.mocked(reportService.resolvePeriodRange).mockResolvedValue({
      start_date: '2026-01-01', end_date: '2026-12-31',
      period_name: 'FY2026', matched_fiscal_period: false,
    });
    vi.mocked(reportService.getTrialBalance).mockResolvedValue({
      entity_id: 'ent-1', rows: [], total: 0,
      totals: { total_debits: '0.0000', total_credits: '0.0000', is_balanced: true },
    });
    const { err } = await runCli([
      'report', 'trial-balance', 'show', '--entity', 'Demo', '--period', 'FY2026',
    ]);
    expect(err).toMatch(/matched no single fiscal period; using the calendar range 2026-01-01 → 2026-12-31/);
    const passed = vi.mocked(reportService.getTrialBalance).mock.calls[0][1]!;
    expect(passed.sinceDate).toBe('2026-01-01');
    expect(passed.untilDate).toBe('2026-12-31');
    expect(passed.fiscalPeriodId).toBeUndefined();
  });
});

describe('bucketOf', () => {
  it('buckets by the ageing of the due date', () => {
    expect(bucketOf(-20)).toBe('current');
    expect(bucketOf(0)).toBe('current');
    expect(bucketOf(1)).toBe('1-30');
    expect(bucketOf(30)).toBe('1-30');
    expect(bucketOf(31)).toBe('31-60');
    expect(bucketOf(90)).toBe('61-90');
    expect(bucketOf(91)).toBe('90+');
  });
});

// ============================================================
// I11 · THE LABEL IS RENDERED AT THE EDGE, AND ONLY FOR A PERSON
//
// Every expected string below is typed out by hand. Calling the same labeller
// the code under test calls would compare a piece against itself and pass with
// the catalog deleted; the point of these cases is the CONTENT of the catalog
// reaching the surface, so the content is repeated here.
// ============================================================

/** A sink that answers `palette()` like a pipe and keeps what was written. */
function sink(): { stream: NodeJS.WriteStream; text: () => string } {
  let text = '';
  const stream = {
    isTTY: false,
    write(chunk: unknown): boolean { text += String(chunk); return true; },
  } as unknown as NodeJS.WriteStream;
  return { stream, text: () => text };
}

/**
 * The rows a balance sheet pushes, with the keys the command now puts in
 * `section` and `category`. Frozen here so every rendering below is
 * demonstrably the SAME row set: one fixture, six outputs, and only the two
 * human ones may move with the language.
 *
 * THE THREE SHAPES ARE ALL HERE ON PURPOSE. A fixture of `account` lines alone
 * cannot catch the defect this hook exists to prevent, because an account line
 * has no prose to leak — its `name` is the account's own name and is the same
 * in every language. The prose lives on the lines that have none of their own:
 * a `subtotal`, a section `total`, and the grand total whose `section` is
 * empty. Those three store `name: ''` and get their sentence composed at print
 * time; a fixture without them measures the easy half.
 */
const KEYED_ROWS: Row[] = [
  { section: 'assets', category: 'current_assets', code: '1110', name: 'Caja', amount: '1000.0000', line: 'account' },
  { section: 'assets', category: 'current_assets', code: '', name: '', amount: '1000.0000', line: 'subtotal' },
  { section: 'assets', category: 'non_current_assets', code: '1500', name: 'Equipo', amount: '2000.0000', line: 'account' },
  { section: 'assets', category: 'non_current_assets', code: '', name: '', amount: '2000.0000', line: 'subtotal' },
  { section: 'assets', category: '', code: '', name: '', amount: '3000.0000', line: 'total' },
  { section: 'equity', category: 'equity', code: '3000', name: 'Capital social', amount: '2500.0000', line: 'account' },
  { section: 'equity', category: 'ori', code: '3600', name: 'ORI', amount: '500.0000', line: 'account' },
  { section: 'equity', category: '', code: '', name: '', amount: '3000.0000', line: 'total' },
  { section: '', category: '', code: '', name: '', amount: '3000.0000', line: 'total' },
];

/**
 * A `name` labeller of the shape the balance sheet hands the kernel, written
 * out here instead of imported from `report-command.ts`.
 *
 * What this half of the file measures is the KERNEL's contract — which
 * formats call the hook and which must never call it — and it has to keep
 * measuring exactly that if the command's own composer is rewritten or moved.
 * The command's real composer is exercised through the CLI further down, where
 * the expected sentences are typed out by hand.
 *
 * It reads `line`, `category` and `section` off the row, which is the point of
 * the hook taking the row: a subtotal has no prose of its own to be handed.
 */
function composedName(value: string, row: Row): string {
  // `Row` is `Record<string, unknown>`, so the key is narrowed rather than
  // stringified: `String(someObject)` would hand the catalog «[object Object]»
  // and it would dutifully fall back to printing that at a reader.
  const keyAt = (column: string): string =>
    typeof row[column] === 'string' ? (row[column] as string) : '';

  if (row.line === 'subtotal') {
    return t('report.total_of', { name: reportCategoryLabel(keyAt('category')) });
  }
  if (row.line === 'total') {
    return keyAt('section') === ''
      ? t('report.total_liabilities_and_equity')
      : t('report.total_of', { name: reportSectionLabel(keyAt('section')) });
  }
  return value;
}

function renderKeyedRows(format: string, language: Language): string {
  setLanguage(language);
  const data = sink();
  const notes = sink();
  render(KEYED_ROWS, {
    format,
    idField: 'code',
    stdout: data.stream,
    stderr: notes.stream,
    labelled: {
      section: (v: string) => reportSectionLabel(v),
      category: (v: string) => reportCategoryLabel(v),
      name: composedName,
    },
  });
  return data.text();
}

describe('the same rows: the table is translated, the machine formats are not', () => {
  it('the table carries prose, and different prose in each language', () => {
    const es = renderKeyedRows('table', 'es');
    const en = renderKeyedRows('table', 'en');

    expect(es).toContain('Activo');
    expect(es).toContain('Activo circulante');
    expect(es).toContain('Activo no circulante');
    expect(es).toContain('Capital contable');
    expect(es).toContain('Capital contribuido');
    expect(es).toContain('Otros resultados integrales');

    expect(en).toContain('Assets');
    expect(en).toContain('Current assets');
    expect(en).toContain('Non-current assets');
    expect(en).toContain('Equity');
    expect(en).toContain('Contributed capital');
    expect(en).toContain('Other comprehensive income');

    // Not merely "different": the Spanish table must not be the English one.
    expect(es).not.toBe(en);
    expect(es).not.toContain('Current assets');
    expect(en).not.toContain('Activo circulante');

    // And no reader is shown an identifier. `\b` is not enough on its own —
    // `current_assets` contains `assets` — so each key is checked whole.
    for (const table of [es, en]) {
      expect(table).not.toMatch(/(^|\s)current_assets(\s|$)/m);
      expect(table).not.toMatch(/(^|\s)non_current_assets(\s|$)/m);
      expect(table).not.toMatch(/(^|\s)ori(\s|$)/m);
    }
  });

  it('the table composes the sentence the row does not store', () => {
    // The row went in with `name: ''`; the reader gets a whole phrase, and the
    // grand total gets its own sentence rather than «Total de » with nothing
    // after it — which is what a composer missing the empty-section branch
    // would print.
    const es = renderKeyedRows('table', 'es');
    expect(es).toContain('Total de Activo circulante');
    expect(es).toContain('Total de Activo no circulante');
    expect(es).toContain('Total de Activo');
    expect(es).toContain('Total de Capital contable');
    expect(es).toContain('Suma del pasivo y el capital contable');
    expect(es).not.toMatch(/Total de\s+3,000\.00/);

    const en = renderKeyedRows('table', 'en');
    expect(en).toContain('Total Current assets');
    expect(en).toContain('Total Assets');
    expect(en).toContain('Total liabilities and equity');
    expect(en).not.toMatch(/Total\s+3,000\.00/);
  });

  it('markdown is labelled too — it is the deliverable, not a machine format', () => {
    // `--format md -o` is what the wiki teaches as the monthly hand-off, and it
    // went a whole commit printing `assets` at a reader because only the
    // aligned table had a case. Every expected row is typed out whole.
    const es = renderKeyedRows('md', 'es');
    const en = renderKeyedRows('md', 'en');

    expect(es).toContain('| Activo | Activo circulante | 1110 | Caja | 1000.0000 | account |');
    expect(es).toContain('| Activo | Activo circulante |  | Total de Activo circulante | 1000.0000 | subtotal |');
    expect(es).toContain('| Activo |  |  | Total de Activo | 3000.0000 | total |');
    expect(es).toContain('| Capital contable | Otros resultados integrales | 3600 | ORI | 500.0000 | account |');
    expect(es).toContain('|  |  |  | Suma del pasivo y el capital contable | 3000.0000 | total |');

    expect(en).toContain('| Assets | Current assets | 1110 | Caja | 1000.0000 | account |');
    expect(en).toContain('| Assets | Current assets |  | Total Current assets | 1000.0000 | subtotal |');
    expect(en).toContain('| Assets |  |  | Total Assets | 3000.0000 | total |');
    expect(en).toContain('|  |  |  | Total liabilities and equity | 3000.0000 | total |');

    expect(es).not.toBe(en);
    // And no identifier reaches the page in either language.
    for (const markdown of [es, en]) {
      expect(markdown).not.toContain('current_assets');
      expect(markdown).not.toContain('non_current_assets');
      expect(markdown).not.toContain('| ori |');
    }
    // And it is not the machine branch wearing pipes: markdown labels, csv
    // does not, from the very same fixture.
    const csv = renderKeyedRows('csv', 'es');
    expect(es).not.toBe(csv);
    expect(csv).not.toContain('Activo circulante');
    expect(es).not.toContain('assets,current_assets');
  });

  it('csv, tsv, ndjson and json are byte for byte the same in both languages', () => {
    // The identity that a script depends on, measured over the rows that
    // actually carry composed prose: without the subtotal and total lines in
    // the fixture this passes with the sentence stored back inside `name`,
    // which is exactly the regression it is here to catch.
    for (const format of ['csv', 'tsv', 'ndjson', 'json']) {
      const es = renderKeyedRows(format, 'es');
      const en = renderKeyedRows(format, 'en');

      expect(es, `${format} moved with the reader's language`).toBe(en);
      // …and not by being empty of the rows in question.
      expect(es, `${format} lost the subtotal lines`).toContain('subtotal');
      // Neither catalog leaked in. Every one of these is prose that the two
      // human branches DO print for this same fixture.
      for (const prose of [
        'Total',
        'Activo',
        'Assets',
        'Current assets',
        'Otros resultados integrales',
        'Other comprehensive income',
        'Suma del pasivo',
      ]) {
        expect(es, `${format} carries the label "${prose}"`).not.toContain(prose);
      }
    }
  });

  it('csv keeps the keys, and a subtotal keeps the empty name it was stored with', () => {
    const csv = renderKeyedRows('csv', 'es');
    expect(csv).toContain('assets,current_assets,1110,Caja,1000.0000,account');
    expect(csv).toContain('equity,ori,3600,ORI,500.0000,account');
    // The three lines that have no prose of their own: two empty cells where
    // the code and the name would be, and the grand total with no section.
    expect(csv).toContain('assets,current_assets,,,1000.0000,subtotal');
    expect(csv).toContain('assets,,,,3000.0000,total');
    expect(csv).toContain(',,,,3000.0000,total');
  });

  it('json keeps the keys, and every composed line comes back with an empty name', () => {
    const es = renderKeyedRows('json', 'es');
    const payload = JSON.parse(es) as {
      rows: { section: string; category: string; name: string; line: string }[];
    };
    expect(payload.rows.map((r) => r.section)).toEqual([
      'assets', 'assets', 'assets', 'assets', 'assets', 'equity', 'equity', 'equity', '',
    ]);
    expect(payload.rows.map((r) => r.category)).toEqual([
      'current_assets', 'current_assets', 'non_current_assets', 'non_current_assets', '',
      'equity', 'ori', '', '',
    ]);
    // Five rows have no name stored; the ones that do are account names, which
    // are the entity's own prose and belong in the machine format.
    expect(payload.rows.filter((r) => r.line !== 'account').map((r) => r.name))
      .toEqual(['', '', '', '', '']);
    expect(payload.rows.filter((r) => r.line === 'account').map((r) => r.name))
      .toEqual(['Caja', 'Equipo', 'Capital social', 'ORI']);
  });

  it('the hook only fires on the columns it was given, and never on an empty cell', () => {
    // A section TOTAL row carries no category. `assets` is also a valid
    // `report.category.*`-shaped string in nobody's catalog, but the empty
    // string is: an unguarded labeller would print the fallback — the empty
    // string — either way, so what this pins is the column boundary. `name`
    // holds an account's own name and must survive untouched even when it
    // happens to read like a key.
    setLanguage('es');
    const data = sink();
    render(
      [{ section: 'assets', category: '', code: '', name: 'current_assets', amount: '3000.0000', line: 'total' }],
      {
        format: 'table',
        stdout: data.stream,
        stderr: sink().stream,
        labelled: { section: (v: string) => reportSectionLabel(v), category: (v: string) => reportCategoryLabel(v) },
      }
    );
    const table = data.text();
    expect(table).toContain('Activo');
    // The `name` column was not in `labelled`, so its value is printed raw.
    expect(table).toContain('current_assets');
    // …and the empty category stayed empty rather than becoming a label.
    expect(table).not.toContain('Activo circulante');
  });
});

// ---- the same thing, through the command the user actually types ----

/** A balanced statement with one account under each of four categories. */
function mockBalanceSheet(): void {
  vi.mocked(reportService.getBalanceSheet).mockResolvedValue({
    entity_id: 'ent-1',
    as_of_date: '2026-08-31',
    assets: {
      key: 'assets', name: 'Assets', total: '1000.0000',
      subsections: [{
        key: 'current_assets', name: 'Current Assets', total: '1000.0000',
        accounts: [{ id: 'a', code: '1110', name: 'Caja', balance: '1000.0000' }],
      }],
    },
    liabilities: {
      key: 'liabilities', name: 'Liabilities', total: '400.0000',
      subsections: [{
        key: 'current_liabilities', name: 'Current Liabilities', total: '400.0000',
        accounts: [{ id: 'b', code: '2110', name: 'Proveedores', balance: '400.0000' }],
      }],
    },
    equity: {
      key: 'equity', name: 'Equity', total: '600.0000',
      subsections: [
        {
          key: 'equity', name: 'Equity', total: '300.0000',
          accounts: [{ id: 'c', code: '3000', name: 'Capital social', balance: '300.0000' }],
        },
        {
          key: 'earned_capital', name: 'Earned Capital', total: '200.0000',
          accounts: [{ id: 'e', code: '3200', name: 'Resultado de Ejercicios Anteriores', balance: '200.0000' }],
        },
        {
          key: 'ori', name: 'Ori', total: '100.0000',
          accounts: [{ id: 'd', code: '3600', name: 'Otros Resultados Integrales', balance: '100.0000' }],
        },
      ],
    },
    // Reserves and results 200.00 + ORI 100.00 (NIF C-11), MNE-001-652.
    earned_capital: { key: 'earned_capital', total: '300.0000', subsections: ['earned_capital', 'ori'] },
    total_liabilities_and_equity: '1000.0000',
    out_of_balance: '0.0000',
    is_balanced: true,
  });
}

// ============================================================
// THE LABELS A PERSON READS (MNE-001-126 · #327)
// ============================================================

describe('report labels: no column or line says what it is not', () => {
  function mockRangedTrialBalance(): void {
    vi.mocked(reportService.getTrialBalance).mockResolvedValue({
      entity_id: 'ent-1',
      rows: [{
        account_id: 'a', account_code: '1110', account_name: 'Caja', account_type: 'asset',
        debit_total: '300.0000', credit_total: '100.0000', ending_balance: '200.0000',
        beginning_balance: '1000.0000', final_balance: '1200.0000',
      }],
      total: 1,
      totals: { total_debits: '300.0000', total_credits: '100.0000', is_balanced: true },
      inicial: {
        criterio: 'derivar_del_mayor', origen: 'mayor', desde: '2026-08-01', firme: true,
        periodo_anterior: null, descuadres: [], note: 'Opening balance derived from the ledger.',
      },
    });
  }

  it('a ranged trial balance names its movement net_change, never ending_balance', async () => {
    mockRangedTrialBalance();
    const { code, out } = await runCli(['report', 'trial-balance', 'show', '--entity', 'Demo', '--format', 'csv']);
    expect(code).toBe(0);
    // Debe − Haber is 200, the ending balance is 1 200: the column that holds
    // 200 cannot be called ending_balance next to the one that holds 1 200.
    expect(out.split('\n')[0]).toBe(
      'account_code,account_name,account_type,beginning_balance,debit_total,credit_total,net_change,final_balance'
    );
    expect(out).toContain('200.0000,1200.0000');
  });

  it('a ranged trial balance in json carries no ending_balance key', async () => {
    mockRangedTrialBalance();
    const { out } = await runCli(['report', 'trial-balance', 'show', '--entity', 'Demo', '--json']);
    const row = (JSON.parse(out) as { rows: Record<string, string>[] }).rows[0];
    expect(row).not.toHaveProperty('ending_balance');
    expect(row.net_change).toBe('200.0000');
    expect(row.final_balance).toBe('1200.0000');
  });

  it('a cumulative trial balance keeps ending_balance, which there IS the ending balance', async () => {
    vi.mocked(reportService.getTrialBalance).mockResolvedValue({
      entity_id: 'ent-1',
      rows: [{
        account_id: 'a', account_code: '1110', account_name: 'Caja', account_type: 'asset',
        debit_total: '1300.0000', credit_total: '100.0000', ending_balance: '1200.0000',
      }],
      total: 1,
      totals: { total_debits: '1300.0000', total_credits: '100.0000', is_balanced: true },
    });
    const { out } = await runCli(['report', 'trial-balance', 'show', '--entity', 'Demo', '--json']);
    const row = (JSON.parse(out) as { rows: Record<string, string>[] }).rows[0];
    expect(row.ending_balance).toBe('1200.0000');
    expect(row).not.toHaveProperty('net_change');
  });

  function mockBalanceSheetWithResult(): void {
    vi.mocked(reportService.getBalanceSheet).mockResolvedValue({
      entity_id: 'ent-1',
      as_of_date: '2026-08-31',
      assets: {
        key: 'assets', name: 'Assets', total: '800.0000',
        subsections: [{
          key: 'current_assets', name: 'Current Assets', total: '800.0000',
          accounts: [{ id: 'a', code: '1110', name: 'Caja', balance: '800.0000' }],
        }],
      },
      liabilities: { key: 'liabilities', name: 'Liabilities', total: '0.0000', subsections: [] },
      equity: {
        key: 'equity', name: 'Equity', total: '800.0000',
        subsections: [
          {
            key: 'equity', name: 'Equity', total: '500.0000',
            accounts: [{ id: 'c', code: '3000', name: 'Capital social', balance: '500.0000' }],
          },
          { key: 'result_of_the_period', name: 'Result Of The Period', total: '300.0000', accounts: [] },
        ],
      },
      earned_capital: { key: 'earned_capital', total: '300.0000', subsections: ['result_of_the_period'] },
      total_liabilities_and_equity: '800.0000',
      out_of_balance: '0.0000',
      is_balanced: true,
    });
  }

  it.each([
    ['es', 'Total de Utilidad (pérdida) del ejercicio'],
    ['en', 'Total Profit (loss) for the period'],
  ] as const)('the balance sheet in %s names the result of the period', async (language, line) => {
    mockBalanceSheetWithResult();
    setLanguage(language);
    const { code, out } = await runCli(['report', 'balance-sheet', 'show', '--entity', 'Demo']);
    expect(code).toBe(0);
    expect(out).toContain(line);
    expect(out).not.toContain('result_of_the_period');
  });

  it('the balance sheet csv keeps result_of_the_period as the key it is', async () => {
    mockBalanceSheetWithResult();
    setLanguage('es');
    const { out } = await runCli(['report', 'balance-sheet', 'show', '--entity', 'Demo', '--format', 'csv']);
    expect(out).toContain('equity,result_of_the_period,,,300.0000,subtotal');
  });
});

describe('report balance-sheet show: what a person reads, and what a script reads', () => {
  it('in Spanish the table and the footing are Spanish', async () => {
    mockBalanceSheet();
    setLanguage('es');
    const { code, out, err } = await runCli(['report', 'balance-sheet', 'show', '--entity', 'Demo']);
    expect(code).toBe(0);

    expect(out).toContain('Activo circulante');
    expect(out).toContain('Pasivo a corto plazo');
    expect(out).toContain('Capital contribuido');
    expect(out).toContain('Otros resultados integrales');
    expect(out).toContain('Total de Activo circulante');
    expect(out).toContain('Total de Activo');
    expect(out).toContain('Suma del pasivo y el capital contable');
    // The prettifier's two non-words are gone from the surface.
    expect(out).not.toMatch(/(^|\s)Ori(\s|$)/m);
    expect(out).not.toContain('Current Assets');

    expect(err).toContain('Activo 1000.0000 = Pasivo + Capital 1000.0000');
  });

  it('in English the table and the footing are English', async () => {
    mockBalanceSheet();
    setLanguage('en');
    const { code, out, err } = await runCli(['report', 'balance-sheet', 'show', '--entity', 'Demo']);
    expect(code).toBe(0);

    expect(out).toContain('Current assets');
    expect(out).toContain('Current liabilities');
    expect(out).toContain('Contributed capital');
    expect(out).toContain('Other comprehensive income');
    expect(out).toContain('Total Current assets');
    expect(out).toContain('Total liabilities and equity');
    expect(out).not.toMatch(/(^|\s)Ori(\s|$)/m);
    expect(out).not.toContain('Activo circulante');

    expect(err).toContain('Assets 1000.0000 = Liabilities + Equity 1000.0000');
  });

  /**
   * The csv this statement produces, EVERY column of it, written out by hand.
   *
   * Not just the identity columns: the defect that got here was in `name`, the
   * column an earlier version of this case deliberately skipped because the
   * command was composing «Total de Activo circulante» into the row and the
   * csv therefore changed with the reader. Asserting the whole file is what
   * would have caught it.
   */
  const BALANCE_SHEET_CSV = [
    'section,category,code,name,amount,line',
    'assets,current_assets,1110,Caja,1000.0000,account',
    'assets,current_assets,,,1000.0000,subtotal',
    'assets,,,,1000.0000,total',
    'liabilities,current_liabilities,2110,Proveedores,400.0000,account',
    'liabilities,current_liabilities,,,400.0000,subtotal',
    'liabilities,,,,400.0000,total',
    'equity,equity,3000,Capital social,300.0000,account',
    'equity,equity,,,300.0000,subtotal',
    'equity,earned_capital,3200,Resultado de Ejercicios Anteriores,200.0000,account',
    'equity,earned_capital,,,200.0000,subtotal',
    'equity,ori,3600,Otros Resultados Integrales,100.0000,account',
    'equity,ori,,,100.0000,subtotal',
    'equity,earned_capital,,,300.0000,group',
    'equity,,,,600.0000,total',
    ',,,,1000.0000,total',
    '',
  ].join('\n');

  async function statement(format: string, language: Language): Promise<string> {
    mockBalanceSheet();
    setLanguage(language);
    const { out } = await runCli([
      'report', 'balance-sheet', 'show', '--entity', 'Demo', '--format', format,
    ]);
    return out;
  }

  it('csv: the WHOLE file is the same bytes in both languages, subtotals included', async () => {
    const es = await statement('csv', 'es');
    const en = await statement('csv', 'en');

    expect(es).toBe(en);
    expect(es).toBe(BALANCE_SHEET_CSV);
    // Said once more from the other side: the sentences the table prints for
    // these same rows are nowhere in the file.
    for (const prose of [
      'Total de Activo circulante',
      'Total Current assets',
      'Suma del pasivo y el capital contable',
      'Total liabilities and equity',
    ]) {
      expect(es, `the csv carries "${prose}"`).not.toContain(prose);
    }
  });

  it('tsv and ndjson move with nobody either', async () => {
    for (const format of ['tsv', 'ndjson']) {
      const es = await statement(format, 'es');
      const en = await statement(format, 'en');
      expect(es, `${format} moved with the reader's language`).toBe(en);
      expect(es, `${format} lost its subtotal lines`).toContain('subtotal');
      expect(es, `${format} carries prose`).not.toContain('Total');
    }
  });

  it('json: the section and category of every row stay lowercase keys in both languages', async () => {
    mockBalanceSheet();

    const sections = async (language: Language): Promise<string[]> => {
      setLanguage(language);
      const { out } = await runCli(['report', 'balance-sheet', 'show', '--entity', 'Demo', '--json']);
      const payload = JSON.parse(out) as { rows: { section: string; category: string }[] };
      return payload.rows.map((r) => `${r.section}|${r.category}`);
    };

    const es = await sections('es');
    const en = await sections('en');
    expect(es).toEqual(en);
    expect(es).toContain('assets|current_assets');
    expect(es).toContain('equity|ori');
    for (const pair of es) {
      expect(pair, 'an identity column came back as prose').toBe(pair.toLowerCase());
    }
  });

  // ---- `--format md -o`: the file the wiki teaches as the monthly hand-off --

  /**
   * The Spanish markdown, row by row, typed out.
   *
   * Markdown is the one deliverable a person opens without a terminal, and it
   * spent a commit printing `assets` and `current_assets` at accountants
   * because only the aligned table had the hook wired. Asserting the whole
   * document rather than a phrase of it is what pins every cell: the two
   * identity columns, the composed subtotal, the section total, and the grand
   * total that has a sentence of its own.
   */
  const BALANCE_SHEET_MD_ES = [
    '| section | category | code | name | amount | line |',
    '|---|---|---|---|---|---|',
    '| Activo | Activo circulante | 1110 | Caja | 1000.0000 | account |',
    '| Activo | Activo circulante |  | Total de Activo circulante | 1000.0000 | subtotal |',
    '| Activo |  |  | Total de Activo | 1000.0000 | total |',
    '| Pasivo | Pasivo a corto plazo | 2110 | Proveedores | 400.0000 | account |',
    '| Pasivo | Pasivo a corto plazo |  | Total de Pasivo a corto plazo | 400.0000 | subtotal |',
    '| Pasivo |  |  | Total de Pasivo | 400.0000 | total |',
    '| Capital contable | Capital contribuido | 3000 | Capital social | 300.0000 | account |',
    '| Capital contable | Capital contribuido |  | Total de Capital contribuido | 300.0000 | subtotal |',
    '| Capital contable | Reservas y resultados acumulados | 3200 | Resultado de Ejercicios Anteriores | 200.0000 | account |',
    '| Capital contable | Reservas y resultados acumulados |  | Total de Reservas y resultados acumulados | 200.0000 | subtotal |',
    '| Capital contable | Otros resultados integrales | 3600 | Otros Resultados Integrales | 100.0000 | account |',
    '| Capital contable | Otros resultados integrales |  | Total de Otros resultados integrales | 100.0000 | subtotal |',
    '| Capital contable | Capital ganado |  | Total de Capital ganado | 300.0000 | group |',
    '| Capital contable |  |  | Total de Capital contable | 600.0000 | total |',
    '|  |  |  | Suma del pasivo y el capital contable | 1000.0000 | total |',
    '',
  ].join('\n');

  /** The same document in English, also typed out rather than derived. */
  const BALANCE_SHEET_MD_EN = [
    '| section | category | code | name | amount | line |',
    '|---|---|---|---|---|---|',
    '| Assets | Current assets | 1110 | Caja | 1000.0000 | account |',
    '| Assets | Current assets |  | Total Current assets | 1000.0000 | subtotal |',
    '| Assets |  |  | Total Assets | 1000.0000 | total |',
    '| Liabilities | Current liabilities | 2110 | Proveedores | 400.0000 | account |',
    '| Liabilities | Current liabilities |  | Total Current liabilities | 400.0000 | subtotal |',
    '| Liabilities |  |  | Total Liabilities | 400.0000 | total |',
    '| Equity | Contributed capital | 3000 | Capital social | 300.0000 | account |',
    '| Equity | Contributed capital |  | Total Contributed capital | 300.0000 | subtotal |',
    '| Equity | Reserves and retained earnings | 3200 | Resultado de Ejercicios Anteriores | 200.0000 | account |',
    '| Equity | Reserves and retained earnings |  | Total Reserves and retained earnings | 200.0000 | subtotal |',
    '| Equity | Other comprehensive income | 3600 | Otros Resultados Integrales | 100.0000 | account |',
    '| Equity | Other comprehensive income |  | Total Other comprehensive income | 100.0000 | subtotal |',
    '| Equity | Earned capital |  | Total Earned capital | 300.0000 | group |',
    '| Equity |  |  | Total Equity | 600.0000 | total |',
    '|  |  |  | Total liabilities and equity | 1000.0000 | total |',
    '',
  ].join('\n');

  it('md: the monthly deliverable is labelled and composed in Spanish', async () => {
    expect(await statement('md', 'es')).toBe(BALANCE_SHEET_MD_ES);
  });

  it('md: the monthly deliverable is labelled and composed in English', async () => {
    expect(await statement('md', 'en')).toBe(BALANCE_SHEET_MD_EN);
  });

  it('md is a HUMAN format: it differs by language, and it is not the csv', async () => {
    const md = await statement('md', 'es');
    const csv = await statement('csv', 'es');

    // The two branches that must NOT agree, from identical rows.
    expect(md).not.toBe(await statement('md', 'en'));
    expect(md).not.toBe(csv);
    // …and they disagree about the right thing: md has the labels, csv the keys.
    expect(md).toContain('Total de Activo circulante');
    expect(csv).not.toContain('Total de Activo circulante');
    expect(csv).toContain('assets,current_assets');
    expect(md).not.toContain('current_assets');
    expect(md).not.toContain('| ori |');
    expect(md).not.toContain('| assets |');
  });

  // ---- the row stores identity; the sentence is composed at print time ----

  it('a subtotal row stores no prose, and the reader still gets the whole sentence', async () => {
    mockBalanceSheet();
    setLanguage('es');

    const { out: machine } = await runCli([
      'report', 'balance-sheet', 'show', '--entity', 'Demo', '--json',
    ]);
    const payload = JSON.parse(machine) as {
      rows: { section: string; category: string; code: string; name: string; amount: string; line: string }[];
    };

    const subtotals = payload.rows.filter((r) => r.line === 'subtotal');
    expect(subtotals).toHaveLength(5);
    for (const row of subtotals) {
      expect(row.name, `the subtotal of ${row.category} stored prose`).toBe('');
    }
    // The section totals too, and the grand total, which is the last row and is
    // written out whole: no section, no category, no code, no name.
    expect(payload.rows.filter((r) => r.line === 'total').map((r) => r.name)).toEqual(['', '', '', '']);
    // And the earned-capital line (MNE-001-652): its key, its amount, no prose.
    expect(payload.rows.filter((r) => r.line === 'group')).toEqual([
      { section: 'equity', category: 'earned_capital', code: '', name: '', amount: '300.0000', line: 'group' },
    ]);
    expect(payload.rows.at(-1)).toEqual({
      section: '', category: '', code: '', name: '', amount: '1000.0000', line: 'total',
    });

    // Same command, same rows, human format: the sentence appears.
    const { out: human } = await runCli(['report', 'balance-sheet', 'show', '--entity', 'Demo']);
    expect(human).toContain('Total de Activo circulante');
    expect(human).toContain('Total de Pasivo a corto plazo');
    expect(human).toContain('Total de Otros resultados integrales');
    expect(human).toContain('Total de Capital ganado');
  });

  it('the grand total says its own sentence, not «Total de » with nothing after it', async () => {
    // `section: ''`, `line: 'total'` is the row the accounting identity foots
    // on. A composer that only knew `t('report.total_of', …)` would label it
    // with an empty name and print «Total de » at the reader.
    const es = await statement('table', 'es');
    expect(es).toContain('Suma del pasivo y el capital contable');
    expect(es).not.toMatch(/Total de\s+1,000\.00/);
    expect(es).not.toContain('Total de Suma');

    const en = await statement('table', 'en');
    expect(en).toContain('Total liabilities and equity');
    expect(en).not.toMatch(/Total\s+1,000\.00/);
  });
});

describe('report income-statement show: the sections and the result, in both languages', () => {
  function mockIncomeStatement(): void {
    vi.mocked(reportService.getIncomeStatement).mockResolvedValue({
      entity_id: 'ent-1',
      start_date: '2026-08-01',
      end_date: '2026-08-31',
      revenue: {
        key: 'revenue', name: 'Revenue', total: '5000.0000',
        accounts: [{ id: 'r', code: '4100', name: 'Ventas', amount: '5000.0000' }],
      },
      expenses: {
        key: 'expenses', name: 'Expenses', total: '3000.0000',
        accounts: [{ id: 'e', code: '5100', name: 'Sueldos', amount: '3000.0000' }],
      },
      net_income: '2000.0000',
      presentation: presentedBy('5000.0000', '3000.0000'),
    });
  }

  const argv = [
    'report', 'income-statement', 'show', '--entity', 'Demo',
    '--since', '2026-08-01', '--until', '2026-08-31',
  ];

  it('Spanish', async () => {
    mockIncomeStatement();
    setLanguage('es');
    const { code, out, err } = await runCli(argv);
    expect(code).toBe(0);
    expect(out).toContain('Ingresos');
    expect(out).toContain('Gastos de operación');
    expect(out).toContain('Total de Ingresos');
    expect(out).toContain('Total de Gastos de operación');
    expect(out).toContain('Utilidad (pérdida) de operación');
    expect(out).toContain('Utilidad neta');
    expect(out).not.toContain('Net income');
    expect(err).toContain('Costos y gastos por función (income_statement_classification = by_function).');
    expect(err).toContain('Ingresos 5000.0000   Gastos 3000.0000   Utilidad neta 2000.0000');
  });

  it('English', async () => {
    mockIncomeStatement();
    setLanguage('en');
    const { code, out, err } = await runCli(argv);
    expect(code).toBe(0);
    expect(out).toContain('Total Revenue');
    expect(out).toContain('Total Operating expenses');
    expect(out).toContain('Gross profit (loss)');
    expect(out).toContain('Net income');
    expect(out).not.toContain('Utilidad neta');
    expect(err).toContain('Revenue 5000.0000   Expenses 3000.0000   Net income 2000.0000');
  });

  it('csv: the section column is the key, identical in both languages', async () => {
    mockIncomeStatement();

    setLanguage('es');
    const es = await runCli([...argv, '--format', 'csv']);
    setLanguage('en');
    const en = await runCli([...argv, '--format', 'csv']);

    const firstColumn = (csv: string): string[] =>
      csv.trim().split('\n').map((line) => line.split(',')[0]);

    expect(firstColumn(es.out)).toEqual(firstColumn(en.out));
    // Written out rather than derived: the section and level keys, and the
    // empty one of the net-income row. A labeller moved onto the row would
    // show up here as «Ingresos» / «Revenue» instead.
    expect(firstColumn(es.out)).toEqual([
      'section', 'revenue', 'revenue', 'gross_profit', 'operating_expenses', 'operating_expenses',
      'operating_profit', 'financing', 'profit_before_tax', '',
    ]);
  });

  it('csv: the WHOLE file is the same bytes in both languages, the bottom line included', async () => {
    mockIncomeStatement();
    setLanguage('es');
    const es = await runCli([...argv, '--format', 'csv']);
    setLanguage('en');
    const en = await runCli([...argv, '--format', 'csv']);

    expect(es.out).toBe(en.out);
    expect(es.out).toBe(
      [
        'section,code,name,amount,line',
        'revenue,4100,Ventas,5000.0000,account',
        'revenue,,,5000.0000,total',
        'gross_profit,,,5000.0000,level',
        'operating_expenses,5100,Sueldos,3000.0000,account',
        'operating_expenses,,,3000.0000,total',
        'operating_profit,,,2000.0000,level',
        'financing,,,0.0000,level',
        'profit_before_tax,,,2000.0000,level',
        ',,,2000.0000,total',
        '',
      ].join('\n')
    );
    // The bottom line is the row that used to store «Net income» in the file.
    expect(es.out).not.toContain('Net income');
    expect(es.out).not.toContain('Utilidad neta');
  });

  async function markdown(language: Language): Promise<string> {
    mockIncomeStatement();
    setLanguage(language);
    const { out } = await runCli([...argv, '--format', 'md']);
    return out;
  }

  it('md: Spanish, labelled and composed down to the bottom line', async () => {
    expect(await markdown('es')).toBe(
      [
        '| section | code | name | amount | line |',
        '|---|---|---|---|---|',
        '| Ingresos | 4100 | Ventas | 5000.0000 | account |',
        '| Ingresos |  | Total de Ingresos | 5000.0000 | total |',
        '| Utilidad (pérdida) bruta |  | Utilidad (pérdida) bruta | 5000.0000 | level |',
        '| Gastos de operación | 5100 | Sueldos | 3000.0000 | account |',
        '| Gastos de operación |  | Total de Gastos de operación | 3000.0000 | total |',
        '| Utilidad (pérdida) de operación |  | Utilidad (pérdida) de operación | 2000.0000 | level |',
        '| Resultado de financiamiento |  | Resultado de financiamiento | 0.0000 | level |',
        '| Utilidad (pérdida) antes de impuestos a la utilidad |  | Utilidad (pérdida) antes de impuestos a la utilidad | 2000.0000 | level |',
        '|  |  | Utilidad neta | 2000.0000 | total |',
        '',
      ].join('\n')
    );
  });

  it('md: English, labelled and composed down to the bottom line', async () => {
    expect(await markdown('en')).toBe(
      [
        '| section | code | name | amount | line |',
        '|---|---|---|---|---|',
        '| Revenue | 4100 | Ventas | 5000.0000 | account |',
        '| Revenue |  | Total Revenue | 5000.0000 | total |',
        '| Gross profit (loss) |  | Gross profit (loss) | 5000.0000 | level |',
        '| Operating expenses | 5100 | Sueldos | 3000.0000 | account |',
        '| Operating expenses |  | Total Operating expenses | 3000.0000 | total |',
        '| Operating profit (loss) |  | Operating profit (loss) | 2000.0000 | level |',
        '| Financing result |  | Financing result | 0.0000 | level |',
        '| Profit (loss) before income taxes |  | Profit (loss) before income taxes | 2000.0000 | level |',
        '|  |  | Net income | 2000.0000 | total |',
        '',
      ].join('\n')
    );
  });

  // MNE-001-870, part 2 · what NIF B-3 puts below the net.
  const comprehensive = (
    presentation: ComprehensiveIncome['presentation'],
    accounts: ComprehensiveIncome['other_comprehensive_income']['accounts'],
    ori: string,
    total: string
  ): ComprehensiveIncome => ({
    presentation,
    other_comprehensive_income: { key: 'other_comprehensive_income', name: 'Other comprehensive income', total: ori, accounts },
    total,
  });
  const REVALUATION = [{ id: 'o', code: '3600', name: 'Revaluación', amount: '900.0000' }];
  const tail = (md: string, rows: number): string[] => md.trim().split('\n').slice(-rows);

  it('one statement: the ORI at zero and the comprehensive income, below the net', async () => {
    vi.mocked(getComprehensiveIncome).mockResolvedValueOnce(comprehensive('single_statement', [], '0.0000', '2000.0000'));
    expect(tail(await markdown('es'), 3)).toEqual([
      '|  |  | Utilidad neta | 2000.0000 | total |',
      '| Otros resultados integrales |  | Otros resultados integrales | 0.0000 | level |',
      '| Resultado integral |  | Resultado integral | 2000.0000 | level |',
    ]);
  });

  it('two statements: a column names each one, and the second starts from the net', async () => {
    vi.mocked(getComprehensiveIncome).mockResolvedValueOnce(comprehensive('two_statements', REVALUATION, '900.0000', '2900.0000'));
    const md = await markdown('en');
    expect(md.split('\n')[0]).toBe('| statement | section | code | name | amount | line |');
    expect(tail(md, 5)).toEqual([
      '| Income statement |  |  | Net income | 2000.0000 | total |',
      '| Statement of other comprehensive income | Net income |  | Net income | 2000.0000 | level |',
      '| Statement of other comprehensive income | Other comprehensive income | 3600 | Revaluación | 900.0000 | account |',
      '| Statement of other comprehensive income | Other comprehensive income |  | Other comprehensive income | 900.0000 | level |',
      '| Statement of other comprehensive income | Comprehensive income |  | Comprehensive income | 2900.0000 | level |',
    ]);
  });

  it('two statements: the second prints for an ORI that only the compared period has', async () => {
    mockIncomeStatement();
    vi.mocked(reportService.comparedPeriodRange).mockResolvedValue({
      basis: 'prior-year', start_date: '2025-08-01', end_date: '2025-08-31', available: true,
    });
    vi.mocked(getComprehensiveIncome)
      .mockResolvedValueOnce(comprehensive('two_statements', [], '0.0000', '2000.0000'))
      .mockResolvedValueOnce(comprehensive('two_statements', REVALUATION, '900.0000', '2900.0000'));
    setLanguage('en');
    const { out, err } = await runCli([...argv, '--compare', '--format', 'csv']);
    expect(tail(out, 4)).toEqual([
      'other_comprehensive_income,net_income,,,2000.0000,level,2000.0000,0.0000',
      'other_comprehensive_income,other_comprehensive_income,3600,Revaluación,0.0000,account,900.0000,-900.0000',
      'other_comprehensive_income,other_comprehensive_income,,,0.0000,level,900.0000,-900.0000',
      'other_comprehensive_income,comprehensive_income,,,2000.0000,level,2900.0000,-900.0000',
    ]);
    expect(err).toContain('Income statement and statement of other comprehensive income');
    expect(err).not.toContain('No other comprehensive income');
  });

  it('the bottom line is «Utilidad neta», not «Total de » with nothing after it', async () => {
    // `section: ''` on the last row of an income statement means the result of
    // the period, which has a name of its own. A composer that fell through to
    // `report.total_of` would hand the reader a dangling preposition.
    const md = await markdown('es');
    expect(md).toContain('| Utilidad neta |');
    expect(md).not.toContain('| Total de  |');
    expect(md).not.toContain('|  |  | Total de ');
  });
});

// ============================================================
// NO ENGLISH LABEL COMES BACK INTO THE COMMAND
//
// Read by the SEAM (`crudoDe`), never by importing the module under judgement:
// an assertion that `import`ed report-command.ts could not tell a source that
// still holds the literal from one that does not, because what it would see is
// the evaluated module and not its text.
// ============================================================

/**
 * The source with its WHOLE-LINE comments dropped.
 *
 * `sinComentarios` is blind in a file this size and this full of backticks, so
 * the filtering happens here and stays deliberately timid: only a line that
 * BEGINS a comment is removed, which cannot eat a string literal, and is
 * enough — every anchor below is code, and the prose that mentions «net
 * income» in this file lives in comments and in `--help` examples.
 */
function sourceWithoutWholeLineComments(...relativePath: string[]): string {
  return crudoDe(...relativePath)
    .split('\n')
    .filter((line) => {
      const start = line.trimStart();
      return !(start.startsWith('//') || start.startsWith('*') || start.startsWith('/*'));
    })
    .join('\n');
}

describe('report-command.ts coins no report label of its own', () => {
  const source = (): string => sourceWithoutWholeLineComments('src/cli/report-command.ts');

  it('the three English labels that lived in its shadow are gone', () => {
    const text = source();
    // Each of these was printed at every reader in every language, and none of
    // them had a single assertion — which is why deleting them broke nothing.
    expect(text).not.toContain("'Total Liabilities and Equity'");
    expect(text).not.toContain("'Net income'");
    expect(text).not.toContain('= Liabilities + Equity');
  });

  it('no label is built by pasting the word Total onto another one', () => {
    const text = source();
    // `Total ${…}` does not survive translation: Spanish needs «Total de …».
    expect(text).not.toContain('`Total ${');
    expect(text).not.toContain('Total ' + '${section.name}');
    expect(text).not.toContain('Total ' + '${sub.name}');
  });

  it('the row carries the key and the catalog carries the prose', () => {
    const text = source();
    expect(text).toContain('section: section.key');
    expect(text).toContain('category: sub.key');
    expect(text).not.toContain('section: section.name');
    expect(text).not.toContain('category: sub.name');

    expect(text).toContain("t('report.total_of'");
    expect(text).toContain("t('report.total_liabilities_and_equity')");
    expect(text).toContain("t('report.net_income')");
    expect(text).toContain("t('report.balance_check'");
    expect(text).toContain("t('report.income_summary'");
  });

  it('both statements hand the kernel their labellers, so the table can render them', () => {
    const text = source();
    expect(text).toContain('labelled: { section: sectionOf, category: categoryOrGroupOf, name: balanceSheetName }');
    expect(text).toContain('labelled: { statement: statementOf, section: sectionOf, name: incomeStatementName }');
  });

  it('the service is not the one translating: it never reaches for the catalog', () => {
    // The invariant the edge exists to protect. A service that called
    // `getLanguage()` would answer every HTTP request in the language of the
    // PROCESS and ignore Accept-Language, which is the defect I9 just closed.
    const service = sourceWithoutWholeLineComments('src/services/reporting/report-service.ts');
    expect(service).not.toMatch(/from '\.\.\/\.\.\/i18n\//);
    expect(service).not.toContain('getLanguage(');
  });

  it('the kernel hands the labeller to BOTH human branches and to no other', () => {
    // Read by the seam for the same reason as everything above it. The two
    // calls below are the whole split: markdown was left out of it for a
    // commit, and `--format md` — the hand-off the wiki teaches — printed
    // `assets` where the aligned table printed «Activo».
    const kernel = sourceWithoutWholeLineComments('src/cli/kernel/output.ts');
    expect(kernel).toContain('toTable(rows, cols, numeric, p, opts.jurisdiction, opts.labelled)');
    expect(kernel).toContain('toMarkdown(rows, cols, opts.labelled)');
    // And the machine branches compose from `rows` and `cols` alone.
    expect(kernel).toContain("toDelimited(rows, cols, format === 'csv' ? ',' : '\\t')");
    expect(kernel).not.toMatch(/toDelimited\([^)]*labelled/);
  });
});

// ============================================================
// MNE-001-872 (#1067) · THE COMPARATIVE COLUMN
// ============================================================

describe('--compare: the prior period beside every row, read by the same service', () => {
  const section = (key: string, total: string, accounts: Array<[string, string, string]>) => ({
    key, name: key, total, accounts: accounts.map(([code, name, amount]) => ({ id: code, code, name, amount })),
  });
  const statement = (start: string, end: string, sales: string, wages: string, net: string) => ({
    entity_id: 'ent-1', start_date: start, end_date: end,
    revenue: section('revenue', sales, [['4100', 'Ventas', sales]]),
    expenses: section('expenses', wages, [['5100', 'Sueldos', wages]]),
    net_income: net,
    presentation: presentedBy(sales, wages),
  });
  const argv = ['report', 'income-statement', 'show', '--entity', 'Demo', '--since', '2026-01-01', '--until', '2026-12-31'];

  it('income statement: sales 10,000.00, compared 8,000.00, change 2,000.00, in json by key', async () => {
    vi.mocked(reportService.getIncomeStatement)
      .mockResolvedValueOnce(statement('2026-01-01', '2026-12-31', '10000.0000', '3000.0000', '7000.0000'))
      .mockResolvedValueOnce(statement('2025-01-01', '2025-12-31', '8000.0000', '3000.0000', '5000.0000'));
    vi.mocked(reportService.comparedPeriodRange).mockResolvedValue({
      basis: 'prior-year', start_date: '2025-01-01', end_date: '2025-12-31', available: true,
    });
    const { code, out, err } = await runCli([...argv, '--compare', '--json']);
    expect(code).toBe(0);
    expect(vi.mocked(reportService.comparedPeriodRange)).toHaveBeenCalledWith('ent-1', 'prior-year', {
      startDate: '2026-01-01', endDate: '2026-12-31',
    });
    expect(vi.mocked(reportService.getIncomeStatement).mock.calls[1]).toEqual(['ent-1', { startDate: '2025-01-01', endDate: '2025-12-31' }]);
    const rows = (JSON.parse(out) as { rows: Array<Record<string, string>> }).rows;
    expect(rows.map((r) => [r.code, r.line, r.amount, r.prior_amount, r.change_amount])).toEqual([
      ['4100', 'account', '10000.0000', '8000.0000', '2000.0000'],
      ['', 'total', '10000.0000', '8000.0000', '2000.0000'],
      ['', 'level', '10000.0000', '8000.0000', '2000.0000'],
      ['5100', 'account', '3000.0000', '3000.0000', '0.0000'],
      ['', 'total', '3000.0000', '3000.0000', '0.0000'],
      ['', 'level', '7000.0000', '5000.0000', '2000.0000'],
      ['', 'level', '0.0000', '0.0000', '0.0000'],
      ['', 'level', '7000.0000', '5000.0000', '2000.0000'],
      ['', 'total', '7000.0000', '5000.0000', '2000.0000'],
    ]);
    expect(err).toContain('Comparative column (prior-year): 2025-01-01 → 2025-12-31');
  });

  it('balance sheet: the compared cutoff, and csv carries the two columns', async () => {
    const bs = (cash: string) => ({
      entity_id: 'ent-1', as_of_date: '2026-12-31',
      assets: { key: 'assets', name: 'Assets', total: cash, subsections: [{ key: 'current_assets', name: 'Current Assets', total: cash, accounts: [{ id: 'c', code: '1110', name: 'Caja', balance: cash }] }] },
      liabilities: { key: 'liabilities', name: 'Liabilities', total: '0.0000', subsections: [] },
      equity: { key: 'equity', name: 'Equity', total: cash, subsections: [{ key: 'equity', name: 'Equity', total: cash, accounts: [{ id: 'k', code: '3100', name: 'Capital', balance: cash }] }] },
      earned_capital: { key: 'earned_capital' as const, total: '0.0000', subsections: [] },
      total_liabilities_and_equity: cash, out_of_balance: '0.0000', is_balanced: true,
    });
    vi.mocked(reportService.getBalanceSheet).mockResolvedValueOnce(bs('10000.0000')).mockResolvedValueOnce(bs('8000.0000'));
    vi.mocked(reportService.comparedCutoff).mockResolvedValue({ basis: 'prior-period', as_of_date: '2026-11-30', available: true });
    const { code, out } = await runCli(['report', 'balance-sheet', 'show', '--entity', 'Demo', '--as-of', '2026-12-31', '--compare', 'prior-period', '--format', 'csv']);
    expect(code).toBe(0);
    expect(vi.mocked(reportService.comparedCutoff)).toHaveBeenCalledWith('ent-1', 'prior-period', '2026-12-31', undefined);
    expect(vi.mocked(reportService.getBalanceSheet).mock.calls[1]).toEqual(['ent-1', { asOfDate: '2026-11-30' }]);
    const lines = out.trim().split('\n');
    expect(lines[0]).toBe('section,category,code,name,amount,line,prior_amount,change_amount');
    expect(lines[1]).toBe('assets,current_assets,1110,Caja,10000.0000,account,8000.0000,2000.0000');
  });

  it('without a prior fiscal year the column is empty and the note says so', async () => {
    vi.mocked(reportService.getIncomeStatement).mockResolvedValueOnce(
      statement('2026-01-01', '2026-12-31', '10000.0000', '3000.0000', '7000.0000')
    );
    vi.mocked(reportService.comparedPeriodRange).mockResolvedValue({
      basis: 'prior-year', start_date: '2025-01-01', end_date: '2025-12-31', available: false,
    });
    const { code, out, err } = await runCli([...argv, '--compare', 'prior-year', '--json']);
    expect(code).toBe(0);
    expect(reportService.getIncomeStatement).toHaveBeenCalledTimes(1);
    const rows = (JSON.parse(out) as { rows: Array<Record<string, string>> }).rows;
    expect(rows.every((r) => r.prior_amount === '' && r.change_amount === '')).toBe(true);
    expect(err).toContain('no fiscal year of this entity reaches 2025-01-01 → 2025-12-31, so the column is empty');
  });

  it('an unknown basis is a usage error, before the ledger is read', async () => {
    const { code, err } = await runCli([...argv, '--compare', 'last-year']);
    expect(code).toBe(2);
    expect(err).toContain('prior-year or prior-period; got "last-year"');
    expect(reportService.getIncomeStatement).not.toHaveBeenCalled();
  });
});
