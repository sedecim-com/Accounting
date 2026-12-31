import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Command } from 'commander';
import Decimal from 'decimal.js';
import pg from 'pg';
import { config } from '../../src/config/index.js';
import { closeDatabase, query, withTenant } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { registerAnnualFigureCommand } from '../../src/cli/annual-figure-command.js';
import { registerAnnualIncomeTaxWorkpaperCommand } from '../../src/cli/annual-income-tax-workpaper-command.js';
import { buildAnnualIncomeTaxWorkpaper, recordWorkpaperItem } from '../../src/services/fiscal/annual-income-tax.js';
import { generateFilingWorkpaper } from '../../src/services/fiscal/filing-workpaper.js';
import { recordPendingLoss } from '../../src/services/fiscal/pending-tax-losses.js';
import { lastFiledAnnualReturnYear, recordIncomeTaxInput } from '../../src/services/fiscal/provisional-income-tax-inputs.js';
import { buildProvisionalIncomeTaxWorkpaper, settleProvisionalIncomeTax } from '../../src/services/fiscal/provisional-income-tax.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { t } from '../../src/i18n/index.js';
import type { KeyedText } from '../../src/utils/errors.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { APP_ROLE, asTheApp } from './helpers/as-the-app.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-921 (#1388) · THE PENDING TAX LOSSES BY YEAR OF ORIGIN
//
// Two invented losses, 2016 for 100,000.00 and 2023 for 50,000.00, already
// updated to the month each paper asks for. LISR art. 57 gives each one ten
// years: 2026 applies the two, 150,000.00, and warns that 2016 is in its last
// year; 2027 applies 50,000.00 and names 2016 as left out. With a profit of
// 120,000.00 in 2026 the oldest goes first: 2016 is used up and 30,000.00 of
// 2023 are left. The annual paper and the provisional one read the same.
// ============================================================

let f: Fixture;
let other: Fixture;
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };
const scope = (fx: Fixture) => entityScope(fx.tenantId, fx.entityId);

