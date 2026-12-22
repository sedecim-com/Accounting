import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import {
  replayItem,
  type InventoryCostFormula,
  type InventoryMovementInput,
  type ItemReplay,
} from '../../../src/services/inventory/costing.js';
import { AccountingError } from '../../../src/utils/errors.js';

/**
 * MNE-001-1203 · #1464 part 2 of 14: the pure cost and replay module.
 *
 * The hand figures are those of the plan on #1464 (comment 7653987993, §9:
 * cases A, B, C, D) and of plan v2 (comment 7654736663, §4: cases N, N0, R),
 * which the owner approved with his answers of 12 Dec 2026 (comment
 * 7654188496): negative stock is allowed (Q3) and a back-dated document
 * re-costs every later movement of the item (Q4).
 *
 * `write` plays the movement writer of part 4: it replays the item's history
 * with the new movement in it and posts, for a sale or a return, the cost the
 * replay gives that movement at that moment. Inbound movements are facts and
 * post their own value. What a later movement changes shows up as the pending
 * difference of an earlier one, never as an edit of the value it posted.
 */

type Kind = InventoryMovementInput['kind'];

class Item {
  readonly movements: InventoryMovementInput[] = [];

  constructor(readonly formula: InventoryCostFormula) {}

  write(
    id: string,
    movementDate: string,
    kind: Kind,
    quantity: string,
    value = '0.00',
    links: { returnsMovementId?: string; correctsMovementId?: string; reversesMovementId?: string; lotMovementId?: string } = {}
  ): ItemReplay {
    const seq = this.movements.length + 1;
    const draft: InventoryMovementInput = { id, seq, movementDate, kind, quantity, value, ...links };
    if (kind === 'sale' || kind === 'sale_return') {
      const priced = replayItem(this.formula, [...this.movements, draft]);
      draft.value = row(priced, id).shouldValue.toFixed(2);
    }
    this.movements.push(draft);
    return replayItem(this.formula, this.movements);
  }

  /** Posts every pending difference as a recost row, as part 4's poster will. */
  settle(movementDate: string): ItemReplay {
    const pending = replayItem(this.formula, this.movements).movements.filter(
      (m) => !m.pendingDifference.isZero()
    );
    for (const m of pending) {
      this.write(`recost-${m.id}-${this.movements.length + 1}`, movementDate, 'recost', '0', m.pendingDifference.toFixed(2), {
        correctsMovementId: m.id,
      });
    }
    return replayItem(this.formula, this.movements);
  }

  posted(id: string): string {
    const found = this.movements.find((m) => m.id === id);
    if (!found) throw new Error(`no movement ${id}`);
    return new Decimal(found.value).toFixed(2);
  }
}

function row(replay: ItemReplay, id: string) {
  const found = replay.movements.find((m) => m.id === id);
  if (!found) throw new Error(`no costed movement ${id}`);
  return found;
}

const fixed = (d: Decimal): string => d.toFixed(2);

function layers(replay: ItemReplay): string[] {
  return replay.layers.map(
    (l) => `${l.movementId} ${l.remainingQuantity.toFixed(4)} / ${l.remainingValue.toFixed(2)}`
  );
}

function expectRefusal(run: () => unknown, code: string): void {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(AccountingError);
    expect((e as AccountingError).code).toBe(code);
    expect((e as AccountingError).messageKey?.key).toMatch(/^inventory\.costing\./);
    return;
  }
  throw new Error(`expected ${code}, nothing was refused`);
}

/** Case A's purchases: 100 @ 10.00 and 100 @ 12.00. */
function caseAPurchases(formula: InventoryCostFormula): Item {
  const item = new Item(formula);
  item.write('p1', '2026-03-01', 'receipt', '100', '1000.00');
  item.write('p2', '2026-03-02', 'receipt', '100', '1200.00');
  return item;
}

describe('A · weighted average', () => {
  it('a sale of 50 costs 550.00 and leaves 150 @ 11.0000, 1,650.00', () => {
    const item = caseAPurchases('weighted_average');
    const pool = replayItem('weighted_average', item.movements);
    expect(fixed(pool.value)).toBe('2200.00');
    expect(pool.averageUnitCost?.toFixed(4)).toBe('11.0000');

    const after = item.write('s1', '2026-03-05', 'sale', '-50');
    expect(item.posted('s1')).toBe('-550.00');
    expect(after.quantity.toFixed(4)).toBe('150.0000');
    expect(fixed(after.value)).toBe('1650.00');
    expect(after.averageUnitCost?.toFixed(4)).toBe('11.0000');
    expect(after.layers).toEqual([]);
    expect(row(after, 's1').pendingDifference.isZero()).toBe(true);
  });
});

