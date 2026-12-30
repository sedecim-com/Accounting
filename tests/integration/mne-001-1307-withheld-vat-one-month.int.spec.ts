import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { checkWithheldVatCreditMonth } from '../../src/ai/doctor-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { recordFiledReturn, type FiledReturnFiling } from '../../src/services/fiscal/filed-returns.js';
import { generateFilingWorkpaper } from '../../src/services/fiscal/filing-workpaper.js';
import { conciliarCheque } from '../../src/services/banking/treasury-posting.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { recordVendorPayment, reverseVendorPayment } from '../../src/services/payments/payment-service.js';
import { dismissPolicy, getPolicySpec, reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { construirDiot } from '../../src/services/sat/diot/diot-service.js';
import { textIn, ValidationError } from '../../src/utils/errors.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedBill } from './helpers/seeded-bill.js';

/**
 * MNE-001-1307 (#1534) · THE IVA WITHHELD IS CREDITED ONLY AFTER ITS
 * REMITTANCE, AND THE PANEL NO LONGER OFFERS THE MONTH OF THE PAYMENT.
 *
 * LIVA art. 5o. fr. IV: «El impuesto retenido y enterado, podrá ser acreditado
 * en la declaración de pago mensual siguiente a la declaración en la que se
 * haya efectuado el entero de la retención». By hand: fees of 10,000.00 +
 * 1,600.00, less 1,000.00 of ISR and 1,066.67 of IVA withheld, paid on
 * 2026-07-20 and remitted with July's return in August. July credits
 * 1,600.00 − 1,066.67 = 533.33 and August's paper the 1,066.67.
 *
 * An entity that had answered `payment_month` keeps its row, is read as
 * `after_remittance` and is told once, with the months its books credited
 * early. What it posted and filed is not touched, and what a month already
 * filed with is not credited a second time. All data is synthetic.
 */

const KEY = 'withheld_vat_credit_month';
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
     VALUES ($1, $2, 'V-1307', 'Synthetic Fees Vendor', 'SIN060101AB1', 'rfc', 'MXN', '03', $3)`,
    [vendorId, f.entityId, f.userId]
  );
}

const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

/** The answer as a release before this one stored it: today no writer files it, nor any other text that is not the option. */
const answeredBefore = (value = 'payment_month') => query(
  `UPDATE policy_decisions SET status = 'resolved', resolved_value = $4, resolved_by = 'old@example.test', resolved_at = NOW()
    WHERE tenant_id = $1 AND entity_id = $2 AND key = $3`, [f.tenantId, f.entityId, KEY, value]
);
const storedAnswer = async () => (await query(
  `SELECT status, resolved_value, resolved_by FROM policy_decisions WHERE tenant_id = $1 AND entity_id = $2 AND key = $3`,
  [f.tenantId, f.entityId, KEY]
)).rows;

const billed = async (month: string): Promise<string> => (await seedBill(f, {
  vendorId, method: 'PPD', vatCode: '1135', date: `${month}-08`, subtotal: '10000.00', vat: '1600.00',
  withheld: { isr: '1000.00', vat: '1066.67' },
})).id;

/** Fees paid in one month: billed in it and paid whole, unless told. */
async function fees(month: string, billId?: string, amount = '9533.33'): Promise<string> {
  const documentId = billId ?? await billed(month);
  const r = await recordVendorPayment({
    entityId: f.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: `${month}-20`, paymentMethod: 'spei',
    bankAccountId: bank, applications: [{ documentId, amountApplied: amount }],
  }, f.userId);
  return r.paymentId;
}

/** The same, posted as under `payment_month`: the whole IVA in 1130 and a stored 0. */
const feesCreditedWhole = (month: string, billId?: string, amount?: string): Promise<string> => asBefore(() => fees(month, billId, amount));
async function asBefore(pay: () => Promise<string>): Promise<string> {
  const role = await query<{ account_id: string }>(
    `DELETE FROM account_roles WHERE entity_id = $1 AND role = 'iva_retenido_por_acreditar' RETURNING account_id`, [f.entityId]
  );
  const paymentId = await pay();
  await query(`INSERT INTO account_roles (tenant_id, entity_id, role, account_id) VALUES ($1, $2, 'iva_retenido_por_acreditar', $3)`,
    [f.tenantId, f.entityId, role.rows[0].account_id]);
  await query(`UPDATE payment_applications SET withheld_vat_parked = 0 WHERE payment_id = $1`, [paymentId]);
  return paymentId;
}

/** Fees paid by a cheque signed on one day and cashed by the bank on another. */
async function feesByCheque(signedOn: string, cashedOn: string): Promise<string> {
  const documentId = await billed('2026-06');
  const { paymentId } = await recordVendorPayment({
    entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '9533.33', paymentDate: signedOn, paymentMethod: 'check',
    checkNumber: uuidv4().slice(0, 6), bankAccountId: bank, applications: [{ documentId, amountApplied: '9533.33' }],
  }, f.userId);
  const transactionId = uuidv4();
  await query(
    `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched)
     VALUES ($1, $2, $3::date, -9533.33, 'debit', 'cheque', false)`, [transactionId, bank, cashedOn]
  );
  await conciliarCheque(f.entityId, paymentId, { transactionId, userId: f.userId });
  return paymentId;
}

const file = (o: Partial<FiledReturnFiling> & Pick<FiledReturnFiling, 'obligation' | 'acknowledgementNumber'>) =>
  recordFiledReturn(entityScope(f.tenantId, f.entityId), { period: '2026-07', filedOn: '2026-12-01', amountPayable: '0.00', ...o });
const remitJuly = () => file({
  obligation: 'withholdings', acknowledgementNumber: 'OP-SYN-RET07', amountPayable: '2067.00', withheldVatPayable: '1067.00',
  amountPaid: '2067.00', paidOn: '2026-12-01',
});

async function paper(month: number) {
  const wp = await buildIvaWorkpaper({ ...scope(), year: 2026, month });
  return {
    credited16: wp.figures.creditable.tasa16.iva, withheld: wp.withheldVat, ledger: wp.ledger.iva_acreditable,
    early: wp.findings.filter((h) => h.codigo === 'IVA-WP-WITHHELD-VAT-CREDITED-EARLY').map((h) => textIn(h.mensaje, 'en')),
    notCredited: wp.findings.filter((h) => h.codigo === 'IVA-WP-WITHHELD-VAT-NOT-CREDITED').map((h) => textIn(h.mensaje, 'en')),
    released: wp.findings.filter((h) => h.codigo === 'IVA-WP-WITHHELD-VAT-EARLY-RELEASED').map((h) => textIn(h.mensaje, 'en')),
    releasedEs: wp.findings.filter((h) => h.codigo === 'IVA-WP-WITHHELD-VAT-EARLY-RELEASED').map((h) => textIn(h.mensaje, 'es')),
    tieOut: wp.findings.filter((h) => h.codigo === 'IVA-WP-CREDITABLE-VS-LEDGER').map((h) => textIn(h.mensaje, 'en')),
  };
}
async function diot(month: number) {
  const d = await construirDiot({ ...scope(), anio: 2026, mes: month });
  return {
    rows: d.renglones.map((r) => `${r.desglose.tasa16.iva} / ${r.ivaRetenido}`),
    credited16: d.renglones.reduce((sum, r) => sum + Number(r.desglose.tasa16.iva), 0).toFixed(4),
    early: d.hallazgos.filter((h) => h.codigo === 'DIOT-WITHHELD-VAT-CREDITED-EARLY').map((h) => textIn(h.mensaje, 'en')),
  };
}
/** Everything posted and filed for the entity, to say that nothing moved. */
const books = async (): Promise<unknown> => (await query(
  `SELECT (SELECT md5(string_agg(l::text, '|' ORDER BY l.id)) FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id WHERE j.entity_id = $1) AS lines,
          (SELECT md5(string_agg(r::text, '|' ORDER BY r.id)) FROM filed_tax_returns r WHERE r.entity_id = $1) AS returns`, [f.entityId]
)).rows[0];

describe('no other answer', () => {
  beforeAll(async () => {
    await tenant('MNE-001-1307 one month');
    await fees('2026-07');
  }, 240_000);

  it('O1 · July credits 533.33 and August, once July\'s withholdings are remitted, the 1,066.67; no notice for who never answered', async () => {
    expect((await paper(7)).credited16).toBe('533.3300');
    await remitJuly();
    const august = await paper(8);
    expect(august.credited16).toBe('1066.6700');
    expect([august.early, (await diot(7)).early, (await checkWithheldVatCreditMonth(scope())).level]).toEqual([[], [], 'ok']);
  }, 240_000);

  it('O2 · the panel offers one option, and answering payment_month is refused citing LIVA art. 5o. fr. IV, with nothing written', async () => {
    expect(getPolicySpec(KEY)!.options.map((o) => o.value)).toEqual(['after_remittance']);
    const refused = await resolvePolicy(scope(), KEY, 'payment_month', 'it@example.test').then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(ValidationError);
    expect((refused as ValidationError).message).toMatch(/LIVA art\. 5o\. fr\. IV/);
    expect((await storedAnswer())[0]).toMatchObject({ status: 'pending', resolved_value: null });
    await resolvePolicy(scope(), KEY, 'after_remittance', 'it@example.test');
    expect((await storedAnswer())[0]).toMatchObject({ status: 'resolved', resolved_value: 'after_remittance' });
  }, 240_000);
});

describe('an entity that had answered payment_month', () => {
  let before: unknown;
  beforeAll(async () => {
    await tenant('MNE-001-1307 answered before');
    await answeredBefore();
    await feesCreditedWhole('2026-06');
    await feesCreditedWhole('2026-07');
    before = await books();
  }, 240_000);

  it('A1 · is read as after_remittance, and the paper, the DIOT and doctor each say it once, with June and July; nothing posted moves', async () => {
    const july = await paper(7);
    expect([july.credited16, july.withheld.value, july.withheld.awaitingRemittance]).toEqual(['533.3300', 'after_remittance', '1066.6700']);
    const said = [july.early, (await paper(9)).early, (await diot(7)).early];
    for (const notice of said) {
      expect(notice).toHaveLength(1);
      for (const part of ['payment_month', '2026-06 (1066.67)', '2026-07 (1066.67)', 'LIVA art. 5o. fr. IV', 'CFF art. 32']) expect(notice[0]).toContain(part);
    }
    const doctor = await checkWithheldVatCreditMonth(scope());
    expect(doctor.level).toBe('warn');
    expect(doctor.detail).toContain('2026-06 (1066.67), 2026-07 (1066.67)');
    expect([await books(), (await storedAnswer())[0]]).toEqual([before, { status: 'resolved', resolved_value: 'payment_month', resolved_by: 'old@example.test' }]);
  }, 240_000);

  it('A2 · August does not credit again what July\'s filed return already carried; with July amended by a person, it does', async () => {
    await file({ obligation: 'iva_monthly', acknowledgementNumber: 'OP-SYN-IVA07' });
    await remitJuly();
    const august = await paper(8);
    expect(august.credited16, 'July credited it: twice is not the law').toBe('0.0000');
    expect(august.withheld.credited).toEqual([]);
    expect(august.withheld.notCredited).toEqual([{ period: '2026-07', amount: '1066.6700' }]);
    expect(august.notCredited).toHaveLength(1);
    for (const part of ['1066.6700', '2026-07', 'OP-SYN-IVA07', 'CFF art. 32']) expect(august.notCredited[0]).toContain(part);
    expect(august.tieOut, 'neither side credits it in August').toEqual([]);

    await file({
      obligation: 'iva_monthly', acknowledgementNumber: 'OP-SYN-IVA07-C1', replacesAcknowledgement: 'OP-SYN-IVA07', filedOn: '2026-12-02', amountPayable: '1067.00',
    });
    expect((await paper(8)).credited16).toBe('1066.6700');
  }, 240_000);

  it('A3 · a bill half paid under the old answer parks, with its second half, that half\'s share and no more', async () => {
    const billId = await billed('2026-04');
    await feesCreditedWhole('2026-04', billId, '4766.67');
    const second = await fees('2026-05', billId, '4766.66');
    const row = (await query<{ released: string; parked: string }>(
      `SELECT iva_reclass_amount::text AS released, withheld_vat_parked::text AS parked FROM payment_applications WHERE payment_id = $1`, [second]
    )).rows[0];
    // 1,066.67 × 800 / 1,600 = 533.33, to the cent the halves round to.
    expect(Math.abs(Number(row.released) - 800)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(Number(row.parked) - 533.33)).toBeLessThanOrEqual(0.01);
  }, 240_000);

  it('A4 · the next payment is parked as every other, and answering the key again ends the notice', async () => {
    const paymentId = await fees('2026-10');
    expect((await query(`SELECT withheld_vat_parked::text AS v FROM payment_applications WHERE payment_id = $1`, [paymentId])).rows).toEqual([{ v: '1066.6700' }]);
    expect((await paper(10)).early[0]).not.toContain('2026-10');
    await reopenPolicy(scope(), KEY);
    await resolvePolicy(scope(), KEY, 'after_remittance', 'it@example.test');
    expect([(await paper(10)).early, (await diot(7)).early, (await checkWithheldVatCreditMonth(scope())).level]).toEqual([[], [], 'ok']);
  }, 240_000);
});

const reverse = (paymentId: string, date: string) =>
  reverseVendorPayment(f.entityId, paymentId, { reason: 'Synthetic: the transfer came back', date }, f.userId);
/** What the auxiliary of an account holds at the end of a day: debits less credits. */
const auxiliary = async (code: string, day: string): Promise<string> => (await query<{ v: string }>(
  `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,4)::text AS v
     FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
    WHERE j.entity_id = $1 AND j.status = 'posted' AND l.account_id = $2 AND j.entry_date <= $3::date`,
  [f.entityId, f.cuentas[code], day]
)).rows[0].v;
/** Acts of the same vendor in a month: the DIOT takes creditable VAT only beside them. */
async function plainBill(month: string): Promise<void> {
  const b = await seedBill(f, { vendorId, method: 'PPD', vatCode: '1135', date: `${month}-08` });
  await fees(month, b.id, '1160.00');
}
const credits = async (months: number[]): Promise<string[]> => {
  const out: string[] = [];
  for (const m of months) out.push((await paper(m)).credited16);
  return out;
};
const sum = (list: string[]): number => Number(list.reduce((s, v) => s + Number(v), 0).toFixed(2));

describe('the same vendor under the default: each cent once', () => {
  it('B1 · remitted late: nothing in August until the return is recorded, then the 1,066.67 in August and in no later month; paper, DIOT and auxiliaries agree', async () => {
    await tenant('MNE-001-1307 late');
    await fees('2026-07');
    await plainBill('2026-08');
    expect(await credits([7, 8, 9])).toEqual(['533.3300', '160.0000', '0.0000']);
    expect([await auxiliary('1130', '2026-07-31'), await auxiliary('1137', '2026-07-31')]).toEqual(['533.3300', '1066.6700']);

    await remitJuly(); // filed and paid on December 1st: months late.
    expect(await credits([7, 8, 9]), 'late, it stays the credit of August').toEqual(['533.3300', '1226.6700', '0.0000']);
    expect([(await diot(7)).credited16, (await diot(8)).credited16, (await diot(9)).credited16]).toEqual(['533.3300', '1226.6700', '0.0000']);
    // 1130 and 1137 together hold what the two papers credit, until August's determination moves it.
    expect(Number(await auxiliary('1130', '2026-08-31')) + Number(await auxiliary('1137', '2026-08-31'))).toBeCloseTo(533.33 + 1226.67, 2);
    for (const m of [7, 8]) expect((await paper(m)).tieOut).toEqual([]);
  }, 240_000);

  it('B2 · the bill paid in two months: each half withholds, waits and is credited in its own following month, 1,600.00 in all', async () => {
    await tenant('MNE-001-1307 two payments');
    const billId = await billed('2026-07');
    await fees('2026-07', billId, '4766.67');
    await fees('2026-08', billId, '4766.66');
    const remit = (period: string, n: string) => file({
      period, obligation: 'withholdings', acknowledgementNumber: n, amountPayable: '533.00', withheldVatPayable: '533.00', amountPaid: '533.00', paidOn: '2026-12-01',
    });
    await remit('2026-07', 'OP-SYN-HALF07');
    await remit('2026-08', 'OP-SYN-HALF08');
    const [july, august, september, october] = await credits([7, 8, 9, 10]);
    expect(Number(july)).toBeCloseTo(266.67, 1);
    expect(Number(august)).toBeCloseTo(800, 1);
    expect(Number(september)).toBeCloseTo(533.33, 1);
    expect(october).toBe('0.0000');
    expect(sum([july, august, september])).toBe(1600);
  }, 240_000);

  it('B3 · the payment reversed in August leaves nothing credited: 533.33 in July and −533.33 in August', async () => {
    await tenant('MNE-001-1307 reversed');
    const paymentId = await fees('2026-07');
    await remitJuly();
    await reverse(paymentId, '2026-08-12');
    expect(await credits([7, 8, 9])).toEqual(['533.3300', '-533.3300', '0.0000']);
    expect([await auxiliary('1130', '2026-08-31'), await auxiliary('1137', '2026-08-31')]).toEqual(['0.0000', '0.0000']);
  }, 240_000);
});

describe('the same vendor with the retired answer stored: never twice', () => {
  it('C1 · July filed outside this record: August holds the 1,066.67 back and says no return is recorded; the DIOT declares July whole and nothing more', async () => {
    await tenant('MNE-001-1307 no return recorded');
    await answeredBefore();
    await feesCreditedWhole('2026-07');
    await plainBill('2026-08');
    const before = await books();
    expect((await credits([8]))[0]).toBe('160.0000');
    expect(await books(), 'a paper writes nothing').toEqual(before);

    await remitJuly();
    const august = await paper(8);
    expect(august.credited16, 'the ledger credited it in July, and July may have been filed with it').toBe('160.0000');
    expect(august.withheld.notCredited).toEqual([{ period: '2026-07', amount: '1066.6700' }]);
    expect(august.notCredited[0]).toContain('no IVA return is recorded for 2026-07');
    expect([(await diot(7)).credited16, (await diot(8)).credited16]).toEqual(['1600.0000', '160.0000']);
    expect([await auxiliary('1130', '2026-08-31'), await auxiliary('1137', '2026-08-31')]).toEqual(['1760.0000', '0.0000']);

    // The person says July went without it: answering again credits it, once.
    await reopenPolicy(scope(), KEY);
    await resolvePolicy(scope(), KEY, 'after_remittance', 'it@example.test');
    expect(await credits([7, 8, 9])).toEqual(['533.3300', '1226.6700', '0.0000']);
  }, 240_000);

  it('C2 · a payment undone in its own month is no month credited early; one reversed later still names the month its books credited it', async () => {
    await tenant('MNE-001-1307 undone');
    await answeredBefore();
    await reverse(await feesCreditedWhole('2026-05'), '2026-05-28');
    expect((await checkWithheldVatCreditMonth(scope())).detail).not.toContain('2026-05');
    await reverse(await feesCreditedWhole('2026-07'), '2026-08-12');
    await file({ obligation: 'iva_monthly', acknowledgementNumber: 'OP-SYN-IVA07' });
    await remitJuly();
    expect((await checkWithheldVatCreditMonth(scope())).detail).toContain('2026-07 (1066.67)');
    // July was filed with the 1,600.00; August takes the 1,600.00 out and adds none of it.
    expect((await credits([8]))[0]).toBe('-1600.0000');
  }, 240_000);

  it('C3 · an answer of the whole tenant is read, named and settled entity by entity', async () => {
    await tenant('MNE-001-1307 tenant answer');
    await query(`DELETE FROM policy_decisions WHERE tenant_id = $1 AND entity_id = $2 AND key = $3`, [f.tenantId, f.entityId, KEY]);
    await query(
      `INSERT INTO policy_decisions (tenant_id, key, category, question, impact, options, default_value, priority, status, resolved_value, resolved_by, resolved_at)
       VALUES ($1, $2, 'fiscal', 'q', 'i', '[]'::jsonb, 'after_remittance', 63, 'resolved', 'payment_month', 'old@example.test', NOW())`,
      [f.tenantId, KEY]
    );
    await feesCreditedWhole('2026-07');
    expect([(await paper(7)).early.length, (await checkWithheldVatCreditMonth(scope())).level]).toEqual([1, 'warn']);
    await reopenPolicy(scope(), KEY);
    await resolvePolicy(scope(), KEY, 'after_remittance', 'it@example.test');
    expect([(await paper(7)).early.length, (await checkWithheldVatCreditMonth(scope())).level]).toEqual([0, 'ok']);
  }, 240_000);
});

/** July's IVA return, original or amended, with its result: positive is payable, negative in favour. */
const julyReturn = (n: string, result: string, replaces?: string, credits?: FiledReturnFiling['credits']) => file({
  obligation: 'iva_monthly', acknowledgementNumber: n, replacesAcknowledgement: replaces, filedOn: '2026-12-01', credits,
  amountPayable: Number(result) > 0 ? result : '0.00', balanceInFavor: Number(result) < 0 ? result.slice(1) : '0.00',
});
const august = async (): Promise<string> => (await paper(8)).credited16;

describe('what releases the credit of a month credited early', () => {
  it('D1 · reopening the key, or dismissing it, answers nothing: August holds the credit until the key is answered', async () => {
    await tenant('MNE-001-1307 interrupted reopening');
    await answeredBefore();
    await feesCreditedWhole('2026-07');
    await julyReturn('OP-SYN-IVA07', '3000.00');
    await remitJuly();
    expect(await august()).toBe('0.0000');
    await reopenPolicy(scope(), KEY);
    const reopened = await paper(8);
    expect([reopened.credited16, reopened.withheld.notCredited]).toEqual(['0.0000', [{ period: '2026-07', amount: '1066.6700' }]]);
    expect(reopened.withheld.defined, 'nobody has answered').toBe(false);
    expect([reopened.early.length, (await diot(8)).early.length, (await checkWithheldVatCreditMonth(scope())).level]).toEqual([1, 1, 'warn']);
    await dismissPolicy(scope(), KEY, 'it@example.test');
    expect(await august()).toBe('0.0000');
    await reopenPolicy(scope(), KEY);
    await resolvePolicy(scope(), KEY, 'after_remittance', 'it@example.test');
    const answered = await paper(8);
    expect([answered.credited16, answered.released.length]).toEqual(['1066.6700', 1]);
    for (const part of ['1066.6700', '2026-07', 'is answered after_remittance']) expect(answered.released[0]).toContain(part);
  }, 240_000);

  it('D2 · a row an earlier release reopened keeps no answer: the application that released the IVA and parked none of it holds the credit', async () => {
    await tenant('MNE-001-1307 reopened before');
    await feesCreditedWhole('2026-07');
    await remitJuly();
    expect((await storedAnswer())[0]).toMatchObject({ status: 'pending', resolved_value: null });
    const held = await paper(8);
    expect([held.credited16, held.withheld.notCredited]).toEqual(['0.0000', [{ period: '2026-07', amount: '1066.6700' }]]);
  }, 240_000);

  it('D3 · an amended return releases it only when its result says the IVA was taken out; one amended for another reason, or that puts it back, does not', async () => {
    await tenant('MNE-001-1307 amended');
    await answeredBefore();
    await feesCreditedWhole('2026-07');
    await remitJuly();
    // 500.00 in favour with the 1,066.67 credited: without it, 567.00 payable.
    await julyReturn('N0', '-500.00');
    await julyReturn('C1', '-200.00', 'N0');
    const unrelated = await paper(8);
    expect(unrelated.credited16, 'amended by 300.00 for another reason').toBe('0.0000');
    expect(unrelated.notCredited[0]).toContain('C1');
    await julyReturn('C2', '5000.00', 'C1');
    expect(await august(), 'higher by far more than the IVA: it does not say why').toBe('0.0000');
    await julyReturn('C3', '6067.00', 'C2');
    const corrected = await paper(8);
    expect([corrected.credited16, corrected.released.length]).toEqual(['1066.6700', 1]);
    expect(corrected.released[0]).toContain('C3');
    await julyReturn('C4', '6300.00', 'C3');
    expect(await august(), 'a later amendment for another reason does not put it back').toBe('1066.6700');
    await julyReturn('C5', '5233.00', 'C4');
    expect(await august(), 'put back').toBe('0.0000');
  }, 240_000);

  it('D4 · an earlier balance dropped or credited by the amended return is neither the IVA taken out nor hides it', async () => {
    await tenant('MNE-001-1307 amended with a credit');
    await answeredBefore();
    await feesCreditedWhole('2026-07');
    await remitJuly();
    await file({ obligation: 'iva_monthly', period: '2026-05', acknowledgementNumber: 'MAY', balanceInFavor: '1067.00' });
    const may = [{ sourceAcknowledgement: 'MAY', amount: '1067.00' }];
    await julyReturn('N0', '100.00', undefined, may);
    await julyReturn('C1', '1167.00', 'N0');
    expect(await august(), 'the payable rose by May\'s balance, not by the IVA').toBe('0.0000');
    await julyReturn('C2', '1167.00', 'C1', may);
    expect(await august(), 'the same payable, with May\'s balance and without the IVA').toBe('1066.6700');
  }, 240_000);

  it('D5 · posted before the ledger parked anything, only the answer tells it, and reopening keeps that answer; with no account to park in, a new payment is not one of them', async () => {
    await tenant('MNE-001-1307 before the column');
    await answeredBefore();
    const old = await feesCreditedWhole('2026-07');
    await query('UPDATE payment_applications SET withheld_vat_parked = NULL, vat_unsupported_amount = NULL WHERE payment_id = $1', [old]);
    await remitJuly();
    expect(await august()).toBe('0.0000');
    await reopenPolicy(scope(), KEY);
    expect(await august()).toBe('0.0000');

    await query(`DELETE FROM account_roles WHERE entity_id = $1 AND role = 'iva_retenido_por_acreditar'`, [f.entityId]);
    const now = await fees('2026-09');
    expect((await query('SELECT withheld_vat_parked AS v FROM payment_applications WHERE payment_id = $1', [now])).rows).toEqual([{ v: null }]);
    await file({ period: '2026-09', obligation: 'withholdings', acknowledgementNumber: 'RET09', amountPayable: '1067.00', withheldVatPayable: '1067.00', amountPaid: '1067.00', paidOn: '2026-12-01' });
    const october = await paper(10);
    expect([october.credited16, october.early[0].includes('2026-09')]).toEqual(['1066.6700', false]);
  }, 240_000);
});

const remitted = (period: string, vat: string) => file({
  period, obligation: 'withholdings', acknowledgementNumber: `RET-${period}`, amountPayable: vat, withheldVatPayable: vat, amountPaid: vat, paidOn: '2026-12-01',
});
const parkedOfBill = async (billId: string): Promise<string[]> => (await query<{ v: string }>(
  `SELECT pa.withheld_vat_parked::numeric(19,2)::text AS v FROM payment_applications pa JOIN vendor_payments vp ON vp.id = pa.payment_id
    WHERE pa.bill_id = $1 AND pa.unapplied_at IS NULL ORDER BY vp.payment_date, vp.created_at`, [billId]
)).rows.map((r) => r.v);

describe('a payment of today is not a credit taken early', () => {
  it('E1 · four new bills in two payments each, with the retired answer stored: 6,400.00 in all and no month in the notice', async () => {
    await tenant('MNE-001-1307 new payments');
    await answeredBefore();
    for (let i = 0; i < 4; i++) {
      const billId = await billed('2026-07');
      await fees('2026-07', billId, '4766.67');
      await fees('2026-08', billId, '4766.66');
    }
    await remitted('2026-07', '2133.00');
    await remitted('2026-08', '2133.00');
    const months = await credits([7, 8, 9, 10]);
    expect(months.reduce((s, v) => s + Math.round(Number(v) * 10_000), 0)).toBe(64_000_000); // 6,400.0000, never 6,399.9824
    const [september, declared, doctor] = [await paper(9), await diot(9), await checkWithheldVatCreditMonth(scope())];
    for (const text of [september.early[0], declared.early[0], doctor.detail]) expect(text).not.toMatch(/2026-0[789]/);
    expect(september.notCredited).toEqual([]);
  }, 240_000);

  it('E2 · one month with an early payment and a new one: only the early one is held, of the same bill and of two', async () => {
    await tenant('MNE-001-1307 mixed month');
    await answeredBefore();
    const both = await billed('2026-07');
    await feesCreditedWhole('2026-07', both, '4766.67');
    await fees('2026-07', both, '4766.66');
    await fees('2026-07');
    await remitted('2026-07', '2133.00');
    const mixed = await paper(8);
    // 533.34 went early; the other 533.33 and the second bill's 1,066.67 wait for August.
    expect(Number(mixed.credited16)).toBeCloseTo(1600, 1);
    expect(Number(mixed.withheld.notCredited[0].amount)).toBeCloseTo(533.33, 1);
    expect(Number(mixed.credited16) + Number(mixed.withheld.notCredited[0].amount)).toBeCloseTo(2133.34, 4);
    expect(mixed.early[0]).toMatch(/2026-07 \(533\.3[34]\)/);
    // The amended return takes out what was credited early, not what the month withheld.
    await julyReturn('N0', '100.00');
    await julyReturn('C1', '2233.00', 'N0');
    expect((await paper(8)).credited16).toBe(mixed.credited16);
    await julyReturn('C2', '2766.00', 'C1');
    expect(await august()).toBe('2133.3400');
  }, 240_000);
});

describe('what the ledger parks of a bill adds up to its withholding', () => {
  it('F1 · payments of 0.06, 0.06 and the rest park 0.01, 0.00 and 1,066.66: the zero of rounding is a payment of today', async () => {
    await tenant('MNE-001-1307 cents');
    const billId = await billed('2026-07');
    for (const amount of ['0.06', '0.06', '9533.21']) await fees('2026-07', billId, amount);
    expect(await parkedOfBill(billId)).toEqual(['0.01', '0.00', '1066.66']);
    expect([await auxiliary('1130', '2026-07-31'), await auxiliary('1137', '2026-07-31')]).toEqual(['533.3300', '1066.6700']);
    await remitJuly();
    expect(await credits([7, 8])).toEqual(['533.3300', '1066.6700']);
  }, 240_000);

  it('F4 · new bills split any way, 0.06, 0.06 and 9,533.21 among them: each parks 1,066.67 and 1,600.00 is credited of each, the retired answer stored or not', async () => {
    const splits = [['0.06', '0.06', '9533.21'], ['4766.67', '4766.66'], ['0.01', '0.02', '0.03', '9533.27'], ['3177.77', '3177.78', '3177.78']];
    for (const answered of [false, true]) {
      await tenant(`MNE-001-1307 splits ${answered}`);
      if (answered) await answeredBefore();
      for (const split of splits) {
        const billId = await billed('2026-07');
        // The last payment is August's: July closes on a zero that rounding parked.
        for (const [i, amount] of split.entries()) await fees(i < split.length - 1 ? '2026-07' : '2026-08', billId, amount);
        expect((await parkedOfBill(billId)).reduce((s, v) => s + Math.round(Number(v) * 100), 0), split.join(' + ')).toBe(106_667);
      }
      await remitted('2026-07', '1245.00');
      await remitted('2026-08', '3022.00');
      const months = [await paper(7), await paper(8), await paper(9), await paper(10)];
      expect(months.reduce((s, m) => s + Math.round(Number(m.credited16) * 10_000), 0), `retired answer stored: ${answered}`).toBe(64_000_000);
      expect(months.flatMap((m) => m.withheld.notCredited), 'a parked zero holds nothing back').toEqual([]);
      for (const m of months) for (const text of m.early) expect(text).not.toMatch(/2026-0[78]/);
    }
  }, 480_000);

  it('F2 · a payment undone and paid again leaves the same 1,066.67 parked', async () => {
    await tenant('MNE-001-1307 paid again');
    const billId = await billed('2026-07');
    for (const amount of ['0.06', '0.06', '4766.54']) await fees('2026-07', billId, amount);
    const first = await fees('2026-07', billId, '4766.67');
    await reverse(first, '2026-07-28');
    await fees('2026-07', billId, '4766.67');
    expect((await parkedOfBill(billId)).reduce((s, v) => s + Math.round(Number(v) * 100), 0)).toBe(106_667);
    expect([await auxiliary('1130', '2026-07-31'), await auxiliary('1137', '2026-07-31')]).toEqual(['533.3300', '1066.6700']);
  }, 240_000);

  it('F3 · what payments of any size left in 1130 under the old answer is not parked by the next one, undone and paid again or not', async () => {
    await tenant('MNE-001-1307 small and old');
    const billId = await billed('2026-05');
    for (const amount of ['0.06', '0.06', '0.06', '4766.67']) await feesCreditedWhole('2026-05', billId, amount);
    const early = 533.36; // 1,066.67 x 800.03 / 1,600.00 released in May.
    for (const amount of ['0.06', '0.06', '0.06', '0.06', '0.06']) await fees('2026-06', billId, amount);
    const next = await fees('2026-06', billId, '4766.18');
    const parked = async (): Promise<number> => (await parkedOfBill(billId)).reduce((s, v) => s + Number(v), 0);
    expect(await parked()).toBeCloseTo(1066.67 - early, 2);
    await reverse(next, '2026-06-28');
    await fees('2026-06', billId, '4766.18');
    // With one undone, a zero of June cannot be told from one of May: less than a cent for each.
    expect(Math.abs((await parked()) - (1066.67 - early))).toBeLessThan(0.05);
  }, 240_000);
});

describe('cents credited early', () => {
  it('H1 · payments of cents under the old answer, alone or beside the rest of the bill, are held whole and not to the fraction, with the key reopened too', async () => {
    await tenant('MNE-001-1307 old cents');
    await answeredBefore();
    const alone = await billed('2026-07');
    for (const amount of ['0.06', '0.06']) await feesCreditedWhole('2026-07', alone, amount);
    await fees('2026-08', alone, '9533.21');
    const beside = await billed('2026-07');
    for (const amount of ['0.06', '0.02', '9533.25']) await feesCreditedWhole('2026-07', beside, amount);
    await remitJuly();
    await reopenPolicy(scope(), KEY);
    const held = await paper(8);
    expect(held.withheld.notCredited).toEqual([{ period: '2026-07', amount: '1066.6834' }]); // 1,066.67 and 0.12 / 9,533.33 of it
    // August credits what it paid the vendor of the first bill, and nothing withheld in July.
    expect(Number(held.credited16)).toBeCloseTo(1599.98 - 1066.6566, 3);
  }, 240_000);
});

describe('the paper says where the remittance comes from', () => {
  it('G1 · the record, though it credits nothing; a person, when one stated it; nobody, when nobody did', async () => {
    await tenant('MNE-001-1307 source');
    await answeredBefore();
    await feesCreditedWhole('2026-07');
    const source = async (withheldVatRemittances?: Array<{ period: string; acknowledgement: string }>) =>
      (await generateFilingWorkpaper({ ...scope(), year: 2026, month: 8, forms: ['iva'], withheldVatRemittances })).sections[0].inputs.withheld_vat;
    expect(await source()).toMatchObject({ credited: null, capturedBy: null, checkedBySystem: false });
    expect(await source([{ period: '2026-07', acknowledgement: 'TYPED' }]))
      .toMatchObject({ credited: null, capturedBy: 'a person (--withheld-vat-remitted)', checkedBySystem: false });
    await remitJuly();
    expect(await source()).toMatchObject({
      credited: null, notCredited: '2026-07=1066.6700', remitted: '1067.0000', checkedBySystem: true,
      capturedBy: 'the record of filed returns (filing record --form withholdings)',
    });
  }, 240_000);
});

describe('a cheque counts in the month the bank cashed it', () => {
  it('I1 · posted under the old answer, signed in June or in July and cashed in July: July is named and August credits none of it; a cheque of today parks it and August credits it', async () => {
    for (const signedOn of ['2026-06-20', '2026-07-01']) {
      await tenant(`MNE-001-1307 old cheque ${signedOn}`);
      await answeredBefore();
      const paymentId = await asBefore(() => feesByCheque(signedOn, '2026-07-06'));
      expect((await query(`SELECT iva_reclass_amount::numeric(19,2)::text AS released, withheld_vat_parked::numeric(19,2)::text AS parked FROM payment_applications WHERE payment_id = $1`, [paymentId])).rows)
        .toEqual([{ released: '1600.00', parked: '0.00' }]);
      const said = [(await paper(7)).early[0], (await diot(7)).early[0], (await checkWithheldVatCreditMonth(scope())).detail];
      for (const text of said) expect(text, signedOn).toContain('2026-07 (1066.67)');
      for (const text of said) expect(text, signedOn).not.toContain('2026-06 (');
      await julyReturn('OP-SYN-IVA07', '3000.00');
      await remitJuly();
      const held = await paper(8);
      expect([held.credited16, held.withheld.notCredited], signedOn).toEqual(['0.0000', [{ period: '2026-07', amount: '1066.6700' }]]);
      // The books say it, not the answer: reopened by an earlier release, the row holds none.
      await query(`UPDATE policy_decisions SET status = 'pending', resolved_value = NULL WHERE entity_id = $1 AND key = $2`, [f.entityId, KEY]);
      expect(await august(), signedOn).toBe('0.0000');
    }

    await tenant('MNE-001-1307 new cheque');
    await answeredBefore();
    await feesByCheque('2026-06-20', '2026-07-06');
    await julyReturn('OP-SYN-IVA07', '3000.00');
    await remitJuly();
    const july = await paper(7);
    expect([july.credited16, july.early[0].includes('2026-07')]).toEqual(['533.3300', false]);
    expect(await august()).toBe('1066.6700');
  }, 480_000);
});

describe('only the option of the key is an answer', () => {
  const NOT_OPTIONS = ['payment_month ', ' payment_month', 'unknown', 'after_remittance ', 'AFTER_REMITTANCE', 'payment_month\n'];

  it('J1 · any other text is refused and not stored, and August keeps holding the credit until the option itself is given', async () => {
    await tenant('MNE-001-1307 mistyped');
    await answeredBefore();
    await feesCreditedWhole('2026-07');
    await julyReturn('OP-SYN-IVA07', '3000.00');
    await remitJuly();
    await reopenPolicy(scope(), KEY);
    for (const value of NOT_OPTIONS) {
      await expect(resolvePolicy(scope(), KEY, value, 'it@example.test'), JSON.stringify(value)).rejects.toBeInstanceOf(ValidationError);
      expect((await storedAnswer())[0], JSON.stringify(value)).toMatchObject({ status: 'pending', resolved_value: 'payment_month' });
    }
    expect(await august()).toBe('0.0000');
    await resolvePolicy(scope(), KEY, 'after_remittance', 'it@example.test');
    expect(await august()).toBe('1066.6700');
  }, 240_000);

  it('J2 · a row an earlier release stored with such a text settles nothing: it is named, held and kept when reopened, on the payments from before the ledger parked anything too', async () => {
    await tenant('MNE-001-1307 mistyped before');
    const paymentId = await feesCreditedWhole('2026-07');
    await remitJuly();
    const heldWith = async (value: string): Promise<void> => {
      const told = JSON.stringify(value);
      await answeredBefore(value);
      const paperOf8 = await paper(8);
      expect([paperOf8.credited16, paperOf8.released, paperOf8.withheld.defined, paperOf8.early.length], told).toEqual(['0.0000', [], false, 1]);
      expect(paperOf8.early[0], told).toContain(`"${value}"`);
      const doctor = await checkWithheldVatCreditMonth(scope());
      expect([doctor.level, doctor.detail.includes(`"${value}"`), doctor.detail.includes('2026-07 (1066.67)')], told).toEqual(['warn', true, true]);
      await reopenPolicy(scope(), KEY);
      expect((await storedAnswer())[0], told).toMatchObject({ status: 'pending', resolved_value: value });
      expect(await august(), told).toBe('0.0000');
    };
    for (const value of ['payment_month ', 'unknown']) await heldWith(value);
    await query('UPDATE payment_applications SET withheld_vat_parked = NULL, vat_unsupported_amount = NULL WHERE payment_id = $1', [paymentId]);
    for (const value of ['payment_month ', 'unknown']) await heldWith(value);
    await resolvePolicy(scope(), KEY, 'after_remittance', 'it@example.test');
    expect([await august(), (await paper(8)).early, (await checkWithheldVatCreditMonth(scope())).level]).toEqual(['1066.6700', [], 'ok']);
  }, 240_000);
});

describe('what a chain of returns says', () => {
  it('K1 · taken out, amended for another reason and back to the original result: held; taken out again: released', async () => {
    await tenant('MNE-001-1307 chain back');
    await answeredBefore();
    await feesCreditedWhole('2026-07');
    await remitJuly();
    const released: string[] = [];
    for (const [i, result] of ['3000.00', '4067.00', '4200.00', '3000.00', '4067.00'].entries()) {
      await julyReturn(`N${i}`, result, i > 0 ? `N${i - 1}` : undefined);
      released.push(await august());
    }
    expect(released).toEqual(['0.0000', '1066.6700', '1066.6700', '0.0000', '1066.6700']);
  }, 240_000);

  it('K2 · recorded with cents, a return counts in whole units: 3,000.51 to 4,066.20 is 1,065.00 and holds it; 3,000.51 to 4,066.60 is 1,066.00 and releases it', async () => {
    await tenant('MNE-001-1307 chain in cents');
    await answeredBefore();
    await feesCreditedWhole('2026-07');
    await remitJuly();
    await julyReturn('N0', '3000.51');
    await julyReturn('C1', '4066.20', 'N0');
    const held = await paper(8);
    expect([held.credited16, held.notCredited.length]).toEqual(['0.0000', 1]);
    for (const part of ['C1', 'do not say for certain', 'can be read two ways']) expect(held.notCredited[0]).toContain(part);
    await julyReturn('C2', '4066.60', 'C1');
    expect(await august(), 'from 4,066.00 to 4,067.00: not by that IVA from the one it replaces').toBe('0.0000');

    await tenant('MNE-001-1307 chain in cents, taken out');
    await answeredBefore();
    await feesCreditedWhole('2026-07');
    await remitJuly();
    await julyReturn('N0', '3000.51');
    await julyReturn('C1', '4066.60', 'N0');
    expect(await august()).toBe('1066.6700');
  }, 240_000);
});

describe('the notice says what was released, and of which bill', () => {
  it('L1 · an early bill and a new one, 1,066.67 withheld on each and 1,000.00 remitted: 500.00 of each, and the notice says 500.00 in both languages', async () => {
    await tenant('MNE-001-1307 prorated');
    await answeredBefore();
    await feesCreditedWhole('2026-07');
    await fees('2026-07');
    const names = (await query<{ n: string; early: boolean }>(
      `SELECT b.bill_number AS n, pa.withheld_vat_parked = 0 AS early FROM bills b JOIN payment_applications pa ON pa.bill_id = b.id WHERE b.entity_id = $1`, [f.entityId]
    )).rows;
    const [earlyBill, newBill] = [names.find((r) => r.early)!.n, names.find((r) => !r.early)!.n];
    await remitted('2026-07', '1000.00');
    await julyReturn('N0', '3000.00');
    const held = await paper(8);
    expect([held.credited16, held.withheld.notCredited[0]]).toEqual(['500.0000', { period: '2026-07', amount: '500.0000' }]);
    expect([held.notCredited[0].includes(earlyBill), held.notCredited[0].includes(newBill)]).toEqual([true, false]);
    await julyReturn('C1', '4067.00', 'N0');
    const freed = await paper(8);
    expect([freed.credited16, freed.released.length, freed.releasedEs.length]).toEqual(['1000.0000', 1, 1]);
    expect(freed.released[0]).toMatch(/^500\.0000 of the IVA withheld to vendors in 2026-07/);
    expect(freed.releasedEs[0]).toMatch(/^500\.0000 del IVA retenido a proveedores en 2026-07/);
  }, 240_000);
});
