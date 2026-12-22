import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { approveDraft, canonicalDraftHash, rejectDraft, type DraftPayload } from '../../src/ai/draft-service.js';
import { registerAnnualInventoryCommand } from '../../src/cli/annual-inventory-command.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import { getPeriodCloseStatus } from '../../src/services/accounting/period-close.js';
import { createJournalEntry, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { createInventoryItem } from '../../src/services/inventory/item-service.js';
import { YEAR_END_COUNT_PRODUCER } from '../../src/services/inventory/year-end-count-link.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-884 (#1464) · THE INVENTORY COUNTED AT YEAR END, FROM THE TERMINAL
//
// `annual inventory close` against a migrated Postgres, with the case of the
// acceptance: 500,000.00 bought in the year and 120,000.00 counted at the
// end. Under `perpetuos` the purchases sit in 1140 and cost is 0.00; under
// `directo` they are all cost. In both, one draft for `mnemosine review`
// leaves 1140 at 120,000.00 and the cost of sales at 380,000.00, in period
// 13. Entities and figures are invented.
// ============================================================

const BOX = 'inventory-outflow-recorded';
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };
let root: Fixture;

interface CliResult { exitCode?: number; out: string; err: string }

const emailOf = async (fx: Fixture): Promise<string> =>
  (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [fx.userId])).rows[0].email;

