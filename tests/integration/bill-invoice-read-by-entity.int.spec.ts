import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import billsRouter from '../../src/api/rest/routes/bills.js';
import invoicesRouter from '../../src/api/rest/routes/invoices.js';

// ============================================================
// MNE-001-283 · ONE BILL AND ONE INVOICE ARE READ WITHIN AN ENTITY
//
// `GET /v1/bills/:id` and `GET /v1/invoices/:id` answer for the entity the
// request works on (`x-entity-id`, or the token's first): the document of
// another entity of the firm is a 404, the same one an unknown id gets.
// ============================================================

let own: Fixture;
let sibling: Fixture;
let onOwn: Servidor;
let onSibling: Servidor;

beforeAll(async () => {
  own = await crearInquilino('MNE-283 own');
  sibling = await crearEntidadHermana(own, 'MNE-283 sibling');
  const routes: Parameters<typeof levantar>[0] = [['/v1/bills', billsRouter], ['/v1/invoices', invoicesRouter]];
  // The accountant holds both entities and works on one at a time.
  const both = [own.entityId, sibling.entityId];
  onOwn = await levantar(routes, sesionDe(own, both));
  onSibling = await levantar(routes, sesionDe(sibling, both));
}, 120_000);

afterAll(async () => {
  await onOwn?.cerrar();
  await onSibling?.cerrar();
  await closeDatabase();
});

async function bill(f: Fixture): Promise<string> {
  const id = randomUUID();
  const vendor = randomUUID();
  const tag = id.slice(0, 8);
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,$3,'Vendor','CCC030303CC3','rfc','MXN',$4)`,
    [vendor, f.entityId, `V-${tag}`, f.userId]
  );
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount,
       total_amount, amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by)
     VALUES ($1,$2,$3,$4,$5,'100.00','16.00','116.00','116.00',0,'MXN',$6,$6,'draft',$7)`,
    [id, f.entityId, `BILL-${tag}`, vendor, `F-${tag}`, fechaEnPeriodo(), f.userId]
  );
  return id;
}

async function invoice(f: Fixture): Promise<string> {
  const id = randomUUID();
  const customer = randomUUID();
  const tag = id.slice(0, 8);
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1,$2,$3,'Customer','MXN',$4)`,
    [customer, f.entityId, `C-${tag}`, f.userId]
  );
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount,
       amount_due, amount_paid, currency_code, invoice_date, due_date, status, created_by)
     VALUES ($1,$2,$3,$4,'100.00','16.00','116.00','116.00',0,'MXN',$5,$5,'draft',$6)`,
    [id, f.entityId, `INV-${tag}`, customer, fechaEnPeriodo(), f.userId]
  );
  return id;
}

describe.each([
  ['bills', bill],
  ['invoices', invoice],
] as const)('GET /v1/%s/:id', (path, create) => {
  it('answers the document of the active entity, and of the other one once it is the active one', async () => {
    const id = await create(own);
    const other = await create(sibling);
    const read = await pedir(onOwn, 'GET', `/v1/${path}/${id}`);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.data).toMatchObject({ id, entity_id: own.entityId, lines: [] });
    expect((await pedir(onSibling, 'GET', `/v1/${path}/${other}`)).status).toBe(200);
  });

  it('answers the same 404 for the document of another entity as for an unknown id', async () => {
    const other = await create(sibling);
    const unknown = randomUUID();
    const a = await pedir(onOwn, 'GET', `/v1/${path}/${other}`);
    const b = await pedir(onOwn, 'GET', `/v1/${path}/${unknown}`);
    expect(a.status, JSON.stringify(a.body)).toBe(404);
    expect(b.status).toBe(404);
    const errors = (body: Record<string, unknown>, id: string): string => JSON.stringify(body.errors).split(id).join('<id>');
    expect(errors(a.body, other)).toBe(errors(b.body, unknown));
  });
});
