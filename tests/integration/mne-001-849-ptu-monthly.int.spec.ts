import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { registerPtuCommand } from '../../src/cli/ptu-command.js';
import { postJournalEntry, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { liveClose } from '../../src/services/payroll/mx/ptu-distribution.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-849 (#111, point 5 of the plan) · THE MONTHLY PTU, FROM THE TERMINAL
//
// `ptu accrue` against a migrated Postgres. With `provision_ptu_mensual` =
// `si` an estimate of 96,000.00 drafts 8,000.00 a month against 6117 / 2205;
// once the twelve are posted, `ptu close` with the figures of the plan (PTU
// 110,600.00) proposes the true-up of 14,600.00. A monthly accrual reversed
// does not count as provisioned: the true-up rises by its 8,000.00. Nothing
// posts by itself: the test posts the months as a person would, with
// `entry post`'s service. The entity, the figures and the estimate are
// invented; the `ptu.rate` row is the one migration 353 loads.
// ============================================================

let f: Fixture;
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };

interface CliResult { exitCode?: number; out: string; err: string }

async function cli(argv: string[], fx: Fixture): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerPtuCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [fx.userId])).rows[0].email;
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', fx.entityId, '-t', fx.tenantId, '-u', email]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

const accrue = (month: number, estimate = '96000', extra: string[] = []): string[] =>
  ['ptu', 'accrue', '--period', `2026-${String(month).padStart(2, '0')}`, '--estimated-ptu', estimate, '--json', ...extra];
const close = (): string[] => [
  'ptu', 'close', '--year', '2026', '--accumulable-income=5000000', '--authorized-deductions=3800000',
  '--non-deductible-exempt-pay=94000', '--source=Annual computation 2026, working file v3', '--json',
];
interface Row { outcome: string; entry_number: string | null; entry_status: string | null; monthly?: string; estimated_ptu?: string; ptu?: string; provisioned?: string; adjustment?: string }
const rowOf = (r: CliResult): Row => (JSON.parse(r.out) as { rows: Row[] }).rows[0];

async function monthlyOn(fx: Fixture): Promise<void> {
  enterTenant(fx.tenantId);
  await resolvePolicy({ tenantId: fx.tenantId, entityId: fx.entityId }, 'provision_ptu_mensual', 'si', fx.userId,
    'the firm provisions PTU monthly over its estimate');
}

async function withPeriod13(fx: Fixture): Promise<void> {
  await query(
    `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, period_type, status)
     VALUES ($1, $2, $3, 13, 'Year-end adjustments 2026', '2026-12-31', '2026-12-31', 'adjustment', 'open')`,
    [uuidv4(), fx.fiscalYearId, fx.entityId]
  );
}

interface Stored { id: string; entry_number: string; status: string; entry_date: string; fiscal_period_id: string; lines: Array<{ code: string; debit: string | null; credit: string | null; meta: Record<string, unknown> }> }
async function monthlyEntries(fx: Fixture): Promise<Stored[]> {
  return (await query<Stored>(
    `SELECT je.id, je.entry_number, je.status, to_char(je.entry_date, 'YYYY-MM-DD') AS entry_date, je.fiscal_period_id,
            json_agg(json_build_object('code', a.code, 'debit', jel.debit_amount::text, 'credit', jel.credit_amount::text,
                     'meta', jel.tags->'calculation_metadata') ORDER BY jel.line_number) AS lines
       FROM journal_entries je JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
       JOIN accounts a ON a.id = jel.account_id
      WHERE je.entity_id = $1 AND je.source_type = 'ptu_monthly_accrual'
      GROUP BY je.id ORDER BY je.entry_date, je.created_at`,
    [fx.entityId]
  )).rows;
}

