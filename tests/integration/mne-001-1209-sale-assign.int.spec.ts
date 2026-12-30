import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import type { AgentContext } from '../../src/ai/context.js';
import { approveDraft, canonicalDraftHash, createDraft, getDraft, type Reviewer } from '../../src/ai/draft-service.js';
import { ingestCfdiFiles } from '../../src/ai/ingest-service.js';
import { drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { createCreditNote, issueCreditNote } from '../../src/services/ar/credit-note-service.js';
import { createInvoice, issueInvoice, voidInvoice } from '../../src/services/ar/invoice-service.js';
import { createInventoryItem } from '../../src/services/inventory/item-service.js';
import { recordInventoryMovements } from '../../src/services/inventory/movement-writer.js';
import { assignSaleLine } from '../../src/services/inventory/sale-assign.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { markInvoiceCfdiCancelled } from '../../src/services/sat/cfdi-status.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { registerInventoryCommand } from '../../src/cli/inventory-command.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1209 (#1464, part 8 of 14) · `inventory sale assign`, THE COST OF A
// SALE WHOSE CFDI WAS ISSUED OUTSIDE THE SYSTEM
//
// Measured on the parent (the branch of MNE-001-1208): `cfdi post` books the
// revenue of such a sale and nothing could book its cost; the invoice lines
// name no item and an issued invoice is not edited. The acceptance (plan v2 on
// #1464, comment 7654736663, §6, PR 8): a sale of 5 March assigned after sales
// of 20 March re-costs those. By hand, at weighted average:
//
//   · 1 Mar 100 @ 10.00 and 10 Mar 100 @ 13.00; the 50 of 20 Mar cost
//     2,300.00 × 50/200 = 575.00;
//   · the 50 of 5 Mar leave from 100 / 1,000.00: 500.00. The pool is then
//     50 / 500.00, 150 / 1,800.00 on 10 Mar, and the sale of 20 Mar should
//     have cost 600.00: +25.00, Dr 5100 · Cr 1140, dated 20 Mar;
//   · the item ends at 100 / 1,200.00.
//
// The CFDI are ingested and posted through the real door. "Today" is 15 April
// 2026. Synthetic data only.
// ============================================================

const TODAY = '2026-04-15';
const FIXTURE = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf8');
const OWN_RFC = 'XAXX010101000';
const CUSTOMER_RFC = 'SIN060101AB1';

let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
let customerId: string;
let dir: string;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

interface Concept { quantity: string; unit?: string; price?: number }

/** An issued CFDI, PPD at 16 %, ingested with no model. */
async function ingested(concepts: Concept[], date = '2026-03-05') {
  const uuid = uuidv4().toUpperCase();
  const amounts = concepts.map((c) => Number(c.quantity) * (c.price ?? 20));
  const subtotal = amounts.reduce((s, a) => s + a, 0);
  const vat = (subtotal * 0.16).toFixed(2);
  const nodes = concepts.map((c, i) =>
    `<cfdi:Concepto ClaveProdServ="50202306" ClaveUnidad="${c.unit ?? 'H87'}" Descripcion="Refresco ${i + 1}" Cantidad="${c.quantity}" ` +
    `ValorUnitario="${(c.price ?? 20).toFixed(2)}" Importe="${amounts[i].toFixed(2)}" ObjetoImp="02"/>`).join('');
  const xml = FIXTURE
    .replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid)
    .replace('Folio="2001"', `Folio="${uuid.slice(0, 6)}"`)
    .replaceAll('2026-08-20', date)
    .replace(`<cfdi:Emisor Rfc="${CUSTOMER_RFC}"`, `<cfdi:Emisor Rfc="${OWN_RFC}"`)
    .replace(`<cfdi:Receptor Rfc="${OWN_RFC}"`, `<cfdi:Receptor Rfc="${CUSTOMER_RFC}"`)
    .replace('SubTotal="8000.00" Total="9280.00"', `SubTotal="${subtotal.toFixed(2)}" Total="${(subtotal + Number(vat)).toFixed(2)}"`)
    .replace(/<cfdi:Conceptos>[\s\S]*<\/cfdi:Conceptos>/, `<cfdi:Conceptos>${nodes}</cfdi:Conceptos>`)
    .replaceAll('1280.00', vat).replace('Base="8000.00"', `Base="${subtotal.toFixed(2)}"`);
  const file = path.join(dir, `${uuid}.xml`);
  fs.writeFileSync(file, xml);
  const report = await ingestCfdiFiles({
    ctx, reviewer, files: [file], session: null, capture: { drafts: [] },
    thresholds: { autoPost: false, minConfidence: 0.95, maxAmount: 10000 },
  });
  const { rows } = await query<{ id: string }>(
    `SELECT p.id FROM pre_registrations p JOIN xml_documents x ON x.id = p.xml_document_id WHERE p.entity_id = $1 AND x.cfdi_uuid = $2`,
    [f.entityId, uuid]
  );
  expect(rows, report.results[0].detail).toHaveLength(1);
  return { uuid, preRegistrationId: rows[0].id, subtotal, vat: Number(vat) };
}