describe('B · first-in first-out', () => {
  it('a sale of 50 leaves L1 at 500.00 for 500.00, and L1 keeps 50 / 500.00 beside L2 100 / 1,200.00', () => {
    const item = caseAPurchases('fifo');
    const after = item.write('s1', '2026-03-05', 'sale', '-50');
    expect(item.posted('s1')).toBe('-500.00');
    expect(layers(after)).toEqual(['p1 50.0000 / 500.00', 'p2 100.0000 / 1200.00']);
    expect(fixed(after.value)).toBe('1700.00');
    expect(after.consumptions.map((c) => `${c.movementId}←${c.layerMovementId} ${c.quantity.toFixed(4)} / ${fixed(c.value)}`)).toEqual([
      's1←p1 50.0000 / 500.00',
    ]);
  });
});

describe('C · cents: an average with four decimals posts at the cent and the rest stays behind', () => {
  function threePurchases(formula: InventoryCostFormula): Item {
    const item = new Item(formula);
    item.write('p1', '2026-03-01', 'receipt', '3', '10.00');
    item.write('p2', '2026-03-02', 'receipt', '3', '10.00');
    item.write('p3', '2026-03-03', 'receipt', '3', '10.01');
    return item;
  }

  it('weighted average: 13.34, 13.34 and 3.33, and the pool ends at 0.00', () => {
    const item = threePurchases('weighted_average');
    expect(replayItem('weighted_average', item.movements).averageUnitCost?.toFixed(4)).toBe('3.3344');

    const first = item.write('s1', '2026-03-04', 'sale', '-4');
    expect(item.posted('s1')).toBe('-13.34');
    expect(`${first.quantity.toFixed(4)} / ${fixed(first.value)}`).toBe('5.0000 / 16.67');

    const second = item.write('s2', '2026-03-05', 'sale', '-4');
    expect(item.posted('s2')).toBe('-13.34');
    expect(`${second.quantity.toFixed(4)} / ${fixed(second.value)}`).toBe('1.0000 / 3.33');

    const last = item.write('s3', '2026-03-06', 'sale', '-1');
    expect(item.posted('s3')).toBe('-3.33');
    expect(fixed(last.value)).toBe('0.00');
    expect(last.quantity.isZero()).toBe(true);
    expect(last.averageUnitCost).toBeNull();
  });

  it('first-in first-out: 13.33, 13.34 and 3.34, each layer keeping its own remainder', () => {
    const item = threePurchases('fifo');
    const first = item.write('s1', '2026-03-04', 'sale', '-4');
    expect(item.posted('s1')).toBe('-13.33');
    expect(layers(first)).toEqual(['p1 0.0000 / 0.00', 'p2 2.0000 / 6.67', 'p3 3.0000 / 10.01']);

    const second = item.write('s2', '2026-03-05', 'sale', '-4');
    expect(item.posted('s2')).toBe('-13.34');
    expect(layers(second)).toEqual(['p1 0.0000 / 0.00', 'p2 0.0000 / 0.00', 'p3 1.0000 / 3.34']);

    const last = item.write('s3', '2026-03-06', 'sale', '-1');
    expect(item.posted('s3')).toBe('-3.34');
    expect(fixed(last.value)).toBe('0.00');
  });
});

describe('D · a return comes back at the cost of the sale it reverses', () => {
  it('first-in first-out: 10 of the 50 come back at 100.00 onto L1, and the other 40 take the rest, 400.00', () => {
    const item = caseAPurchases('fifo');
    item.write('s1', '2026-03-05', 'sale', '-50');
    const back = item.write('r1', '2026-03-06', 'sale_return', '10', '0.00', { returnsMovementId: 's1' });
    expect(item.posted('r1')).toBe('100.00');
    expect(layers(back)).toEqual(['p1 60.0000 / 600.00', 'p2 100.0000 / 1200.00']);

    const rest = item.write('r2', '2026-03-07', 'sale_return', '40', '0.00', { returnsMovementId: 's1' });
    expect(item.posted('r2')).toBe('400.00');
    expect(layers(rest)).toEqual(['p1 100.0000 / 1000.00', 'p2 100.0000 / 1200.00']);
    expect(fixed(rest.value)).toBe('2200.00');
  });

  it('weighted average: the same 10 come back at 110.00, leaving 160 / 1,760.00', () => {
    const item = caseAPurchases('weighted_average');
    item.write('s1', '2026-03-05', 'sale', '-50');
    const back = item.write('r1', '2026-03-06', 'sale_return', '10', '0.00', { returnsMovementId: 's1' });
    expect(item.posted('r1')).toBe('110.00');
    expect(`${back.quantity.toFixed(4)} / ${fixed(back.value)}`).toBe('160.0000 / 1760.00');

    const rest = item.write('r2', '2026-03-07', 'sale_return', '40', '0.00', { returnsMovementId: 's1' });
    expect(item.posted('r2')).toBe('440.00');
    expect(fixed(rest.value)).toBe('2200.00');
  });

  it('a return of more units than the sale has left is refused', () => {
    const item = caseAPurchases('fifo');
    item.write('s1', '2026-03-05', 'sale', '-50');
    item.write('r1', '2026-03-06', 'sale_return', '40', '0.00', { returnsMovementId: 's1' });
    expectRefusal(
      () => item.write('r2', '2026-03-07', 'sale_return', '11', '0.00', { returnsMovementId: 's1' }),
      'INVENTORY_RETURN_EXCEEDS_SALE'
    );
  });
});

