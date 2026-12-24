import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedBill } from './helpers/seeded-bill.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { CASH_RECLASS_REFERENCE_PREFIX } from '../../src/services/accounting/iva-cash-basis.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { seedLegalParameters } from '../../src/services/jurisdiction/legal-parameters-seed.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import {
  applyVendorPayment, recordVendorPayment, reverseVendorPayment, unapplyVendorPayment,
} from '../../src/services/payments/payment-service.js';
import { conciliarCheque } from '../../src/services/banking/treasury-posting.js';

/**
 * MNE-001-909 (#1075), part 2 of 2 · THE LEDGER PARKS THE IVA IT WITHHELD.
 *
 * The acceptance's case, by hand: fees of 10,000.00 + 1,600.00, less 1,000.00
 * of ISR and 1,066.67 of IVA withheld: 9,533.33, paid whole on 2026-01-20. The
 * payment's entry takes 1,600.00 out of 1135; by LIVA art. 5o. fr. IV only
 * 1,600.00 − 1,066.67 = 533.33 is creditable that month, so 1130 keeps 533.33
 * and the 1,066.67 waits in 1137 until the return after its remittance.
 * All data is synthetic.
 */

const KEY = 'withheld_vat_credit_month';
const ROLE = 'iva_retenido_por_acreditar';
let f: Fixture;
let bank: string;
let vendorId: string;

apartarCatalogos('legal_parameters', 'exchange_rates');

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

async function tenant(name: string): Promise<void> {
  f = await crearInquilino(name);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  [bank, vendorId] = [uuidv4(), uuidv4()];
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1,$2,'Cheques','Banco',$3,'MXN','checking')`,
    [bank, f.entityId, f.roles.banco]
  );
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-909', 'Synthetic Fees Vendor', 'SIN060101AB1', 'rfc', 'MXN', $3)`,
    [vendorId, f.entityId, f.userId]
  );
}

/** The fees of the acceptance: 9,533.33 owed, their 1,600.00 in 1135. */
const fees = (date: string) => seedBill(f, {
  vendorId, method: 'PPD', vatCode: '1135', date, subtotal: '10000.00', vat: '1600.00', withheld: { isr: '1000.00', vat: '1066.67' },
});

async function pay(billId: string | null, amount: string, date: string, method = 'spei'): Promise<string> {
  const r = await recordVendorPayment({
    entityId: f.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: date, paymentMethod: method, bankAccountId: bank,
    ...(method === 'check' ? { checkNumber: uuidv4().slice(0, 6) } : {}),
    ...(billId ? { applications: [{ documentId: billId, amountApplied: amount }] } : { applications: [], onAccount: true }),
  }, f.userId);
  return r.paymentId;
}

/** What each VAT account moved, one string per entry of the payment and of its mirrors, in order: `1130 533.33`. */
async function moved(paymentId: string, codes = ['1130', '1135', '1137']): Promise<string[]> {
  const { rows } = await query<{ net: string }>(
    `SELECT string_agg(code || ' ' || net, ', ' ORDER BY code) AS net FROM (
       SELECT je.id, je.entry_date, je.created_at, a.code, SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::numeric(19,2)::text AS net
         FROM journal_entries je
         JOIN journal_entry_lines l ON l.journal_entry_id = je.id
         JOIN accounts a ON a.id = l.account_id AND a.code = ANY($3::text[])
        WHERE je.entity_id = $1 AND je.status = 'posted'
          AND (je.source_id = $2 OR je.reverses_entry_id IN (SELECT id FROM journal_entries WHERE entity_id = $1 AND source_id = $2))
        GROUP BY je.id, a.code) e
      GROUP BY id, entry_date, created_at ORDER BY entry_date, created_at`,
    [f.entityId, paymentId, codes]
  );
  return rows.map((r) => r.net);
}