/** The same CFDI, posted with `cfdi post`: an invoice of the entity with no item on its lines. */
async function outside(concepts: Concept[], date?: string) {
  const { uuid } = await ingested(concepts, date);
  const posted = await new PreRegistrationService().postIssuedCfdiByHand({ entityId: f.entityId, cfdiUuid: uuid, userId: f.userId, anotherSaleReason: 'stamped outside the system' });
  return { uuid, id: posted.invoice.id, number: posted.invoice.number };
}

const assign = (invoiceId: string, itemCode: string, over: Partial<Parameters<typeof assignSaleLine>[1]> = {}) =>
  assignSaleLine(scope(), { invoiceId, line: 1, itemCode, unit: 'H87', userId: f.userId, ...over });

const item = async (code: string) => (await createInventoryItem(scope(), { code, name: `Mercancía ${code}`, userId: f.userId })).id;
const receive = (id: string, date: string, quantity: string, value: string) =>
  recordInventoryMovements(scope(), f.userId, [{ itemId: id, kind: 'receipt', date, quantity, value }]);

/** A sale invoiced in this system, whose cost posts at issue. */
async function sell(itemId: string, quantity: string, date: string) {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: '2026-05-20', currency_code: 'MXN', created_by: f.userId,
    lines: [{ revenue_account_id: f.cuentas['4100'], item_id: itemId, quantity, unit_price: '20.00', tax_rate: '16' }],
  });
  return { draft, issued: await issueInvoice(draft.id, f.userId, { entityId: f.entityId }) };
}

const cache = async (id: string) => {
  const { q, v } = (await query<{ q: string; v: string }>(
    `SELECT current_quantity::numeric(19,4)::text AS q, current_value::numeric(19,2)::text AS v FROM inventory_items WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId]
  )).rows[0];
  return `${q} / ${v}`;
};

const movements = async (id: string) =>
  (await query<{ row: string; source: string | null; entry: string | null }>(
    `SELECT kind || ' ' || movement_date || ' ' || quantity::numeric(19,4) || ' ' || value::numeric(19,2) AS row,
            source_type AS source, journal_entry_id::text AS entry
       FROM inventory_movements WHERE item_id = $1 AND entity_id = $2 ORDER BY seq`,
    [id, f.entityId]
  )).rows;

const entryLines = async (entryId: string) =>
  (await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id WHERE l.journal_entry_id = $1 ORDER BY a.code, l.line_number`,
    [entryId]
  )).rows.map((r) => r.line);

/** Everything a refusal must leave as it was. */
const written = async () =>
  (await query<Record<string, number>>(
    `SELECT (SELECT count(*) FROM journal_entries WHERE entity_id = $1)::int AS entries,
            (SELECT count(*) FROM inventory_movements WHERE entity_id = $1)::int AS movements,
            (SELECT count(*) FROM audit_log WHERE legal_entity_id = $1)::int AS audit,
            (SELECT count(*) FROM ai_drafts WHERE entity_id = $1)::int AS drafts`,
    [f.entityId]
  )).rows[0];

async function refusal(p: Promise<unknown>): Promise<{ key?: string; en: string; es: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { messageKey?: { key: string }; localized?: (l: 'en' | 'es') => string; message: string };
    return { key: err.messageKey?.key, en: err.localized?.('en') ?? err.message, es: err.localized?.('es') ?? err.message };
  }
  throw new Error('expected a refusal');
}

