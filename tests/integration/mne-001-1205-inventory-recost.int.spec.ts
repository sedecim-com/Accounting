import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { createInventoryItem } from '../../src/services/inventory/item-service.js';
import { openInventoryItem, recordInventoryMovements } from '../../src/services/inventory/movement-writer.js';
import { INVENTORY_RECOST_PRODUCER } from '../../src/services/inventory/movement-ledger.js';
import { approveDraft, type Reviewer } from '../../src/ai/draft-service.js';
import { registerInventoryCommand } from '../../src/cli/inventory-command.js';
import type { AgentContext } from '../../src/ai/context.js';

// ============================================================
// MNE-001-1205 (#1464, part 4 of 14) · THE MOVEMENT WRITER, THE RE-COSTING
// POSTER AND `inventory opening`
//
// Measured on develop 00e11796: nothing in src wrote inventory_movements, so
// a back-dated purchase or a purchase that covers a sale made on negative
// stock changed nothing anywhere. The hand figures of plan v2 on #1464
// (comment 7654736663, §4):
//
//   · R  · weighted average, March open: a receipt dated 10 Mar after a sale
//     of 20 Mar posts the +75.00 as its own entry dated 20 Mar;
//   · R′ · the sale in a hard-closed March, the covering receipt on 2 Apr:
//     the +400.00 waits as a draft dated 2 Apr, March untouched; a second
//     trigger withdraws it and proposes the whole difference; approval is
//     refused when the figure moved, and writes the recost row when it did not;
//   · FIFO, same as N: +400.00 and the second layer left with 30 / 3,600.00.
//
// The sale's own cost entry is part 6 (invoice issue): here a sale is a
// movement the writer costs, and nothing a sale posted is rewritten.
// Synthetic data only.
// ============================================================

let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

async function item(code: string): Promise<string> {
  return (await createInventoryItem(scope(), { code, name: `Mercancía ${code}`, userId: f.userId })).id;
}

const move = (itemId: string, kind: 'receipt' | 'sale', date: string, quantity: string, value?: string) =>
  recordInventoryMovements(scope(), f.userId, [{ itemId, kind, date, quantity, value }]);

const cache = async (id: string) =>
  (await query<{ q: string; v: string }>(
    `SELECT current_quantity::numeric(19,4)::text AS q, current_value::numeric(19,2)::text AS v
       FROM inventory_items WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId]
  )).rows[0];

const movements = async (id: string) =>
  (await query<{ kind: string; date: string; value: string; corrects: string | null; entry: string | null }>(
    `SELECT kind, movement_date::text AS date, value::numeric(19,2)::text AS value,
            corrects_movement_id::text AS corrects, journal_entry_id::text AS entry
       FROM inventory_movements WHERE item_id = $1 AND entity_id = $2 ORDER BY seq`,
    [id, f.entityId]
  )).rows;

/** An entry's lines as `code debit/credit`. */
const entryLines = async (entryId: string) =>
  (await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 ORDER BY a.code`,
    [entryId]
  )).rows.map((r) => r.line);

const entriesIn = async (month: number) =>
  Number((await query<{ n: string }>(
    `SELECT count(*) AS n FROM journal_entries WHERE entity_id = $1 AND fiscal_period_id = $2`,
    [f.entityId, f.periodos[month]]
  )).rows[0].n);

const drafts = async (status: string) =>
  (await query<{ id: string; payload: { entry_date: string; lines: Array<{ account_code: string; debit?: number; credit?: number }> } }>(
    `SELECT id, payload FROM ai_drafts WHERE entity_id = $1 AND ai_model = $2 AND status = $3 ORDER BY created_at`,
    [f.entityId, INVENTORY_RECOST_PRODUCER, status]
  )).rows;

const lineText = (l: { account_code: string; debit?: number; credit?: number }) =>
  `${l.account_code} ${(l.debit ?? 0).toFixed(2)}/${(l.credit ?? 0).toFixed(2)}`;

const setMarch = (status: string) =>
  query(`UPDATE fiscal_periods SET status = $3 WHERE id = $1 AND entity_id = $2`, [f.periodos[3], f.entityId, status]);

