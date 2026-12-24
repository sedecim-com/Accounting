import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import type { AgentContext } from '../../src/ai/context.js';
import { ingestCfdiFiles } from '../../src/ai/ingest-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill, createBill, voidBill } from '../../src/services/ap/bill-service.js';
import { createCreditNote, issueCreditNote, voidCreditNote } from '../../src/services/ar/credit-note-service.js';
import { createInvoice, deleteDraftInvoice, issueInvoice, updateDraftInvoice, voidInvoice } from '../../src/services/ar/invoice-service.js';
import { createInventoryItem, showInventoryItem } from '../../src/services/inventory/item-service.js';
import { openInventoryItem } from '../../src/services/inventory/movement-writer.js';
import { assignSaleLine } from '../../src/services/inventory/sale-assign.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { registerInventoryCommand } from '../../src/cli/inventory-command.js';
import { registerInvoiceCommand } from '../../src/cli/invoice-command.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1210 (#1464, part 9 of 14) · SPECIFIC IDENTIFICATION: A SALE NAMES THE
// LOT IT SELLS, AND A LOT NEVER GOES NEGATIVE
//
// Measured on the parent (the branch of MNE-001-1209): no item can be created
// under specific identification and no invoice line can name a lot, so two cars
// bought at 250,000.00 and 262,500.00 were costed by the average or by the
// first bought. The acceptance (plan v2 on #1464, comment 7654736663, §6, PR 9;
// the figures of comment 7653987993, §8): selling lot 2 costs 262,500.00;
// a sale with no lot is refused; so is a lot that was not received.
//
// Purchases come in through `bill approve`, sales through `invoice issue` and
// `inventory sale assign`. "Today" is 15 April 2026. Synthetic data only.
// ============================================================

const TODAY = '2026-04-15';
const FIXTURE = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf8');
const OWN_RFC = 'XAXX010101000';
const CUSTOMER_RFC = 'SIN060101AB1';

let f: Fixture;
let email: string;
let customerId: string;
let vendorId: string;
let dir: string;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

const item = async (code: string, specific = true) =>
  (await createInventoryItem(scope(), { code, name: `Unidad ${code}`, specific, userId: f.userId })).id;

/** A purchase through its bill, whose line text carries the serial number a person reads. */
async function buy(itemId: string, price: string, date: string, over: { quantity?: string; serial?: string } = {}) {
  const draft = await createBill({
    entity_id: f.entityId, vendor_id: vendorId, bill_date: date, due_date: '2026-05-15', created_by: f.userId,
    lines: [{ account_id: f.cuentas['1140'], item_id: itemId, description: over.serial ?? 'Unidad', quantity: over.quantity ?? '1', unit_price: price, tax_amount: '0.00' }],
  });
  await approveBill(draft.id, f.userId, { entityId: f.entityId });
  return draft;
}

/** The plan's two lots: 1 at 250,000.00 and 1 at 262,500.00. */
async function twoCars(code: string) {
  const id = await item(code);
  const first = await buy(id, '250000.00', '2026-03-01', { serial: `Sedán serie ${code}-A` });
  const second = await buy(id, '262500.00', '2026-03-02', { serial: `Sedán serie ${code}-B` });
  return { id, first, second };
}

const line = (itemId: string | null, lot?: string | number, quantity = '1') =>
  ({ revenue_account_id: f.cuentas['4100'], item_id: itemId, lot, quantity, unit_price: '300000.00', tax_rate: '16' });
const draftOf = (lines: Array<ReturnType<typeof line>>, date = '2026-03-20') => createInvoice({
  entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: '2026-05-20', currency_code: 'MXN', created_by: f.userId, cfdi_metodo_pago: 'PUE', lines,
});
const issue = (id: string) => issueInvoice(id, f.userId, { entityId: f.entityId });
async function sell(itemId: string, lot: string, date = '2026-03-20', quantity = '1') {
  const draft = await draftOf([line(itemId, lot, quantity)], date);
  return { draft, issued: await issue(draft.id) };
}

