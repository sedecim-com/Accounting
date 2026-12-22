import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, getClient, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { repXml } from './helpers/rep-xml.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import {
  recordVendorPayment, applyVendorPayment, unapplyVendorPayment, reverseVendorPayment,
} from '../../src/services/payments/payment-service.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';

// ============================================================
// MNE-001-495 · #694, part 2 — EACH PAYMENT RELEASES ITS SHARE OF THE PARKED IEPS.
//
// Under `tratamiento_ieps = acreditable` a received IEPS is creditable once
// paid (LIEPS art. 4o. fr. V). The pending role does not exist until part 3,
// so this spec maps it to its own account 1166 and posts each bill with the
// IEPS line on it, as part 3 will. The CFDI is the issue's: SubTotal 1,000.00,
// IEPS 80.00, VAT 172.80, Total 1,252.80. All data is synthetic.
//
// The acceptance's four-decimal figures for the short payment (73.6143,
// 6.3857, 159.0069, 13.7931, 79.8212) are posted at the cent since
// MNE-001-862 part 2d, as MNE-001-488's T3 posts the VAT half of the same case.
// ============================================================

const OWN_RFC = 'XAXX010101000';
const VENDOR_RFC = 'IEP030303CC3';
const PENDING = '1166';
/** RECEIVED_IEPS_PENDING_ROLE (received-ieps-release.ts), written out so the spec also runs on code without it. */
const PENDING_ROLE = 'ieps_pendiente_acreditar';

let f: Fixture;
let vendorId: string;
const svc = new PreRegistrationService();

interface Cfdi { xml: string; uuid: string }

