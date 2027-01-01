import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { Command } from 'commander';
import { query } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { createCreditNote, issueCreditNote } from '../../src/services/ar/credit-note-service.js';
import { registerCreditNoteCommand } from '../../src/cli/credit-note-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import type { Invoice } from '../../src/types/index.js';

// ============================================================
// A HAND CREDIT NOTE TAKES THE VAT OF THE PRICE IT LOWERS, AND NEVER
// MORE THAN THE INVOICE HAS LEFT (decision review #1513)
//
// LIVA art. 7o.: a discount lowers the VAT of the operation it lowers. Before,
// `credit-note create --tax` defaulted to 0, so a discount of 500.00 on an
// invoice of 1,000.00 + 160.00 lowered revenue and the receivable and left the
// output VAT whole; and nothing counted the notes already on the invoice. Now
// a linked note takes its VAT from its invoice's proportion when none is typed,
// a typed one more than a cent off it is refused, the notes already on the
// invoice cap the next, and a note with no invoice states its VAT. Through the
// real command and the real service, against a migrated Postgres.
// ============================================================

let mx: Fixture;
let us: Fixture;

const plain = Object.fromEntries(['dim', 'bold', 'cyan', 'red', 'green', 'yellow'].map((c) => [c, (x: string) => x]));

