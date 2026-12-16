import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { registerPtuCommand } from '../../src/cli/ptu-command.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-889 (#1419) · THE PTU AT CLOSE, CAPPED BY LFT ART. 127 FR. VIII
//
// The case of the acceptance, against a migrated Postgres: the base is
// 1,106,000.00 and the PTU 110,600.00; the distribution with the per-worker
// caps gives 80,000.00, so a gross draft carries 30,600.00 of liability more.
// `--capped-amount 80000.00 --cap-source "<sheet>"` drafts 80,000.00 less what
// the year provisioned and keeps both figures and the source; without the
// flag the draft is the gross one, as before, with the finding
// PTU-CAP-NOT-APPLIED. Under `ptu_provision_cap = capped_amount_required` the
// close refuses without the figure. The entity and the figures are invented;
// the `ptu.rate` row is the one migration 353 loads.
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

const SHEET = 'PTU distribution sheet 2026, v2';
const FIGURES = {
  'accumulable-income': '5000000', 'authorized-deductions': '3800000',
  'non-deductible-exempt-pay': '94000', source: 'Annual computation 2026, working file v3',
};
const close = (change: Record<string, string> = {}, extra: string[] = []): string[] => [
  'ptu', 'close', '--year', '2026',
  ...Object.entries({ ...FIGURES, ...change }).map(([k, v]) => `--${k}=${v}`), '--json', ...extra,
];
const capped = (amount = '80000.00', extra: string[] = []): string[] => close({ 'capped-amount': amount, 'cap-source': SHEET }, extra);
interface Row {
  outcome: string; entry_number: string | null; ptu: string; provisioned: string; adjustment: string;
  provision_cap: string; capped_amount: string | null; cap_source: string | null; findings: string[];
}
const rowOf = (r: CliResult): Row => (JSON.parse(r.out) as { rows: Row[] }).rows[0];

async function withPeriod13(fx: Fixture): Promise<void> {
  await query(
    `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, period_type, status)
     VALUES ($1, $2, $3, 13, 'Year-end adjustments 2026', '2026-12-31', '2026-12-31', 'adjustment', 'open')`,
    [uuidv4(), fx.fiscalYearId, fx.entityId]
  );
}

async function sister(name: string): Promise<Fixture> {
  const s = await crearEntidadHermana(f, `MNE-001-889 · ${name}`);
  await withPeriod13(s);
  return s;
}

