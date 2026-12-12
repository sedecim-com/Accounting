import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe } from './helpers/servidor.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { registerReportCommand } from '../../src/cli/report-command.js';
import { registerCashFlowCommand } from '../../src/cli/cashflow-command.js';
import { palette } from '../../src/cli/palette.js';
import reportsRouter from '../../src/api/rest/routes/reports.js';
import { JournalEntryType } from '../../src/types/index.js';

/**
 * MNE-001-872 (#1067) · the statements carry the comparative column of the
 * prior period, read from the ledger by the same service as the current one.
 *
 * By hand:
 *   · 2025 (a fiscal year of its own): sales of 8,000.00 into the bank, 1111.
 *   · 2026: sales of 10,000.00 into the same bank.
 * Income statement 2026 --compare prior-year: 4100 10,000.00, compared
 * 8,000.00, change 2,000.00.
 * Balance sheet at 2026-12-31: bank 18,000.00 against 8,000.00 at the close of
 * 2025 (NIF B-9), change 10,000.00.
 * Cash flow 2026: net income 10,000.00 against 8,000.00; opening cash
 * 8,000.00 against 0.00.
 * A correction of +500.00 posted into 2025 afterwards: the compared sales are
 * 8,500.00 and the change 1,500.00, with nothing stored in between.
 * 2025 against 2024: no fiscal year reaches 2024, so the column is empty.
 */

let f: Fixture;

async function sale(date: string, amount: string): Promise<void> {
  await createJournalEntry(
    f.entityId,
    date,
    JournalEntryType.STANDARD,
    `Sales ${date}`,
    [
      { account_id: f.cuentas['1111'], debit_amount: amount, credit_amount: null, description: 'bank' },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: amount, description: 'sales' },
    ],
    f.userId,
    { autoPost: true }
  );
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-872 comparative column');
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId });
  const year = uuidv4();
  await query(
    `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
     VALUES ($1, $2, 2025, '2025-01-01', '2025-12-31', true, 'open')`,
    [year, f.entityId]
  );
  for (let m = 1; m <= 12; m++) {
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')`,
      [uuidv4(), year, f.entityId, m, `Periodo ${m}/2025`, `2025-${String(m).padStart(2, '0')}-01`,
       new Date(Date.UTC(2025, m, 0)).toISOString().slice(0, 10)]
    );
  }
  await sale('2025-06-15', '8000.0000');
  await sale('2026-06-15', '10000.0000');
}, 120_000);

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

type Register = (program: Command, deps: Parameters<typeof registerReportCommand>[1]) => void;
type Rows = Array<Record<string, string>>;

