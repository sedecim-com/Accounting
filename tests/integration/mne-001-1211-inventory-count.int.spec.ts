import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { createInventoryItem } from '../../src/services/inventory/item-service.js';
import { recordInventoryMovements } from '../../src/services/inventory/movement-writer.js';
import { recordInventoryCount, type CountOutcome } from '../../src/services/inventory/count-record.js';
import {
  approveDraft, autoApproveDraftByPolicy, canonicalDraftHash, createDraft, getDraft, rejectDraft, type DraftPayload, type Reviewer,
} from '../../src/ai/draft-service.js';
import { reverseJournalEntry, voidJournalEntry } from '../../src/services/accounting/posting.js';
import { registerInventoryCommand } from '../../src/cli/inventory-command.js';
import type { AgentContext } from '../../src/ai/context.js';

// ============================================================
// MNE-001-1211 (#1464, part 10 of 14) · THE DRAFTS OF THE PHYSICAL COUNT
//
// A count of an item at a date is compared with the units its movements hold
// at that date. A difference waits as a draft in `mnemosine review`; nothing
// posts and no movement is written until a person approves it (plan of #1464,
// comment 7653987993, §4 «Count difference»; plan v2, comment 7654736663, §6).
//
//   · E · after case A the books hold 150 / 1,650.00 and the count finds 145:
//     a draft of 55.00, and the item at 145 / 1,595.00 once approved;
//   · the draft says that the VAT of a shortage is not computed (the owner's
//     answer 9 of 12 Dec 2026);
//   · a surplus is the reverse, at the item's current unit cost;
//   · approval is refused if the item moved after the draft.
// Synthetic data only.
// ============================================================

const PRODUCER = 'mnemosine/inventory-count';

let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

async function item(code: string): Promise<string> {
  return (await createInventoryItem(scope(), { code, name: `Mercancía ${code}`, userId: f.userId })).id;
}

type Kind = 'opening' | 'receipt' | 'sale' | 'reversal';
const move = (itemId: string, kind: Kind, date: string, quantity: string, value?: string, reversesMovementId?: string) =>
  recordInventoryMovements(scope(), f.userId, [{ itemId, kind, date, quantity, value, reversesMovementId }]);

/** Case A's purchases and its sale: 100 @ 10.00, 100 @ 12.00, then 50 sold on 20 March. */
async function caseA(code: string): Promise<string> {
  const id = await item(code);
  await move(id, 'receipt', '2026-03-01', '100', '1000.00');
  await move(id, 'receipt', '2026-03-02', '100', '1200.00');
  await move(id, 'sale', '2026-03-20', '-50');
  return id;
}

const count = (code: string, counted: string, asOf = '2026-03-31', source = 'Hoja de conteo 7') =>
  recordInventoryCount(scope(), { code, counted, asOf, source });

const drafted = (o: CountOutcome): NonNullable<CountOutcome['draft']> => {
  expect(o.draft).not.toBeNull();
  return o.draft!;
};

const cache = async (id: string) =>
  (await query<{ held: string }>(
    `SELECT current_quantity::numeric(19,4) || ' / ' || current_value::numeric(19,2) AS held
       FROM inventory_items WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId]
  )).rows[0].held;

const movements = async (id: string) =>
  (await query<{ row: string; entry: string | null; source: string | null }>(
    `SELECT kind || ' ' || movement_date || ' ' || quantity::numeric(19,4) || ' ' || value::numeric(19,2) AS row,
            journal_entry_id::text AS entry, source_type || ':' || source_id AS source
       FROM inventory_movements WHERE item_id = $1 AND entity_id = $2 ORDER BY seq`,
    [id, f.entityId]
  )).rows;

const entryLines = async (entryId: string) =>
  (await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 ORDER BY a.code`,
    [entryId]
  )).rows.map((r) => r.line);

/** Every row a count could write: entries, movements and drafts of the entity. */
const written = async () =>
  (await query<{ n: string }>(
    `SELECT (SELECT count(*) FROM journal_entries WHERE entity_id = $1) || '/' ||
            (SELECT count(*) FROM inventory_movements WHERE entity_id = $1) || '/' ||
            (SELECT count(*) FROM ai_drafts WHERE entity_id = $1) AS n`,
    [f.entityId]
  )).rows[0].n;

const lineText = (l: { account_code: string; debit?: number; credit?: number }) =>
  `${l.account_code} ${(l.debit ?? 0).toFixed(2)}/${(l.credit ?? 0).toFixed(2)}`;

