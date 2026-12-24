import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedBill, type SeededBill } from './helpers/seeded-bill.js';
import { conciliarCheque } from '../../src/services/banking/treasury-posting.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { applyVendorPayment, recordVendorPayment, unapplyVendorPayment } from '../../src/services/payments/payment-service.js';
import { recordFiledReturn } from '../../src/services/fiscal/filed-returns.js';
import { generateFilingWorkpaper } from '../../src/services/fiscal/filing-workpaper.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { monthlyObligations } from '../../src/services/fiscal/monthly-obligations.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { textIn } from '../../src/utils/errors.js';
import { construirDiot } from '../../src/services/sat/diot/diot-service.js';

/**
 * MNE-001-910 (#1778) · THE IVA WITHHELD TO A VENDOR IS OWED FOR THE MONTH ITS BILL IS PAID.
 *
 * LIVA art. 1o.-A: the payer withholds "en el momento en el que pague el precio
 * o la contraprestación y sobre el monto de lo efectivamente pagado" and remits
 * it with the return of that month. The entry credits 2142 when the bill is
 * posted, so the paper of the posting month said it was owed a month early
 * while the DIOT, which reads the payments, said nothing was withheld.
 *
 * The acceptance's case, by hand: fees of 10,000.00 + 1,600.00 dated 2026-01-28,
 * less 1,000.00 of ISR and 1,066.67 of IVA withheld: 9,533.33, paid 2026-02-05.
 * All data is synthetic.
 */
const RFC = 'SIN060101AB1';
const NOTE = fs.readFileSync(path.join(__dirname, '..', 'golden', 'cfdi', 'nota-credito-ppd.xml'), 'utf8');
const LEASE = { subtotal: '30000.00', vat: '4800.00', withheld: { isr: '3000.00', vat: '3200.00' } };

let f: Fixture;
let bank: string;
let vendorId: string;

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

async function tenant(name: string): Promise<void> {
  f = await crearInquilino(name);
  await seedPolicies({ tenantId: f.tenantId });
  bank = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1,$2,'Cheques','Banco',$3,'MXN','checking')`,
    [bank, f.entityId, f.roles.banco]
  );
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-910', 'Synthetic Fees Vendor', $4, 'rfc', 'MXN', $3, $5)`,
    [vendorId, f.entityId, f.userId, RFC, f.cuentas['6100']]
  );
}

/** A PPD bill whose entry credits both withholdings: the fees of the acceptance unless told. */
async function bill(date: string, over: Partial<SeededBill> = {}) {
  const b = await seedBill(f, {
    vendorId, method: 'PPD', vatCode: '1135', date, subtotal: '10000.00', vat: '1600.00', withheld: { isr: '1000.00', vat: '1066.67' }, ...over,
  });
  return { ...b, number: `BILL-${b.uuid.slice(0, 8)}` };
}

type PaymentInput = Parameters<typeof recordVendorPayment>[0];

/** `amount` against `billId`, or on account when there is none. */
async function pay(billId: string | null, amount: string, date: string, over: Partial<PaymentInput> = {}): Promise<string> {
  const r = await recordVendorPayment(
    {
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: date, paymentMethod: 'spei', bankAccountId: bank,
      ...(billId ? { applications: [{ documentId: billId, amountApplied: amount }] } : { applications: [], onAccount: true }), ...over,
    },
    f.userId
  );
  return r.paymentId;
}

/** What the month's paper and its DIOT say was withheld, and what the paper names of it. */
async function month(m: number) {
  const scope = { tenantId: f.tenantId, entityId: f.entityId };
  const wp = await buildIvaWorkpaper({ ...scope, year: 2026, month: m });
  const diot = await construirDiot({ ...scope, anio: 2026, mes: m });
  const cents = (key: string) => wp.settlement?.lines.find((l) => l.key === key)?.cents;
  const named = (code: string): string => wp.findings
    .filter((h) => h.codigo === `IVA-WP-WITHHELD-TO-REMIT-${code}`).map((h) => textIn(h.mensaje, 'en')).join('\n');
  return {
    wp,
    figures: `${cents('withheld_paid_in_month')} / ${cents('withheld_to_remit')} / ${Number(diot.totales.ivaRetenido).toFixed(2)}`,
    vsLedger: named('VS-LEDGER'),
    undone: named('UNDONE'),
    advance: named('ADVANCE'),
    filed: named('FILED-DIFFERS'),
  };
}
/** Paid in the month / to remit / the DIOT, when all three say the same. */
const all = (amount: string): string => `${amount} / ${amount} / ${amount}`;

