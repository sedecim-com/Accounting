import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Command } from 'commander';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { seedBill } from './helpers/seeded-bill.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createCustomer } from '../../src/services/ar/customer-service.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { createVendor } from '../../src/services/ap/vendor-service.js';
import { recordCustomerPayment, recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { registerPaymentCommands } from '../../src/cli/payment-command.js';
import { registerReceiptCommand } from '../../src/cli/receipt-command.js';
import { exitCodeFor } from '../../src/cli/kernel/index.js';
import billsRouter from '../../src/api/rest/routes/bills.js';
import invoicesRouter from '../../src/api/rest/routes/invoices.js';

// ============================================================
// MNE-001-1333 (#1529) · HOW THE MONEY MOVED IS STATED, NEVER ASSUMED.
//
// LIVA art. 1o.-B: a cheque counts as paid, with its VAT, «en la fecha de
// cobro del mismo». `--method` was born as spei in both commands, so a cheque
// recorded without saying so released its VAT that same day.
//
// By hand: a PPD sale and a PPD bill of 1,000.00 + 160.00. Paid by transfer,
// the 160.00 goes from 2125 to 2120 (sale) or from 1135 to 1130 (bill) that
// day; by cheque it stays where it waits until the bank cashes it.
// The pay run's own rule is in the MNE-001-069 spec. Synthetic data only.
// ============================================================

const DAY = '2026-07-20';
const LISTED = 'cash, check, ach, wire, spei, credit_card, debit_card';

let f: Fixture;
let server: Servidor;
let customerId: string;
let vendorId: string;

async function invoice(): Promise<{ id: string; number: string }> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, created_by: f.userId, invoice_date: '2026-07-10', due_date: '2026-08-10',
    currency_code: 'MXN', terms: 'PPD', cfdi_metodo_pago: 'PPD',
    lines: [{ description: 'Servicio', quantity: '1', unit_price: '1000.00', tax_rate: '16', revenue_account_id: f.cuentas['4100'] }],
  });
  const { invoice: issued } = await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
  return { id: issued.id, number: issued.invoice_number };
}

async function bill(): Promise<{ id: string; number: string }> {
  const { id } = await seedBill(f, { vendorId, method: 'PPD', vatCode: '1135', date: '2026-07-10' });
  return { id, number: (await query<{ n: string }>('SELECT bill_number AS n FROM bills WHERE id = $1', [id])).rows[0].n };
}

const recorded = async () => (await query<Record<string, number>>(
  `SELECT (SELECT count(*)::int FROM customer_payments WHERE entity_id = $1) AS receipts,
          (SELECT count(*)::int FROM vendor_payments WHERE entity_id = $1) AS payments`, [f.entityId])).rows[0];

/** The newest row of a side: its method, and the VAT its entry moved out of the waiting account. */
async function newest(table: 'customer_payments' | 'vendor_payments'): Promise<{ method: string; vat: string }> {
  return (await query<{ method: string; vat: string }>(
    `SELECT p.payment_method AS method,
            COALESCE((SELECT SUM(l.debit_amount) FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
                       WHERE l.journal_entry_id = p.journal_entry_id AND a.code IN ('1130', '2125')), 0)::numeric(19,2)::text AS vat
       FROM ${table} p WHERE p.entity_id = $1 ORDER BY p.created_at DESC, p.payment_number DESC LIMIT 1`, [f.entityId])).rows[0];
}

/** `answers`: a person at a terminal who types each of them; without it there is no terminal. */
async function cli(argv: string[], answers?: Array<string | null>): Promise<{ exitCode?: number; err: string; asked: string[] }> {
  let exitCode: number | undefined;
  const [err, asked]: [string[], string[]] = [[], []];
  const [stdout, stderr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    const same = (s: string) => s;
    const p = new Command('mnemosine');
    const deps = {
      palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same },
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); exitCode = exitCodeFor(e); },
      confirm: async () => true,
      ...(answers && { askMethod: async (q: string) => { asked.push(q); return answers.shift() ?? null; } }),
    };
    registerReceiptCommand(p, deps);
    registerPaymentCommands(p, deps);
    await p.parseAsync(['node', 'mnemosine', ...argv, '--date', DAY, '-e', f.entityId, '-t', f.tenantId]);
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  return { exitCode, err: err.join(''), asked };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1333 payment states its method');
  customerId = (await createCustomer({ entity_id: f.entityId, company_name: 'Cliente Claro SA', currency_code: 'MXN', created_by: f.userId })).id as string;
  vendorId = (await createVendor({ entity_id: f.entityId, company_name: 'Proveedor Claro SA', currency_code: 'MXN', created_by: f.userId })).id as string;
  server = await levantar([['/v1/bills', billsRouter], ['/v1/invoices', invoicesRouter]], sesionDe(f));
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await server?.cerrar();
  await closeDatabase();
});