async function refusal(p: Promise<unknown>): Promise<{ code: string; key?: string; en: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { code: string; messageKey?: { key: string }; localized?: (l: 'en' | 'es') => string; message: string };
    return { code: err.code, key: err.messageKey?.key, en: err.localized ? err.localized('en') : err.message };
  }
  throw new Error('expected a refusal');
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1205 inventory recost');
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies(scope());
  await resolvePolicy(scope(), 'lleva_inventarios', 'perpetuos', 'mne-001-1205@test');
  ctx = { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1205', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' };
  reviewer = { userId: f.userId, email: (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email };
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

describe('inventory opening', () => {
  it('loads the units on hand as the item\'s first movement and posts nothing; a second opening is refused', async () => {
    const id = await item('OPEN-1');
    const before = await entriesIn(3);
    const opened = await openInventoryItem(scope(), {
      code: 'OPEN-1', quantity: '100', value: '1000.00', asOf: '2026-03-01', source: 'Conteo físico al 28 feb', userId: f.userId,
    });
    expect(opened).toMatchObject({ code: 'OPEN-1', quantity: '100.0000', value: '1000.00', unit_cost: '10.0000' });
    expect(await movements(id)).toEqual([{ kind: 'opening', date: '2026-03-01', value: '1000.00', corrects: null, entry: null }]);
    expect(await entriesIn(3)).toBe(before);
    const audit = await query<{ reason: string }>(
      `SELECT reason FROM audit_log WHERE entity_type = 'inventory_movement' AND legal_entity_id = $1`, [f.entityId]
    );
    expect(audit.rows.map((r) => r.reason)).toEqual([expect.stringContaining('Conteo físico al 28 feb')]);

    const again = await refusal(openInventoryItem(scope(), {
      code: 'OPEN-1', quantity: '1', value: '1.00', asOf: '2026-02-01', source: 'otra', userId: f.userId,
    }));
    expect(again.code).toBe('INVENTORY_OPENING_REFUSED');
    expect(again.en).toContain('2026-03-01');
    expect(await movements(id)).toHaveLength(1);
  });

  it('refuses a value finer than a cent, writing nothing', async () => {
    const id = await item('OPEN-2');
    const r = await refusal(openInventoryItem(scope(), {
      code: 'OPEN-2', quantity: '3', value: '10.005', asOf: '2026-03-01', source: 'conteo', userId: f.userId,
    }));
    expect(r.code).toBe('VALIDATION_ERROR');
    expect(await movements(id)).toEqual([]);
  });
});

describe('R · a back-dated purchase in an open March', () => {
  it('posts the +75.00 as its own entry dated on the sale, and never rewrites what the sale posted', async () => {
    const id = await item('R-1');
    await openInventoryItem(scope(), { code: 'R-1', quantity: '100', value: '1000.00', asOf: '2026-03-03', source: 'conteo', userId: f.userId });
    const sold = await move(id, 'sale', '2026-03-20', '-50');
    expect(sold.movements.map((m) => m.value)).toEqual(['-500.00']);
    expect(sold.entries).toEqual([]);
    const before = await entriesIn(3);

    const r = await move(id, 'receipt', '2026-03-10', '100', '1300.00');
    expect(r.drafts).toEqual([]);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]).toMatchObject({ date: '2026-03-20', amount: '75.00' });
    expect(await entryLines(r.entries[0].id)).toEqual(['1140 0.00/75.00', '5100 75.00/0.00']);
    const entry = (await query<{ source_type: string; entry_type: string; status: string }>(
      `SELECT source_type, entry_type, status FROM journal_entries WHERE id = $1`, [r.entries[0].id]
    )).rows[0];
    expect(entry).toEqual({ source_type: 'inventory_recost', entry_type: 'adjusting', status: 'posted' });
    expect(await entriesIn(3)).toBe(before + 1);

    const rows = await movements(id);
    expect(rows.map((m) => `${m.kind} ${m.date} ${m.value}`)).toEqual([
      'opening 2026-03-03 1000.00', 'sale 2026-03-20 -500.00', 'receipt 2026-03-10 1300.00', 'recost 2026-03-20 -75.00',
    ]);
    expect(rows[3].entry).toBe(r.entries[0].id);
    expect(await cache(id)).toEqual({ q: '150.0000', v: '1725.00' });

    // Nothing left to re-cost: a later receipt posts no second entry.
    expect((await move(id, 'receipt', '2026-03-25', '10', '115.00')).entries).toEqual([]);
  });
});

