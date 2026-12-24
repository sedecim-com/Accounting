import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase, withTransaction } from '../../src/database/connection.js';
import { drainAttestations, reverseJournalEntry, voidJournalEntry, voidJournalEntryInTx } from '../../src/services/accounting/posting.js';
import { getPeriodCloseStatus } from '../../src/services/accounting/period-close.js';
import { arReconcile } from '../../src/services/ar/ar-controls.js';
import { applyCreditNote, createCreditNote, issueCreditNote, voidCreditNote } from '../../src/services/ar/credit-note-service.js';
import { createInvoice, issueInvoice, voidInvoice } from '../../src/services/ar/invoice-service.js';
import { createInventoryItem } from '../../src/services/inventory/item-service.js';
import { recordInventoryMovements } from '../../src/services/inventory/movement-writer.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { registerCreditNoteCommand } from '../../src/cli/credit-note-command.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1220 (#1695) · `credit-note void` UNDOES AN ISSUED NOTE WHOLE
//
// Observed before it: a note of 116.00 is issued and its entry reversed with
// `entry reverse`; the note stays `issued`, `ar reconcile` gives a difference
// of 116.00 and `ar-subledger-delta` blocks the close. Each story sells 10
// units at 20.00 (200.00 + 32.00) that cost 10.00 each, and the note returns 5
// of them: 100.00 + 16.00 = 116.00, cost 50.00. Every story leaves nothing
// applied and the entity balanced, so the next one starts at 0.00.
//
// "Today" is 15 April 2026. Synthetic data only.
// ============================================================

const TODAY = '2026-04-15';
const REASON = 'La nota era de otro cliente';
let f: Fixture;
let email: string;
let customerId: string;
let itemId: string;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

const one = async <T extends Record<string, unknown>>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows[0];
const entryCount = async () => Number((await one<{ n: string }>('SELECT count(*) AS n FROM journal_entries WHERE entity_id = $1', [f.entityId])).n);
const statusOf = async (id: string) => (await one<{ status: string }>('SELECT status FROM credit_notes WHERE id = $1 AND entity_id = $2', [id, f.entityId])).status;
const entryOf = async (id: string) => (await one<{ e: string }>('SELECT journal_entry_id::text AS e FROM credit_notes WHERE id = $1 AND entity_id = $2', [id, f.entityId])).e;
const units = async () => {
  const r = await one<{ q: string; v: string }>(
    'SELECT current_quantity::numeric(19,0)::text AS q, current_value::numeric(19,2)::text AS v FROM inventory_items WHERE id = $1 AND entity_id = $2', [itemId, f.entityId]
  );
  return `${r.q} / ${r.v}`;
};
/** Credit less debit of an account. */
const balance = async (code: string) => (await one<{ b: string }>(
  `SELECT COALESCE(sum(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0)::numeric(19,2)::text AS b
     FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id AND a.code = $2
     JOIN journal_entries e ON e.id = l.journal_entry_id AND e.entity_id = $1 AND e.status = 'posted'`,
  [f.entityId, code]
)).b;
const delta = async (asOf?: string) => (await arReconcile(f.entityId, asOf ? { asOf } : {})).delta;

async function sell() {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: '2026-03-10', due_date: '2026-05-20', currency_code: 'MXN', created_by: f.userId,
    cfdi_metodo_pago: 'PUE',
    lines: [{ revenue_account_id: f.cuentas['4100'], item_id: itemId, quantity: '10', unit_price: '20.00', tax_rate: '16' }],
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
  return draft;
}

/** A note of 116.00 on `invoiceId` dated 20 March that returns 5 units; `issue: false` leaves it a draft. */
async function giveBack(invoiceId: string, over: { issue?: boolean; cfdi?: string } = {}) {
  const note = await createCreditNote({
    entity_id: f.entityId, invoice_id: invoiceId, type: 'devolucion', credit_date: '2026-03-20', subtotal: '100.00',
    returns: [{ line: 1, quantity: '5' }], cfdi_uuid: over.cfdi ?? null,
  }, f.userId);
  if (over.issue !== false) await issueCreditNote(f.entityId, note.id, f.userId);
  return note;
}

const annul = (id: string, over: { date?: string; dryRun?: boolean; reason?: string } = {}) =>
  voidCreditNote(f.entityId, id, { reason: over.reason ?? REASON, date: over.date }, f.userId, { dryRun: over.dryRun });

async function refusal(p: Promise<unknown>): Promise<{ key?: string; en: string; es: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { messageKey?: { key: string }; localized?: (l: 'en' | 'es') => string; message: string };
    return { key: err.messageKey?.key, en: err.localized?.('en') ?? err.message, es: err.localized?.('es') ?? err.message };
  }
  throw new Error('expected a refusal');
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(new Date(`${TODAY}T18:00:00Z`));
  f = await crearInquilino('MNE-001-1220 credit note void');
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies(scope());
  email = (await one<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).email;
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'C-1220', 'Tiendas del Centro SA', 'TCE060101AB1', 'rfc', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  await resolvePolicy(scope(), 'lleva_inventarios', 'perpetuos', email);
  itemId = (await createInventoryItem(scope(), { code: 'CUP', name: 'Taza', userId: f.userId })).id;
  await recordInventoryMovements(scope(), f.userId, [{ itemId, kind: 'receipt', date: '2026-03-01', quantity: '1000', value: '10000.00' }]);
}, 240_000);

