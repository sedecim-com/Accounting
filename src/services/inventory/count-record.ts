import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import { createDraft } from '../../ai/draft-service.js';
import { AccountingError, ConflictError, ValidationError } from '../../utils/errors.js';
import { replayItem } from './costing.js';
import {
  INVENTORY_COUNT_PRODUCER,
  countDifference,
  countMovement,
  countReference,
  lastUnitSeq,
  lotAt,
} from './count-link.js';
import { showInventoryItem } from './item-service.js';
import { loadMovements, loadPeriods, lockItems, periodOf, type InventoryScope } from './movement-ledger.js';

// ============================================================
// MNE-001-1211 (#1464, part 10 of 14) · `inventory count record`
//
// The units a person counted of an item at a date, against the units its
// movements hold at that date (count-link.ts says how, and by what norm).
//
//   · equal: nothing is written, and the answer says so;
//   · different: ONE draft in `mnemosine review`, dated on the count. Shortage:
//     Dr the inventory-adjustment role · Cr the item's inventory account;
//     surplus, the reverse. No movement and no entry until a person approves.
//   · an item sold by its lots (`item create --specific`) names the lot counted;
//     a shortage takes from it, and a surplus of a lot is refused.
//   · one draft per item waits at a time, so counting twice proposes once; and
//     once approved, the same count matches the books.
// ============================================================

/** Where a count difference is charged (5100 unless the firm repoints it). */
const ADJUSTMENT_ROLE = 'ajuste_inventario';

/** What the draft of a shortage says about the VAT (the owner's answer 9 of 12 Dec 2026). */
const VAT_NOT_COMPUTED =
  'The VAT (IVA) of a shortage is not computed in release 1.0: this draft carries none, and whether the shortage causes any is for a person to review apart.';

export interface CountInput {
  code: string;
  /** Units found, zero or more, up to four decimals. */
  counted: string;
  /** YYYY-MM-DD: the count is compared with the books at the end of that day. */
  asOf: string;
  /** The lot counted, by its number in `inventory item show`: only for an item sold by its lots, which needs it. */
  lot?: string;
  /** Where the figure comes from: the count sheet. Kept on the draft and in the audit row. */
  source: string;
}

