import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import {
  acceptSealOverUnsealedMonths, closeOverEarlierOpenPeriods, crearInquilino, sealYearWithoutAttestations, type Fixture,
} from './helpers/tenant-fixture.js';
import { closeDatabase, enterTenant, query } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { hardClosePeriod, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { registerReportCommand } from '../../src/cli/report-command.js';
import { registerStatementCommand } from '../../src/cli/statement-command.js';
import { palette } from '../../src/cli/palette.js';
import { JournalEntryType } from '../../src/types/index.js';

/**
 * MNE-001-870 (#1067), part 2 · the ORI and the comprehensive income below the
 * net, and the same ORI in the statement of changes in equity.
 *
 * By hand, the acceptance's case: sales 10,000.00, cost of sales 6,000.00,
 * operating expenses 1,500.00, financial expenses 200.00, income tax 600.00:
 * net 1,700.00, ORI 0.00, comprehensive income 1,700.00.
 *
 * Then ORI with movement, in the same year:
 *   a revaluation of 900.00 on 3600, and a conversion loss of 250.00 on 3610;
 *   100.00 of 3600 recycled to the result (debit 3600, credit 4310): the ORI
 *   falls and the net rises, the comprehensive income does not move;
 *   300.00 of 3600 taken to accumulated results: a transfer, not ORI.
 * ORI 900.00 − 100.00 − 250.00 = 550.00; net 1,800.00; comprehensive 2,350.00.
 */

const YEAR = ['--since', '2026-01-01', '--until', '2026-12-31'];

let f: Fixture;

async function entry(on: Fixture, date: string, debit: string, credit: string, amount: string): Promise<void> {
  await createJournalEntry(
    on.entityId, date, JournalEntryType.STANDARD, `${debit} / ${credit}`,
    [
      { account_id: on.cuentas[debit], debit_amount: amount, credit_amount: null, description: debit },
      { account_id: on.cuentas[credit], debit_amount: null, credit_amount: amount, description: credit },
    ],
    on.userId, { autoPost: true }
  );
}

/** An account the seed does not bring. */
async function account(on: Fixture, code: string, name: string, type: string, balance: string, category: string): Promise<void> {
  const { rows } = await query<{ id: string }>(
    `INSERT INTO accounts (code, name, account_type, normal_balance, fs_category, entity_id,
                           allow_manual_entries, is_header, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, true, false, $7)
     RETURNING id`,
    [code, name, type, balance, category, on.entityId, on.userId]
  );
  on.cuentas[code] = rows[0].id;
}

/** The acceptance's five entries. */
async function theCase(on: Fixture): Promise<void> {
  await entry(on, '2026-03-10', '1111', '4100', '10000.0000');
  await entry(on, '2026-03-11', '5100', '1111', '6000.0000');
  await entry(on, '2026-03-12', '6120', '1111', '1500.0000');
  await entry(on, '2026-03-13', '6300', '1111', '200.0000');
  await entry(on, '2026-03-31', '6410', '2130', '600.0000');
}

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

type Rows = Array<Record<string, string>>;

async function run(on: Fixture, command: string[], argv: string[] = YEAR): Promise<{ code: number; rows: Rows; err: string }> {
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
    const deps = {
      palette: palette(process.stdout),
      shutdown: (c: number) => {
        code = c;
      },
      reportError: (e: unknown) => {
        err.push(`${(e as Error).message}\n`);
      },
    };
    registerReportCommand(program, deps);
    registerStatementCommand(program, deps);
    await program.parseAsync(
      ['node', 'mnemosine', ...command, ...argv, '--tenant', on.tenantId, '--entity', on.entityId, '--json'],
      { from: 'node' }
    );
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return { code, rows: out.length ? (JSON.parse(out.join('')) as { rows: Rows }).rows : [], err: err.join('') };
}

const income = (on: Fixture, argv?: string[]) => run(on, ['report', 'income-statement', 'show'], argv);
const equity = (on: Fixture, argv?: string[]) => run(on, ['statement', 'equity', 'show'], argv);

/** From the net on: the section, the account and the amount. */
const fromTheNet = (rows: Rows) =>
  rows.slice(rows.findIndex((r) => r.section === '' && r.line === 'total')).map((r) => [r.section, r.code, r.amount]);
const level = (rows: Rows, section: string) => rows.find((r) => r.section === section && r.line === 'level')?.amount;

/** Both statements, read by their own command: the same ORI and the same comprehensive income. */
async function expectTheSameOri(on: Fixture, argv?: string[]): Promise<{ ori: string; total: string }> {
  const { rows } = await income(on, argv);
  const changes = await equity(on, argv);
  expect(changes.code).toBe(0);
  const row = changes.rows.find((r) => r.line === 'comprehensive_income')!;
  expect(level(rows, 'other_comprehensive_income')).toBe(row.ori);
  expect(level(rows, 'comprehensive_income')).toBe(row.total);
  return { ori: row.ori, total: row.total };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-870 comprehensive income');
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId });
  await account(f, '3610', 'Efecto por conversión', 'equity', 'credit', 'ori');
  await theCase(f);
}, 120_000);