async function run(register: Register, argv: string[]): Promise<{ code: number; rows: Rows; err: string }> {
  const program = new Command('mnemosine');
  let code = -1;
  const out: string[] = [];
  const err: string[] = [];
  const into = (sink: string[]) =>
    ((chunk: unknown) => {
      sink.push(String(chunk));
      return true;
    }) as unknown as typeof process.stdout.write;
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(into(out));
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(into(err));
  try {
    register(program, {
      palette: palette(process.stdout),
      shutdown: (c: number) => {
        code = c;
      },
      reportError: (e: unknown) => {
        err.push(`${(e as Error).message}\n`);
      },
    });
    await program.parseAsync(['node', 'mnemosine', ...argv, '--tenant', f.tenantId, '--entity', f.entityId, '--json'], {
      from: 'node',
    });
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return { code, rows: out.length ? (JSON.parse(out.join('')) as { rows: Rows }).rows : [], err: err.join('') };
}

const columns = (r: Record<string, string> | undefined) => [r?.amount, r?.prior_amount, r?.change_amount];
const YEAR_2026 = ['--since', '2026-01-01', '--until', '2026-12-31'];

describe('MNE-001-872 · report income-statement show --compare prior-year', () => {
  it('sales 10,000.00, compared 8,000.00, change 2,000.00', async () => {
    const r = await run(registerReportCommand, ['report', 'income-statement', 'show', ...YEAR_2026, '--compare', 'prior-year']);
    expect(r.code).toBe(0);
    expect(columns(r.rows.find((x) => x.code === '4100'))).toEqual(['10000.0000', '8000.0000', '2000.0000']);
    expect(columns(r.rows.at(-1))).toEqual(['10000.0000', '8000.0000', '2000.0000']);
    expect(r.err).toContain('Comparative column (prior-year): 2025-01-01 → 2025-12-31');
  });

  it('2025 against 2024: no fiscal year reaches it, the column is empty and says so', async () => {
    const r = await run(registerReportCommand, ['report', 'income-statement', 'show', '--since', '2025-01-01', '--until', '2025-12-31', '--compare']);
    expect(r.code).toBe(0);
    expect(columns(r.rows.find((x) => x.code === '4100'))).toEqual(['8000.0000', '', '']);
    expect(r.err).toContain('no fiscal year of this entity reaches 2024-01-01 → 2024-12-31, so the column is empty');
  });
});

describe('MNE-001-872 · report balance-sheet show --compare', () => {
  it('the bank at 2026-12-31 against the close of 2025: 18,000.00, 8,000.00, 10,000.00', async () => {
    const r = await run(registerReportCommand, ['report', 'balance-sheet', 'show', '--as-of', '2026-12-31', '--compare']);
    expect(r.code).toBe(0);
    expect(columns(r.rows.find((x) => x.code === '1111'))).toEqual(['18000.0000', '8000.0000', '10000.0000']);
    expect(r.err).toContain('Comparative column (prior-year): 2025-12-31');
  });

  it('prior-period: the close of the month before', async () => {
    const r = await run(registerReportCommand, ['report', 'balance-sheet', 'show', '--period', '2026-06', '--compare', 'prior-period']);
    expect(columns(r.rows.find((x) => x.code === '1111'))).toEqual(['18000.0000', '8000.0000', '10000.0000']);
    expect(r.err).toContain('Comparative column (prior-period): 2026-05-31');
  });
});

describe('MNE-001-872 · cashflow generate --compare', () => {
  it('net income and opening cash beside the prior year', async () => {
    const r = await run(registerCashFlowCommand as Register, ['cashflow', 'generate', ...YEAR_2026, '--compare']);
    const named = (name: string) => r.rows.find((x) => x.name === name);
    expect(columns(named('Net income'))).toEqual(['10000.0000', '8000.0000', '2000.0000']);
    expect(columns(named('Cash and equivalents, opening balance'))).toEqual(['8000.0000', '0.0000', '8000.0000']);
    expect(named('Residue (statement net − ledger movement)')?.prior_amount).toBe('0.0000');
  });
});

describe('MNE-001-872 · over REST, and a correction to the prior year shows by itself', () => {
  it('GET income-statement and cash-flow with ?compare carry the prior statement', async () => {
    const s = await levantar([['/v1/reports', reportsRouter]], sesionDe(f));
    try {
      const range = `entity_id=${f.entityId}&start_date=2026-01-01&end_date=2026-12-31&compare=prior-year`;
      const is = (await pedir(s, 'GET', `/v1/reports/income-statement?${range}`)).body.data as {
        net_income: string; comparative: { start_date: string; available: boolean; statement: { net_income: string } };
      };
      expect([is.net_income, is.comparative.start_date, is.comparative.available, is.comparative.statement.net_income]).toEqual([
        '10000.0000', '2025-01-01', true, '8000.0000',
      ]);
      const cf = (await pedir(s, 'GET', `/v1/reports/cash-flow?${range}`)).body.data as {
        net_income: string; comparative: { statement: { net_income: string } };
      };
      expect([cf.net_income, cf.comparative.statement.net_income]).toEqual(['10000.0000', '8000.0000']);
    } finally {
      await s.cerrar();
    }
  });

  it('+500.00 posted into 2025: compared 8,500.00, change 1,500.00', async () => {
    await sale('2025-11-30', '500.0000');
    const r = await run(registerReportCommand, ['report', 'income-statement', 'show', ...YEAR_2026, '--compare']);
    expect(columns(r.rows.find((x) => x.code === '4100'))).toEqual(['10000.0000', '8500.0000', '1500.0000']);
  });
});
