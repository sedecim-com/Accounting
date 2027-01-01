import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { Router } from 'express';
import { closeDatabase, getClient, query } from '../../src/database/connection.js';
import { createInvoice, issueInvoice, voidInvoice } from '../../src/services/ar/invoice-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import invoicesRouter from '../../src/api/rest/routes/invoices.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';

// ============================================================
// MNE-001-1335 (#1531) · THE STAMP ASKS FOR AN ISSUED INVOICE WITH ITS ENTRY
//
// The stamp read the folio and nothing else, so a draft, a void invoice and
// one whose rate nobody had set reached the PAC. The PAC is always the double.
// 1,000.00 USD at 18.5000 = 18,500.00 pesos: the CFDI says TipoCambio 18.5.
// ============================================================

const DAY = '2026-07-20';

interface Answer { status: number; body: { errors?: Array<{ code: string; message: string }> } }

let mx: Fixture;
let usdBooks: Fixture;
let mxSrv: Servidor;
let usdSrv: Servidor;
const customers = new Map<string, string>();

async function ready(f: Fixture): Promise<Servidor> {
  await query(`UPDATE legal_entities SET tax_id = 'EKU9003173C9', tax_regime = '601', tax_postal_code = '06600' WHERE id = $1`, [f.entityId]);
  const id = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, tax_regime,
       tax_postal_code, uso_cfdi, payment_terms, currency_code, created_by)
     VALUES ($1, $2, $3, 'Cliente Sintetico', 'URE180429TM6', 'rfc', '601', '65000', 'G03', 'Net 30', 'MXN', $4)`,
    [id, f.entityId, `C-1335-${id.slice(0, 8)}`, f.userId]
  );
  customers.set(f.entityId, id);
  const invoices = Router();
  invoices.use(negotiateLocale, invoicesRouter);
  return levantar([['/v1/invoices', invoices]], { ...sesionDe(f), permissions: ['invoices:create'] });
}

/** 1,000.00 plus 16 % of VAT, as a draft. */
const draftOf = async (f: Fixture, currency = 'MXN'): Promise<{ id: string; number: string }> => {
  const { id, invoice_number: number } = await createInvoice({
    entity_id: f.entityId, customer_id: customers.get(f.entityId)!, invoice_date: DAY, due_date: DAY,
    currency_code: currency, cfdi_metodo_pago: 'PPD', created_by: f.userId,
    lines: [{
      revenue_account_id: f.cuentas['4100'], description: 'Servicio mensual', quantity: '1', unit_price: '1000.00',
      tax_rate: '16', cfdi_product_code: '84111506', cfdi_unit_code: 'E48',
    }],
  });
  return { id, number };
};
const issue = (f: Fixture, id: string) => issueInvoice(id, f.userId, { entityId: f.entityId, enforceStatusGuard: true });

const answer = () => ({
  uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(), no_certificado_sat: '0000',
  sello_sat: '', provider_used: 'test', simulado: false,
});
const pacAnswers = () => vi.spyOn(pacRouter, 'stamp').mockImplementation(async () => answer());

const stamp = (srv: Servidor, id: string, language = 'en') =>
  pedir(srv, 'POST', `/v1/invoices/${id}/cfdi/stamp`, {}, { 'accept-language': language }) as Promise<Answer>;
const said = (a: Answer): string => a.body.errors?.[0]?.message ?? '';
const stored = async (id: string) => (await query<{ status: string; uuid: string | null; cfdi: string | null; posted: boolean }>(
  `SELECT status, cfdi_uuid AS uuid, cfdi_status AS cfdi, journal_entry_id IS NOT NULL AS posted FROM invoices WHERE id = $1`, [id]
)).rows[0];

beforeAll(async () => {
  mx = await crearInquilino('MNE-001-1335 books in pesos', { runningYearOpen: true });
  mxSrv = await ready(mx);
  usdBooks = await crearInquilino('MNE-001-1335 Mexican books in dollars', { moneda: 'USD', runningYearOpen: true });
  usdSrv = await ready(usdBooks);
  await query(
    `INSERT INTO exchange_rates (id, from_currency, to_currency, rate, effective_date, source, rate_type, created_by)
     VALUES ($1, 'USD', 'MXN', '18.5000', $2, 'dof', 'spot', $3) ON CONFLICT DO NOTHING`,
    [uuidv4(), DAY, mx.userId]
  );
}, 240_000);

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await mxSrv?.cerrar();
  await usdSrv?.cerrar();
  await drainAttestations(3000);
  await closeDatabase();
});

describe('an invoice that is not issued and posted is refused before the PAC, saying what follows', () => {
  it('a draft: issue it first, in the language of the request; then it is stamped', async () => {
    const { id, number } = await draftOf(mx);
    const pac = pacAnswers();
    const en = await stamp(mxSrv, id);
    expect(en.status, JSON.stringify(en.body)).toBe(409);
    expect(said(en)).toContain(`Invoice ${number} was not stamped: it is a draft`);
    expect(said(en)).toContain(`invoice issue ${number}`);
    expect(said(await stamp(mxSrv, id, 'es'))).toContain(`La factura ${number} no se timbró: es un borrador`);
    expect(pac).not.toHaveBeenCalled();
    expect(await stored(id)).toEqual({ status: 'draft', uuid: null, cfdi: null, posted: false });

    await issue(mx, id);
    expect((await stamp(mxSrv, id)).status).toBe(200);
    expect(pac).toHaveBeenCalledTimes(1);
  });

  it.each(['void', 'cancelled'])('a %s one: make a new invoice', async (status) => {
    const { id, number } = await draftOf(mx);
    await issue(mx, id);
    if (status === 'void') await voidInvoice(id, mx.userId, { entityId: mx.entityId, reason: 'synthetic' });
    else await query(`UPDATE invoices SET status = 'cancelled' WHERE id = $1 AND entity_id = $2`, [id, mx.entityId]);
    const pac = pacAnswers();
    const refused = await stamp(mxSrv, id);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(said(refused)).toContain(`Invoice ${number} was not stamped: it is ${status}`);
    expect(said(refused)).toContain('invoice create');
    expect(pac).not.toHaveBeenCalled();
    expect(await stored(id)).toMatchObject({ status, uuid: null, cfdi: null });
  });

  it('one marked as sent with no entry behind it: `invoice issue` posts it, and then it is stamped', async () => {
    const { id, number } = await draftOf(mx);
    await query(`UPDATE invoices SET status = 'sent' WHERE id = $1 AND entity_id = $2`, [id, mx.entityId]);
    const pac = pacAnswers();
    const refused = await stamp(mxSrv, id);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(said(refused)).toContain(`Invoice ${number} was not stamped: it is sent and has no posted entry of its own`);
    expect(pac).not.toHaveBeenCalled();
    await issue(mx, id);
    expect((await stamp(mxSrv, id)).status).toBe(200);
  });

  it('the state is read with the row held: a void that commits while the stamp waits is seen', async () => {
    const { id } = await draftOf(mx);
    await issue(mx, id);
    const pac = pacAnswers();
    const other = await getClient();
    let waiting: Promise<Answer>;
    try {
      await other.query('BEGIN');
      await other.query(`UPDATE invoices SET status = 'void' WHERE id = $1`, [id]);
      waiting = stamp(mxSrv, id);
      const held = async () => Number((await query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
           AND query LIKE '%FROM invoices i%FOR NO KEY UPDATE OF i%'`
      )).rows[0].n) > 0;
      for (let i = 0; i < 200 && !(await held()); i++) await new Promise((r) => setTimeout(r, 25));
      await other.query('COMMIT');
    } finally {
      other.release();
    }
    const refused = await waiting;
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(said(refused)).toContain('it is void');
    expect(pac).not.toHaveBeenCalled();
  });
});