export type CountOutcome = {
  item: string;
  /** Null for an item that is not sold by its lots. */
  lot: string | null;
  as_of: string;
  counted: string;
  /** Units the movements hold at the date, or the lot counted. */
  booked: string;
  /** counted − booked: below zero, a shortage. */
  difference: string;
  /** What the difference is worth, signed like it. */
  value: string;
  /** Null when the count matches the books: nothing was written. */
  draft: { id: string; account: string } | null;
};

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export async function recordInventoryCount(scope: InventoryScope, input: CountInput): Promise<CountOutcome> {
  const raw = input.counted.trim();
  if (!/^\d+(\.\d{1,4})?$/.test(raw)) {
    throw new ValidationError({ key: 'inventory.count.quantity_invalid', params: { quantity: input.counted } }, 'counted');
  }
  const counted = new Decimal(raw);
  if (!validDate(input.asOf)) {
    throw new ValidationError({ key: 'inventory.count.date_invalid', params: { date: input.asOf } }, 'asOf');
  }
  const source = input.source.trim();
  if (!source) throw new ValidationError({ key: 'inventory.count.source_required' }, 'source');
  const { id } = await showInventoryItem(scope, input.code);

  return withTransaction(async (client) => {
    // The lock serialises two counts of one item, and a count with a document that moves it.
    const item = (await lockItems(client, scope, [id])).get(id)!;
    const waiting = (await client.query<{ id: string }>(
      `SELECT id FROM ai_drafts
        WHERE entity_id = $1 AND ai_model = $2 AND payload->>'reference' = $3 AND status = 'pending_review'`,
      [scope.entityId, INVENTORY_COUNT_PRODUCER, countReference(id)]
    )).rows[0];
    if (waiting) {
      throw new ConflictError({ key: 'inventory.count.draft_open', params: { code: item.code, draft: waiting.id } });
    }

    const rows = await loadMovements(client, scope, id);
    const lot = input.lot?.trim() || null;
    const byLot = item.formula === 'specific_identification';
    if (byLot !== (lot !== null)) {
      throw new ValidationError({ key: byLot ? 'inventory.count.lot_required' : 'inventory.count.lot_not_by_lot', params: { code: item.code, lot: lot ?? '' } }, 'lot');
    }
    const opened = lot === null ? null : lotAt(rows, input.asOf, lot);
    if (lot !== null && opened === null) {
      throw new AccountingError('INVENTORY_LOT_NOT_RECEIVED', { key: 'inventory.count.lot_unknown', params: { code: item.code, lot, date: input.asOf } });
    }
    const { booked, difference, value } = countDifference(item.formula, rows, input.asOf, counted.toString(), opened);
    const outcome = {
      item: item.code, lot, as_of: input.asOf, counted: counted.toFixed(4), booked: booked.toFixed(4),
      difference: difference.toFixed(4), value: value.toFixed(2),
    };
    if (difference.isZero()) return { ...outcome, draft: null };

    const units = difference.abs().toFixed(4);
    if (lot !== null && difference.gt(0)) {
      throw new AccountingError('INVENTORY_COUNT_LOT_SURPLUS', {
        key: 'inventory.count.lot_surplus',
        params: { code: item.code, lot, date: input.asOf, counted: outcome.counted, booked: outcome.booked, units },
      });
    }
    if (value.isZero()) {
      throw new AccountingError('INVENTORY_COUNT_NO_COST', {
        key: 'inventory.count.no_cost', params: { code: item.code, date: input.asOf, units },
      });
    }
    const period = periodOf(await loadPeriods(client, scope.entityId), input.asOf);
    if (!period || period.status === 'hard_close' || period.status === 'locked') {
      throw new AccountingError('INVENTORY_COUNT_PERIOD_CLOSED', {
        key: 'inventory.count.period_closed',
        params: { code: item.code, date: input.asOf, difference: outcome.difference, value: outcome.value },
      });
    }
    const account = (await client.query<{ code: string }>(
      `SELECT a.code FROM account_roles ar JOIN accounts a ON a.id = ar.account_id AND a.entity_id = ar.entity_id
        WHERE ar.entity_id = $1 AND ar.tenant_id = $2 AND ar.role = $3 AND ar.qualifier IS NULL`,
      [scope.entityId, scope.tenantId, ADJUSTMENT_ROLE]
    )).rows[0]?.code;
    if (!account) {
      throw new AccountingError('MISSING_ROLE_ACCOUNT', {
        key: 'error.MISSING_ROLE_ACCOUNT.inventory_count', params: { role: ADJUSTMENT_ROLE },
      });
    }

    const short = difference.lt(0);
    const amount = value.abs().toNumber();
    const counts = lot === null ? item.code : `${item.code}, lot ${lot},`;
    const description =
      `Inventory count of ${counts} at ${input.asOf}: ${short ? 'shortage' : 'surplus'} of ${units} units ` +
      `(counted ${outcome.counted}, books ${outcome.booked})`;

    // What approving it would change on the movements dated after the count.
    const before = new Map(replayItem(item.formula, rows).movements.map((m) => [m.id, m.shouldValue]));
    const later = replayItem(item.formula, [...rows, countMovement(rows, input.asOf, difference, value.toFixed(2), opened)], item.code).movements
      .filter((m) => before.has(m.id) && !m.shouldValue.eq(before.get(m.id)!));
    const recost = later.reduce((s, m) => s.plus(m.shouldValue).minus(before.get(m.id)!), new Decimal(0));

    const draft = await createDraft(scope, {
      payload: {
        entry_date: input.asOf,
        description,
        reference: countReference(id),
        lines: [
          { account_code: short ? account : item.inventoryCode, debit: amount, description },
          { account_code: short ? item.inventoryCode : account, credit: amount, description },
        ],
        count: { counted: counted.toString(), ...(lot === null ? {} : { lot }), source, last_seq: lastUnitSeq(rows) },
      },
      confidence: 1,
      reasoning: [
        `The count of ${counts} at ${input.asOf} found ${outcome.counted} units and its movements hold ${outcome.booked}.`,
        short
          ? `The ${units} units that are missing leave the inventory at ${value.abs().toFixed(2)}, what their sale would cost by the ` +
            `item's formula (${item.formula}; NIF C-4 as nif-registro.md summarises it), and go to results on ${account}, never to the cost ` +
            `of what is left (IAS 2 as niif-activos.md carries it). ${VAT_NOT_COMPUTED}`
          : `The ${units} units over the books come in at ${value.abs().toFixed(2)}, the item's current unit cost ` +
            `(${item.formula}; NIF C-4 as nif-registro.md summarises it), against ${account}.`,
        ...(booked.lt(0)
          ? [`The books are below zero: ${booked.abs().toFixed(4)} units sold wait for a purchase that is not recorded. If it is missing, reject this draft and record the purchase.`]
          : []),
        ...(later.length > 0
          ? [`Approving it also costs again ${later.length} later movement(s) of the item, ${recost.abs().toFixed(2)} ${recost.lt(0) ? 'more' : 'less'} ` +
            'in total: an entry of its own in an open period, a draft for a closed one.']
          : []),
        'Nothing is posted and no unit moves until a person approves this draft; it is refused if the item moves before then.',
        `Source of the count: ${source}`,
      ].join(' '),
      model: INVENTORY_COUNT_PRODUCER,
      userRequest: source,
    }, client);
    return { ...outcome, draft: { id: draft.id, account } };
  });
}
