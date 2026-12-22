import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

// MNE-001-871 (#1067). The surface of `statement equity show`, without a
// database: names, aliases, risk, the rows it prints and the exit when the
// closing balance is not the balance sheet's equity.
vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: vi.fn(),
  resolveEntity: vi.fn(async () => ({
    entityId: 'ent-1', entityName: 'Demo Corp MX', tenantId: 'ten-1',
    currency: 'MXN', country: 'MX', accountingStandard: 'NIF', taxId: 'X',
  })),
  listEntities: vi.fn(async () => [{ id: 'ent-1' }]),
}));

vi.mock('../../src/services/reporting/report-service.js', () => ({
  LEDGER_SCALE: 4,
  resolvePeriodRange: vi.fn(),
}));

vi.mock('../../src/services/reporting/equity-statement.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/services/reporting/equity-statement.js')>();
  return { ...real, getEquityStatement: vi.fn() };
});

import { registerStatementCommand } from '../../src/cli/statement-command.js';
import { riskOf, resetDeclarations } from '../../src/cli/kernel/risk.js';
import { palette } from '../../src/cli/palette.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { resolvePeriodRange } from '../../src/services/reporting/report-service.js';
import { assembleEquityStatement, getEquityStatement } from '../../src/services/reporting/equity-statement.js';

const noColor = palette({ isTTY: false } as NodeJS.WriteStream);

function statementOf(balanceSheetEquity: string) {
  return {
    entity_id: 'ent-1',
    start_date: '2026-07-01',
    end_date: '2026-12-31',
    ...assembleEquityStatement({
      opening: [
        { component: 'contributed', amount: '50000' },
        { component: 'accumulated_results', amount: '8000' },
      ],
      movements: [{ component: 'result_of_the_year', movement: 'comprehensive_income', amount: '1700' }],
      balanceSheetEquity,
    }),
  };
}

function build(): Command {
  resetDeclarations();
  const program = new Command('mnemosine');
  registerStatementCommand(program, { palette: noColor, shutdown: () => {}, reportError: () => {} });
  return program;
}

async function runCli(argv: string[]): Promise<{ code: number | undefined; out: string; err: string }> {
  resetDeclarations();
  const program = new Command('mnemosine');
  let code: number | undefined;
  registerStatementCommand(program, {
    palette: noColor,
    shutdown: (c: number) => { code = c; },
    reportError: (e) => { process.stderr.write(`${(e as Error).message}\n`); },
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

beforeEach(() => {
  vi.mocked(getEquityStatement).mockReset();
  vi.mocked(resolvePeriodRange).mockReset();
});
afterEach(() => resetLanguage());

describe('statement equity show · the leaf', () => {
  it('is the catalogue\'s row: statement equity show, estado-financiero capital ver, a read the agent may run', () => {
    const program = build();
    const statement = program.commands.find((c) => c.name() === 'statement')!;
    expect(statement.aliases()).toEqual(['estado-financiero']);
    const equity = statement.commands.find((c) => c.name() === 'equity')!;
    expect(equity.aliases()).toEqual(['capital']);
    const show = equity.commands.find((c) => c.name() === 'show')!;
    expect(show.aliases()).toEqual(['ver']);
    expect(riskOf(show)).toMatchObject({ risk: 'lectura', agent: true, remote: 'server' });
    expect(show.options.map((o) => o.long)).toEqual(expect.arrayContaining(['--period', '--since', '--until', '--format', '--json']));
  });
});

describe('statement equity show · the statement', () => {
  it('prints the five rows by key, one amount per component, and says that it ties', async () => {
    vi.mocked(getEquityStatement).mockResolvedValueOnce(statementOf('59700.0000'));
    const r = await runCli(['statement', 'equity', 'show', '--since', '2026-07-01', '--until', '2026-12-31', '--json']);
    expect(r.code).toBe(0);
    expect(getEquityStatement).toHaveBeenCalledWith('ent-1', { startDate: '2026-07-01', endDate: '2026-12-31' });
    const rows = (JSON.parse(r.out) as { rows: Array<Record<string, string>> }).rows;
    expect(rows.map((x) => x.line)).toEqual(['opening', 'owners', 'transfers', 'comprehensive_income', 'closing']);
    expect(rows[4]).toEqual({
      line: 'closing', contributed: '50000.0000', reserves: '0.0000', accumulated_results: '8000.0000',
      result_of_the_year: '1700.0000', ori: '0.0000', total: '59700.0000',
    });
    expect(r.err).toContain('Statement of changes in equity · Demo Corp MX · MXN · 2026-07-01 → 2026-12-31');
    expect(r.err).toContain('Closing equity 59700.0000 is the equity of the balance sheet at 2026-12-31.');
  });

  it('a closing balance that is not the balance sheet\'s equity prints the rows and exits 4, naming both figures', async () => {
    vi.mocked(getEquityStatement).mockResolvedValueOnce(statementOf('59650.0000'));
    const r = await runCli(['statement', 'equity', 'show', '--since', '2026-07-01', '--until', '2026-12-31', '--json']);
    expect(r.code).toBe(4);
    expect((JSON.parse(r.out) as { rows: unknown[] }).rows).toHaveLength(5);
    expect(r.err).toContain("closing equity 59700.0000 against the balance sheet's equity 59650.0000 at 2026-12-31, a difference of 50.0000");
  });

  it('--period resolves the range through the fiscal calendar', async () => {
    vi.mocked(resolvePeriodRange).mockResolvedValueOnce({ start_date: '2026-01-01', end_date: '2026-12-31', matched_fiscal_period: true } as never);
    vi.mocked(getEquityStatement).mockResolvedValueOnce(statementOf('59700.0000'));
    const r = await runCli(['statement', 'equity', 'show', '--period', 'FY2026', '--json']);
    expect(r.code).toBe(0);
    expect(resolvePeriodRange).toHaveBeenCalledWith('ent-1', 'FY2026');
    expect(getEquityStatement).toHaveBeenCalledWith('ent-1', { startDate: '2026-01-01', endDate: '2026-12-31' });
  });

  it('without a range it is a usage error, and the ledger is not read', async () => {
    const r = await runCli(['statement', 'equity', 'show', '--since', '2026-07-01']);
    expect(r.code).toBe(2);
    expect(getEquityStatement).not.toHaveBeenCalled();
    expect(r.err).toContain('A statement of changes in equity covers a period');
  });

  it('the table says each row in the reader\'s language; the csv keeps the key', async () => {
    setLanguage('es');
    vi.mocked(getEquityStatement).mockResolvedValue(statementOf('59700.0000'));
    const table = await runCli(['estado-financiero', 'capital', 'ver', '--since', '2026-07-01', '--until', '2026-12-31']);
    expect(table.out).toContain('Movimientos de propietarios');
    expect(table.out).toContain('Saldo final');
    const csv = await runCli(['statement', 'equity', 'show', '--since', '2026-07-01', '--until', '2026-12-31', '--format', 'csv']);
    expect(csv.out).toContain('comprehensive_income,');
    expect(csv.out).not.toContain('Resultado integral');
  });
});
