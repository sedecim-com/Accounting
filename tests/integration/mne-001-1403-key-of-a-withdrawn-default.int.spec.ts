import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';
import { closeDatabase, query } from '../../src/database/connection.js';
import { config } from '../../src/config/index.js';
import { bootstrap } from '../../src/index.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { blockchainOrchestrator } from '../../src/services/blockchain/orchestrator.js';
import { logger } from '../../src/utils/logger.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { AUDIENCE, createFakeIdp, type FakeIdp } from '../gateway/helpers/fake-idp.js';
import { crearEntidadHermana, crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1403 (#1306) · THE RETRY OF A RECORDED POST, WHEN THE ENTITY THE
// SESSION HAS BY DEFAULT IS NO LONGER THE ONE IT WAS
//
// The hash of an `Idempotency-Key` holds the entity of the session, its first
// one when no header picks another. A payment made in Beta, named in the body,
// is recorded with Alfa in its hash. The answer must come back, with no second
// payment, when Alfa is taken away between the act and the retry, and when the
// record was made with another spelling of Alfa. It must never come back to
// whoever lost Beta, nor for a request that works on another entity.
//
// Over HTTP, against the API that `bootstrap()` builds, with real bills.
// ============================================================

let alfa: Fixture;
let beta: Fixture;
let delta: Fixture;
let other: Fixture;
let ana: string;
let server: Server;

const setList = (entities: string[], id = ana) =>
  query('UPDATE users SET accessible_entities = $2::jsonb WHERE id = $1', [id, JSON.stringify(entities)]);

const tokenOf = (entities: string[], of: { user: string; tenant: string } = { user: ana, tenant: alfa.tenantId }): string =>
  jwt.sign(
    { user_id: of.user, tenant_id: of.tenant, email: 'ana@example.test', roles: [], permissions: ['*'], entities, session_id: 's' },
    config.jwt.secret,
    { algorithm: 'HS256', expiresIn: '5m' }
  );

/** `body` is read: JSONB does not keep the order of the keys of a recorded answer. */
interface Answer { status: number; replayed: boolean; body: unknown }
async function send(method: string, path: string, how: { token: string; key?: string; header?: string; body?: unknown }): Promise<Answer> {
  const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${how.token}`,
      'content-type': 'application/json',
      ...(how.key && { 'Idempotency-Key': how.key }),
      ...(how.header && { 'x-entity-id': how.header }),
    },
    ...(how.body !== undefined && { body: JSON.stringify(how.body) }),
  });
  const text = await r.text();
  return { status: r.status, replayed: r.headers.get('idempotency-replayed') === 'true', body: text ? JSON.parse(text) : undefined };
}

/** A bill of 1 160.00 in `firm`, approved unless it is `draft`. */
async function bill(firm: Fixture, draft = false): Promise<{ vendorId: string; billId: string }> {
  const [vendorId, billId, mark] = [randomUUID(), randomUUID(), randomUUID().slice(0, 8)];
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, $3, 'Proveedor Sintético SA', 'PSI010101AA1', 'rfc', 'MXN', $4)`,
    [vendorId, firm.entityId, `V-${mark}`, firm.userId]
  );
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
       amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, terms)
     VALUES ($1, $2, $3, $4, $3, 1000, 160, 1160, 1160, 0, 'MXN', $5, $5, 'draft', $6, 'PUE')`,
    [billId, firm.entityId, `BILL-${mark}`, vendorId, fechaEnPeriodo(), firm.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1, $2, 1, $3, 'Servicio', 1, 1000, 1000, 160, 1160)`,
    [randomUUID(), billId, firm.roles.gasto]
  );
  if (!draft) await approveBill(billId, firm.userId, { entityId: firm.entityId });
  return { vendorId, billId };
}

/** The body of a payment against that bill, in its entity. */
const paymentOf = (firm: Fixture, of: { vendorId: string; billId: string }, amount = '500.00') => ({
  entity_id: firm.entityId,
  vendor_id: of.vendorId,
  payment_amount: amount,
  payment_method: 'spei',
  payment_date: fechaEnPeriodo().toISOString().slice(0, 10),
  applications: [{ bill_id: of.billId, amount_applied: amount }],
});
const PAY = '/v1/bills/payments';
const paid = async (vendorId: string): Promise<number> =>
  Number((await query<{ n: string }>('SELECT count(*) AS n FROM vendor_payments WHERE vendor_id = $1', [vendorId])).rows[0].n);