/** The causes named account for the whole difference between the payments and the entries. */
function explained(text: string, difference: string): void {
  expect(text).toContain(`The difference is ${difference}:`);
  const causes = [...text.slice(text.indexOf('The difference is')).matchAll(/\((-?[\d.]+)\)/g)].map((m) => Number(m[1]));
  expect(causes.reduce((s, c) => s + c, 0), text).toBeCloseTo(Number(difference), 4);
}

describe('the acceptance: fees of 28 January paid on 5 February', () => {
  let fees: Awaited<ReturnType<typeof bill>>;
  beforeAll(async () => {
    await tenant('MNE-001-910 acceptance');
    fees = await bill('2026-01-28');
    await pay(fees.id, '9533.33', '2026-02-05');
  }, 240_000);

  it('A1 · January owes nothing and February owes 1,066.67, as their DIOT say, and each paper names the bill', async () => {
    const [january, february] = [await month(1), await month(2)];
    expect([january.figures, february.figures]).toEqual([all('0.00'), all('1066.67')]);
    explained(january.vsLedger, '-1066.6700');
    expect(january.vsLedger).toContain(`bill ${fees.number}, posted on 2026-01-28, has 1066.6700 of its IVA withheld not paid by the end of the month`);
    explained(february.vsLedger, '1066.6700');
    expect(february.vsLedger).toContain(`bill ${fees.number} was paid this month and its entry is of 2026-01-28`);
    expect(january.wp.settlement?.lines.filter((l) => l.key.startsWith('withheld_') && l.sign !== 0).map((l) => l.key), 'shown, never netted')
      .toEqual(['withheld_by_customers']);
  }, 240_000);

  it('A2 · the entry is the one before: 2142 is credited in January, and February\'s line traces to the payment and to it', async () => {
    const { rows } = await query<{ day: string; credit: string }>(
      `SELECT to_char(je.entry_date, 'YYYY-MM-DD') AS day, l.credit_amount::numeric(19,2)::text AS credit
         FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id
        WHERE je.entity_id = $1 AND l.account_id = $2`,
      [f.entityId, f.cuentas['2142']]
    );
    expect(rows).toEqual([{ day: '2026-01-28', credit: '1066.67' }]);
    const paper = await generateFilingWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 2, forms: ['iva'] });
    for (const key of ['withheld_paid_in_month', 'withheld_to_remit']) {
      const { source } = paper.sections[0].lines.find((l) => l.key === key)!;
      expect(source).toMatchObject({ kind: 'documents', documents: [{ documentId: fees.id, amount: '1066.6700' }] });
      expect(source.entries.map((e) => [e.entryDate, e.net])).toEqual([['2026-01-28', '-1066.6700'], ['2026-02-05', '0.0000']]);
    }
  }, 240_000);

  it('A3 · a month filed with the figure of the entries is named, by the paper and by the list, and stays as it was filed', async () => {
    const scope = entityScope(f.tenantId, f.entityId);
    const filing = (period: string, filedOn: string, ack: string, vat: string) => recordFiledReturn(scope, {
      obligation: 'withholdings', period, filedOn, acknowledgementNumber: ack, captureLine: `LC-${ack}`,
      amountPayable: '2067.00', withheldVatPayable: vat, amountPaid: '2067.00', paidOn: filedOn,
    });
    await filing('2026-01', '2026-02-17', 'OP-SYN-RET01', '1067.00');
    const january = await month(1);
    expect(january.figures).toBe(all('0.00'));
    for (const s of ['acuse OP-SYN-RET01', 'declares 1067.00', 'withheld 0.0000', 'booked 1066.6700', 'complementary return of 2026-01']) {
      expect(january.filed).toContain(s);
    }
    const obligation = async (period: string) => {
      const { obligations } = await monthlyObligations({ tenantId: f.tenantId, entityId: f.entityId }, { period, today: '2026-12-22' });
      return obligations.find((o) => o.obligation === 'withholdings')!;
    };
    const listed = await obligation('2026-01');
    expect(listed.findings.map((x) => x.code)).toEqual(expect.arrayContaining(['withheld_vat_differs']));
    expect(textIn(listed.findings.find((x) => x.code === 'withheld_vat_differs')!.message, 'en')).toContain('the payments of the month withheld 0.00');
    expect(listed.filed?.withheldVatPayable, 'never moved').toBe('1067.00');

    // February filed with what it paid: neither says anything, though its bill is of another month.
    await filing('2026-02', '2026-03-17', 'OP-SYN-RET02', '1067.00');
    expect((await month(2)).filed).toBe('');
    expect((await obligation('2026-02')).findings.map((x) => x.code)).not.toContain('withheld_vat_differs');
  }, 240_000);
});

