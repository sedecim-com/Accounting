import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { registerEntityCommand } from '../../src/cli/entity-command.js';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import {
  acceptSealOverUnsealedMonths, crearInquilino, closeOverEarlierOpenPeriods, type Fixture,
} from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { softClosePeriod, hardClosePeriod } from '../../src/services/accounting/period-close.js';
import { createFiscalYear } from '../../src/services/accounting/fiscal-calendar-service.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-330 (J0.6, #123), against Postgres.
//
// `legal_entities.fiscal_year_start_month` had no writer and no reader. Here a
// US entity is created through the terminal with `--fiscal-year-start 7`, its
// fiscal year 2027 is created the way `year create` creates it, and it runs
// July 2026 to June 2027 with period 13 on June 30, where the year-end close
// posts. A Mexican entity asking for July is refused (CFF art. 11): at the
// door, with nothing written, and in the reader, for a row written by hand.
// Every date is written by hand.
// ============================================================

const plain = {
  dim: (x: string) => x, bold: (x: string) => x, cyan: (x: string) => x,
  red: (x: string) => x, green: (x: string) => x, yellow: (x: string) => x,
};

let f: Fixture;
let home: string;
let us: { entityId: string; tenantId: string; userId: string };
let periods: Map<number, string>;

async function cli(argv: string[]): Promise<{ exitCode?: number; out: string; err: string }> {
  let exitCode: number | undefined;
  const out: string[] = [];
  const err: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerEntityCommand(p, {
      palette: plain as never,
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); },
      home,
    });
    await p.parseAsync(['node', 'mnemosine', ...argv, '-t', f.tenantId]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return { exitCode, out: out.join(''), err: err.join('') };
}

async function accountId(entityId: string, code: string): Promise<string> {
  const r = await query<{ id: string }>('SELECT id FROM accounts WHERE entity_id = $1 AND code = $2', [entityId, code]);
  return r.rows[0].id;
}

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne330-'));
  f = await crearInquilino('MNE-330 fiscal year start');
  const created = await cli([
    'entity', 'create', 'Synthetic Holdings Inc', '--tax-id', '98-7654321', '--country', 'USA', '--fiscal-year-start', '7',
  ]);
  expect(created.exitCode, created.err).toBe(0);
  enterTenant(f.tenantId);
  const r = await query<{ id: string }>(
    `SELECT id FROM legal_entities WHERE tenant_id = $1 AND tax_id = '987654321'`, [f.tenantId]
  );
  us = { entityId: r.rows[0].id, tenantId: f.tenantId, userId: f.userId };
  // A day after the year is over: every period is born open.
  await createFiscalYear(us.entityId, 2027, new Date('2027-08-01T12:00:00Z'));
  const p = await query<{ period_number: number; id: string }>(
    `SELECT fp.period_number, fp.id FROM fiscal_periods fp JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id
      WHERE fp.entity_id = $1 AND fy.year_number = 2027`,
    [us.entityId]
  );
  periods = new Map(p.rows.map((row) => [row.period_number, row.id]));
}, 180_000);