const setMarch = (status: string) =>
  query(`UPDATE fiscal_periods SET status = $3 WHERE id = $1 AND entity_id = $2`, [f.periodos[3], f.entityId, status]);

async function refusal(p: Promise<unknown>): Promise<{ code: string; key?: string; en: string; es: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { code: string; messageKey?: { key: string }; localized?: (l: 'en' | 'es') => string; message: string };
    return {
      code: err.code, key: err.messageKey?.key,
      en: err.localized ? err.localized('en') : err.message, es: err.localized ? err.localized('es') : err.message,
    };
  }
  throw new Error('expected a refusal');
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1211 inventory count', { runningYearOpen: true });
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies(scope());
  await resolvePolicy(scope(), 'lleva_inventarios', 'perpetuos', 'mne-001-1211@test');
  ctx = { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1211', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' };
  reviewer = { userId: f.userId, email: (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email };
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

describe('E · a count below the books, at weighted average', () => {
  let id = '';
  let draftId = '';

  it('proposes a shrinkage draft of 55.00 that says the VAT of a shortage is not computed; nothing posts', async () => {
    id = await caseA('E-1');
    const before = await written();
    const r = await count('E-1', '145');
    expect(r).toMatchObject({ item: 'E-1', as_of: '2026-03-31', counted: '145.0000', booked: '150.0000', difference: '-5.0000', value: '-55.00' });
    draftId = drafted(r).id;

    const [entries, moved, drafts] = before.split('/').map(Number);
    expect(await written()).toBe(`${entries}/${moved}/${drafts + 1}`);
    expect(await cache(id)).toBe('150.0000 / 1650.00');

    const draft = (await getDraft(ctx, draftId))!;
    expect(draft).toMatchObject({ status: 'pending_review', ai_model: PRODUCER, user_request: 'Hoja de conteo 7' });
    expect(draft.payload.entry_date).toBe('2026-03-31');
    expect(draft.payload.lines.map(lineText).sort()).toEqual(['1140 0.00/55.00', '5100 55.00/0.00']);
    expect(draft.ai_reasoning).toContain('The VAT (IVA) of a shortage is not computed in release 1.0');
    expect(draft.ai_reasoning).toContain('145.0000');
    expect(draft.ai_reasoning).toContain('150.0000');
  });

  it('counting again while the draft waits is refused, naming it: the shortage is not proposed twice', async () => {
    const before = await written();
    const r = await refusal(count('E-1', '145'));
    expect(r.key).toBe('inventory.count.draft_open');
    expect(r.en).toContain(draftId);
    expect(await written()).toBe(before);
  });

  it('no approval policy approves it: only a person', async () => {
    await expect(autoApproveDraftByPolicy(ctx, draftId)).rejects.toThrow(/person/);
    expect((await getDraft(ctx, draftId))!.status).toBe('pending_review');
  });

  it('approved, the entry and the movement are written together and the item holds 145 / 1,595.00', async () => {
    const posted = await approveDraft(ctx, draftId, reviewer);
    expect(await entryLines(posted.entryId)).toEqual(['1140 0.00/55.00', '5100 55.00/0.00']);
    expect((await movements(id)).at(-1)).toEqual({
      row: 'count_adjustment 2026-03-31 -5.0000 -55.00', entry: posted.entryId, source: `draft:${draftId}`,
    });
    expect(await cache(id)).toBe('145.0000 / 1595.00');
    const audit = await query<{ reason: string }>(
      `SELECT reason FROM audit_log WHERE legal_entity_id = $1 AND entity_type = 'inventory_movement'`, [f.entityId]
    );
    expect(audit.rows.map((r) => r.reason)).toEqual([expect.stringContaining('Hoja de conteo 7')]);
  });

  it('the same count again matches the books: it writes nothing and says so', async () => {
    const before = await written();
    expect(await count('E-1', '145')).toMatchObject({ counted: '145.0000', booked: '145.0000', difference: '0.0000', value: '0.00', draft: null });
    expect(await written()).toBe(before);
    await expect(approveDraft(ctx, draftId, reviewer)).rejects.toThrow(/already approved/);
    expect(await written()).toBe(before);
  });
});

describe('the units the movements hold at the date', () => {
  it('leaves out what is dated after the count', async () => {
    await caseA('AT-1');
    expect(await count('AT-1', '200', '2026-03-19')).toMatchObject({ booked: '200.0000', draft: null });
    expect(await count('AT-1', '0', '2026-02-28')).toMatchObject({ booked: '0.0000', draft: null });
  });

  it('a purchase voided after the count date was never on the shelf: its receipt does not count', async () => {
    const id = await item('AT-2');
    await move(id, 'receipt', '2026-03-01', '10', '100.00');
    const voided = (await move(id, 'receipt', '2026-03-10', '50', '600.00')).movements[0].id;
    await move(id, 'reversal', '2026-04-03', '-50', '-600.00', voided);
    expect(await count('AT-2', '10')).toMatchObject({ booked: '10.0000', draft: null });
  });
});

describe('a count above the books', () => {
  it('proposes the reverse at the average cost, with no statement about a shortage', async () => {
    const id = await caseA('S-1');
    const r = await count('S-1', '152');
    expect(r).toMatchObject({ difference: '2.0000', value: '22.00' });
    const draft = (await getDraft(ctx, drafted(r).id))!;
    expect(draft.payload.lines.map(lineText).sort()).toEqual(['1140 22.00/0.00', '5100 0.00/22.00']);
    expect(draft.ai_reasoning).not.toContain('shortage');
    await approveDraft(ctx, draft.id, reviewer);
    expect((await movements(id)).at(-1)!.row).toBe('count_adjustment 2026-03-31 2.0000 22.00');
    expect(await cache(id)).toBe('152.0000 / 1672.00');
  });

  it('on units sold before their purchase, finds them at the cost they were sold at and says what waits', async () => {
    const id = await item('S-2');
    await move(id, 'opening', '2026-03-01', '10', '1000.00');
    await move(id, 'sale', '2026-03-20', '-30');
    const r = await count('S-2', '5');
    expect(r).toMatchObject({ booked: '-20.0000', difference: '25.0000', value: '2500.00' });
    expect((await getDraft(ctx, drafted(r).id))!.ai_reasoning).toContain('wait for a purchase');
    await approveDraft(ctx, drafted(r).id, reviewer);
    expect(await cache(id)).toBe('5.0000 / 500.00');
  });

  it('refuses units that have no cost to be valued at', async () => {
    await item('S-3');
    const before = await written();
    const r = await refusal(count('S-3', '4'));
    expect(r.key).toBe('inventory.count.no_cost');
    expect(r.en).toContain('S-3');
    expect(await written()).toBe(before);
  });
});

describe('two counts at the same moment', () => {
  it('leave one draft, and two approvals of it write one adjustment', async () => {
    const id = await caseA('TWICE-1');
    const counts = await Promise.allSettled([count('TWICE-1', '145'), count('TWICE-1', '145')]);
    expect(counts.map((c) => c.status).sort()).toEqual(['fulfilled', 'rejected']);
    const won = counts.find((c) => c.status === 'fulfilled') as PromiseFulfilledResult<CountOutcome>;
    const draftId = drafted(won.value).id;
    const approvals = await Promise.allSettled([approveDraft(ctx, draftId, reviewer), approveDraft(ctx, draftId, reviewer)]);
    expect(approvals.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await movements(id)).filter((m) => m.row.startsWith('count_adjustment'))).toHaveLength(1);
    expect(await cache(id)).toBe('145.0000 / 1595.00');
  });
});