describe('when the payment counts', () => {
  beforeAll(() => tenant('MNE-001-910 days'), 240_000);

  it('B1 · a bill paid in two halves owes a half in each month of payment, and none in between', async () => {
    const lease = await bill('2026-01-05', LEASE);
    await pay(lease.id, '14300.00', '2026-01-20');
    await pay(lease.id, '14300.00', '2026-03-15');
    const [january, february, march] = [await month(1), await month(2), await month(3)];
    expect([january.figures, february.figures, march.figures]).toEqual([all('1600.00'), all('0.00'), all('1600.00')]);
    explained(january.vsLedger, '-1600.0000');
    expect(january.vsLedger).toContain('has 1600.0000 of its IVA withheld not paid');
    expect(february.vsLedger).toBe('');
    explained(march.vsLedger, '1600.0000');
  }, 240_000);

  it('B2 · paid before its entry is posted, it is of the month of the payment', async () => {
    const late = await bill('2026-04-28', { postedOn: '2026-05-04' });
    await pay(late.id, '9533.33', '2026-04-30');
    const [april, may] = [await month(4), await month(5)];
    expect([april.figures, may.figures]).toEqual([all('1066.67'), all('0.00')]);
    expect(april.vsLedger).toContain(`bill ${late.number} was paid this month and its entry is of 2026-05-04`);
    explained(may.vsLedger, '-1066.6700');
    expect(may.vsLedger).toContain(`bill ${late.number}, posted on 2026-05-04, was paid in an earlier month`);
  }, 240_000);

  it('B3 · a cheque counts the day the bank cashes it', async () => {
    const fees = await bill('2026-06-10');
    const check = await pay(fees.id, '9533.33', '2026-06-25', { paymentMethod: 'check', checkNumber: '000910' });
    expect((await month(6)).figures).toBe(all('0.00'));
    const tx = uuidv4();
    await query(
      `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched)
       VALUES ($1,$2,'2026-07-03',-9533.33,'debit','cheque',false)`,
      [tx, bank]
    );
    await conciliarCheque(f.entityId, check, { transactionId: tx, userId: f.userId });
    const [june, july] = [await month(6), await month(7)];
    expect([june.figures, july.figures]).toEqual([all('0.00'), all('1066.67')]);
    expect(june.vsLedger).toContain('has 1066.6700 of its IVA withheld not paid');
  }, 240_000);

  it('B4 · cash on account counts the day it left, not the day it is applied, and the month of the application says so (MNE-001-1370)', async () => {
    const advance = await pay(null, '9533.33', '2026-07-20');
    const fees = await bill('2026-08-03');
    await applyVendorPayment(f.entityId, advance, [{ documentId: fees.id, amountApplied: '9533.33' }], f.userId, { date: '2026-08-04' });
    const august = await month(8);
    expect(august.figures).toBe(all('0.00'));
    explained(august.vsLedger, '-1066.6700');
    expect(august.vsLedger).toContain(`bill ${fees.number}, posted on 2026-08-03, was paid in an earlier month`);
    expect(august.advance).toContain(`bill ${fees.number}: 1066.6700, paid on 2026-07-20 and applied on 2026-08-04, is of 2026-07`);
    expect((await month(7)).figures, 'the cheque\'s and the advance\'s').toBe(all('2133.34'));
  }, 240_000);

  it('B5 · a payment undone comes off the month as in the DIOT, and off no remittance', async () => {
    const [undone, other] = [await bill('2026-09-03'), await bill('2026-10-02', LEASE)];
    const payment = await pay(undone.id, '9533.33', '2026-09-10');
    await unapplyVendorPayment(f.entityId, payment, { billId: undone.id, reason: 'Synthetic: applied to the wrong bill', date: '2026-10-12' }, f.userId);
    await pay(other.id, '28600.00', '2026-10-20');
    const [september, october] = [await month(9), await month(10)];
    expect(september.figures, 'the month that paid keeps it').toBe(all('1066.67'));
    expect(october.figures).toBe('2133.33 / 3200.00 / 2133.33');
    expect(october.undone).toContain(undone.number);
    expect(october.undone).toContain('withheld_to_remit is 3200.0000, without taking off their 1066.6700');
    explained(october.vsLedger, '-1066.6700');
    expect(october.vsLedger).toContain(`bill ${undone.number} had payments undone this month`);
  }, 240_000);
});

