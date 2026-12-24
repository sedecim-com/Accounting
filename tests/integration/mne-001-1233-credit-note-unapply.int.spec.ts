import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { hardClosePeriod, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { arReconcile, runArChecks } from '../../src/services/ar/ar-controls.js';
import { applyCreditNote, createCreditNote, getCreditNote, issueCreditNote, voidCreditNote } from '../../src/services/ar/credit-note-service.js';
import { unapplyCreditNote } from '../../src/services/ar/credit-note-unapply.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { registerCreditNoteCommand } from '../../src/cli/credit-note-command.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1233 (#1695) · `credit-note unapply` UNDOES AN APPLICATION
//
// An invoice of 1,000.00 + 160.00 = 1,160.00 and a note of 200.00 + 32.00 =
// 232.00 applied to it: the invoice owes 928.00. Undone, it owes 1,160.00
// again and the note has 232.00 available; the entry count does not move,
// because the application posted none. Only then can the note be voided.
//
// "Today" is 15 April 2026, the day an application takes without one of its own,
// so each story dates its own (`applyOn`). Synthetic data only.
// ============================================================

const TODAY = '2026-04-15';
const REASON = 'Se aplicó a la factura equivocada';
let f: Fixture;
let email: string;
let customerId: string;

const one = async <T extends Record<string, unknown>>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows[0];
const entryCount = async () => Number((await one<{ n: string }>('SELECT count(*) AS n FROM journal_entries WHERE entity_id = $1', [f.entityId])).n);
const invoiceNow = (id: string) => one<{ due: string; status: string }>(
  'SELECT amount_due::numeric(19,2)::text AS due, status FROM invoices WHERE id = $1 AND entity_id = $2', [id, f.entityId]);
const noteNow = (id: string) => one<{ applied: string; status: string }>(
  'SELECT amount_applied::numeric(19,2)::text AS applied, status FROM credit_notes WHERE id = $1 AND entity_id = $2', [id, f.entityId]);
const reconcile = (asOf?: string) => arReconcile(f.entityId, asOf ? { asOf } : {});

async function sell() {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: '2026-03-10', due_date: '2026-05-20', currency_code: 'MXN', created_by: f.userId,
    cfdi_metodo_pago: 'PUE',
    lines: [{ revenue_account_id: f.cuentas['4100'], quantity: '1', unit_price: '1000.00', tax_rate: '16' }],
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
  return draft;
}

/** An issued note of 232.00 on `invoiceId`, dated 20 March. */
async function credit(invoiceId: string) {
  const note = await createCreditNote({
    entity_id: f.entityId, invoice_id: invoiceId, type: 'descuento', credit_date: '2026-03-20', subtotal: '200.00',
  }, f.userId);
  await issueCreditNote(f.entityId, note.id, f.userId);
  return note;
}

async function applyOn(noteId: string, invoiceId: string, day: string, amount = '232.00') {
  await applyCreditNote(f.entityId, noteId, [{ invoiceId, amount }], f.userId);
  await query(
    `UPDATE credit_note_applications SET applied_on = $3::date
      WHERE credit_note_id = $1 AND invoice_id = $2 AND unapplied_on IS NULL`,
    [noteId, invoiceId, day]
  );
}

const undo = (noteId: string, invoiceId: string, over: { date?: string; dryRun?: boolean; reason?: string; entityId?: string } = {}) =>
  unapplyCreditNote(over.entityId ?? f.entityId, noteId, { invoiceId, reason: over.reason ?? REASON, date: over.date }, f.userId, { dryRun: over.dryRun });

async function refusal(p: Promise<unknown>): Promise<{ key?: string; code?: string; en: string; es: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { code?: string; messageKey?: { key: string }; localized?: (l: 'en' | 'es') => string; message: string };
    return { key: err.messageKey?.key, code: err.code, en: err.localized?.('en') ?? err.message, es: err.localized?.('es') ?? err.message };
  }
  throw new Error('expected a refusal');
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(new Date(`${TODAY}T18:00:00Z`));
  f = await crearInquilino('MNE-001-1233 credit note unapply');
  await seedPolicies({ tenantId: f.tenantId });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  email = (await one<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).email;
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'C-1233', 'Tiendas del Centro SA', 'XAXX010101000', 'rfc', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
}, 240_000);

afterAll(async () => {
  vi.useRealTimers();
  await drainAttestations(3000);
  await closeDatabase();
});

