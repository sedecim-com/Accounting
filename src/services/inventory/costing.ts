import Decimal from 'decimal.js';
import type { TranslationKey } from '../../i18n/index.js';
import { AccountingError } from '../../utils/errors.js';

// ============================================================
// INVENTORY COST: THE REPLAY OF ONE ITEM (#1464, part 2 of 14, MNE-001-1203)
//
// Pure: no database, no clock. It takes every movement of one item and
// recomputes what each outbound movement SHOULD have cost under the item's
// formula. The movement writer of part 4 compares that with what each
// movement posted and records the difference as a row of its own; nothing
// posted is ever rewritten (plan v2 on #1464, comment 7654736663, §1-§2).
//
// THE NORM, as the corpus carries it (the owner's answer 9 of 12 Dec 2026):
//   · NIF C-4, as the corpus summarises it (its C-4 section in the NIF
//     manual under src/ai/docs, lines 117-127): the accepted formulas are
//     identified cost, average and FIFO, and LIFO is not allowed; a sale
//     debits cost of sales and credits inventory.
//   · IAS 2 (its section in the corpus manual on non-financial assets,
//     lines 5-20): FIFO or weighted average for interchangeable items, LIFO
//     prohibited, and the carrying amount goes to cost of sales in the
//     period the revenue is recognised.
//   · The same section: specific identification is mandatory for items that are
//     not interchangeable.
// LIFO is never a formula here.
//
// THE CENT. A posted cost is never finer than a cent (#1066, posting.ts).
// Taking q units from a pool or layer that holds Q units worth V costs
// round(V × q / Q, 2) half-up, and the rest stays behind; the last unit
// takes whatever is left, so a pool or layer at zero units is at 0.00 and the
// subledger ties to its control account at the cent.
//
// WHAT THE OWNER DECIDED (comment 7654188496), and how the replay does it:
//   · Negative stock is allowed (Q3). Units the pool cannot cover are costed
//     at the CURRENT cost — the pool's average under weighted average, the
//     last receipt's unit cost under FIFO, 0.00 if the item never had a cost —
//     and then WAIT. The next inbound movement covers them at its own unit
//     cost, first come first covered; its excess joins the pool or its layer.
//   · A back-dated document re-costs every later movement (Q4): the replay
//     runs in (movement_date, seq) order, so a movement dated earlier simply
//     takes its place and everything after it is costed again.
//   · A return comes back at the should cost of the sale it reverses, as of
//     the return (plan v2 §2), the last returned unit taking what is left.
//
// Inbound movements (opening, receipt) are facts: they cost what they posted.
// A recost row (quantity 0) moves no unit; it only adds to the effective cost
// of the movement it names.
//
// A REVERSAL (MNE-001-1206, part 5) takes back a receipt whose document was
// voided: the purchase did not happen. The receipt and its reversal leave the
// replay together, so every movement after the receipt's date is costed as if
// it had never arrived (Q4), and units it had covered wait again (Q3). Both
// keep the value they posted, so the subledger still ties to what was posted.
// The reversal of a return (MNE-001-1208, part 7), whose credit note was
// annulled, works the same way: its units never came back.
//
// THE REVERSAL OF A SALE (MNE-001-1208), whose invoice was voided, is dated
// and stays: the sale left at its cost and comes back at that same cost, each
// unit to the layer it left (plan of #1464, comment 7653987993, §4, «Void»),
// so a sale made in between keeps what it posted. The units it sold on negative
// stock stop waiting, since nobody will ship them, and what it had drawn covers
// the sales that still wait. Its should cost is always the sale's, crossed: a
// voided sale costs 0.00 however either is re-costed afterwards.
//
// SPECIFIC IDENTIFICATION (MNE-001-1210, part 9) is costed by layers too, but a
// sale takes from one only: the lot it names, which is the opening or the receipt
// that opened it. A lot never goes negative (plan v2, §1), so nothing waits: a
// sale of a lot not received by its date, or of more units than the lot holds at
// that point of the history, is refused, whichever document was written last.
//
// A COUNT ADJUSTMENT (MNE-001-1211, part 10) is a difference a person approved.
// A shortage leaves like a sale, by the item's formula or from the lot it
// names, and is costed again like one; a surplus is inbound and a fact, at the value it was approved at.
//
// A WRITE-DOWN to net realizable value credited to the inventory, and its
// recovery (MNE-001-1212, part 11), is a `cost_adjustment` with no units: it
// moves the value of what is held at its place in the history, so later units
// leave at the written-down cost. A write-down takes no more than there is; a
// recovery gives back no more than is left of the write-downs, layer by layer
// under FIFO, so no unit is ever held above its cost (IAS 2, as the corpus
// carries it). How much is left is read from the same history replayed at
// cost, with every write-down at zero. Spreading it over the layers by their
// value is the plan's reading: the corpus does not say.
//
// A LATE COST (MNE-001-1213, part 12: freight, duties) is the other
// `cost_adjustment`: it names the receipt it lands on. Acquisition cost is the
// price plus the costs of the purchase (NIF C-4 and IAS 2, as the corpus
// carries them), so the units of that receipt always cost it, whatever the date
// of its bill: what is left bears its share and what was sold the rest, which is
// what each sale is costed again by. It is replayed apart, over the same units
// (`lateCosts`), so no share of it moves a write-down, nor how much of one can
// be recovered. Its reversal, when its bill is voided, leaves with it. A receipt
// is not taken back while a late cost stands on it.
// ============================================================