describe('N · negative stock: the sale posts at the current cost, the covering purchase re-costs it', () => {
  it('weighted average: 3,000.00 posted, +400.00 pending once 50 @ 120.00 arrive, pool 30 / 3,600.00', () => {
    const item = new Item('weighted_average');
    item.write('o1', '2026-03-01', 'opening', '10', '1000.00');
    const sold = item.write('s1', '2026-03-10', 'sale', '-30');
    expect(item.posted('s1')).toBe('-3000.00');
    expect(row(sold, 's1').uncoveredQuantity.toFixed(4)).toBe('20.0000');
    expect(row(sold, 's1').pendingDifference.isZero()).toBe(true);
    expect(`${sold.quantity.toFixed(4)} / ${fixed(sold.value)}`).toBe('-20.0000 / -2000.00');

    const covered = item.write('p1', '2026-03-15', 'receipt', '50', '6000.00');
    const sale = row(covered, 's1');
    expect(fixed(sale.shouldValue)).toBe('-3400.00');
    expect(fixed(sale.pendingDifference)).toBe('-400.00');
    expect(sale.uncoveredQuantity.isZero()).toBe(true);
    expect(`${covered.quantity.toFixed(4)} / ${fixed(covered.value)}`).toBe('30.0000 / 3600.00');
    expect(covered.averageUnitCost?.toFixed(4)).toBe('120.0000');

    const settled = item.settle('2026-03-15');
    expect(fixed(row(settled, 's1').effectiveValue)).toBe('-3400.00');
    expect(row(settled, 's1').pendingDifference.isZero()).toBe(true);
    expect(item.posted('s1')).toBe('-3000.00');
  });

  it('first-in first-out: the 20 uncovered units post at the last receipt, 2,000.00, and L2 is left with 30 / 3,600.00', () => {
    const item = new Item('fifo');
    item.write('o1', '2026-03-01', 'opening', '10', '1000.00');
    item.write('s1', '2026-03-10', 'sale', '-30');
    expect(item.posted('s1')).toBe('-3000.00');

    const covered = item.write('p1', '2026-03-15', 'receipt', '50', '6000.00');
    expect(fixed(row(covered, 's1').pendingDifference)).toBe('-400.00');
    expect(layers(covered)).toEqual(['o1 0.0000 / 0.00', 'p1 30.0000 / 3600.00']);
    expect(covered.consumptions.map((c) => `${c.layerMovementId} ${c.quantity.toFixed(4)} / ${fixed(c.value)}`)).toEqual([
      'o1 10.0000 / 1000.00',
      'p1 20.0000 / 2400.00',
    ]);
  });

  it('a sale that waits is covered by the next inbound, first come first covered, across two receipts', () => {
    const item = new Item('weighted_average');
    item.write('o1', '2026-03-01', 'opening', '10', '1000.00');
    item.write('s1', '2026-03-10', 'sale', '-30');
    const part = item.write('p1', '2026-03-12', 'receipt', '5', '650.00');
    expect(row(part, 's1').uncoveredQuantity.toFixed(4)).toBe('15.0000');
    expect(fixed(row(part, 's1').pendingDifference)).toBe('-150.00');
    expect(`${part.quantity.toFixed(4)} / ${fixed(part.value)}`).toBe('-15.0000 / -1500.00');

    const rest = item.write('p2', '2026-03-14', 'receipt', '15', '1800.00');
    expect(fixed(row(rest, 's1').shouldValue)).toBe('-3450.00');
    expect(rest.quantity.isZero()).toBe(true);
    expect(fixed(rest.value)).toBe('0.00');
  });
});

describe('N0 · an item never bought sells at 0.00 until its first purchase', () => {
  it.each(['weighted_average', 'fifo'] as const)('%s: the sale is uncosted, then +200.00 is pending and the pool is 5 / 200.00', (formula) => {
    const item = new Item(formula);
    const sold = item.write('s1', '2026-03-10', 'sale', '-5');
    expect(item.posted('s1')).toBe('0.00');
    expect(row(sold, 's1').uncoveredQuantity.toFixed(4)).toBe('5.0000');
    expect(sold.averageUnitCost).toBeNull();

    const covered = item.write('p1', '2026-03-12', 'receipt', '10', '400.00');
    expect(fixed(row(covered, 's1').pendingDifference)).toBe('-200.00');
    expect(`${covered.quantity.toFixed(4)} / ${fixed(covered.value)}`).toBe('5.0000 / 200.00');
  });
});

