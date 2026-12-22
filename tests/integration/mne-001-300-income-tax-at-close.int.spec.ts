import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import { registerIncomeTaxProvisionCommand } from '../../src/cli/income-tax-provision-command.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { INCOME_TAX_DRAFT_PRODUCER } from '../../src/services/accruals/income-tax-provision-link.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-300 (#111, option (b)), part 1 · THE INCOME TAX OF THE YEAR, FROM
// THE TERMINAL
//
// `annual income-tax close` against a migrated Postgres, with the hand
// figures of the plan: a fiscal result of 710,000.00 at 30 % (LISR art. 9,
// the row migration 166 seeds) causes 213,000.00; with 150,000.00 of
// provisional payments the return asks for 63,000.00. The proposal is ONE
// draft for `mnemosine review`, DR 6410 / CR 2130, with the figures and their
// source in `calculation_metadata`; the command posts nothing, and the
// approved draft lands in period 13 as an adjusting entry. The entity and the
// figures are invented. The last case deletes the rate row to see the refusal
// (MNE-001-1036), and `apartarCatalogos` gives the table back as it was.
// ============================================================

apartarCatalogos('legal_parameters');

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
    registerIncomeTaxProvisionCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', fx.entityId, '-t', fx.tenantId, '-u', await emailOf(fx)]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

const emailOf = async (fx: Fixture): Promise<string> =>
  (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [fx.userId])).rows[0].email;

const FIGURES = { 'taxable-result': '710000', 'provisional-payments': '150000', source: 'Annual computation 2026, working file v3' };
const close = (change: Record<string, string> = {}, extra: string[] = []): string[] => [
  'annual', 'income-tax', 'close', '--year', '2026',
  ...Object.entries({ ...FIGURES, ...change }).map(([k, v]) => `--${k}=${v}`), '--json', ...extra,
];
interface Row {
  outcome: string; draft_id: string | null; current_tax: string; recognized: string; adjustment: string;
  net_payable: string; payable_after: string; findings: string[];
}
const rowOf = (r: CliResult): Row => (JSON.parse(r.out) as { rows: Row[] }).rows[0];

