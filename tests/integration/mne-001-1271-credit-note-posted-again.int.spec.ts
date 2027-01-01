import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { registerBillCommand } from '../../src/cli/bill-command.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { reverseAloneAsBefore952 } from './helpers/legacy-entry.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { apReconcile } from '../../src/services/ap/ap-controls.js';
import { unapplyReceivedCreditNote } from '../../src/services/ap/vendor-credit-unapply.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { postUndoneCreditNote } from '../../src/services/xml-ingestion/received-credit-note-posting.js';

// ============================================================
// MNE-001-1271 (#1690) · A RECEIVED CREDIT NOTE THAT WAS UNDONE IS POSTED
// AGAIN, ONCE, WHEN A PERSON ASKS.
//
// Hand figures: the PPD bill of 1,160.00 (1,000.00 + 160.00 parked in 1135)
// and the note of 116.00 (100.00 + 16.00) dated 2026-09-10. Posted: 1,044.00
// owed. Undone on 2026-09-30 with `vendor-credit unapply`: 1,160.00. Asked
// for again with `bill inbox run <id> --reason`: 1,044.00, with a new entry
// dated 2026-09-30, the day of the undo, so on no day does the note lower the
// bill twice. Asked for once more: nothing. Every party is synthetic.
// ============================================================

type Row = Record<string, unknown>;
interface Bill { id: string; uuid: string; number: string }
interface Note { uuid: string; preId: string; pre: Row }
const cfdi = (...file: string[]) => fs.readFileSync(path.join(__dirname, '..', ...file), 'utf8');
const BILL = cfdi('fixtures', 'cfdi', 'factura-consultoria-2001.xml')
  .replaceAll('8000.00', '1000.00').replaceAll('9280.00', '1160.00').replaceAll('1280.00', '160.00');
const NOTE = cfdi('golden', 'cfdi', 'nota-credito-ppd.xml');
const RELATED = '<cfdi:CfdiRelacionado UUID="22B2B2B2-0002-4B02-8B02-B2B2B2B2B002"/>';
const VENDOR_RFC = 'SIN060101AB1';
const AGAIN = 'It was undone by mistake';
const svc = new PreRegistrationService();
let f: Fixture;
let email: string;
let vendorId: string;

const rows = async <T extends Row = Row>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;
const upload = (xml: string) => svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
const post = (pre: Row) => svc.processToAccounting(pre, f.userId);

/** A bill of 1,160.00 under a fresh UUID, posted from the inbox. */
async function bill(): Promise<Bill> {
  const uuid = uuidv4().toUpperCase();
  const up = await upload(BILL.replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid).replace('Folio="2001"', `Folio="${uuid.slice(0, 8)}"`));
  const posted = (await post(up.preRegistration)).bill as { id: string; bill_number: string };
  return { id: posted.id, uuid, number: posted.bill_number };
}

/** A note of `total` = `subtotal` + `vat` that names every bill given, dated 2026-09-10 and posted. */
async function noteOn(bills: Bill[], [total, subtotal, vat] = ['116.00', '100.00', '16.00']): Promise<Note> {
  const uuid = uuidv4().toUpperCase();
  const related = bills.map((b) => `<cfdi:CfdiRelacionado UUID="${b.uuid}"/>`).join('');
  const up = await upload(NOTE.replace('55E5E5E5-0005-4E05-8E05-E5E5E5E5E005', uuid).replace(RELATED, related)
    .replaceAll('2320.00', total).replaceAll('2000.00', subtotal).replaceAll('"320.00"', `"${vat}"`)
    .replace('CON850101AB3', VENDOR_RFC).replace('Folio="501"', `Folio="${uuid.slice(0, 8)}"`).replaceAll('2026-08-20', '2026-09-10'));
  await post(up.preRegistration);
  return { uuid, preId: String(up.preRegistration.id), pre: up.preRegistration as Row };
}

const undo = (note: Note, b: Bill, date = '2026-09-30') =>
  unapplyReceivedCreditNote(f.entityId, { note: note.uuid, billId: b.id, reason: 'Applied by mistake', date }, f.userId);