const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted)
    : v !== null && typeof v === 'object'
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)]))
      : v;
/** The hash `develop` writes: the entity of the session goes in as the token or the header spelled it. */
const hashOf = (entity: string | null, body: unknown = {}, params: unknown = {}): string =>
  createHash('sha256').update(JSON.stringify([sorted(body), params, {}, entity])).digest('hex');
/** Leaves the record of `key` as `develop` left it for a session whose entity was spelled so. */
async function storedByDevelop(key: string, before: string | null, spelled: string | null, body?: unknown, params?: unknown): Promise<void> {
  const row = await query<{ payload_hash: string }>('SELECT payload_hash FROM idempotency_keys WHERE clave = $1', [key]);
  // The formula of this spec is the one of the store: it gives the hash of the row there is.
  expect(row.rows.map((r) => r.payload_hash)).toEqual([hashOf(before, body, params)]);
  await query('UPDATE idempotency_keys SET payload_hash = $2, entity_id = $3 WHERE clave = $1', [key, hashOf(spelled, body, params), spelled]);
}
const spellings = (id: string): string[] => {
  const bare = id.replaceAll('-', '');
  return [id, bare, bare.replace(/(.{4})(?=.)/g, '$1-')].flatMap((s) => [s, s.toUpperCase(), `{${s}}`, `{${s.toUpperCase()}}`]);
};
/** One capital: no list of usual spellings has it. */
const mixed = (id: string): string => id.replace(/[a-f]/, (c) => c.toUpperCase());