describe('which documents carry it', () => {
  beforeAll(() => tenant('MNE-001-910 documents'), 240_000);

  it('C1 · a vendor credit note never lowers it by itself, and what a discount settles was never paid, so it is never remitted', async () => {
    const fees = await bill('2026-01-08');
    const svc = new PreRegistrationService();
    const up = await svc.processXMLUpload(f.entityId, NOTE
      .replace('55E5E5E5-0005-4E05-8E05-E5E5E5E5E005', uuidv4().toUpperCase()).replace('22B2B2B2-0002-4B02-8B02-B2B2B2B2B002', fees.uuid)
      .replace('CON850101AB3', RFC).replaceAll('2026-08-20', '2026-01-20')
      .replaceAll('2320.00', '1160.00').replaceAll('2000.00', '1000.00').replaceAll('320.00', '160.00'), 'manual_upload', f.userId);
    await expect(svc.processToAccounting(up.preRegistration, f.userId), 'a note on a bill with withholdings waits for a person')
      .rejects.toThrow(/it waits for a person/);
    // 9,533.33 owed, settled with 9,000.00 of cash and 533.33 of discount: 1,066.67 × 9,000.00 / 9,533.33 = 1,007.00.
    await pay(fees.id, '9000.00', '2026-02-10', { applications: [{ documentId: fees.id, amountApplied: '9000.00', discountAmount: '533.33' }] });
    const [january, february, march] = [await month(1), await month(2), await month(3)];
    expect([january.figures, february.figures, march.figures]).toEqual([all('0.00'), all('1007.00'), all('0.00')]);
    explained(january.vsLedger, '-1066.6700');
  }, 240_000);

  it('C2 · an open bill of the opening load is owed when it is paid', async () => {
    const opening = await bill('2026-03-31', { sourceType: 'opening_balance' });
    expect(await month(3)).toMatchObject({ figures: all('0.00'), vsLedger: '' });
    await pay(opening.id, '9533.33', '2026-04-15');
    const april = await month(4);
    expect(april.figures).toBe(all('1066.67'));
    explained(april.vsLedger, '1066.6700');
  }, 240_000);

  it('C3 · a bill in dollars withholds at the rate of the bill, which is what the DIOT declares', async () => {
    // USD 1,066.67 at 18.00 = 19,200.06.
    const usd = await bill('2026-05-28', { usdRate: '18.00' });
    const bankIn = (currency: string) => query('UPDATE bank_accounts SET currency_code = $2 WHERE id = $1', [bank, currency]);
    await bankIn('USD');
    await pay(usd.id, '9533.33', '2026-06-05', { currencyCode: 'USD', exchangeRate: '18.50' });
    await bankIn('MXN');
    const [may, june] = [await month(5), await month(6)];
    expect([may.figures, june.figures]).toEqual([all('0.00'), all('19200.06')]);
    explained(may.vsLedger, '-19200.0600');
    explained(june.vsLedger, '19200.0600');
  }, 240_000);

  it('C4 · an entry of no bill, a reversed one and one that booked another amount are each named', async () => {
    const line = (code: string, side: 'debit' | 'credit', amount: string) => ({
      account_id: f.cuentas[code], debit_amount: side === 'debit' ? amount : null, credit_amount: side === 'credit' ? amount : null, description: 'Synthetic',
    });
    const manual = await createJournalEntry(f.entityId, '2026-07-10', JournalEntryType.STANDARD, 'Synthetic manual withholding',
      [line('6100', 'debit', '50.00'), line('2142', 'credit', '50.00')], f.userId, { autoPost: true, sourceType: 'import_batch' });
    const remitted = await createJournalEntry(f.entityId, '2026-07-17', JournalEntryType.STANDARD, 'Synthetic remittance',
      [line('2142', 'debit', '900.00'), line('6100', 'credit', '900.00')], f.userId, { autoPost: true, sourceType: 'import_batch' });
    const other = await bill('2026-07-05');
    await query(`UPDATE xml_documents SET total_iva_retenido = 1000 WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2)`, [f.entityId, other.uuid]);
    await pay(other.id, '9533.33', '2026-07-20');
    const july = await month(7);
    expect(july.figures).toBe(all('1000.00'));
    explained(july.vsLedger, '-116.6700');
    expect(july.vsLedger).toContain(`entry ${manual.entry_number} of 2026-07-10 is of no bill`);
    expect(july.vsLedger).not.toContain(remitted.entry_number);
    expect(july.vsLedger).toContain(`the entry of bill ${other.number} booked 1066.6700 and its CFDI withholds 1000.0000`);

    const undone = await bill('2026-08-05', { sourceType: 'import_batch' });
    await reverseJournalEntry(undone.entryId, f.userId, { reason: 'Synthetic: booked twice', reversalDate: '2026-09-02' });
    explained((await month(9)).vsLedger, '1066.6700');
    expect((await month(9)).vsLedger).toContain(`the entry of bill ${undone.number} was reversed this month`);
  }, 240_000);
});

