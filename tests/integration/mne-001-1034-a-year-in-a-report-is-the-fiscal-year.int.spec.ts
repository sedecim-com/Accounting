import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { registerReportCommand } from '../../src/cli/report-command.js';
import { registerCashFlowCommand } from '../../src/cli/cashflow-command.js';
import { registerStatementCommand } from '../../src/cli/statement-command.js';
import { registerTieOutCommand } from '../../src/cli/tie-out-command.js';
import { closeDatabase, enterTenant, query, withTenant } from '../../src/database/connection.js';
import { createEntity } from '../../src/services/entity/entity-service.js';
import { createFiscalYear } from '../../src/services/accounting/fiscal-calendar-service.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { resolvePeriodRange } from '../../src/services/reporting/report-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1034 (#1354), against Postgres: `--period 2027` of an entity whose
// year starts in July is its fiscal year, and the five commands that announce
// an unmatched range say that one, not a calendar range. A January entity
// answers byte for byte as before. Dates and amounts are written by hand.
// ============================================================

const plain = Object.fromEntries(['dim', 'bold', 'cyan', 'red', 'green', 'yellow'].map((k) => [k, (x: string) => x]));

let january: Fixture;
let july: { entityId: string; tenantId: string; userId: string };

async function cli(entityId: string, ...argv: string[]): Promise<{ out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: unknown) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: unknown) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    const program = new Command('mnemosine');
    const deps = { palette: plain as never, shutdown: () => undefined, reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); } };
    registerReportCommand(program, deps);
    registerCashFlowCommand(program, deps);
    registerStatementCommand(program, deps);
    registerTieOutCommand(program, deps);
    await program.parseAsync(['node', 'mnemosine', ...argv, '--entity', entityId, '--tenant', january.tenantId]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return { out: out.join(''), err: err.join('') };
}

const FIVE: ReadonlyArray<readonly [string, string[]]> = [
  ['report', ['report', 'income-statement', 'show']],
  ['cashflow generate', ['cashflow', 'generate']],
  ['cashflow reconcile', ['cashflow', 'reconcile']],
  ['statement', ['statement', 'equity', 'show']],
  ['tie-out check', ['tie-out', 'check', '--scope', 'statements']],
];

beforeAll(async () => {
  january = await crearInquilino('MNE-1034 january and july');
  const created = await createEntity({
    name: 'Synthetic July Inc', taxId: '98-1034034', country: 'USA', fiscalYearStartMonth: 7,
    tenantId: january.tenantId, createdBy: january.userId,
  });
  july = { entityId: created.entityId, tenantId: january.tenantId, userId: january.userId };
  await query('UPDATE users SET accessible_entities = accessible_entities || to_jsonb($2::text) WHERE id = $1', [january.userId, july.entityId]);
  enterTenant(january.tenantId);
  await createFiscalYear(july.entityId, 2027, new Date('2027-08-01T12:00:00Z'));
  const account = async (code: string) =>
    (await query<{ id: string }>('SELECT id FROM accounts WHERE entity_id = $1 AND code = $2', [july.entityId, code])).rows[0].id;
  const bank = (await query<{ account_id: string }>(
    `SELECT account_id FROM account_roles WHERE entity_id = $1 AND role = 'banco' AND qualifier IS NULL`, [july.entityId]
  )).rows[0].account_id;
  const revenue = await account('4100');
  for (const [day, amount] of [['2026-07-15', '700.0000'], ['2027-02-15', '300.0000']] as const) {
    await createJournalEntry(july.entityId, day, JournalEntryType.STANDARD, `Sale of ${day}`, [
      { account_id: bank, debit_amount: amount, credit_amount: null, description: 'synthetic' },
      { account_id: revenue, debit_amount: null, credit_amount: amount, description: 'synthetic' },
    ], july.userId, { autoPost: true });
  }
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('an entity whose fiscal year starts in July', () => {
  it('2027 runs from 2026-07-01 to 2027-06-30, and 2028, which has no row yet, follows it', async () => {
    expect(await resolvePeriodRange(july.entityId, '2027')).toStrictEqual({
      start_date: '2026-07-01', end_date: '2027-06-30', period_name: '2027', matched_fiscal_period: false, fiscal_year: true,
    });
    expect(await resolvePeriodRange(july.entityId, 'FY2028')).toMatchObject({ start_date: '2027-07-01', end_date: '2028-06-30', fiscal_year: true });
    expect(await resolvePeriodRange(july.entityId, '2027..2028')).toMatchObject({ start_date: '2026-07-01', end_date: '2028-06-30', fiscal_year: true });
    expect(await resolvePeriodRange(july.entityId, '2027-Q1')).toStrictEqual({
      start_date: '2027-01-01', end_date: '2027-03-31', period_name: '2027-Q1', matched_fiscal_period: false,
    });
  });

  it('its income statement of 2027 holds the sale of July 2026: 700 + 300', async () => {
    const { out } = await cli(july.entityId, 'report', 'income-statement', 'show', '--period', '2027', '--json');
    const rows = (JSON.parse(out) as { rows: Array<{ section: string; line: string; amount: string }> }).rows;
    expect(rows.find((r) => r.section === '' && r.line === 'total')?.amount).toBe('1000.0000');
  });

  it.each(FIVE)('%s says the fiscal year with both dates, not a calendar range', async (_name, argv) => {
    const { err } = await cli(july.entityId, ...argv, '--period', '2027');
    expect(err).toContain('"2027" is read by this entity\'s fiscal year: 2026-07-01 → 2027-06-30.');
    expect(err).not.toContain('calendar range');
  });
});

describe('the first year there is', () => {
  it.each([...FIVE, ['trial balance', ['report', 'trial-balance', 'show']] as const])(
    '%s: 0001 is refused when it would start in the year 0000, which PostgreSQL has not, and the first real one is read', async (_name, argv) => {
      for (const expr of ['FY0001', '0001..2027']) {
        const { out, err } = await cli(july.entityId, ...argv, '--period', expr);
        expect(err, expr).toContain(`No period matches "${expr.split('..')[0]}"`);
        expect(out + err, expr).not.toContain('0000-07-01');
      }
      expect((await cli(july.entityId, ...argv, '--period', '0002')).err).toContain('0001-07-01 → 0002-06-30');
      expect((await cli(january.entityId, ...argv, '--period', '0001')).err).toContain('0001-01-01 → 0001-12-31');
    });
});

describe('an entity whose fiscal year starts in January', () => {
  it('answers what it answered', async () => {
    expect(await resolvePeriodRange(january.entityId, '2026')).toStrictEqual({
      start_date: '2026-01-01', end_date: '2026-12-31', period_name: '2026', matched_fiscal_period: false,
    });
  });

  it.each(FIVE)('%s keeps its sentence', async (_name, argv) => {
    const { err } = await cli(january.entityId, ...argv, '--period', '2026');
    expect(err).toContain('"2026" matched no single fiscal period; using the calendar range 2026-01-01 → 2026-12-31.');
    expect(err).not.toContain('fiscal year:');
  });
});

it('the calendar of an entity of another tenant is not told', async () => {
  const other = await crearInquilino('MNE-1034 another tenant');
  const range = await withTenant(other.tenantId, () => resolvePeriodRange(july.entityId, '2027'));
  expect(range).toStrictEqual({ start_date: '2027-01-01', end_date: '2027-12-31', period_name: '2027', matched_fiscal_period: false });
});