async function close(fx: Fixture, counted = '120000', extra: string[] = []): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerAnnualInventoryCommand(p, {
      palette: plain as never,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    await p.parseAsync([
      'node', 'mnemosine', 'annual', 'inventory', 'close', '--year', '2026', '--counted', counted,
      '--source', 'Count sheet of 31 December 2026', '--json', ...extra,
      '-e', fx.entityId, '-t', fx.tenantId, '-u', await emailOf(fx),
    ]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}
interface Row { outcome: string; draft_id: string | null; books: string; adjustment: string; cost_before: string; cost_after: string; findings: string[] }
const rowOf = (r: CliResult): Row => {
  expect(r.exitCode, r.err).toBe(0);
  return (JSON.parse(r.out) as { rows: Row[] }).rows[0];
};

interface StoredDraft { id: string; status: string; ai_model: string; user_request: string | null; payload: DraftPayload }
const drafts = async (fx: Fixture): Promise<StoredDraft[]> =>
  (await query<StoredDraft>(
    `SELECT id, status, ai_model, user_request, payload FROM ai_drafts WHERE tenant_id = $1 AND entity_id = $2 ORDER BY created_at`,
    [fx.tenantId, fx.entityId]
  )).rows;
const sides = (d: StoredDraft): Array<[string, number | null, number | null]> =>
  d.payload.lines.map((l) => [l.account_code, l.debit ?? null, l.credit ?? null]);

const balance = async (fx: Fixture, code: string): Promise<string> =>
  (await query<{ b: string }>(
    `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS b
       FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
      WHERE e.entity_id = $1 AND e.status = 'posted' AND l.account_id = $2`,
    [fx.entityId, fx.cuentas[code]]
  )).rows[0].b;

const post = (fx: Fixture, date: string, debit: string, credit: string, amount: string) =>
  createJournalEntry(fx.entityId, date, JournalEntryType.STANDARD, `${debit} against ${credit}`, [
    { account_id: fx.cuentas[debit], debit_amount: amount, credit_amount: null, description: 'merchandise' },
    { account_id: fx.cuentas[credit], debit_amount: null, credit_amount: amount, description: 'merchandise' },
  ], fx.userId, { autoPost: true });

const approve = async (fx: Fixture, id: string, correction?: { payload: DraftPayload; basedOnHash: string }) =>
  approveDraft(
    { tenantId: fx.tenantId, entityId: fx.entityId } as Parameters<typeof approveDraft>[0], id,
    { userId: fx.userId, email: await emailOf(fx) }, undefined, undefined, correction
  );

/** An entity with period 13, `lleva_inventarios` answered and 500,000.00 bought: in 1140 under perpetuos, in 5100 otherwise. */
async function entity(name: string, method: 'perpetuos' | 'periodico' | 'directo', bought = '500000.0000'): Promise<Fixture & { period13: string }> {
  const fx = await crearEntidadHermana(root, `MNE-001-884 · ${name}`);
  const period13 = uuidv4();
  await query(
    `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, period_type, status)
     VALUES ($1, $2, $3, 13, 'Year-end adjustments 2026', '2026-12-31', '2026-12-31', 'adjustment', 'open')`,
    [period13, fx.fiscalYearId, fx.entityId]
  );
  const ctx = { tenantId: fx.tenantId, entityId: fx.entityId };
  await seedPolicies(ctx);
  await resolvePolicy(ctx, 'lleva_inventarios', method, 'mne-001-884@test');
  if (bought !== '0') await post(fx, '2026-05-20', method === 'perpetuos' ? '1140' : '5100', '2110', bought);
  return { ...fx, period13 };
}
const boxOf = async (fx: Fixture, periodId: string) =>
  (await getPeriodCloseStatus(periodId, fx.entityId)).checklist.find((c) => c.codigo === BOX);

beforeAll(async () => {
  root = await crearInquilino('MNE-001-884 · annual inventory close');
  await seedPolicies({ tenantId: root.tenantId });
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the case of the acceptance, 500,000.00 bought and 120,000.00 counted', () => {
  it('perpetuos: the box warns; the draft is Dr 5100 · Cr 1140 380,000.00, nothing posts, and twice is once', async () => {
    const fx = await entity('perpetuos', 'perpetuos');
    expect(await boxOf(fx, fx.period13)).toMatchObject({ is_complete: false, severity: 'warning' });
    expect((await boxOf(fx, fx.period13))!.details).toContain('1140 was charged 500000.00');
    expect((await explainCloseCheck(fx.entityId, fx.period13, BOX)).renglones).toEqual([{ account: '1140', debits: '500000.00', credits: '0.00' }]);
    // Only the period that closes the year carries the box.
    expect(await boxOf(fx, fx.periodos[6])).toBeUndefined();

    expect(rowOf(await close(fx, '120000', ['--dry-run']))).toMatchObject({ outcome: 'dry_run', adjustment: '-380000.00', draft_id: null });
    expect(await drafts(fx)).toEqual([]);

    const row = rowOf(await close(fx));
    expect(row).toMatchObject({
      outcome: 'proposed', books: '500000.00', adjustment: '-380000.00', cost_before: '0.00', cost_after: '380000.00', findings: [],
    });
    const [draft] = await drafts(fx);
    expect(draft).toMatchObject({
      id: row.draft_id, status: 'pending_review', ai_model: YEAR_END_COUNT_PRODUCER, user_request: 'Count sheet of 31 December 2026',
      payload: { entry_date: '2026-12-31', reference: 'inventory-year-end:2026' },
    });
    expect(sides(draft)).toEqual([['5100', 380000, null], ['1140', null, 380000]]);
    expect(await balance(fx, '1140')).toBe('500000.00');

    expect(rowOf(await close(fx))).toMatchObject({ outcome: 'exists', draft_id: draft.id });
    const other = await close(fx, '130000');
    expect(other.exitCode).toBe(4);
    expect(other.err).toContain(draft.id);
    expect(await drafts(fx)).toHaveLength(1);

    const { entryId } = await approve(fx, draft.id);
    const { rows: [entry] } = await query(
      `SELECT je.entry_type, je.status, fp.period_number FROM journal_entries je JOIN fiscal_periods fp ON fp.id = je.fiscal_period_id WHERE je.id = $1`,
      [entryId]
    );
    expect(entry).toEqual({ entry_type: 'adjusting', status: 'posted', period_number: 13 });
    expect([await balance(fx, '1140'), await balance(fx, '5100')]).toEqual(['120000.00', '380000.00']);
    expect(await boxOf(fx, fx.period13)).toMatchObject({ is_complete: true });
    expect(rowOf(await close(fx))).toMatchObject({ outcome: 'nothing_to_propose', adjustment: '0.00', draft_id: null });
    expect(await drafts(fx)).toHaveLength(1);

    // Undone by its reversal, the year lacks its cost again and the box says so.
    await reverseJournalEntry(entryId, fx.userId, { reason: 'count redone', reversalDate: '2026-12-31' });
    expect(await boxOf(fx, fx.period13)).toMatchObject({ is_complete: false });
  }, 240_000);

  it.each(['directo', 'periodico'] as const)('%s: the draft is Dr 1140 · Cr 5100 120,000.00, and its charge does not turn the box red', async (method) => {
    const fx = await entity(method, method);
    expect(await boxOf(fx, fx.period13)).toMatchObject({ is_complete: true });
    expect(rowOf(await close(fx))).toMatchObject({
      outcome: 'proposed', books: '0.00', adjustment: '120000.00', cost_before: '500000.00', cost_after: '380000.00', findings: [],
    });
    const [draft] = await drafts(fx);
    expect(sides(draft)).toEqual([['1140', 120000, null], ['5100', null, 120000]]);
    await approve(fx, draft.id);
    expect([await balance(fx, '1140'), await balance(fx, '5100')]).toEqual(['120000.00', '380000.00']);
    expect(await boxOf(fx, fx.period13)).toMatchObject({ is_complete: true });
  }, 240_000);
});

describe('what the approval checks', () => {
  it('an entry on 1140 after the draft, or a correction of its amount, refuses the approval; the cost side may move', async () => {
    const fx = await entity('stale', 'perpetuos');
    rowOf(await close(fx));
    const [draft] = await drafts(fx);
    const corrected = (amount: number, cost: string) => ({
      basedOnHash: canonicalDraftHash(draft.payload, null),
      payload: { ...draft.payload, lines: [{ account_code: cost, debit: amount }, { account_code: '1140', credit: amount }] },
    });
    await expect(approve(fx, draft.id, corrected(370000, '5100'))).rejects.toThrow(/would leave 1140 at 130000\.00, not at the 120000\.00 counted/);

    await post(fx, '2026-12-15', '1140', '2110', '25000.0000');
    await expect(approve(fx, draft.id)).rejects.toThrow(/would leave 1140 at 145000\.00/);
    expect((await close(fx)).err).toMatch(/made for a count of 120000\.00 over 500000\.00 in the books; 1140 now holds 525000\.00/);
    expect((await drafts(fx)).map((d) => d.status)).toEqual(['pending_review']);

    await rejectDraft({ tenantId: fx.tenantId, entityId: fx.entityId } as Parameters<typeof rejectDraft>[0], draft.id, { userId: fx.userId, email: await emailOf(fx) }, 'a purchase was missing');
    expect(rowOf(await close(fx))).toMatchObject({ outcome: 'proposed', adjustment: '-405000.00' });
    const second = (await drafts(fx))[1];
    await approve(fx, second.id, {
      basedOnHash: canonicalDraftHash(second.payload, null),
      payload: { ...second.payload, lines: [{ account_code: '5100', debit: 400000 }, { account_code: '6100', debit: 5000 }, { account_code: '1140', credit: 405000 }] },
    });
    expect(await balance(fx, '1140')).toBe('120000.00');
  }, 240_000);
});

describe('above the books, and what is refused', () => {
  it('perpetuos with 600,000.00 counted over 500,000.00: the draft adds to 1140 and both findings say why to look', async () => {
    const fx = await entity('above', 'perpetuos');
    expect(rowOf(await close(fx, '600000'))).toMatchObject({
      outcome: 'proposed', adjustment: '100000.00', cost_after: '-100000.00',
      findings: ['INVENTORY-YEAR-END-ABOVE-BOOKS', 'INVENTORY-YEAR-END-NEGATIVE-COST'],
    });
    expect(sides((await drafts(fx))[0])).toEqual([['1140', 100000, null], ['5100', null, 100000]]);
  }, 180_000);

  it('no_adjustment refuses and says why, and the box still warns', async () => {
    const fx = await entity('no adjustment', 'perpetuos');
    await resolvePolicy({ tenantId: fx.tenantId, entityId: fx.entityId }, 'inventory_period_end_method', 'no_adjustment', 'mne-001-884@test');
    const r = await close(fx);
    expect(r.exitCode).toBe(4);
    expect(r.err).toContain('inventory_period_end_method = no_adjustment');
    expect(await drafts(fx)).toEqual([]);
    expect(await boxOf(fx, fx.period13)).toMatchObject({ is_complete: false, severity: 'warning' });
  }, 180_000);

  it('an item with movements refuses the total and points at the count by item, before and at the approval; an item without them does not', async () => {
    const fx = await entity('by item', 'perpetuos');
    const ctx = { tenantId: fx.tenantId, entityId: fx.entityId };
    const item = await createInventoryItem(ctx, { code: 'SODA-600', name: 'Cola soda 600 ml', userId: fx.userId });
    expect(rowOf(await close(fx)).outcome).toBe('proposed');
    await query(
      `INSERT INTO inventory_movements (tenant_id, entity_id, item_id, seq, movement_date, kind, quantity, value, unit_cost, created_by)
       VALUES ($1, $2, $3, 1, '2026-12-01', 'opening', 100, 1000, 10, $4)`,
      [fx.tenantId, fx.entityId, item.id, fx.userId]
    );
    const r = await close(fx);
    expect(r.exitCode).not.toBe(0);
    expect(r.err).toMatch(/SODA-600 has movements[\s\S]*`inventory count record`/);
    await expect(approve(fx, (await drafts(fx))[0].id)).rejects.toThrow(/SODA-600 has movements/);
    expect(await balance(fx, '1140')).toBe('500000.00');
  }, 180_000);

  it('without an open period 13 or without the role, nothing is written; another tenant finds no entity', async () => {
    const fx = await entity('refusals', 'perpetuos');
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1`, [fx.period13]);
    expect((await close(fx)).err).toContain('no open year-end adjustment period (13)');
    await query(`UPDATE fiscal_periods SET status = 'open' WHERE id = $1`, [fx.period13]);
    await query(`DELETE FROM account_roles WHERE entity_id = $1 AND role = 'costo_ventas'`, [fx.entityId]);
    expect((await close(fx)).err).toContain('No account is mapped to costo_ventas');
    expect(await drafts(fx)).toEqual([]);
    const { proposeYearEndCount } = await import('../../src/services/inventory/year-end-count.js');
    await expect(
      proposeYearEndCount({ kind: 'entity', tenantId: uuidv4(), entityId: fx.entityId }, { year: 2026, counted: '1.00', source: 's' })
    ).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
  }, 180_000);
});