afterAll(async () => {
  vi.useRealTimers();
  await drainAttestations(3000);
  await closeDatabase();
});

describe('an issued note with nothing applied', () => {
  it('is voided whole: its entry, its IVA, its units and its status; ar reconcile gives 0.00, at the end of March too', async () => {
    const invoice = await sell();
    const before = { units: await units(), iva: await balance('2120') };
    const note = await giveBack(invoice.id);
    expect(await delta()).toBe('0.00');
    const march = await arReconcile(f.entityId, { asOf: '2026-03-31' });
    expect(march).toMatchObject({ unapplied_credit_notes: '116.00', delta: '0.00' });

    const done = await annul(note.id);
    expect(done).toMatchObject({ creditNoteNumber: note.credit_note_number, mirror: { date: TODAY, posted: true }, dryRun: false });
    expect(done.followUps).toMatchObject([{ date: TODAY, amount: '50.00' }]);
    expect(await statusOf(note.id)).toBe('void');
    expect({ units: await units(), iva: await balance('2120') }).toEqual(before);
    expect(await arReconcile(f.entityId)).toMatchObject({ unapplied_credit_notes: '0.00', delta: '0.00' });
    // March closed with the note standing: it was voided in April, so March reads as it did.
    expect(await arReconcile(f.entityId, { asOf: '2026-03-31' })).toEqual(march);
    const box = (await getPeriodCloseStatus(f.periodos[4], f.entityId)).checklist.find((c) => c.codigo === 'ar-subledger-delta');
    expect(box?.is_complete).toBe(true);

    expect(await one(
      `SELECT action, reason, old_values->>'status' AS was, new_values->>'status' AS now
         FROM audit_log WHERE entity_type = 'credit_notes' AND entity_id = $1 AND action = 'void'`, [note.id]
    )).toEqual({ action: 'void', reason: REASON, was: 'issued', now: 'void' });

    // A second void writes nothing, and the invoice, whose units are out again, can be voided.
    const count = await entryCount();
    expect((await refusal(annul(note.id))).key).toBe('credit_note.void.already_void');
    expect(await entryCount()).toBe(count);
    expect((await voidInvoice(invoice.id, f.userId, { entityId: f.entityId, reason: REASON })).inventory?.costReversals).toMatchObject([{ amount: '100.00' }]);
    expect(await delta()).toBe('0.00');
  }, 60_000);

  it('the dry run posts nothing; a date moves the mirror, never before the note nor after today; a reason is required', async () => {
    const invoice = await sell();
    // The notes other stories voided in April still stood in March.
    const stood = async (asOf: string) => {
      const r = await arReconcile(f.entityId, { asOf });
      expect(r.delta).toBe('0.00');
      return Number(r.unapplied_credit_notes);
    };
    const others = await stood('2026-03-31');
    const note = await giveBack(invoice.id);
    const count = await entryCount();
    expect(await annul(note.id, { dryRun: true })).toMatchObject({ mirror: { date: TODAY, posted: true }, dryRun: true });
    for (const date of ['2026-03-19', '2026-04-16']) expect((await refusal(annul(note.id, { date }))).key).toBe('credit_note.void.date');
    expect((await refusal(annul(note.id, { reason: '  ' }))).key).toBe('error.VALIDATION_ERROR.schema.void_reason_required');
    expect(await entryCount()).toBe(count);
    expect(await statusOf(note.id)).toBe('issued');

    expect((await annul(note.id, { date: '2026-03-31' })).mirror?.date).toBe('2026-03-31');
    expect(await stood('2026-03-31')).toBe(others);
    expect(await stood('2026-03-30')).toBe(others + 116);
  });

  it('a draft goes to void with nothing posted, and its units are free for another note', async () => {
    const invoice = await sell();
    const draft = await giveBack(invoice.id, { issue: false });
    const count = await entryCount();
    expect(await annul(draft.id)).toMatchObject({ mirror: null, followUps: [] });
    expect(await statusOf(draft.id)).toBe('void');
    expect(await entryCount()).toBe(count);
  });

  it('of another entity, is not found', async () => {
    await expect(voidCreditNote(uuidv4(), (await giveBack((await sell()).id, { issue: false })).id, { reason: REASON }, f.userId))
      .rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
  });
});

