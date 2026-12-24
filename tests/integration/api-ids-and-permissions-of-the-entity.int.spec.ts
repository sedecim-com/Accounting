import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { closeDatabase, query, withTenant } from '../../src/database/connection.js';
import { bankAccountIn, crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Respuesta, type Servidor } from './helpers/servidor.js';
import { poolAsTheApp } from './helpers/as-the-app.js';
import { createVendor } from '../../src/services/ap/vendor-service.js';
import { createCustomer } from '../../src/services/ar/customer-service.js';
import { codePreRegistration } from '../../src/services/xml-ingestion/pre-registration-coding.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import journalEntries from '../../src/api/rest/routes/journal-entries.js';
import bills from '../../src/api/rest/routes/bills.js';
import invoices from '../../src/api/rest/routes/invoices.js';
import vendors from '../../src/api/rest/routes/vendors.js';
import customers from '../../src/api/rest/routes/customers.js';
import xmlIngestion from '../../src/api/rest/routes/xml-ingestion.js';
import blockchain from '../../src/api/rest/routes/blockchain.js';
import bankReconciliation from '../../src/api/rest/routes/bank-reconciliation.js';
import ai from '../../src/api/rest/routes/ai.js';
import { t } from '../../src/i18n/index.js';
import { permissionsOf } from '../../src/auth/roles.js';

// ============================================================
// What a request may name, and what it must hold.
//
// Two entities of ONE tenant: row security bounds the tenant, so everything
// asked here is asked by the program itself. A document's counterparty and
// accounts belong to its entity; a pre-registration changes only while it is
// open to work, and a change takes its approval back; whatever posts asks for
// `journal_entries:post`; a recorded answer is given to a request its route
// would accept.
// ============================================================

let a: Fixture;
let b: Fixture;
let s: Servidor;
let own: { vendor: string; customer: string };
let sister: { vendor: string; customer: string };
const servers: Servidor[] = [];

const ROUTERS: Parameters<typeof levantar>[0] = [
  ['/v1/journal-entries', journalEntries],
  ['/v1/bills', bills],
  ['/v1/invoices', invoices],
  ['/v1/vendors', vendors],
  ['/v1/customers', customers],
  ['/v1/admin/blockchain', blockchain],
  ['/v1/ai', ai],
  ['/v1/bank-accounts', bankReconciliation],
  ['/v1', xmlIngestion],
];

async function serve(permissions?: string[], entities?: string[]): Promise<Servidor> {
  const server = await levantar(ROUTERS, { ...sesionDe(a, entities), ...(permissions ? { permissions } : {}) });
  servers.push(server);
  return server;
}

const parties = async (f: Fixture): Promise<{ vendor: string; customer: string }> => ({
  vendor: (await createVendor({ entity_id: f.entityId, company_name: 'Proveedor de prueba', created_by: f.userId })).id as string,
  customer: (await createCustomer({ entity_id: f.entityId, company_name: 'Cliente de prueba', created_by: f.userId })).id,
});

beforeAll(async () => {
  a = await crearInquilino('Ids of the entity');
  b = await crearEntidadHermana(a);
  own = await parties(a);
  sister = await parties(b);
  s = await serve();
}, 120_000);

afterAll(async () => {
  for (const server of servers) await server.cerrar();
  await closeDatabase();
});