/** The refusal, and the proof that nothing was written. */
async function refused(act: () => Promise<unknown>) {
  const before = await written();
  const r = await refusal(act());
  expect(await written()).toEqual(before);
  return r;
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(new Date(`${TODAY}T18:00:00Z`));
  f = await crearInquilino('MNE-001-1209 sale assign');
  ctx = {
    entityId: f.entityId, entityName: 'Sale assign', tenantId: f.tenantId, currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: OWN_RFC,
  };
  reviewer = { userId: f.userId, email: (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email };
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies(scope());
  await resolvePolicy(scope(), 'lleva_inventarios', 'perpetuos', reviewer.email);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-1209-'));
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'C-1209', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4)`,
    [customerId, f.entityId, CUSTOMER_RFC, f.userId]
  );
}, 240_000);

afterAll(async () => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the acceptance: a sale of 5 March assigned after the sales of 20 March', () => {
  let id = '';
  let sale = { uuid: '', id: '', number: '' };

  it('posts its cost dated 5 March and re-costs the sale of 20 March by 25.00', async () => {
    id = await item('A-1');
    await receive(id, '2026-03-01', '100', '1000.00');
    await receive(id, '2026-03-10', '100', '1300.00');
    expect((await sell(id, '50', '2026-03-20')).issued.inventory?.costEntry?.amount).toBe('575.00');
    sale = await outside([{ quantity: '50' }]);
    expect(await cache(id)).toBe('150.0000 / 1725.00');

    const done = await assign(sale.id, 'A-1');
    expect(done).toMatchObject({ invoice: sale.number, line: 1, item: 'A-1', quantity: '50.0000', unit: 'H87', date: '2026-03-05', unassigned: '0' });
    expect(done.costEntry).toMatchObject({ date: '2026-03-05', amount: '500.00' });
    expect(await entryLines(done.costEntry!.id)).toEqual(['1140 0.00/500.00', '5100 500.00/0.00']);
    expect(done.entries).toHaveLength(1);
    expect(done.entries[0]).toMatchObject({ date: '2026-03-20', amount: '25.00' });
    expect(await entryLines(done.entries[0].id)).toEqual(['1140 0.00/25.00', '5100 25.00/0.00']);
    expect(done.drafts).toEqual([]);

    const rows = await movements(id);
    expect(rows.slice(3).map((r) => r.row)).toEqual(['sale 2026-03-05 -50.0000 -500.00', 'recost 2026-03-20 0.0000 -25.00']);
    expect(rows[3]).toMatchObject({ source: 'invoice_line', entry: done.costEntry!.id });
    expect(await cache(id)).toBe('100.0000 / 1200.00');
  });

  it('the assignment is on the audit log with what the person stated', async () => {
    const { rows } = await query<{ v: Record<string, string>; user_id: string }>(
      `SELECT new_values AS v, user_id FROM audit_log WHERE legal_entity_id = $1 AND reason = $2`,
      [f.entityId, `inventory sale assign: ${sale.number} line 1`]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe(f.userId);
    expect(rows[0].v).toMatchObject({ item: 'A-1', quantity: '50.0000', unit: 'H87', cost: '500.00', cfdi_quantity: '50' });
  });

  it('assigning the same line again posts nothing and says what it already has, even with another item', async () => {
    await item('A-2');
    for (const code of ['A-1', 'A-2']) {
      const r = await refused(() => assign(sale.id, code));
      expect(r.key).toBe('inventory.assign.already');
      expect(r.en).toContain('50 units of A-1 on 2026-03-05');
      expect(r.es).toContain('ya se asignó');
    }
  });

  it('two people assigning the same line at once: one posts and the other is told', async () => {
    const other = await outside([{ quantity: '1' }], '2026-03-06');
    const both = await Promise.allSettled([assign(other.id, 'A-1'), assign(other.id, 'A-1')]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = both.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((lost.reason as { messageKey: { key: string } }).messageKey.key).toBe('inventory.assign.already');
    const { rowCount } = await query(
      `SELECT 1 FROM inventory_movements m JOIN invoice_lines l ON l.id = m.source_id WHERE l.invoice_id = $1 AND m.kind = 'sale' AND m.entity_id = $2`,
      [other.id, f.entityId]
    );
    expect(rowCount).toBe(1);
  });
});

describe('what the person states is bounded by the line of the CFDI', () => {
  let id = '';
  let sale = { uuid: '', id: '', number: '' };
  beforeAll(async () => {
    id = await item('B-1');
    await receive(id, '2026-03-01', '100', '1000.00');
    sale = await outside([{ quantity: '12.5' }, { quantity: '5', unit: 'XBX' }, { quantity: '30' }]);
  });

  it('more units than the line sold are refused, naming the line and its quantity', async () => {
    const r = await refused(() => assign(sale.id, 'B-1', { quantity: '12.5001' }));
    expect(r.key).toBe('inventory.assign.exceeds');
    expect(r.en).toContain(`Line 1 of ${sale.number} sold 12.5 H87`);
  });

  it('another unit than the CFDI sells is refused, naming both', async () => {
    const r = await refused(() => assign(sale.id, 'B-1', { line: 2, quantity: '5' }));
    expect(r.key).toBe('inventory.assign.other_unit');
    expect(r.en).toContain('5 XBX');
    expect(r.en).toContain('--unit says H87');
  });

  it('a quantity that is not one, a line the invoice does not have and an unknown item are refused', async () => {
    for (const quantity of ['0', '-1', 'doce', '1.00001']) {
      expect((await refused(() => assign(sale.id, 'B-1', { quantity }))).key).toBe('inventory.assign.quantity_invalid');
    }
    expect((await refused(() => assign(sale.id, 'B-1', { line: 9 }))).en).toContain('line 9');
    expect((await refused(() => assign(sale.id, 'NOPE'))).key).toBe('inventory.item.not_found');
  });

  it('fewer units than the line sold are taken, and the rest is named', async () => {
    const done = await assign(sale.id, 'B-1', { line: 3, quantity: '24', unit: ' h87 ' });
    expect(done).toMatchObject({ quantity: '24.0000', unassigned: '6' });
    expect(done.costEntry?.amount).toBe('240.00');
    expect(await cache(id)).toBe('76.0000 / 760.00');
  });
});

describe('which sales are assigned', () => {
  it('an invoice issued here is refused: its cost came with `invoice issue`', async () => {
    const id = await item('C-1');
    await receive(id, '2026-03-01', '100', '1000.00');
    const { draft } = await sell(id, '10', '2026-03-12');
    const r = await refused(() => assign(draft.id, 'C-1'));
    expect(r.key).toBe('inventory.assign.not_from_cfdi');
    expect(r.en).toContain('invoice issue');
  });

  it('a draft that posted two concepts on one line is refused; one line per concept is assigned', async () => {
    const id = await item('C-2');
    await receive(id, '2026-03-01', '100', '1000.00');
    const approved = async (split: boolean) => {
      const cfdi = await ingested([{ quantity: '10' }, { quantity: '5' }]);
      const total = cfdi.subtotal + cfdi.vat;
      const draft = await createDraft(scope(), {
        payload: {
          entry_date: '2026-03-05', description: 'Venta de refresco', reference: cfdi.uuid.slice(0, 8),
          lines: [
            { account_code: '1120', debit: total },
            ...(split ? [{ account_code: '4100', credit: 200 }, { account_code: '4100', credit: 100 }] : [{ account_code: '4100', credit: 300 }]),
            { account_code: '2125', credit: cfdi.vat },
          ],
        },
        confidence: 0.9, reasoning: 'Issued sale', model: 'test', preRegistrationId: cfdi.preRegistrationId,
      });
      const stored = await getDraft(ctx, draft.id);
      await approveDraft(ctx, draft.id, reviewer, undefined, canonicalDraftHash(stored!.payload, stored!.origin));
      return (await query<{ id: string }>('SELECT id FROM invoices WHERE entity_id = $1 AND cfdi_uuid = $2', [f.entityId, cfdi.uuid])).rows[0].id;
    };
    const lumped = await approved(false);
    expect((await refused(() => assign(lumped, 'C-2'))).key).toBe('inventory.assign.lines_not_concepts');
    const split = await approved(true);
    expect((await assign(split, 'C-2', { line: 2 })).costEntry?.amount).toBe('50.00');
  });

  it('a sale whose CFDI is cancelled is refused before its invoice is voided and after', async () => {
    await item('C-3');
    const sale = await outside([{ quantity: '5' }]);
    await markInvoiceCfdiCancelled(f.entityId, sale.uuid);
    expect((await refused(() => assign(sale.id, 'C-3'))).key).toBe('inventory.assign.not_standing');
    await voidInvoice(sale.id, f.userId, { entityId: f.entityId, reason: 'CFDI cancelado' });
    expect((await refused(() => assign(sale.id, 'C-3'))).key).toBe('inventory.assign.not_standing');
  });

  it('another entity\'s invoice is not found', async () => {
    const sale = await outside([{ quantity: '5' }]);
    await expect(assignSaleLine({ tenantId: f.tenantId, entityId: uuidv4() }, { invoiceId: sale.id, line: 1, itemCode: 'C-3', unit: 'H87', userId: f.userId }))
      .rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('the assignment and its entry, together or not at all', () => {
  it.each(['soft_close', 'hard_close'])('a sale of a period in %s is refused, naming it, with a cost or without one', async (status) => {
    const costed = await item(`D-${status}`);
    await receive(costed, '2026-03-01', '100', '1000.00');
    await item(`D0-${status}`);
    const sale = await outside([{ quantity: '5' }]);
    const march = (to: string) => query('UPDATE fiscal_periods SET status = $3 WHERE id = $1 AND entity_id = $2', [f.periodos[3], f.entityId, to]);
    await march(status);
    try {
      for (const code of [`D-${status}`, `D0-${status}`]) {
        const r = await refused(() => assign(sale.id, code));
        expect(r.key).toBe('inventory.assign.period_not_open');
        expect(r.en).toContain(`2026-03-01 – 2026-03-31, ${status}`);
      }
    } finally {
      await march('open');
    }
  });

  it('when the entry cannot post, no movement is written', async () => {
    const id = await item('D-1');
    await receive(id, '2026-03-01', '100', '1000.00');
    const sale = await outside([{ quantity: '5' }]);
    const cogs = (active: boolean) => query('UPDATE accounts SET is_active = $3 WHERE id = $1 AND entity_id = $2', [f.cuentas['5100'], f.entityId, active]);
    await cogs(false);
    try {
      await refused(() => assign(sale.id, 'D-1'));
    } finally {
      await cogs(true);
    }
    expect(await cache(id)).toBe('100.0000 / 1000.00');
    expect((await assign(sale.id, 'D-1')).costEntry?.amount).toBe('50.00');
  });

  it('a dry run says the cost and writes nothing', async () => {
    const id = await item('D-2');
    await receive(id, '2026-03-01', '100', '1000.00');
    const sale = await outside([{ quantity: '5' }]);
    const before = await written();
    expect(await assign(sale.id, 'D-2', { dryRun: true })).toMatchObject({ dryRun: true, costEntry: { amount: '50.00' } });
    expect(await written()).toEqual(before);
  });

  it('an item that never had a cost leaves at 0.00 with no entry, and the purchase that covers it posts the cost', async () => {
    const id = await item('D-3');
    const sale = await outside([{ quantity: '5' }]);
    const done = await assign(sale.id, 'D-3');
    expect(done).toMatchObject({ costEntry: null, lines: [{ uncosted: true, uncovered: '5.0000', cost: '0.00' }] });
    expect((await receive(id, '2026-03-25', '10', '400.00')).entries[0].amount).toBe('200.00');
    expect(await cache(id)).toBe('5.0000 / 200.00');
  });
});

describe('the cost goes back by the doors of part 7', () => {
  it('the void of an invoice with two lines assigned, once its CFDI is cancelled, mirrors both cost entries', async () => {
    const id = await item('E-1');
    await receive(id, '2026-03-01', '100', '1000.00');
    const sale = await outside([{ quantity: '10' }, { quantity: '5' }]);
    const first = await assign(sale.id, 'E-1');
    await assign(sale.id, 'E-1', { line: 2 });
    expect(await cache(id)).toBe('85.0000 / 850.00');

    const alone = await refusal(reverseJournalEntry(first.costEntry!.id, f.userId, { reason: 'a mano' }));
    expect(alone.en).toContain('mnemosine invoice void');
    const inForce = await refused(() => voidInvoice(sale.id, f.userId, { entityId: f.entityId, reason: 'CFDI vigente' }));
    expect(inForce.key).toBe('error.RESOURCE_ALREADY_EXISTS.invoice.void_cfdi_in_force');

    await markInvoiceCfdiCancelled(f.entityId, sale.uuid);
    const voided = await voidInvoice(sale.id, f.userId, { entityId: f.entityId, reason: 'CFDI cancelado' });
    expect(voided.inventory?.costReversals.map((r) => r.amount).sort()).toEqual(['100.00', '50.00']);
    expect(await cache(id)).toBe('100.0000 / 1000.00');
  });

  it('a credit note brings back units of an assigned line, and no more than were assigned', async () => {
    const id = await item('E-2');
    await receive(id, '2026-03-01', '100', '1000.00');
    const sale = await outside([{ quantity: '10' }]);
    const note = (quantity: string) => createCreditNote({
      entity_id: f.entityId, invoice_id: sale.id, type: 'devolucion', credit_date: '2026-04-01', subtotal: '80.00', returns: [{ line: 1, quantity }],
    }, f.userId);
    expect((await refusal(note('4'))).key).toBe('inventory.return.no_sale');
    await assign(sale.id, 'E-2', { quantity: '8' });
    expect((await refusal(note('9'))).key).toBe('inventory.return.exceeds');
    const issued = await issueCreditNote(f.entityId, (await note('4')).id, f.userId);
    expect(issued.inventory?.costEntry?.amount).toBe('40.00');
    expect(await cache(id)).toBe('96.0000 / 960.00');
  });
});

describe('the leaf', () => {
  const same = (text: string) => text;
  const cli = async (argv: string[], confirm?: (q: string) => Promise<boolean>) => {
    const program = new Command('mnemosine').exitOverride();
    const seen = { out: '', exitCode: undefined as number | undefined, errors: [] as string[] };
    registerInventoryCommand(program, {
      palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same } as never,
      shutdown: (code: number) => { seen.exitCode = code; },
      reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
      confirm,
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await program.parseAsync(['node', 'mnemosine', 'inventory', 'sale', 'assign', ...argv, '--entity', f.entityId, '--tenant', f.tenantId, '--user', reviewer.email]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    return seen;
  };

  it('asks with the cost it would post, writes nothing on a no, and answers in JSON', async () => {
    const id = await item('CLI-1');
    await receive(id, '2026-03-01', '100', '1000.00');
    const sale = await outside([{ quantity: '5' }]);
    const args = ['--invoice', sale.number, '--line', '1', '--item', 'CLI-1', '--unit', 'H87'];
    const before = await written();

    expect((await cli([...args.slice(0, 3), 'x', ...args.slice(4)])).exitCode).toBe(2);
    let asked = '';
    const no = await cli(args, async (q) => { asked = q; return false; });
    expect(asked).toContain('50.00');
    expect(no.exitCode).not.toBe(0);
    const rehearsed = await cli([...args, '--dry-run', '--json']);
    expect(rehearsed.errors).toEqual([]);
    expect((JSON.parse(rehearsed.out) as { rows: unknown[] }).rows).toMatchObject([{ cost: '50.00', dry_run: true }]);
    expect(await written()).toEqual(before);

    const done = await cli([...args, '--quantity', '4', '--yes', '--json']);
    expect(done.errors).toEqual([]);
    expect((JSON.parse(done.out) as { rows: unknown[] }).rows).toMatchObject([{
      invoice: sale.number, line: 1, item: 'CLI-1', quantity: '4.0000', unit: 'H87', date: '2026-03-05', cost: '40.00', unassigned: '1',
      uncosted: false, cost_entry: { date: '2026-03-05', amount: '40.00' }, inventory_recost: { entries: [], drafts: [] }, dry_run: false,
    }]);
    const again = await cli([...args, '--yes']);
    expect(again.exitCode).not.toBe(0);
    expect(again.errors.join()).toContain('CLI-1');
  }, 60_000);
});

describe('the acceptance under first-in first-out', () => {
  it('the sale of 5 March takes the first layer, and that of 20 March is re-costed onto the second', async () => {
    // Last in the file: the answer stays, and every item created after it is FIFO.
    await resolvePolicy(scope(), 'inventory_cost_formula', 'fifo', reviewer.email);
    const id = await item('F-1');
    await receive(id, '2026-03-01', '100', '1000.00');
    await receive(id, '2026-03-02', '100', '1200.00');
    expect((await sell(id, '100', '2026-03-20')).issued.inventory?.costEntry?.amount).toBe('1000.00');
    const done = await assign((await outside([{ quantity: '50' }])).id, 'F-1');
    expect(done.costEntry?.amount).toBe('500.00');
    // 50 @ 10.00 + 50 @ 12.00 = 1,100.00.
    expect(done.entries.map((e) => `${e.date} ${e.amount}`)).toEqual(['2026-03-20 100.00']);
    expect(await cache(id)).toBe('50.0000 / 600.00');
  });
});