interface CliResult { exitCode?: number; out: string; err: string }
async function cli(fx: Fixture, ...argv: string[]): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const [write, writeErr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  const { rows: [user] } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [fx.userId]);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    const deps = {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    };
    registerAnnualFigureCommand(p, deps);
    registerAnnualIncomeTaxWorkpaperCommand(p, deps);
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', fx.entityId, '-t', fx.tenantId, '-u', user.email]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}
const rowsOf = (r: CliResult): Array<Record<string, unknown>> => (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows;

const company = (name: string): Promise<Fixture> => crearEntidadHermana(f, `MNE-001-921 · ${name}`);
const returnOf = (year: number) => ({ sourceFiscalYear: year, sourceFiledOn: `${year + 1}-03-20`, sourceDocument: `return of ${year}` });
const lose = (fx: Fixture, lossYear: number, value: string, year = 2025, updatedThrough = `${year + 1}-06`) =>
  recordPendingLoss(scope(fx), { lossYear, value, updatedThrough, ...returnOf(year), recordedBy: fx.userId });
const single = (fx: Fixture, value: string, year = 2025, updatedThrough = `${year + 1}-06`) =>
  recordIncomeTaxInput(scope(fx), { kind: 'pending_tax_losses', value, updatedThrough, ...returnOf(year), recordedBy: fx.userId });
/** The fiscal profit of a year, through the one item that adds income. */
const profit = (fx: Fixture, amount: string, year = 2026) => recordWorkpaperItem(scope(fx),
  { year, kind: 'inflation_adjustment_accumulable', amount, source: 'Schedule', recordedBy: fx.userId });
const annual = (fx: Fixture, year = 2026) => buildAnnualIncomeTaxWorkpaper(scope(fx), year);
const july = (fx: Fixture, year = 2026) => buildProvisionalIncomeTaxWorkpaper({
  tenantId: fx.tenantId, entityId: fx.entityId, year, month: 7, ptuPaidInYear: '0' });
/** The INPC series the case reads, and nothing else: the table is one for every company. */
const inpc = async (...months: Array<[year: number, month: number, value: number]>): Promise<void> => {
  await query('DELETE FROM inpc_serie');
  for (const [year, month, value] of months) {
    await query(`INSERT INTO inpc_serie (anio, mes, valor, base, fuente) VALUES ($1, $2, $3, '2018-07-Q2', 'manual')`, [year, month, value]);
  }
};
const lossCodes = (codes: string[]): string[] => codes.filter((c) => c.includes('LOSSES'));

beforeAll(async () => {
  other = await crearInquilino('MNE-001-921 · the other tenant');
  f = await crearInquilino('MNE-001-921 · losses by year', { taxRegime: '601' });
  await seedPolicies({ tenantId: f.tenantId });
}, 180_000);

// Each case starts with no INPC at all and states the months it needs.
beforeEach(() => inpc());

afterAll(async () => {
  await inpc();
  await closeDatabase();
});

describe('the losses by year of origin', () => {
  it('ACCEPTANCE: 2026 applies 150,000.00 and warns that 2016 is in its last year, in both papers', async () => {
    const fx = await company('both alive');
    await lose(fx, 2023, '50000.0000');
    await lose(fx, 2016, '100000.0000');
    await profit(fx, '500000.0000');
    const a = await annual(fx);
    expect(a).toMatchObject({ fiscal_profit: '500000.00', losses_applied: '150000.00', tax_result: '350000.00' });
    expect(a.losses).toMatchObject({ captured: '150000.0000', updated: '150000.00', factor: '1.0000', updated_through: '2026-06' });
    expect(a.losses?.by_origin?.map((l) => [l.loss_year, l.last_year, l.updated, l.applied, l.left])).toEqual([
      [2016, true, '100000.00', '100000.00', '0.00'], [2023, false, '50000.00', '50000.00', '0.00'],
    ]);
    expect(lossCodes(a.findings.map((x) => x.code))).toEqual(['ISR-ANNUAL-LOSSES-LAST-YEAR']);
    expect(a.findings.find((x) => x.code === 'ISR-ANNUAL-LOSSES-LAST-YEAR')).toMatchObject({
      blocking: false, text: { params: { year: 2026, losses: '2016: 100000.00', limited: 'no' } },
    });

    const p = await july(fx);
    expect(p.figures.pendingLosses).toBe('150000.0000');
    expect(lossCodes(p.findings.map((x) => x.codigo))).toEqual(['ISR-WP-LOSSES-LAST-YEAR']);
    expect(p.blockedBy).toEqual(['ISR-WP-NO-COEFFICIENT']);
    const paper = await generateFilingWorkpaper({
      tenantId: fx.tenantId, entityId: fx.entityId, year: 2026, month: 7, forms: ['isr'], ptuPaidInYear: '0' });
    expect(paper.sections[0].inputs.losses).toMatchObject({
      value: '150000.0000', factor: '1.0000', applied: '150000.0000',
      byOrigin: '2016:100000.0000x1.0000(2026-06..2026-06)=100000.0000 2023:50000.0000x1.0000(2026-06..2026-06)=50000.0000',
    });
  });

  it('ACCEPTANCE: 2027 applies 50,000.00 and names the loss of 2016 as left out, in both papers', async () => {
    const fx = await company('2016 lapsed');
    await lose(fx, 2016, '100000.0000', 2026);
    await lose(fx, 2023, '50000.0000', 2026);
    await recordIncomeTaxInput(scope(fx), { kind: 'accumulable_income', value: '1000000', ...returnOf(2026) });
    await profit(fx, '500000.0000', 2027);
    const a = await annual(fx, 2027);
    expect(a).toMatchObject({ losses_applied: '50000.00', tax_result: '450000.00' });
    expect(a.losses?.by_origin?.map((l) => l.loss_year)).toEqual([2023]);
    expect(a.findings.find((x) => x.code === 'ISR-ANNUAL-LOSSES-LAPSED')?.text.params).toEqual({ year: 2027, losses: '2016: 100000.00', limited: 'no' });
    const p = await july(fx, 2027);
    expect(p.figures.pendingLosses).toBe('50000.0000');
    expect(lossCodes(p.findings.map((x) => x.codigo))).toEqual(['ISR-WP-LOSSES-LAPSED']);
  });

  it('ACCEPTANCE: a profit of 120,000.00 uses 2016 up and leaves 30,000.00 of 2023', async () => {
    const fx = await company('small profit');
    await lose(fx, 2016, '100000.0000');
    await lose(fx, 2023, '50000.0000');
    await profit(fx, '120000.0000');
    const r = await cli(fx, 'annual', 'income-tax', 'show', '--year', '2026', '--json');
    expect(r.exitCode, r.err).toBe(0);
    expect(rowsOf(r).filter((x) => String(x.line).includes('losses')).map((x) => [x.line, x.amount])).toEqual([
      ['pending_losses', '150000.00'], ['pending_losses_2016', '100000.00'], ['pending_losses_2023', '50000.00'],
      ['losses_applied', '120000.00'], ['losses_applied_2016', '100000.00'], ['losses_left_2016', '0.00'],
      ['losses_applied_2023', '20000.00'], ['losses_left_2023', '30000.00'],
    ]);
    const table = await cli(fx, 'annual', 'income-tax', 'show', '--year', '2026');
    expect(table.err).toContain('2026 is the last year for the loss of 2016: 100000.00');
  });

  it('the single figure of a return with no loss by year reads as before, to the cent', async () => {
    const fx = await company('single figure');
    await single(fx, '150000.0000');
    await profit(fx, '120000.0000');
    const a = await annual(fx);
    expect(a.losses).toEqual({
      source_fiscal_year: 2025, source_document: 'return of 2025', captured: '150000.0000',
      updated_through: '2026-06', updated_to: '2026-06', factor: '1.0000', factor_applied: '1.0000', updated: '150000.00',
    });
    expect(a).toMatchObject({ losses_applied: '120000.00', tax_result: '0.00' });
    expect(lossCodes(a.findings.map((x) => x.code))).toEqual([]);
    expect((await july(fx)).figures.pendingLosses).toBe('150000.0000');
  });

  it('the ones by year rule over the single figure of the same return, and a difference is named', async () => {
    const fx = await company('two ways');
    await single(fx, '150000.0000');
    await lose(fx, 2023, '50000.0000');
    const differs = await annual(fx);
    expect(differs.losses?.updated).toBe('50000.00');
    expect(differs.findings.find((x) => x.code === 'ISR-ANNUAL-LOSSES-DIFFER')?.text.params)
      .toEqual({ year: 2025, by_year: '50000.00', single: '150000.00' });
    await lose(fx, 2020, '100000.0000');
    expect(lossCodes((await annual(fx)).findings.map((x) => x.code))).toEqual([]);
  });

  it('the latest capture of a year is the one in force, a loss used up is 0, and a sister company sees none', async () => {
    const fx = await company('amended');
    await lose(fx, 2016, '100000.0000');
    await lose(fx, 2023, '50000.0000');
    await lose(fx, 2023, '40000.0000');
    await lose(fx, 2016, '0');
    const a = await annual(fx);
    expect(a.losses?.by_origin?.map((l) => [l.loss_year, l.updated])).toEqual([[2023, '40000.00']]);
    expect(lossCodes(a.findings.map((x) => x.code))).toEqual([]);
    await lose(fx, 2023, '0');
    expect((await annual(fx)).losses).toMatchObject({ captured: '0.0000', updated: '0.00', by_origin: [] });
    expect((await annual(await company('sister'))).losses).toBeNull();
  });

  it('losses by year of an older return are stale, and a newer single figure of the year before rules', async () => {
    const fx = await company('stale');
    await lose(fx, 2023, '50000.0000', 2024);
    const a = await annual(fx);
    expect(a.tax_result).toBeNull();
    expect(a.findings.find((x) => x.code === 'ISR-ANNUAL-LOSSES-STALE')?.text.params).toEqual({ source: 2024, year: 2025 });
    expect((await july(fx)).blockedBy).toContain('ISR-WP-LOSSES-STALE');
    await single(fx, '30000.0000');
    expect((await annual(fx)).losses).toMatchObject({ source_fiscal_year: 2025, updated: '30000.00' });
  });

  it('each loss takes its own INPC factor, and a month missing blocks naming the year of the loss', async () => {
    const fx = await company('own factor');
    await lose(fx, 2020, '100000.0000', 2025, '2025-12');
    await lose(fx, 2023, '50000.0000', 2025, '2026-06');
    const blocked = await annual(fx);
    expect(blocked.tax_result).toBeNull();
    expect(blocked.findings.find((x) => x.code === 'ISR-ANNUAL-LOSSES-NOT-UPDATED')).toMatchObject({
      blocking: true, text: { params: { loss_year: '2020', through: '2025-12', target: '2026-06' } },
    });
    expect((await july(fx)).blockedBy).toContain('ISR-WP-LOSSES-NOT-UPDATED');
    // 102.5 / 100 = 1.0250, whatever is done past the fourth decimal.
    await inpc([2025, 12, 100], [2026, 6, 102.5]);
    const a = await annual(fx);
    expect(a.losses).toMatchObject({ captured: '150000.0000', updated: '152500.00', factor: null, updated_through: null });
    expect(a.losses?.by_origin?.map((l) => [l.loss_year, l.factor, l.updated])).toEqual([[2020, '1.0250', '102500.00'], [2023, '1.0000', '50000.00']]);
    expect((await july(fx)).figures.pendingLosses).toBe('152500.0000');
  });

  it('a missing INPC blocks the tax and keeps the warnings that do not need it, in both papers', async () => {
    // The INPC of June 2026 is in; the one of November 2025, which the loss of 2023 asks for, is not.
    await inpc([2026, 6, 102.5]);
    const fx = await company('blocked and warned');
    await lose(fx, 2015, '7000.0000');
    await lose(fx, 2016, '100000.0000');
    await lose(fx, 2023, '50000.0000', 2025, '2025-11');
    await single(fx, '150000.0000');
    const notices = async () => {
      const [a, p] = [await annual(fx), await july(fx)];
      return {
        annual: a.findings.filter((x) => x.code.includes('LOSSES')).map((x) => [x.code.replace('ISR-ANNUAL-', ''), x.blocking, x.text.params?.losses]),
        provisional: p.findings.filter((x) => x.codigo.includes('LOSSES'))
          .map((x) => [x.codigo.replace('ISR-WP-', ''), x.severidad === 'bloqueante', (x.mensaje as { params?: Record<string, unknown> }).params?.losses]),
        taxResult: a.tax_result, settled: p.settlement !== null, blocked: p.blockedBy.includes('ISR-WP-LOSSES-NOT-UPDATED'),
      };
    };
    const warnings = [
      ['LOSSES-LAST-YEAR', false, '2016: 100000.00'], ['LOSSES-LAPSED', false, '2015: 7000.00'], ['LOSSES-DIFFER', false, undefined],
    ];
    const without = await notices();
    const block = ['LOSSES-NOT-UPDATED', true, undefined];
    expect(without).toEqual({ annual: [block, ...warnings], provisional: [block, ...warnings], taxResult: null, settled: false, blocked: true });

    await inpc([2025, 11, 100], [2026, 6, 102.5]);
    expect(await notices()).toMatchObject({ annual: warnings, provisional: warnings, taxResult: '0.00', blocked: false });
  });

  it('a capture by year witnesses that its return was filed', async () => {
    const fx = await company('witness');
    await lose(fx, 2023, '50000.0000');
    expect(await lastFiledAnnualReturnYear(scope(fx), { fiscalYear: 2026, month: 7 })).toBe(2025);
    expect(await lastFiledAnnualReturnYear(scope(fx), { fiscalYear: 2026, month: 1 })).toBeNull();
  });

  it('the table refuses UPDATE, DELETE and TRUNCATE, and another tenant can neither write nor read', async () => {
    const fx = await company('append only');
    await lose(fx, 2023, '50000.0000');
    for (const sql of ['UPDATE income_tax_pending_losses SET amount = 1', 'DELETE FROM income_tax_pending_losses', 'TRUNCATE income_tax_pending_losses']) {
      await expect(query(sql)).rejects.toThrow(/append-only/);
    }
    await withTenant(other.tenantId, async () => {
      const foreign = entityScope(other.tenantId, fx.entityId);
      await expect(recordPendingLoss(foreign, { lossYear: 2023, value: '1', updatedThrough: '2026-06', ...returnOf(2025) }))
        .rejects.toMatchObject({ statusCode: 404 });
      await expect(buildAnnualIncomeTaxWorkpaper(foreign, 2026)).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  it('a company of the same tenant neither reads nor corrects the losses of its sister', async () => {
    const [one, sister] = [await company('one'), await company('its sister')];
    await lose(one, 2023, '50000.0000');
    await lose(sister, 2023, '7.0000');
    await lose(sister, 2023, '0');
    await inpc([2025, 11, 100], [2026, 6, 102.5]);
    expect((await annual(one)).losses).toMatchObject({ updated: '50000.00' });
    expect((await annual(sister)).losses).toMatchObject({ captured: '0.0000', updated: '0.00' });
    const kept = await query<{ amount: string }>('SELECT amount FROM income_tax_pending_losses WHERE entity_id = $1', [one.entityId]);
    expect(kept.rows).toEqual([{ amount: '50000.0000' }]);
  });

  // The suite connects as a superuser, who is asked for neither privileges nor
  // policies. The two layers below are the ones an installation has: what
  // rls-policies.sql grants the application, and the policy of the table.
  describe('seen by the role of the application', () => {
    const NOT_ALLOWED = { code: '42501', message: expect.stringMatching(/^permission denied for table income_tax_pending_losses$/) };
    const COUNT = 'SELECT count(*)::int AS n FROM income_tax_pending_losses';
    const INSERT = `INSERT INTO income_tax_pending_losses
      (entity_id, source_fiscal_year, loss_year, amount, updated_through, source_filed_on, source_document)
      VALUES ($1, 2025, 2022, 1, '2026-06-01', '2026-03-20', 'return of 2025')`;
    const admin = new pg.Client({ connectionString: config.database.url });
    let mine: Fixture;
    let foreign: Fixture;
    beforeAll(async () => {
      await admin.connect();
      mine = await company('seen by the application');
      await lose(mine, 2023, '50000.0000');
      foreign = await crearInquilino('MNE-001-921 · a tenant with a loss of its own');
      await lose(foreign, 2021, '3.0000');
    });
    afterAll(() => admin.end());

    it('it holds SELECT and INSERT on the table, and nothing else', async () => {
      const { rows } = await admin.query<{ privilege: string }>(`SELECT p AS privilege
        FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p
        WHERE has_table_privilege($1, 'public.income_tax_pending_losses', p)`, [APP_ROLE]);
      expect(rows.map((r) => r.privilege).sort()).toEqual(['INSERT', 'SELECT']);
    });

    it.each(['UPDATE income_tax_pending_losses SET amount = 1', 'DELETE FROM income_tax_pending_losses', 'TRUNCATE income_tax_pending_losses'])(
      'the privilege refuses %s before the trigger is asked, on the rows of its own tenant', async (sql) => {
        await expect(asTheApp(admin, mine.tenantId, sql)).rejects.toMatchObject(NOT_ALLOWED);
        expect((await asTheApp<{ n: number }>(admin, mine.tenantId, `${COUNT} WHERE entity_id = $1`, [mine.entityId])).rows[0].n).toBe(1);
      });

    it('each tenant reads its own rows and none of the other, and without a tenant nothing is served', async () => {
      const seen = async (tenant: string, entity: string) =>
        (await asTheApp<{ n: number }>(admin, tenant, `${COUNT} WHERE entity_id = $1`, [entity])).rows[0].n;
      expect(await seen(mine.tenantId, mine.entityId)).toBe(1);
      expect(await seen(foreign.tenantId, foreign.entityId)).toBe(1);
      expect(await seen(foreign.tenantId, mine.entityId)).toBe(0);
      expect(await seen(mine.tenantId, foreign.entityId)).toBe(0);
      const all = await asTheApp<{ entity_id: string }>(admin, foreign.tenantId, 'SELECT DISTINCT entity_id FROM income_tax_pending_losses');
      expect(all.rows).toEqual([{ entity_id: foreign.entityId }]);
      const nobody = await asTheApp<{ n: number }>(admin, null, COUNT).then((r) => r.rows[0].n, (e: Error) => e.message);
      expect(nobody === 0 || /app\.current_tenant/.test(String(nobody)), String(nobody)).toBe(true);
    });

    it('it adds a row for a company of its tenant, and the policy refuses one for the company of another', async () => {
      expect((await asTheApp(admin, mine.tenantId, INSERT, [mine.entityId])).rowCount).toBe(1);
      await expect(asTheApp(admin, foreign.tenantId, INSERT, [mine.entityId]))
        .rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security policy/) });
    });
  });
});

// The INPC of June 2026 is 102.5 and the losses come updated to December (100,
// so 1.0250), to January (103.5354, so 0.9900), to February (102.5, so 1.0000)
// or to November (101.464, so 1.0102).
describe('the cents and the factor of each loss, the same in both papers', () => {
  const DECEMBER = '2025-12';
  const BELOW = '2026-01';
  const EQUAL = '2026-02';
  beforeEach(() => inpc([2025, 11, 101.464], [2025, 12, 100], [2026, 1, 103.5354], [2026, 2, 102.5], [2026, 6, 102.5]));
  const filing = async (fx: Fixture) => (await generateFilingWorkpaper({
    tenantId: fx.tenantId, entityId: fx.entityId, year: 2026, month: 7, forms: ['isr'], ptuPaidInYear: '0' })).sections[0].inputs.losses;
  const shown = async (fx: Fixture) => Object.fromEntries(rowsOf(await cli(fx, 'annual', 'income-tax', 'show', '--year', '2026', '--json'))
    .map((r) => [r.line, r]));

  it('two losses of 100.20 at 1.0250 are the 205.41 of one of 200.40, in both papers, and the tax is the same', async () => {
    const byYear = await company('two of 100.20');
    await lose(byYear, 2020, '100.2000', 2025, DECEMBER);
    await lose(byYear, 2023, '100.2000', 2025, DECEMBER);
    const oneFigure = await company('one of 200.40');
    await single(oneFigure, '200.4000', 2025, DECEMBER);
    for (const fx of [byYear, oneFigure]) {
      await profit(fx, '300.0300');
      expect(await annual(fx)).toMatchObject({ losses: { updated: '205.41' }, losses_applied: '205.41', tax_result: '94.62', current_tax: '28.39' });
      expect((await july(fx)).figures.pendingLosses).toBe('205.4100');
    }
    // 102.705 each: the oldest takes the cent that both round up to.
    expect((await annual(byYear)).losses?.by_origin?.map((l) => [l.loss_year, l.updated, l.applied, l.left]))
      .toEqual([[2020, '102.71', '102.71', '0.00'], [2023, '102.70', '102.70', '0.00']]);
    expect((await filing(byYear))?.byOrigin)
      .toBe('2020:100.2000x1.0250(2025-12..2026-06)=102.7050 2023:100.2000x1.0250(2025-12..2026-06)=102.7050');
  });

  it('101.47 at 1.0102 is 102.5050 in the provisional payment, as before the losses by year, one capture or two', async () => {
    const byYear = await company('100.00 and 1.47');
    await lose(byYear, 2020, '100.0000', 2025, '2025-11');
    await lose(byYear, 2023, '1.4700', 2025, '2025-11');
    const oneFigure = await company('one of 101.47');
    await single(oneFigure, '101.4700', 2025, '2025-11');
    for (const fx of [byYear, oneFigure]) {
      const { figures } = await july(fx);
      expect(figures).toMatchObject({ pendingLosses: '102.5050', rate: '0.3000' });
      const pay = (nominalIncome: string, rounding: 'cada_renglon' | 'solo_el_pago') =>
        settleProvisionalIncomeTax({ ...figures, nominalIncome, profitCoefficient: '0.1000' }, rounding);
      expect(pay('1140', 'cada_renglon').resultWhole).toBe('3');
      expect(pay('1100.20', 'solo_el_pago').resultCents).toBe('2.25');
      expect((await annual(fx)).losses?.updated).toBe('102.50');
      expect((await filing(fx))?.applied).toBe('102.5050');
    }
    expect((await filing(byYear))?.byOrigin)
      .toBe('2020:100.0000x1.0102(2025-11..2026-06)=101.0200 2023:1.4700x1.0102(2025-11..2026-06)=1.4850');
  });

  // At 1.0102, 101.47 is 102.5050 and 101.4699 is 102.5049. With an income of
  // 1,140.00, a coefficient of 0.1000 and the rate of 30 %, each line in pesos:
  // 114 - 103 = 11, 3; and 114 - 102 = 12, 4 (3.6). So the two do not agree, and
  // both papers say it with the figures that tell them apart, in both languages.
  it.each([
    ['101.4699', '101.4700', '101.4699', '102.5049', '4'], ['101.4700', null, null, '102.5050', '3'],
    ['101.4600', '101.47', '101.46', '102.4949', '4'],
  ])('a single figure of 101.4700 and %s by year: the difference is told with its decimals', async (value, single4, byYear, updated, whole) => {
    const fx = await company(`101.4700 against ${value}`);
    await single(fx, '101.4700', 2025, '2025-11');
    await lose(fx, 2023, value, 2025, '2025-11');
    const [a, p] = [await annual(fx), await july(fx)];
    expect(p.figures.pendingLosses).toBe(updated);
    expect(settleProvisionalIncomeTax({ ...p.figures, nominalIncome: '1140', profitCoefficient: '0.1000' }, 'cada_renglon').resultWhole).toBe(whole);
    const texts = [
      a.findings.find((x) => x.code === 'ISR-ANNUAL-LOSSES-DIFFER')?.text, p.findings.find((x) => x.codigo === 'ISR-WP-LOSSES-DIFFER')?.mensaje,
    ] as Array<KeyedText | undefined>;
    if (byYear === null) {
      expect(texts).toEqual([undefined, undefined]);
      return;
    }
    for (const text of texts) {
      expect(text?.params).toEqual({ year: 2025, by_year: byYear, single: single4 });
      expect(t(text!.key, text!.params, 'en')).toContain(`${byYear} by year of origin and ${single4} as one figure`);
      expect(t(text!.key, text!.params, 'es')).toContain(`${byYear} por ejercicio de origen y ${single4} como una sola cifra`);
    }
  });

  // Two losses with a factor each, 100,000.55 of 2020 and 50,000.33 of 2023,
  // coefficient 0.1000, rate 30 %, income of 2,000,000.00 by June and 500,000.00
  // more in July and in August. By hand:
  //   June    updated to December, no factor above 1: 150,000.88
  //           200,000.00 - 150,000.88 = 49,999.12 x 30 % = 14,999.74
  //   July    100,000.55 x 1.0250 + 50,000.33 x 1.0102 = 153,010.8971
  //           250,000.00 - 153,010.90 = 96,989.10 x 30 % = 29,096.73, less June's: 14,096.99
  //   August  300,000.00 - 153,010.90 = 146,989.10 x 30 % = 44,096.73, less both: 15,000.00
  it('three payments in a row with a factor for each loss: the calculation and the filing paper pay the same, and add up to the tax of the last', async () => {
    const fx = await company('three payments');
    await recordIncomeTaxInput(scope(fx), { kind: 'profit_coefficient', value: '0.1000', ...returnOf(2025), recordedBy: fx.userId });
    await lose(fx, 2020, '100000.5500', 2025, DECEMBER);
    await lose(fx, 2023, '50000.3300', 2025, '2025-11');
    for (const [date, amount] of [['2026-02-10', '2000000.00'], ['2026-07-10', '500000.00'], ['2026-08-10', '500000.00']]) {
      await createJournalEntry(fx.entityId, date, JournalEntryType.STANDARD, 'MNE-001-921 sales', [
        { account_id: fx.roles['cxc'], debit_amount: amount, credit_amount: null, description: 'x' },
        { account_id: fx.cuentas['4100'], debit_amount: null, credit_amount: amount, description: 'x' },
      ], fx.userId, { autoPost: true });
    }
    let paid = '0.00';
    for (const [month, losses, tax, payable] of [
      [6, '150000.8800', '14999.74', '14999.74'], [7, '153010.8971', '29096.73', '14096.99'], [8, '153010.8971', '44096.73', '15000.00'],
    ] as const) {
      const options = { tenantId: fx.tenantId, entityId: fx.entityId, year: 2026, month, ptuPaidInYear: '0',
        priorProvisionalPayments: paid, priorProvisionalReason: 'The payments of the months before' };
      const calculated = await buildProvisionalIncomeTaxWorkpaper(options);
      expect(calculated.blockedBy).toEqual([]);
      expect(calculated.figures.pendingLosses).toBe(losses);
      const lines = calculated.settlement!.lines;
      expect(lines.find((l) => l.key === 'tax_caused')?.cents).toBe(tax);
      expect(calculated.settlement!.resultCents).toBe(payable);
      const [paper] = (await generateFilingWorkpaper({ ...options, forms: ['isr'] })).sections;
      expect(paper.lines.map(({ key, cents, whole }) => ({ key, cents, whole }))).toEqual(lines);
      paid = new Decimal(paid).plus(payable).toFixed(2);
    }
    expect(paid).toBe('44096.73');
  });

  it.each([['50.0049', '50.00', '50.00'], ['50.0050', '50.01', '49.99'], ['50.0051', '50.01', '49.99']])(
    'of a loss of 100.00, a profit of %s applies %s and leaves %s', async (amount, applied, left) => {
      const fx = await company(`profit of ${amount}`);
      await lose(fx, 2023, '100.0000');
      await profit(fx, amount);
      const a = await annual(fx);
      expect(a).toMatchObject({ losses_applied: applied, tax_result: '0.00' });
      expect(a.losses?.by_origin?.map((l) => [l.updated, l.applied, l.left])).toEqual([['100.00', applied, left]]);
    });

  it.each([
    ['below 1', BELOW, '0.9900', '1.0000', '100.20', '100.2000', `x 1.0000 ${BELOW}..2026-06; INPC 0.9900 < 1, CFF 17-A`, `x1.0000(${BELOW}..2026-06; INPC 0.9900 < 1, CFF 17-A)=100.2000`],
    ['of 1', EQUAL, '1.0000', '1.0000', '100.20', '100.2000', `x 1.0000 ${EQUAL}..2026-06`, `x1.0000(${EQUAL}..2026-06)=100.2000`],
    ['above 1', DECEMBER, '1.0250', '1.0250', '102.71', '102.7050', `x 1.0250 ${DECEMBER}..2026-06`, `x1.0250(${DECEMBER}..2026-06)=102.7050`],
  ])('a quotient %s: both papers show the factor they applied', async (name, through, factor, applied, updated, provisional, source, breakdown) => {
    const byYear = await company(`by year, ${name}`);
    await lose(byYear, 2023, '100.2000', 2025, through);
    const oneFigure = await company(`one figure, ${name}`);
    await single(oneFigure, '100.2000', 2025, through);
    for (const fx of [byYear, oneFigure]) {
      expect((await annual(fx)).losses).toMatchObject({ factor, factor_applied: applied, updated });
      expect(await filing(fx)).toMatchObject({ factor, factorApplied: applied, applied: provisional });
    }
    expect((await filing(byYear))?.byOrigin).toBe(`2023:100.2000${breakdown}`);
    expect((await shown(byYear)).pending_losses_2023).toMatchObject({ amount: updated, source: `return of 2025 (${source})` });
    expect((await shown(oneFigure)).pending_losses).toMatchObject({ amount: updated, source: `return of 2025 (2025, ${source})` });
  });
});

describe('annual figure record --loss-year', () => {
  const record = (fx: Fixture, over: Record<string, string> = {}, extra: string[] = []) => cli(fx, 'annual', 'figure', 'record',
    ...Object.entries({
      kind: 'pending_tax_losses', 'loss-year': '2023', value: '50000.00', 'updated-through': '2026-06', year: '2025',
      'filed-on': '2026-03-20', source: 'operation 000921', ...over,
    }).map(([k, v]) => `--${k}=${v}`), ...extra);
  const stored = async (fx: Fixture, table: string): Promise<number> =>
    Number((await query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE entity_id = $1`, [fx.entityId])).rows[0].n);

  it('writes one row by year and none in the single figure; a dry run writes nothing', async () => {
    const fx = await company('from the terminal');
    expect((await record(fx, {}, ['--dry-run'])).exitCode).toBe(0);
    expect(await stored(fx, 'income_tax_pending_losses')).toBe(0);
    const r = await record(fx, {}, ['--json']);
    expect(r.exitCode, r.err).toBe(0);
    expect(rowsOf(r)[0]).toMatchObject({
      kind: 'pending_tax_losses', loss_year: 2023, value: '50000.0000', source_fiscal_year: 2025, updated_through: '2026-06', dry_run: false,
    });
    expect(await stored(fx, 'income_tax_pending_losses')).toBe(1);
    expect(await stored(fx, 'income_tax_annual_inputs')).toBe(0);
  });

  it.each<[string, Record<string, string>, number, RegExp]>([
    ['another kind', { kind: 'accumulable_income', 'updated-through': '' }, 2, /--updated-through|--loss-year/],
    ['a year that is not one', { 'loss-year': '23' }, 2, /--loss-year "23"/],
    ['a year after the return', { 'loss-year': '2026' }, 4, /--loss-year 2026 is after 2025/],
    ['an update before the loss', { 'updated-through': '2022-12' }, 4, /2022-12 is before 2023/],
  ])('refuses %s and writes nothing', async (_name, over, exitCode, message) => {
    const r = await record(other, over);
    expect(r.exitCode).toBe(exitCode);
    expect(r.err).toMatch(message);
    expect(await stored(other, 'income_tax_pending_losses')).toBe(0);
  });
});