/** The formulas this replay costs: the values of the panel key `inventory_cost_formula` (part 3), and that of an item sold by its lots (part 9). */
export type InventoryCostFormula = 'weighted_average' | 'fifo' | 'specific_identification';

/** Every kind the movement table admits (migration 377). */
export type InventoryMovementKind =
  | 'opening'
  | 'receipt'
  | 'sale'
  | 'sale_return'
  | 'count_adjustment'
  | 'cost_adjustment'
  | 'recost'
  | 'reversal';

/** The kinds replayed whatever their origin; a `cost_adjustment` says what it is: a `writedown`, or the receipt it lands on. */
const REPLAYED: ReadonlySet<InventoryMovementKind> = new Set(['opening', 'receipt', 'sale', 'sale_return', 'count_adjustment', 'recost', 'reversal']);

/** What a reversal takes back whole: the document behind it was annulled. */
const REVERSIBLE: ReadonlySet<InventoryMovementKind> = new Set(['receipt', 'sale', 'sale_return']);

/** One movement of the item, signed as the table keeps it. Amounts as decimal strings (pg) or Decimal, never floats. */
export interface InventoryMovementInput {
  id: string;
  /** Order of entry per item; breaks ties within one date. */
  seq: number;
  /** YYYY-MM-DD. */
  movementDate: string;
  kind: InventoryMovementKind;
  quantity: string | Decimal;
  /** The cost this movement posted when it was written. A new sale not yet written may pass 0. */
  value: string | Decimal;
  /** recost: the movement whose cost it corrects. */
  correctsMovementId?: string | null;
  /** sale_return: the sale it reverses. */
  returnsMovementId?: string | null;
  /** reversal: the receipt, late cost, sale or return it takes back, whole. */
  reversesMovementId?: string | null;
  /** cost_adjustment: a write-down to net realizable value (below zero) or its recovery. */
  writedown?: boolean;
  /** cost_adjustment: the receipt whose units a late cost belongs to. */
  landsOnMovementId?: string | null;
  /** sale, or a count's shortage, under specific identification: the opening or receipt that opened the lot it takes from. */
  lotMovementId?: string | null;
}

export interface CostedMovement {
  id: string;
  kind: InventoryMovementKind;
  movementDate: string;
  seq: number;
  quantity: Decimal;
  /** What the movement posted. */
  postedValue: Decimal;
  /** postedValue plus every recost row that names it. */
  effectiveValue: Decimal;
  /** What the replay says it should cost, signed like postedValue, at the cent. */
  shouldValue: Decimal;
  /** shouldValue − effectiveValue: the value of the recost row that would settle it. */
  pendingDifference: Decimal;
  /** Sale units no inbound movement has covered yet; they are in shouldValue at the cost they were sold at. */
  uncoveredQuantity: Decimal;
}

/** A FIFO layer or a lot: one per opening or receipt, with the late costs that landed on it; what is left of it at the cent. */
export interface LayerState {
  movementId: string;
  acquiredDate: string;
  quantity: Decimal;
  value: Decimal;
  remainingQuantity: Decimal;
  remainingValue: Decimal;
}