describe('R · a back-dated purchase re-costs the later sale', () => {
  it('weighted average: the sale of 20 Mar posted 500.00, should cost 575.00, and the pool ends 150 / 1,725.00', () => {
    const item = new Item('weighted_average');
    item.write('p1', '2026-03-03', 'receipt', '100', '1000.00');
    item.write('s1', '2026-03-20', 'sale', '-50');
    expect(item.posted('s1')).toBe('-500.00');

    const late = item.write('p2', '2026-03-10', 'receipt', '100', '1300.00');
    expect(late.movements.map((m) => m.id)).toEqual(['p1', 'p2', 's1']);
    expect(fixed(row(late, 's1').shouldValue)).toBe('-575.00');
    expect(fixed(row(late, 's1').pendingDifference)).toBe('-75.00');
    expect(`${late.quantity.toFixed(4)} / ${fixed(late.value)}`).toBe('150.0000 / 1725.00');
    expect(late.averageUnitCost?.toFixed(4)).toBe('11.5000');
  });

  it('first-in first-out: a purchase dated before the first layer becomes the first layer, and the sale gets cheaper', () => {
    const item = new Item('fifo');
    item.write('p1', '2026-03-03', 'receipt', '100', '1000.00');
    item.write('s1', '2026-03-20', 'sale', '-50');
    const late = item.write('p0', '2026-03-01', 'receipt', '100', '900.00');
    expect(fixed(row(late, 's1').shouldValue)).toBe('-450.00');
    expect(fixed(row(late, 's1').pendingDifference)).toBe('50.00');
    expect(layers(late)).toEqual(['p0 50.0000 / 450.00', 'p1 100.0000 / 1000.00']);
  });

  it('a back-dated sale takes the stock a later sale had, and that later sale waits for cover', () => {
    const item = new Item('weighted_average');
    item.write('p1', '2026-03-03', 'receipt', '10', '1000.00');
    item.write('s2', '2026-03-20', 'sale', '-10');
    const late = item.write('s1', '2026-03-05', 'sale', '-4');
    expect(item.posted('s1')).toBe('-400.00');
    const later = row(late, 's2');
    expect(later.uncoveredQuantity.toFixed(4)).toBe('4.0000');
    expect(fixed(later.shouldValue)).toBe('-1000.00');
    expect(later.pendingDifference.isZero()).toBe(true);
    expect(`${late.quantity.toFixed(4)} / ${fixed(late.value)}`).toBe('-4.0000 / -400.00');
  });

  it('movements of one date replay in their order of entry', () => {
    const item = new Item('fifo');
    item.write('p1', '2026-03-03', 'receipt', '10', '100.00');
    item.write('s1', '2026-03-03', 'sale', '-10');
    item.write('p2', '2026-03-03', 'receipt', '10', '200.00');
    const replay = replayItem('fifo', item.movements);
    expect(replay.movements.map((m) => m.id)).toEqual(['p1', 's1', 'p2']);
    expect(fixed(row(replay, 's1').shouldValue)).toBe('-100.00');
  });
});

describe('a return after a re-costing, and a return of units still waiting', () => {
  it('comes back at the should cost of its sale: N re-costed to 3,400.00, ten units return at 1,133.33', () => {
    const item = new Item('weighted_average');
    item.write('o1', '2026-03-01', 'opening', '10', '1000.00');
    item.write('s1', '2026-03-10', 'sale', '-30');
    item.write('p1', '2026-03-15', 'receipt', '50', '6000.00');
    const back = item.write('r1', '2026-03-20', 'sale_return', '10', '0.00', { returnsMovementId: 's1' });
    expect(item.posted('r1')).toBe('1133.33');
    expect(`${back.quantity.toFixed(4)} / ${fixed(back.value)}`).toBe('40.0000 / 4733.33');
  });

  it('units returned before their cover arrives cover the units still waiting, so nothing is counted twice', () => {
    const item = new Item('weighted_average');
    item.write('o1', '2026-03-01', 'opening', '10', '1000.00');
    item.write('s1', '2026-03-10', 'sale', '-30');
    const back = item.write('r1', '2026-03-12', 'sale_return', '10', '0.00', { returnsMovementId: 's1' });
    expect(item.posted('r1')).toBe('1000.00');
    expect(row(back, 's1').uncoveredQuantity.toFixed(4)).toBe('10.0000');
    expect(`${back.quantity.toFixed(4)} / ${fixed(back.value)}`).toBe('-10.0000 / -1000.00');

    const covered = item.write('p1', '2026-03-15', 'receipt', '50', '6000.00');
    expect(fixed(row(covered, 's1').shouldValue)).toBe('-3200.00');
    expect(`${covered.quantity.toFixed(4)} / ${fixed(covered.value)}`).toBe('40.0000 / 4800.00');
  });
});

