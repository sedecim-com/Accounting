/**
 * MNE-001-959 (#1394, split from #1079) · A vendor payment by debit card is
 * recorded with its form, and the c_MetPagos code its voucher declares in the
 * Anexo 24 journal file is the one the panel key `anexo24_debit_card_method`
 * chose.
 *
 * Anexo 24 RMF 2026 (DOF 13-01-2026), section H «Catálogo de métodos de
 * pago», read on www.sat.gob.mx: 01 Efectivo … 04 Tarjetas de crédito …
 * 07 Tarjetas digitales … 99 Otros. No code names a debit card, so the
 * default is 99, what the file declared before this task.
 *
 * The case, by hand: an expense of 1,000.00 + 160.00 = 1,160.00, paid by
 * debit card. On develop `7eb455b4` the payment is refused by the CHECK of
 * vendor_payments.payment_method (002:122-123), so it could only be recorded
 * as `other`. Synthetic RFCs.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { crearInquilino, fechaEnPeriodo, storeUncheckedAnswer, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies, resolvePolicy, reopenPolicy, getPolicy } from '../../src/services/policy/policy-service.js';
import { generarPolizas, DEBIT_CARD_MET_PAGOS_KEY } from '../../src/services/sat/anexo24/polizas-service.js';
import { validateAgainstOfficialXsd } from '../helpers/official-xsd.js';

const MONTH = 8;
const REQUEST = { tipo: 'AF' as const, numOrden: 'ABC1234567/26' };
let f: Fixture;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-959 debit card');
  await seedPolicies({ tenantId: f.tenantId });
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

/** An approved bill of 1,000.00 + 160.00 with its CFDI, from a well-formed vendor. */
async function approvedBill(): Promise<{ billId: string; vendorId: string }> {
  const [billId, vendorId, tag] = [uuidv4(), uuidv4(), uuidv4().slice(0, 8)];
  const day = fechaEnPeriodo(MONTH);
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,$3,'Papelería 959','PAP050505PA5','rfc','MXN',$4)`,
    [vendorId, f.entityId, `V-${tag}`, f.userId]
  );
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount,
       total_amount, amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, terms, cfdi_uuid)
     VALUES ($1,$2,$3,$4,$5,1000.00,160.00,1160.00,1160.00,0,'MXN',$6,$6,'draft',$7,'PPD',$8)`,
    [billId, f.entityId, `BILL-${tag}`, vendorId, `CFDI-${tag}`, day, f.userId, uuidv4()]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Papelería',1,1000.00,1000.00,160.00,1160.00)`,
    [uuidv4(), billId, f.cuentas['6100']]
  );
  await approveBill(billId, f.userId, { entityId: f.entityId });
  return { billId, vendorId };
}

/** Pays the whole bill by `method` and returns the number of the payment's entry. */
async function pay(method: string): Promise<{ paymentId: string; entry: string }> {
  const bill = await approvedBill();
  const r = await recordVendorPayment(
    {
      entityId: f.entityId, counterpartyId: bill.vendorId, paymentAmount: '1160.00', paymentDate: fechaEnPeriodo(MONTH),
      paymentMethod: method, applications: [{ documentId: bill.billId, amountApplied: '1160.00' }],
    },
    f.userId
  );
  const row = await query<{ entry: string }>(
    `SELECT je.entry_number AS entry FROM vendor_payments p
       JOIN journal_entries je ON je.id = p.journal_entry_id AND je.entity_id = p.entity_id
      WHERE p.id = $1 AND p.entity_id = $2`,
    [r.paymentId, f.entityId]
  );
  return { paymentId: r.paymentId, entry: row.rows[0].entry };
}

/** The payment node of one voucher in the month's journal file, after the XSD accepted the file. */
async function paymentNodeOf(entry: string): Promise<string> {
  const r = await generarPolizas(f.entityId, { periodo: `2026-0${MONTH}`, solicitud: REQUEST });
  expect(validateAgainstOfficialXsd(r.xml, 'journal')).toEqual({ valid: true, errors: [] });
  const voucher = r.xml.split('<PLZ:Poliza ').find((block) => block.includes(`NumUnIdenPol="${entry}"`)) ?? '';
  return /<PLZ:(Cheque|Transferencia|OtrMetodoPago)\b[^>]*>/.exec(voucher)?.[0] ?? '';
}

describe('a vendor payment by debit card', () => {
  let debit: { paymentId: string; entry: string };
  let credit: { paymentId: string; entry: string };

  it('is recorded with its form: 1,160.00 out of the bank, the bill settled', async () => {
    debit = await pay('debit_card');
    const stored = await query<{ method: string; amount: string; due: string }>(
      `SELECT p.payment_method AS method, p.payment_amount::numeric(19,2)::text AS amount,
              b.amount_due::numeric(19,2)::text AS due
         FROM vendor_payments p
         JOIN payment_applications a ON a.payment_id = p.id
         JOIN bills b ON b.id = a.bill_id AND b.entity_id = p.entity_id
        WHERE p.id = $1 AND p.entity_id = $2`,
      [debit.paymentId, f.entityId]
    );
    expect(stored.rows).toEqual([{ method: 'debit_card', amount: '1160.00', due: '0.00' }]);
  }, 90_000);

  it('declares 99 (Otros) by default, the panel key unanswered, and the official XSD accepts the file', async () => {
    expect((await getPolicy({ tenantId: f.tenantId, entityId: f.entityId }, DEBIT_CARD_MET_PAGOS_KEY)).value).toBe('99');
    credit = await pay('credit_card');
    expect(await paymentNodeOf(debit.entry)).toMatch(/^<PLZ:OtrMetodoPago MetPagoPol="99" .*Benef="Papelería 959" RFC="PAP050505PA5" Monto="1160\.00"/);
    expect(await paymentNodeOf(credit.entry)).toMatch(/^<PLZ:OtrMetodoPago MetPagoPol="04" /);
  }, 90_000);

  /** Answers the key for the entity, reopening an earlier answer first. */
  async function answer(code: string): Promise<void> {
    const ctx = { tenantId: f.tenantId, entityId: f.entityId };
    if ((await getPolicy(ctx, DEBIT_CARD_MET_PAGOS_KEY)).link === 'entity') await reopenPolicy(ctx, DEBIT_CARD_MET_PAGOS_KEY, 'it@example.test');
    await resolvePolicy(ctx, DEBIT_CARD_MET_PAGOS_KEY, code, f.userId);
  }

  it.each(['07', '03'])('declares %s once the panel answers it, and no other method changes its code', async (code) => {
    await answer(code);
    expect(await paymentNodeOf(debit.entry)).toMatch(new RegExp(`^<PLZ:OtrMetodoPago MetPagoPol="${code}" `));
    expect(await paymentNodeOf(credit.entry)).toMatch(/^<PLZ:OtrMetodoPago MetPagoPol="04" /);
  }, 90_000);

  it('an answer off the offered codes (04, tarjetas de crédito) never reaches the file: the build stops and names it', async () => {
    await reopenPolicy({ tenantId: f.tenantId, entityId: f.entityId }, DEBIT_CARD_MET_PAGOS_KEY, 'it@example.test');
    await storeUncheckedAnswer(f, DEBIT_CARD_MET_PAGOS_KEY, '04');
    await expect(paymentNodeOf(debit.entry)).rejects.toMatchObject({ code: 'POLICY_VALUE_UNKNOWN' });
  }, 90_000);
});