/** What one sale took from one layer, drawn from stock or covered later. */
export interface LayerConsumption {
  movementId: string;
  layerMovementId: string;
  quantity: Decimal;
  value: Decimal;
}

export interface ItemReplay {
  formula: InventoryCostFormula;
  /** Every movement but recost rows, in replay order. */
  movements: CostedMovement[];
  /** What the item holds by the should figures; negative while sales wait for cover. */
  quantity: Decimal;
  value: Decimal;
  /** What is left in `value` of the write-downs credited to the item: its cost less what it is carried at. */
  writtenDown: Decimal;
  /** value / quantity to four decimals, for display only; null when nothing is held. */
  averageUnitCost: Decimal | null;
  /** The current cost as value over quantity (the pool's average, or the last receipt's under FIFO); null before any cost. */
  currentCost: { value: Decimal; quantity: Decimal } | null;
  /** FIFO and specific identification: the layer cache the replay rebuilds. */
  layers: LayerState[];
  /** FIFO and specific identification: what each sale took from each layer. */
  consumptions: LayerConsumption[];
}

// Wide enough that V × q never rounds before the one rounding to the cent.
const D = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_UP });
const ZERO = new D(0);

/** round(value × part / whole, 2), half-up. */
export function share(value: Decimal, part: Decimal, whole: Decimal): Decimal {
  return part.eq(whole) ? value : value.times(part).div(whole).toDecimalPlaces(2, D.ROUND_HALF_UP);
}

interface Layer {
  movementId: string;
  acquiredDate: string;
  quantity: Decimal;
  value: Decimal;
  remQ: Decimal;
  remV: Decimal;
}

/** Part of a sale's units: drawn from stock, covered by a later inbound, or still waiting at its provisional cost. */
interface Portion {
  waiting: boolean;
  /** FIFO: the layer it came from or the receipt that covered it. */
  layer: Layer | null;
  qty: Decimal;
  value: Decimal;
  /** Units of this portion a return has put back on its layer. */
  backQ: Decimal;
}

interface SaleState {
  qty: Decimal;
  portions: Portion[];
  returnedQ: Decimal;
  returnedV: Decimal;
}

interface Waiting {
  sale: SaleState;
  portion: Portion;
}

function refuse(code: string, key: TranslationKey, params: Record<string, string | number>): never {
  throw new AccountingError(code, { key, params });
}

function amount(m: InventoryMovementInput, field: 'quantity' | 'value', places: number): Decimal {
  let d: Decimal;
  try {
    d = new D(m[field]);
  } catch {
    d = new D(NaN);
  }
  if (!d.isFinite() || d.decimalPlaces() > places) {
    const key = field === 'quantity' ? 'inventory.costing.quantity_too_fine' : 'inventory.costing.value_too_fine';
    refuse('INVENTORY_MOVEMENT_MALFORMED', key, {
      movement: m.id,
      [field]: String(m[field]),
    });
  }
  return d;
}

function signAdmitted(kind: InventoryMovementKind, q: Decimal, v: Decimal): boolean {
  switch (kind) {
    case 'opening':
    case 'receipt':
    case 'sale_return':
      return q.gt(0) && v.gte(0);
    case 'sale':
      return q.lt(0) && v.lte(0);
    case 'reversal':
      // A late cost moved no unit, and neither does its reversal. Otherwise units and value go back together.
      return q.isZero() ? v.lt(0) : q.times(v).gte(0);
    case 'count_adjustment':
      return !q.isZero() && v.times(q).gte(0);
    default:
      return q.isZero() && !v.isZero();
  }
}

interface Checked {
  input: InventoryMovementInput;
  quantity: Decimal;
  value: Decimal;
}