function cfdi(month: number): Cfdi {
  const transfers =
    '<cfdi:Traslado Base="1000.00" Impuesto="003" TipoFactor="Tasa" TasaOCuota="0.080000" Importe="80.00"/>' +
    '<cfdi:Traslado Base="1080.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="172.80"/>';
  const date = `2026-${String(month).padStart(2, '0')}-10T10:00:00`;
  const uuid = uuidv4().toUpperCase();
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Serie="I" Folio="${uuid.slice(0, 6)}" Fecha="${date}" FormaPago="99" MetodoPago="PPD" TipoDeComprobante="I" Moneda="MXN" SubTotal="1000.00" Total="1252.80" LugarExpedicion="06600">
  <cfdi:Emisor Rfc="${VENDOR_RFC}" Nombre="Refrescos Sinteticos SA" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="${OWN_RFC}" Nombre="Demo Corp MX" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos><cfdi:Concepto ClaveProdServ="50202300" ClaveUnidad="H87" Descripcion="Soft drinks" Cantidad="1" ValorUnitario="1000.00" Importe="1000.00" ObjetoImp="02"><cfdi:Impuestos><cfdi:Traslados>${transfers}</cfdi:Traslados></cfdi:Impuestos></cfdi:Concepto></cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="252.80"><cfdi:Traslados>${transfers}</cfdi:Traslados></cfdi:Impuestos>
  <cfdi:Complemento>
    <tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="${date}" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001000000500000001" SelloSAT="s"/>
  </cfdi:Complemento>
</cfdi:Comprobante>`;
  return { xml, uuid };
}

const one = async (sql: string, params: unknown[]): Promise<string> =>
  Object.values((await query<Record<string, string>>(sql, params)).rows[0])[0];
const accountId = (code: string) => one(`SELECT id::text FROM accounts WHERE entity_id = $1 AND code = $2`, [f.entityId, code]);

/** `bill inbox run`: upload, then the same processToAccounting the command calls; a bill, or a REP's payment. */
async function inbox(xml: string): Promise<{ billId: string; paymentId?: string }> {
  const up = await svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
  const r = await svc.processToAccounting(up.preRegistration, f.userId);
  const billId = (r.bill as { id: string } | undefined)?.id;
  expect(billId ?? r.paymentId, JSON.stringify(r)).toBeDefined();
  return { billId: billId as string, paymentId: r.paymentId as string | undefined };
}

/** The bill posted as part 3 will post it: its IEPS line on the pending role's account. */
async function parkedBill(c: Cfdi): Promise<string> {
  const point = (code: string) => query(
    `UPDATE account_roles SET account_id = (SELECT id FROM accounts WHERE entity_id = $1 AND code = $2)
      WHERE entity_id = $1 AND role = 'ieps_acreditable' AND qualifier IS NULL`,
    [f.entityId, code]
  );
  await point(PENDING);
  try {
    return (await inbox(c.xml)).billId;
  } finally {
    await point('1165');
  }
}

/** Net debit of one account over the bill's entry, its payments' entries and their mirrors. */
const moved = (code: string, billId: string, only?: string) =>
  one(
    `WITH src AS (SELECT je.id FROM journal_entries je
                   WHERE je.entity_id = $1 AND ($4::uuid IS NULL OR je.source_id = $4)
                     AND je.source_id IN (SELECT $3::uuid UNION SELECT payment_id FROM payment_applications WHERE bill_id = $3)
                  UNION
                  SELECT je.id FROM journal_entries je WHERE je.entity_id = $1 AND $4::uuid IS NULL
                     AND je.source_id IN (SELECT id FROM journal_entries WHERE entity_id = $1 AND source_id = $3)),
          ids AS (SELECT id FROM src UNION SELECT reversed_by_entry_id FROM journal_entries
                   WHERE id IN (SELECT id FROM src) AND reversed_by_entry_id IS NOT NULL)
     SELECT COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)), 0)::numeric(19,4)::text
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id
       JOIN accounts a ON a.id = jel.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code = $2 AND je.id IN (SELECT id FROM ids)`,
    [f.entityId, code, billId, only ?? null]
  );
const storedBy = (paymentId: string) =>
  one(`SELECT string_agg(COALESCE(ieps_reclass_amount::text, 'NULL'), ',') FROM payment_applications WHERE payment_id = $1`, [paymentId]);

async function pay(billId: string, amount: string, month: number, day = 20): Promise<string> {
  const r = await recordVendorPayment(
    {
      entityId: f.entityId,
      counterpartyId: vendorId,
      paymentAmount: amount,
      paymentDate: new Date(Date.UTC(2026, month - 1, day)),
      paymentMethod: 'spei',
      applications: billId ? [{ documentId: billId, amountApplied: amount }] : [],
      ...(billId ? {} : { onAccount: true }),
    },
    f.userId
  );
  return r.paymentId;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-495 received IEPS release');
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  await seedPolicies(ctx);
  await resolvePolicy(ctx, 'tratamiento_ieps', 'acreditable', f.userId, 'test');
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code,
       created_by, tipo_tercero, tipo_operacion, default_expense_account_id)
     VALUES ($1, $2, 'V-495', 'Refrescos Sinteticos SA', $3, 'rfc', 'MXN', $4, '04', '85',
       (SELECT id FROM accounts WHERE entity_id = $2 AND code = '6100'))`,
    [vendorId, f.entityId, VENDOR_RFC, f.userId]
  );
  const pending = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1, $2, 'IEPS Pendiente de Acreditar', 'asset', 'current_assets', $3, 'debit', $4)`,
    [pending, PENDING, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO account_roles (tenant_id, entity_id, role, account_id) VALUES ($1, $2, $3, $4)`,
    [f.tenantId, f.entityId, PENDING_ROLE, pending]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a payment releases the bill\'s parked IEPS to 1165', () => {
  it('T1 · by the payment door, 1,252.80 moves 80.0000 to 1165 and 172.8000 to 1130, and the row stores 80.0000', async () => {
    const billId = await parkedBill(cfdi(2));
    expect(await moved(PENDING, billId)).toBe('80.0000');
    const paymentId = await pay(billId, '1252.80', 2);
    expect(await moved('1165', billId, paymentId)).toBe('80.0000');
    expect(await moved('1130', billId, paymentId)).toBe('172.8000');
    expect(await storedBy(paymentId)).toBe('80.0000');
    expect(await moved(PENDING, billId)).toBe('0.0000');
    expect(await moved('1135', billId)).toBe('0.0000');
  }, 90_000);

  it('T2 · by its REP, the same: 80.0000 to 1165, 172.8000 to 1130, 80.0000 stored', async () => {
    const c = cfdi(3);
    const billId = await parkedBill(c);
    const { paymentId } = await inbox(repXml({ cfdiUuid: c.uuid, total: '1252.80', iva: 172.8 }, uuidv4().toUpperCase(), {
      issuerRfc: VENDOR_RFC, issuerName: 'Refrescos Sinteticos SA', date: new Date(Date.UTC(2026, 2, 25)),
    }));
    expect(paymentId).toBeTruthy();
    expect(await moved('1165', billId, paymentId)).toBe('80.0000');
    expect(await moved('1130', billId, paymentId)).toBe('172.8000');
    expect(await storedBy(paymentId as string)).toBe('80.0000');
    expect(await moved(PENDING, billId)).toBe('0.0000');
  }, 120_000);

  it('T3 · two payments of 626.40 move 40.0000 of IEPS and 86.4000 of VAT each; both pending accounts end at zero', async () => {
    const billId = await parkedBill(cfdi(4));
    for (const day of [18, 20]) {
      const paymentId = await pay(billId, '626.40', 4, day);
      expect(await moved('1165', billId, paymentId)).toBe('40.0000');
      expect(await moved('1130', billId, paymentId)).toBe('86.4000');
      expect(await storedBy(paymentId)).toBe('40.0000');
    }
    expect(await moved(PENDING, billId)).toBe('0.0000');
    expect(await moved('1135', billId)).toBe('0.0000');
  }, 90_000);
});

