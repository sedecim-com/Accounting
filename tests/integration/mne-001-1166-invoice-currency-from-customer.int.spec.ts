import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { Command } from 'commander';
import { query } from '../../src/database/connection.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import invoicesRouter from '../../src/api/rest/routes/invoices.js';
import { registerInvoiceCommand } from '../../src/cli/invoice-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';

// ============================================================
// AN INVOICE WITH NO CURRENCY TAKES ITS CUSTOMER'S, AND ONLY THEN
// ITS ENTITY'S (MNE-001-1166 · #1296)
//
// The owner's decision of 9 Dec 2026 (#1066, comment 7558447163, point 3)
// on the gap MNE-001-1022 left: POST /v1/invoices without `currency_code`
// filled it with the entity's functional currency, while `invoice create`
// copied the customer's, so a dollar customer of a peso entity got an invoice
// in pesos by REST and one in dollars by the CLI. One rule now, in
// createInvoice: the stated currency, else the customer's, else the entity's.
// Through the real route and the real command, against a migrated Postgres.
// ============================================================

interface Created { data: { id: string; currency_code: string; subtotal: string; tax_amount: string; total_amount: string } }

async function customerOf(f: Fixture, currency: string): Promise<{ id: string; number: string }> {
  const id = uuidv4();
  const number = `C-1166-${id.slice(0, 8)}`;
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, payment_terms, currency_code, created_by)
     VALUES ($1, $2, $3, 'Cliente 1166', 'Net 30', $4, $5)`,
    [id, f.entityId, number, currency, f.userId]
  );
  return { id, number };
}

const body = (f: Fixture, customerId: string, extra: Record<string, unknown> = {}) => ({
  entity_id: f.entityId,
  customer_id: customerId,
  invoice_date: fechaEnPeriodo(),
  due_date: fechaEnPeriodo(),
  // 100.5 at 16 %: 100.50 + 16.08 = 116.58 at the cent, 101 + 16 = 117 in whole yen.
  lines: [{ unit_price: '100.5', tax_rate: '16', revenue_account_id: f.cuentas['4100'] }],
  ...extra,
});

/** On Mexican books the sale states its payment method (MNE-001-1334). */
const mxBody = (f: Fixture, customerId: string, extra: Record<string, unknown> = {}) => body(f, customerId, { cfdi_metodo_pago: 'PUE', ...extra });

const stored = async (invoiceId: string): Promise<string> =>
  (await query<{ currency_code: string }>('SELECT currency_code FROM invoices WHERE id = $1', [invoiceId])).rows[0].currency_code;

const emailOf = async (f: Fixture): Promise<string> =>
  (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;

/** Runs `invoice create` in-process, as the binary would; returns the draft it printed. */
async function invoiceCreate(f: Fixture, customerNumber: string, method: string[] = []): Promise<{ currency_code: string; id: string }> {
  const plain = Object.fromEntries(['dim', 'bold', 'cyan', 'red', 'green', 'yellow'].map((c) => [c, (x: string) => x]));
  const out: string[] = [];
  const stdout = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  try {
    resetDeclarations();
    const program = new Command('mnemosine');
    registerInvoiceCommand(program, { palette: plain as never, shutdown: () => undefined, reportError: (e: unknown) => { throw e; } });
    await program.parseAsync([
      'node', 'mnemosine', 'invoice', 'create', '--customer', customerNumber,
      '--date', '2026-08-15', '--due-date', '2026-08-15', ...method,
      '--line', 'account=4100;price=100.5;tax-rate=16',
      '--user', await emailOf(f), '--json', '-e', f.entityId, '-t', f.tenantId,
    ]);
  } finally {
    process.stdout.write = stdout;
  }
  return (JSON.parse(out.join('')) as { rows: Array<{ currency_code: string; id: string }> }).rows[0];
}

describe('MNE-001-1166 · an invoice with no currency takes its customer\'s, then its entity\'s', () => {
  let mx: Fixture;
  let us: Fixture;
  let mxSrv: Servidor;
  let usSrv: Servidor;

  beforeAll(async () => {
    mx = await crearInquilino('MNE-001-1166 · books in pesos');
    us = await crearInquilino('MNE-001-1166 · books in dollars', { pais: 'US' });
    mxSrv = await levantar([['/v1/invoices', invoicesRouter]], sesionDe(mx));
    usSrv = await levantar([['/v1/invoices', invoicesRouter]], sesionDe(us));
  }, 180_000);

  afterAll(async () => {
    await mxSrv?.cerrar();
    await usSrv?.cerrar();
  });

  describe('POST /v1/invoices', () => {
    it('a dollar customer of a peso entity gets a draft in dollars', async () => {
      const customer = await customerOf(mx, 'USD');
      const r = await pedir(mxSrv, 'POST', '/v1/invoices', mxBody(mx, customer.id));
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const { data } = r.body as unknown as Created;
      expect(data.currency_code).toBe('USD');
      expect(await stored(data.id)).toBe('USD');
    });

    it('a yen customer gets 117 JPY in whole yen, not 116.58 MXN', async () => {
      const customer = await customerOf(mx, 'JPY');
      const r = await pedir(mxSrv, 'POST', '/v1/invoices', mxBody(mx, customer.id));
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const { data } = r.body as unknown as Created;
      expect([data.currency_code, data.subtotal, data.tax_amount, data.total_amount]).toEqual(['JPY', '101.0000', '16.0000', '117.0000']);
    });

    it('a peso customer of a dollar entity gets a draft in pesos', async () => {
      const customer = await customerOf(us, 'MXN');
      const r = await pedir(usSrv, 'POST', '/v1/invoices', body(us, customer.id));
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect((r.body as unknown as Created).data.currency_code).toBe('MXN');
    });

    it('a customer stored with no currency leaves the entity\'s', async () => {
      const customer = await customerOf(mx, '');
      const r = await pedir(mxSrv, 'POST', '/v1/invoices', mxBody(mx, customer.id));
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const { data } = r.body as unknown as Created;
      expect([data.currency_code, data.total_amount]).toEqual(['MXN', '116.5800']);
    });

    it('a blank currency_code counts as none: the customer\'s, where it used to answer 500', async () => {
      const customer = await customerOf(mx, 'USD');
      const r = await pedir(mxSrv, 'POST', '/v1/invoices', mxBody(mx, customer.id, { currency_code: '   ' }));
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect((r.body as unknown as Created).data.currency_code).toBe('USD');
    });

    it('a stated currency is kept, over the customer\'s, and an invoice stored before keeps its own', async () => {
      const customer = await customerOf(mx, 'USD');
      const before = await pedir(mxSrv, 'POST', '/v1/invoices', mxBody(mx, customer.id, { currency_code: 'MXN' }));
      expect(before.status, JSON.stringify(before.body)).toBe(201);
      const beforeId = (before.body as unknown as Created).data.id;

      const r = await pedir(mxSrv, 'POST', '/v1/invoices', mxBody(mx, customer.id, { currency_code: 'EUR' }));
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect((r.body as unknown as Created).data.currency_code).toBe('EUR');
      await pedir(mxSrv, 'POST', '/v1/invoices', mxBody(mx, customer.id));
      expect(await stored(beforeId)).toBe('MXN');
    });
  });

  describe('the two doors reach the same currency', () => {
    it('a dollar customer of a peso entity: dollars by REST and by invoice create', async () => {
      const customer = await customerOf(mx, 'USD');
      const rest = await pedir(mxSrv, 'POST', '/v1/invoices', mxBody(mx, customer.id));
      expect(rest.status, JSON.stringify(rest.body)).toBe(201);
      const cli = await invoiceCreate(mx, customer.number, ['--payment-method', 'PUE']);
      expect([(rest.body as unknown as Created).data.currency_code, cli.currency_code]).toEqual(['USD', 'USD']);
    });

    it('a customer with no currency: the entity\'s by REST and by invoice create', async () => {
      const customer = await customerOf(us, '');
      const rest = await pedir(usSrv, 'POST', '/v1/invoices', body(us, customer.id));
      expect(rest.status, JSON.stringify(rest.body)).toBe(201);
      const cli = await invoiceCreate(us, customer.number);
      expect([(rest.body as unknown as Created).data.currency_code, cli.currency_code]).toEqual(['USD', 'USD']);
    });

    it('invoice create for a customer stored blank no longer passes the spaces on as a currency', async () => {
      const customer = await customerOf(mx, '');
      const cli = await invoiceCreate(mx, customer.number, ['--payment-method', 'PUE']);
      expect(cli.currency_code).toBe('MXN');
      expect(await stored(cli.id)).toBe('MXN');
    });
  });
});