describe('what the void refuses', () => {
  it('a note applied to an invoice: the refusal names the invoice and its amount, and nothing is written', async () => {
    const invoice = await sell();
    const note = await giveBack(invoice.id);
    await applyCreditNote(f.entityId, note.id, [{ invoiceId: invoice.id, amount: '40.00' }], f.userId);
    const count = await entryCount();
    const r = await refusal(annul(note.id));
    expect(r.key).toBe('credit_note.void.applied');
    expect(r.en).toContain(`is applied to ${invoice.invoice_number} (40.00)`);
    expect(r.es).toContain(`está aplicada a ${invoice.invoice_number} (40.00)`);
    expect(await entryCount()).toBe(count);
    expect(await statusOf(note.id)).toBe('issued');
    expect(await delta()).toBe('0.00');
  });

  it('a stamped note until its CFDI is recorded cancelled: the CFDI is cancelled apart, before the SAT', async () => {
    const uuid = uuidv4();
    const note = await giveBack((await sell()).id, { cfdi: uuid.toUpperCase() });
    const r = await refusal(annul(note.id));
    expect(r.key).toBe('credit_note.void.cfdi_in_force');
    expect(r.en).toContain('cfdi status sync');
    await query(
      `INSERT INTO xml_documents (entity_id, document_type, cfdi_uuid, cfdi_version, cfdi_fecha, emisor_rfc, receptor_rfc,
         subtotal, total, xml_content, xml_hash, import_source, sat_validation_status)
       VALUES ($1, 'cfdi_egreso', $2, '4.0', '2026-03-20', 'EKU9003173C9', 'TCE060101AB1', 100, 116, '<x/>', $3, 'manual_upload', 'cancelled')`,
      [f.entityId, uuid, uuid.replaceAll('-', '')]
    );
    expect((await annul(note.id)).mirror?.posted).toBe(true);
    expect(await delta()).toBe('0.00');
  });
});

describe('the entry of a note', () => {
  it('is not reversed nor voided alone, nor is the cost of its units: each refusal names `credit-note void`', async () => {
    const note = await giveBack((await sell()).id);
    const count = await entryCount();
    const cost = (await one<{ id: string }>(
      `SELECT id FROM journal_entries WHERE entity_id = $1 AND source_id = $2 AND source_type = 'credit_note_cost'`, [f.entityId, note.id])).id;
    for (const id of [await entryOf(note.id), cost]) {
      for (const act of [() => reverseJournalEntry(id, f.userId), () => voidJournalEntry(id, f.userId, REASON)]) {
        const r = await refusal(act());
        expect(r.key).toBe('error.DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR');
        expect(r.en).toContain('mnemosine credit-note void');
      }
    }
    expect(await entryCount()).toBe(count);
    await annul(note.id);
  });

  it('already reversed before this door existed: 116.00 off until the note is voided, against the mirror that stands', async () => {
    const note = await giveBack((await sell()).id);
    // What `entry reverse` did to a note's entry before MNE-001-1220.
    const byHand = await withTransaction(async (client) =>
      (await voidJournalEntryInTx(client, await entryOf(note.id), f.userId, REASON, '2026-04-02')).reversal!);
    expect(await delta()).toBe('116.00');
    const state = { count: await entryCount(), units: await units() };

    expect(await annul(note.id)).toMatchObject({ mirror: { entryNumber: byHand.entry_number, date: '2026-04-02', posted: false }, followUps: [] });
    expect({ count: await entryCount(), units: await units() }).toEqual(state);
    expect(await statusOf(note.id)).toBe('void');
    expect(await delta()).toBe('0.00');
    expect(await delta('2026-03-31')).toBe('0.00');
  });
});

describe('the leaf', () => {
  const same = (text: string) => text;
  const cli = async (...argv: string[]) => {
    const seen = { out: '', exitCode: undefined as number | undefined, errors: [] as string[] };
    const program = new Command('mnemosine').exitOverride();
    registerCreditNoteCommand(program, {
      palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same } as never,
      shutdown: (code: number) => { seen.exitCode = code; },
      reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await program.parseAsync(['node', 'mnemosine', 'credit-note', ...argv, '--entity', f.entityId, '--tenant', f.tenantId, '--user', email]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    return seen;
  };

  it('asks for a reason, rehearses, voids and answers in JSON', async () => {
    const { credit_note_number: number, id } = await giveBack((await sell()).id);
    expect((await cli('void', number, '--yes')).exitCode).toBe(2);
    const dry = await cli('void', number, '--reason', REASON, '--dry-run');
    expect(dry).toMatchObject({ errors: [], exitCode: 0 });
    expect(dry.out).toContain(`Would void ${number} · mirror `);
    expect(await statusOf(id)).toBe('issued');

    const done = await cli('void', number, '--reason', REASON, '--yes', '--json');
    expect(done).toMatchObject({ errors: [], exitCode: 0 });
    expect((JSON.parse(done.out) as { rows: unknown[] }).rows).toMatchObject([{
      credit_note_number: number, status: 'void', mirror_date: TODAY, mirror_posted: true, also_posted: [{ date: TODAY, amount: '50.00' }], dry_run: false,
    }]);
    expect((await cli('void', number, '--reason', REASON, '--yes')).exitCode).toBe(6);
  });
});