describe('an item that moved after the draft', () => {
  it.each([
    ['a sale dated after the count', 'STALE-1', 'sale', '2026-04-02', '-1', undefined],
    ['a purchase dated before the count', 'STALE-2', 'receipt', '2026-03-15', '10', '130.00'],
  ] as const)('%s: the approval is refused naming the movement, and nothing is written', async (_name, code, kind, date, quantity, value) => {
    const id = await caseA(code);
    const draftId = drafted(await count(code, '145')).id;
    await move(id, kind, date, quantity, value);
    const before = await written();
    const held = await cache(id);
    const r = await refusal(approveDraft(ctx, draftId, reviewer));
    expect(r.key).toBe('inventory.count.item_moved');
    expect(r.en).toContain(code);
    expect(r.en).toContain(date);
    expect(r.es).toContain(date);
    expect(await written()).toBe(before);
    expect(await cache(id)).toBe(held);
    expect((await getDraft(ctx, draftId))!.status).toBe('pending_review');

    // Rejected, the count is recorded again against the books as they are now.
    await rejectDraft(ctx, draftId, reviewer, 'the item moved');
    const again = await count(code, '145');
    await approveDraft(ctx, drafted(again).id, reviewer);
    expect(await count(code, '145')).toMatchObject({ difference: '0.0000', draft: null });
  });
});

