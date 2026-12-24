import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedBill, type SeededBill } from './helpers/seeded-bill.js';
import { conciliarCheque } from '../../src/services/banking/treasury-posting.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { recordFiledReturn } from '../../src/services/fiscal/filed-returns.js';
import { generateFilingWorkpaper } from '../../src/services/fiscal/filing-workpaper.js';
import { buildIvaWorkpaper, type IvaWorkpaperOptions } from '../../src/services/fiscal/iva-workpaper.js';
import { monthlyObligations } from '../../src/services/fiscal/monthly-obligations.js';
import { applyVendorPayment, recordVendorPayment, unapplyVendorPayment } from '../../src/services/payments/payment-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { construirDiot } from '../../src/services/sat/diot/diot-service.js';
import { serializeSatBatch } from '../../src/services/sat/diot/sat-batch.js';
import { textIn } from '../../src/utils/errors.js';

/**
 * MNE-001-1370 (#1534) · THE VAT WITHHELD ON A VENDOR ADVANCE IS OF THE MONTH THE MONEY LEFT.
 *
 * LIVA art. 1o.-A: the payer withholds "en el momento en el que pague el precio
 * o la contraprestación y sobre el monto de lo efectivamente pagado", and art.
 * 1o.-B counts an advance as consideration collected. Its credit asks for the CFDI
 * (art. 5o. fr. II) and for the return that remitted it (fr. IV).
 *
 * By hand: fees of 10,000.00 + 1,600.00 less 1,000.00 of ISR and 1,066.67 of
 * IVA withheld are 9,533.33, paid on account on 2026-01-20 and applied on
 * 2026-02-04 to the bill of 2026-02-03. January withholds 1,066.67; February
 * counts the acts, credits 533.33, and the 1,066.67 once January's withholdings
 * return shows them remitted. All data is synthetic.
 */
const FEES = '9533.33';

let f: Fixture;
let bank: string;
let vendorId: string;

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

async function tenant(name: string): Promise<void> {
  f = await crearInquilino(name);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  bank = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1,$2,'Cheques','Banco',$3,'MXN','checking')`,
    [bank, f.entityId, f.roles.banco]
  );
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, tipo_operacion, created_by)
     VALUES ($1, $2, 'V-1370', 'Synthetic Fees Vendor', 'SIN060101AB1', 'rfc', 'MXN', '03', $3)`,
    [vendorId, f.entityId, f.userId]
  );
}

async function bill(date: string, over: Partial<SeededBill> = {}) {
  const b = await seedBill(f, {
    vendorId, method: 'PPD', vatCode: '1135', date, subtotal: '10000.00', vat: '1600.00', withheld: { isr: '1000.00', vat: '1066.67' }, ...over,
  });
  return { ...b, number: `BILL-${b.uuid.slice(0, 8)}` };
}

type PaymentInput = Parameters<typeof recordVendorPayment>[0];
async function pay(date: string, over: Partial<PaymentInput> = {}): Promise<string> {
  const { paymentId } = await recordVendorPayment({
    entityId: f.entityId, counterpartyId: vendorId, paymentAmount: FEES, paymentDate: date, paymentMethod: 'spei', bankAccountId: bank,
    applications: [], onAccount: true, ...over,
  }, f.userId);
  return paymentId;
}
const payBill = (billId: string, date: string, amount = FEES): Promise<string> =>
  pay(date, { paymentAmount: amount, applications: [{ documentId: billId, amountApplied: amount }], onAccount: undefined });
const apply = (payment: string, billId: string, date: string, amount = FEES) =>
  applyVendorPayment(f.entityId, payment, [{ documentId: billId, amountApplied: amount }], f.userId, { date });
const unapply = (payment: string, billId: string, date: string) =>
  unapplyVendorPayment(f.entityId, payment, { billId, reason: 'Synthetic: applied to the wrong bill', date }, f.userId);

/** A withholdings return of the month, paid whole: 1,000.00 of ISR and the VAT given. */
const file = (period: string, acknowledgementNumber: string, vat: string, replacesAcknowledgement?: string) => {
  const amount = (1000 + Number(vat)).toFixed(2);
  return recordFiledReturn(entityScope(f.tenantId, f.entityId), {
    obligation: 'withholdings', period, filedOn: replacesAcknowledgement ? '2026-12-05' : '2026-12-01', acknowledgementNumber, amountPayable: amount,
    withheldVatPayable: vat, amountPaid: replacesAcknowledgement ? vat : amount, paidOn: replacesAcknowledgement ? '2026-12-05' : '2026-12-01',
    ...(replacesAcknowledgement ? { replacesAcknowledgement } : {}),
  });
};