/** The note's entries, in the order they were written: the bill, the day, whether it stands, and its lines. */
const entriesOf = (note: Note) => rows<{ id: string; bill: string; day: string; stands: boolean; lines: string[] }>(
  `SELECT je.id::text, je.source_id::text AS bill, to_char(je.entry_date, 'YYYY-MM-DD') AS day, je.reversed_by_entry_id IS NULL AS stands,
          (SELECT array_agg(a.code || ' ' || COALESCE(l.debit_amount, 0)::text || '/' || COALESCE(l.credit_amount, 0)::text ORDER BY a.code)
             FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id WHERE l.journal_entry_id = je.id) AS lines
     FROM journal_entries je
    WHERE je.entity_id = $1 AND je.status = 'posted' AND je.source_type = 'vendor_credit_note' AND je.reference = $2
    ORDER BY je.created_at, je.entry_number COLLATE "C"`,
  [f.entityId, note.uuid]
);
const due = async (b: Bill) => (await rows<{ due: string }>(`SELECT amount_due::text AS due FROM bills WHERE id = $1 AND entity_id = $2`, [b.id, f.entityId]))[0].due;
const preRow = async (note: Note) => (await rows(`SELECT status, journal_entry_id FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [note.preId, f.entityId]))[0];
const allEntries = async () => (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM journal_entries WHERE entity_id = $1`, [f.entityId]))[0].n;
const refusedBy = (key: string): Row => ({ messageKey: expect.objectContaining({ key }) as unknown });

