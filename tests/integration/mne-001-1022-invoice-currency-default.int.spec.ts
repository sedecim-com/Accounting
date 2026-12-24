import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import invoicesRouter from '../../src/api/rest/routes/invoices.js';

// ============================================================
// AN INVOICE WITH NO CURRENCY IS BORN IN THE ENTITY'S OWN
// (MNE-001-1022 · #1066)
//
// POST /v1/invoices reaches createInvoice without a currency: `currency_code`
// is optional in its schema. Before this task the service filled the gap with
// 'USD', so a Mexican entity's draft was born in dollars and could not be
// issued without a dollar rate. Since MNE-001-1166 the customer's currency
// comes first (its spec covers that); these customers keep their entity's
// currency, so the entity's is what each draft takes. Through the real route,
// against a migrated Postgres.
// ============================================================

interface Created { data: { id: string; currency_code: string; subtotal: string; tax_amount: string; total_amount: string } }

async function customerOf(f: Fixture, currency: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, payment_terms, currency_code, created_by)
     VALUES ($1, $2, $3, 'Cliente 1022', 'Net 30', $4, $5)`,
    [id, f.entityId, `C-1022-${id.slice(0, 8)}`, currency, f.userId]
  );
  return id;
}

const body = (f: Fixture, customerId: string, extra: Record<string, unknown> = {}) => ({
  entity_id: f.entityId,
  customer_id: customerId,
  invoice_date: fechaEnPeriodo(),
  due_date: fechaEnPeriodo(),
  // 10.01 at 16 %: 1.6016 of tax, stated 1.60 at the minor unit of either currency.
  lines: [{ unit_price: '10.01', tax_rate: '16', revenue_account_id: f.cuentas['4100'] }],
  ...extra,
});

/** On Mexican books the sale states its payment method (MNE-001-1334). */
const mxBody = (f: Fixture, customerId: string, extra: Record<string, unknown> = {}) => body(f, customerId, { cfdi_metodo_pago: 'PUE', ...extra });

const stored = async (invoiceId: string): Promise<string> =>
  (await query<{ currency_code: string }>('SELECT currency_code FROM invoices WHERE id = $1', [invoiceId])).rows[0].currency_code;

describe('MNE-001-1022 · POST /v1/invoices without currency_code', () => {
  let mx: Fixture;
  let us: Fixture;
  let mxSrv: Servidor;
  let usSrv: Servidor;
  let mxCustomer: string;
  let usCustomer: string;

  beforeAll(async () => {
    mx = await crearInquilino('MNE-001-1022 · books in pesos');
    us = await crearInquilino('MNE-001-1022 · books in dollars', { pais: 'US' });
    mxCustomer = await customerOf(mx, 'MXN');
    usCustomer = await customerOf(us, 'USD');
    mxSrv = await levantar([['/v1/invoices', invoicesRouter]], sesionDe(mx));
    usSrv = await levantar([['/v1/invoices', invoicesRouter]], sesionDe(us));
  }, 180_000);

  afterAll(async () => {
    await mxSrv?.cerrar();
    await usSrv?.cerrar();
  });

  it('a Mexican entity gets a draft in pesos, not in dollars, and an invoice stored before keeps its currency', async () => {
    const before = await pedir(mxSrv, 'POST', '/v1/invoices', mxBody(mx, mxCustomer, { currency_code: 'USD' }));
    expect(before.status, JSON.stringify(before.body)).toBe(201);
    const beforeId = (before.body as unknown as Created).data.id;

    const r = await pedir(mxSrv, 'POST', '/v1/invoices', mxBody(mx, mxCustomer));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const { data } = r.body as unknown as Created;
    expect(data.currency_code).toBe('MXN');
    expect([data.subtotal, data.tax_amount, data.total_amount]).toEqual(['10.0100', '1.6000', '11.6100']);
    expect(await stored(data.id)).toBe('MXN');
    expect(await stored(beforeId)).toBe('USD');
  });

  it('an entity kept in dollars still gets a draft in dollars', async () => {
    const r = await pedir(usSrv, 'POST', '/v1/invoices', body(us, usCustomer));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const { data } = r.body as unknown as Created;
    expect(data.currency_code).toBe('USD');
    expect(await stored(data.id)).toBe('USD');
  });

  it('a stated currency is kept as stated', async () => {
    const r = await pedir(mxSrv, 'POST', '/v1/invoices', mxBody(mx, mxCustomer, { currency_code: 'EUR' }));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((r.body as unknown as Created).data.currency_code).toBe('EUR');
  });
});