async function month(m: number, withheldVatRemittances?: IvaWorkpaperOptions['withheldVatRemittances']) {
  const scope = { tenantId: f.tenantId, entityId: f.entityId };
  const wp = await buildIvaWorkpaper({ ...scope, year: 2026, month: m, withheldVatRemittances });
  const diot = await construirDiot({ ...scope, anio: 2026, mes: m });
  const { file: text, refusals } = serializeSatBatch(diot, { proportion: 'taxed_only' });
  const said = (code: string): string => wp.findings.filter((h) => h.codigo === `IVA-WP-${code}`).map((h) => textIn(h.mensaje, 'en')).join('\n');
  return {
    wp, diot, refusals, said,
    /** Paid in the month, to remit, and the DIOT's. */
    withheld: [wp.figures.withheldPaidInMonth, wp.figures.withheldToRemit, diot.totales.ivaRetenido],
    /** The IVA credited: the paper's and the DIOT's. */
    credited: [wp.figures.creditable.tasa16.iva, diot.totales.desglose.tasa16.iva],
    acts: diot.totales.desglose.tasa16.base,
    /** SAT boxes 12 (acts at 16 %), 22 (creditable) and 48 (withheld). */
    boxes: text.split('\r\n').filter(Boolean).map((l) => l.split('|')).map((x) => [x[11], x[21], x[47]]),
    diotSaid: (code: string): string => diot.hallazgos.filter((h) => h.codigo === code).map((h) => textIn(h.mensaje, 'en')).join('\n'),
  };
}
const three = (amount: string): string[] => [amount, amount, amount];
const both = (amount: string): string[] => [amount, amount];

const obligation = async (period: string) => {
  const { obligations } = await monthlyObligations({ tenantId: f.tenantId, entityId: f.entityId }, { period, today: '2026-12-22' });
  return obligations.find((o) => o.obligation === 'withholdings')!;
};

describe('the acceptance: an advance of 20 January applied on 4 February', () => {
  let fees: Awaited<ReturnType<typeof bill>>;
  beforeAll(async () => {
    await tenant('MNE-001-1370 acceptance');
    const advance = await pay('2026-01-20');
    fees = await bill('2026-02-03');
    await apply(advance, fees.id, '2026-02-04');
  }, 240_000);

  it('A1 · January withholds it, in the paper, in the DIOT and in its file; February counts the acts and withholds nothing', async () => {
    const [january, february] = [await month(1), await month(2)];
    expect([january.withheld, february.withheld]).toEqual([three('1066.6700'), three('0.0000')]);
    expect([january.boxes, january.refusals]).toEqual([[['', '', '1067']], []]);
    expect([january.acts, february.acts]).toEqual(['0.0000', '10000.0000']);
    expect(january.credited).toEqual(both('0.0000'));
    expect(january.diotSaid('DIOT-WITHHELD-ON-ADVANCE')).toContain(fees.number);
    expect(january.said('WITHHELD-TO-REMIT-VS-LEDGER')).toContain(`bill ${fees.number} was paid this month and its entry is of 2026-02-03`);
    expect(february.said('WITHHELD-TO-REMIT-VS-LEDGER')).toContain(`bill ${fees.number}, posted on 2026-02-03, was paid in an earlier month`);
  }, 240_000);

  it('A2 · the line of January traces to the bill and to its entry', async () => {
    const paper = await generateFilingWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 1, forms: ['iva'] });
    const { source } = paper.sections[0].lines.find((l) => l.key === 'withheld_to_remit')!;
    expect(source).toMatchObject({ kind: 'documents', documents: [{ documentId: fees.id, amount: '1066.6700' }] });
    expect(source.entries.map((e) => e.entryDate)).toEqual(['2026-02-03']);
  }, 240_000);

  it('A3 · February names January, and holds the credit until January\'s return shows it remitted', async () => {
    const february = await month(2);
    expect(february.said('WITHHELD-TO-REMIT-ADVANCE')).toContain(`bill ${fees.number}: 1066.6700, paid on 2026-01-20 and applied on 2026-02-04, is of 2026-01`);
    expect(february.said('WITHHELD-TO-REMIT-ADVANCE-FILED'), 'January is not filed').toBe('');
    expect(february.credited).toEqual(both('533.3300'));
    expect(february.said('WITHHELD-VAT-ADVANCE-WAITS')).toContain('2026-01');
    expect(february.said('CREDITABLE-VS-LEDGER')).toBe('');
  }, 240_000);

  it('A4 · January filed without it: its paper, the list and February name January as the month to complement, and the return stays', async () => {
    await file('2026-01', 'OP-SYN-RET01', '0.00');
    const [january, february] = [await month(1), await month(2)];
    expect(january.said('WITHHELD-TO-REMIT-FILED-DIFFERS')).toContain('complementary return of 2026-01');
    expect(february.said('WITHHELD-TO-REMIT-ADVANCE-FILED')).toMatch(/2026-01.*OP-SYN-RET01.*0\.00.*1066\.6700.*complementary/s);
    const listed = await obligation('2026-01');
    expect(listed.findings.map((x) => x.code)).toContain('withheld_vat_differs');
    expect(listed.filed?.withheldVatPayable, 'never moved').toBe('0.00');
    expect(february.credited, 'nothing remitted, nothing credited').toEqual(both('533.3300'));
    expect((await obligation('2026-02')).findings.map((x) => x.code)).not.toContain('withheld_vat_differs');
  }, 240_000);

  it('A5 · with January\'s complementary recorded, February credits all of it, once', async () => {
    await file('2026-01', 'OP-SYN-RET01B', '1067.00', 'OP-SYN-RET01');
    const [february, march] = [await month(2), await month(3)];
    expect(february.credited).toEqual(both('1600.0000'));
    expect(february.boxes).toEqual([['10000', '1600', '']]);
    expect(february.said('WITHHELD-VAT-ADVANCE-CREDITED')).toContain('OP-SYN-RET01B');
    expect([february.said('CREDITABLE-VS-LEDGER'), february.said('WITHHELD-VAT-NOTHING-WITHHELD'), february.said('WITHHELD-TO-REMIT-ADVANCE-FILED')]).toEqual(['', '', '']);
    expect(february.wp.parkedVatSettled).toBe('1066.6700');
    expect([march.credited, march.said('WITHHELD-VAT-NOT-CREDITED')]).toEqual([both('0.0000'), '']);
    expect((await obligation('2026-01')).findings.map((x) => x.code)).not.toContain('withheld_vat_differs');
  }, 240_000);
});