afterAll(async () => {
  fs.rmSync(home, { recursive: true, force: true });
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a US entity whose fiscal year starts in July', () => {
  it('entity create --fiscal-year-start 7 writes the month', async () => {
    const r = await query<{ fiscal_year_start_month: number; incorporation_country: string }>(
      'SELECT fiscal_year_start_month, incorporation_country FROM legal_entities WHERE id = $1', [us.entityId]
    );
    expect(r.rows[0]).toEqual({ fiscal_year_start_month: 7, incorporation_country: 'US' });
  });

  it('its fiscal year 2027 runs from 2026-07-01 to 2027-06-30 and is not a calendar year', async () => {
    const r = await query<{ start_date: string; end_date: string; is_calendar_year: boolean }>(
      `SELECT start_date::text, end_date::text, is_calendar_year FROM fiscal_years
        WHERE entity_id = $1 AND year_number = 2027`,
      [us.entityId]
    );
    expect(r.rows).toEqual([{ start_date: '2026-07-01', end_date: '2027-06-30', is_calendar_year: false }]);
  });

  it('its periods run July to June, and period 13 is the adjustment period on June 30', async () => {
    const r = await query<{ period_number: number; period_name: string; start_date: string; end_date: string; period_type: string }>(
      `SELECT period_number, period_name, start_date::text, end_date::text, period_type
         FROM fiscal_periods WHERE entity_id = $1 ORDER BY period_number`,
      [us.entityId]
    );
    expect(r.rows.map((p) => [p.period_number, p.period_name, p.start_date, p.end_date, p.period_type])).toEqual([
      [1, 'July 2026', '2026-07-01', '2026-07-31', 'regular'],
      [2, 'August 2026', '2026-08-01', '2026-08-31', 'regular'],
      [3, 'September 2026', '2026-09-01', '2026-09-30', 'regular'],
      [4, 'October 2026', '2026-10-01', '2026-10-31', 'regular'],
      [5, 'November 2026', '2026-11-01', '2026-11-30', 'regular'],
      [6, 'December 2026', '2026-12-01', '2026-12-31', 'regular'],
      [7, 'January 2027', '2027-01-01', '2027-01-31', 'regular'],
      [8, 'February 2027', '2027-02-01', '2027-02-28', 'regular'],
      [9, 'March 2027', '2027-03-01', '2027-03-31', 'regular'],
      [10, 'April 2027', '2027-04-01', '2027-04-30', 'regular'],
      [11, 'May 2027', '2027-05-01', '2027-05-31', 'regular'],
      [12, 'June 2027', '2027-06-01', '2027-06-30', 'regular'],
      [13, 'Year-end adjustments 2027', '2027-06-30', '2027-06-30', 'adjustment'],
    ]);
  });

  it('the year-end close posts into period 13, on June 30, and sweeps the revenue', async () => {
    const bank = (await query<{ account_id: string }>(
      `SELECT account_id FROM account_roles WHERE entity_id = $1 AND role = 'banco' AND qualifier IS NULL`, [us.entityId]
    )).rows[0].account_id;
    const revenue = await accountId(us.entityId, '4100');
    const cost = await accountId(us.entityId, '5100');
    const book = (date: string, debit: string, credit: string, amount: string) =>
      createJournalEntry(us.entityId, date, JournalEntryType.STANDARD, 'MNE-330 synthetic', [
        { account_id: debit, debit_amount: amount, credit_amount: null, description: 'synthetic' },
        { account_id: credit, debit_amount: null, credit_amount: amount, description: 'synthetic' },
      ], us.userId, { autoPost: true });

    const sale = await book('2026-09-15', bank, revenue, '10000.0000');
    expect(sale.fiscal_period_id).toBe(periods.get(3));
    // June 30 is shared by June and period 13: an ordinary entry lands in June.
    const june = await book('2027-06-30', cost, bank, '6000.0000');
    expect(june.fiscal_period_id).toBe(periods.get(12));

    await acceptSealOverUnsealedMonths(us);
    // The seal closes period 13 over months never closed: not the order
    // under test (MNE-001-950).
    await closeOverEarlierOpenPeriods(us);
    await softClosePeriod(periods.get(12)!, us.entityId, us.userId);
    await softClosePeriod(periods.get(13)!, us.entityId, us.userId);
    await hardClosePeriod(periods.get(13)!, us.entityId, us.userId, 'MNE-330 year-end close');

    const closing = await query<{ fiscal_period_id: string; entry_date: string }>(
      `SELECT fiscal_period_id, entry_date::text FROM journal_entries WHERE entity_id = $1 AND entry_type = 'closing'`,
      [us.entityId]
    );
    expect(closing.rows.length).toBeGreaterThan(0);
    expect(new Set(closing.rows.map((e) => `${e.fiscal_period_id} ${e.entry_date}`))).toEqual(
      new Set([`${periods.get(13)} 2027-06-30`])
    );
    // The sweep debits the year's revenue by what it was credited: 10 000.00.
    const swept = await query<{ debit: string; credit: string }>(
      `SELECT sum(jl.debit_amount)::text AS debit, sum(jl.credit_amount)::text AS credit
         FROM journal_entry_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id
        WHERE je.entity_id = $1 AND je.entry_type = 'closing' AND jl.account_id = $2`,
      [us.entityId, revenue]
    );
    expect(Number(swept.rows[0].debit)).toBe(10000);
    expect(Number(swept.rows[0].credit ?? 0)).toBe(0);
  }, 180_000);
});

describe('a Mexican entity starts in January (CFF art. 11)', () => {
  it('entity create --fiscal-year-start 7 is refused, naming the law, and writes nothing', async () => {
    const refused = await cli(['entity', 'create', 'Sintetica Julio SA', '--tax-id', 'SJU150623QK8', '--fiscal-year-start', '7']);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.err).toContain('fixed by law (CFF art. 11); it cannot start in month 7');
    const r = await query(`SELECT 1 FROM legal_entities WHERE tax_id = 'SJU150623QK8'`);
    expect(r.rows).toEqual([]);
  });

  it('a row written by hand with month 7 is refused by the reader before any year is written', async () => {
    enterTenant(f.tenantId);
    await query('UPDATE legal_entities SET fiscal_year_start_month = 7 WHERE id = $1 AND tenant_id = $2', [f.entityId, f.tenantId]);
    try {
      await expect(createFiscalYear(f.entityId, 2030)).rejects.toMatchObject({ code: 'FISCAL_YEAR_START_FIXED_BY_LAW' });
      const r = await query('SELECT 1 FROM fiscal_years WHERE entity_id = $1 AND year_number = 2030', [f.entityId]);
      expect(r.rows).toEqual([]);
    } finally {
      await query('UPDATE legal_entities SET fiscal_year_start_month = 1 WHERE id = $1 AND tenant_id = $2', [f.entityId, f.tenantId]);
    }
  });
});