describe('a voided purchase: the reversal takes its receipt back and re-costs (MNE-001-1206)', () => {
  it('weighted average: N re-costed to 3,400.00 goes back to 3,000.00 when the covering bill is voided, pool −20 / −2,000.00', () => {
    const item = new Item('weighted_average');
    item.write('o1', '2026-03-01', 'opening', '10', '1000.00');
    item.write('s1', '2026-03-10', 'sale', '-30');
    item.write('p1', '2026-03-15', 'receipt', '50', '6000.00');
    item.settle('2026-03-15');

    const voided = item.write('v1', '2026-03-20', 'reversal', '-50', '-6000.00', { reversesMovementId: 'p1' });
    const sale = row(voided, 's1');
    expect(fixed(sale.effectiveValue)).toBe('-3400.00');
    expect(fixed(sale.shouldValue)).toBe('-3000.00');
    expect(fixed(sale.pendingDifference)).toBe('400.00');
    expect(sale.uncoveredQuantity.toFixed(4)).toBe('20.0000');
    expect(row(voided, 'p1').pendingDifference.isZero()).toBe(true);
    expect(row(voided, 'v1').pendingDifference.isZero()).toBe(true);
    expect(`${voided.quantity.toFixed(4)} / ${fixed(voided.value)}`).toBe('-20.0000 / -2000.00');
  });

  it('first-in first-out: a voided back-dated layer leaves the later sale costed as if it never came', () => {
    const item = new Item('fifo');
    item.write('p1', '2026-03-03', 'receipt', '100', '1000.00');
    item.write('s1', '2026-03-20', 'sale', '-50');
    item.write('p0', '2026-03-01', 'receipt', '50', '450.00');
    item.settle('2026-03-21');
    expect(fixed(row(replayItem('fifo', item.movements), 's1').effectiveValue)).toBe('-450.00');

    const voided = item.write('v0', '2026-03-25', 'reversal', '-50', '-450.00', { reversesMovementId: 'p0' });
    expect(fixed(row(voided, 's1').pendingDifference)).toBe('-50.00');
    expect(layers(voided)).toEqual(['p1 50.0000 / 500.00']);
  });

  it('refuses a reversal of a sale, of another quantity or value, or a second one of the same receipt', () => {
    const base: InventoryMovementInput[] = [
      { id: 'p1', seq: 1, movementDate: '2026-03-01', kind: 'receipt', quantity: '10', value: '100.00' },
      { id: 's1', seq: 2, movementDate: '2026-03-02', kind: 'sale', quantity: '-1', value: '-10.00' },
    ];
    const rev = (seq: number, target: string, quantity: string, value: string): InventoryMovementInput => ({
      id: `v${seq}`, seq, movementDate: '2026-03-03', kind: 'reversal', quantity, value, reversesMovementId: target,
    });
    expectRefusal(() => replayItem('fifo', [...base, rev(3, 's1', '-1', '-10.00')]), 'INVENTORY_REFERENCE_UNKNOWN');
    expectRefusal(() => replayItem('fifo', [...base, rev(3, 'p1', '-10', '-90.00')]), 'INVENTORY_REFERENCE_UNKNOWN');
    expectRefusal(() => replayItem('fifo', [...base, rev(3, 'p1', '-10', '-100.00'), rev(4, 'p1', '-10', '-100.00')]), 'INVENTORY_REFERENCE_UNKNOWN');
    // MNE-001-1208: a reversal may add units (a sale's), so a receipt's with the wrong sign is refused by what it names.
    expectRefusal(() => replayItem('fifo', [...base, rev(3, 'p1', '10', '100.00')]), 'INVENTORY_REFERENCE_UNKNOWN');
    expectRefusal(() => replayItem('fifo', [...base, rev(3, 'p1', '10', '-100.00')]), 'INVENTORY_MOVEMENT_MALFORMED');
  });
});

