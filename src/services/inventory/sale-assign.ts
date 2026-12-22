import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { CFDIParser, type CFDIConcepto } from '../xml-ingestion/cfdi-parser.js';
import { attestInvoiceCost, costIssuedInvoice, INVOICE_LINE_SOURCE, type InvoiceCost } from './invoice-cost.js';
import { recordLineLots } from './lots.js';
import { loadPeriods, periodOf, type InventoryScope } from './movement-ledger.js';

// ============================================================
// MNE-001-1209 (#1464, part 8 of 14) · THE COST OF A SALE WHOSE CFDI WAS
// ISSUED OUTSIDE THE SYSTEM
//
// `cfdi post`, or the approval of its draft, turns such a CFDI into a customer
// invoice whose lines name no item, so its revenue posts and its cost does not.
// `inventory sale assign` lets a person say which item a line sold (plan of
// #1464, comment 7653987993, §4, «Sale that came from an issued CFDI»; in 1.0
// by the owner's answer 5 of 12 Dec 2026, comment 7654188496).
//
// From there it is the sale of part 6, through the same function: a `sale`
// movement dated on the invoice, costed by the writer, and an entry Dr cost of
// sales · Cr inventory (`invoice_cost`), in one transaction. A line assigned
// after later sales is a back-dated document, so the writer re-costs those
// (plan v2, comment 7654736663, §2-§3). Its source is the invoice line, so
// part 7 gives units and cost back with no change: `credit-note create
// --return`, and `invoice void` once the CFDI is cancelled.
//
// THE NORM, as the corpus states it (the owner's answer 9): NIF C-4, its
// summary in the registry manual under src/ai/docs: a sale debits cost of sales
// and credits inventory. IAS 2, in the corpus manual on non-financial assets:
// the carrying amount goes to cost of sales in the period the revenue is
// recognised.
//
// WHAT BOUNDS THE UNITS IS THE CFDI, not the invoice line: every line of such an
// invoice is stored with quantity 1. The concept is read from the stored XML,
// and a line is a concept only when the invoice has one line per concept with
// the same amounts. The approval of a draft may have posted several concepts as
// one line; no concept bounds that line, so it is refused.
//
// The unit is stated by the person because an item keeps none: a CFDI that
// sells boxes of an item counted in pieces would otherwise take out boxes. No
// conversion exists, so another unit than the CFDI's is refused.
// ============================================================

export interface AssignSaleInput {
  invoiceId: string;
  line: number;
  itemCode: string;
  /** The SAT unit key (ClaveUnidad) the units are counted in. */
  unit: string;
  /** Absent: the quantity the CFDI states for the line. */
  quantity?: string;
  /** The lot sold, when the item is costed by specific identification (MNE-001-1210). */
  lot?: string;
  userId: string;
  /** Runs the whole act and rolls it back. */
  dryRun?: boolean;
}

export interface AssignedSale extends InvoiceCost {
  invoice: string;
  line: number;
  item: string;
  quantity: string;
  unit: string;
  /** Null for an item that is not sold by its lots. */
  lot: string | null;
  date: string;
  /** Units of the CFDI line left with no item: a line is assigned once. */
  unassigned: string;
  dryRun: boolean;
}

class AssignDryRun extends Error {
  constructor(readonly result: AssignedSale) {
    super('dry run');
  }
}

/**
 * The CFDI concept each invoice line posted, in order, or null when the lines
 * are not the concepts one by one. A concept with nothing to post has no line,
 * and a line may differ by rounding: its own half cent, and the cent the last
 * one carries (cfdi-posting-plan.ts).
 */
export function conceptsOfLines(concepts: readonly CFDIConcepto[], amounts: readonly string[]): CFDIConcepto[] | null {
  const net = (c: CFDIConcepto) => new Decimal(c.importe).minus(c.descuento ?? 0);
  const posted = concepts.filter((c) => net(c).toDecimalPlaces(2).gt(0));
  const same = posted.length === amounts.length && posted.every((c, i) => net(c).minus(amounts[i]).abs().lte('0.02'));
  return same ? posted : null;
}

interface InvoiceRow {
  number: string;
  status: string;
  cfdi: string | null;
  posted: boolean;
  date: string;
  xml: string | null;
}