const lots = async (code: string) =>
  ((await showInventoryItem(scope(), code)).lots ?? []).map((l) => `${l.lot}: ${l.remaining} / ${l.remaining_value}`);
const cache = async (id: string) => {
  const { q, v } = (await query<{ q: string; v: string }>(
    `SELECT current_quantity::numeric(19,4)::text AS q, current_value::numeric(19,2)::text AS v FROM inventory_items WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId]
  )).rows[0];
  return `${q} / ${v}`;
};
const entryLines = async (entryId: string) =>
  (await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id WHERE l.journal_entry_id = $1 ORDER BY a.code`,
    [entryId]
  )).rows.map((r) => r.line);

/** Everything a refusal must leave as it was. */
const written = async () =>
  (await query<Record<string, number>>(
    `SELECT (SELECT count(*) FROM journal_entries WHERE entity_id = $1)::int AS entries,
            (SELECT count(*) FROM inventory_movements WHERE entity_id = $1)::int AS movements,
            (SELECT count(*) FROM invoices WHERE entity_id = $1)::int AS invoices,
            (SELECT count(*) FROM invoices WHERE entity_id = $1 AND status = 'draft')::int AS drafts,
            (SELECT count(*) FROM bills WHERE entity_id = $1 AND status = 'void')::int AS voided,
            (SELECT count(*) FROM invoice_line_lots WHERE entity_id = $1)::int AS lots,
            (SELECT count(*) FROM audit_log WHERE legal_entity_id = $1)::int AS audit`,
    [f.entityId]
  )).rows[0];

/** The refusal, and the proof that nothing was written. */
async function refused(act: () => Promise<unknown>): Promise<{ code: string; key?: string; en: string; es: string }> {
  const before = await written();
  try {
    await act();
  } catch (e) {
    expect(await written()).toEqual(before);
    const err = e as { code: string; messageKey?: { key: string }; localized?: (l: 'en' | 'es') => string; message: string };
    return { code: err.code, key: err.messageKey?.key, en: err.localized?.('en') ?? err.message, es: err.localized?.('es') ?? err.message };
  }
  throw new Error('expected a refusal');
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(new Date(`${TODAY}T18:00:00Z`));
  f = await crearInquilino('MNE-001-1210 specific lots');
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies(scope());
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await resolvePolicy(scope(), 'lleva_inventarios', 'perpetuos', email);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-1210-'));
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'C-1210', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4)`,
    [customerId, f.entityId, CUSTOMER_RFC, f.userId]
  );
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1210', 'Armadora del Bajío SA', 'ABA060101AB1', 'rfc', 'MXN', $3)`,
    [vendorId, f.entityId, f.userId]
  );
}, 240_000);