describe('MNE-001-1208 · the reversal of a sale brings its units back at the cost they left at', () => {
  const undo = (item: Item, id: string, target: string, date: string): ItemReplay => {
    const taken = item.movements.find((m) => m.id === target)!;
    return item.write(id, date, 'reversal', new Decimal(taken.quantity).neg().toString(), new Decimal(taken.value).neg().toFixed(2), { reversesMovementId: target });
  };

  it('FIFO: each unit to the layer it left; a sale made in between keeps its cost', () => {
    const item = caseAPurchases('fifo');
    item.write('s1', '2026-03-05', 'sale', '-120'); // 1,000.00 + 240.00
    item.write('s2', '2026-03-06', 'sale', '-30');
    const after = undo(item, 'v1', 's1', '2026-03-07');
    expect(layers(after)).toEqual(['p1 100.0000 / 1000.00', 'p2 70.0000 / 840.00']);
    expect(after.movements.every((m) => m.pendingDifference.isZero())).toBe(true);
  });

  it('units sold on negative stock stop waiting, and what the sale had drawn covers the sales that still wait', () => {
    const item = new Item('weighted_average');
    item.write('o', '2026-03-01', 'opening', '10', '1000.00');
    item.write('s1', '2026-03-02', 'sale', '-15');
    item.write('s2', '2026-03-03', 'sale', '-4');
    const after = undo(item, 'v1', 's1', '2026-03-04');
    expect(row(after, 's1').uncoveredQuantity.toFixed(4)).toBe('0.0000');
    expect(row(after, 's2').uncoveredQuantity.toFixed(4)).toBe('0.0000');
    expect(after.quantity.toFixed(4)).toBe('6.0000');
    expect(fixed(after.value)).toBe('600.00');
    const later = item.write('p1', '2026-03-05', 'receipt', '10', '9000.00');
    expect(later.movements.every((m) => m.pendingDifference.isZero())).toBe(true);
  });

  it('the reversal of a return leaves the sale as if nothing had come back, and it can be returned again', () => {
    const item = caseAPurchases('fifo');
    item.write('s1', '2026-03-05', 'sale', '-50');
    item.write('r1', '2026-03-06', 'sale_return', '10', '0.00', { returnsMovementId: 's1' });
    expect(layers(undo(item, 'v1', 'r1', '2026-03-07'))).toEqual(['p1 50.0000 / 500.00', 'p2 100.0000 / 1200.00']);
    item.write('r2', '2026-03-08', 'sale_return', '50', '0.00', { returnsMovementId: 's1' });
    expect(item.posted('r2')).toBe('500.00');
  });

  it('a sale is not taken back while units of it stand returned, nor returned once it was taken back, nor twice', () => {
    const returned = caseAPurchases('fifo');
    returned.write('s1', '2026-03-05', 'sale', '-50');
    returned.write('r1', '2026-03-06', 'sale_return', '10', '0.00', { returnsMovementId: 's1' });
    expectRefusal(() => undo(returned, 'v1', 's1', '2026-03-07'), 'INVENTORY_RETURN_EXCEEDS_SALE');
    const voided = caseAPurchases('fifo');
    voided.write('s1', '2026-03-05', 'sale', '-50');
    undo(voided, 'v1', 's1', '2026-03-07');
    expectRefusal(() => voided.write('r1', '2026-03-08', 'sale_return', '1', '0.00', { returnsMovementId: 's1' }), 'INVENTORY_RETURN_EXCEEDS_SALE');
    expectRefusal(() => undo(voided, 'v2', 's1', '2026-03-08'), 'INVENTORY_REFERENCE_UNKNOWN');
  });

  it.each(['weighted_average', 'fifo'] as const)(
    '%s: whatever arrives before or after, a voided sale and its reversal cost nothing together and the item ties at the cent',
    (formula) => {
      // A fixed linear congruence: the same histories on every run.
      let n = 1208;
      const pick = (max: number) => (n = (n * 48271) % 2147483647) % max;
      const day = (d: number) => `2026-03-${String(d + 1).padStart(2, '0')}`;
      for (let run = 0; run < 150; run++) {
        const item = new Item(formula);
        const sold: Array<{ id: string; day: number; left: number; voided: boolean }> = [];
        const returns: Array<{ id: string; day: number; undone: boolean }> = [];
        for (let i = 0; i < 14; i++) {
          const d = pick(28);
          const sale = sold[pick(Math.max(1, sold.length))];
          const act = pick(6);
          if (act <= 1) item.write(`p${i}`, day(d), 'receipt', String(1 + pick(20)), (pick(30000) / 100).toFixed(2));
          else if (act <= 3 || !sale || sale.voided) {
            const q = 1 + pick(15);
            item.write(`s${i}`, day(d), 'sale', String(-q));
            sold.push({ id: `s${i}`, day: d, left: q, voided: false });
          } else if (act === 4 && sale.left > 1) {
            const q = 1 + pick(sale.left - 1);
            const on = Math.max(d, sale.day);
            item.write(`r${i}`, day(on), 'sale_return', String(q), '0.00', { returnsMovementId: sale.id });
            sale.left -= q;
            returns.push({ id: `r${i}`, day: on, undone: false });
          } else if (item.movements.some((m) => m.returnsMovementId === sale.id)) {
            const back = returns.find((r) => !r.undone);
            if (back) { undo(item, `v${i}`, back.id, day(Math.max(d, back.day))); back.undone = true; }
          } else {
            undo(item, `v${i}`, sale.id, day(Math.max(d, sale.day)));
            sale.voided = true;
          }
        }
        const replay = replayItem(formula, item.movements);
        const total = (of: 'shouldValue' | 'quantity') => replay.movements.reduce((sum, m) => sum.plus(m[of]), new Decimal(0));
        expect(fixed(total('shouldValue'))).toBe(fixed(replay.value));
        expect(total('quantity').toFixed(4)).toBe(replay.quantity.toFixed(4));
        for (const s of sold.filter((x) => x.voided)) {
          const reversal = item.movements.find((m) => m.reversesMovementId === s.id)!;
          expect(fixed(row(replay, s.id).shouldValue.plus(row(replay, reversal.id).shouldValue).abs())).toBe('0.00');
        }
        for (const l of replay.layers) expect(l.remainingQuantity.gte(0) && l.remainingQuantity.lte(l.quantity) && l.remainingValue.gte(0)).toBe(true);
      }
    }
  );
});