describe('the CFDI carries the rate its own entry was posted at', () => {
  it('1,000.00 USD posted at 18.5000: TipoCambio 18.5, whatever the row of the invoice says', async () => {
    const { id } = await draftOf(mx, 'USD');
    await issue(mx, id);
    // An invoice issued before MNE-001-081 kept the 1.0 of its capture on the row.
    await query('UPDATE invoices SET exchange_rate = 1 WHERE id = $1 AND entity_id = $2', [id, mx.entityId]);
    const pac = pacAnswers();
    const done = await stamp(mxSrv, id);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(pac.mock.calls[0][0]).toContain(' TipoCambio="18.5"');
    expect(pac.mock.calls[0][0]).toContain(' Moneda="USD"');
  });

  it('an invoice in another currency whose entry says no rate in pesos is refused by key, before the PAC', async () => {
    // Books in dollars: the entry of a sale in dollars converts nothing, so nothing says what a dollar was in pesos.
    const { id, number } = await draftOf(usdBooks, 'USD');
    await issue(usdBooks, id);
    const pac = pacAnswers();
    const refused = await stamp(usdSrv, id);
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(said(refused)).toContain(`Invoice ${number} is in USD and its entry says no exchange rate in pesos`);
    expect(pac).not.toHaveBeenCalled();
    expect(await stored(id)).toMatchObject({ status: 'sent', uuid: null, cfdi: null });
  });
});

it('a stamp the PAC refuses leaves the invoice posted and without a folio, and it can be asked again', async () => {
  const { id } = await draftOf(mx);
  await issue(mx, id);
  const before = await stored(id);
  vi.spyOn(pacRouter, 'stamp').mockRejectedValueOnce(new Error('the PAC did not answer'));
  expect((await stamp(mxSrv, id)).status).toBeGreaterThanOrEqual(500);
  expect(await stored(id)).toEqual(before);
  expect(before).toEqual({ status: 'sent', uuid: null, cfdi: null, posted: true });
  vi.restoreAllMocks();
  pacAnswers();
  expect((await stamp(mxSrv, id)).status).toBe(200);
  expect(await stored(id)).toMatchObject({ status: 'sent', cfdi: 'stamped', posted: true });
});
