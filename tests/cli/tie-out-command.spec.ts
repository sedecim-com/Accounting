import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

// MNE-001-874 (#1067). The surface of `tie-out check --scope statements`,
// without a database: names, risk, the rows, the exit codes, and that a scope
// nobody built is refused by name before anything is read.
vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: vi.fn(),
  resolveEntity: vi.fn(async () => ({
    entityId: 'ent-1', entityName: 'Demo Corp MX', tenantId: 'ten-1',
    currency: 'MXN', country: 'MX', accountingStandard: 'NIF', taxId: 'X',
  })),
  listEntities: vi.fn(async () => [{ id: 'ent-1' }]),
}));

vi.mock('../../src/services/reporting/report-service.js', () => ({ LEDGER_SCALE: 4, resolvePeriodRange: vi.fn() }));

vi.mock('../../src/services/reporting/statement-ties.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/services/reporting/statement-ties.js')>();
  return { ...real, getStatementTies: vi.fn() };
});

import { registerTieOutCommand, UNBUILT_SCOPES } from '../../src/cli/tie-out-command.js';
import { riskOf, resetDeclarations } from '../../src/cli/kernel/risk.js';
import { CliError } from '../../src/cli/kernel/index.js';
import { palette } from '../../src/cli/palette.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { resolvePeriodRange } from '../../src/services/reporting/report-service.js';
import { compareFigures, doesNotApply, getStatementTies, type StatementTie } from '../../src/services/reporting/statement-ties.js';

const noColor = palette({ isTTY: false } as NodeJS.WriteStream);
const YEAR = { startDate: '2026-01-01', endDate: '2026-12-31' };
const RANGE = ['--since', '2026-01-01', '--until', '2026-12-31'];

const healthy = (): StatementTie[] => [
  compareFigures('profit_cash_flow', ['1700', '1700'], YEAR),
  compareFigures('profit_balance_sheet', ['1700', '1700'], YEAR),
  compareFigures('cash_change', ['59700', '59700'], YEAR),
  compareFigures('closing_equity', ['59700', '59700'], YEAR),
  compareFigures('trial_balance', ['66300', '66300'], YEAR),
];

async function runCli(argv: string[]): Promise<{ code: number | undefined; out: string; err: string }> {
  resetDeclarations();
  const program = new Command('mnemosine');
  let code: number | undefined;
  registerTieOutCommand(program, {
    palette: noColor,
    shutdown: (c: number) => { code = c; },
    reportError: (e) => { process.stderr.write(`${e instanceof CliError ? e.localized() : (e as Error).message}\n`); },
  });
  let out = '';
  let err = '';
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { out += String(chunk); return true; });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { err += String(chunk); return true; });
  try {
    await program.parseAsync(['node', 'mnemosine', ...argv], { from: 'node' });
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
  return { code, out, err };
}

const check = (...argv: string[]) => runCli(['tie-out', 'check', '--scope', 'statements', ...argv]);

beforeEach(() => {
  setLanguage('en');
  vi.clearAllMocks();
  vi.mocked(getStatementTies).mockResolvedValue(healthy());
});
afterEach(() => resetLanguage());

