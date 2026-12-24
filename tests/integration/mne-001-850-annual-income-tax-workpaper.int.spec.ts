import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { registerAnnualIncomeTaxWorkpaperCommand } from '../../src/cli/annual-income-tax-workpaper-command.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { recordIncomeTaxInput } from '../../src/services/fiscal/provisional-income-tax-inputs.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-850 (#1422), part 1 · THE ANNUAL ISR WORKPAPER, FROM THE TERMINAL
//
// Against a migrated Postgres: an invented legal entity posts 4,950,000.00 of
// revenue and 3,914,000.00 of expenses in 2026 (an accounting result of
// 1,036,000.00), captures the thirteen reconciling items and the PTU paid
// with `annual income-tax record`, and the pending losses of its 2025
// return with `annual figure record`'s service. The paper reads the plan's
// figures: accumulable income 5,000,000.00, deductions 3,800,000.00,
// utilidad fiscal 1,110,000.00, resultado fiscal 710,000.00, tax 213,000.00,
// PTU base 1,106,000.00. The closing entry the year-end close posts stays out.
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
    registerAnnualIncomeTaxWorkpaperCommand(p, {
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

const record = (fx: Fixture, kind: string, amount: string, year = '2026', extra: string[] = []): Promise<CliResult> =>
  cli(['annual', 'income-tax', 'record', '--year', year, '--kind', kind, '--amount', amount,
    '--source', `${kind} schedule ${year}`, '--json', ...extra], fx);
const paper = async (fx: Fixture, year = '2026'): Promise<Record<string, { amount: string | null; source: string | null }>> => {
  const r = await cli(['annual', 'income-tax', 'show', '--year', year, '--json'], fx);
  expect(r.exitCode, r.err).toBe(0);
  const rows = (JSON.parse(r.out) as { rows: Array<{ line: string; amount: string | null; source: string | null }> }).rows;
  return Object.fromEntries(rows.map((x) => [x.line, { amount: x.amount, source: x.source }]));
};
const amounts = (p: Record<string, { amount: string | null }>, lines: string[]): Record<string, string | null> =>
  Object.fromEntries(lines.map((l) => [l, p[l]?.amount ?? null]));
const itemCount = async (fx: Fixture): Promise<number> => Number((await query<{ n: string }>(
  'SELECT count(*) AS n FROM income_tax_annual_workpaper_items WHERE entity_id = $1', [fx.entityId])).rows[0].n);

async function posted(fx: Fixture, date: string, debit: string, credit: string, amount: string, closing = false): Promise<void> {
  await createJournalEntry(fx.entityId, date, closing ? JournalEntryType.CLOSING : JournalEntryType.STANDARD, 'Year 2026', [
    { account_id: fx.cuentas[debit], debit_amount: amount, credit_amount: null, description: 'Year 2026' },
    { account_id: fx.cuentas[credit], debit_amount: null, credit_amount: amount, description: 'Year 2026' },
  ], fx.userId, { autoPost: true });
}

const ITEMS: Record<string, string> = {
  inflation_adjustment_accumulable: '30000', advances_collected: '50000', advances_accumulated_before: '20000',
  non_accumulable_income: '10000', non_deductible_expenses: '60000', non_deductible_exempt_pay: '94000',
  book_depreciation: '120000', tax_depreciation: '150000', inflation_adjustment_deductible: '10000',
  book_cost_of_sales: '1000000', tax_cost_of_sales: '1010000', credit_loss_allowance: '25000',
  bad_debt_deduction: '15000', ptu_paid: '90000',
};
const RESULT = ['accumulable_income', 'authorized_deductions', 'fiscal_profit', 'fiscal_loss', 'pending_losses',
  'losses_applied', 'tax_result', 'rate', 'current_tax', 'ptu_base'];

beforeAll(async () => {
  f = await crearInquilino('MNE-001-850 · annual workpaper');
  await seedPolicies({ tenantId: f.tenantId });
  await posted(f, '2026-03-31', '1111', '4100', '4950000.0000');
  await posted(f, '2026-06-30', '6100', '1111', '3914000.0000');
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('annual income-tax show', () => {
  it('with nothing captured: the accounting result is the tax result, and the paper names what is missing', async () => {
    const r = await cli(['annual', 'income-tax', 'show', '--year', '2026'], f);
    expect(r.exitCode, r.err).toBe(0);
    expect(r.err).toContain('counted as zero');
    expect(r.err).toContain('No pending tax losses were captured from the return of 2025');
    const p = await paper(f);
    expect(amounts(p, ['book_income', 'book_expenses', 'accounting_result', 'fiscal_profit', 'tax_result', 'current_tax', 'ptu_base']))
      .toEqual({ book_income: '4950000.00', book_expenses: '3914000.00', accounting_result: '1036000.00',
        fiscal_profit: '1036000.00', tax_result: '1036000.00', current_tax: '310800.00', ptu_base: '1036000.00' });
    expect(p.book_income.source).toBe('report-service');
    expect(p.findings.source).toBe('ISR-ANNUAL-REGIME-UNDECLARED, ISR-ANNUAL-ITEMS-NOT-CAPTURED, ISR-ANNUAL-LOSSES-NOT-CAPTURED');
  }, 60_000);

  it('a dry run writes nothing, and a malformed item is refused before any query', async () => {
    const dry = await record(f, 'ptu_paid', '90000', '2026', ['--dry-run']);
    expect(dry.exitCode, dry.err).toBe(0);
    const bad = await record(f, 'depreciation', '1');
    expect(bad.exitCode).toBe(2);
    expect(await itemCount(f)).toBe(0);
  }, 60_000);

  it('the items and the losses take it to the plan\'s figures, each line with its source', async () => {
    for (const [kind, amount] of Object.entries(ITEMS)) {
      const r = await record(f, kind, amount);
      expect(r.exitCode, r.err).toBe(0);
    }
    await recordIncomeTaxInput(entityScope(f.tenantId, f.entityId), {
      kind: 'pending_tax_losses', value: '400000', sourceFiscalYear: 2025, sourceFiledOn: '2026-03-20',
      sourceDocument: 'return 2025, operation 000111', updatedThrough: '2026-06', recordedBy: f.userId,
    });
    const p = await paper(f);
    expect(amounts(p, RESULT)).toEqual({
      accumulable_income: '5000000.00', authorized_deductions: '3800000.00', fiscal_profit: '1110000.00', fiscal_loss: '0.00',
      pending_losses: '400000.00', losses_applied: '400000.00', tax_result: '710000.00', rate: '0.3000',
      current_tax: '213000.00', ptu_base: '1106000.00',
    });
    expect(p.tax_depreciation).toEqual({ amount: '150000.0000', source: 'tax_depreciation schedule 2026' });
    expect(p.pending_losses.source).toContain('return 2025, operation 000111');
    expect(p.findings.source).toBe('ISR-ANNUAL-REGIME-UNDECLARED');
  }, 120_000);

  it('a correction is a new capture in force, the old one kept; the table refuses UPDATE', async () => {
    expect((await record(f, 'non_deductible_expenses', '70000')).exitCode).toBe(0);
    expect(amounts(await paper(f), ['authorized_deductions', 'tax_result', 'ptu_base']))
      .toEqual({ authorized_deductions: '3790000.00', tax_result: '720000.00', ptu_base: '1116000.00' });
    expect(await itemCount(f)).toBe(15);
    await expect(query('UPDATE income_tax_annual_workpaper_items SET amount = 0 WHERE entity_id = $1', [f.entityId]))
      .rejects.toThrow(/append-only/);
  }, 60_000);

  it('the closing entry stays out of the accounting result', async () => {
    await posted(f, '2026-12-31', '4100', '3300', '4950000.0000', true);
    expect(amounts(await paper(f), ['book_income'])).toEqual({ book_income: '4950000.00' });
  }, 60_000);

  it('losses from a return older than the previous year withhold the resultado fiscal and the tax, not the PTU base', async () => {
    const old = await crearEntidadHermana(f, 'MNE-001-850 · stale losses');
    await recordIncomeTaxInput(entityScope(old.tenantId, old.entityId), {
      kind: 'pending_tax_losses', value: '100000', sourceFiscalYear: 2024, sourceFiledOn: '2025-03-20',
      sourceDocument: 'return 2024', updatedThrough: '2025-06', recordedBy: old.userId,
    });
    const p = await paper(old);
    expect(amounts(p, ['fiscal_profit', 'tax_result', 'current_tax', 'ptu_base']))
      .toEqual({ fiscal_profit: '0.00', tax_result: null, current_tax: null, ptu_base: '0.00' });
    expect(p.findings.source).toContain('ISR-ANNUAL-LOSSES-STALE');
  }, 120_000);

  it('from 2027, above the art. 78-A threshold the tax figures are withheld, unless the panel excludes the entity', async () => {
    const big = await crearEntidadHermana(f, 'MNE-001-850 · above 50 million');
    expect((await record(big, 'inflation_adjustment_accumulable', '60000000', '2027')).exitCode).toBe(0);
    const p = await paper(big, '2027');
    expect(amounts(p, ['accumulable_income', 'fiscal_profit', 'tax_result', 'current_tax', 'ptu_base']))
      .toEqual({ accumulable_income: '60000000.00', fiscal_profit: null, tax_result: null, current_tax: null, ptu_base: '60000000.00' });
    expect(p.findings.source).toContain('ISR-ANNUAL-DEDUCTION-CONTROL-NOT-APPLIED');
    // The same income in 2026, before the chapter, computes as always.
    expect((await record(big, 'inflation_adjustment_accumulable', '60000000', '2026')).exitCode).toBe(0);
    expect(amounts(await paper(big, '2026'), ['tax_result'])).toEqual({ tax_result: '60000000.00' });

    await resolvePolicy({ tenantId: big.tenantId, entityId: big.entityId },
      'isr_deduction_control_exclusion', 'fr_vi_under_five_years', big.userId);
    const excluded = await paper(big, '2027');
    expect(amounts(excluded, ['tax_result', 'current_tax'])).toEqual({ tax_result: '60000000.00', current_tax: '18000000.00' });
    expect(excluded.findings.source).toContain('ISR-ANNUAL-DEDUCTION-CONTROL-EXCLUDED');
  }, 180_000);

  it('a regime other than 601 is refused', async () => {
    const resico = await crearEntidadHermana(f, 'MNE-001-850 · RESICO');
    await query(`UPDATE legal_entities SET tax_regime = '626' WHERE id = $1`, [resico.entityId]);
    const r = await cli(['annual', 'income-tax', 'show', '--year', '2026'], resico);
    expect(r.exitCode).toBe(4);
    expect(r.err).toContain('regime 626');
  }, 120_000);
});