describe('R′ · the sale in a hard-closed March, the covering receipt on 2 April', () => {
  let id = '';
  let first = '';

  it('leaves the +400.00 as a draft dated 2 April; March is untouched and nothing is written to the subledger yet', async () => {
    id = await item('N-1');
    await openInventoryItem(scope(), { code: 'N-1', quantity: '10', value: '1000.00', asOf: '2026-03-01', source: 'conteo', userId: f.userId });
    const sold = await move(id, 'sale', '2026-03-20', '-30');
    expect(sold.movements[0]).toMatchObject({ value: '-3000.00', uncovered: '20.0000' });
    await setMarch('hard_close');
    const march = await entriesIn(3);

    const r = await move(id, 'receipt', '2026-04-02', '50', '6000.00');
    expect(r.entries).toEqual([]);
    expect(r.drafts).toHaveLength(1);
    expect(r.drafts[0]).toMatchObject({ date: '2026-04-02', amount: '400.00', withdrawn: null });
    first = r.drafts[0].id;
    const pending = await drafts('pending_review');
    expect(pending.map((d) => d.id)).toEqual([first]);
    expect(pending[0].payload.entry_date).toBe('2026-04-02');
    expect(pending[0].payload.lines.map(lineText).sort()).toEqual(['1140 0.00/400.00', '5100 400.00/0.00']);

    expect(await entriesIn(3)).toBe(march);
    expect((await movements(id)).map((m) => m.kind)).toEqual(['opening', 'sale', 'receipt']);
    expect(await cache(id)).toEqual({ q: '30.0000', v: '4000.00' });
  });

  it('a second trigger withdraws the first draft and proposes the whole difference', async () => {
    const r = await move(id, 'receipt', '2026-04-01', '20', '2600.00');
    expect(r.drafts).toHaveLength(1);
    expect(r.drafts[0]).toMatchObject({ date: '2026-04-01', amount: '600.00', withdrawn: first });
    expect((await drafts('rejected')).map((d) => d.id)).toEqual([first]);
    const pending = await drafts('pending_review');
    expect(pending).toHaveLength(1);
    expect(pending[0].payload.lines.map(lineText).sort()).toEqual(['1140 0.00/600.00', '5100 600.00/0.00']);
  });

  it('approval is refused when the figure moved since the draft was made, and writes nothing', async () => {
    const [pending] = await drafts('pending_review');
    await setMarch('open');
    try {
      const r = await refusal(approveDraft(ctx, pending.id, reviewer));
      expect(r.key).toBe('inventory.recost.draft_stale');
      expect(r.en).toContain('N-1');
    } finally {
      await setMarch('hard_close');
    }
    expect((await drafts('pending_review')).map((d) => d.id)).toEqual([pending.id]);
    expect((await movements(id)).map((m) => m.kind)).not.toContain('recost');
  });

  it('approval posts the draft in April and writes the recost row with its entry; March stays as it was', async () => {
    const march = await entriesIn(3);
    const [pending] = await drafts('pending_review');
    const posted = await approveDraft(ctx, pending.id, reviewer);
    expect(await entryLines(posted.entryId)).toEqual(['1140 0.00/600.00', '5100 600.00/0.00']);
    const rows = await movements(id);
    expect(rows.map((m) => `${m.kind} ${m.date} ${m.value}`)).toEqual([
      'opening 2026-03-01 1000.00', 'sale 2026-03-20 -3000.00', 'receipt 2026-04-02 6000.00',
      'receipt 2026-04-01 2600.00', 'recost 2026-04-01 -600.00',
    ]);
    expect(rows[4].entry).toBe(posted.entryId);
    expect(await cache(id)).toEqual({ q: '50.0000', v: '6000.00' });
    expect(await entriesIn(3)).toBe(march);
  });
});

describe('FIFO, same as N, in an open March', () => {
  it('re-costs the 20 uncovered units at the covering receipt and leaves its layer at 30 / 3,600.00', async () => {
    await resolvePolicy(scope(), 'inventory_cost_formula', 'fifo', 'mne-001-1205@test');
    await setMarch('open');
    const id = await item('F-1');
    await openInventoryItem(scope(), { code: 'F-1', quantity: '10', value: '1000.00', asOf: '2026-03-01', source: 'conteo', userId: f.userId });
    expect((await move(id, 'sale', '2026-03-20', '-30')).movements[0].value).toBe('-3000.00');
    const r = await move(id, 'receipt', '2026-03-25', '50', '6000.00');
    expect(r.entries.map((e) => `${e.date} ${e.amount}`)).toEqual(['2026-03-20 400.00']);
    const layers = await query<{ layer: string }>(
      `SELECT quantity::numeric(19,4) || ' ' || remaining_quantity::numeric(19,4) || ' ' || remaining_value::numeric(19,2) AS layer
         FROM inventory_layers WHERE item_id = $1 ORDER BY acquired_date`,
      [id]
    );
    expect(layers.rows.map((l) => l.layer)).toEqual(['10.0000 0.0000 0.00', '50.0000 30.0000 3600.00']);
    expect(await cache(id)).toEqual({ q: '30.0000', v: '3600.00' });
  });
});

describe('the leaf', () => {
  it('inventory opening record answers through the CLI, and exits with the refusal on a second opening', async () => {
    await item('CLI-1');
    const email = reviewer.email;
    const cli = async (...argv: string[]) => {
      const program = new Command('mnemosine').exitOverride();
      const seen = { out: '', exitCode: undefined as number | undefined, errors: [] as string[] };
      const same = (text: string) => text;
      registerInventoryCommand(program, {
        palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same } as never,
        shutdown: (code: number) => { seen.exitCode = code; },
        reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
      });
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        await program.parseAsync(['node', 'mnemosine', 'inventory', 'opening', 'record', ...argv, '--entity', f.entityId, '--tenant', f.tenantId, '--user', email]);
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }
      return seen;
    };
    const ok = await cli('CLI-1', '--quantity', '12', '--value', '240.00', '--as-of', '2026-03-01', '--source', 'conteo', '--json');
    expect(ok.exitCode).toBe(0);
    expect((JSON.parse(ok.out) as { rows: unknown[] }).rows).toMatchObject([{ code: 'CLI-1', quantity: '12.0000', value: '240.00' }]);
    const again = await cli('CLI-1', '--quantity', '1', '--value', '1.00', '--as-of', '2026-03-01', '--source', 'conteo');
    expect(again.exitCode).not.toBe(0);
    expect(again.errors.join(' ')).toContain('CLI-1');
  }, 60_000);
});
