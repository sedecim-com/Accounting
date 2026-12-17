import { describe, it as vitestIt, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, bankAccountIn, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { seedLegalParameters } from '../../src/services/jurisdiction/legal-parameters-seed.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { cashFindingMessage } from '../../src/i18n/cash-finding-text.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';

/**
 * MNE-001-1053 · Outside the ingestion (bill approve, payment --method cash) the
 * LISR art. 27 fr. III limit, «los pagos cuyo monto exceda de $2,000.00»
 * (https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, DOF 01-04-2024, read
 * 2026-12-01), is measured in pesos: another currency is converted at the rate
 * the operation is booked at. On develop before the task every case below was
 * silent ([]), so the expense was deducted.
 *
 * Hand figures: a USD 1,500.00 bill booked at 18.40 (27,600.00 MXN) paid in cash
 * at 18.50 is 27,750.00 MXN on the payment; at approval, 27,600.00 MXN. The
 * limit row is 2,000.00.
 */

apartarCatalogos('legal_parameters');

let mx: Fixture; // Mexican law, books in pesos
let usd: Fixture; // Mexican law, books in dollars: no rate to pesos is ever booked
const DAY = '2026-08-15';

beforeAll(async () => {
  await seedLegalParameters();
  mx = await crearInquilino('MNE-001-1053');
  await seedPolicies({ tenantId: mx.tenantId });
  usd = await crearInquilino('MNE-001-1053 USD books', { moneda: 'USD' });
  await seedPolicies({ tenantId: usd.tenantId });
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

function inTenant(fx: () => Fixture) {
  return (name: string, fn: () => Promise<void>, timeout?: number) =>
    vitestIt(name, async () => { enterTenant(fx().tenantId); await fn(); }, timeout);
}

async function usdBill(fx: Fixture, total: string, rate: string | null, cashCfdi: boolean) {
  const billId = uuidv4();
  const vendorId = uuidv4();
  const tag = uuidv4().slice(0, 8);
  const uuid = cashCfdi ? uuidv4() : null;
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,$3,'Proveedor 1053','CCC030303CC3','rfc','USD',$4)`,
    [vendorId, fx.entityId, `V-${tag}`, fx.userId]
  );
  if (uuid) {
    await query(
      `INSERT INTO xml_documents (id, entity_id, document_type, cfdi_uuid, cfdi_version, cfdi_fecha,
         emisor_rfc, receptor_rfc, subtotal, total, moneda, forma_pago, metodo_pago,
         xml_content, xml_hash, import_source, processing_status)
       VALUES ($1,$2,'cfdi_ingreso',$3,'4.0',$4,'CCC030303CC3','XAXX010101000',$5,$5,'USD','01','PUE',
         '<x/>',$3,'manual_upload','completed')`,
      [uuidv4(), fx.entityId, uuid, DAY, total]
    );
  }
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount,
       total_amount, amount_due, amount_paid, currency_code, exchange_rate, bill_date, due_date, status, created_by, cfdi_uuid)
     VALUES ($1,$2,$3,$4,$5,$6,0,$6,$6,0,'USD',COALESCE($7::numeric, 1.0),$8,$8,'draft',$9,$10)`,
    [billId, fx.entityId, `BILL-${tag}`, vendorId, `INV-${tag}`, total, rate, DAY, fx.userId, uuid]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Servicio',1,$4,$4,0,$4)`,
    [uuidv4(), billId, fx.cuentas['6100'], total]
  );
  return { billId, vendorId, billNumber: `BILL-${tag}` };
}

describe('payment --method cash in another currency (books in pesos)', () => {
  const it = inTenant(() => mx);

  it('USD 1,500.00 paid in cash at 18.50 is 27,750.00 MXN: signalled, measured at the payment rate', async () => {
    const b = await usdBill(mx, '1500.00', '18.40', false);
    await approveBill(b.billId, mx.userId, { entityId: mx.entityId });
    const r = await recordVendorPayment(
      { entityId: mx.entityId, counterpartyId: b.vendorId, paymentAmount: '1500.00', paymentDate: DAY,
        paymentMethod: 'cash', exchangeRate: '18.50', currencyCode: 'USD', bankAccountId: await bankAccountIn(mx),
        applications: [{ documentId: b.billId, amountApplied: '1500.00' }] },
      mx.userId
    );
    expect(r.journalEntry).not.toBeNull();
    expect(r.deductibilityFindings).toHaveLength(1);
    expect(r.deductibilityFindings![0]).toMatchObject({
      code: 'cash_over_limit_deductibility_at_risk',
      amount: '27750.00',
      limit: '2000.00',
      original: { amount: '1500.00', currency: 'USD', rate: '18.5' },
      source: 'vendor_payment',
    });
    const en = cashFindingMessage(r.deductibilityFindings![0], 'en');
    expect(en).toContain('1500.00 USD');
    expect(en).toContain('27750.00 MXN at 18.5');
    expect(cashFindingMessage(r.deductibilityFindings![0], 'es')).toContain('27750.00 MXN a 18.5');
  });

  it('USD 100.00 at 20.00 is exactly 2,000.00 MXN, not above the limit: silent', async () => {
    const b = await usdBill(mx, '100.00', '20.00', false);
    await approveBill(b.billId, mx.userId, { entityId: mx.entityId });
    const r = await recordVendorPayment(
      { entityId: mx.entityId, counterpartyId: b.vendorId, paymentAmount: '100.00', paymentDate: DAY,
        paymentMethod: 'cash', exchangeRate: '20.00', currencyCode: 'USD', bankAccountId: await bankAccountIn(mx),
        applications: [{ documentId: b.billId, amountApplied: '100.00' }] },
      mx.userId
    );
    expect(r.deductibilityFindings).toEqual([]);
  });
});

describe('bill approve in another currency (books in pesos)', () => {
  const it = inTenant(() => mx);

  it('a cash CFDI of USD 1,500.00 booked at 18.40 is 27,600.00 MXN at approval', async () => {
    const b = await usdBill(mx, '1500.00', '18.40', true);
    const r = await approveBill(b.billId, mx.userId, { entityId: mx.entityId });
    expect(r.entry).not.toBeNull();
    expect(r.deductibilityFindings).toHaveLength(1);
    expect(r.deductibilityFindings[0]).toMatchObject({
      amount: '27600.00', limit: '2000.00', source: 'bill_approve',
      original: { amount: '1500.00', currency: 'USD', rate: '18.4' },
      messageKey: 'cash_limit.finding.at_approve_converted',
    });
  });
});

describe('books in dollars: no rate to pesos', () => {
  const it = inTenant(() => usd);

  it('a cash payment of USD 1,500.00 says it could not be measured in pesos, and does not block', async () => {
    const b = await usdBill(usd, '1500.00', null, false);
    await approveBill(b.billId, usd.userId, { entityId: usd.entityId });
    const r = await recordVendorPayment(
      { entityId: usd.entityId, counterpartyId: b.vendorId, paymentAmount: '1500.00', paymentDate: DAY,
        paymentMethod: 'cash', applications: [{ documentId: b.billId, amountApplied: '1500.00' }] },
      usd.userId
    );
    expect(r.paymentNumber).toBeTruthy();
    expect(r.deductibilityFindings).toEqual([expect.objectContaining({
      code: 'cash_limit_no_peso_rate', amount: null, limit: null,
      original: { amount: '1500.00', currency: 'USD', rate: null },
    })]);
    expect(cashFindingMessage(r.deductibilityFindings![0], 'en')).toContain('no exchange rate from USD to MXN');
  });
});
