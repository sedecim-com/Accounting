import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { recordCustomerPayment, unapplyCustomerPayment } from '../../src/services/payments/payment-service.js';
import { markInvoiceCfdiCancelled } from '../../src/services/sat/cfdi-status.js';
import { voidInvoice } from '../../src/services/ar/invoice-service.js';
import { ConflictError } from '../../src/utils/errors.js';
import { t } from '../../src/i18n/index.js';
import invoicesRouter from '../../src/api/rest/routes/invoices.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';

// ============================================================
// Decision review #1513 (15 Dec 2026) · THE REST VOID OF AN INVOICE KEEPS THE
// INCOME ITS CFDI STILL SUPPORTS.
//
// Income is obtained when the CFDI is issued (LISR art. 17 fr. I a), and an
// issued CFDI is cancelled only with the receiver's acceptance and a stated
// reason (CFF art. 29-A). POST /v1/invoices/:id/void opted out of the stamped
// and applied-cash guards that `invoice void` keeps, so the API reversed the
// revenue and output VAT of an invoice whose CFDI was still in force, and
// voided one with cash applied to it. Now both doors reach one rule in
// voidInvoice: refused by key while the CFDI is not recorded cancelled or
// cash is applied, voided once the SAT's cancellation is recorded and the
// cash is unapplied.
//
// The sale: the entity issues 10,000.00 + IVA 1,600.00 = 11,600.00, PPD, to a
// made-up customer, and it is registered by `cfdi post` (cfdi_status
// 'stamped'). Synthetic data only.
// ============================================================

const FIXTURE = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf8');
const FIXTURE_UUID = 'F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80';
const OWN_RFC = 'XAXX010101000';
const CUSTOMER_RFC = 'SIN060101AB1';
const IN_FORCE = 'error.RESOURCE_ALREADY_EXISTS.invoice.void_cfdi_in_force';
const CASH_APPLIED = 'error.RESOURCE_ALREADY_EXISTS.invoice.void_cash_applied';

const svc = new PreRegistrationService();
let f: Fixture;
let customerId: string;
let server: Servidor;

/** The fixture issued by the entity under a fresh UUID, for 10,000.00 + 1,600.00. */
function sale(uuid: string): string {
  return FIXTURE.replace(FIXTURE_UUID, uuid)
    .replace('Folio="2001"', `Folio="${uuid.slice(0, 8)}"`)
    .replace(`<cfdi:Emisor Rfc="${CUSTOMER_RFC}"`, `<cfdi:Emisor Rfc="${OWN_RFC}"`)
    .replace(`<cfdi:Receptor Rfc="${OWN_RFC}"`, `<cfdi:Receptor Rfc="${CUSTOMER_RFC}"`)
    .replace('SubTotal="8000.00" Total="9280.00"', 'SubTotal="10000.00" Total="11600.00"')
    .replace('ValorUnitario="8000.00" Importe="8000.00"', 'ValorUnitario="10000.00" Importe="10000.00"')
    .replace('TotalImpuestosTrasladados="1280.00"', 'TotalImpuestosTrasladados="1600.00"')
    .replace('Base="8000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="1280.00"',
      'Base="10000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="1600.00"');
}

/** The sale uploaded and posted by `cfdi post`: its invoice, its UUID and its number. */
async function issuedSale(): Promise<{ id: string; uuid: string; number: string; entryId: string }> {
  enterTenant(f.tenantId);
  const uuid = uuidv4().toUpperCase();
  await svc.processXMLUpload(f.entityId, sale(uuid), 'manual_upload', f.userId);
  const posted = await svc.postIssuedCfdiByHand({
    entityId: f.entityId, cfdiUuid: uuid, userId: f.userId, revenueAccountId: f.cuentas['4100'],
  });
  return { id: posted.invoice.id, uuid, number: posted.invoice.number, entryId: posted.entry.id };
}

/** What the invoice's own entry and its mirror leave in an account, credit positive. */
async function left(code: string, entryId: string): Promise<string> {
  const r = await query<{ net: string }>(
    `SELECT COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0)::numeric(19,2)::text AS net
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status = 'posted'
       JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND a.code = $2 AND (je.id = $3 OR je.reverses_entry_id = $3)`,
    [f.entityId, code, entryId]
  );
  return r.rows[0].net;
}

async function invoiceRow(id: string) {
  return (await query<{ status: string; cfdi_status: string | null }>(
    'SELECT status, cfdi_status FROM invoices WHERE id = $1 AND entity_id = $2', [id, f.entityId]
  )).rows[0];
}

const voidOverRest = (id: string, language: 'en' | 'es' = 'en') =>
  pedir(server, 'POST', `/v1/invoices/${id}/void`, { reason: 'billed twice' },
    { 'Idempotency-Key': uuidv4(), 'Accept-Language': language });

