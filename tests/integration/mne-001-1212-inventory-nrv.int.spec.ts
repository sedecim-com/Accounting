import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, storeUncheckedAnswer, type Fixture } from './helpers/tenant-fixture.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { createInventoryItem } from '../../src/services/inventory/item-service.js';
import { recordInventoryMovements } from '../../src/services/inventory/movement-writer.js';
import { recordInventoryCount } from '../../src/services/inventory/count-record.js';
import { recordNetRealizableValue, type NrvOutcome } from '../../src/services/inventory/nrv-record.js';
import { getPeriodCloseStatus } from '../../src/services/accounting/period-close.js';
import {
  approveDraft, autoApproveDraftByPolicy, canonicalDraftHash, getDraft, rejectDraft, type DraftPayload, type Reviewer,
} from '../../src/ai/draft-service.js';
import { reverseJournalEntry, voidJournalEntry } from '../../src/services/accounting/posting.js';
import { registerInventoryCommand } from '../../src/cli/inventory-command.js';
import type { AgentContext } from '../../src/ai/context.js';

// ============================================================
// MNE-001-1212 (#1464, part 11 of 14) · THE NET REALIZABLE VALUE AT THE CLOSE
//
// A person captures what the units held of an item are expected to bring, with
// its source; a figure below cost waits as a write-down in `mnemosine review`,
// credited as the panel key `inventory_nrv_writedown_credit` answers. Case F
// of the plan of #1464 (comment 7653987993, §9), after case E (145 units at
// 1,595.00): 145.00, then a recovery of 110.00, and never more than 145.00.
//
//   · `allowance` (default): the item keeps its cost and a later sale leaves
//     at it; the write-down stands on 1149;
//   · `direct`: the item takes the write-down and a later sale leaves at the
//     written-down cost.
// Synthetic data only.
// ============================================================

const KEY = 'inventory_nrv_writedown_credit';
const PRODUCER = 'mnemosine/inventory-nrv';

let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });
/** The firm's answer to the key; `null` leaves it unanswered, as it is seeded. */
let answered = false;
const answer = async (value: string | null) => {
  if (answered) await reopenPolicy(scope(), KEY, 'it@example.test');
  if (value !== null) await resolvePolicy(scope(), KEY, value, 'mne-001-1212@test');
  answered = value !== null;
};

type Kind = 'opening' | 'receipt' | 'sale';
const move = (itemId: string, kind: Kind, date: string, quantity: string, value?: string) =>
  recordInventoryMovements(scope(), f.userId, [{ itemId, kind, date, quantity, value }]);

const nrv = (code: string, amount: string, asOf = '2026-03-31', source = 'Lista de precios de marzo') =>
  recordNetRealizableValue(scope(), { code, nrv: amount, asOf, source });

const drafted = (o: NrvOutcome): string => {
  expect(o.draft).not.toBeNull();
  return o.draft!.id;
};
const approve = async (o: NrvOutcome) => approveDraft(ctx, drafted(o), reviewer);

/** Case E: 100 @ 10.00 and 100 @ 12.00, 50 sold, and a count of 145 approved: 145 units at 1,595.00. */
async function caseE(code: string): Promise<string> {
  const { id } = await createInventoryItem(scope(), { code, name: `Mercancía ${code}`, userId: f.userId });
  await move(id, 'receipt', '2026-03-01', '100', '1000.00');
  await move(id, 'receipt', '2026-03-02', '100', '1200.00');
  await move(id, 'sale', '2026-03-20', '-50');
  const count = await recordInventoryCount(scope(), { code, counted: '145', asOf: '2026-03-31', source: 'conteo' });
  await approveDraft(ctx, count.draft!.id, reviewer);
  expect(await cache(id)).toBe('145.0000 / 1595.00');
  return id;
}