afterAll(async () => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the acceptance: two lots, 1 at 250,000.00 and 1 at 262,500.00', () => {
  let cars: Awaited<ReturnType<typeof twoCars>>;

  it('each receipt opens a lot, and `item show` lists them with the number, the bill and the text of its line', async () => {
    cars = await twoCars('CAR-A');
    const shown = await showInventoryItem(scope(), 'CAR-A');
    expect(shown.formula).toBe('specific_identification');
    expect(shown.lots).toEqual([
      { lot: '1', received: '2026-03-01', bill: cars.first.bill_number, description: 'Sedán serie CAR-A-A', quantity: '1.0000', remaining: '1.0000', unit_cost: '250000.0000', remaining_value: '250000.00' },
      { lot: '2', received: '2026-03-02', bill: cars.second.bill_number, description: 'Sedán serie CAR-A-B', quantity: '1.0000', remaining: '1.0000', unit_cost: '262500.0000', remaining_value: '262500.00' },
    ]);
  });

  it('no `lot=` is refused, when the draft is written and when it is issued', async () => {
    const r = await refused(() => draftOf([line(cars.id)]));
    expect(r).toMatchObject({ code: 'INVENTORY_LOT_REQUIRED', key: 'inventory.lot.required' });
    expect(r.en).toContain('CAR-A');
    expect(r.es).toContain('lote');
    // A draft that lost its lot by any other door: the whole issue is refused, revenue included.
    const draft = await draftOf([line(cars.id, '1')]);
    await query('DELETE FROM invoice_line_lots WHERE entity_id = $1', [f.entityId]);
    expect((await refused(() => issue(draft.id))).code).toBe('INVENTORY_LOT_REQUIRED');
    await deleteDraftInvoice(draft.id, { entityId: f.entityId, reason: 'prueba' }, f.userId);
  });

  it('a lot that was not received is refused: one that does not exist, and one received after the sale', async () => {
    expect(await refused(() => draftOf([line(cars.id, '3')]))).toMatchObject({ code: 'INVENTORY_LOT_NOT_RECEIVED', key: 'inventory.lot.unknown' });
    const early = await draftOf([line(cars.id, '2')], '2026-03-01');
    const r = await refused(() => issue(early.id));
    expect(r).toMatchObject({ code: 'INVENTORY_LOT_NOT_RECEIVED', key: 'inventory.lot.received_later' });
    expect(r.en).toContain('2026-03-02');
  });

  it('selling lot 2 posts 262,500.00, Dr 5100 · Cr 1140, and lot 1 stays whole', async () => {
    const { issued } = await sell(cars.id, '2');
    expect(issued.inventory?.costEntry).toMatchObject({ date: '2026-03-20', amount: '262500.00' });
    expect(await entryLines(issued.inventory!.costEntry!.id)).toEqual(['1140 0.00/262500.00', '5100 262500.00/0.00']);
    expect(await lots('CAR-A')).toEqual(['1: 1.0000 / 250000.00', '2: 0.0000 / 0.00']);
    expect(await cache(cars.id)).toBe('1.0000 / 250000.00');
    const { rows } = await query<{ lot: string }>(
      `SELECT o.seq::text AS lot FROM inventory_movements s JOIN inventory_movements o ON o.id = s.lot_movement_id
        WHERE s.item_id = $1 AND s.entity_id = $2 AND s.kind = 'sale'`,
      [cars.id, f.entityId]
    );
    expect(rows).toEqual([{ lot: '2' }]);
  });

  it('an exhausted lot is refused, dated after its sale or before it, and nothing of the issue stays', async () => {
    for (const date of ['2026-03-21', '2026-03-10']) {
      const draft = await draftOf([line(cars.id, '2')], date);
      const r = await refused(() => issue(draft.id));
      expect(r).toMatchObject({ code: 'INVENTORY_LOT_EXHAUSTED', key: 'inventory.lot.exhausted' });
      expect(r.en).toContain('lot 2 of CAR-A');
    }
    const two = await draftOf([line(cars.id, '1', '2')]);
    expect((await refused(() => issue(two.id))).code).toBe('INVENTORY_LOT_EXHAUSTED');
    const twice = await draftOf([line(cars.id, '1'), line(cars.id, 1)]);
    expect((await refused(() => issue(twice.id))).code).toBe('INVENTORY_LOT_EXHAUSTED');
    expect(await cache(cars.id)).toBe('1.0000 / 250000.00');
  });

  it('two people issuing the last unit of a lot at once: one sale stands', async () => {
    const drafts = [await draftOf([line(cars.id, '1')]), await draftOf([line(cars.id, '1')])];
    const done = await Promise.allSettled(drafts.map((d) => issue(d.id)));
    expect(done.map((d) => d.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(((done.find((d) => d.status === 'rejected') as PromiseRejectedResult).reason as { code: string }).code).toBe('INVENTORY_LOT_EXHAUSTED');
    expect(await cache(cars.id)).toBe('0.0000 / 0.00');
  });
});

describe('the lot on a draft', () => {
  it('is replaced with its line when the draft is edited, and goes with the draft when it is deleted', async () => {
    const { id } = await twoCars('CAR-B');
    const draft = await draftOf([line(id, '1')]);
    const named = async () => (await query<{ lot: string }>(
      `SELECT m.seq::text || ' x' || l.quantity::numeric(19,4) AS lot
         FROM invoice_line_lots l JOIN invoice_lines il ON il.id = l.invoice_line_id
         JOIN inventory_layers y ON y.id = l.layer_id JOIN inventory_movements m ON m.id = y.receipt_movement_id
        WHERE il.invoice_id = $1 AND l.entity_id = $2`,
      [draft.id, f.entityId]
    )).rows.map((r) => r.lot);
    expect(await named()).toEqual(['1 x1.0000']);
    // Another movement of the item rebuilds its lots: the draft still names the same one.
    await buy(id, '270000.00', '2026-03-03');
    expect(await named()).toEqual(['1 x1.0000']);
    expect((await refused(() => updateDraftInvoice(draft.id, { entityId: f.entityId, lines: [line(id)] }, f.userId))).code).toBe('INVENTORY_LOT_REQUIRED');
    await updateDraftInvoice(draft.id, { entityId: f.entityId, lines: [line(id, 2)] }, f.userId);
    expect(await named()).toEqual(['2 x1.0000']);
    await deleteDraftInvoice(draft.id, { entityId: f.entityId, reason: 'prueba' }, f.userId);
    expect(await named()).toEqual([]);
  });

  it('is refused on a line that is not a sale of such an item, which sells as before without it', async () => {
    const id = await item('REF-1', false);
    await openInventoryItem(scope(), { code: 'REF-1', quantity: '10', value: '100.00', asOf: '2026-03-01', source: 'conteo', userId: f.userId });
    expect((await refused(() => draftOf([line(id, '1')]))).key).toBe('inventory.lot.not_by_lot');
    expect((await refused(() => draftOf([line(null, '1')]))).key).toBe('inventory.lot.not_by_lot');
    const plain = await draftOf([line(id)]);
    expect((await issue(plain.id)).inventory?.costEntry?.amount).toBe('10.00');
    expect((await showInventoryItem(scope(), 'REF-1')).lots).toBeUndefined();
  });
});

describe('a lot of several units', () => {
  it('opens with the opening too, and a back-dated sale of it moves the cent of the later one', async () => {
    const id = await item('MAQ-1');
    await openInventoryItem(scope(), { code: 'MAQ-1', quantity: '3', value: '10.00', asOf: '2026-03-01', source: 'saldo inicial', userId: f.userId });
    expect((await sell(id, '1', '2026-03-20')).issued.inventory?.costEntry?.amount).toBe('3.33');
    const { issued } = await sell(id, '1', '2026-03-10');
    expect(issued.inventory?.costEntry?.amount).toBe('3.33');
    // 6.67 / 2 = 3.335: the sale of 20 March now takes 3.34.
    expect(issued.inventory?.entries.map((e) => `${e.date} ${e.amount}`)).toEqual(['2026-03-20 0.01']);
    expect((await sell(id, '1', '2026-03-21')).issued.inventory?.costEntry?.amount).toBe('3.33');
    expect(await cache(id)).toBe('0.0000 / 0.00');
  });
});

describe('what goes back, goes back to its lot', () => {
  it('a credit note returns the unit to the lot it left; once sold again, the note is not undone', async () => {
    const { id } = await twoCars('CAR-C');
    const { draft } = await sell(id, '2');
    const note = await createCreditNote({
      entity_id: f.entityId, invoice_id: draft.id, type: 'devolucion', credit_date: '2026-03-25', subtotal: '300000.00', returns: [{ line: 1, quantity: '1' }],
    }, f.userId);
    const issued = await issueCreditNote(f.entityId, note.id, f.userId);
    expect(issued.inventory?.costEntry?.amount).toBe('262500.00');
    expect(await lots('CAR-C')).toEqual(['1: 1.0000 / 250000.00', '2: 1.0000 / 262500.00']);
    expect((await sell(id, '2', '2026-03-26')).issued.inventory?.costEntry?.amount).toBe('262500.00');
    const r = await refused(() => voidCreditNote(f.entityId, note.id, { reason: 'la nota no procedía' }, f.userId));
    expect(r.code).toBe('INVENTORY_LOT_EXHAUSTED');
  });

  it('voiding the invoice puts the unit back on its lot at the cost it left at', async () => {
    const { id } = await twoCars('CAR-D');
    const { draft } = await sell(id, '2');
    const voided = await voidInvoice(draft.id, f.userId, { entityId: f.entityId, reason: 'el cliente desistió' });
    expect(voided.inventory?.costReversals.map((e) => e.amount)).toEqual(['262500.00']);
    expect(await lots('CAR-D')).toEqual(['1: 1.0000 / 250000.00', '2: 1.0000 / 262500.00']);
    expect(await cache(id)).toBe('2.0000 / 512500.00');
  });

  it('a voided purchase takes its lot away; a purchase whose lot was sold is not voided', async () => {
    const { id, first, second } = await twoCars('CAR-E');
    await sell(id, '2');
    const cancel = (billId: string) => voidBill(billId, f.userId, { entityId: f.entityId, reason: 'la armadora la canceló' });
    const r = await refused(() => cancel(second.id));
    expect(r).toMatchObject({ code: 'INVENTORY_LOT_NOT_RECEIVED', key: 'inventory.lot.receipt_voided' });
    expect(r.en).toContain('2026-03-20');

    const waiting = await draftOf([line(id, '1')]);
    await cancel(first.id);
    expect(await lots('CAR-E')).toEqual(['1: 0.0000 / 0.00', '2: 0.0000 / 0.00']);
    expect(await cache(id)).toBe('0.0000 / 0.00');
    expect((await refused(() => issue(waiting.id))).key).toBe('inventory.lot.receipt_voided');
  });
});

describe('the database', () => {
  it('a lot belongs to its item, only what leaves it names one, and a line names one', async () => {
    const a = await twoCars('CAR-F');
    const b = await twoCars('CAR-G');
    const opened = async (id: string) =>
      (await query<{ id: string }>('SELECT id FROM inventory_movements WHERE item_id = $1 AND entity_id = $2 AND seq = 1', [id, f.entityId])).rows[0].id;
    const [lotA, lotB] = [await opened(a.id), await opened(b.id)];
    const movement = (kind: string, quantity: string, lot: string) => query(
      `INSERT INTO inventory_movements (tenant_id, entity_id, item_id, seq, movement_date, kind, quantity, value, lot_movement_id, created_by)
       VALUES ($1, $2, $3, 99, '2026-03-20', $4, $5, 0, $6, $7)`,
      [f.tenantId, f.entityId, a.id, kind, quantity, lot, f.userId]
    );
    await expect(movement('sale', '-1', lotB)).rejects.toThrow(/fk_inventory_movements_lot/);
    await expect(movement('receipt', '1', lotA)).rejects.toThrow(/ck_inventory_movements_lot_of_outflow/);

    const draft = await draftOf([line(a.id, '1')]);
    const lineId = (await query<{ id: string }>('SELECT id FROM invoice_lines WHERE invoice_id = $1', [draft.id])).rows[0].id;
    const name = (itemId: string, lot: string) => query(
      `INSERT INTO invoice_line_lots (tenant_id, entity_id, invoice_line_id, item_id, layer_id, quantity) VALUES ($1, $2, $3, $4, $5, 1)`,
      [f.tenantId, f.entityId, lineId, itemId, lot]
    );
    await expect(name(a.id, lotA)).rejects.toThrow(/uq_invoice_line_lots_line/);
    await query('DELETE FROM invoice_line_lots WHERE invoice_line_id = $1 AND entity_id = $2', [lineId, f.entityId]);
    await expect(name(a.id, lotB)).rejects.toThrow(/fk_invoice_line_lots_layer/);
  });
});

describe('a sale whose CFDI was issued outside the system', () => {
  /** An issued CFDI of one unit at 300,000.00, posted with `cfdi post`. */
  async function outside(date = '2026-03-05') {
    const uuid = uuidv4().toUpperCase();
    const xml = FIXTURE
      .replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid)
      .replace('Folio="2001"', `Folio="${uuid.slice(0, 6)}"`)
      .replaceAll('2026-08-20', date)
      .replace(`<cfdi:Emisor Rfc="${CUSTOMER_RFC}"`, `<cfdi:Emisor Rfc="${OWN_RFC}"`)
      .replace(`<cfdi:Receptor Rfc="${OWN_RFC}"`, `<cfdi:Receptor Rfc="${CUSTOMER_RFC}"`)
      .replace('SubTotal="8000.00" Total="9280.00"', 'SubTotal="300000.00" Total="348000.00"')
      .replace(/<cfdi:Conceptos>[\s\S]*<\/cfdi:Conceptos>/,
        '<cfdi:Conceptos><cfdi:Concepto ClaveProdServ="25101503" ClaveUnidad="H87" Descripcion="Sedán" Cantidad="1" ' +
        'ValorUnitario="300000.00" Importe="300000.00" ObjetoImp="02"/></cfdi:Conceptos>')
      .replaceAll('1280.00', '48000.00').replace('Base="8000.00"', 'Base="300000.00"');
    const file = path.join(dir, `${uuid}.xml`);
    fs.writeFileSync(file, xml);
    const ctx: AgentContext = {
      entityId: f.entityId, entityName: 'Specific lots', tenantId: f.tenantId, currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: OWN_RFC,
    };
    await ingestCfdiFiles({
      ctx, reviewer: { userId: f.userId, email }, files: [file], session: null, capture: { drafts: [] },
      thresholds: { autoPost: false, minConfidence: 0.95, maxAmount: 10000 },
    });
    return (await new PreRegistrationService().postIssuedCfdiByHand({ entityId: f.entityId, cfdiUuid: uuid, userId: f.userId })).invoice;
  }

  it('`sale assign` takes the lot by its number, and refuses without it, with an unknown one, or on an item not sold by lots', async () => {
    const { id } = await twoCars('CAR-H');
    const sale = await outside();
    const assign = (lot?: string, itemCode = 'CAR-H') =>
      assignSaleLine(scope(), { invoiceId: sale.id, line: 1, itemCode, unit: 'H87', lot, userId: f.userId });
    expect((await refused(() => assign())).code).toBe('INVENTORY_LOT_REQUIRED');
    expect((await refused(() => assign('7'))).key).toBe('inventory.lot.unknown');
    expect((await refused(() => assign('1', 'REF-1'))).key).toBe('inventory.lot.not_by_lot');
    const done = await assign('2');
    expect(done).toMatchObject({ lot: '2', costEntry: { date: '2026-03-05', amount: '262500.00' } });
    expect(await lots('CAR-H')).toEqual(['1: 1.0000 / 250000.00', '2: 0.0000 / 0.00']);
    expect(await cache(id)).toBe('1.0000 / 250000.00');
  });

  it('the leaf names the lot in its question, and a rehearsal keeps nothing', async () => {
    await twoCars('CAR-I');
    const sale = await outside();
    const args = ['inventory', 'sale', 'assign', '--invoice', sale.number, '--line', '1', '--item', 'CAR-I', '--unit', 'H87', '--lot', '2'];
    const before = await written();
    let asked = '';
    await cli(args, async (q) => { asked = q; return false; });
    expect(asked).toContain('CAR-I, lot 2');
    expect(asked).toContain('262500.00');
    expect(rowsOf(await cli([...args, '--dry-run', '--json']))).toMatchObject([{ lot: '2', cost: '262500.00', dry_run: true }]);
    expect(await written()).toEqual(before);
    expect(rowsOf(await cli([...args, '--yes', '--json']))).toMatchObject([{ lot: '2', cost: '262500.00', dry_run: false }]);
  }, 60_000);
});