describe('a correction of the draft', () => {
  const corrected = async (draftId: string, change: (p: DraftPayload) => void) => {
    const draft = (await getDraft(ctx, draftId))!;
    const payload = structuredClone(draft.payload);
    change(payload);
    return approveDraft(ctx, draftId, reviewer, undefined, undefined, {
      payload, basedOnHash: canonicalDraftHash(draft.payload, draft.origin ?? null),
    });
  };

  it('may move the loss to another account, not the amount of inventory nor the day of the count', async () => {
    const id = await caseA('C-1');
    const draftId = drafted(await count('C-1', '145')).id;
    const before = await written();
    for (const change of [
      (p: DraftPayload) => p.lines.forEach((l) => { if (l.debit) l.debit = 50; else l.credit = 50; }),
      (p: DraftPayload) => { p.entry_date = '2026-03-30'; },
    ]) {
      expect((await refusal(corrected(draftId, change))).key).toBe('inventory.count.correction_moves_inventory');
      expect(await written()).toBe(before);
    }
    const posted = await corrected(draftId, (p) => p.lines.forEach((l) => { if (l.debit) l.account_code = '6100'; }));
    expect(await entryLines(posted.entryId)).toEqual(['1140 0.00/55.00', '6100 55.00/0.00']);
    expect(await cache(id)).toBe('145.0000 / 1595.00');
  });
});

describe('the entry of an approved count', () => {
  /** What the ledger holds on inventory (1140) less what the item holds: it stays the same while both move together. */
  const gap = async (id: string) =>
    (await query<{ gap: string }>(
      `SELECT ((SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)
                  FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
                 WHERE je.entity_id = $2 AND je.status = 'posted' AND a.code = '1140')
               - (SELECT current_value FROM inventory_items WHERE id = $1 AND entity_id = $2))::numeric(19,2)::text AS gap`,
      [id, f.entityId]
    )).rows[0].gap;

  it('is neither reversed nor voided alone, naming the item: nothing is written, and another count corrects it', async () => {
    const id = await caseA('UNDO-1');
    const tied = await gap(id);
    const { entryId, entryNumber } = await approveDraft(ctx, drafted(await count('UNDO-1', '145')).id, reviewer);
    expect(await gap(id)).toBe(tied);

    const before = await written();
    for (const door of [
      () => reverseJournalEntry(entryId, f.userId, { reason: 'Miscounted' }),
      () => voidJournalEntry(entryId, f.userId, 'Miscounted'),
    ]) {
      const r = await refusal(door());
      expect(r).toMatchObject({ code: 'INVENTORY_COUNT_NOT_REVERSIBLE', key: 'error.INVENTORY_COUNT_NOT_REVERSIBLE' });
      for (const said of [r.en, r.es]) {
        expect(said).toContain(entryNumber);
        expect(said).toContain('mnemosine inventory count record UNDO-1');
      }
      expect(await written()).toBe(before);
      expect(await cache(id)).toBe('145.0000 / 1595.00');
      expect(await gap(id)).toBe(tied);
    }

    // The shelf did hold 150 on that day: a second count says so, and its own draft brings the five units back.
    const again = await count('UNDO-1', '150');
    expect(again).toMatchObject({ difference: '5.0000', value: '55.00' });
    await approveDraft(ctx, drafted(again).id, reviewer);
    expect(await cache(id)).toBe('150.0000 / 1650.00');
    expect(await gap(id)).toBe(tied);
  });

  it('an approved draft that moved no item still reverses, and so does the entry a sale names', async () => {
    const lines = [{ account_code: '6100', debit: 100 }, { account_code: '1140', credit: 100 }];
    const post = async () => {
      const d = await createDraft(ctx, {
        payload: { entry_date: '2026-03-25', description: 'An ordinary draft', lines }, confidence: 1, reasoning: 'test', model: 'test-model',
      });
      return (await approveDraft(ctx, d.id, reviewer)).entryId;
    };
    const plain = await post();
    await expect(reverseJournalEntry(plain, f.userId, { reason: 'Test' })).resolves.toMatchObject({ reverses_entry_id: plain });

    const named = await post();
    const id = await caseA('UNDO-2');
    await recordInventoryMovements(scope(), f.userId, [{ itemId: id, kind: 'sale', date: '2026-03-25', quantity: '-1', journalEntryId: named }]);
    expect((await movements(id)).map((m) => m.entry)).toContain(named);
    await expect(reverseJournalEntry(named, f.userId, { reason: 'Test' })).resolves.toMatchObject({ reverses_entry_id: named });
  });
});