describe('MNE-001-1210 · specific identification: a sale costs what the lot it names cost, and a lot never goes negative', () => {
  /** The plan's lots: one unit at 250,000.00 and one at 262,500.00 (comment 7653987993, §8, PR 9). */
  const twoCars = (): Item => {
    const item = new Item('specific_identification');
    item.write('l1', '2026-03-01', 'receipt', '1', '250000.00');
    item.write('l2', '2026-03-02', 'receipt', '1', '262500.00');
    return item;
  };
  const sale = (item: Item, id: string, date: string, quantity: string, lot?: string) =>
    item.write(id, date, 'sale', `-${quantity}`, '0.00', { lotMovementId: lot });
  const refused = (run: () => unknown): string => {
    try {
      run();
    } catch (e) {
      return `${(e as AccountingError).code} ${(e as AccountingError).messageKey?.key}`;
    }
    throw new Error('nothing was refused');
  };

  it('selling lot 2 costs 262,500.00 and leaves lot 1 as it was', () => {
    const item = twoCars();
    const after = sale(item, 's1', '2026-03-10', '1', 'l2');
    expect(item.posted('s1')).toBe('-262500.00');
    expect(layers(after)).toEqual(['l1 1.0000 / 250000.00', 'l2 0.0000 / 0.00']);
    expect(fixed(after.value)).toBe('250000.00');
    expect(after.consumptions.map((c) => `${c.movementId}←${c.layerMovementId} ${fixed(c.value)}`)).toEqual(['s1←l2 262500.00']);
  });

  it('a lot of several units keeps its own remainder at the cent, and the last unit takes it', () => {
    const item = new Item('specific_identification');
    item.write('l1', '2026-03-01', 'receipt', '3', '10.00');
    for (const [i, date] of ['2026-03-02', '2026-03-03', '2026-03-04'].entries()) sale(item, `s${i}`, date, '1', 'l1');
    expect(['s0', 's1', 's2'].map((id) => item.posted(id))).toEqual(['-3.33', '-3.34', '-3.33']);
    expect(fixed(replayItem(item.formula, item.movements).value)).toBe('0.00');
  });

  it('refuses a sale that names no lot, one not received yet, and one with fewer units than the sale takes', () => {
    expect(refused(() => sale(twoCars(), 's1', '2026-03-10', '1'))).toBe('INVENTORY_LOT_REQUIRED inventory.lot.required');
    expect(refused(() => sale(twoCars(), 's1', '2026-03-01', '1', 'l2'))).toBe('INVENTORY_LOT_NOT_RECEIVED inventory.lot.received_later');
    expect(refused(() => sale(twoCars(), 's1', '2026-03-10', '2', 'l2'))).toBe('INVENTORY_LOT_EXHAUSTED inventory.lot.exhausted');
    const sold = twoCars();
    sale(sold, 's1', '2026-03-10', '1', 'l2');
    expect(refused(() => sale(sold, 's2', '2026-03-11', '1', 'l2'))).toBe('INVENTORY_LOT_EXHAUSTED inventory.lot.exhausted');
    // Dated before the sale that has the unit: that later sale would be left with nothing to take.
    const later = twoCars();
    sale(later, 's1', '2026-03-10', '1', 'l2');
    expect(refused(() => sale(later, 's2', '2026-03-05', '1', 'l2'))).toBe('INVENTORY_LOT_EXHAUSTED inventory.lot.exhausted');
  });

  it('a return goes back onto the lot it left, at its cost, and the lot is sold again', () => {
    const item = twoCars();
    sale(item, 's1', '2026-03-10', '1', 'l2');
    const back = item.write('r1', '2026-03-12', 'sale_return', '1', '0.00', { returnsMovementId: 's1' });
    expect(item.posted('r1')).toBe('262500.00');
    expect(layers(back)).toEqual(['l1 1.0000 / 250000.00', 'l2 1.0000 / 262500.00']);
    // Between the sale and the return the lot was empty.
    expect(refused(() => sale(item, 's2', '2026-03-11', '1', 'l2'))).toMatch(/^INVENTORY_LOT_EXHAUSTED/);
    sale(item, 's3', '2026-03-13', '1', 'l2');
    expect(item.posted('s3')).toBe('-262500.00');
    // The return cannot be undone now: its unit was sold again.
    expect(refused(() => item.write('v1', '2026-03-14', 'reversal', '-1', '-262500.00', { reversesMovementId: 'r1' }))).toMatch(/^INVENTORY_LOT_EXHAUSTED/);
  });

  it('a voided sale puts its unit back on its lot; a voided purchase takes its lot away only while nothing of it was sold', () => {
    const item = twoCars();
    sale(item, 's1', '2026-03-10', '1', 'l2');
    const voided = item.write('v1', '2026-03-12', 'reversal', '1', '262500.00', { reversesMovementId: 's1' });
    expect(layers(voided)).toEqual(['l1 1.0000 / 250000.00', 'l2 1.0000 / 262500.00']);
    const without = item.write('v2', '2026-03-13', 'reversal', '-1', '-250000.00', { reversesMovementId: 'l1' });
    expect(layers(without)).toEqual(['l2 1.0000 / 262500.00']);
    const sold = twoCars();
    sale(sold, 's1', '2026-03-10', '1', 'l2');
    expect(refused(() => sold.write('v1', '2026-03-12', 'reversal', '-1', '-262500.00', { reversesMovementId: 'l2' })))
      .toBe('INVENTORY_LOT_NOT_RECEIVED inventory.lot.receipt_voided');
  });
});