/** `inventory sale assign`: gives an item to one line of a sale that came as an issued CFDI, and posts its cost. */
export async function assignSaleLine(scope: InventoryScope, input: AssignSaleInput): Promise<AssignedSale> {
  const unit = input.unit.trim().toUpperCase();
  try {
    const assigned = await withTransaction(async (client): Promise<AssignedSale> => {
      const { rows: [invoice] } = await client.query<InvoiceRow>(
        `SELECT i.invoice_number AS number, i.status, i.cfdi_status AS cfdi, i.journal_entry_id IS NOT NULL AS posted,
                to_char(i.invoice_date, 'YYYY-MM-DD') AS date,
                (SELECT x.xml_content FROM pre_registrations p
                   JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = p.entity_id
                  WHERE p.entity_id = i.entity_id AND p.result_type = 'invoice' AND p.result_id = i.id) AS xml
           FROM invoices i JOIN legal_entities le ON le.id = i.entity_id AND le.tenant_id = $3
          WHERE i.id = $1 AND i.entity_id = $2
            FOR UPDATE OF i`,
        [input.invoiceId, scope.entityId, scope.tenantId]
      );
      if (!invoice) throw new NotFoundError('Invoice', input.invoiceId);
      const named = { invoice: invoice.number, line: input.line };
      // Only the doors of an issued CFDI close a pre-registration on an invoice (issued-invoice-approval.ts).
      if (!invoice.xml) throw new ConflictError({ key: 'inventory.assign.not_from_cfdi', params: { invoice: invoice.number } });
      if (!invoice.posted || invoice.status === 'void' || invoice.status === 'cancelled' || invoice.cfdi === 'cancelled') {
        throw new ConflictError({
          key: 'inventory.assign.not_standing', params: { invoice: invoice.number, status: invoice.status, cfdi: invoice.cfdi ?? 'none' },
        });
      }

      const { rows: lines } = await client.query<{ id: string; line_number: number; amount: string }>(
        `SELECT l.id, l.line_number, l.line_amount::text AS amount
           FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id AND i.entity_id = $2
          WHERE l.invoice_id = $1 ORDER BY l.line_number`,
        [input.invoiceId, scope.entityId]
      );
      const at = lines.findIndex((l) => l.line_number === input.line);
      if (at < 0) throw new NotFoundError('Invoice line', `${invoice.number} line ${input.line}`);
      const line = lines[at];

      const { rows: [before] } = await client.query<{ item: string; quantity: string; date: string; entry: string | null }>(
        `SELECT it.item_code AS item, (-m.quantity)::text AS quantity, m.movement_date::text AS date, e.entry_number AS entry
           FROM inventory_movements m
           JOIN inventory_items it ON it.id = m.item_id AND it.entity_id = m.entity_id
           LEFT JOIN journal_entries e ON e.id = m.journal_entry_id AND e.entity_id = m.entity_id
          WHERE m.entity_id = $1 AND m.tenant_id = $2 AND m.source_type = $3 AND m.source_id = $4 AND m.kind = 'sale'`,
        [scope.entityId, scope.tenantId, INVOICE_LINE_SOURCE, line.id]
      );
      if (before) {
        throw new ConflictError({
          key: 'inventory.assign.already',
          params: { ...named, item: before.item, quantity: new Decimal(before.quantity).toString(), date: before.date, entry: before.entry ?? 'none' },
        });
      }

      const cfdi = new CFDIParser().parse(invoice.xml);
      const concept = conceptsOfLines(cfdi.conceptos, lines.map((l) => l.amount))?.[at];
      if (!concept) {
        throw new ConflictError({ key: 'inventory.assign.lines_not_concepts', params: { invoice: invoice.number, lines: lines.length, concepts: cfdi.conceptos.length } });
      }
      const sold = new Decimal(concept.cantidad);
      const soldUnit = concept.claveUnidad.trim().toUpperCase();
      if (unit !== soldUnit) {
        throw new ValidationError({ key: 'inventory.assign.other_unit', params: { ...named, sold: sold.toString(), soldUnit, unit } }, 'unit');
      }
      let quantity: Decimal;
      try {
        quantity = input.quantity === undefined ? sold : new Decimal(input.quantity.trim());
      } catch {
        quantity = new Decimal(NaN);
      }
      if (!quantity.isFinite() || !quantity.gt(0) || quantity.decimalPlaces() > 4) {
        throw new ValidationError({ key: 'inventory.assign.quantity_invalid', params: { ...named, quantity: input.quantity ?? sold.toString() } }, 'quantity');
      }
      if (quantity.gt(sold)) {
        throw new ValidationError({ key: 'inventory.assign.exceeds', params: { ...named, quantity: quantity.toString(), sold: sold.toString(), unit } }, 'quantity');
      }

      // The cost goes to the invoice's own month or nowhere. The posting gate lets a soft-closed month
      // through and never sees a sale at 0.00, so the state is read here; re-costing treats it the same way.
      const period = periodOf(await loadPeriods(client, scope.entityId), invoice.date);
      if (period?.status !== 'open') {
        throw new ConflictError({
          key: 'inventory.assign.period_not_open',
          params: { ...named, date: invoice.date, period: period ? `${period.start} – ${period.end}` : 'none', status: period?.status ?? 'none' },
        });
      }

      const code = input.itemCode.trim();
      const { rows: [item] } = await client.query<{ id: string }>(
        'SELECT id FROM inventory_items WHERE entity_id = $1 AND item_code = $2', [scope.entityId, code]
      );
      if (!item) throw new NotFoundError({ key: 'inventory.item.not_found', params: { code } });

      await recordLineLots(client, scope.entityId, [
        { id: line.id, line_number: line.line_number, item_id: item.id, lot: input.lot, quantity: quantity.toString() },
      ]);
      const cost = await costIssuedInvoice(
        client, scope, { id: input.invoiceId, invoice_number: invoice.number, invoice_date: invoice.date },
        [{ id: line.id, line_number: line.line_number, item_id: item.id, quantity: quantity.toString() }], input.userId
      );
      const said = { ...named, item: code, quantity: quantity.toFixed(4), unit, lot: input.lot?.trim() || null, date: invoice.date };
      await registrarAuditoria(client, {
        tenantId: scope.tenantId, legalEntityId: scope.entityId, userId: input.userId, action: 'create',
        entityType: 'inventory_movement', entityId: cost!.movements[0].id,
        newValues: { ...said, kind: 'sale', cost: cost!.lines[0].cost, entry: cost!.costEntry?.number ?? null, cfdi_quantity: sold.toString() },
        reason: `inventory sale assign: ${invoice.number} line ${input.line}`,
      });
      const result = { ...cost!, ...said, unassigned: sold.minus(quantity).toString(), dryRun: input.dryRun === true };
      if (input.dryRun) throw new AssignDryRun(result);
      return result;
    });
    attestInvoiceCost(assigned);
    return assigned;
  } catch (err) {
    if (err instanceof AssignDryRun) return err.result;
    throw err;
  }
}