function check(movements: readonly InventoryMovementInput[]): Checked[] {
  const ids = new Set<string>();
  const seqs = new Map<number, string>();
  return movements.map((m) => {
    if (ids.has(m.id)) refuse('INVENTORY_MOVEMENT_DUPLICATED', 'inventory.costing.duplicate_id', { movement: m.id });
    const other = seqs.get(m.seq);
    if (other !== undefined) {
      refuse('INVENTORY_MOVEMENT_DUPLICATED', 'inventory.costing.duplicate_seq', { movement: m.id, other, seq: m.seq });
    }
    ids.add(m.id);
    seqs.set(m.seq, m.id);
    if (!REPLAYED.has(m.kind) && !(m.kind === 'cost_adjustment' && (m.writedown || m.landsOnMovementId))) refuse('INVENTORY_KIND_NOT_REPLAYED', 'inventory.costing.kind_not_replayed', { movement: m.id, kind: m.kind });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(m.movementDate)) {
      refuse('INVENTORY_MOVEMENT_MALFORMED', 'inventory.costing.bad_date', { movement: m.id, date: m.movementDate });
    }
    const quantity = amount(m, 'quantity', 4);
    const value = amount(m, 'value', 2);
    if (!signAdmitted(m.kind, quantity, value)) {
      refuse('INVENTORY_MOVEMENT_MALFORMED', 'inventory.costing.wrong_sign', {
        movement: m.id,
        kind: m.kind,
        quantity: quantity.toString(),
        value: value.toFixed(2),
      });
    }
    return { input: m, quantity, value };
  });
}

const total = (values: readonly Decimal[]): Decimal => values.reduce((s, v) => s.plus(v), ZERO);

/** `whole` split by `weights`, at the cent: the parts add up to it. */
function spread(whole: Decimal, weights: readonly Decimal[]): Decimal[] {
  let rest = total(weights);
  return weights.map((w) => {
    if (w.isZero()) return ZERO;
    const part = share(whole, w, rest);
    rest = rest.minus(w);
    whole = whole.minus(part);
    return part;
  });
}

/**
 * Replays every movement of one item under `formula`. The writer of a new
 * sale or return passes it in the list (value 0) and posts its shouldValue;
 * every other movement's pendingDifference is what that write re-costs.
 * `item` is the item's code, for the refusals a person reads.
 */
export function replayItem(formula: InventoryCostFormula, movements: readonly InventoryMovementInput[], item = '-'): ItemReplay {
  const late = lateCosts(movements);
  if (!late) return replayUnits(formula, movements, item);
  const own = replayUnits(formula, late.rest, item);
  const { replay: added } = run(formula, late.alone, null, item);
  // Both passes move the same units, so their movements, layers and consumptions match one to one.
  const value = own.value.plus(added.value);
  return {
    ...own,
    movements: [
      ...own.movements.map((m, i) => {
        if (m.kind === 'receipt') return m; // It keeps its own cost; the late one is its own row's.
        const shouldValue = m.shouldValue.plus(added.movements[i].shouldValue);
        return { ...m, shouldValue, pendingDifference: shouldValue.minus(m.effectiveValue) };
      }),
      ...late.rows,
    ].sort(inReplayOrder),
    value,
    averageUnitCost: averageOf(value, own.quantity),
    currentCost: own.currentCost && { ...own.currentCost, value: own.currentCost.value.plus(added.currentCost!.value) },
    layers: own.layers.map((l, i) => ({
      ...l, value: l.value.plus(added.layers[i].value), remainingValue: l.remainingValue.plus(added.layers[i].remainingValue),
    })),
    consumptions: own.consumptions.map((c, i) => ({ ...c, value: c.value.plus(added.consumptions[i].value) })),
  };
}

const averageOf = (value: Decimal, quantity: Decimal): Decimal | null =>
  quantity.lte(0) ? null : value.div(quantity).toDecimalPlaces(4, D.ROUND_HALF_UP);

const inReplayOrder = (a: { movementDate: string; seq: number }, b: { movementDate: string; seq: number }): number =>
  a.movementDate === b.movementDate ? a.seq - b.seq : a.movementDate < b.movementDate ? -1 : 1;

/**
 * The late costs of the item apart from the rest of its history; null when it
 * has none. `alone` is the same history with every receipt at the late cost
 * that stands on it and every other movement at zero, so its replay says how
 * much of it each sale took and how much is left.
 */