describe('the subledger ties at the cent', () => {
  it.each(['weighted_average', 'fifo'] as const)(
    '%s: purchases minus the should cost of every sale and return is what the item holds',
    (formula) => {
      const item = new Item(formula);
      item.write('p1', '2026-03-01', 'receipt', '7', '23.17');
      item.write('s1', '2026-03-02', 'sale', '-3');
      item.write('p2', '2026-03-03', 'receipt', '11', '41.03');
      item.write('s2', '2026-03-04', 'sale', '-9');
      item.write('r1', '2026-03-05', 'sale_return', '2', '0.00', { returnsMovementId: 's2' });
      item.write('s3', '2026-03-06', 'sale', '-12');
      item.write('p3', '2026-03-07', 'receipt', '3', '9.99');
      const replay = item.write('p0', '2026-03-01', 'receipt', '1', '0.07');
      const total = replay.movements.reduce((sum, m) => sum.plus(m.shouldValue), new Decimal(0));
      expect(fixed(total)).toBe(fixed(replay.value));
      expect(replay.quantity.toFixed(4)).toBe('0.0000');
      expect(fixed(replay.value)).toBe('0.00');
      for (const m of replay.movements) expect(m.shouldValue.decimalPlaces()).toBeLessThanOrEqual(2);
    }
  );
});

describe('what the replay refuses', () => {
  const base = (): InventoryMovementInput[] => [
    { id: 'p1', seq: 1, movementDate: '2026-03-01', kind: 'receipt', quantity: '10', value: '100.00' },
  ];

  it('a value finer than a cent, a quantity finer than four decimals, a bad date, or a wrong sign', () => {
    expectRefusal(() => replayItem('fifo', [{ ...base()[0], value: '100.005' }]), 'INVENTORY_MOVEMENT_MALFORMED');
    expectRefusal(() => replayItem('fifo', [{ ...base()[0], quantity: '10.00001' }]), 'INVENTORY_MOVEMENT_MALFORMED');
    expectRefusal(() => replayItem('fifo', [{ ...base()[0], movementDate: '2026-3-1' }]), 'INVENTORY_MOVEMENT_MALFORMED');
    expectRefusal(() => replayItem('fifo', [{ ...base()[0], quantity: '-10' }]), 'INVENTORY_MOVEMENT_MALFORMED');
  });

  it('two movements with one id or one order of entry', () => {
    expectRefusal(() => replayItem('fifo', [...base(), { ...base()[0], seq: 2 }]), 'INVENTORY_MOVEMENT_DUPLICATED');
    expectRefusal(() => replayItem('fifo', [...base(), { ...base()[0], id: 'p2' }]), 'INVENTORY_MOVEMENT_DUPLICATED');
  });

  it('a kind a later part costs, and a link to a movement that is not there', () => {
    expectRefusal(
      () => replayItem('fifo', [...base(), { id: 'c1', seq: 2, movementDate: '2026-03-02', kind: 'count_adjustment', quantity: '-1', value: '-10.00' }]),
      'INVENTORY_KIND_NOT_REPLAYED'
    );
    expectRefusal(
      () => replayItem('fifo', [...base(), { id: 'x1', seq: 2, movementDate: '2026-03-02', kind: 'recost', quantity: '0', value: '-1.00', correctsMovementId: 'nope' }]),
      'INVENTORY_REFERENCE_UNKNOWN'
    );
    expectRefusal(
      () => replayItem('fifo', [...base(), { id: 'r1', seq: 2, movementDate: '2026-03-02', kind: 'sale_return', quantity: '1', value: '10.00', returnsMovementId: 'p1' }]),
      'INVENTORY_REFERENCE_UNKNOWN'
    );
  });

  it('a return dated before the sale it reverses', () => {
    expectRefusal(
      () =>
        replayItem('fifo', [
          ...base(),
          { id: 's1', seq: 2, movementDate: '2026-03-05', kind: 'sale', quantity: '-5', value: '-50.00' },
          { id: 'r1', seq: 3, movementDate: '2026-03-04', kind: 'sale_return', quantity: '1', value: '10.00', returnsMovementId: 's1' },
        ]),
      'INVENTORY_REFERENCE_UNKNOWN'
    );
  });
});