const cache = async (id: string) =>
  (await query<{ held: string }>(
    `SELECT current_quantity::numeric(19,4) || ' / ' || current_value::numeric(19,2) AS held
       FROM inventory_items WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId]
  )).rows[0].held;

const movements = async (id: string) =>
  (await query<{ row: string; entry: string | null }>(
    `SELECT kind || ' ' || movement_date || ' ' || quantity::numeric(19,4) || ' ' || value::numeric(19,2) AS row,
            journal_entry_id::text AS entry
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

/** The posted balance of an account, debits less credits. */
const balance = async (code: string) =>
  (await query<{ b: string }>(
    `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS b
       FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [f.entityId, code]
  )).rows[0].b;

/** Every row a capture could write: entries, movements and drafts of the entity. */
const written = async () =>
  (await query<{ n: string }>(
    `SELECT (SELECT count(*) FROM journal_entries WHERE entity_id = $1) || '/' ||
            (SELECT count(*) FROM inventory_movements WHERE entity_id = $1) || '/' ||
            (SELECT count(*) FROM ai_drafts WHERE entity_id = $1) AS n`,
    [f.entityId]
  )).rows[0].n;

const lineText = (l: { account_code: string; debit?: number; credit?: number }) =>
  `${l.account_code} ${(l.debit ?? 0).toFixed(2)}/${(l.credit ?? 0).toFixed(2)}`;
const draftLines = async (o: NrvOutcome) => (await getDraft(ctx, drafted(o)))!.payload.lines.map(lineText).sort();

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
  f = await crearInquilino('MNE-001-1212 inventory NRV');
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies(scope());
  await resolvePolicy(scope(), 'lleva_inventarios', 'perpetuos', 'mne-001-1212@test');
  ctx = { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1212', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' };
  reviewer = { userId: f.userId, email: (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email };
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

describe('F · with no answer to the key, the write-down is credited to the allowance', () => {
  let id = '';
  let draftId = '';

  it('1,450.00 against a cost of 1,595.00 proposes 145.00 to 1149; nothing posts, and the draft states figure and source', async () => {
    id = await caseE('F-1');
    const [entries, moved, drafts] = (await written()).split('/').map(Number);
    const r = await nrv('F-1', '1450.00');
    expect(r).toMatchObject({
      item: 'F-1', as_of: '2026-03-31', quantity: '145.0000', cost: '1595.00', nrv: '1450.00',
      written_down: '0.00', adjustment: '-145.00', credit: 'allowance',
    });
    draftId = drafted(r);
    expect(await written()).toBe(`${entries}/${moved}/${drafts + 1}`);

    const draft = (await getDraft(ctx, draftId))!;
    expect(draft).toMatchObject({ status: 'pending_review', ai_model: PRODUCER, user_request: 'Lista de precios de marzo' });
    expect(draft.payload.entry_date).toBe('2026-03-31');
    expect(draft.payload.lines.map(lineText).sort()).toEqual(['1149 0.00/145.00', '5100 145.00/0.00']);
    for (const said of ['1450.00', '1595.00', 'Lista de precios de marzo', 'IAS 2']) expect(draft.ai_reasoning).toContain(said);
  });

  it('while it waits, March does not close and names it; a second capture is refused, and no policy approves it', async () => {
    const status = await getPeriodCloseStatus(f.periodos[3], f.entityId);
    expect(status.can_close).toBe(false);
    expect(status.blocking_issues.join('\n')).toContain(draftId);

    const before = await written();
    const again = await refusal(nrv('F-1', '1450.00'));
    expect(again.key).toBe('inventory.nrv.draft_open');
    expect(again.en).toContain(draftId);
    await expect(autoApproveDraftByPolicy(ctx, draftId)).rejects.toThrow(/person/);
    expect(await written()).toBe(before);
  });

  it('approved, the item keeps its cost and no movement is written; the same figure again proposes nothing', async () => {
    const before = await movements(id);
    const { entryId } = await approveDraft(ctx, draftId, reviewer);
    expect(await entryLines(entryId)).toEqual(['1149 0.00/145.00', '5100 145.00/0.00']);
    expect(await cache(id)).toBe('145.0000 / 1595.00');
    expect(await movements(id)).toEqual(before);
    const audit = await query<{ reason: string }>(
      `SELECT reason FROM audit_log WHERE legal_entity_id = $1 AND entity_type = 'inventory_item' AND entity_id = $2 AND action = 'update'`,
      [f.entityId, id]
    );
    expect(audit.rows.map((r) => r.reason)).toEqual([expect.stringContaining('Lista de precios de marzo')]);

    const rows = await written();
    expect(await nrv('F-1', '1450.00')).toMatchObject({ written_down: '145.00', adjustment: '0.00', draft: null });
    await expect(approveDraft(ctx, draftId, reviewer)).rejects.toThrow(/already approved/);
    expect(await written()).toBe(rows);
  });

  it('1,560.00 in April recovers 110.00, and 1,700.00 in May the 35.00 that are left: 145.00 in all', async () => {
    const april = await nrv('F-1', '1560.00', '2026-04-30');
    expect(april).toMatchObject({ written_down: '145.00', adjustment: '110.00' });
    expect(await draftLines(april)).toEqual(['1149 110.00/0.00', '5100 0.00/110.00']);
    await approve(april);
    const may = await nrv('F-1', '1700.00', '2026-05-31');
    expect(may).toMatchObject({ written_down: '35.00', adjustment: '35.00' });
    await approve(may);
    expect(await nrv('F-1', '9999.00', '2026-06-30')).toMatchObject({ written_down: '0.00', adjustment: '0.00', draft: null });
    expect(await balance('1149')).toBe('0.00');
    expect(await cache(id)).toBe('145.0000 / 1595.00');
  });

  it('1,700.00 straight after the write-down stops at 145.00', async () => {
    await caseE('F-2');
    await approve(await nrv('F-2', '1450.00'));
    const r = await nrv('F-2', '1700.00', '2026-04-30');
    expect(r).toMatchObject({ adjustment: '145.00' });
    await approve(r);
    expect(await balance('1149')).toBe('0.00');
  });

  it('a later sale leaves at cost, and the next close releases what the units sold no longer need', async () => {
    const sold = await caseE('F-3');
    await approve(await nrv('F-3', '1450.00'));
    expect((await move(sold, 'sale', '2026-04-10', '-45')).movements[0].value).toBe('-495.00');
    // 100 units at 1,100.00, worth 1,030.00: 70.00 are needed and 145.00 stand.
    const r = await nrv('F-3', '1030.00', '2026-04-30');
    expect(r).toMatchObject({ quantity: '100.0000', cost: '1100.00', written_down: '145.00', adjustment: '75.00' });
    await approve(r);
    // With no unit left, nothing needs the allowance.
    await move(sold, 'sale', '2026-05-10', '-100');
    const gone = await nrv('F-3', '0', '2026-05-31');
    expect(gone).toMatchObject({ quantity: '0.0000', cost: '0.00', written_down: '70.00', adjustment: '70.00' });
    await approve(gone);
    expect(await balance('1149')).toBe('0.00');
  });
});

describe('F · under `direct`, the write-down is credited to the inventory', () => {
  beforeAll(() => answer('direct'));
  afterAll(() => answer(null));

  it('approved, the item holds 145 / 1,450.00 and its movement names the entry; the sales after it are costed at that', async () => {
    const id = await caseE('D-1');
    // Sold in April before March is written down: 30 at 11.00, 10.00 afterwards.
    await move(id, 'sale', '2026-04-05', '-30');
    const tied = Number(await balance('1140')) - 1265;
    const r = await nrv('D-1', '1450.00');
    expect(r).toMatchObject({ quantity: '145.0000', cost: '1595.00', adjustment: '-145.00', credit: 'direct' });
    expect(await draftLines(r)).toEqual(['1140 0.00/145.00', '5100 145.00/0.00']);
    expect((await getDraft(ctx, drafted(r)))!.ai_reasoning).toContain('30.00 less');
    const { entryId } = await approve(r);

    const rows = await movements(id);
    expect(rows.slice(-2).map((m) => m.row)).toEqual(['cost_adjustment 2026-03-31 0.0000 -145.00', 'recost 2026-04-05 0.0000 30.00']);
    expect(rows.at(-2)!.entry).toBe(entryId);
    expect(await entryLines(rows.at(-1)!.entry!)).toEqual(['1140 30.00/0.00', '5100 0.00/30.00']);
    expect(await cache(id)).toBe('115.0000 / 1150.00');
    expect((await move(id, 'sale', '2026-04-10', '-15')).movements[0].value).toBe('-150.00');
    // The ledger moved with the item: 145.00 out and 30.00 back (the last sale was given no document to post its cost).
    expect(Number(await balance('1140')) - 1150).toBeCloseTo(tied, 2);

    const before = await written();
    expect(await nrv('D-1', '1450.00')).toMatchObject({ written_down: '145.00', adjustment: '0.00', draft: null });
    expect(await written()).toBe(before);
  });

  it('a recovery goes back to the item and stops at what is left of the write-down in the units held', async () => {
    const id = await caseE('D-2');
    await approve(await nrv('D-2', '1450.00'));
    const partly = await nrv('D-2', '1560.00', '2026-04-30');
    expect(partly).toMatchObject({ cost: '1595.00', written_down: '145.00', adjustment: '110.00' });
    expect(await draftLines(partly)).toEqual(['1140 110.00/0.00', '5100 0.00/110.00']);
    await approve(partly);
    expect(await cache(id)).toBe('145.0000 / 1560.00');
    const rest = await nrv('D-2', '1700.00', '2026-05-31');
    expect(rest).toMatchObject({ adjustment: '35.00' });
    await approve(rest);
    expect(await cache(id)).toBe('145.0000 / 1595.00');

    // 45 of 145 units sold take their part of the write-down with them.
    const sold = await caseE('D-3');
    await approve(await nrv('D-3', '1450.00'));
    await move(sold, 'sale', '2026-04-10', '-45');
    const r = await nrv('D-3', '9999.00', '2026-04-30');
    expect(r).toMatchObject({ quantity: '100.0000', cost: '1100.00', written_down: '100.00', adjustment: '100.00' });
    await approve(r);
    expect(await cache(sold)).toBe('100.0000 / 1100.00');
  });

  it('a write-down that stands on the allowance is recovered there first, whatever the key says now', async () => {
    await answer('allowance');
    const id = await caseE('D-4');
    await approve(await nrv('D-4', '1495.00'));
    await answer('direct');
    const more = await nrv('D-4', '1450.00', '2026-04-30');
    expect(more).toMatchObject({ written_down: '100.00', adjustment: '-45.00' });
    await approve(more);
    expect(await cache(id)).toBe('145.0000 / 1550.00');
    // It stands in both places: a recovery smaller than either leaves the item alone.
    const part = await nrv('D-4', '1475.00', '2026-05-15');
    expect(await draftLines(part)).toEqual(['1149 25.00/0.00', '5100 0.00/25.00']);
    await approve(part);
    expect(await cache(id)).toBe('145.0000 / 1550.00');
    const back = await nrv('D-4', '1700.00', '2026-05-31');
    expect(back).toMatchObject({ written_down: '120.00', adjustment: '120.00' });
    expect(await draftLines(back)).toEqual(['1140 45.00/0.00', '1149 75.00/0.00', '5100 0.00/120.00']);
    await approve(back);
    expect(await cache(id)).toBe('145.0000 / 1595.00');
    expect(await balance('1149')).toBe('0.00');
  });
});

describe('two captures at the same moment', () => {
  it('leave one draft, and two approvals of it post one write-down', async () => {
    await caseE('TWICE-1');
    const both = await Promise.allSettled([nrv('TWICE-1', '1450.00'), nrv('TWICE-1', '1450.00')]);
    expect(both.map((c) => c.status).sort()).toEqual(['fulfilled', 'rejected']);
    const won = both.find((c) => c.status === 'fulfilled') as PromiseFulfilledResult<NrvOutcome>;
    const approvals = await Promise.allSettled([approve(won.value), approve(won.value)]);
    expect(approvals.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await nrv('TWICE-1', '1450.00')).toMatchObject({ written_down: '145.00', draft: null });
  });
});

describe('an item whose figures changed after the draft', () => {
  it('a purchase dated before the capture: the approval is refused, and nothing is written', async () => {
    const id = await caseE('STALE-1');
    const r = await nrv('STALE-1', '1450.00');
    await move(id, 'receipt', '2026-03-15', '10', '130.00');
    const before = await written();
    const no = await refusal(approve(r));
    expect(no.key).toBe('inventory.nrv.draft_stale');
    for (const said of [no.en, no.es]) expect(said).toContain('STALE-1');
    expect(await written()).toBe(before);
    expect((await getDraft(ctx, drafted(r)))!.status).toBe('pending_review');
    await rejectDraft(ctx, drafted(r), reviewer, 'the item moved');
    await approve(await nrv('STALE-1', '1450.00'));
  });

  it('a sale dated after the capture changes nothing at that date, and the approval goes on', async () => {
    const id = await caseE('STALE-2');
    const r = await nrv('STALE-2', '1450.00');
    await move(id, 'sale', '2026-04-02', '-10');
    await expect(approve(r)).resolves.toBeDefined();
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

  it('may move the loss to another account, not the write-down, its account or its day', async () => {
    await caseE('C-1');
    const draftId = drafted(await nrv('C-1', '1450.00'));
    const before = await written();
    for (const change of [
      (p: DraftPayload) => p.lines.forEach((l) => { if (l.debit) l.debit = 50; else l.credit = 50; }),
      (p: DraftPayload) => { p.entry_date = '2026-03-30'; },
      (p: DraftPayload) => p.lines.forEach((l) => { if (l.credit) l.account_code = '1140'; }),
    ]) {
      expect((await refusal(corrected(draftId, change))).key).toBe('inventory.nrv.correction_moves_writedown');
      expect(await written()).toBe(before);
    }
    const posted = await corrected(draftId, (p) => p.lines.forEach((l) => { if (l.debit) l.account_code = '6100'; }));
    expect(await entryLines(posted.entryId)).toEqual(['1149 0.00/145.00', '6100 145.00/0.00']);
  });
});

describe('the entry of an approved write-down', () => {
  it.each(['allowance', 'direct'])('credited as `%s`, it is neither reversed nor voided alone, naming the item and the way out', async (credit) => {
    await answer(credit);
    try {
      const code = `UNDO-${credit}`;
      const id = await caseE(code);
      const { entryId, entryNumber } = await approve(await nrv(code, '1450.00'));
      const before = await written();
      const held = await cache(id);
      for (const door of [
        () => reverseJournalEntry(entryId, f.userId, { reason: 'Wrong price list' }),
        () => voidJournalEntry(entryId, f.userId, 'Wrong price list'),
      ]) {
        const r = await refusal(door());
        expect(r).toMatchObject({ code: 'INVENTORY_NRV_NOT_REVERSIBLE', key: 'error.INVENTORY_NRV_NOT_REVERSIBLE' });
        for (const said of [r.en, r.es]) {
          expect(said).toContain(entryNumber);
          expect(said).toContain(`mnemosine inventory nrv record ${code}`);
        }
        expect(await written()).toBe(before);
        expect(await cache(id)).toBe(held);
      }
      // The right figure at the same date takes it back with its own draft.
      const right = await nrv(code, '1595.00');
      expect(right).toMatchObject({ adjustment: '145.00' });
      await approve(right);
      expect(await cache(id)).toBe('145.0000 / 1595.00');
    } finally {
      await answer(null);
    }
  });
});

describe('what a capture refuses, writing nothing', () => {
  it('a figure below zero or finer than a cent, a bad date, no source, an unknown item, a closed period, a date before the last one', async () => {
    await caseE('BAD-1');
    const before = await written();
    expect((await refusal(nrv('BAD-1', '-1'))).key).toBe('inventory.nrv.amount_invalid');
    expect((await refusal(nrv('BAD-1', '1.001'))).key).toBe('inventory.nrv.amount_invalid');
    expect((await refusal(nrv('BAD-1', '10', '2026-02-30'))).key).toBe('inventory.nrv.date_invalid');
    expect((await refusal(nrv('BAD-1', '10', '2026-03-31', '  '))).key).toBe('inventory.nrv.source_required');
    expect((await refusal(nrv('NOPE', '10'))).key).toBe('inventory.item.not_found');
    const march = (status: string) =>
      query(`UPDATE fiscal_periods SET status = $3 WHERE id = $1 AND entity_id = $2`, [f.periodos[3], f.entityId, status]);
    await march('hard_close');
    try {
      expect((await refusal(nrv('BAD-1', '1450.00'))).key).toBe('inventory.nrv.period_closed');
      expect(await nrv('BAD-1', '1600.00')).toMatchObject({ adjustment: '0.00', draft: null });
    } finally {
      await march('open');
    }
    expect(await written()).toBe(before);

    await approve(await nrv('BAD-1', '1450.00', '2026-04-30'));
    const earlier = await refusal(nrv('BAD-1', '1400.00', '2026-03-31'));
    expect(earlier.key).toBe('inventory.nrv.later_recorded');
    expect(earlier.en).toContain('2026-04-30');
  });

  it('an answer the key does not offer, and an item of another entity of the firm', async () => {
    await caseE('BAD-2');
    await answer(null);
    await storeUncheckedAnswer(f, KEY, 'reserva');
    answered = true;
    try {
      const r = await refusal(nrv('BAD-2', '1450.00'));
      expect(r.key).toBe('error.POLICY_VALUE_UNKNOWN.stored');
      expect(r.en).toContain('reserva');
    } finally {
      await answer(null);
    }
    const other = { tenantId: f.tenantId, entityId: '00000000-0000-4000-8000-000000000001' };
    expect((await refusal(recordNetRealizableValue(other, { code: 'BAD-2', nrv: '1', asOf: '2026-03-31', source: 'x' }))).key)
      .toBe('inventory.item.not_found');
  });

  it('a recovery on US GAAP books, which waits for release 1.2; the write-down is proposed', async () => {
    await caseE('US-1');
    const books = (standard: string) => query(`UPDATE legal_entities SET accounting_standard = $2 WHERE id = $1`, [f.entityId, standard]);
    await books('us_gaap');
    try {
      await approve(await nrv('US-1', '1450.00'));
      const before = await written();
      const r = await refusal(nrv('US-1', '1560.00', '2026-04-30'));
      expect(r.key).toBe('error.INVENTORY_NRV_RECOVERY_US_GAAP');
      expect(await written()).toBe(before);
    } finally {
      await books('mx_nif');
    }
  });
});

describe('the leaf', () => {
  it('inventory nrv record prints the write-down and its draft, or that there is nothing to propose', async () => {
    await caseE('CLI-1');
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
        await program.parseAsync(['node', 'mnemosine', 'inventory', 'nrv', 'record', ...argv, '--entity', f.entityId, '--tenant', f.tenantId]);
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }
      return seen;
    };
    const args = ['--as-of', '2026-03-31', '--source', 'lista'];
    const none = await cli('CLI-1', '--nrv', '1600.00', ...args);
    expect(none.errors).toEqual([]);
    expect(none.exitCode).toBe(0);
    expect(none.out).toContain('nothing was written');
    const json = await cli('CLI-1', '--nrv', '1600.00', ...args, '--json');
    expect((JSON.parse(json.out) as { rows: unknown[] }).rows).toMatchObject([{ item: 'CLI-1', adjustment: '0.00', draft: null }]);
    const down = await cli('CLI-1', '--nrv', '1450.00', ...args);
    expect(down.exitCode).toBe(0);
    for (const said of ['145.00', '1149', 'mnemosine review']) expect(down.out).toContain(said);
  }, 60_000);
});

// Last: it changes the formula the items after it are born with.
describe('under first-in first-out, credited to the inventory', () => {
  it('each layer bears the write-down by its value, and the next sale leaves the oldest at what is left', async () => {
    await resolvePolicy(scope(), 'inventory_cost_formula', 'fifo', 'mne-001-1212@test');
    await answer('direct');
    const { id } = await createInventoryItem(scope(), { code: 'FIFO-1', name: 'Mercancía', userId: f.userId });
    await move(id, 'receipt', '2026-03-01', '50', '500.00');
    await move(id, 'receipt', '2026-03-02', '100', '1200.00');
    await approve(await nrv('FIFO-1', '1530.00'));
    const layers = await query<{ layer: string }>(
      `SELECT remaining_quantity::numeric(19,4) || ' / ' || remaining_value::numeric(19,2) AS layer
         FROM inventory_layers WHERE item_id = $1 ORDER BY acquired_date`,
      [id]
    );
    expect(layers.rows.map((l) => l.layer)).toEqual(['50.0000 / 450.00', '100.0000 / 1080.00']);
    expect((await move(id, 'sale', '2026-04-10', '-50')).movements[0].value).toBe('-450.00');
    expect(await cache(id)).toBe('100.0000 / 1080.00');
  });
});