/** `released / parked` of each application of the payment, NULL printed as such. */
async function stored(paymentId: string): Promise<string[]> {
  const { rows } = await query<{ v: string }>(
    `SELECT pa.iva_reclass_amount::text || ' / ' || COALESCE(pa.withheld_vat_parked::text, 'NULL') AS v
       FROM payment_applications pa JOIN vendor_payments vp ON vp.id = pa.payment_id AND vp.entity_id = $1
      WHERE pa.payment_id = $2 ORDER BY pa.created_at`,
    [f.entityId, paymentId]
  );
  return rows.map((r) => r.v);
}

const WHOLE = '1130 533.33, 1135 -1600.00, 1137 1066.67';

describe('after_remittance (the default): the payment parks what it withheld', () => {
  beforeAll(async () => {
    await seedLegalParameters();
    await tenant('MNE-001-909 parked');
  }, 240_000);

  it('L1 · paid whole: 1130 keeps 533.33, 1137 holds 1,066.67, and the application stores it', async () => {
    const p = await pay((await fees('2026-01-08')).id, '9533.33', '2026-01-20');
    expect(await moved(p)).toEqual([WHOLE]);
    expect(await stored(p)).toEqual(['1600.0000 / 1066.6700']);
  });

  it('L2 · three uneven payments park the withholding to the cent, and a bill that withheld none parks nothing', async () => {
    const b = await fees('2026-01-09');
    const paid = [];
    for (const [amount, day] of [['3177.77', '2026-01-21'], ['3177.77', '2026-01-22'], ['3177.79', '2026-01-23']]) paid.push(await pay(b.id, amount, day));
    const { rows } = await query<{ released: string; parked: string }>(
      `SELECT SUM(iva_reclass_amount)::text AS released, SUM(withheld_vat_parked)::text AS parked FROM payment_applications WHERE bill_id = $1`, [b.id]
    );
    expect(rows[0]).toEqual({ released: '1600.0000', parked: '1066.6700' });
    const plain = await seedBill(f, { vendorId, method: 'PPD', vatCode: '1135', date: '2026-01-10' });
    const p = await pay(plain.id, '1160.00', '2026-01-24');
    expect([await moved(p), await stored(p)]).toEqual([['1130 160.00, 1135 -160.00'], ['160.0000 / 0.0000']]);
  });

  it('L3 · cash on account parks it the day it is applied, and an unapply gives back exactly what was parked', async () => {
    const b = await fees('2026-02-02');
    const p = await pay(null, '9533.33', '2026-02-05');
    await applyVendorPayment(f.entityId, p, [{ documentId: b.id, amountApplied: '9533.33' }], f.userId, { date: '2026-02-10' });
    expect(await moved(p)).toEqual([WHOLE]);
    await unapplyVendorPayment(f.entityId, p, { billId: b.id, reason: 'Synthetic: wrong bill', date: '2026-03-03' }, f.userId);
    expect(await moved(p)).toEqual([WHOLE, '1130 -533.33, 1135 1600.00, 1137 -1066.67']);
    // Applied again, it parks again: a closed application no longer counts against the bill.
    await applyVendorPayment(f.entityId, p, [{ documentId: b.id, amountApplied: '9533.33' }], f.userId, { date: '2026-03-04' });
    expect((await stored(p)).at(-1)).toBe('1600.0000 / 1066.6700');
  });

  it('L4 · a reversed payment mirrors both pairs', async () => {
    const p = await pay((await fees('2026-02-03')).id, '9533.33', '2026-02-12');
    await reverseVendorPayment(f.entityId, p, { reason: 'Synthetic: bounced', date: '2026-02-20' }, f.userId);
    expect(await moved(p)).toEqual([WHOLE, '1130 -533.33, 1135 1600.00, 1137 -1066.67']);
  });

  it('L5 · a cheque parks it the day the bank cashes it, not the day it is signed', async () => {
    const p = await pay((await fees('2026-04-01')).id, '9533.33', '2026-04-10', 'check');
    expect([await moved(p), await stored(p)]).toEqual([[], ['0.0000 / 0.0000']]);
    const tx = uuidv4();
    await query(
      `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched)
       VALUES ($1,$2,'2026-05-06',-9533.33,'debit','cheque',false)`, [tx, bank]
    );
    await conciliarCheque(f.entityId, p, { transactionId: tx, userId: f.userId });
    expect([await moved(p), await stored(p)]).toEqual([[WHOLE], ['1600.0000 / 1066.6700']]);
  });

  it('L6 · a bill in dollars parks the share of what reached 1130 at the payment day\'s rate', async () => {
    // USD 1,000.00 + 160.00 booked at 20.00, paid at 20.50: 1130 receives 160.00 × 20.50 = 3,280.00,
    // of which 106.67 × 20.50 = 2,186.735, that is 2,186.74, was withheld: 1130 keeps 1,093.26.
    await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2026-06-15', tasa: '20.5000', fuente: 'dof', creadoPor: f.userId });
    const [id, uuid, gl, usd] = [uuidv4(), uuidv4().toUpperCase(), uuidv4(), uuidv4()];
    await query(
      `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, currency_code, normal_balance, created_by)
       VALUES ($1, '1112-909', 'Bank USD', 'asset', 'current_assets', $2, 'USD', 'debit', $3)`, [gl, f.entityId, f.userId]
    );
    await query(
      `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
       VALUES ($1, $2, 'Dollars', 'Bank', $3, 'USD', 'checking')`, [usd, f.entityId, gl]
    );
    await query(
      `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
         amount_due, amount_paid, currency_code, exchange_rate, bill_date, due_date, status, created_by, terms)
       VALUES ($1, $2, 'BILL-USD', $3, 'USD-1', 1000, 160, 1160, 1160, 0, 'USD', 20, '2026-06-01', '2026-06-01', 'draft', $4, 'PPD')`,
      [id, f.entityId, vendorId, f.userId]
    );
    await query(
      `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount,
         total_amount, tax_rate, tipo_factor, valor_actos)
       VALUES ($1, $2, 1, $3, 'Fees', 1, 1000, 1000, 160, 1160, 16, 'tasa', 1000)`, [uuidv4(), id, f.cuentas['6100']]
    );
    await approveBill(id, f.userId, { entityId: f.entityId });
    await query(
      `INSERT INTO xml_documents (id, entity_id, document_type, cfdi_uuid, cfdi_version, cfdi_fecha, emisor_rfc, receptor_rfc, import_source,
         subtotal, total, metodo_pago, xml_content, xml_hash, processing_status, total_iva_retenido)
       VALUES ($1, $2, 'cfdi_ingreso', $3, '4.0', '2026-06-01', 'SIN060101AB1', 'XAXX010101000', 'manual_upload', 1000, 1160, 'PPD', '<xml/>', $4, 'completed', 106.67)`,
      [uuidv4(), f.entityId, uuid, uuidv4()]
    );
    await query(`UPDATE bills SET cfdi_uuid = $1 WHERE id = $2 AND entity_id = $3`, [uuid, id, f.entityId]);
    const r = await recordVendorPayment({
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '1160.00', paymentDate: '2026-06-15', paymentMethod: 'spei',
      bankAccountId: usd, exchangeRate: '20.50', applications: [{ documentId: id, amountApplied: '1160.00' }],
    }, f.userId);
    expect(await moved(r.paymentId)).toEqual(['1130 1093.26, 1135 -3200.00, 1137 2186.74']);
    expect(await stored(r.paymentId)).toEqual(['3200.0000 / 2186.7400']);
  });

  it('L7 · cash above the limit: the non-deductible draft credits each account by what it holds', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'cash_over_limit_outside_ingestion', 'draft_reclassification', f.userId);
    const b = await fees('2026-07-01');
    await recordVendorPayment({
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '9533.33', paymentDate: '2026-07-10', paymentMethod: 'cash', bankLeftUnnamed: true,
      applications: [{ documentId: b.id, amountApplied: '9533.33' }],
    }, f.userId);
    const { rows } = await query<{ lines: { account_code: string; debit?: number; credit?: number }[] }>(
      `SELECT payload->'lines' AS lines FROM ai_drafts WHERE entity_id = $1 AND payload->>'reference' = $2`,
      [f.entityId, `${CASH_RECLASS_REFERENCE_PREFIX}${b.id}`]
    );
    expect(Object.fromEntries(rows[0].lines.map((l) => [l.account_code, l.debit ?? -(l.credit ?? 0)])))
      .toEqual({ '6100': -10000, '1130': -533.33, '1137': -1066.67, '6900': 11600 });
  });
});