describe('undone, the stored IEPS goes back to pending', () => {
  it('T4 · an unapply re-parks the 80.0000 the application stored', async () => {
    const billId = await parkedBill(cfdi(5));
    const paymentId = await pay('', '1252.80', 5);
    await applyVendorPayment(f.entityId, paymentId, [{ documentId: billId, amountApplied: '1252.80' }], f.userId, { date: '2026-05-20' });
    expect(await storedBy(paymentId)).toBe('80.0000');
    expect(await moved(PENDING, billId)).toBe('0.0000');
    await unapplyVendorPayment(f.entityId, paymentId, { billId, reason: 'Applied to the wrong bill', date: '2026-05-22' }, f.userId);
    expect(await moved(PENDING, billId)).toBe('80.0000');
    expect(await moved('1165', billId)).toBe('0.0000');
    expect(await moved('1135', billId)).toBe('172.8000');
  }, 90_000);

  it('T5 · a reversal gives the 80.0000 back too, and the next payment releases it again', async () => {
    const billId = await parkedBill(cfdi(6));
    const first = await pay(billId, '1252.80', 6);
    await reverseVendorPayment(f.entityId, first, { reason: 'The transfer bounced', date: '2026-06-22' }, f.userId);
    expect(await moved(PENDING, billId)).toBe('80.0000');
    expect(await moved('1165', billId)).toBe('0.0000');
    const second = await pay(billId, '1252.80', 6, 25);
    expect(await moved('1165', billId, second)).toBe('80.0000');
    expect(await moved(PENDING, billId)).toBe('0.0000');
  }, 90_000);
});

describe('a short payment', () => {
  it('T6 · 1,152.80 applied with 100.00 written off: 73.61 of IEPS and 159.01 of VAT credited, the rest leaves with the write-off', async () => {
    const billId = await parkedBill(cfdi(7));
    const paymentId = await pay('', '1152.80', 7);
    const r = await applyVendorPayment(
      f.entityId, paymentId, [{ documentId: billId, amountApplied: '1152.80' }], f.userId,
      { modo: 'residual', shortPayReason: 'Breakage accepted by the vendor', date: '2026-07-20' }
    );
    expect(r.ivaNoAcreditable).toBe('13.79');
    expect(await moved('1165', billId, paymentId)).toBe('73.6100');
    expect(await moved('1130', billId, paymentId)).toBe('159.0100');
    // 6.39 of IEPS and 13.79 of VAT leave their pending accounts, never as a credit; 5200 takes the 79.82 left.
    expect(await moved(PENDING, billId, paymentId)).toBe('-80.0000');
    expect(await moved('1135', billId, paymentId)).toBe('-172.8000');
    expect(await moved('5200', billId, paymentId)).toBe('-79.8200');
    expect(await storedBy(paymentId)).toBe('73.6100');

    // Closed short, neither undo can give the write-off back.
    await expect(unapplyVendorPayment(f.entityId, paymentId, { billId, reason: 'test', date: '2026-07-22' }, f.userId))
      .rejects.toThrow(/closed short/);
    await expect(reverseVendorPayment(f.entityId, paymentId, { reason: 'test', date: '2026-07-22' }, f.userId))
      .rejects.toThrow(/closed short/);
  }, 90_000);
});

describe('the cap', () => {
  it('T7 · an entry sourced from the bill\'s entry counts (two hops), net of what live applications stored', async () => {
    // Posted as today: the IEPS on 1165. The first half releases nothing, because nothing is parked.
    const { billId } = await inbox(cfdi(8).xml);
    const first = await pay(billId, '626.40', 8, 18);
    expect(await storedBy(first)).toBe('0.0000');
    expect(await moved('1165', billId, first)).toBe('0.0000');

    // A correction parks the unpaid 40.00, as part 4's will, sourced from the bill's entry.
    const billEntry = await one(
      `SELECT id::text FROM journal_entries WHERE entity_id = $1 AND source_type = 'bill' AND source_id = $2`, [f.entityId, billId]
    );
    const client = await getClient();
    try {
      await client.query('BEGIN');
      await createJournalEntry(f.entityId, '2026-08-19', JournalEntryType.CORRECTION, 'Unpaid IEPS to pending', [
        { account_id: await accountId(PENDING), debit_amount: '40.0000', credit_amount: null, description: 'IEPS pending' },
        { account_id: await accountId('1165'), debit_amount: null, credit_amount: '40.0000', description: 'IEPS not yet paid' },
      ], f.userId, { autoPost: true, client, sourceType: 'ieps_reclass', sourceId: billEntry });
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    const second = await pay(billId, '626.40', 8, 20);
    expect(await storedBy(second)).toBe('40.0000');
    expect(await moved('1165', billId)).toBe('80.0000');
    expect(await moved(PENDING, billId)).toBe('0.0000');
  }, 90_000);

  it('T8 · a bill that parked nothing (any bill until part 3) stores 0 and moves no IEPS', async () => {
    const { billId } = await inbox(cfdi(9).xml);
    const paymentId = await pay(billId, '1252.80', 9);
    expect(await storedBy(paymentId)).toBe('0.0000');
    expect(await moved('1165', billId, paymentId)).toBe('0.0000');
    expect(await moved(PENDING, billId)).toBe('0.0000');
  }, 90_000);
});