function lateCosts(movements: readonly InventoryMovementInput[]): { rest: InventoryMovementInput[]; alone: InventoryMovementInput[]; rows: CostedMovement[] } | null {
  if (!movements.some((m) => m.landsOnMovementId)) return null;
  const checked = check(movements);
  const byId = new Map(checked.map((c) => [c.input.id, c]));
  const late = new Set(checked.filter((c) => c.input.kind === 'cost_adjustment' && c.input.landsOnMovementId).map((c) => c.input.id));
  const reversed = new Set<string>();
  const onReceipt = new Map<string, Decimal>();
  const apart: Checked[] = [];
  for (const c of checked) {
    const m = c.input;
    if (m.kind === 'reversal' && late.has(m.reversesMovementId!)) {
      const target = byId.get(m.reversesMovementId!)!;
      if (reversed.has(target.input.id) || !c.quantity.isZero() || !target.value.eq(c.value.neg())) {
        refuse('INVENTORY_REFERENCE_UNKNOWN', 'inventory.costing.reversal_target_unknown', { movement: m.id, target: target.input.id });
      }
      apart.push(c);
    } else if (late.has(m.id)) {
      if (c.value.lt(0)) {
        refuse('INVENTORY_MOVEMENT_MALFORMED', 'inventory.costing.wrong_sign', { movement: m.id, kind: m.kind, quantity: '0', value: c.value.toFixed(2) });
      }
      apart.push(c);
    }
    if (m.kind === 'reversal') reversed.add(m.reversesMovementId!);
  }
  for (const c of apart) {
    if (!late.has(c.input.id) || reversed.has(c.input.id)) continue;
    const receipt = c.input.landsOnMovementId!;
    if (byId.get(receipt)?.input.kind !== 'receipt' || reversed.has(receipt)) {
      refuse('INVENTORY_REFERENCE_UNKNOWN', 'inventory.costing.landed_receipt_unknown', { movement: c.input.id, target: receipt });
    }
    onReceipt.set(receipt, (onReceipt.get(receipt) ?? ZERO).plus(c.value));
  }
  const moved = new Set(apart.map((c) => c.input.id));
  const rest = movements.filter((m) => !moved.has(m.id));
  return {
    rest,
    alone: rest.filter((m) => m.kind !== 'recost').map((m) => ({
      // A write-down keeps its value and moves none of this: the pass runs at cost.
      ...m, value: m.kind === 'cost_adjustment' ? m.value : (onReceipt.get(m.id) ?? ZERO),
    })),
    rows: apart.map(({ input: m, quantity, value }) => ({
      id: m.id, kind: m.kind, movementDate: m.movementDate, seq: m.seq, quantity,
      postedValue: value, effectiveValue: value, shouldValue: value, pendingDifference: ZERO, uncoveredQuantity: ZERO,
    })),
  };
}

/** The replay of the units and what they posted, the late costs apart. */
function replayUnits(formula: InventoryCostFormula, movements: readonly InventoryMovementInput[], item: string): ItemReplay {
  if (!movements.some((m) => m.kind === 'cost_adjustment')) return run(formula, movements, null, item).replay;
  const atCost = run(formula, movements, null, item);
  const { replay, stock } = run(formula, movements, atCost.stock, item);
  return { ...replay, writtenDown: total(above(atCost.stock.get('')!, stock.get('')!)) };
}

/** What each part of the stock is worth at cost over what it is carried at. */
const above = (cost: readonly Decimal[], carried: readonly Decimal[]): Decimal[] => cost.map((v, i) => D.max(v.minus(carried[i]), ZERO));

/** The value of the pool, or of each layer, just before each write-down, and at the end under ''. */
type Stock = Map<string, Decimal[]>;