describe('which month the money is of', () => {
  beforeAll(() => tenant('MNE-001-1370 days'), 240_000);

  it('B1 · half with the advance and half in the month: a half in each, and the credit of each follows its own return', async () => {
    const advance = await pay('2026-01-10', { paymentAmount: '4766.67' });
    const fees = await bill('2026-02-02');
    await apply(advance, fees.id, '2026-02-03', '4766.67');
    await payBill(fees.id, '2026-02-20', '4766.66');
    const [january, february] = [await month(1), await month(2)];
    expect(january.withheld).toEqual(three('533.3356'));
    expect(february.withheld).toEqual(three('533.3344'));
    expect(february.credited, 'both halves wait').toEqual(both('533.3300'));
    await file('2026-01', 'OP-SYN-B1-01', '533.00');
    await file('2026-02', 'OP-SYN-B1-02', '533.00');
    expect(Number((await month(2)).credited[0])).toBeCloseTo(1066.6656, 3);
    expect(Number((await month(3)).credited[0])).toBeCloseTo(533.3344, 3);
  }, 240_000);

  it('B2 · a return that covers only what its month settled credits that first: an earlier paper does not move', async () => {
    const direct = await bill('2026-04-02');
    await payBill(direct.id, '2026-04-10');
    await file('2026-04', 'OP-SYN-B2', '1067.00');
    const before = (await month(5)).credited[0];
    expect(before).toBe('1066.6700');
    const advance = await pay('2026-04-20');
    const later = await bill('2026-06-02');
    await apply(advance, later.id, '2026-06-03');
    expect((await month(4)).withheld).toEqual(three('2133.3400'));
    expect((await month(5)).credited[0], 'what May credited stays').toBe(before);
    const june = await month(6);
    expect(june.credited).toEqual(both('533.3300'));
    expect(june.said('WITHHELD-TO-REMIT-ADVANCE-FILED')).toContain('2026-04');
  }, 240_000);

  it('B3 · an advance by cheque is of the month the bank cashed it, not of the cheque\'s nor of the application\'s', async () => {
    const check = await pay('2026-07-28', { paymentMethod: 'check', checkNumber: '001370' });
    const tx = uuidv4();
    await query(
      `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched)
       VALUES ($1,$2,'2026-08-03',-9533.33,'debit','cheque',false)`,
      [tx, bank]
    );
    await conciliarCheque(f.entityId, check, { transactionId: tx, userId: f.userId });
    const fees = await bill('2026-09-01');
    await apply(check, fees.id, '2026-09-02');
    expect([(await month(7)).withheld, (await month(8)).withheld, (await month(9)).withheld]).toEqual([three('0.0000'), three('1066.6700'), three('0.0000')]);
  }, 240_000);
});