describe('one account for both withholdings (withholding_accounts_layout = single)', () => {
  it('D1 · the IVA is told apart by the CFDI of each bill, in the paper and in the list', async () => {
    await tenant('MNE-001-910 single account');
    await query(`UPDATE account_roles SET account_id = $2 WHERE entity_id = $1 AND role = 'iva_retenido_por_pagar'`, [f.entityId, f.cuentas['2141']]);
    f.cuentas['2142'] = f.cuentas['2141'];
    const [paid, unpaid] = [await bill('2026-01-05', LEASE), await bill('2026-01-28')];
    await pay(paid.id, '28600.00', '2026-01-20');
    const january = await month(1);
    expect(january.figures).toBe(all('3200.00'));
    expect(january.vsLedger).toContain('the bills the month booked carry 4266.6700');
    explained(january.vsLedger, '-1066.6700');
    await recordFiledReturn(entityScope(f.tenantId, f.entityId), {
      obligation: 'withholdings', period: '2026-01', filedOn: '2026-02-17', acknowledgementNumber: 'OP-SYN-RET-S', captureLine: 'LC-SYN',
      amountPayable: '8267.00', withheldVatPayable: '4267.00', amountPaid: '8267.00', paidOn: '2026-02-17',
    });
    const { obligations } = await monthlyObligations({ tenantId: f.tenantId, entityId: f.entityId }, { period: '2026-01', today: '2026-12-22' });
    expect(obligations.find((o) => o.obligation === 'withholdings')!.findings.map((x) => x.code)).toContain('withheld_vat_differs');
    expect(unpaid.number).toBeTruthy();
  }, 240_000);
});

describe('vendor_undo_iva_month = payment_month', () => {
  it('E1 · an undone payment counts in no month, in the paper as in the DIOT', async () => {
    await tenant('MNE-001-910 payment month');
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'vendor_undo_iva_month', 'payment_month', 'it@example.test');
    const fees = await bill('2026-01-08');
    const payment = await pay(fees.id, '9533.33', '2026-01-20');
    expect((await month(1)).figures).toBe(all('1066.67'));
    await unapplyVendorPayment(f.entityId, payment, { billId: fees.id, reason: 'Synthetic: applied to the wrong bill', date: '2026-02-12' }, f.userId);
    const [january, february] = [await month(1), await month(2)];
    expect([january.figures, february.figures]).toEqual([all('0.00'), all('0.00')]);
    expect(january.vsLedger).toContain('not paid by the end of the month');
    expect(february.undone).toBe('');
  }, 240_000);
});