/** One pass over the history. `atCost` is the stock of the pass with no write-down; null for that pass itself. */
function run(formula: InventoryCostFormula, movements: readonly InventoryMovementInput[], atCost: Stock | null, item: string): { replay: ItemReplay; stock: Stock } {
  const checked = check(movements);
  const byId = new Map(checked.map((c) => [c.input.id, c]));

  const recosts = new Map<string, Decimal>();
  for (const c of checked) {
    if (c.input.kind !== 'recost') continue;
    const target = byId.get(c.input.correctsMovementId ?? '');
    if (!target || target.input.kind === 'recost') {
      refuse('INVENTORY_REFERENCE_UNKNOWN', 'inventory.costing.recost_target_unknown', {
        movement: c.input.id,
        target: c.input.correctsMovementId ?? '',
      });
    }
    recosts.set(target.input.id, (recosts.get(target.input.id) ?? ZERO).plus(c.value));
  }

  // A reversal takes its movement back whole, once. A receipt or a return leaves
  // the replay with it; a sale stays, and its reversal brings its units back.
  const reversed = new Set<string>();
  const erased = new Set<string>();
  for (const c of checked) {
    if (c.input.kind !== 'reversal') continue;
    const target = byId.get(c.input.reversesMovementId ?? '');
    if (!target || !REVERSIBLE.has(target.input.kind) || reversed.has(target.input.id) ||
        !target.quantity.eq(c.quantity.neg()) || !target.value.eq(c.value.neg())) {
      refuse('INVENTORY_REFERENCE_UNKNOWN', 'inventory.costing.reversal_target_unknown', {
        movement: c.input.id,
        target: c.input.reversesMovementId ?? '',
      });
    }
    reversed.add(target.input.id);
    if (target.input.kind !== 'sale') erased.add(target.input.id).add(c.input.id);
  }

  const ordered = checked
    .filter((c) => c.input.kind !== 'recost')
    .sort((a, b) => inReplayOrder(a.input, b.input));

  // Costed by layers: first in, first out, or the lot each sale names.
  const fifo = formula !== 'weighted_average';
  // Weighted average: the covered pool. FIFO: the layers, oldest first.
  let poolQ = ZERO;
  let poolV = ZERO;
  const layers: Layer[] = [];
  const queue: Waiting[] = [];
  // The current cost (value, quantity) uncovered units are sold at; null before any cost.
  let current: [Decimal, Decimal] | null = null;
  const sales = new Map<string, SaleState>();
  const should = new Map<string, Decimal>();
  const stock: Stock = new Map();
  const carried = () => (fifo ? layers.map((l) => l.remV) : [poolV]);

  /** Covers waiting units with an inbound of q units worth v; returns what is left of it. */
  const cover = (q: Decimal, v: Decimal, layer: Layer | null): [Decimal, Decimal] => {
    while (q.gt(0) && queue.length > 0) {
      const { sale, portion } = queue[0];
      const take = D.min(q, portion.qty);
      const cost = share(v, take, q);
      const provisional = share(portion.value, take, portion.qty);
      const covered: Portion = { waiting: false, layer, qty: take, value: cost, backQ: ZERO };
      sale.portions.splice(sale.portions.indexOf(portion), 0, covered);
      portion.qty = portion.qty.minus(take);
      portion.value = portion.value.minus(provisional);
      if (portion.qty.isZero()) {
        sale.portions.splice(sale.portions.indexOf(portion), 1);
        queue.shift();
      }
      q = q.minus(take);
      v = v.minus(cost);
    }
    return [q, v];
  };

  /** The one lot a sale, or a count's shortage, of `units` takes from, which must be received by then and hold them. */
  const namedLot = (m: InventoryMovementInput, units: Decimal): Layer => {
    const lot = byId.get(m.lotMovementId ?? '')?.input;
    if (!lot) refuse('INVENTORY_LOT_REQUIRED', 'inventory.lot.required', { item });
    const said = { item, lot: lot.seq, date: m.movementDate };
    if (erased.has(lot.id)) refuse('INVENTORY_LOT_NOT_RECEIVED', 'inventory.lot.receipt_voided', said);
    const layer = layers.find((l) => l.movementId === lot.id);
    if (!layer) refuse('INVENTORY_LOT_NOT_RECEIVED', 'inventory.lot.received_later', { ...said, received: lot.movementDate });
    if (units.gt(layer.remQ)) {
      refuse('INVENTORY_LOT_EXHAUSTED', 'inventory.lot.exhausted', { ...said, quantity: units.toString(), left: layer.remQ.toString() });
    }
    return layer;
  };

  for (const { input: m, quantity, value } of ordered) {
    if (erased.has(m.id)) continue;
    const surplus = m.kind === 'count_adjustment' && quantity.gt(0);
    if (m.kind === 'opening' || m.kind === 'receipt' || surplus) {
      const layer: Layer | null = fifo
        ? { movementId: m.id, acquiredDate: m.movementDate, quantity, value, remQ: ZERO, remV: ZERO }
        : null;
      const [q, v] = cover(quantity, value, layer);
      if (layer) {
        layer.remQ = q;
        layer.remV = v;
        layers.push(layer);
        // The last receipt's cost: units a count found are not one.
        if (!surplus) current = [value, quantity];
      } else {
        poolQ = poolQ.plus(q);
        poolV = poolV.plus(v);
        current = poolQ.gt(0) ? [poolV, poolQ] : [value, quantity];
      }
      should.set(m.id, value);
      continue;
    }

    if (m.kind === 'sale' || m.kind === 'count_adjustment') {
      let left = quantity.neg();
      const sale: SaleState = { qty: left, portions: [], returnedQ: ZERO, returnedV: ZERO };
      if (fifo) {
        for (const layer of formula === 'specific_identification' ? [namedLot(m, left)] : layers) {
          if (left.isZero()) break;
          if (layer.remQ.isZero()) continue;
          const take = D.min(left, layer.remQ);
          const cost = share(layer.remV, take, layer.remQ);
          sale.portions.push({ waiting: false, layer, qty: take, value: cost, backQ: ZERO });
          layer.remQ = layer.remQ.minus(take);
          layer.remV = layer.remV.minus(cost);
          left = left.minus(take);
        }
      } else if (poolQ.gt(0)) {
        current = [poolV, poolQ];
        const take = D.min(left, poolQ);
        const cost = share(poolV, take, poolQ);
        sale.portions.push({ waiting: false, layer: null, qty: take, value: cost, backQ: ZERO });
        poolQ = poolQ.minus(take);
        poolV = poolV.minus(cost);
        left = left.minus(take);
      }
      if (left.gt(0)) {
        const provisional = current ? share(current[0], left, current[1]) : ZERO;
        const portion: Portion = { waiting: true, layer: null, qty: left, value: provisional, backQ: ZERO };
        sale.portions.push(portion);
        queue.push({ sale, portion });
      }
      sales.set(m.id, sale);
      continue;
    }

    if (m.kind === 'cost_adjustment') {
      const now = carried();
      stock.set(m.id, now);
      const down = value.lt(0);
      const room = !atCost ? now.map(() => ZERO) : down ? now : above(atCost.get(m.id)!, now);
      const moved = spread(D.min(value.abs(), total(room)), room).map((v) => (down ? v.neg() : v));
      if (fifo) layers.forEach((l, i) => { l.remV = l.remV.plus(moved[i]); });
      else poolV = poolV.plus(moved[0]);
      if (!fifo && poolQ.gt(0)) current = [poolV, poolQ];
      should.set(m.id, total(moved));
      continue;
    }

    // sale_return, or the reversal of a sale: both name the sale whose units come back.
    const saleId = (m.kind === 'reversal' ? m.reversesMovementId : m.returnsMovementId) ?? '';
    const named = byId.get(saleId);
    // A count's shortage is costed like a sale and is none: nothing returns from it.
    const sale = named?.input.kind === 'sale' ? sales.get(named.input.id) : undefined;
    if (!sale) {
      refuse(
        'INVENTORY_REFERENCE_UNKNOWN',
        named?.input.kind === 'sale' ? 'inventory.costing.return_before_sale' : 'inventory.costing.return_sale_unknown',
        { movement: m.id, sale: saleId }
      );
    }
    const unreturned = sale.qty.minus(sale.returnedQ);
    if (quantity.gt(unreturned)) {
      refuse('INVENTORY_RETURN_EXCEEDS_SALE', 'inventory.costing.return_exceeds_sale', {
        movement: m.id,
        sale: saleId,
        quantity: quantity.toString(),
        left: unreturned.toString(),
      });
    }
    const saleCost = sale.portions.reduce((sum, p) => sum.plus(p.value), ZERO);
    const back = share(saleCost.minus(sale.returnedV), quantity, unreturned);
    sale.returnedQ = sale.returnedQ.plus(quantity);
    sale.returnedV = sale.returnedV.plus(back);
    should.set(m.id, back);

    if (m.kind === 'reversal') {
      // Units still waiting were never drawn: they leave the queue at the cost they waited at.
      const drawn = sale.portions.filter((p) => !p.waiting);
      for (const p of sale.portions) {
        if (!p.waiting) continue;
        queue.splice(queue.findIndex((w) => w.portion === p), 1);
        p.waiting = false;
      }
      let loose: [Decimal, Decimal] = [ZERO, ZERO];
      for (const p of drawn) {
        const [q, v] = cover(p.qty, p.value, p.layer);
        if (p.layer) {
          p.layer.remQ = p.layer.remQ.plus(q);
          p.layer.remV = p.layer.remV.plus(v);
        } else {
          loose = [loose[0].plus(q), loose[1].plus(v)];
        }
      }
      if (!fifo) {
        poolQ = poolQ.plus(loose[0]);
        poolV = poolV.plus(loose[1]);
        if (poolQ.gt(0)) current = [poolV, poolQ];
      } else if (loose[0].gt(0)) {
        // Units that came from no layer (covered by a return) open one of their own, as a return's do.
        layers.push({ movementId: m.id, acquiredDate: m.movementDate, quantity: loose[0], value: loose[1], remQ: loose[0], remV: loose[1] });
      }
      continue;
    }

    // A return is inbound: it covers waiting units first, like any other.
    let [q, v] = cover(quantity, back, null);
    if (!fifo) {
      poolQ = poolQ.plus(q);
      poolV = poolV.plus(v);
      if (poolQ.gt(0)) current = [poolV, poolQ];
      continue;
    }
    // FIFO: back onto the layers the sale took from, the last one first.
    for (const p of [...sale.portions].reverse()) {
      if (q.isZero()) break;
      if (!p.layer || p.waiting) continue;
      const room = p.qty.minus(p.backQ);
      if (room.isZero()) continue;
      const put = D.min(q, room);
      const cost = share(v, put, q);
      p.layer.remQ = p.layer.remQ.plus(put);
      p.layer.remV = p.layer.remV.plus(cost);
      p.backQ = p.backQ.plus(put);
      q = q.minus(put);
      v = v.minus(cost);
    }
    // Units that came from no layer (a sale covered by another return) open one of their own.
    if (q.gt(0)) {
      layers.push({ movementId: m.id, acquiredDate: m.movementDate, quantity: q, value: v, remQ: q, remV: v });
    }
  }

  for (const [id, sale] of sales) {
    should.set(id, sale.portions.reduce((sum, p) => sum.plus(p.value), ZERO).neg());
  }

  const waitingQ = queue.reduce((sum, w) => sum.plus(w.portion.qty), ZERO);
  const waitingV = queue.reduce((sum, w) => sum.plus(w.portion.value), ZERO);
  const heldQ = (fifo ? layers.reduce((sum, l) => sum.plus(l.remQ), ZERO) : poolQ).minus(waitingQ);
  const heldV = (fifo ? layers.reduce((sum, l) => sum.plus(l.remV), ZERO) : poolV).minus(waitingV);

  if (!fifo && poolQ.gt(0)) current = [poolV, poolQ];
  stock.set('', carried());

  const replay: ItemReplay = {
    formula,
    movements: ordered.map(({ input: m, quantity, value }) => {
      const effective = value.plus(recosts.get(m.id) ?? ZERO);
      const shouldValue = should.get(m.id) ?? value;
      const sale = sales.get(m.id);
      return {
        id: m.id,
        kind: m.kind,
        movementDate: m.movementDate,
        seq: m.seq,
        quantity,
        postedValue: value,
        effectiveValue: effective,
        shouldValue,
        pendingDifference: shouldValue.minus(effective),
        uncoveredQuantity: sale
          ? sale.portions.filter((p) => p.waiting).reduce((sum, p) => sum.plus(p.qty), ZERO)
          : ZERO,
      };
    }),
    quantity: heldQ,
    value: heldV,
    writtenDown: ZERO,
    averageUnitCost: averageOf(heldV, heldQ),
    currentCost: current && { value: current[0], quantity: current[1] },
    layers: layers.map((l) => ({
      movementId: l.movementId,
      acquiredDate: l.acquiredDate,
      quantity: l.quantity,
      value: l.value,
      remainingQuantity: l.remQ,
      remainingValue: l.remV,
    })),
    consumptions: fifo
      ? [...sales].flatMap(([id, sale]) =>
          sale.portions
            .filter((p): p is Portion & { layer: Layer } => p.layer !== null)
            .map((p) => ({ movementId: id, layerMovementId: p.layer.movementId, quantity: p.qty, value: p.value }))
        )
      : [],
  };
  return { replay, stock };
}