describe('what a count refuses, writing nothing', () => {
  it('a quantity below zero or finer than four decimals, a bad date, no source, an unknown item, a closed period', async () => {
    await caseA('BAD-1');
    const before = await written();
    expect((await refusal(count('BAD-1', '-1'))).key).toBe('inventory.count.quantity_invalid');
    expect((await refusal(count('BAD-1', '1.00001'))).key).toBe('inventory.count.quantity_invalid');
    expect((await refusal(count('BAD-1', '10', '31/03/2026'))).key).toBe('inventory.count.date_invalid');
    expect((await refusal(count('BAD-1', '10', '2026-02-30'))).key).toBe('inventory.count.date_invalid');
    expect((await refusal(count('BAD-1', '10', '2026-03-31', '  '))).key).toBe('inventory.count.source_required');
    expect((await refusal(count('NOPE', '10'))).key).toBe('inventory.item.not_found');
    await setMarch('hard_close');
    try {
      const closed = await refusal(count('BAD-1', '145'));
      expect(closed.key).toBe('inventory.count.period_closed');
      expect(closed.en).toContain('2026-03-31');
      // A count that matches posts nothing, so the state of its period does not matter.
      expect(await count('BAD-1', '150')).toMatchObject({ draft: null });
    } finally {
      await setMarch('open');
    }
    expect(await written()).toBe(before);
  });

  it('an item of another entity of the firm', async () => {
    await caseA('MINE-1');
    const other = { tenantId: f.tenantId, entityId: '00000000-0000-4000-8000-000000000001' };
    expect((await refusal(recordInventoryCount(other, { code: 'MINE-1', counted: '1', asOf: '2026-03-31', source: 'x' }))).key)
      .toBe('inventory.item.not_found');
  });
});

describe('the leaf', () => {
  it('inventory count record prints the draft and the VAT statement, or that the count matches', async () => {
    await caseA('CLI-1');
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
        await program.parseAsync(['node', 'mnemosine', 'inventory', 'count', 'record', ...argv, '--entity', f.entityId, '--tenant', f.tenantId]);
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }
      return seen;
    };
    const args = ['--as-of', '2026-03-31', '--source', 'conteo'];
    const matches = await cli('CLI-1', '--counted', '150', ...args);
    expect(matches.errors).toEqual([]);
    expect(matches.exitCode).toBe(0);
    expect(matches.out).toContain('nothing was written');
    const json = await cli('CLI-1', '--counted', '150', ...args, '--json');
    expect((JSON.parse(json.out) as { rows: unknown[] }).rows).toMatchObject([{ item: 'CLI-1', difference: '0.0000', draft: null }]);
    const short = await cli('CLI-1', '--counted', '145', ...args);
    expect(short.exitCode).toBe(0);
    expect(short.out).toContain('55.00');
    expect(short.out).toContain('VAT');
    expect(short.out).toContain('mnemosine review');
  }, 60_000);
});

// Last: it changes the formula the items after it are born with.
describe('under first-in first-out', () => {
  it('a shortage leaves the oldest layer, a surplus comes at the last receipt\'s cost, and a later sale is costed again', async () => {
    await resolvePolicy(scope(), 'inventory_cost_formula', 'fifo', 'mne-001-1211@test');
    const id = await caseA('F-1');
    // 50 left at 10.00 and 100 at 12.00; 50 more leave in April at 500.00.
    await move(id, 'sale', '2026-04-10', '-50');
    const r = await count('F-1', '145');
    expect(r).toMatchObject({ booked: '150.0000', value: '-50.00' });
    // The April sale loses 5 units at 10.00 and takes 5 at 12.00: 10.00 more.
    const draft = (await getDraft(ctx, drafted(r).id))!;
    expect(draft.ai_reasoning).toContain('10.00 more');
    await approveDraft(ctx, draft.id, reviewer);
    expect((await movements(id)).slice(-2).map((m) => m.row)).toEqual([
      'count_adjustment 2026-03-31 -5.0000 -50.00', 'recost 2026-04-10 0.0000 -10.00',
    ]);
    expect(await cache(id)).toBe('95.0000 / 1140.00');
    const layers = await query<{ layer: string }>(
      `SELECT remaining_quantity::numeric(19,4) || ' / ' || remaining_value::numeric(19,2) AS layer
         FROM inventory_layers WHERE item_id = $1 ORDER BY acquired_date`,
      [id]
    );
    expect(layers.rows.map((l) => l.layer)).toEqual(['0.0000 / 0.00', '95.0000 / 1140.00']);

    const more = await count('F-1', '97', '2026-04-30');
    expect(more).toMatchObject({ booked: '95.0000', value: '24.00' });
    await approveDraft(ctx, drafted(more).id, reviewer);
    expect(await cache(id)).toBe('97.0000 / 1164.00');
  });
});