describe('at the terminal', () => {
  it('without --method it is refused as a missing mandatory option that lists the methods', async () => {
    const before = await recorded();
    const [inv, b] = [await invoice(), await bill()];
    for (const argv of [['receipt', 'record', inv.number], ['payment', 'create', b.number]]) {
      // No terminal; and a terminal with --json, which is never asked.
      for (const r of [await cli([...argv, '--amount', '1160.00']), await cli([...argv, '--amount', '1160.00', '--json'], ['spei'])]) {
        expect(r.exitCode, argv.join(' ')).toBe(2);
        expect(r.err).toContain("required option '--method <method>'");
        expect(r.err).toContain(LISTED);
        expect(r.asked).toEqual([]);
      }
    }
    expect(await recorded()).toEqual(before);
  }, 90_000);

  it('with --method check the 160.00 waits for the cashing, and with spei it moves that day', async () => {
    for (const [method, vat] of [['check', '0.00'], ['spei', '160.00']]) {
      const [inv, b] = [await invoice(), await bill()];
      expect((await cli(['receipt', 'record', inv.number, '--amount', '1160.00', '--method', method])).exitCode).toBe(0);
      expect(await newest('customer_payments')).toEqual({ method, vat });
      expect((await cli(['payment', 'create', b.number, '--amount', '1160.00', '--method', method])).exitCode).toBe(0);
      expect(await newest('vendor_payments')).toEqual({ method, vat });
    }
  }, 90_000);

  it('a person at a terminal is asked, with no answer marked: by name, by number, and Enter states nothing', async () => {
    const byName = await cli(['receipt', 'record', (await invoice()).number, '--amount', '1160.00'], ['check']);
    expect(byName.exitCode, byName.err).toBe(0);
    expect(byName.asked).toHaveLength(1);
    expect(byName.asked[0]).toContain('2) check');
    expect(byName.asked[0]).not.toMatch(/\[[^\]]+\]|default/i);
    expect(await newest('customer_payments')).toEqual({ method: 'check', vat: '0.00' });
    const byNumber = await cli(['payment', 'create', (await bill()).number, '--amount', '1160.00'], ['5']);
    expect(byNumber.exitCode, byNumber.err).toBe(0);
    expect(await newest('vendor_payments')).toEqual({ method: 'spei', vat: '160.00' });
    const before = await recorded();
    const open = (await invoice()).number;
    for (const answer of ['', null, 'transferencia', '99']) {
      const r = await cli(['receipt', 'record', open, '--amount', '1160.00'], [answer]);
      expect(r.exitCode, String(answer)).toBe(2);
      expect(r.err).toContain(LISTED);
    }
    expect(await recorded()).toEqual(before);
  }, 90_000);

  it('a retry with the same key is the same act whether the method was typed or answered', async () => {
    const argv = ['receipt', 'record', (await invoice()).number, '--amount', '1160.00', '--idempotency-key', randomUUID()];
    expect((await cli(argv, ['spei'])).exitCode).toBe(0);
    const before = await recorded();
    expect((await cli([...argv, '--method', 'spei'])).exitCode).toBe(0);
    expect(await recorded()).toEqual(before);
    expect((await cli([...argv, '--method', 'check'])).exitCode).not.toBe(0);
  }, 90_000);
});

describe('over the API and at the service', () => {
  it('a missing or unknown payment_method is refused naming the field, and nothing is written', async () => {
    const [inv, b] = [await invoice(), await bill()];
    const before = await recorded();
    const key = () => ({ 'Idempotency-Key': randomUUID() });
    const money = { payment_date: DAY, payment_amount: '1160.00' };
    const payment = { ...money, entity_id: f.entityId, vendor_id: vendorId, applications: [{ bill_id: b.id, amount_applied: '1160.00' }] };
    for (const more of [{} as { payment_method?: string }, { payment_method: '' }, { payment_method: 'transferencia' }, { payment_method: 'vendor_credit' }, { payment_method: 'balance_transfer' }]) {
      for (const r of [
        await pedir(server, 'POST', `/v1/invoices/${inv.id}/payments`, { ...money, ...more }, key()),
        await pedir(server, 'POST', '/v1/bills/payments', { ...payment, ...more }, key()),
      ]) {
        expect(r.status, JSON.stringify(r.body)).toBe(422);
        expect(JSON.stringify(r.body)).toContain('payment_method');
        if (more.payment_method !== undefined) expect(JSON.stringify(r.body)).toContain('check');
      }
    }
    expect(await recorded()).toEqual(before);
  }, 90_000);

  it('the service refuses it too, by key, for whoever calls it', async () => {
    const [inv, b] = [await invoice(), await bill()];
    const of = (documentId: string, paymentMethod: string) => ({
      entityId: f.entityId, paymentAmount: '1160.00', paymentDate: DAY, paymentMethod,
      applications: [{ documentId, amountApplied: '1160.00' }],
    });
    const key = 'error.VALIDATION_ERROR.payment.method_unstated';
    await expect(recordCustomerPayment(of(inv.id, ''), f.userId)).rejects
      .toMatchObject({ statusCode: 422, messageKey: { key, params: { stated: 'no', methods: `${LISTED}, other, stripe, paypal` } } });
    await expect(recordVendorPayment(of(b.id, 'paypal'), f.userId)).rejects
      .toMatchObject({ statusCode: 422, messageKey: { key, params: { stated: 'yes', value: 'paypal', methods: `${LISTED}, other` } } });
  }, 90_000);
});