const count = async (table: 'bills' | 'invoices' | 'journal_entries' | 'vendors' | 'customers' | 'processing_rules'): Promise<number> =>
  Number((await query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE entity_id = $1`, [a.entityId])).rows[0].n);

const dataOf = (r: Respuesta): Record<string, unknown> => r.body.data as Record<string, unknown>;

const entry = (account: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  entity_id: a.entityId,
  entry_date: '2026-08-15',
  description: 'Asiento de prueba',
  lines: [
    { account_id: account, debit_amount: '10.00', description: 'cargo' },
    { account_id: a.roles.banco, credit_amount: '10.00', description: 'abono' },
  ],
  ...extra,
});

const bill = (vendor: string, account: string): Record<string, unknown> => ({
  entity_id: a.entityId, vendor_id: vendor, bill_date: '2026-08-15', due_date: '2026-09-15',
  lines: [{ description: 'servicio', quantity: 1, unit_price: '100.00', account_id: account }],
});

const invoice = (customer: string, account: string): Record<string, unknown> => ({
  entity_id: a.entityId, customer_id: customer, invoice_date: '2026-08-15', due_date: '2026-09-15', cfdi_metodo_pago: 'PPD',
  lines: [{ description: 'servicio', quantity: 1, unit_price: '100.00', vat_regime: '16', revenue_account_id: account }],
});

describe("a document's counterparty and accounts belong to its entity", () => {
  it.each([
    ['the vendor of a bill', 'bills', '/v1/bills', () => bill(sister.vendor, a.roles.gasto)],
    ['the account of a bill line', 'bills', '/v1/bills', () => bill(own.vendor, b.roles.gasto)],
    ['the customer of an invoice', 'invoices', '/v1/invoices', () => invoice(sister.customer, a.roles.ingreso)],
    ['the account of an invoice line', 'invoices', '/v1/invoices', () => invoice(own.customer, b.roles.ingreso)],
    ['the account of a draft entry', 'journal_entries', '/v1/journal-entries', () => entry(b.roles.gasto)],
    ['the default account of a vendor', 'vendors', '/v1/vendors',
      () => ({ entity_id: a.entityId, company_name: 'Otro', default_expense_account_id: b.roles.gasto })],
    ['the account a processing rule sets', 'processing_rules', '/v1/processing-rules',
      () => ({
        rule_name: 'Regla', rule_type: 'account_mapping',
        conditions: { emisor_rfc: 'SIN060101AB1' },
        actions: { set_account: b.roles.gasto },
      })],
  ] as const)('%s of another entity is not found, and nothing is written', async (_what, table, path, body) => {
    const before = await count(table);
    const r = await pedir(s, 'POST', path, body());
    expect(r.status).toBe(404);
    expect(await count(table)).toBe(before);
  });

  it('those of its own entity are accepted', async () => {
    expect((await pedir(s, 'POST', '/v1/bills', bill(own.vendor, a.roles.gasto))).status).toBe(201);
    expect((await pedir(s, 'POST', '/v1/invoices', invoice(own.customer, a.roles.ingreso))).status).toBe(201);
    expect((await pedir(s, 'POST', '/v1/journal-entries', entry(a.roles.gasto))).status).toBe(201);
  });

  it('the services ask it too, of the default accounts of a vendor and of a customer', async () => {
    await expect(createCustomer({
      entity_id: a.entityId, company_name: 'Otro', created_by: a.userId, default_ar_account_id: b.roles.cxc,
    })).rejects.toMatchObject({ statusCode: 404 });
    await expect(createVendor({
      entity_id: a.entityId, company_name: 'Otro', created_by: a.userId, default_expense_account_id: b.roles.gasto,
    })).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('the answers about a vendor', () => {
  it('never carry the encrypted bank columns, and say whether there are any', async () => {
    const created = await pedir(s, 'POST', '/v1/vendors', { entity_id: a.entityId, company_name: 'Con banco' });
    const id = dataOf(created).id as string;
    await query(
      `UPDATE vendors SET bank_account_number_encrypted = 'x', clabe_encrypted = 'x' WHERE id = $1 AND entity_id = $2`,
      [id, a.entityId]
    );
    const one = dataOf(await pedir(s, 'GET', `/v1/vendors/${id}`));
    const patched = dataOf(await pedir(s, 'PATCH', `/v1/vendors/${id}`, { notes: 'nota' }));
    const list = (await pedir(s, 'GET', '/v1/vendors?per_page=100')).body.data as Array<Record<string, unknown>>;
    for (const row of [dataOf(created), one, patched, ...list]) {
      expect(Object.keys(row).filter((k) => k.endsWith('_encrypted'))).toEqual([]);
    }
    expect(one.bank_details_on_file).toBe(true);
  });
});

async function preRegistration(over: { status?: string; approved?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  const { status = 'ready', approved = false } = over;
  await query(
    `INSERT INTO pre_registrations (id, entity_id, source_type, document_type, vendor_id, document_date, due_date,
        currency_code, subtotal, tax_amount, total_amount, lines, requires_approval, approval_status,
        approved_by, approved_at, status, external_reference)
     VALUES ($1, $2, 'manual', 'bill', $3, '2026-08-20', '2026-09-20', 'MXN', 500, 0, 500, $4::jsonb, true, $5,
        $6, CASE WHEN $6::uuid IS NULL THEN NULL ELSE NOW() END, $7, $8)`,
    [id, a.entityId, own.vendor, JSON.stringify(linesOn(a.roles.gasto)), approved ? 'approved' : 'pending',
      approved ? a.userId : null, status, id.slice(0, 8)]
  );
  return id;
}

const linesOn = (account: string): Array<Record<string, unknown>> => [
  { line_number: 1, descripcion: 'servicio', cantidad: 1, valor_unitario: 500, importe: 500, account_id: account },
];

const stored = async (id: string): Promise<Record<string, unknown>> =>
  (await query<Record<string, unknown>>(
    `SELECT status, approval_status, approved_by, approved_at, vendor_id, notes FROM pre_registrations WHERE id = $1`, [id]
  )).rows[0];

describe('PATCH /v1/pre-registrations/:id', () => {
  it.each([
    ['the vendor', () => ({ vendor_id: sister.vendor })],
    ['the default account', () => ({ default_account_id: b.roles.gasto })],
    ['the account of a line', () => ({ lines: linesOn(b.roles.gasto) })],
  ])('%s of another entity is not found', async (_what, patch) => {
    const id = await preRegistration({ approved: true });
    const before = await stored(id);
    expect((await pedir(s, 'PATCH', `/v1/pre-registrations/${id}`, patch())).status).toBe(404);
    expect(await stored(id)).toEqual(before);
  });

  it.each(['processing', 'completed', 'rejected'])('a document in %s does not change', async (status) => {
    const id = await preRegistration({ status, approved: true });
    const before = await stored(id);
    const r = await pedir(s, 'PATCH', `/v1/pre-registrations/${id}`, { notes: 'tarde' });
    expect(r.status).toBe(409);
    expect(await stored(id)).toEqual(before);
  });

  it('a change of what was approved returns the approval to pending; a note does not', async () => {
    const id = await preRegistration({ approved: true });
    expect((await pedir(s, 'PATCH', `/v1/pre-registrations/${id}`, { notes: 'nota', vendor_id: own.vendor })).status).toBe(200);
    expect(await stored(id)).toMatchObject({ approval_status: 'approved', approved_by: a.userId });

    const r = await pedir(s, 'PATCH', `/v1/pre-registrations/${id}`, { lines: linesOn(a.roles.banco) });
    expect(r.status).toBe(200);
    expect(await stored(id)).toMatchObject({ approval_status: 'pending', approved_by: null, approved_at: null });
  });
});

describe('the other writers of an approved pre-registration', () => {
  it('coding a line as `bill inbox edit` does returns the approval to pending; the same coding does not', async () => {
    const id = await preRegistration({ approved: true });
    await codePreRegistration(a.entityId, id, { line: { lineNumber: 1, accountId: a.roles.gasto } });
    expect(await stored(id)).toMatchObject({ approval_status: 'approved', approved_by: a.userId });
    await codePreRegistration(a.entityId, id, { line: { lineNumber: 1, accountId: a.cuentas[otherExpense()] } });
    expect(await stored(id)).toMatchObject({ approval_status: 'pending', approved_by: null, approved_at: null });
  });

  it('a rule that codes a reprocessed document anew returns it to pending; one that changes nothing does not', async () => {
    const id = await preRegistration({ approved: true });
    const service = new PreRegistrationService() as unknown as {
      applyRuleActions(row: unknown, actions: Record<string, unknown>, results: unknown[]): Promise<unknown>;
    };
    const row = async (): Promise<unknown> => (await query('SELECT * FROM pre_registrations WHERE id = $1', [id])).rows[0];
    await service.applyRuleActions(await row(), {}, []);
    expect(await stored(id)).toMatchObject({ approval_status: 'approved', approved_by: a.userId });
    await service.applyRuleActions(await row(), { set_account: a.cuentas[otherExpense()] }, []);
    expect(await stored(id)).toMatchObject({ approval_status: 'pending', approved_by: null, approved_at: null });
  });
});

/** Any other account of the entity a line can be coded to. */
const otherExpense = (): string =>
  Object.keys(a.cuentas).find((code) => /^6\d*[1-9]/.test(code) && a.cuentas[code] !== a.roles.gasto) as string;

describe('rejecting a pre-registration', () => {
  it.each(['completed', 'rejected'])('one in %s stays as it is, alone and in bulk', async (status) => {
    const id = await preRegistration({ status, approved: true });
    const before = await stored(id);
    expect((await pedir(s, 'POST', `/v1/pre-registrations/${id}/reject`, { reason: 'tarde' })).status).toBe(409);
    const bulk = await pedir(s, 'POST', '/v1/pre-registrations/bulk', { ids: [id], action: 'reject', params: { reason: 'tarde' } });
    expect(JSON.stringify(bulk.body.data)).toContain('"status":"error"');
    expect(await stored(id)).toEqual(before);
  });

  it('one open to work is rejected, and no longer waits for a signature', async () => {
    const id = await preRegistration();
    expect((await pedir(s, 'POST', `/v1/pre-registrations/${id}/reject`, { reason: 'duplicada' })).status).toBe(200);
    expect(await stored(id)).toMatchObject({ status: 'rejected', approval_status: 'rejected' });
    expect((await pedir(s, 'POST', `/v1/pre-registrations/${randomUUID()}/reject`, { reason: 'x' })).status).toBe(404);
  });
});

describe('GET /v1/admin/blockchain/attestations', () => {
  it('without entity_id, answers those of the entities the caller may read', async () => {
    for (const f of [a, b]) {
      await query(
        `INSERT INTO blockchain_attestations (id, tenant_id, entity_id, source_type, source_id, entry_hash, commitment, status, is_simulated)
         VALUES ($1, $2, $3, 'journal_entry', $4, $5, 'x', 'confirmed', true)`,
        [randomUUID(), f.tenantId, f.entityId, randomUUID(), `0x${f.entityId.replace(/-/g, '').repeat(2)}`]
      );
    }
    const hashes = async (server: Servidor): Promise<string> =>
      JSON.stringify((await pedir(server, 'GET', '/v1/admin/blockchain/attestations')).body.data);
    const hashOf = (f: Fixture): string => f.entityId.replace(/-/g, '').repeat(2);

    const one = await hashes(s);
    expect(one).toContain(hashOf(a));
    expect(one).not.toContain(hashOf(b));
    expect(await hashes(await serve(undefined, [a.entityId, b.entityId]))).toContain(hashOf(b));
  });
});

describe('whatever posts asks for journal_entries:post', () => {
  const CREATE = ['journal_entries:read', 'journal_entries:create'];

  it('create alone saves a draft and does not post', async () => {
    const clerk = await serve(CREATE);
    expect((await pedir(clerk, 'POST', '/v1/journal-entries', entry(a.roles.gasto))).status).toBe(201);
    const before = await count('journal_entries');
    expect((await pedir(clerk, 'POST', '/v1/journal-entries', entry(a.roles.gasto, { auto_post: true }))).status).toBe(403);
    expect((await pedir(clerk, 'POST', `/v1/journal-entries/${randomUUID()}/reverse`, { reversal_date: '2026-08-20' })).status).toBe(403);
    expect((await pedir(clerk, 'POST', `/v1/ai/drafts/${randomUUID()}/approve`, {})).status).toBe(403);
    expect(await count('journal_entries')).toBe(before);
  });

  it('both permissions post', async () => {
    const accountant = await serve([...CREATE, 'journal_entries:post']);
    const r = await pedir(accountant, 'POST', '/v1/journal-entries', entry(a.roles.gasto, { auto_post: true }));
    expect(r.status).toBe(201);
    expect(dataOf(r).status).toBe('posted');
  });

  it('every built-in role that creates entries also posts them', () => {
    for (const role of ['owner', 'admin', 'controller', 'contador']) {
      const held = permissionsOf(role);
      expect(held.includes('*') || held.includes('journal_entries:post'), role).toBe(true);
    }
  });
});

describe('a recorded answer', () => {
  it('is given only to a request the route would accept', async () => {
    const key = { 'Idempotency-Key': randomUUID() };
    const body = entry(a.roles.gasto, { auto_post: true });
    const first = await pedir(s, 'POST', '/v1/journal-entries', body, key);
    expect(first.status).toBe(201);
    const again = await pedir(s, 'POST', '/v1/journal-entries', body, key);
    expect([again.status, again.repetida]).toEqual([201, true]);

    const reader = await pedir(await serve(['journal_entries:read']), 'POST', '/v1/journal-entries', body, key);
    expect([reader.status, reader.repetida]).toEqual([403, false]);
    const clerk = await pedir(await serve(['journal_entries:create']), 'POST', '/v1/journal-entries', body, key);
    expect([clerk.status, clerk.repetida]).toEqual([403, false]);
    const otherEntity = await pedir(await serve(undefined, [b.entityId]), 'POST', '/v1/journal-entries', body, key);
    expect([otherEntity.status, otherEntity.repetida]).toEqual([403, false]);
  });
});

describe('an item of a batch that fails in the database', () => {
  it('answers a general text, not what the database said', async () => {
    const account = await bankAccountIn(a, 'MXN');
    const r = await pedir(s, 'POST', `/v1/bank-accounts/${account}/import`, {
      transactions: [{ bank_transaction_id: 't-1', transaction_date: '2026-99-99', amount: '10.00', description: 'abono' }],
    });
    expect(r.status).toBe(200);
    expect(dataOf(r).imported).toBe(0);
    expect(dataOf(r).errors).toEqual([`Transaction t-1: ${t('error.INTERNAL_SERVER_ERROR.item', undefined, 'es')}`]);
  });
});

// Last: it closes the suite's pool and opens the application's.
describe('under the role the application connects with', () => {
  it('a pre-registration without a CFDI finds its accounts and posts', async () => {
    const id = await preRegistration({ approved: true });
    const restore = await poolAsTheApp();
    try {
      const r = await pedir(s, 'POST', `/v1/pre-registrations/${id}/process`, {});
      expect(JSON.stringify(r.body)).not.toContain('AP_ACCOUNT_MISSING');
      expect(r.status).toBe(200);
      const row = await withTenant(a.tenantId, () => stored(id));
      expect(row.status).toBe('completed');
    } finally {
      await restore();
    }
  });
});