const same = (text: string) => text;
async function cli(argv: string[], confirm?: (q: string) => Promise<boolean>) {
  const program = new Command('mnemosine').exitOverride();
  const seen = { out: '', exitCode: undefined as number | undefined, errors: [] as string[] };
  const deps = {
    palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same } as never,
    shutdown: (code: number) => { seen.exitCode = code; },
    reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
    confirm,
  };
  registerInventoryCommand(program, deps as never);
  registerInvoiceCommand(program, deps as never);
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await program.parseAsync(['node', 'mnemosine', ...argv, '--entity', f.entityId, '--tenant', f.tenantId]);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return seen;
}
function rowsOf(seen: Awaited<ReturnType<typeof cli>>): Array<Record<string, unknown>> {
  expect(seen.errors).toEqual([]);
  return (JSON.parse(seen.out) as { rows: Array<Record<string, unknown>> }).rows;
}

describe('the leaves, from the item to the sale', () => {
  it('a person creates the item, reads the number of the lot, and sells it with `lot=`', async () => {
    // The panel answers another formula: an item that is not interchangeable does not take it.
    await resolvePolicy(scope(), 'inventory_cost_formula', 'fifo', email);
    expect(rowsOf(await cli(['inventory', 'item', 'create', 'CAR-J', '--name', 'Sedán 2026', '--specific', '--json'])))
      .toMatchObject([{ code: 'CAR-J', formula: 'specific_identification' }]);
    expect((await cli(['inventory', 'item', 'show', 'CAR-J'])).out).toContain('No lots yet');
    const id = (await showInventoryItem(scope(), 'CAR-J')).id;
    const bought = await buy(id, '250000.00', '2026-03-01', { serial: 'Sedán serie 3VW-0001' });
    await buy(id, '262500.00', '2026-03-02', { serial: 'Sedán serie 3VW-0002' });

    const table = (await cli(['inventory', 'item', 'show', 'CAR-J'])).out;
    expect(table).toContain('3VW-0002');
    expect(table).toContain(bought.bill_number);
    const [shown] = rowsOf(await cli(['inventory', 'item', 'show', 'CAR-J', '--json'])) as Array<{ lots: Array<{ lot: string; description: string }> }>;
    const lot = shown.lots.find((l) => l.description.endsWith('3VW-0002'))!.lot;

    const create = (spec: string) => cli(['invoice', 'create', '--customer', 'C-1210', '--date', '2026-03-20', '--due-date', '2026-05-20', '--payment-method', 'PPD', '--line', spec, '--json']);
    const without = await create('account=4100;item=CAR-J;qty=1;price=300000.00;tax-rate=16');
    expect(without.exitCode).not.toBe(0);
    expect(without.errors.join()).toContain('lot=');
    const [made] = rowsOf(await create(`account=4100;item=CAR-J;lot=${lot};qty=1;price=300000.00;tax-rate=16`));
    const [issued] = rowsOf(await cli(['invoice', 'issue', String(made.invoice_number), '--yes', '--json']));
    expect(issued).toMatchObject({ cost_entry: { amount: '262500.00' } });
    expect(await lots('CAR-J')).toEqual(['1: 1.0000 / 250000.00', '2: 0.0000 / 0.00']);
  }, 60_000);
});