beforeAll(async () => {
  alfa = await crearInquilino('Alfa Reintentos');
  beta = await crearEntidadHermana(alfa, 'Beta Reintentos');
  delta = await crearEntidadHermana(alfa, 'Delta Reintentos');
  other = await crearInquilino('Gamma Ajena');
  ana = randomUUID();
  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, roles, permissions, accessible_entities)
     VALUES ($1, $2, $3, 'x', '[]', '["*"]', '[]')`,
    [ana, alfa.tenantId, `ana-${ana.slice(0, 8)}@example.test`]
  );
  server = createServer(await bootstrap());
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
}, 180_000);

afterAll(async () => {
  await new Promise<void>((ok) => server.close(() => ok()));
  await drainAttestations();
  await closeDatabase();
});

beforeEach(() => setList([alfa.entityId, beta.entityId]));

describe('a payment in Beta, named in the body, with Alfa first in the token', () => {
  it('is answered again and not made again when Alfa is taken away; another amount and a person without Beta are refused', async () => {
    const token = tokenOf([alfa.entityId, beta.entityId]);
    const key = randomUUID();
    const of = await bill(beta);
    const body = paymentOf(beta, of);
    const first = await send('POST', PAY, { token, key, body });
    expect(first, JSON.stringify(first.body)).toMatchObject({ status: 201, replayed: false });

    await setList([beta.entityId]);
    expect(await send('POST', PAY, { token, key, body })).toEqual({ ...first, replayed: true });
    // A header that picks Beta names the same entity as the body.
    expect(await send('POST', PAY, { token, key, body, header: beta.entityId })).toEqual({ ...first, replayed: true });
    expect((await send('POST', PAY, { token, key, body: paymentOf(beta, of, '400.00') })).status).toBe(409);
    expect((await send('POST', PAY, { token, key, body: { ...body, entity_id: alfa.entityId } })).status).toBe(403);

    // Beta taken away, with Alfa in force or not: refused, and nothing of the answer shows.
    for (const left of [[alfa.entityId], []]) {
      await setList(left);
      const refused = await send('POST', PAY, { token, key, body });
      expect(refused).toMatchObject({ status: 403, replayed: false });
      expect(JSON.stringify(refused.body)).not.toContain((first.body as { data: { payment_number: string } }).data.payment_number);
    }
    expect(await paid(of.vendorId)).toBe(1);

    // The same key in another firm is another act.
    const theirs = await bill(other);
    await setList([other.entityId], other.userId);
    const stranger = tokenOf([other.entityId], { user: other.userId, tenant: other.tenantId });
    expect(await send('POST', PAY, { token: stranger, key, body: paymentOf(other, theirs) })).toMatchObject({ status: 201, replayed: false });
    expect(await paid(theirs.vendorId)).toBe(1);
  }, 300_000);

  it('is answered again from a record of develop, however that session spelled Alfa, with Alfa in force and taken away', async () => {
    const of = await bill(beta);
    const token = tokenOf([alfa.entityId, beta.entityId]);
    const body = paymentOf(beta, of, '10.00');
    const key = randomUUID();
    const first = await send('POST', PAY, { token, key, body });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    let before = alfa.entityId;
    for (const [i, spelled] of spellings(alfa.entityId).entries()) {
      await storedByDevelop(key, before, spelled, body);
      before = spelled;
      await setList(i % 2 === 0 ? [alfa.entityId, beta.entityId] : [beta.entityId]);
      expect(await send('POST', PAY, { token, key, body }), spelled).toEqual({ ...first, replayed: true });
    }
    // Any other spelling is recognised while the token still has it.
    const odd = mixed(alfa.entityId);
    expect(spellings(alfa.entityId)).not.toContain(odd);
    await storedByDevelop(key, before, odd, body);
    expect(await send('POST', PAY, { token: tokenOf([odd, beta.entityId]), key, body })).toEqual({ ...first, replayed: true });
    expect((await send('POST', PAY, { token, key, body: paymentOf(beta, of, '11.00') })).status).toBe(409);
    expect(await paid(of.vendorId)).toBe(1);
  }, 300_000);
});

describe('an act whose entity is only the one of the session', () => {
  it('is answered again to a request that works on that entity, and to no other', async () => {
    const [a, b] = [alfa.entityId, beta.entityId];
    const { billId } = await bill(alfa, true);
    const path = `/v1/bills/${billId}/approve`;
    const key = randomUUID();
    const first = await send('POST', path, { token: tokenOf([a, b]), key });
    expect(first, JSON.stringify(first.body)).toMatchObject({ status: 200, replayed: false });
    const replayed = { ...first, replayed: true };
    let before = a;
    for (const spelled of [a, a.toUpperCase(), `{${a}}`]) {
      await storedByDevelop(key, before, spelled, {}, { id: billId });
      before = spelled;
      expect(await send('POST', path, { token: tokenOf([a, b]), key }), spelled).toEqual(replayed);
      expect(await send('POST', path, { token: tokenOf([b, a]), key, header: a }), spelled).toEqual(replayed);
      // The first of this token is Beta, and so is the one of this header.
      for (const how of [{ token: tokenOf([b, a]) }, { token: tokenOf([a, b]), header: b }]) {
        const conflict = await send('POST', path, { ...how, key });
        expect(conflict, spelled).toMatchObject({ status: 409, replayed: false });
        expect(JSON.stringify(conflict.body)).not.toContain(billId);
      }
    }
    // A record that names no entity proves none.
    await storedByDevelop(key, before, null, {}, { id: billId });
    expect((await send('POST', path, { token: tokenOf([a, b]), key })).status).toBe(409);
    await storedByDevelop(key, null, a, {}, { id: billId });
    await setList([b]);
    expect((await send('POST', path, { token: tokenOf([a, b]), key })).status).toBe(403);
    expect((await send('POST', path, { token: tokenOf([a, b]), key, header: a })).status).toBe(403);
    expect((await send('POST', path, { token: tokenOf([a, b]), key, header: b })).status).toBe(409);
  }, 300_000);
});

describe('the two routes with a guard of their own, which read the entity of the body alone', () => {
  it.each(['commit-period', 'publish-aggregates'] as const)('%s: its handler and the end of the request log the entity of the body, also when it is repeated', async (route) => {
    const [a, b] = [alfa.entityId, beta.entityId];
    const lines: Array<{ message: unknown; entity_id?: string; path?: string }> = [];
    const [transport] = logger.transports;
    const write = transport.log!.bind(transport);
    transport.log = (info, next) => { lines.push(info as (typeof lines)[number]); next(); };
    const act = vi.spyOn(blockchainOrchestrator, route === 'commit-period' ? 'commitPeriod' : 'publishAggregates').mockImplementation(async () => {
      logger.info('the act of the route');
      return { done: true } as never;
    });
    const path = `/v1/admin/blockchain/${route}`;
    /** What the request answers, and the entity on each line of its log. */
    const logged = async (how: Parameters<typeof send>[2]) => {
      lines.length = 0;
      const { status, replayed } = await send('POST', path, how);
      const ends = () => lines.filter((l) => l.message === 'http_request' && l.path === path);
      for (let i = 0; i < 100 && ends().length === 0; i += 1) await new Promise((ok) => setTimeout(ok, 20));
      return { status, replayed, handler: lines.filter((l) => l.message === 'the act of the route').map((l) => l.entity_id), end: ends().map((l) => l.entity_id) };
    };
    try {
      const token = tokenOf([a, b]);
      for (const spelled of [b, b.toUpperCase(), `{${b}}`, b.replaceAll('-', '')]) {
        for (const header of [undefined, a, b]) {
          const body = { entity_id: spelled, period_id: beta.periodos[8] };
          const how = { token, key: randomUUID(), body, ...(header && { header }) };
          expect(await logged(how), `${spelled} ${header}`).toEqual({ status: 200, replayed: false, handler: [b], end: [b] });
          expect(await logged(how), `${spelled} ${header}`).toEqual({ status: 200, replayed: true, handler: [], end: [b] });
          // The record is the one of develop: the entity of the session, and the payload as it came.
          const session = header ?? a;
          expect((await query('SELECT entity_id, payload_hash FROM idempotency_keys WHERE clave = $1', [how.key])).rows).toEqual([
            { entity_id: session, payload_hash: hashOf(session, body) },
          ]);
          expect(await logged({ token, body, ...(header && { header }) })).toEqual({ status: 200, replayed: false, handler: [b], end: [b] });
        }
      }
      // A retry after Alfa was taken away works on Beta too; whoever lost Beta is refused, and nothing says they worked on it.
      const how = { token: tokenOf([a, b]), key: randomUUID(), body: { entity_id: b, period_id: beta.periodos[8] } };
      expect((await logged(how)).status).toBe(200);
      await setList([b]);
      expect(await logged(how)).toEqual({ status: 200, replayed: true, handler: [], end: [b] });
      await setList([a]);
      expect(await logged(how)).toEqual({ status: 403, replayed: false, handler: [], end: [a] });
    } finally {
      act.mockRestore();
      transport.log = write;
    }
  }, 300_000);
});

describe('an approval whose body has a list where the entity goes, which no schema refuses there', () => {
  it('is of the entity of the session, never of the one in the list, and so is its repeated answer', async () => {
    const [a, b] = [alfa.entityId, beta.entityId];
    const token = tokenOf([a, b]);
    const [ours, theirs] = [await bill(alfa, true), await bill(beta, true)];
    const statusOf = async (id: string): Promise<string> =>
      (await query<{ status: string }>('SELECT status FROM bills WHERE id = $1', [id])).rows[0].status;
    const body = { entity_id: [b] };
    const of = (billId: string) => `/v1/bills/${billId}/approve`;

    // Beta's bill is not reached through a list that names Beta.
    expect((await send('POST', of(theirs.billId), { token, key: randomUUID(), body })).status).toBe(404);
    expect(await statusOf(theirs.billId)).toBe('draft');

    const key = randomUUID();
    const first = await send('POST', of(ours.billId), { token, key, body });
    expect(first, JSON.stringify(first.body)).toMatchObject({ status: 200, replayed: false });
    expect((await query('SELECT entity_id FROM idempotency_keys WHERE clave = $1', [key])).rows).toEqual([{ entity_id: a }]);
    // As develop recorded it: answered to who works on Alfa, and to nobody working on Beta.
    await storedByDevelop(key, a, a.toUpperCase(), body, { id: ours.billId });
    expect(await send('POST', of(ours.billId), { token, key, body })).toEqual({ ...first, replayed: true });
    for (const how of [{ token, header: b }, { token: tokenOf([b, a]) }]) {
      const conflict = await send('POST', of(ours.billId), { ...how, key, body });
      expect(conflict).toMatchObject({ status: 409, replayed: false });
      expect(JSON.stringify(conflict.body)).not.toContain(ours.billId);
    }
    // Alfa taken away: the list does not name the entity to work on.
    await setList([b]);
    expect(await send('POST', of(ours.billId), { token, key, body })).toMatchObject({ status: 403, replayed: false });
  }, 300_000);
});

describe('a session of the identity provider, whose entities are the ones its person has now', () => {
  const saved = { issuer: config.auth.issuer, audience: config.auth.audience, provider: config.auth.provider, tenantId: config.auth.tenantId };
  let idp: FakeIdp;
  let token: string;

  beforeAll(async () => {
    idp = await createFakeIdp();
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', ((input: string | URL | globalThis.Request, init?: RequestInit) =>
      (input instanceof globalThis.Request ? input.url : String(input)).startsWith(idp.issuer) ? idp.fetch(input, init) : real(input, init)) as typeof fetch);
    Object.assign(config.auth, { issuer: idp.issuer, audience: AUDIENCE, provider: 'retry-spec', tenantId: alfa.tenantId });
    await query(
      `INSERT INTO identities (id, user_id, provider, subject, issuer, email, email_verified) VALUES ($1, $2, 'retry-spec', $3, $4, 'ana@example.test', true)`,
      [randomUUID(), ana, `s-${ana}`, idp.issuer]
    );
    token = await idp.signAccess({ sub: `s-${ana}` });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    Object.assign(config.auth, saved);
  });

  it('gets the answer of its payment in Beta when Alfa is taken away, and when the list spells Alfa in another way', async () => {
    const of = await bill(beta);
    const body = paymentOf(beta, of);
    const key = randomUUID();
    const first = await send('POST', PAY, { token, key, body });
    expect(first, JSON.stringify(first.body)).toMatchObject({ status: 201, replayed: false });
    // The first entity is now Beta, or a third one the payment has nothing to do with.
    for (const now of [[beta.entityId], [delta.entityId, beta.entityId]]) {
      await setList(now);
      expect(await send('POST', PAY, { token, key, body })).toEqual({ ...first, replayed: true });
    }
    const odd = mixed(alfa.entityId);
    await storedByDevelop(key, alfa.entityId, odd, body);
    await setList([odd, beta.entityId]);
    expect(await send('POST', PAY, { token, key, body })).toEqual({ ...first, replayed: true });
    // The stated limit: nothing carries that spelling now, so the record cannot be proved to be
    // of this act. A conflict, and never a second payment, whether the list was tidied or cut.
    for (const now of [[alfa.entityId, beta.entityId], [beta.entityId]]) {
      await setList(now);
      expect(await send('POST', PAY, { token, key, body })).toMatchObject({ status: 409, replayed: false });
    }
    await setList([alfa.entityId]);
    expect((await send('POST', PAY, { token, key, body })).status).toBe(403);
    expect(await paid(of.vendorId)).toBe(1);
  }, 300_000);

  it('gets the answer of an act whose route reads the entity of the body alone, whatever the first one is', async () => {
    const path = '/v1/admin/blockchain/publish-aggregates';
    const body = { entity_id: beta.entityId, period_id: beta.periodos[8] };
    const key = randomUUID();
    const first = await send('POST', path, { token, key, body });
    expect(first, JSON.stringify(first.body)).toMatchObject({ status: 200, replayed: false });
    await setList([delta.entityId, beta.entityId]);
    expect(await send('POST', path, { token, key, body })).toEqual({ ...first, replayed: true });
    await setList([alfa.entityId]);
    expect((await send('POST', path, { token, key, body })).status).toBe(403);
  }, 300_000);

  it('an act of the whole firm is answered again whichever entity comes first now; one of Alfa is not answered for Beta', async () => {
    const id = randomUUID();
    await query(
      `INSERT INTO webhook_subscriptions (id, tenant_id, url, secret, events) VALUES ($1, $2, 'https://example.com/hook', 'x', '{bill.approved}')`,
      [id, alfa.tenantId]
    );
    const { billId } = await bill(alfa, true);
    const [gone, approved] = [randomUUID(), randomUUID()];
    expect((await send('DELETE', `/v1/webhooks/${id}`, { token, key: gone })).status).toBe(204);
    expect((await send('POST', `/v1/bills/${billId}/approve`, { token, key: approved })).status).toBe(200);
    await setList([beta.entityId]);
    expect(await send('DELETE', `/v1/webhooks/${id}`, { token, key: gone })).toMatchObject({ status: 204, replayed: true });
    expect((await send('DELETE', `/v1/webhooks/${randomUUID()}`, { token, key: gone })).status).toBe(409);
    expect(await send('POST', `/v1/bills/${billId}/approve`, { token, key: approved })).toMatchObject({ status: 409, replayed: false });
  }, 300_000);
});
