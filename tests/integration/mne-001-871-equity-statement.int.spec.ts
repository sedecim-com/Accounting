import { describe, it, expect, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import {
  sealYearWithoutAttestations, acceptSealOverUnsealedMonths, closeOverEarlierOpenPeriods, crearInquilino, type Fixture,
} from './helpers/tenant-fixture.js';
import { closeDatabase, enterTenant, query } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { softClosePeriod, hardClosePeriod } from '../../src/services/accounting/period-close.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { getBalanceSheet } from '../../src/services/reporting/report-service.js';
import { registerStatementCommand } from '../../src/cli/statement-command.js';
import { palette } from '../../src/cli/palette.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-871 (#1067) · THE STATEMENT OF CHANGES IN EQUITY, BY COMPONENT,
// TIED TO THE BALANCE SHEET.
//
// The acceptance's case, by hand: capital stock 50,000.00 and accumulated
// results 8,000.00 before the range; in the range sales of 5,000.00 and rent
// of 3,300.00, a profit of 1,700.00, no dividends. Opening 58,000.00, owners
// 0.00, transfers 0.00, comprehensive income 1,700.00, closing 59,700.00, which
// is the balance sheet's equity to the cent.
//
// The movements, by hand (2026-02-01 → 2026-12-31, the year closed in two
// steps): a contribution of 10,000.00 and a dividend declared of 2,000.00
// (owners 8,000.00); 400.00 set aside to the legal reserve (a transfer, 0.00
// in total); a revaluation of 900.00 to ORI and the 1,700.00 profit
// (comprehensive income 2,600.00); the sweep of the close moves nothing out of
// the result of the year. Closing: contributed 60,000.00, reserves 400.00,
// accumulated 5,600.00, result 1,700.00, ORI 900.00 = 68,600.00.
//
// Closed straight to accumulated results, the sweep is a transfer of 1,700.00
// from the result of the year to the accumulated results, never a result.
// ============================================================

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

type Rows = Array<Record<string, string>>;

async function post(f: Fixture, date: string, description: string, debit: string, credit: string, amount: string) {
  await createJournalEntry(
    f.entityId, date, JournalEntryType.STANDARD, description,
    [
      { account_id: debit, debit_amount: amount, credit_amount: null, description },
      { account_id: credit, debit_amount: null, credit_amount: amount, description },
    ],
    f.userId, { autoPost: true }
  );
}

/** Capital stock 50,000.00 and accumulated results 8,000.00, in January. */
async function opening(f: Fixture): Promise<void> {
  await post(f, '2026-01-10', 'Capital stock', f.cuentas['1111'], f.cuentas['3100'], '50000.0000');
  await post(f, '2026-01-10', 'Accumulated results', f.cuentas['1111'], f.cuentas['3200'], '8000.0000');
}

/** Sales 5,000.00 and rent 3,300.00 on `date`: a profit of 1,700.00. */
async function profit(f: Fixture, date: string): Promise<void> {
  await post(f, date, 'Sales', f.cuentas['1111'], f.cuentas['4100'], '5000.0000');
  await post(f, date, 'Office rent', f.cuentas['6120'], f.cuentas['1111'], '3300.0000');
}

/** A dividends payable of the client's own chart: the seed has none, and 2110 is the payables' control. */
async function dividendsPayable(f: Fixture): Promise<string> {
  const { rows } = await query<{ id: string }>(
    `INSERT INTO accounts (code, name, account_type, normal_balance, fs_category, entity_id,
                           allow_manual_entries, is_header, created_by)
     VALUES ('2199', 'Dividendos por pagar', 'liability', 'credit', 'current_liabilities', $1, true, false, $2)
     RETURNING id`,
    [f.entityId, f.userId]
  );
  return rows[0].id;
}

async function closeYear(f: Fixture): Promise<void> {
  await acceptSealOverUnsealedMonths(f);
  await closeOverEarlierOpenPeriods(f);
  await sealYearWithoutAttestations(f);
  await softClosePeriod(f.periodos[12], f.entityId, f.userId);
  await hardClosePeriod(f.periodos[12], f.entityId, f.userId, 'year-end close');
}

async function run(f: Fixture, argv: string[]): Promise<{ code: number; rows: Rows; err: string }> {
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
    registerStatementCommand(program, {
      palette: palette(process.stdout),
      shutdown: (c: number) => {
        code = c;
      },
      reportError: (e: unknown) => {
        err.push(`${(e as Error).message}\n`);
      },
    });
    await program.parseAsync(
      ['node', 'mnemosine', 'statement', 'equity', 'show', ...argv, '--tenant', f.tenantId, '--entity', f.entityId, '--json'],
      { from: 'node' }
    );
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return { code, rows: out.length ? (JSON.parse(out.join('')) as { rows: Rows }).rows : [], err: err.join('') };
}

const COLUMNS = ['contributed', 'reserves', 'accumulated_results', 'result_of_the_year', 'ori', 'total'];
const line = (rows: Rows, name: string) => {
  const r = rows.find((x) => x.line === name);
  return COLUMNS.map((c) => r?.[c]);
};

describe('MNE-001-871 · the acceptance case: 50,000.00 + 8,000.00 + a profit of 1,700.00', () => {
  let f: Fixture;

  it('prints every component and every row, and the closing balance is the balance sheet\'s equity', async () => {
    f = await crearInquilino('MNE-001-871 acceptance case');
    enterTenant(f.tenantId);
    await opening(f);
    await profit(f, '2026-07-15');

    const r = await run(f, ['--since', '2026-07-01', '--until', '2026-12-31']);
    expect(r.code).toBe(0);
    expect(r.rows.map((x) => x.line)).toEqual(['opening', 'owners', 'transfers', 'comprehensive_income', 'closing']);
    expect(line(r.rows, 'opening')).toEqual(['50000.0000', '0.0000', '8000.0000', '0.0000', '0.0000', '58000.0000']);
    expect(line(r.rows, 'owners')).toEqual(['0.0000', '0.0000', '0.0000', '0.0000', '0.0000', '0.0000']);
    expect(line(r.rows, 'transfers')).toEqual(['0.0000', '0.0000', '0.0000', '0.0000', '0.0000', '0.0000']);
    expect(line(r.rows, 'comprehensive_income')).toEqual(['0.0000', '0.0000', '0.0000', '1700.0000', '0.0000', '1700.0000']);
    expect(line(r.rows, 'closing')).toEqual(['50000.0000', '0.0000', '8000.0000', '1700.0000', '0.0000', '59700.0000']);

    const bs = await getBalanceSheet(f.entityId, { asOfDate: '2026-12-31' });
    expect(bs.equity.total).toBe('59700.0000');
    expect(r.err).toContain('Closing equity 59700.0000 is the equity of the balance sheet at 2026-12-31.');
  });

  it('without a period it refuses with a usage error, before printing anything', async () => {
    const r = await run(f, []);
    expect(r.code).toBe(2);
    expect(r.rows).toEqual([]);
    expect(r.err).toContain('A statement of changes in equity covers a period');
  });
});

describe('MNE-001-871 · owners, transfers, ORI and the two-step close', () => {
  it('a contribution and a dividend are the owners\', the reserve a transfer, ORI and profit the comprehensive income, and the sweep nothing', async () => {
    const f = await crearInquilino('MNE-001-871 movements');
    enterTenant(f.tenantId);
    await opening(f);
    await post(f, '2026-03-10', 'Contribution', f.cuentas['1111'], f.cuentas['3100'], '10000.0000');
    await post(f, '2026-04-10', 'Dividend declared', f.cuentas['3200'], await dividendsPayable(f), '2000.0000');
    await post(f, '2026-05-10', 'Legal reserve', f.cuentas['3200'], f.cuentas['3150'], '400.0000');
    await post(f, '2026-06-10', 'Revaluation', f.cuentas['1240'], f.cuentas['3600'], '900.0000');
    await profit(f, '2026-12-10');
    await closeYear(f);

    const r = await run(f, ['--since', '2026-02-01', '--until', '2026-12-31']);
    expect(r.code).toBe(0);
    expect(line(r.rows, 'opening')).toEqual(['50000.0000', '0.0000', '8000.0000', '0.0000', '0.0000', '58000.0000']);
    expect(line(r.rows, 'owners')).toEqual(['10000.0000', '0.0000', '-2000.0000', '0.0000', '0.0000', '8000.0000']);
    expect(line(r.rows, 'transfers')).toEqual(['0.0000', '400.0000', '-400.0000', '0.0000', '0.0000', '0.0000']);
    expect(line(r.rows, 'comprehensive_income')).toEqual(['0.0000', '0.0000', '0.0000', '1700.0000', '900.0000', '2600.0000']);
    expect(line(r.rows, 'closing')).toEqual(['60000.0000', '400.0000', '5600.0000', '1700.0000', '900.0000', '68600.0000']);
    expect((await getBalanceSheet(f.entityId, { asOfDate: '2026-12-31' })).equity.total).toBe('68600.0000');
  });
});

describe('MNE-001-871 · closed straight to accumulated results', () => {
  it('the sweep is a transfer from the result of the year to the accumulated results, not a result', async () => {
    const f = await crearInquilino('MNE-001-871 direct close');
    enterTenant(f.tenantId);
    await seedPolicies({ tenantId: f.tenantId });
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'destino_del_resultado_del_ejercicio', 'directo_a_acumulados', f.userId);
    await opening(f);
    await profit(f, '2026-12-10');
    await closeYear(f);

    const r = await run(f, ['--since', '2026-02-01', '--until', '2026-12-31']);
    expect(r.code).toBe(0);
    expect(line(r.rows, 'transfers')).toEqual(['0.0000', '0.0000', '1700.0000', '-1700.0000', '0.0000', '0.0000']);
    expect(line(r.rows, 'comprehensive_income')).toEqual(['0.0000', '0.0000', '0.0000', '1700.0000', '0.0000', '1700.0000']);
    expect(line(r.rows, 'closing')).toEqual(['50000.0000', '0.0000', '9700.0000', '0.0000', '0.0000', '59700.0000']);
  });
});