type ErrorBody = { errors: Array<{ code: string; message: string }> };

beforeAll(async () => {
  f = await crearInquilino('Review 1513 REST void');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'C-1513', 'Demo Corp MX', $3, 'rfc', 'MXN', $4)`,
    [customerId, f.entityId, CUSTOMER_RFC, f.userId]
  );
  server = await levantar([['/v1', Router().use(negotiateLocale)], ['/v1/invoices', invoicesRouter]], sesionDe(f));
}, 90_000);

afterAll(async () => {
  await server?.cerrar();
  await drainAttestations();
  await closeDatabase();
});

describe('POST /v1/invoices/:id/void and an invoice registered from an issued CFDI', () => {
  it('R1 · CFDI in force (stamped): 409 by key in en and es, and the ledger keeps revenue 10,000.00 and output VAT 1,600.00', async () => {
    const inv = await issuedSale();
    expect(await invoiceRow(inv.id)).toEqual({ status: 'sent', cfdi_status: 'stamped' });
    expect(await left('4100', inv.entryId)).toBe('10000.00');
    expect(await left('2125', inv.entryId)).toBe('1600.00');

    for (const language of ['en', 'es'] as const) {
      const r = await voidOverRest(inv.id, language);
      expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(409);
      const error = (r.body as ErrorBody).errors[0];
      expect(error.message).toBe(t(IN_FORCE, { number: inv.number, uuid: inv.uuid, state: 'real', status: 'stamped' }, language));
    }

    expect(await invoiceRow(inv.id)).toEqual({ status: 'sent', cfdi_status: 'stamped' });
    expect(await left('4100', inv.entryId)).toBe('10000.00');
    expect(await left('2125', inv.entryId)).toBe('1600.00');
  }, 90_000);

  it('R2 · once the CFDI is recorded cancelled, the same call voids it with its mirror entry', async () => {
    const inv = await issuedSale();
    expect(await markInvoiceCfdiCancelled(f.entityId, inv.uuid)).toBe(1);

    const r = await voidOverRest(inv.id);
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(200);
    expect(await invoiceRow(inv.id)).toEqual({ status: 'void', cfdi_status: 'cancelled' });
    const mirrors = await query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM journal_entries WHERE entity_id = $1 AND reverses_entry_id = $2 AND status = 'posted'`,
      [f.entityId, inv.entryId]
    );
    expect(mirrors.rows[0].n).toBe('1');
    expect(await left('4100', inv.entryId)).toBe('0.00');
    expect(await left('2125', inv.entryId)).toBe('0.00');
  }, 90_000);

  it('R3 · `invoice void` (the service it calls) reaches the same rule: refused in force, voided once recorded cancelled', async () => {
    const inv = await issuedSale();
    const refused: unknown = await voidInvoice(inv.id, f.userId, { entityId: f.entityId, reason: 'billed twice' })
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ConflictError);
    expect((refused as ConflictError).messageKey?.key).toBe(IN_FORCE);
    expect(await left('4100', inv.entryId)).toBe('10000.00');

    await markInvoiceCfdiCancelled(f.entityId, inv.uuid);
    const done = await voidInvoice(inv.id, f.userId, { entityId: f.entityId, reason: 'billed twice' });
    expect(done.invoice.status).toBe('void');
    expect(done.reversalEntryId).not.toBeNull();
  }, 90_000);

  it('R4 · 5,000.00 applied: refused by key until the receipt is unapplied, then voided', async () => {
    const inv = await issuedSale();
    const paid = await recordCustomerPayment(
      { entityId: f.entityId, counterpartyId: customerId, paymentAmount: '5000.00', paymentDate: '2026-08-31',
        paymentMethod: 'spei', applications: [{ documentId: inv.id, amountApplied: '5000.00' }] },
      f.userId
    );
    await markInvoiceCfdiCancelled(f.entityId, inv.uuid);

    const refused = await voidOverRest(inv.id);
    expect(refused.status, JSON.stringify(refused.body).slice(0, 400)).toBe(409);
    expect((refused.body as ErrorBody).errors[0].message)
      .toBe(t(CASH_APPLIED, { number: inv.number, applied: '5000.00' }, 'en'));
    expect((await invoiceRow(inv.id)).status).not.toBe('void');
    expect(await left('4100', inv.entryId)).toBe('10000.00');

    await unapplyCustomerPayment(f.entityId, paid.paymentId, { invoiceId: inv.id, reason: 'wrong invoice', date: '2026-08-31' }, f.userId);

    const voided = await voidOverRest(inv.id);
    expect(voided.status, JSON.stringify(voided.body).slice(0, 400)).toBe(200);
    expect((await invoiceRow(inv.id)).status).toBe('void');
    expect(await left('4100', inv.entryId)).toBe('0.00');
  }, 120_000);
});