/** Period 13, which `ensureFiscalYear` creates and the fixture does not. */
async function withPeriod13(fx: Fixture): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, period_type, status)
     VALUES ($1, $2, $3, 13, 'Year-end adjustments 2026', '2026-12-31', '2026-12-31', 'adjustment', 'open')`,
    [id, fx.fiscalYearId, fx.entityId]
  );
  return id;
}

interface StoredLine { account_code: string; debit?: number; credit?: number }
interface StoredDraft {
  id: string; status: string; ai_model: string; user_request: string | null; journal_entry_id: string | null;
  payload: { entry_date: string; reference: string; lines: StoredLine[]; calculation_metadata: Record<string, unknown> };
}
const drafts = async (fx: Fixture): Promise<StoredDraft[]> =>
  (await query<StoredDraft>(
    `SELECT id, status, ai_model, user_request, journal_entry_id, payload FROM ai_drafts
      WHERE tenant_id = $1 AND entity_id = $2 ORDER BY created_at`,
    [fx.tenantId, fx.entityId]
  )).rows;
const entryCount = async (fx: Fixture): Promise<number> =>
  Number((await query<{ n: string }>('SELECT count(*) AS n FROM journal_entries WHERE entity_id = $1', [fx.entityId])).rows[0].n);
const sides = (d: StoredDraft): Array<[string, number | null, number | null]> =>
  d.payload.lines.map((l) => [l.account_code, l.debit ?? null, l.credit ?? null]);

async function posted(fx: Fixture, date: string, debit: string, credit: string, amount: string): Promise<void> {
  await createJournalEntry(fx.entityId, date, JournalEntryType.STANDARD, 'Income tax during the year', [
    { account_id: fx.cuentas[debit], debit_amount: amount, credit_amount: null, description: 'ISR' },
    { account_id: fx.cuentas[credit], debit_amount: null, credit_amount: amount, description: 'ISR' },
  ], fx.userId, { autoPost: true });
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-300 · annual income-tax close');
  await seedPolicies({ tenantId: f.tenantId });
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('annual income-tax close', () => {
  it('a new entity gets 6410 and the two roles', () => {
    expect(f.roles.isr_por_pagar).toBe(f.cuentas['2130']);
    expect(f.roles.isr_causado_gasto).toBe(f.cuentas['6410']);
  });

  it('refuses without period 13 and writes nothing', async () => {
    const noPeriod = await cli(close(), f);
    expect(noPeriod.exitCode).toBe(4);
    expect(noPeriod.err).toContain('year-end adjustment period (13)');
    expect(await drafts(f)).toEqual([]);
  }, 60_000);

  it('the dry run shows 213,000.00 caused and 63,000.00 to pay, and writes nothing', async () => {
    await withPeriod13(f);
    const dry = await cli(close({}, ['--dry-run']), f);
    expect(dry.exitCode, dry.err).toBe(0);
    expect(rowOf(dry)).toMatchObject({
      outcome: 'dry_run', current_tax: '213000.00', recognized: '0.0000', adjustment: '213000.00', net_payable: '63000.00', draft_id: null,
    });
    expect(await drafts(f)).toEqual([]);
    expect(await entryCount(f)).toBe(0);
  }, 60_000);

  it('leaves one draft for review, DR 6410 / CR 2130, with the figures and their source, and posts nothing', async () => {
    const run = await cli(close(), f);
    expect(run.exitCode, run.err).toBe(0);
    // No provisional payment went through 2130, so it would hold the whole
    // 213,000.00 and not the 63,000.00 the return asks for: said, not hidden.
    expect(rowOf(run)).toMatchObject({ outcome: 'proposed', payable_after: '213000.00', net_payable: '63000.00' });
    // The fixture's entity declares no regime, which is said too.
    expect(rowOf(run).findings).toEqual(
      ['ISR-PROVISION-REGIME-UNDECLARED', 'ISR-PROVISION-PAYABLE-DIFFERS', 'ISR-PROVISION-DEFERRED-NOT-INCLUDED']);
    const [draft, ...rest] = await drafts(f);
    expect(rest).toEqual([]);
    expect(draft).toMatchObject({
      id: rowOf(run).draft_id, status: 'pending_review', ai_model: INCOME_TAX_DRAFT_PRODUCER,
      user_request: FIGURES.source, journal_entry_id: null,
    });
    expect(draft.payload).toMatchObject({ entry_date: '2026-12-31', reference: 'income-tax-provision:2026' });
    expect(sides(draft)).toEqual([['6410', 213000, null], ['2130', null, 213000]]);
    expect(draft.payload.calculation_metadata).toMatchObject({
      year: 2026, current_tax: '213000.00', recognized: '0.0000', adjustment: '213000.00', net_payable: '63000.00',
      figures: { taxable_result: '710000.0000', provisional_payments: '150000.0000', source: FIGURES.source },
      rate: { key: 'income_tax.corporate_rate', value: '0.3000' },
      deferred_tax: 'not_included',
    });
    expect(await entryCount(f)).toBe(0);
  }, 60_000);

  it('the same figures again find the draft; other figures are refused naming it', async () => {
    const [draft] = await drafts(f);
    const again = await cli(close(), f);
    expect(again.exitCode, again.err).toBe(0);
    expect(rowOf(again)).toMatchObject({ outcome: 'exists', draft_id: draft.id, current_tax: '213000.00' });
    const other = await cli(close({ 'taxable-result': '800000' }), f);
    expect(other.exitCode).toBe(4);
    expect(other.err).toContain(draft.id);
    expect(other.err).toContain('mnemosine review');
    expect(await drafts(f)).toHaveLength(1);
  }, 60_000);

  it('approved in review, it posts into period 13 as an adjusting entry; then only a true-up is left to propose', async () => {
    const [draft] = await drafts(f);
    const ctx = { tenantId: f.tenantId, entityId: f.entityId } as Parameters<typeof approveDraft>[0];
    const { entryId } = await approveDraft(ctx, draft.id, { userId: f.userId, email: await emailOf(f) });
    const { rows: [entry] } = await query<{ status: string; entry_type: string; period_number: number; source_type: string }>(
      `SELECT je.status, je.entry_type, fp.period_number, je.source_type
         FROM journal_entries je JOIN fiscal_periods fp ON fp.id = je.fiscal_period_id WHERE je.id = $1`,
      [entryId]
    );
    expect(entry).toEqual({ status: 'posted', entry_type: 'adjusting', period_number: 13, source_type: 'ai_draft' });

    const nothing = await cli(close(), f);
    expect(nothing.exitCode, nothing.err).toBe(0);
    expect(rowOf(nothing)).toMatchObject({ outcome: 'nothing_to_propose', recognized: '213000.0000', adjustment: '0.00', draft_id: null });
    // A fiscal result of 800,000.00 causes 240,000.00: 27,000.00 more than the books hold.
    const more = await cli(close({ 'taxable-result': '800000' }), f);
    expect(more.exitCode, more.err).toBe(0);
    expect(rowOf(more)).toMatchObject({ outcome: 'proposed', current_tax: '240000.00', recognized: '213000.0000', adjustment: '27000.00' });
    const all = await drafts(f);
    expect(all).toHaveLength(2);
    expect(sides(all[1])).toEqual([['6410', 27000, null], ['2130', null, 27000]]);
    expect(await entryCount(f)).toBe(1);
  }, 120_000);

  it('after 230,000.00 charged and 150,000.00 paid through 2130, the draft takes 17,000.00 back and 2130 ends at 63,000.00', async () => {
    const over = await crearEntidadHermana(f, 'MNE-001-300 · charged over');
    await withPeriod13(over);
    await posted(over, '2026-06-30', '6410', '2130', '230000.0000');
    await posted(over, '2026-07-17', '2130', '1111', '150000.0000');
    const down = await cli(close(), over);
    expect(down.exitCode, down.err).toBe(0);
    expect(rowOf(down)).toMatchObject({
      outcome: 'proposed', recognized: '230000.0000', adjustment: '-17000.00', payable_after: '63000.00', net_payable: '63000.00',
    });
    expect(rowOf(down).findings).toEqual(['ISR-PROVISION-REGIME-UNDECLARED', 'ISR-PROVISION-DEFERRED-NOT-INCLUDED']);
    expect(sides((await drafts(over))[0])).toEqual([['2130', 17000, null], ['6410', null, 17000]]);
  }, 180_000);

  it('a regime other than 601 is refused', async () => {
    const resico = await crearEntidadHermana(f, 'MNE-001-300 · RESICO');
    await withPeriod13(resico);
    await query(`UPDATE legal_entities SET tax_regime = '626' WHERE id = $1`, [resico.entityId]);
    const r = await cli(close(), resico);
    expect(r.exitCode).toBe(4);
    expect(r.err).toContain('tax regime 626');
    expect(await drafts(resico)).toEqual([]);
  }, 120_000);

  // MNE-001-1036 · Last, because it deletes the migrated row; `apartarCatalogos`
  // restores it. The refusal is the shared one of a legal parameter with no row
  // in force (MNE-001-326), with the same exit code, not a key of its own.
  it('without the corporate rate row the close refuses by the shared key, naming the loader, and writes nothing', async () => {
    const bare = await crearEntidadHermana(f, 'MNE-001-1036 · no rate row');
    await withPeriod13(bare);
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'MX' AND key = 'income_tax.corporate_rate'`);
    const r = await cli(close(), bare);
    expect(r.exitCode).toBe(4);
    expect(r.err).toContain('The legal parameter income_tax.corporate_rate of MX has no figure in force on 2026-12-31');
    expect(r.err).toContain('no row of it was ever loaded');
    expect(r.err).toContain('Load the law with `npm run migrate`');
    expect(await drafts(bare)).toEqual([]);
    expect(await entryCount(bare)).toBe(0);
  }, 120_000);
});