/** The real leaf `bill inbox run`, answering yes to its question. */
async function inboxRun(...argv: string[]): Promise<{ out: string; err: string; exitCode?: number; errors: string[] }> {
  const program = new Command('mnemosine').exitOverride();
  const seen = { out: '', err: '', exitCode: undefined as number | undefined, errors: [] as string[] };
  const id = (text: string) => text;
  registerBillCommand(program, {
    palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id } as never,
    shutdown: (code: number) => { seen.exitCode = code; },
    reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
    confirm: () => Promise.resolve(true),
  });
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { seen.err += String(chunk); return true; });
  try {
    await program.parseAsync(['node', 'mnemosine', 'bill', 'inbox', 'run', ...argv, '--entity', f.entityId, '--tenant', f.tenantId, '--user', email]);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return seen;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1271 credit note posted again', { runningYearOpen: true });
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  email = (await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]))[0].email;
  await seedPolicies(ctx);
  await resolvePolicy(ctx, 'lineas_factura_desde', 'conceptos_cfdi', email);
  await resolvePolicy(ctx, 'received_credit_note_spread', 'pro_rata_by_total', email);
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-1271', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4, $5)`,
    [vendorId, f.entityId, VENDOR_RFC, f.userId, f.cuentas['6100']]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a note of 116.00 on a bill of 1,160.00', () => {
  const lines = ['1135 0/16.0000', '2110 116.0000/0', '6100 0/100.0000'];
  let b: Bill;
  let note: Note;

  it('undone, no automatic run posts it again: neither the batch, nor the processing of the row, nor its id without a reason', async () => {
    b = await bill();
    note = await noteOn([b]);
    expect(await due(b)).toBe('1044.0000');
    expect(await undo(note, b)).toMatchObject({ preRegistrationId: note.preId });
    expect(await due(b)).toBe('1160.0000');
    const before = await allEntries();

    const batch = await inboxRun('--bulk', '--query', 'status=completed', '--reason', AGAIN, '--yes', '--json');
    expect(batch.exitCode).toBe(0);
    expect(batch.out).toContain(`its credit note was undone on ${b.number}`);
    await expect(post(note.pre)).rejects.toMatchObject(refusedBy('inbox.process.completed'));
    const bare = await inboxRun(note.preId, '--yes');
    expect(bare.out).toContain('--reason');
    // A row left in `processing` by a run that stopped is taken again, and finds what it had posted.
    await query(`UPDATE pre_registrations SET status = 'processing', updated_at = NOW() - interval '1 hour' WHERE id = $1`, [note.preId]);
    await post(note.pre);

    expect(await allEntries()).toBe(before);
    expect(await due(b)).toBe('1160.0000');
  }, 120_000);

  it('a dry run says it would be posted again and writes nothing', async () => {
    const before = await allEntries();
    const dry = await inboxRun(note.preId, '--reason', AGAIN, '--dry-run');
    expect(dry.err).toContain(b.number);
    expect(dry.err).not.toMatch(/already posted and will be skipped/);
    expect(await allEntries()).toBe(before);
  }, 60_000);

  it('asked for with a reason, a new entry dated the day of the undo lowers the bill to 1,044.00, and the inbox row names it', async () => {
    const run = await inboxRun(note.preId, '--reason', AGAIN, '--yes');
    expect(run.errors).toEqual([]);
    expect(run.exitCode).toBe(0);
    expect(await due(b)).toBe('1044.0000');
    const entries = await entriesOf(note);
    expect(entries.map(({ day, stands, lines: of }) => ({ day, stands, lines: of }))).toEqual([
      { day: '2026-09-10', stands: false, lines },
      { day: '2026-09-30', stands: true, lines },
    ]);
    expect(await preRow(note)).toEqual({ status: 'completed', journal_entry_id: entries[1].id });
    expect(await rows(
      `SELECT reason, new_values->>'evento' AS event, new_values->>'amount_due' AS due FROM audit_log
        WHERE entity_type = 'bills' AND entity_id = $1 AND legal_entity_id = $2 AND new_values->>'evento' = 'credit_note_posted_again'`,
      [b.id, f.entityId]
    )).toEqual([{ reason: AGAIN, event: 'credit_note_posted_again', due: '1044.00' }]);
    expect(await apReconcile(f.entityId)).toMatchObject({ cuadra: true, partidas: [] });
  }, 120_000);

  it('asked for once more it writes nothing: the inbox skips it, and the service refuses it by key', async () => {
    const before = await allEntries();
    const run = await inboxRun(note.preId, '--reason', AGAIN, '--yes');
    expect(run.exitCode).toBe(0);
    expect(run.out).toContain('already posted');
    await expect(postUndoneCreditNote(f.entityId, note.preId, AGAIN, f.userId)).rejects.toMatchObject(refusedBy('inbox.note_again.nothing_undone'));
    expect(await allEntries()).toBe(before);
    expect(await due(b)).toBe('1044.0000');
  }, 60_000);

  it('a note of 100.04 with 13.79 of VAT, undone and posted again: the payment of the 1,059.96 left releases all 146.21 parked', async () => {
    // The pro rata of the cash alone is 146.20: the note's standing entry is what says the bill is settled whole.
    const c = await bill();
    const odd = await noteOn([c], ['100.04', '86.25', '13.79']);
    await undo(odd, c);
    await postUndoneCreditNote(f.entityId, odd.preId, AGAIN, f.userId);
    const paid = await recordVendorPayment(
      { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '1059.96', paymentDate: '2026-09-30', paymentMethod: 'spei',
        applications: [{ documentId: c.id, amountApplied: '1059.96', discountAmount: '0' }] },
      f.userId
    );
    expect((await rows<{ line: string }>(
      `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::text || '/' || COALESCE(l.credit_amount, 0)::text AS line
         FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
        WHERE l.journal_entry_id = $1 AND a.code IN ('1130', '1135') ORDER BY a.code`,
      [paid.journalEntry!.id]
    )).map((r) => r.line)).toEqual(['1130 146.2100/0', '1135 0/146.2100']);
  }, 60_000);
});