async function customerOf(f: Fixture): Promise<{ id: string; number: string }> {
  const id = uuidv4();
  const number = `C-1513-${id.slice(0, 8)}`;
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, $3, 'Cliente 1513', $4, $5)`,
    [id, f.entityId, number, f === us ? 'USD' : 'MXN', f.userId]
  );
  return { id, number };
}

/** An issued invoice: one line per [price, VAT rate %]. */
async function issuedInvoice(f: Fixture, customerId: string, lines: Array<[string, string]>): Promise<Invoice> {
  const d = fechaEnPeriodo();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: day, due_date: day,
    cfdi_metodo_pago: 'PUE',
    lines: lines.map(([price, rate]) => ({
      revenue_account_id: f.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: price, tax_rate: rate,
    })),
    created_by: f.userId,
  });
  return (await issueInvoice(draft.id, f.userId, { entityId: f.entityId })).invoice;
}

const emailOf = async (f: Fixture): Promise<string> =>
  (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;

/** Runs `credit-note create` in-process, as the binary would: the note it printed, or the error it reported. */
async function cliCreate(f: Fixture, args: string[]): Promise<{ note?: Record<string, string>; error?: Error }> {
  const out: string[] = [];
  let error: Error | undefined;
  const stdout = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  try {
    resetDeclarations();
    const program = new Command('mnemosine');
    registerCreditNoteCommand(program, {
      palette: plain as never, shutdown: () => undefined, reportError: (e: unknown) => { error = e as Error; },
    });
    await program.parseAsync([
      'node', 'mnemosine', 'credit-note', 'create', ...args,
      '--user', await emailOf(f), '--json', '-e', f.entityId, '-t', f.tenantId,
    ]);
  } finally {
    process.stdout.write = stdout;
  }
  if (error) return { error };
  return { note: (JSON.parse(out.join('')) as { rows: Array<Record<string, string>> }).rows[0] };
}

const money = (v: string | null | undefined): string => Number(v ?? 0).toFixed(2);

beforeAll(async () => {
  mx = await crearInquilino('Review #1513 · hand credit note VAT', { runningYearOpen: true });
  us = await crearInquilino('Review #1513 · hand credit note VAT, US books', { pais: 'US', runningYearOpen: true });
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
});

describe('#1513 · a note on an invoice of 1,000.00 + IVA 160.00 at 16 %', () => {
  let customer: { id: string; number: string };
  let invoice: Invoice;

  beforeAll(async () => {
    customer = await customerOf(mx);
    invoice = await issuedInvoice(mx, customer.id, [['1000.00', '16']]);
    expect([money(invoice.subtotal), money(invoice.tax_amount), money(invoice.total_amount)]).toEqual(['1000.00', '160.00', '1160.00']);
  });

  it('`--type descuento --amount 500` with no --tax is 500.00 + 80.00 = 580.00, and its entry lowers the output VAT by 80.00', async () => {
    const { note, error } = await cliCreate(mx, ['--invoice', invoice.invoice_number, '--type', 'descuento', '--amount', '500']);
    expect(error).toBeUndefined();
    expect([money(note!.subtotal), money(note!.tax_amount), money(note!.total_amount)]).toEqual(['500.00', '80.00', '580.00']);

    const issued = await issueCreditNote(mx.entityId, note!.id, mx.userId);
    const lines = await query<{ code: string; debit: string; credit: string }>(
      `SELECT a.code, jel.debit_amount::text AS debit, jel.credit_amount::text AS credit
         FROM journal_entry_lines jel JOIN accounts a ON a.id = jel.account_id AND a.entity_id = $2
        WHERE jel.journal_entry_id = $1 ORDER BY a.code COLLATE "C"`,
      [issued.journalEntry!.id, mx.entityId]
    );
    expect(lines.rows.map((l) => [l.code, money(l.debit), money(l.credit)])).toEqual([
      ['1120', '0.00', '580.00'], // AR
      ['2120', '80.00', '0.00'], // output VAT
      ['4400', '500.00', '0.00'], // sales returns
    ]);
  });

  it('`--tax 0` on the same note is refused, and nothing is written', async () => {
    const before = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM credit_notes WHERE invoice_id = $1 AND entity_id = $2`, [invoice.id, mx.entityId]);
    const { error } = await cliCreate(mx, ['--invoice', invoice.invoice_number, '--type', 'descuento', '--amount', '500', '--tax', '0']);
    expect(error?.message).toContain('in the proportion of invoice');
    expect(error?.message).toContain('80.00');
    const after = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM credit_notes WHERE invoice_id = $1 AND entity_id = $2`, [invoice.id, mx.entityId]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('a typed --tax within a cent of the proportion is kept as typed', async () => {
    const own = await issuedInvoice(mx, customer.id, [['1000.00', '16']]);
    const note = await createCreditNote({ entity_id: mx.entityId, invoice_id: own.id, type: 'descuento', subtotal: '333.33', tax_amount: '53.34' }, mx.userId);
    expect([money(note.tax_amount), money(note.total_amount)]).toEqual(['53.34', '386.67']);
  });
});

describe('#1513 · the notes already on an invoice cap the next', () => {
  it('after a note of 1,160.00 is issued on an invoice of 1,160.00, a second of 116.00 is refused', async () => {
    const customer = await customerOf(mx);
    const invoice = await issuedInvoice(mx, customer.id, [['1000.00', '16']]);
    const whole = await createCreditNote({ entity_id: mx.entityId, invoice_id: invoice.id, type: 'devolucion', subtotal: '1000.00' }, mx.userId);
    expect(money(whole.total_amount)).toBe('1160.00');
    await issueCreditNote(mx.entityId, whole.id, mx.userId);

    await expect(
      createCreditNote({ entity_id: mx.entityId, invoice_id: invoice.id, type: 'descuento', subtotal: '100.00' }, mx.userId)
    ).rejects.toThrow(/0\.00 is left to credit/);
  });

  it('a draft on the invoice counts too: two drafts never credit more than the invoice', async () => {
    const customer = await customerOf(mx);
    const invoice = await issuedInvoice(mx, customer.id, [['1000.00', '16']]);
    await createCreditNote({ entity_id: mx.entityId, invoice_id: invoice.id, type: 'descuento', subtotal: '600.00' }, mx.userId);
    await expect(
      createCreditNote({ entity_id: mx.entityId, invoice_id: invoice.id, type: 'descuento', subtotal: '600.00' }, mx.userId)
    ).rejects.toThrow(/464\.00 is left to credit/);
  });
});

describe('#1513 · a mixed invoice lowers each rate in the note\'s share', () => {
  it('1,000.00 at 16 % + 500.00 at 0 %: a note of 300.00 carries 300 x 160 / 1,500 = 32.00', async () => {
    const customer = await customerOf(mx);
    const invoice = await issuedInvoice(mx, customer.id, [['1000.00', '16'], ['500.00', '0']]);
    const note = await createCreditNote({ entity_id: mx.entityId, invoice_id: invoice.id, type: 'descuento', subtotal: '300.00' }, mx.userId);
    expect([money(note.tax_amount), money(note.total_amount)]).toEqual(['32.00', '332.00']);
  });
});

describe('#1513 · a note with no invoice states its VAT', () => {
  it('`credit-note create --customer` with no --tax is a usage error', async () => {
    const customer = await customerOf(mx);
    const { error } = await cliCreate(mx, ['--customer', customer.number, '--type', 'descuento', '--amount', '100']);
    expect(error?.message).toContain('--tax');
  });

  it('the service refuses one with no tax_amount', async () => {
    const customer = await customerOf(mx);
    await expect(
      createCreditNote({ entity_id: mx.entityId, customer_id: customer.id, type: 'descuento', subtotal: '100.00' }, mx.userId)
    ).rejects.toThrow(/no linked invoice needs its VAT stated/);
  });

  it('on Mexican books, VAT with neither --invoice nor --relates-to is refused; with --relates-to, or VAT 0, it is drafted', async () => {
    const customer = await customerOf(mx);
    await expect(
      createCreditNote({ entity_id: mx.entityId, customer_id: customer.id, type: 'descuento', subtotal: '100.00', tax_amount: '16.00' }, mx.userId)
    ).rejects.toThrow(/has to say which operation/);
    const related = await createCreditNote({
      entity_id: mx.entityId, customer_id: customer.id, type: 'descuento', subtotal: '100.00', tax_amount: '16.00',
      relates_to_uuid: '3F2504E0-4F89-11D3-9A0C-0305E82C3301',
    }, mx.userId);
    expect(money(related.total_amount)).toBe('116.00');
    const bare = await createCreditNote({ entity_id: mx.entityId, customer_id: customer.id, type: 'descuento', subtotal: '100.00', tax_amount: '0' }, mx.userId);
    expect(money(bare.total_amount)).toBe('100.00');
  });

  it('on books that are not Mexican, a stated tax with no relation is drafted', async () => {
    const customer = await customerOf(us);
    const note = await createCreditNote({ entity_id: us.entityId, customer_id: customer.id, type: 'descuento', subtotal: '100.00', tax_amount: '8.25' }, us.userId);
    expect(money(note.total_amount)).toBe('108.25');
  });
});