describe('tie-out check', () => {
  it('is a read an agent may run, under both names', () => {
    resetDeclarations();
    const program = new Command('mnemosine');
    registerTieOutCommand(program, { palette: noColor, shutdown: () => {}, reportError: () => {} });
    const noun = program.commands.find((c) => c.name() === 'tie-out')!;
    const leaf = noun.commands.find((c) => c.name() === 'check')!;
    expect([noun.alias(), leaf.alias()]).toEqual(['amarre', 'verificar']);
    expect(riskOf(leaf)).toMatchObject({ risk: 'lectura', agent: true });
  });

  it('prints each tie with its two figures and the difference, and exits 0', async () => {
    const r = await check(...RANGE, '--json');
    expect(r.code).toBe(0);
    const { rows } = JSON.parse(r.out) as { rows: Array<Record<string, string>> };
    expect(rows[1]).toEqual({
      tie: 'profit_balance_sheet', statement: 'income_statement', amount: '1700.0000', against: 'balance_sheet',
      against_amount: '1700.0000', difference: '0.0000', status: 'ties', since: '2026-01-01', until: '2026-12-31', reason: '',
    });
    expect(r.err).toContain('5 of 5 ties hold.');
  });

  it('one that differs exits 4 after printing the rows, and is named with its figures', async () => {
    const ties = healthy();
    ties[2] = compareFigures('cash_change', ['59700', '59600'], YEAR);
    vi.mocked(getStatementTies).mockResolvedValue(ties);
    const r = await check(...RANGE, '--format', 'csv');
    expect(r.code).toBe(4);
    expect(r.out).toContain('cash_change,cash_flow_statement,59700.0000,cash_accounts,59600.0000,100.0000,differs');
    expect(r.err).toContain('Change in cash: Statement of cash flows says 59700.0000 and Cash accounts in the ledger says 59600.0000, a difference of 100.0000.');
    expect(r.err).toContain('1 tie between the statements differs: cash_change. Nothing was corrected.');
    expect(r.err).not.toContain('ties hold');
  });

  it('one that does not apply says why, is not counted as holding, and only --strict makes it a 4', async () => {
    const ties = healthy();
    ties[1] = doesNotApply('profit_balance_sheet', { reason: 'result_not_shown_apart', amount: '-1700.0000' }, YEAR);
    vi.mocked(getStatementTies).mockResolvedValue(ties);
    const r = await check(...RANGE, '--format', 'csv');
    expect(r.code).toBe(0);
    expect(r.out).toContain('profit_balance_sheet,income_statement,,balance_sheet,,,not_applicable,2026-01-01,2026-12-31,result_not_shown_apart');
    expect(r.err).toContain('Profit of the year in the balance sheet: does not apply, because the year from 2026-01-01 to 2026-12-31 is closed');
    expect(r.err).toContain('-1700.0000 of the result');
    expect(r.err).toContain('4 of 5 ties hold; 1 does not apply and was not compared.');
    expect((await check(...RANGE, '--strict')).code).toBe(4);
  });

  it('--period resolves through the fiscal calendar', async () => {
    vi.mocked(resolvePeriodRange).mockResolvedValue({
      start_date: '2026-01-01', end_date: '2026-12-31', period_name: 'FY2026', matched_fiscal_period: true,
    });
    expect((await check('--period', 'FY2026')).code).toBe(0);
    expect(getStatementTies).toHaveBeenCalledWith('ent-1', YEAR);
  });

  it.each([
    ['no range', ['--since', '2026-01-01'], 'cover a period'],
    ['a range that ends before it begins', ['--since', '2026-12-31', '--until', '2026-01-01'], 'ends (2026-01-01) before it begins (2026-12-31)'],
  ])('%s is a usage error, never a 4', async (_case, argv, said) => {
    const r = await check(...argv);
    expect(r.code).toBe(2);
    expect(r.err).toContain(said);
    expect(getStatementTies).not.toHaveBeenCalled();
  });

  it('the table speaks the reader\'s language and the csv keeps the keys', async () => {
    setLanguage('es');
    const table = await runCli(['amarre', 'verificar', '--scope', 'statements', ...RANGE]);
    expect(table.out).toContain('Capital contable final');
    expect(table.out).toContain('amarra');
    const csv = await check(...RANGE, '--format', 'csv');
    expect(csv.out).toContain('closing_equity,equity_statement,');
  });
});

describe('a scope that is not built', () => {
  it.each([...UNBUILT_SCOPES])('%s is refused by name, and nothing is read', async (scope) => {
    const r = await runCli(['tie-out', 'check', '--scope', scope, ...RANGE]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`The scope "${scope}" of tie-out check is not built yet: nothing was compared.`);
    expect(r.err.includes('mnemosine ar reconcile') || r.err.includes('mnemosine ap reconcile')).toBe(scope === 'ar' || scope === 'ap');
    expect(r.out).toBe('');
    expect(getStatementTies).not.toHaveBeenCalled();
  });

  it('a scope nobody reserved is refused too', async () => {
    const r = await runCli(['tie-out', 'check', '--scope', 'statement', ...RANGE]);
    expect(r.code).toBe(2);
    expect(r.err).toContain('"statement" is not a scope of tie-out check');
  });
});