describe('MNE-001-870 · no ORI in the period', () => {
  it('one statement, the default: net 1,700.00, ORI 0.00, comprehensive income 1,700.00', async () => {
    const r = await income(f);
    expect(r.code).toBe(0);
    expect(fromTheNet(r.rows)).toEqual([
      ['', '', '1700.0000'],
      ['other_comprehensive_income', '', '0.0000'],
      ['comprehensive_income', '', '1700.0000'],
    ]);
    expect(r.rows.every((x) => !('statement' in x))).toBe(true);
    expect(r.err).toContain('Statement of comprehensive income');
    expect(r.err).not.toContain('No other comprehensive income');
    expect(await expectTheSameOri(f)).toEqual({ ori: '0.0000', total: '1700.0000' });
  });

  it('two statements: the income statement prints alone, and a note says the comprehensive income is its net', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'comprehensive_income_presentation', 'two_statements', 'it@test');
    const r = await income(f);
    expect(r.code).toBe(0);
    expect(fromTheNet(r.rows)).toEqual([['', '', '1700.0000']]);
    expect(r.err).toContain('No other comprehensive income: the income statement prints alone, and the comprehensive income is its net, 1700.0000');
  });
});

describe('MNE-001-870 · ORI with movement', () => {
  beforeAll(async () => {
    await entry(f, '2026-05-10', '1240', '3600', '900.0000');
    await entry(f, '2026-06-10', '3610', '1111', '250.0000');
    await entry(f, '2026-07-10', '3600', '4310', '100.0000');
    await entry(f, '2026-08-10', '3600', '3200', '300.0000');
  }, 60_000);

  const SECOND: Array<[string, string, string]> = [
    ['other_comprehensive_income', '3600', '800.0000'],
    ['other_comprehensive_income', '3610', '-250.0000'],
    ['other_comprehensive_income', '', '550.0000'],
    ['comprehensive_income', '', '2350.0000'],
  ];

  it('two statements: the first ends at the net, the second starts from it and closes with the comprehensive income', async () => {
    const r = await income(f);
    expect(r.code).toBe(0);
    expect(fromTheNet(r.rows)).toEqual([['', '', '1800.0000'], ['net_income', '', '1800.0000'], ...SECOND]);
    expect(r.rows.filter((x) => x.statement === 'other_comprehensive_income').map((x) => x.section)).toEqual([
      'net_income', ...SECOND.map(([section]) => section),
    ]);
    expect(r.rows.filter((x) => x.statement === 'income_statement').at(-1)).toMatchObject({ section: '', amount: '1800.0000' });
    expect(await expectTheSameOri(f)).toEqual({ ori: '550.0000', total: '2350.0000' });
  });

  it('one statement: the same figures below the same net', async () => {
    await reopenPolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'comprehensive_income_presentation', 'it@example.test');
    const r = await income(f);
    expect(fromTheNet(r.rows)).toEqual([['', '', '1800.0000'], ...SECOND]);
    expect(r.err).toContain('Net income 1800.0000');
    // The first quarter had none: the period decides, not the balance of the account.
    expect(await expectTheSameOri(f, ['--since', '2026-01-01', '--until', '2026-03-31'])).toEqual({ ori: '0.0000', total: '1700.0000' });
  });

  it('the prior period beside each row: an ORI only in the compared one is kept, against zero', async () => {
    const r = await income(f, ['--since', '2026-08-01', '--until', '2026-08-31', '--compare', 'prior-period']);
    const row = r.rows.find((x) => x.code === '3600');
    expect(row).toMatchObject({ amount: '0.0000', prior_amount: '-100.0000', change_amount: '100.0000' });
    expect(r.rows.find((x) => x.section === 'comprehensive_income')).toMatchObject({ amount: '0.0000', prior_amount: '0.0000' });
  });

  it('the close of the year moves neither: the sweep is a transfer', async () => {
    await acceptSealOverUnsealedMonths(f);
    await closeOverEarlierOpenPeriods(f);
    await sealYearWithoutAttestations(f);
    await softClosePeriod(f.periodos[12], f.entityId, f.userId);
    await hardClosePeriod(f.periodos[12], f.entityId, f.userId, 'year-end close');
    expect(await expectTheSameOri(f)).toEqual({ ori: '550.0000', total: '2350.0000' });
  }, 60_000);
});

describe('MNE-001-870 · US GAAP books keep the statement they had', () => {
  it('the net is the last row, with ORI in the books, and nothing is said about it', async () => {
    const us = await crearInquilino('MNE-001-870 US GAAP', { pais: 'US' });
    enterTenant(us.tenantId);
    await seedPolicies({ tenantId: us.tenantId });
    await account(us, '90100', 'Cash on hand', 'asset', 'debit', 'current_assets');
    await account(us, '93900', 'Accumulated OCI', 'equity', 'credit', 'ori');
    await account(us, '94100', 'Sales', 'revenue', 'credit', 'revenue');
    await entry(us, '2026-03-10', '90100', '94100', '10000.0000');
    await entry(us, '2026-05-10', '90100', '93900', '900.0000');
    const r = await income(us);
    expect(r.code).toBe(0);
    expect(fromTheNet(r.rows)).toEqual([['', '', '10000.0000']]);
    expect(r.err).toContain('Income statement ·');
    expect(r.err).not.toMatch(/comprehensive/i);
  });
});