// MNE-001-495 releases a received IEPS in the same entries. A synthetic bill of
// 10,000.00 with 800.00 of IEPS and 1,728.00 of VAT on both, less 1,000.00 of
// ISR and 1,152.00 of VAT withheld (two thirds): 10,376.00. Each tax waits in
// its own account and goes back to it.
describe('with a received IEPS on the same bill', () => {
  const [PENDING, CODES] = ['1166', ['1130', '1135', '1137', '1165', '1166']];
  const RELEASED = '1130 576.00, 1135 -1728.00, 1137 1152.00, 1165 800.00, 1166 -800.00';
  const GIVEN_BACK = '1130 -576.00, 1135 1728.00, 1137 -1152.00, 1165 -800.00, 1166 800.00';
  const HALF = '1130 288.00, 1135 -864.00, 1137 576.00, 1165 400.00, 1166 -400.00';
  let pending: string;
  const both = (date: string) => seedBill(f, {
    vendorId, method: 'PPD', vatCode: '1135', date, subtotal: '10000.00', vat: '1728.00',
    withheld: { isr: '1000.00', vat: '1152.00' }, ieps: { amount: '800.00', accountId: pending },
  });
  /** `VAT released / VAT parked / IEPS released` of each application, oldest first. */
  const kept = async (paymentId: string): Promise<string[]> => (await query<{ v: string }>(
    `SELECT concat_ws(' / ', iva_reclass_amount, withheld_vat_parked, ieps_reclass_amount) AS v
       FROM payment_applications WHERE payment_id = $1 ORDER BY created_at`, [paymentId])).rows.map((r) => r.v);
  /** Entries of the payment that do not balance: none. */
  const unbalanced = async (paymentId: string): Promise<number> => (await query(
    `SELECT je.id FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id
      WHERE je.entity_id = $1 AND (je.source_id = $2 OR je.reverses_entry_id IN (SELECT id FROM journal_entries WHERE entity_id = $1 AND source_id = $2))
      GROUP BY je.id HAVING SUM(COALESCE(l.debit_amount, 0)) <> SUM(COALESCE(l.credit_amount, 0))`, [f.entityId, paymentId])).rows.length;

  beforeAll(async () => {
    await tenant('MNE-001-909 with IEPS');
    pending = uuidv4();
    await query(
      `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
       VALUES ($1, $2, 'IEPS Pendiente de Acreditar', 'asset', 'current_assets', $3, 'debit', $4)`, [pending, PENDING, f.entityId, f.userId]);
    await query(`INSERT INTO account_roles (tenant_id, entity_id, role, account_id) VALUES ($1, $2, 'ieps_pendiente_acreditar', $3)`,
      [f.tenantId, f.entityId, pending]);
  }, 240_000);

  it('I1 · one application releases the IEPS and parks the withheld VAT, and its unapply gives each back to its own account', async () => {
    const b = await both('2026-01-08');
    const p = await pay(null, '10376.00', '2026-01-15');
    await applyVendorPayment(f.entityId, p, [{ documentId: b.id, amountApplied: '10376.00' }], f.userId, { date: '2026-01-20' });
    expect([await moved(p, CODES), await kept(p)]).toEqual([[RELEASED], ['1728.0000 / 1152.0000 / 800.0000']]);
    await unapplyVendorPayment(f.entityId, p, { billId: b.id, reason: 'Synthetic: wrong bill', date: '2026-02-03' }, f.userId);
    expect(await moved(p, CODES)).toEqual([RELEASED, GIVEN_BACK]);
    await applyVendorPayment(f.entityId, p, [{ documentId: b.id, amountApplied: '10376.00' }], f.userId, { date: '2026-02-04' });
    expect([(await moved(p, CODES)).at(-1), (await kept(p)).at(-1), await unbalanced(p)]).toEqual([RELEASED, '1728.0000 / 1152.0000 / 800.0000', 0]);
  });

  it('I2 · paid in two halves, each payment takes half of both; an unapply gives back one half, and a reversal the other', async () => {
    const b = await both('2026-03-02');
    const [first, second] = [await pay(b.id, '5188.00', '2026-03-10'), await pay(b.id, '5188.00', '2026-03-11')];
    expect([await moved(first, CODES), await moved(second, CODES)]).toEqual([[HALF], [HALF]]);
    const back = '1130 -288.00, 1135 864.00, 1137 -576.00, 1165 -400.00, 1166 400.00';
    await unapplyVendorPayment(f.entityId, second, { billId: b.id, reason: 'Synthetic: wrong bill', date: '2026-03-20' }, f.userId);
    await reverseVendorPayment(f.entityId, first, { reason: 'Synthetic: bounced', date: '2026-03-21' }, f.userId);
    expect([await moved(second, CODES), await moved(first, CODES)]).toEqual([[HALF, back], [HALF, back]]);
    expect([await unbalanced(first), await unbalanced(second)]).toEqual([0, 0]);
  });
});