describe('an application undone', () => {
  it('gives both documents back their 232.00, deletes nothing, posts nothing, and the note can then be voided', async () => {
    const invoice = await sell();
    const note = await credit(invoice.id);
    await applyOn(note.id, invoice.id, '2026-03-25');
    expect(await invoiceNow(invoice.id)).toEqual({ due: '928.00', status: 'sent' });
    expect(await noteNow(note.id)).toEqual({ applied: '232.00', status: 'applied' });
    const march = await reconcile('2026-03-31');
    const applied = await refusal(voidCreditNote(f.entityId, note.id, { reason: REASON }, f.userId));
    expect(applied.key).toBe('credit_note.void.applied');
    for (const text of [applied.en, applied.es]) expect(text).toContain(`mnemosine credit-note unapply ${note.credit_note_number}`);

    const count = await entryCount();
    expect(await undo(note.id, invoice.id, { dryRun: true })).toMatchObject({ dueAfter: '1160.00', dryRun: true });
    expect(await invoiceNow(invoice.id)).toEqual({ due: '928.00', status: 'sent' });

    expect(await undo(note.id, invoice.id)).toEqual({
      creditNoteNumber: note.credit_note_number, invoiceNumber: invoice.invoice_number, amount: '232.00',
      dueBefore: '928.00', dueAfter: '1160.00', invoiceStatus: 'sent',
      availableBefore: '0.00', availableAfter: '232.00', noteStatus: 'issued', date: TODAY, dryRun: false,
    });
    expect(await invoiceNow(invoice.id)).toEqual({ due: '1160.00', status: 'sent' });
    expect(await noteNow(note.id)).toEqual({ applied: '0.00', status: 'issued' });
    expect(await entryCount()).toBe(count);
    expect(await reconcile()).toMatchObject({ unapplied_credit_notes: '232.00', delta: '0.00' });
    // It was undone in April, so March reads as it did.
    expect(await reconcile('2026-03-31')).toEqual(march);
    expect(march.delta).toBe('0.00');
    expect(await reconcile('2026-04-15')).toMatchObject({ unapplied_credit_notes: '232.00', delta: '0.00' });

    expect((await getCreditNote(f.entityId, note.id)).aplicaciones).toMatchObject([
      { invoice_number: invoice.invoice_number, amount_applied: '232.00', unapplied_on: TODAY, unapply_reason: REASON },
    ]);
    expect(await one(
      `SELECT user_id::text AS who, reason, new_values->>'evento' AS event, new_values->>'unapplied' AS amount
         FROM audit_log WHERE entity_type = 'credit_notes' AND entity_id = $1 AND new_values->>'evento' = 'unapply'`, [note.id]
    )).toEqual({ who: f.userId, reason: REASON, event: 'unapply', amount: '232.00' });

    // Twice is refused, and nothing moves.
    expect((await refusal(undo(note.id, invoice.id))).key).toBe('credit_note.unapply.nothing_to_unapply');
    expect(await invoiceNow(invoice.id)).toEqual({ due: '1160.00', status: 'sent' });

    // The void's mirror is not dated before the undo: until then the note stood on the invoice.
    expect((await refusal(voidCreditNote(f.entityId, note.id, { reason: REASON, date: '2026-04-14' }, f.userId))).key).toBe('credit_note.void.date');
    await voidCreditNote(f.entityId, note.id, { reason: REASON }, f.userId);
    expect(await noteNow(note.id)).toEqual({ applied: '0.00', status: 'void' });
    expect(await reconcile()).toMatchObject({ unapplied_credit_notes: '0.00', delta: '0.00' });
    expect(await reconcile('2026-03-31')).toEqual(march);
  }, 60_000);

  it('an invoice the note settled goes back to sent, and the note applies again: the undone row counts in no sum', async () => {
    const invoice = await sell();
    const note = await createCreditNote({
      entity_id: f.entityId, invoice_id: invoice.id, type: 'descuento', credit_date: '2026-03-20', subtotal: '1000.00',
    }, f.userId);
    await issueCreditNote(f.entityId, note.id, f.userId);
    await applyOn(note.id, invoice.id, '2026-03-25', '1160.00');
    expect(await invoiceNow(invoice.id)).toEqual({ due: '0.00', status: 'paid' });

    expect(await undo(note.id, invoice.id, { date: '2026-04-02' })).toMatchObject({ invoiceStatus: 'sent', dueAfter: '1160.00', date: '2026-04-02' });
    await applyOn(note.id, invoice.id, '2026-04-05', '1160.00');
    expect(await invoiceNow(invoice.id)).toEqual({ due: '0.00', status: 'paid' });
    expect((await runArChecks(f.entityId, { checks: ['over-application'] })).blocking).toBe(0);
    // Applied until the 2nd, owed on the 3rd, applied again since the 5th.
    const owed = async (asOf: string) => (await reconcile(asOf)).unapplied_credit_notes;
    const [before, between, after] = [await owed('2026-04-01'), await owed('2026-04-03'), await owed('2026-04-06')];
    expect(Number(between) - Number(before)).toBe(1160);
    expect(after).toBe(before);
    for (const day of ['2026-04-01', '2026-04-03', '2026-04-06']) expect((await reconcile(day)).delta).toBe('0.00');
  }, 60_000);
});