describe('what a note asked for again must respect', () => {
  it('a note of 232.00 over two bills with one share undone: only that share is posted again', async () => {
    const [a, c] = [await bill(), await bill()];
    const note = await noteOn([a, c], ['232.00', '200.00', '32.00']);
    await undo(note, c);
    expect([await due(a), await due(c)]).toEqual(['1044.0000', '1160.0000']);
    await postUndoneCreditNote(f.entityId, note.preId, AGAIN, f.userId);
    expect([await due(a), await due(c)]).toEqual(['1044.0000', '1044.0000']);
    const entries = await entriesOf(note);
    expect(entries.filter((e) => e.bill === a.id).map((e) => e.stands)).toEqual([true]);
    expect(entries.filter((e) => e.bill === c.id).map((e) => e.stands)).toEqual([false, true]);
    expect(entries.map((e) => e.lines[0])).toEqual(['1135 0/16.0000', '1135 0/16.0000', '1135 0/16.0000']);
  }, 120_000);

  it('a note whose entry was reversed by hand, before that door closed, left its bill at 1,044.00: it is refused, not lowered twice', async () => {
    const b = await bill();
    const note = await noteOn([b]);
    await reverseAloneAsBefore952((await entriesOf(note))[0].id, f.userId);
    await expect(postUndoneCreditNote(f.entityId, note.preId, AGAIN, f.userId)).rejects.toMatchObject(refusedBy('inbox.note_again.balance_unexplained'));
    expect((await entriesOf(note)).map((e) => e.stands)).toEqual([false]);
    expect(await due(b)).toBe('1044.0000');
  }, 120_000);

  it('two requests at once leave one new entry: the other is refused', async () => {
    const b = await bill();
    const note = await noteOn([b]);
    await undo(note, b);
    const both = await Promise.allSettled([1, 2].map(() => postUndoneCreditNote(f.entityId, note.preId, AGAIN, f.userId)));
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await entriesOf(note)).map((e) => e.stands)).toEqual([false, true]);
    expect(await due(b)).toBe('1044.0000');
  }, 120_000);

  it('on a paid bill it opens one vendor credit again: the undone one stays reversed; and the VAT paper of September takes 16.00 off once', async () => {
    const b = await bill();
    await recordVendorPayment(
      { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '1160.00', paymentDate: '2026-08-31', paymentMethod: 'spei',
        applications: [{ documentId: b.id, amountApplied: '1160.00', discountAmount: '0' }] },
      f.userId
    );
    const paper = async (note: Note) => {
      const wp = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 9 });
      return {
        vat: wp.contributions.creditable.filter((c) => c.documentNumber.includes(note.uuid)).map((c) => c.breakdown.tasa16.iva),
        gaps: wp.findings.filter((h) => ['DIOT-IVA-CABECERA', 'IVA-WP-CREDITABLE-VS-LEDGER'].includes(h.codigo)).map((h) => h.codigo),
      };
    };
    const note = await noteOn([b]);
    expect(await paper(note)).toEqual({ vat: ['-16.0000'], gaps: [] });
    await undo(note, b);
    expect(await paper(note)).toEqual({ vat: [], gaps: [] });
    await postUndoneCreditNote(f.entityId, note.preId, AGAIN, f.userId);
    expect(await paper(note)).toEqual({ vat: ['-16.0000'], gaps: [] });
    expect((await rows(
      `SELECT payment_amount::numeric(19,2)::text AS amount, status FROM vendor_payments
        WHERE entity_id = $1 AND credit_note_bill_id = $2 ORDER BY status COLLATE "C"`, [f.entityId, b.id]
    ))).toEqual([{ amount: '116.00', status: 'completed' }, { amount: '116.00', status: 'reversed' }]);
    expect(await due(b)).toBe('0.0000');
  }, 120_000);

  it('it is refused with no reason, by another entity, for a CFDI the SAT cancelled, and for a row that is no processed note', async () => {
    const b = await bill();
    const note = await noteOn([b]);
    await undo(note, b);
    const before = await allEntries();
    await expect(postUndoneCreditNote(f.entityId, note.preId, '  ', f.userId)).rejects.toMatchObject(refusedBy('inbox.note_again.reason_required'));
    const sibling = await crearEntidadHermana(f);
    await expect(postUndoneCreditNote(sibling.entityId, note.preId, AGAIN, f.userId)).rejects.toMatchObject({ statusCode: 404 });
    const [ofBill] = await rows<{ id: string }>(`SELECT id FROM pre_registrations WHERE bill_id = $1 AND entity_id = $2`, [b.id, f.entityId]);
    await expect(postUndoneCreditNote(f.entityId, ofBill.id, AGAIN, f.userId)).rejects.toMatchObject(refusedBy('inbox.note_again.nothing_undone'));
    await query(`UPDATE xml_documents SET sat_validation_status = 'cancelled' WHERE entity_id = $1 AND upper(cfdi_uuid) = $2`, [f.entityId, note.uuid]);
    await expect(postUndoneCreditNote(f.entityId, note.preId, AGAIN, f.userId)).rejects.toMatchObject(refusedBy('inbox.note_again.cancelled_at_sat'));
    expect(await allEntries()).toBe(before);
    expect(await due(b)).toBe('1160.0000');
  }, 120_000);
});