describe('what the ledger does not park', () => {
  it('N1 · payment_month: one pair, as before the role', async () => {
    await tenant('MNE-001-909 payment_month ledger');
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, KEY, 'payment_month', 'it@example.test');
    const p = await pay((await fees('2026-01-08')).id, '9533.33', '2026-01-20');
    expect([await moved(p), await stored(p)]).toEqual([['1130 1600.00, 1135 -1600.00'], ['1600.0000 / 0.0000']]);
  }, 240_000);

  it('N2 · an entity without the role pays as before and says so with NULL; mapped later, only the next payment parks its own share', async () => {
    await tenant('MNE-001-909 no role yet');
    const role = await query<{ account_id: string }>(
      `DELETE FROM account_roles WHERE entity_id = $1 AND role = $2 RETURNING account_id`, [f.entityId, ROLE]
    );
    const lease = await seedBill(f, {
      vendorId, method: 'PPD', vatCode: '1135', date: '2026-01-05', subtotal: '30000.00', vat: '4800.00', withheld: { isr: '3000.00', vat: '3200.00' },
    });
    const first = await pay(lease.id, '14300.00', '2026-01-20');
    expect([await moved(first), await stored(first)]).toEqual([['1130 2400.00, 1135 -2400.00'], ['2400.0000 / NULL']]);
    await query(`INSERT INTO account_roles (tenant_id, entity_id, role, account_id) VALUES ($1, $2, $3, $4)`, [f.tenantId, f.entityId, ROLE, role.rows[0].account_id]);
    // The first half stays whole in 1130, as every payment before migration 410 does.
    const second = await pay(lease.id, '14300.00', '2026-02-20');
    expect([await moved(second), await stored(second)]).toEqual([['1130 800.00, 1135 -2400.00, 1137 1600.00'], ['2400.0000 / 1600.0000']]);
    await unapplyVendorPayment(f.entityId, first, { billId: lease.id, reason: 'Synthetic: undone', date: '2026-03-02' }, f.userId);
    expect((await moved(first)).at(-1), 'nothing of it was in 1137').toBe('1130 -2400.00, 1135 2400.00');
  }, 240_000);
});