/** Twelve months of 8,000.00, each drafted by `ptu accrue` and posted as a person would. */
async function twelveMonthsPosted(fx: Fixture): Promise<Stored[]> {
  for (let m = 1; m <= 12; m++) {
    const r = await cli(accrue(m), fx);
    expect(r.exitCode, r.err).toBe(0);
  }
  const entries = await monthlyEntries(fx);
  for (const e of entries) await postJournalEntry(e.id, fx.userId);
  return entries;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-849 · ptu accrue');
  await seedPolicies({ tenantId: f.tenantId });
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('ptu accrue', () => {
  it('with provision_ptu_mensual at its default (no) it refuses, naming the key, and writes nothing', async () => {
    const r = await cli(accrue(3), f);
    expect(r.exitCode).toBe(4);
    expect(r.err).toContain('provision_ptu_mensual');
    expect(r.err).toContain('mnemosine pending define provision_ptu_mensual si');
    expect(await monthlyEntries(f)).toEqual([]);
  }, 60_000);

  it('with si, the dry run shows 8,000.00 and writes nothing', async () => {
    await monthlyOn(f);
    const dry = await cli(accrue(3, '96000', ['--dry-run']), f);
    expect(dry.exitCode, dry.err).toBe(0);
    expect(rowOf(dry)).toMatchObject({ outcome: 'dry_run', estimated_ptu: '96000.00', monthly: '8000.00', entry_number: null });
    expect(await monthlyEntries(f)).toEqual([]);
  }, 60_000);

  it('leaves one draft at the end of the month in its period, DR 6117 / CR 2205 8,000.00, with the estimate', async () => {
    const run = await cli(accrue(3), f);
    expect(run.exitCode, run.err).toBe(0);
    expect(rowOf(run)).toMatchObject({ outcome: 'proposed', monthly: '8000.00', entry_status: 'draft' });
    const [entry] = await monthlyEntries(f);
    expect(entry).toMatchObject({
      status: 'draft', entry_date: '2026-03-31', fiscal_period_id: f.periodos[3], entry_number: rowOf(run).entry_number,
    });
    expect(entry.lines.map(({ code, debit, credit }) => ({ code, debit, credit }))).toEqual([
      { code: '6117', debit: '8000.0000', credit: null },
      { code: '2205', debit: null, credit: '8000.0000' },
    ]);
    expect(entry.lines[0].meta).toEqual({
      period: '2026-03', estimated_ptu: '96000.00', fraction: '1/12', monthly: '8000.00',
      policy: { key: 'provision_ptu_mensual', value: 'si' },
    });
  }, 60_000);

  it('the same estimate again finds the draft; another is refused naming it; another month is its own', async () => {
    const [entry] = await monthlyEntries(f);
    const again = await cli(accrue(3), f);
    expect(again.exitCode, again.err).toBe(0);
    expect(rowOf(again)).toMatchObject({ outcome: 'exists', entry_number: entry.entry_number, monthly: '8000.00' });
    const other = await cli(accrue(3, '120000'), f);
    expect(other.exitCode).toBe(4);
    expect(other.err).toContain(`mnemosine entry void ${entry.entry_number}`);
    expect(await monthlyEntries(f)).toHaveLength(1);
    const april = await cli(accrue(4, '120000'), f);
    expect(rowOf(april)).toMatchObject({ outcome: 'proposed', monthly: '10000.00' });
    expect(await monthlyEntries(f)).toHaveLength(2);
  }, 60_000);

  it('ptu close refuses while a monthly accrual of the year is still a draft, naming it', async () => {
    await withPeriod13(f);
    const drafts = (await monthlyEntries(f)).map((e) => e.entry_number);
    const r = await cli(close(), f);
    expect(r.exitCode).toBe(4);
    for (const n of drafts) expect(r.err).toContain(n);
  }, 60_000);
});

describe('the close after the months (the case of the plan)', () => {
  it('twelve posted months of 8,000.00 leave the true-up of 14,600.00 at close', async () => {
    const fx = await crearEntidadHermana(f, 'MNE-001-849 · twelve months');
    await monthlyOn(fx);
    await withPeriod13(fx);
    expect(await twelveMonthsPosted(fx)).toHaveLength(12);
    const r = await cli(close(), fx);
    expect(r.exitCode, r.err).toBe(0);
    expect(rowOf(r)).toMatchObject({ outcome: 'proposed', ptu: '110600.00', provisioned: '96000.0000', adjustment: '14600.00' });
  }, 300_000);

  it('a reversed monthly accrual does not count: the true-up rises by 8,000.00 to 22,600.00', async () => {
    const fx = await crearEntidadHermana(f, 'MNE-001-849 · one month reversed');
    await monthlyOn(fx);
    await withPeriod13(fx);
    const months = await twelveMonthsPosted(fx);
    await reverseJournalEntry(months[5].id, fx.userId, { reason: 'June accrual booked twice', reversalDate: '2026-06-30' });
    const r = await cli(close(), fx);
    expect(r.exitCode, r.err).toBe(0);
    expect(rowOf(r)).toMatchObject({ provisioned: '88000.0000', adjustment: '22600.00' });
  }, 300_000);

  it('that reversal reversed too, the month counts again: neither command drafts it a second time (MNE-001-1433)', async () => {
    const fx = await crearEntidadHermana(f, 'MNE-001-849 · one month put back');
    await monthlyOn(fx);
    await withPeriod13(fx);
    const months = await twelveMonthsPosted(fx);
    /** The entry reversed and put back, which leaves the ledger as it was. */
    const andBack = async (id: string, day: string) => {
      const mirror = await reverseJournalEntry(id, fx.userId, { reason: 'taken for a duplicate', reversalDate: day });
      await reverseJournalEntry(mirror.id, fx.userId, { reason: 'it was not one', reversalDate: day });
    };
    await andBack(months[5].id, '2026-06-30');
    const june = await cli(accrue(6), fx);
    expect(rowOf(june)).toMatchObject({ outcome: 'exists', entry_number: months[5].entry_number });
    const first = rowOf(await cli(close(), fx));
    expect(first).toMatchObject({ outcome: 'proposed', provisioned: '96000.0000', adjustment: '14600.00' });

    const { rows: [trueUp] } = await query<{ id: string }>(
      'SELECT id FROM journal_entries WHERE entity_id = $1 AND entry_number = $2', [fx.entityId, first.entry_number]
    );
    await postJournalEntry(trueUp.id, fx.userId);
    await andBack(trueUp.id, '2026-12-31');
    expect(rowOf(await cli(close(), fx))).toMatchObject({ outcome: 'exists', entry_number: first.entry_number });
    expect(await withTransaction((client) => liveClose(client, fx.entityId, 2026))).toMatchObject({ entry_number: first.entry_number, status: 'posted' });
  }, 300_000);
});
