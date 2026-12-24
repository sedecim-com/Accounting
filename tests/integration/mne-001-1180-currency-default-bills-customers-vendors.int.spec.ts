import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import billsRouter from '../../src/api/rest/routes/bills.js';
import customersRouter from '../../src/api/rest/routes/customers.js';
import vendorsRouter from '../../src/api/rest/routes/vendors.js';
import invoicesRouter from '../../src/api/rest/routes/invoices.js';

// ============================================================
// A BILL, A CUSTOMER OR A VENDOR CREATED WITH NO CURRENCY TAKES THE
// ENTITY'S FUNCTIONAL CURRENCY, NOT USD (MNE-001-1180 · #1296)
//
// What MNE-001-1022 left (PR #1247, «Out»): createBill, createCustomer and
// createVendor stored `currency_code || 'USD'`, and `currency_code` is
// optional on all three routes, so a customer created over REST with no
// currency in an entity kept in pesos was born in dollars, and so was the
// invoice POST /v1/invoices then drafted for it. Through the real routes,
// against a migrated Postgres: with no currency (absent or blank) each takes
// the entity's functional currency; a stated one is kept; nothing stored moves.
// ============================================================

interface Created { data: { id: string; currency_code: string } }

const mounts = (): Array<[string, typeof billsRouter]> => [
  ['/v1/bills', billsRouter],
  ['/v1/customers', customersRouter],
  ['/v1/vendors', vendorsRouter],
  ['/v1/invoices', invoicesRouter],
];