interface Stored { entry_number: string; status: string; description: string; lines: Array<{ code: string; debit: string | null; credit: string | null; meta: Record<string, unknown> }> }
async function ptuEntries(fx: Fixture): Promise<Stored[]> {
  return (await query<Stored>(
    `SELECT je.entry_number, je.status, je.description,
            json_agg(json_build_object('code', a.code, 'debit', jel.debit_amount::text, 'credit', jel.credit_amount::text,
                     'meta', jel.tags->'calculation_metadata') ORDER BY jel.line_number) AS lines
       FROM journal_entries je JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
       JOIN accounts a ON a.id = jel.account_id
      WHERE je.entity_id = $1 AND je.source_type = 'ptu_provision'
      GROUP BY je.id ORDER BY je.created_at`,
    [fx.entityId]
  )).rows;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-889 · ptu close capped');
  await seedPolicies({ tenantId: f.tenantId });
  await withPeriod13(f);
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('ptu close, gross or capped by LFT art. 127 fr. VIII', () => {
  it('without the flag the draft is the gross 110,600.00, as before, and says the cap was not applied', async () => {
    const gross = await sister('gross');
    const run = await cli(close(), gross);
    expect(run.exitCode, run.err).toBe(0);
    expect(rowOf(run)).toMatchObject({
      outcome: 'proposed', ptu: '110600.00', adjustment: '110600.00', provision_cap: 'gross',
      capped_amount: null, cap_source: null,
    });
    // Beside the fixture's own (no regime declared, no earlier year).
    expect(rowOf(run).findings).toContain('PTU-CAP-NOT-APPLIED');
    const [entry] = await ptuEntries(gross);
    expect(entry.description).toBe('PTU of 2026 (LFT art. 120, LISR art. 9)');
    expect(entry.lines.map((l) => [l.code, l.debit, l.credit])).toEqual([['6117', '110600.0000', null], ['2205', null, '110600.0000']]);
    expect(entry.lines[0].meta).toMatchObject({ ptu: '110600.00', adjustment: '110600.00', provision_cap: 'gross' });
    expect(entry.lines[0].meta).not.toHaveProperty('cap');

    const told = await cli(close({}, ['--dry-run']).filter((a) => a !== '--json'), gross);
    expect(told.err).toContain('LFT art. 127 fr. VIII');
    expect(told.err).toContain('--capped-amount');
  }, 120_000);

  it('with --capped-amount 80000.00 the draft is 80,000.00, 30,600.00 less, and keeps both figures and the source', async () => {
    const run = await cli(capped(), f);
    expect(run.exitCode, run.err).toBe(0);
    expect(rowOf(run)).toMatchObject({
      outcome: 'proposed', ptu: '110600.00', adjustment: '80000.00', provision_cap: 'capped',
      capped_amount: '80000.00', cap_source: SHEET,
    });
    expect(rowOf(run).findings).not.toContain('PTU-CAP-NOT-APPLIED');
    const [entry] = await ptuEntries(f);
    expect(entry.status).toBe('draft');
    expect(entry.description).toBe('PTU of 2026, capped by LFT art. 127 fr. VIII (LFT art. 120, LISR art. 9)');
    expect(entry.lines.map((l) => [l.code, l.debit, l.credit])).toEqual([['6117', '80000.0000', null], ['2205', null, '80000.0000']]);
    expect(entry.lines[0].meta).toMatchObject({
      base: '1106000.0000', ptu: '110600.00', provisioned: '0.0000', adjustment: '80000.00',
      provision_cap: 'capped', cap: { amount: '80000.00', source: SHEET },
    });
  }, 60_000);

  it('the same capped figure again finds the draft; another one, or none, is refused naming it', async () => {
    const [entry] = await ptuEntries(f);
    const again = await cli(capped(), f);
    expect(again.exitCode, again.err).toBe(0);
    expect(rowOf(again)).toMatchObject({ outcome: 'exists', entry_number: entry.entry_number, capped_amount: '80000.00' });
    for (const other of [capped('85000.00'), close()]) {
      const r = await cli(other, f);
      expect(r.exitCode).toBe(4);
      expect(r.err).toContain(`mnemosine entry void ${entry.entry_number}`);
    }
    expect(await ptuEntries(f)).toHaveLength(1);
  }, 60_000);

  it('after 96,000.00 provisioned by the months, the capped close reverses 16,000.00', async () => {
    const over = await sister('provisioned over the cap');
    await createJournalEntry(over.entityId, '2026-06-30', JournalEntryType.ADJUSTING, 'PTU provision to date', [
      { account_id: over.cuentas['6117'], debit_amount: '96000.0000', credit_amount: null, description: 'PTU' },
      { account_id: over.cuentas['2205'], debit_amount: null, credit_amount: '96000.0000', description: 'PTU' },
    ], over.userId, { autoPost: true });
    const run = await cli(capped(), over);
    expect(run.exitCode, run.err).toBe(0);
    expect(rowOf(run)).toMatchObject({ provisioned: '96000.0000', adjustment: '-16000.00', capped_amount: '80000.00' });
    expect((await ptuEntries(over))[0].lines.map((l) => [l.code, l.debit, l.credit])).toEqual(
      [['2205', '16000.0000', null], ['6117', null, '16000.0000']]);
  }, 120_000);

  it('a capped figure above the gross PTU is refused, and nothing is written', async () => {
    const above = await sister('cap above gross');
    const r = await cli(capped('110600.01'), above);
    expect(r.exitCode).toBe(4);
    expect(r.err).toContain('--capped-amount 110600.01 is above the PTU of the year, 110600.00');
    expect(await ptuEntries(above)).toEqual([]);
  }, 120_000);

  it('under ptu_provision_cap = capped_amount_required the close refuses without the figure, and drafts with it', async () => {
    const required = await sister('capped amount required');
    await resolvePolicy({ tenantId: required.tenantId, entityId: required.entityId }, 'ptu_provision_cap', 'capped_amount_required', 'mne-001-889@test');
    const refused = await cli(close(), required);
    expect(refused.exitCode).toBe(4);
    expect(refused.err).toContain('ptu_provision_cap');
    expect(refused.err).toContain('--capped-amount');
    expect(await ptuEntries(required)).toEqual([]);

    const run = await cli(capped(), required);
    expect(run.exitCode, run.err).toBe(0);
    expect(rowOf(run)).toMatchObject({ outcome: 'proposed', adjustment: '80000.00', provision_cap: 'capped' });
  }, 120_000);
});