describe('a credit of the vendor, which moves no cash', () => {
  it('V1 · settles the bill on the day it is applied, and withholds in that month', async () => {
    await tenant('MNE-001-1370 vendor credit');
    const credit = await pay('2026-01-20');
    const fees = await bill('2026-02-03');
    await query(
      `UPDATE vendor_payments SET payment_method = 'vendor_credit', bank_account_id = NULL, credit_note_uuid = $2, credit_note_bill_id = $3 WHERE id = $1`,
      [credit, uuidv4(), fees.id]
    );
    await apply(credit, fees.id, '2026-02-04');
    const [january, february] = [await month(1), await month(2)];
    expect([january.withheld, february.withheld]).toEqual([three('0.0000'), three('1066.6700')]);
    expect(february.said('WITHHELD-TO-REMIT-ADVANCE')).toBe('');
  }, 240_000);
});

describe('the same cash is withheld once', () => {
  it('C1 · undone and applied to another bill, the month of the undo nets to nothing and the money\'s month keeps one withholding', async () => {
    await tenant('MNE-001-1370 undo');
    const advance = await pay('2026-01-20');
    const [wrong, right] = [await bill('2026-02-03'), await bill('2026-03-02')];
    await apply(advance, wrong.id, '2026-02-04');
    await unapply(advance, wrong.id, '2026-03-10');
    await apply(advance, right.id, '2026-04-06');
    const months = [await month(1), await month(2), await month(3), await month(4)];
    expect(months.map((m) => m.withheld)).toEqual([three('1066.6700'), three('0.0000'), three('0.0000'), three('0.0000')]);
    // Remitted with January's return: February credited it, March gave the wrong bill's back and April credits the right one's.
    await file('2026-01', 'OP-SYN-C1', '1067.00');
    expect([(await month(2)).credited[0], (await month(3)).credited[0], (await month(4)).credited[0]]).toEqual(['1600.0000', '-1600.0000', '1600.0000']);
  }, 240_000);

  it('C2 · applied and undone in the same month, it withheld nothing', async () => {
    await tenant('MNE-001-1370 same month');
    const advance = await pay('2026-01-20');
    const wrong = await bill('2026-02-03');
    await apply(advance, wrong.id, '2026-02-04');
    await unapply(advance, wrong.id, '2026-02-10');
    expect([(await month(1)).withheld, (await month(2)).withheld]).toEqual([three('0.0000'), three('0.0000')]);
  }, 240_000);

  it('C3 · under vendor_undo_iva_month = payment_month only the live application counts, in the money\'s month', async () => {
    await tenant('MNE-001-1370 payment month');
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'vendor_undo_iva_month', 'payment_month', 'it@example.test');
    const advance = await pay('2026-01-20');
    const [wrong, right] = [await bill('2026-02-03'), await bill('2026-03-02')];
    await apply(advance, wrong.id, '2026-02-04');
    await unapply(advance, wrong.id, '2026-03-10');
    expect((await month(1)).withheld).toEqual(three('0.0000'));
    await apply(advance, right.id, '2026-04-06');
    const january = await month(1);
    expect(january.withheld).toEqual(three('1066.6700'));
    expect(january.wp.withheldOnPayment.map((d) => d.documentId)).toEqual([right.id]);
  }, 240_000);
});

describe('a bill paid on behalf of a third party', () => {
  beforeAll(async () => {
    await tenant('MNE-001-1370 third party');
    // Its entry makes the whole of it a debt of the third party, as the door of MNE-001-1003 writes it.
    const { rows: [role] } = await query<{ account_id: string }>(
      `SELECT account_id FROM account_roles WHERE entity_id = $1 AND role = 'cxc_terceros'`, [f.entityId]
    );
    const third = await bill('2026-01-08', { owedByThirdPartyIn: role.account_id });
    await payBill(third.id, '2026-01-20');
  }, 240_000);

  it('T1 · the paper remits what was withheld on it and says the DIOT leaves it out', async () => {
    const january = await month(1);
    expect(january.withheld).toEqual(['1066.6700', '1066.6700', '0.0000']);
    expect(january.said('WITHHELD-TO-REMIT-THIRD-PARTY')).toContain('1066.6700');
    expect(january.diotSaid('DIOT-THIRD-PARTY-LEFT-OUT')).not.toBe('');
  }, 240_000);

  it('T2 · with declare_not_creditable the DIOT carries it and nothing differs', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'diot_third_party_vat', 'declare_not_creditable', f.userId);
    const january = await month(1);
    expect([january.withheld, january.said('WITHHELD-TO-REMIT-THIRD-PARTY')]).toEqual([three('1066.6700'), '']);
  }, 240_000);
});
