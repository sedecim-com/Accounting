import { describe, it as vitestIt, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { seedPolicies, resolvePolicy, getPolicy } from '../../src/services/policy/policy-service.js';
import { seedLegalParameters } from '../../src/services/jurisdiction/legal-parameters-seed.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { CASH_MEASURE_KEY } from '../../src/services/ap/cash-deductibility.js';
import { cashFindingMessage } from '../../src/i18n/cash-finding-text.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';

/**
 * MNE-001-962 · LISR art. 27 fr. III, «los pagos cuyo monto exceda de $2,000.00»
 * (https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf), measured per operation
 * or per payment as the panel key `cash_limit_measured_by` says. On develop
 * `101b722c` the payment door measured each payment, so the three payments below
 * were silent while the same expense, ingested as a CFDI with FormaPago 01, was
 * asked `efectivo_no_deducible` on its total.
 *
 * Hand figures: limit 2,000.00. A 5,000.00 bill paid in cash with 1,900.00,
 * 1,900.00 and 1,200.00. Per operation: max(payment, 5,000.00) = 5,000.00 > 2,000.00
 * on each payment. Per payment: none of the three is above 2,000.00.
 */

apartarCatalogos('legal_parameters');

let byOperation: Fixture; // the default, unanswered
let byPayment: Fixture; // answered `payment`
const DAY = '2026-08-15';

beforeAll(async () => {
  await seedLegalParameters();
  byOperation = await crearInquilino('MNE-001-962 operation');
  await seedPolicies({ tenantId: byOperation.tenantId });
  byPayment = await crearInquilino('MNE-001-962 payment');
  await seedPolicies({ tenantId: byPayment.tenantId });
  await resolvePolicy({ tenantId: byPayment.tenantId, entityId: byPayment.entityId }, CASH_MEASURE_KEY, 'payment', byPayment.userId);
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

function inTenant(fx: () => Fixture) {
  return (name: string, fn: () => Promise<void>, timeout?: number) =>
    vitestIt(name, async () => { enterTenant(fx().tenantId); await fn(); }, timeout);
}

/** An approved peso bill with no CFDI, so only the payment door judges it. */
async function approvedBill(fx: Fixture, total: string) {
  const billId = uuidv4();
  const vendorId = uuidv4();
  const tag = uuidv4().slice(0, 8);
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,$3,'Proveedor 962','DDD040404DD4','rfc','MXN',$4)`,
    [vendorId, fx.entityId, `V-${tag}`, fx.userId]
  );
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount,
       total_amount, amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,0,$6,$6,0,'MXN',$7,$7,'draft',$8)`,
    [billId, fx.entityId, `BILL-${tag}`, vendorId, `INV-${tag}`, total, DAY, fx.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Servicio',1,$4,$4,0,$4)`,
    [uuidv4(), billId, fx.cuentas['6100'], total]
  );
  await approveBill(billId, fx.userId, { entityId: fx.entityId });
  return { billId, vendorId, billNumber: `BILL-${tag}` };
}

function payCash(fx: Fixture, b: { billId: string; vendorId: string }, amount: string) {
  return recordVendorPayment(
    {
      entityId: fx.entityId, counterpartyId: b.vendorId, paymentAmount: amount, paymentDate: DAY,
      paymentMethod: 'cash', applications: [{ documentId: b.billId, amountApplied: amount }],
    },
    fx.userId
  );
}

describe('cash_limit_measured_by = operation (the default)', () => {
  const it = inTenant(() => byOperation);

  it('the panel answers operation when nobody has answered', async () => {
    const p = await getPolicy({ tenantId: byOperation.tenantId, entityId: byOperation.entityId }, CASH_MEASURE_KEY);
    expect(p.value).toBe('operation');
  });

  it('a 5,000.00 bill paid in cash in 1,900.00, 1,900.00 and 1,200.00 is signalled on every payment, naming the bill and its 5,000.00', async () => {
    const b = await approvedBill(byOperation, '5000.00');
    for (const paid of ['1900.00', '1900.00', '1200.00']) {
      const r = await payCash(byOperation, b, paid);
      expect(r.journalEntry, 'the entry is posted as before').not.toBeNull();
      expect(r.deductibilityFindings).toHaveLength(1);
      const finding = r.deductibilityFindings![0];
      expect(finding).toMatchObject({
        code: 'cash_over_limit_deductibility_at_risk',
        billNumber: b.billNumber,
        amount: '5000.00',
        paid,
        measuredBy: 'operation',
        limit: '2000.00',
        onDate: DAY,
        source: 'vendor_payment',
        messageKey: 'cash_limit.finding.at_payment_operation',
      });
      const en = cashFindingMessage(finding, 'en');
      expect(en).toContain(b.billNumber);
      expect(en).toContain('5000.00 MXN');
      expect(en).toContain(`${paid} MXN`);
      expect(en).toContain('cash_limit_measured_by');
      expect(cashFindingMessage(finding, 'es')).toContain('5000.00 MXN');
    }
    const audit = await query<{ v: string[] | null }>(
      `SELECT new_values->'cash_over_limit_findings' AS v FROM audit_log
        WHERE entity_type = 'vendor_payments' AND new_values->>'payment_amount' = '1200.00'
          AND legal_entity_id = $1`,
      [byOperation.entityId]
    );
    expect(audit.rows.map((x) => x.v)).toEqual([['cash_over_limit_deductibility_at_risk']]);
  });

  it('a bill paid at once keeps today\'s message: the operation is the payment', async () => {
    const b = await approvedBill(byOperation, '2500.00');
    const r = await payCash(byOperation, b, '2500.00');
    expect(r.deductibilityFindings![0]).toMatchObject({
      amount: '2500.00', measuredBy: 'operation', messageKey: 'cash_limit.finding.at_payment',
    });
    expect(r.deductibilityFindings![0]).not.toHaveProperty('paid');
  });

  it('a bill whose total is the limit stays silent however it is paid', async () => {
    const b = await approvedBill(byOperation, '2000.00');
    expect((await payCash(byOperation, b, '1000.00')).deductibilityFindings).toEqual([]);
  });
});

describe('cash_limit_measured_by = payment', () => {
  const it = inTenant(() => byPayment);

  it('the same 5,000.00 bill paid in 1,900.00, 1,900.00 and 1,200.00 is silent on every payment', async () => {
    const b = await approvedBill(byPayment, '5000.00');
    for (const paid of ['1900.00', '1900.00', '1200.00']) {
      const r = await payCash(byPayment, b, paid);
      expect(r.journalEntry).not.toBeNull();
      expect(r.deductibilityFindings, `${paid} is under the 2,000.00 limit`).toEqual([]);
    }
  });

  it('a single cash payment above the limit is still signalled, measured by itself', async () => {
    const b = await approvedBill(byPayment, '5000.00');
    const r = await payCash(byPayment, b, '2500.00');
    expect(r.deductibilityFindings).toHaveLength(1);
    expect(r.deductibilityFindings![0]).toMatchObject({
      code: 'cash_over_limit_deductibility_at_risk', amount: '2500.00', measuredBy: 'payment',
      messageKey: 'cash_limit.finding.at_payment',
    });
  });
});