async function vendorIn(f: Fixture, currency: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, $3, 'Proveedor 1180', 'PRO180101AB1', 'rfc', $4, $5)`,
    [id, f.entityId, `V-1180-${id.slice(0, 8)}`, currency, f.userId]
  );
  return id;
}

const billBody = (f: Fixture, vendorId: string, extra: Record<string, unknown> = {}) => ({
  entity_id: f.entityId,
  vendor_id: vendorId,
  bill_date: fechaEnPeriodo(),
  due_date: fechaEnPeriodo(),
  lines: [{ account_id: f.cuentas['6100'], unit_price: '1000.00', tax_amount: '160.00' }],
  ...extra,
});

const customerBody = (f: Fixture, extra: Record<string, unknown> = {}) => ({
  entity_id: f.entityId,
  company_name: `Cliente 1180 ${uuidv4().slice(0, 8)}`,
  ...extra,
});

const vendorBody = (f: Fixture, extra: Record<string, unknown> = {}) => ({
  entity_id: f.entityId,
  company_name: `Proveedor 1180 ${uuidv4().slice(0, 8)}`,
  ...extra,
});

const storedIn = async (table: 'bills' | 'customers' | 'vendors' | 'invoices', id: string): Promise<string> =>
  (await query<{ currency_code: string }>(`SELECT currency_code FROM ${table} WHERE id = $1`, [id])).rows[0].currency_code;

const created = (r: { status: number; body: Record<string, unknown> }): Created['data'] => {
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return (r.body as unknown as Created).data;
};

describe('MNE-001-1180 · no currency means the entity\'s functional currency, never USD', () => {
  let mx: Fixture;
  let us: Fixture;
  let mxSrv: Servidor;
  let usSrv: Servidor;

  beforeAll(async () => {
    mx = await crearInquilino('MNE-001-1180 · books in pesos');
    us = await crearInquilino('MNE-001-1180 · books in dollars', { pais: 'US' });
    mxSrv = await levantar(mounts(), sesionDe(mx));
    usSrv = await levantar(mounts(), sesionDe(us));
  }, 180_000);

  afterAll(async () => {
    await mxSrv?.cerrar();
    await usSrv?.cerrar();
  });

  describe('POST /v1/bills', () => {
    it('a bill with no currency_code in a peso entity is stored in MXN', async () => {
      const bill = created(await pedir(mxSrv, 'POST', '/v1/bills', billBody(mx, await vendorIn(mx, 'MXN'))));
      expect(bill.currency_code).toBe('MXN');
      expect(await storedIn('bills', bill.id)).toBe('MXN');
    });

    it('a blank currency_code counts as none', async () => {
      const bill = created(await pedir(mxSrv, 'POST', '/v1/bills', billBody(mx, await vendorIn(mx, 'MXN'), { currency_code: '   ' })));
      expect(await storedIn('bills', bill.id)).toBe('MXN');
    });

    it('a stated currency is kept, and a bill stored before keeps its own', async () => {
      const vendor = await vendorIn(mx, 'MXN');
      const before = created(await pedir(mxSrv, 'POST', '/v1/bills', billBody(mx, vendor, { currency_code: 'USD', exchange_rate: '18.50' })));
      created(await pedir(mxSrv, 'POST', '/v1/bills', billBody(mx, vendor)));
      expect(before.currency_code).toBe('USD');
      expect(await storedIn('bills', before.id)).toBe('USD');
    });

    it('in an entity kept in dollars it is the entity\'s currency, not a literal', async () => {
      const bill = created(await pedir(usSrv, 'POST', '/v1/bills', billBody(us, await vendorIn(us, 'USD'))));
      expect(bill.currency_code).toBe('USD');
    });
  });

  describe('POST /v1/customers', () => {
    it('a customer with no currency_code in a peso entity is stored in MXN', async () => {
      const customer = created(await pedir(mxSrv, 'POST', '/v1/customers', customerBody(mx)));
      expect(customer.currency_code).toBe('MXN');
      expect(await storedIn('customers', customer.id)).toBe('MXN');
    });

    it('a blank currency_code counts as none', async () => {
      const customer = created(await pedir(mxSrv, 'POST', '/v1/customers', customerBody(mx, { currency_code: '   ' })));
      expect(await storedIn('customers', customer.id)).toBe('MXN');
    });

    it('and the invoice POST /v1/invoices drafts for it is in pesos, not dollars', async () => {
      const customer = created(await pedir(mxSrv, 'POST', '/v1/customers', customerBody(mx)));
      const invoice = created(await pedir(mxSrv, 'POST', '/v1/invoices', {
        entity_id: mx.entityId,
        customer_id: customer.id,
        invoice_date: fechaEnPeriodo(),
        due_date: fechaEnPeriodo(),
        cfdi_metodo_pago: 'PUE',
        lines: [{ unit_price: '100.00', tax_rate: '16', revenue_account_id: mx.cuentas['4100'] }],
      }));
      expect(invoice.currency_code).toBe('MXN');
      expect(await storedIn('invoices', invoice.id)).toBe('MXN');
    });

    it('a stated currency is kept, and a customer stored before keeps its own', async () => {
      const before = created(await pedir(mxSrv, 'POST', '/v1/customers', customerBody(mx, { currency_code: 'USD' })));
      created(await pedir(mxSrv, 'POST', '/v1/customers', customerBody(mx)));
      expect(await storedIn('customers', before.id)).toBe('USD');
    });

    it('in an entity kept in dollars it is the entity\'s currency, not a literal', async () => {
      const customer = created(await pedir(usSrv, 'POST', '/v1/customers', customerBody(us)));
      expect(customer.currency_code).toBe('USD');
    });
  });

  describe('POST /v1/vendors', () => {
    it('a vendor with no currency_code in a peso entity is stored in MXN', async () => {
      const vendor = created(await pedir(mxSrv, 'POST', '/v1/vendors', vendorBody(mx)));
      expect(vendor.currency_code).toBe('MXN');
      expect(await storedIn('vendors', vendor.id)).toBe('MXN');
    });

    it('a blank currency_code counts as none', async () => {
      const vendor = created(await pedir(mxSrv, 'POST', '/v1/vendors', vendorBody(mx, { currency_code: '   ' })));
      expect(await storedIn('vendors', vendor.id)).toBe('MXN');
    });

    it('a stated currency is kept, and a vendor stored before keeps its own', async () => {
      const before = created(await pedir(mxSrv, 'POST', '/v1/vendors', vendorBody(mx, { currency_code: 'USD' })));
      created(await pedir(mxSrv, 'POST', '/v1/vendors', vendorBody(mx)));
      expect(await storedIn('vendors', before.id)).toBe('USD');
    });

    it('in an entity kept in dollars it is the entity\'s currency, not a literal', async () => {
      const vendor = created(await pedir(usSrv, 'POST', '/v1/vendors', vendorBody(us)));
      expect(vendor.currency_code).toBe('USD');
    });
  });
});