describe('what the undo refuses, writing nothing', () => {
  it('no reason, a day in the future or before the application, another entity, and an invoice it never touched', async () => {
    const [invoice, other] = [await sell(), await sell()];
    const note = await credit(invoice.id);
    await applyOn(note.id, invoice.id, '2026-03-25');
    const refusals = [
      [() => undo(note.id, invoice.id, { reason: '  ' }), 'credit_note.unapply.no_reason'],
      [() => undo(note.id, invoice.id, { date: '2026-04-16' }), 'credit_note.unapply.date_future'],
      [() => undo(note.id, invoice.id, { date: '2026-03-24' }), 'credit_note.unapply.date_before_application'],
      [() => undo(note.id, other.id), 'credit_note.unapply.nothing_to_unapply'],
    ] as const;
    for (const [act, key] of refusals) expect((await refusal(act())).key).toBe(key);
    expect((await refusal(undo(note.id, invoice.id, { entityId: uuidv4() }))).code).toBe('RESOURCE_NOT_FOUND');
    expect(await invoiceNow(invoice.id)).toEqual({ due: '928.00', status: 'sent' });
    expect(await noteNow(note.id)).toEqual({ applied: '232.00', status: 'applied' });
    await undo(note.id, invoice.id);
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

  it('rehearses, undoes, answers in JSON, and `show` keeps the undone row with its day', async () => {
    const invoice = await sell();
    const { id, credit_note_number: number } = await credit(invoice.id);
    await applyOn(id, invoice.id, '2026-03-25');
    const args = ['unapply', number, '--invoice', invoice.invoice_number, '--reason', REASON];
    const dry = await cli(...args, '--dry-run');
    expect(dry).toMatchObject({ errors: [], exitCode: 0 });
    expect(dry.out).toContain(`Would undo ${number} on ${invoice.invoice_number} · 232.00 on ${TODAY} · invoice 928.00 → 1160.00 (sent)`);
    expect(await noteNow(id)).toEqual({ applied: '232.00', status: 'applied' });

    const done = await cli(...args, '--yes', '--json');
    expect(done).toMatchObject({ errors: [], exitCode: 0 });
    expect((JSON.parse(done.out) as { rows: unknown[] }).rows).toEqual([{
      credit_note_number: number, invoice: invoice.invoice_number, unapplied: '232.00', date: TODAY,
      due_before: '928.00', due_after: '1160.00', invoice_status: 'sent',
      available_before: '0.00', available_after: '232.00', note_status: 'issued', dry_run: false,
    }]);
    expect((await cli(...args, '--yes')).exitCode).toBe(6);
    expect((await cli('show', number)).out).toContain(`undone on ${TODAY}`);
  });
});

// Last: it closes months of the shared entity.
describe('a closed month', () => {
  it('refuses the undo as it refuses a posting: hard-closed always, soft-closed by `soft_close_posting`', async () => {
    const invoice = await sell();
    const note = await credit(invoice.id);
    await applyOn(note.id, invoice.id, '2026-02-10');
    const untouched = async () => {
      expect(await invoiceNow(invoice.id)).toEqual({ due: '928.00', status: 'sent' });
      expect(await noteNow(note.id)).toEqual({ applied: '232.00', status: 'applied' });
    };
    for (const m of [1, 2, 3]) await softClosePeriod(f.periodos[m], f.entityId, f.userId);
    await hardClosePeriod(f.periodos[1], f.entityId, f.userId);
    await hardClosePeriod(f.periodos[2], f.entityId, f.userId);

    const hard = await refusal(undo(note.id, invoice.id, { date: '2026-02-20' }));
    expect(hard).toMatchObject({ key: 'credit_note.unapply.period_closed', code: 'PERIOD_CLOSED' });
    expect(hard.es).toContain('2026-02-20');
    await untouched();

    const scope = { tenantId: f.tenantId, entityId: f.entityId };
    await resolvePolicy(scope, 'soft_close_posting', 'nothing', email);
    expect((await refusal(undo(note.id, invoice.id, { date: '2026-03-28' }))).key).toBe('error.PERIOD_CLOSED.soft_close');
    await untouched();
    // Under the default an engine's event enters a soft-closed month, as the entry of `receipt unapply` does.
    await reopenPolicy(scope, 'soft_close_posting', 'it@example.test');
    expect(await undo(note.id, invoice.id, { date: '2026-03-28' })).toMatchObject({ date: '2026-03-28', dueAfter: '1160.00' });
  }, 60_000);
});
