import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, withTenant } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { checkWithheldVatCreditMonth } from '../../src/ai/doctor-service.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { approveDraft, resolveReviewer } from '../../src/ai/draft-service.js';
import { resolveEntity } from '../../src/ai/context.js';
import { recordFiledReturn, type FiledReturnFiling } from '../../src/services/fiscal/filed-returns.js';
import { draftIvaSettlement } from '../../src/services/fiscal/iva-settlement.js';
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
/** `answered` false: paid with no account to park in, which no answer explains. */
async function asBefore(pay: () => Promise<string>, answered = true): Promise<string> {
  const role = await query<{ account_id: string }>(
    `DELETE FROM account_roles WHERE entity_id = $1 AND role = 'iva_retenido_por_acreditar' RETURNING account_id`, [f.entityId]
  );
  const paymentId = await pay();
  await query(`INSERT INTO account_roles (tenant_id, entity_id, role, account_id) VALUES ($1, $2, 'iva_retenido_por_acreditar', $3)`,
    [f.tenantId, f.entityId, role.rows[0].account_id]);
  if (answered) await query(`UPDATE payment_applications SET withheld_vat_parked = 0 WHERE payment_id = $1`, [paymentId]);
  return paymentId;
}

/** Fees paid by a cheque signed on one day and cashed by the bank on another. */
async function feesByCheck(signedOn: string, cashedOn: string): Promise<string> {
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

  it('A2 · August does not credit again what July\'s filed return already carried, nor with July amended by the same amount', async () => {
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
    const amended = await paper(8);
    expect([amended.credited16, amended.released], 'sales corrected by that amount give the same result').toEqual(['0.0000', []]);
    for (const part of ['OP-SYN-IVA07-C1', 'keeps its result and not its lines']) expect(amended.notCredited[0]).toContain(part);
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
    expect((await paper(8)).credited16, 'and August credits what July withheld').toBe('1066.6700');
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
/** What a person does when every month is settled: the one act that releases a credit held. */
async function answerAgain(): Promise<void> {
  if ((await storedAnswer())[0].status !== 'pending') await reopenPolicy(scope(), KEY);
  await resolvePolicy(scope(), KEY, 'after_remittance', 'it@example.test');
}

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

  it('D3 · no amended return releases it, by whatever amount its result moves; the key answered does, once', async () => {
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
    const same = await paper(8);
    expect([same.credited16, same.released], 'higher by that IVA: sales corrected by it say the same').toEqual(['0.0000', []]);
    await julyReturn('C4', '6300.00', 'C3');
    expect(await august()).toBe('0.0000');
    await julyReturn('C5', '5233.00', 'C4');
    const last = await paper(8);
    expect(last.credited16).toBe('0.0000');
    for (const part of ['C5', 'not even one higher by exactly this amount']) expect(last.notCredited[0]).toContain(part);
    await answerAgain();
    const settled = await paper(8);
    expect([settled.credited16, settled.released.length, (await paper(9)).credited16]).toEqual(['1066.6700', 1, '0.0000']);
  }, 240_000);

  it('D4 · nor does one that drops or credits an earlier balance, whatever its payable', async () => {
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
    expect(await august(), 'the same payable, with May\'s balance').toBe('0.0000');
    await answerAgain();
    expect(await august()).toBe('1066.6700');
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
    await julyReturn('N0', '100.00');
    await julyReturn('C1', '2233.00', 'N0');
    expect((await paper(8)).credited16).toBe(mixed.credited16);
    await julyReturn('C2', '2766.00', 'C1');
    expect(await august()).toBe(mixed.credited16);
    await answerAgain();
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
    expect(await parked(), 'the zeros of June are beside one of June that parked').toBeCloseTo(1066.67 - early, 2);
  }, 240_000);

  it('F5 · payments of 0.06 under the old answer, two or twelve, and the rest today: undone and made again, once and twice, it parks the same and leaves 1130 and 1137 as they were; all of today, the same', async () => {
    // By hand: 0.06 releases 0.01 of IVA and 1,066.67 / 1,600.00 of it is withheld; what the old ones left in 1130 stays there.
    const CASES = [
      { early: 2, today: 0, rest: '9533.21', parks: '1066.66' }, // 0.02 released: 0.0133, 0.01.
      { early: 12, today: 0, rest: '9532.61', parks: '1066.59' }, // 0.12 released: 0.0800, 0.08.
      { early: 0, today: 2, rest: '9533.21', parks: '1066.66' }, // The first of today parked the cent.
      { early: 0, today: 12, rest: '9532.61', parks: '1066.59' },
    ];
    for (const c of CASES) {
      const said = `${c.early} early and ${c.today} of today`;
      await tenant(`MNE-001-1307 repeated ${said}`);
      if (c.early > 0) await answeredBefore();
      const billId = await billed('2026-07');
      for (let i = 0; i < c.early; i++) await feesCreditedWhole('2026-07', billId, '0.06');
      for (let i = 0; i < c.today; i++) await fees('2026-07', billId, '0.06');
      const small = [await auxiliary('1130', '2026-08-31'), await auxiliary('1137', '2026-08-31')];
      const own = async (paymentId: string): Promise<string> => (await query<{ v: string }>(
        `SELECT withheld_vat_parked::numeric(19,2)::text AS v FROM payment_applications WHERE payment_id = $1`, [paymentId]
      )).rows[0].v;
      const seen: string[][] = [];
      for (let time = 0; time < 3; time++) {
        const rest = await fees('2026-08', billId, c.rest);
        seen.push([await own(rest), await auxiliary('1130', '2026-08-31'), await auxiliary('1137', '2026-08-31')]);
        if (time === 2) break;
        await reverse(rest, '2026-08-28');
        expect([await auxiliary('1130', '2026-08-31'), await auxiliary('1137', '2026-08-31')], `undone, ${said}`).toEqual(small);
      }
      expect(seen[0][0], said).toBe(c.parks);
      expect(seen.slice(1), `made again, ${said}`).toEqual([seen[0], seen[0]]);
      expect(Number(seen[0][1]) + Number(seen[0][2]), said).toBeCloseTo(1600, 4);
      if (c.early === 0) expect(seen[0][2], said).toBe('1066.6700');
    }
  }, 480_000);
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
      const paymentId = await asBefore(() => feesByCheck(signedOn, '2026-07-06'));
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
    await feesByCheck('2026-06-20', '2026-07-06');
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
  it('K1 · up by that IVA, by another amount, back to the original result and up again: it never says what the return carries, and August holds the credit until the key is answered', async () => {
    await tenant('MNE-001-1307 chain back');
    await answeredBefore();
    await feesCreditedWhole('2026-07');
    await remitJuly();
    const released: string[] = [];
    for (const [i, result] of ['3000.00', '4067.00', '4200.00', '3000.00', '4067.00'].entries()) {
      await julyReturn(`N${i}`, result, i > 0 ? `N${i - 1}` : undefined);
      released.push(await august());
    }
    expect(released).toEqual(['0.0000', '0.0000', '0.0000', '0.0000', '0.0000']);
    await answerAgain();
    expect(await august()).toBe('1066.6700');
  }, 240_000);

  it('K2 · recorded with cents, no result of a return releases it either: 3,000.51 to 4,066.20, to 4,066.60, and straight to 4,066.60', async () => {
    await tenant('MNE-001-1307 chain in cents');
    await answeredBefore();
    await feesCreditedWhole('2026-07');
    await remitJuly();
    await julyReturn('N0', '3000.51');
    await julyReturn('C1', '4066.20', 'N0');
    const held = await paper(8);
    expect([held.credited16, held.notCredited.length]).toEqual(['0.0000', 1]);
    for (const part of ['C1', 'keeps its result and not its lines', 'after_remittance']) expect(held.notCredited[0]).toContain(part);
    await julyReturn('C2', '4066.60', 'C1');
    expect(await august(), '0.40 more').toBe('0.0000');

    await tenant('MNE-001-1307 chain in cents, taken out');
    await answeredBefore();
    await feesCreditedWhole('2026-07');
    await remitJuly();
    await julyReturn('N0', '3000.51');
    await julyReturn('C1', '4066.60', 'N0');
    expect(await august()).toBe('0.0000');
    await answerAgain();
    expect(await august()).toBe('1066.6700');
  }, 240_000);

  it('K3 · two bills of July credited early, amended from 3,000 to 5,133: both withholdings taken out or sales corrected by as much, one put back or none, the record is the same, and August credits their 2,133.34 only once the key is answered', async () => {
    // Line by line, by hand (CFF art. 20): what July charged and credited in each return. Creditable: 3,200.00 with both
    // withholdings, 2,133.33 with one, 1,066.66 with none.
    const line = (charged: number, creditable: number): number => charged - Math.round(creditable);
    const CHAINS = [
      { title: 'both taken out', results: [line(6200, 3200), line(6200, 1066.66)] },
      { title: 'sales corrected, both still inside', results: [line(6200, 3200), line(8333, 3200)] },
      { title: 'both taken out, sales corrected, one put back', results: [line(6200, 3200), line(6200, 1066.66), line(7267, 1066.66), line(7267, 2133.33)] },
      { title: 'never taken out, sales corrected three times', results: [line(6200, 3200), line(8333, 3200), line(9400, 3200), line(8334, 3200)] },
    ];
    expect(CHAINS.map((c) => c.results)).toEqual([[3000, 5133], [3000, 5133], [3000, 5133, 6200, 5134], [3000, 5133, 6200, 5134]]);
    for (const { title, results } of CHAINS) {
      await tenant(`MNE-001-1307 two bills, ${title}`);
      await answeredBefore();
      await resolvePolicy(scope(), 'declaracion_redondeo_a_pesos', 'cada_renglon', 'it@example.test');
      await feesCreditedWhole('2026-07');
      await feesCreditedWhole('2026-07');
      await plainBill('2026-08');
      await remitted('2026-07', '2133.34');
      for (const [i, result] of results.entries()) {
        await julyReturn(`N${i}`, `${result}.00`, i > 0 ? `N${i - 1}` : undefined);
        const held = await paper(8);
        expect([held.credited16, held.released, held.withheld.notCredited], `${title}, ${i}`).toEqual(['160.0000', [], [{ period: '2026-07', amount: '2133.3400' }]]);
      }
      expect((await settle(8)).moves, title).toEqual({ 1130: '-160.00', 1131: '160.00' });
      await answerAgain();
      const settled = await paper(8);
      expect([settled.credited16, settled.released.length, (await paper(9)).credited16], title).toEqual(['2293.3400', 1, '0.0000']);
    }
  }, 480_000);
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
    expect(await august()).toBe('500.0000');
    await answerAgain();
    const freed = await paper(8);
    expect([freed.credited16, freed.released.length, freed.releasedEs.length]).toEqual(['1000.0000', 1, 1]);
    expect(freed.released[0]).toMatch(/^500\.0000 of the IVA withheld to vendors in 2026-07/);
    expect(freed.releasedEs[0]).toMatch(/^500\.0000 del IVA retenido a proveedores en 2026-07/);
  }, 240_000);
});

/** Drafts and posts a month's determination: the entry and what it moves on each account, debit positive. */
async function settle(month: number): Promise<{ entryId: string; moves: Record<string, string> }> {
  const { draftId, plan } = await draftIvaSettlement(scope(), `2026-0${month}`);
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  const { entryId } = await withTenant(f.tenantId, async () =>
    approveDraft(await resolveEntity(f.entityId), draftId, await resolveReviewer(f.tenantId, email), 'Synthetic determination'));
  return { entryId, moves: Object.fromEntries(plan.lines.map((l) => [l.accountCode, (Number(l.debit) - Number(l.credit)).toFixed(2)])) };
}
const balances = async (day: string): Promise<string[]> => [await auxiliary('1130', day), await auxiliary('1137', day)];

describe('each account is credited for the bills it holds', () => {
  it('L2 · the determination of August takes 500.00 out of 1137 while the early bill is held, and 500.00 out of each account once it is released; 566.67 of each bill is left', async () => {
    await tenant('MNE-001-1307 accounts');
    await answeredBefore();
    await feesCreditedWhole('2026-07'); // 1,600.00 in 1130
    await fees('2026-07'); // 533.33 in 1130 and 1,066.67 in 1137
    await remitted('2026-07', '1000.00');
    await julyReturn('N0', '3000.00');
    // July credits 533.33 of each bill, paid to the vendor.
    expect((await settle(7)).moves).toEqual({ 1130: '-1066.66', 1131: '1066.66' });
    expect(await balances('2026-07-31')).toEqual(['1066.6700', '1066.6700']);
    const held = await settle(8);
    expect(held.moves).toEqual({ 1137: '-500.00', 1131: '500.00' });
    expect(await balances('2026-08-31')).toEqual(['1066.6700', '566.6700']);

    await julyReturn('C1', '4067.00', 'N0');
    expect(await august()).toBe('500.0000');
    await answerAgain();
    await reverseJournalEntry(held.entryId, f.userId, { reason: 'Synthetic: July is settled', reversalDate: '2026-08-31' });
    expect(await balances('2026-08-31')).toEqual(['1066.6700', '1066.6700']);
    expect((await paper(8)).tieOut[0], 'the 500.00 of the early bill was in 1130 since July').toMatch(/500\.0000/);
    expect((await settle(8)).moves).toEqual({ 1130: '-500.00', 1137: '-500.00', 1131: '1000.00' });
    expect(await balances('2026-08-31')).toEqual(['566.6700', '566.6700']);
  }, 240_000);

  it('L3 · a new payment undone in its own month beside an early one: 1137 ends July and August at zero', async () => {
    await tenant('MNE-001-1307 undone beside');
    await answeredBefore();
    await feesCreditedWhole('2026-07');
    await reverse(await fees('2026-07'), '2026-07-28');
    expect((await settle(7)).moves).toEqual({ 1130: '-533.33', 1131: '533.33' });
    expect(await balances('2026-07-31')).toEqual(['1066.6700', '0.0000']);
    await remitJuly();
    await julyReturn('N0', '3000.00');
    await julyReturn('C1', '4067.00', 'N0');
    expect(await august()).toBe('0.0000');
    await answerAgain();
    expect((await settle(8)).moves).toEqual({ 1130: '-1066.67', 1131: '1066.67' });
    expect(await balances('2026-08-31')).toEqual(['0.0000', '0.0000']);
  }, 240_000);

  /**
   * THE ORACLE ADDS BILL BY BILL, with none of the program's figures. A bill of `units` is 300.00 + 48.00 of IVA less
   * 30.00 of ISR and 32.00 of IVA withheld for each unit, so halves, and halves of a remittance, are whole.
   */
  type Posted = 'early' | 'new' | 'without_account';
  interface Paid { units: number; share: 1 | 0.5; month: 7 | 8; posted: Posted; undone: 'no' | 'same_month' | 'next_month'; billId: string }
  interface World { paid: Paid[]; covered: Record<7 | 8, number>; released: Record<7 | 8, boolean> }
  const vatOf = (p: Paid) => ({ toVendor: 16 * p.units * p.share, withheld: 32 * p.units * p.share });
  /** The half of the month before undone in the very month `p` paid the bill again: the month of a bill is its net, and that one is nothing. */
  const replaced = (w: World, p: Paid): Paid | undefined =>
    w.paid.find((x) => x.billId === p.billId && x.month === p.month - 1 && x.undone === 'next_month' && p.undone !== 'same_month');
  /** What a month counts as paid and withheld. */
  const live = (w: World, month: number) => w.paid.filter((p) => p.month === month && p.undone !== 'same_month' && !replaced(w, p));
  /** What its payment left in 1130 and in 1137. */
  const landed = (p: Paid): [number, number] => {
    const { toVendor, withheld } = vatOf(p);
    return p.posted === 'new' ? [toVendor, withheld] : [toVendor + withheld, 0];
  };
  /** The payments of the month before that a month takes out whole. */
  const undoneIn = (w: World, month: number): Paid[] =>
    w.paid.filter((p) => p.month === month - 1 && p.undone === 'next_month' && !w.paid.some((x) => x.month === month && replaced(w, x) === p));
  /** What the determination of a month takes out of 1130 and of 1137, payment by payment. */
  function taken(w: World, month: number): [number, number] {
    const out: [number, number] = [0, 0];
    for (const p of live(w, month)) out[0] += vatOf(p).toVendor;
    for (const p of live(w, month - 1)) {
      const own = p.posted === 'new' ? 1 : 0;
      if (p.posted !== 'early' || w.released[p.month]) out[own] += vatOf(p).withheld * w.covered[p.month];
    }
    for (const p of undoneIn(w, month)) landed(p).forEach((amount, i) => { out[i] -= amount; });
    // Paid again in the month of its undo: nothing is credited, and each account gives what one left and the other took.
    for (const p of w.paid.filter((x) => x.month === month)) {
      const before = replaced(w, p);
      if (!before) continue;
      out[0] -= landed(p)[1] - landed(before)[1];
      out[1] += landed(p)[1] - landed(before)[1];
    }
    return out;
  }
  function expectedBalances(w: World, month: number): [number, number] {
    const out: [number, number] = [0, 0];
    for (const p of w.paid.filter((x) => x.undone !== 'same_month' && x.month <= month)) {
      if (p.undone === 'no' || p.month === month) landed(p).forEach((amount, i) => { out[i] += amount; });
    }
    for (let m = 7; m <= month; m++) taken(w, m).forEach((amount, i) => { out[i] -= amount; });
    return out;
  }
  /** What the DIOT credits in a month: whole at once what the ledger never parked, and the rest after its remittance. */
  const inDiot = (w: World, month: number): number =>
    live(w, month).reduce((s, p) => s + landed(p)[0], 0) + live(w, month - 1).reduce((s, p) => s + landed(p)[1] * w.covered[p.month], 0) -
    undoneIn(w, month).reduce((s, p) => s + vatOf(p).toVendor + vatOf(p).withheld, 0);
  const cents = (list: number[]): string[] => list.map((v) => v.toFixed(4).replace('-0.0000', '0.0000'));

  it('L4 · bills of the old and the new answer and with no account, whole or in halves, in one or two months, undone or not, remitted in part, held and then released: every entry and both balances are what each bill explains', async () => {
    let seed = 1307;
    const pick = <T,>(list: readonly T[]): T => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return list[Math.floor((seed / 2147483648) * list.length)];
    };
    for (let i = 0; i < 14; i++) {
      await tenant(`MNE-001-1307 bills ${i}`);
      if (i % 2 === 0) await answeredBefore();
      const w: World = { paid: [], covered: { 7: pick([1, 1, 0.5, 0.25]), 8: pick([1, 1, 0.5, 0]) }, released: { 7: false, 8: false } };
      const draw = (units: number, share: 1 | 0.5, month: 7 | 8): Paid => ({
        units, share, month, posted: pick(['early', 'early', 'new', 'new', 'without_account']), undone: pick(['no', 'no', 'no', 'same_month', 'next_month']), billId: '',
      });
      for (let b = 0; b < 3; b++) {
        const units = pick([1, 2, 5]);
        const paid = pick([true, false])
          ? [draw(units, 1, pick([7, 7, 8] as const))]
          : [draw(units, 0.5, 7), draw(units, 0.5, pick([7, 8] as const))];
        const billId = (await seedBill(f, {
          vendorId, method: 'PPD', vatCode: '1135', date: '2026-07-08', subtotal: `${300 * units}.00`, vat: `${48 * units}.00`,
          withheld: { isr: `${30 * units}.00`, vat: `${32 * units}.00` },
        })).id;
        w.paid.push(...paid.map((p) => ({ ...p, billId })));
      }
      const said = `${i}: ${JSON.stringify({ ...w, paid: w.paid.map(({ billId, ...p }) => ({ ...p, billId: billId.slice(0, 4) })) })}`;
      const pay = async (p: Paid): Promise<void> => {
        const at = `2026-0${p.month}`;
        const amount = (286 * p.units * p.share).toFixed(2);
        const id = p.posted === 'new' ? await fees(at, p.billId, amount) : await asBefore(() => fees(at, p.billId, amount), p.posted === 'early');
        if (p.undone !== 'no') await reverse(id, p.undone === 'same_month' ? `${at}-28` : `2026-0${p.month + 1}-12`);
      };
      const withheldIn = (month: 7 | 8, posted?: Posted): number =>
        live(w, month).filter((p) => posted === undefined || p.posted === posted).reduce((s, p) => s + vatOf(p).withheld, 0);
      const entries: Record<number, string> = {};
      const determined = async (month: number): Promise<void> => {
        const moves = taken(w, month);
        const total = moves[0] + moves[1];
        const tie = (await buildIvaWorkpaper({ ...scope(), year: 2026, month })).findings.find((h) => h.codigo === 'IVA-WP-CREDITABLE-VS-LEDGER');
        if (tie) {
          const { gap, named } = (tie.mensaje as { params: Record<string, string> }).params;
          expect(named, `what differs in month ${month} is explained whole, ${said}`).toBe(gap);
        }
        if (moves.every((v) => v === 0)) return;
        const done = await settle(month);
        entries[month] = done.entryId;
        const expected: Record<string, string> = {};
        for (const [code, amount] of [['1130', -moves[0]], ['1137', -moves[1]], [total > 0 ? '1131' : '2122', total]] as const) if (amount !== 0) expected[code] = amount.toFixed(2);
        expect(done.moves, `month ${month}, ${said}`).toEqual(expected);
        expect(Object.values(done.moves).reduce((s, v) => s + Math.round(Number(v) * 100), 0)).toBe(0);
      };
      const checked = async (month: number, day: string): Promise<void> => {
        const declared = await construirDiot({ ...scope(), anio: 2026, mes: month });
        // What the layout has no box for, in a month with no act of the vendor, the DIOT names with its amount.
        const named = declared.hallazgos.filter((h) => (h.mensaje as { key?: string }).key === 'diot.finding.withheld_vat_without_acts')
          .reduce((s, h) => s + Number((h.mensaje as { params: Record<string, string> }).params.amount), 0);
        expect(declared.renglones.reduce((s, x) => s + Number(x.desglose.tasa16.iva), 0) + named, `DIOT of ${month}, ${said}`).toBeCloseTo(inDiot(w, month), 4);
        await determined(month);
        expect(await balances(day), `after month ${month}, ${said}`).toEqual(cents(expectedBalances(w, month)));
      };
      const DAYS: Record<number, string> = { 7: '2026-07-31', 8: '2026-08-31', 9: '2026-09-30' };

      for (const month of [7, 8] as const) {
        for (const p of w.paid.filter((x) => x.month === month)) await pay(p);
        const vat = withheldIn(month) * w.covered[month];
        if (vat > 0) await remitted(`2026-0${month}`, vat.toFixed(2));
        if (withheldIn(month, 'early') > 0) await file({ obligation: 'iva_monthly', period: `2026-0${month}`, acknowledgementNumber: `N${month}`, amountPayable: '3000.00' });
      }
      for (const month of [7, 8, 9]) await checked(month, DAYS[month]);
      for (const month of [7, 8] as const) {
        const early = withheldIn(month, 'early');
        if (early === 0) continue;
        await file({
          obligation: 'iva_monthly', period: `2026-0${month}`, acknowledgementNumber: `C${month}`, replacesAcknowledgement: `N${month}`, amountPayable: (3000 + early).toFixed(2),
        });
      }
      const held = [await paper(8), await paper(9)].map((p) => p.released);
      expect(held, `an amended return releases nothing, ${said}`).toEqual([[], []]);
      if (withheldIn(7, 'early') + withheldIn(8, 'early') === 0) continue;
      await answerAgain();
      w.released = { 7: true, 8: true };
      for (const next of [8, 9]) {
        if (entries[next]) await reverseJournalEntry(entries[next], f.userId, { reason: 'Synthetic: amended', reversalDate: DAYS[next] });
        delete entries[next];
        await determined(next);
      }
      expect(await balances(DAYS[9]), `released, ${said}`).toEqual(cents(expectedBalances(w, 9)));
    }
  }, 900_000);
});

describe('how a return splits an earlier balance says nothing of its result', () => {
  /** Months of 2025 left in favour, for the returns below to credit. */
  const SOURCES = ['2025-01', '2025-02', '2025-03', '2025-04', '2025-05'];
  const withSources = async (): Promise<void> => {
    for (const period of SOURCES) await file({ obligation: 'iva_monthly', period, acknowledgementNumber: `FAV-${period}`, balanceInFavor: '9000.00' });
  };
  const credited = (parts: readonly string[]) => parts.map((amount, i) => ({ sourceAcknowledgement: `FAV-${SOURCES[i]}`, amount }));

  it('M1 · 10.67 credited early, 3,000.00 paid with 201.00 of earlier balances, amended to 3,201.00 with none: nothing was taken out, whatever the acuses; nor does it say so amended to 3,212.00, or of 1.07 by one unit more. The key answered releases each', async () => {
    const bills = [
      { subtotal: '100.00', vat: '16.00', isr: '10.00', held: '10.67', paid: '95.33', units: '11.00', without: '3212.00' },
      { subtotal: '10.03', vat: '1.60', isr: '1.00', held: '1.07', paid: '9.56', units: '1.00', without: '3202.00' },
    ];
    for (const { subtotal, vat, isr, held, paid, units, without } of bills) {
      for (const parts of [['201.00'], ['100.50', '100.50'], ['50.25', '50.25', '50.25', '50.25'], ['0.51', '0.51', '199.98']]) {
        const said = `${held}: ${parts.join(' + ')}`;
        await tenant(`MNE-001-1307 split ${said}`);
        await answeredBefore();
        const billId = (await seedBill(f, { vendorId, method: 'PPD', vatCode: '1135', date: '2026-07-08', subtotal, vat, withheld: { isr, vat: held } })).id;
        await feesCreditedWhole('2026-07', billId, paid);
        await remitted('2026-07', units);
        await withSources();
        await julyReturn('N0', '3000.00', undefined, credited(parts));
        await julyReturn('C1', '3201.00', 'N0');
        const same = await paper(8);
        expect([same.credited16, same.withheld.notCredited], said).toEqual(['0.0000', [{ period: '2026-07', amount: `${held}00` }]]);
        await julyReturn('C2', without, 'C1');
        expect(await august(), said).toBe('0.0000');
        await answerAgain();
        expect(await august(), said).toBe(`${held}00`);
      }
    }
  }, 480_000);

  it('M3 · July filed with the IVA of one of its two bills credited early and amended with the figures of its paper, under both roundings and with earlier balances in cents: the return is the paper, and once the key is answered August credits it once and paper, entry and DIOT agree', async () => {
    const units = (amount: number): number => { const c = Math.round(amount * 100); return Math.floor(c / 100) + (c % 100 > 50 ? 1 : 0); };
    // [rounding, price of the sale at 16 %, earlier balances]
    const cases: Array<['cada_renglon' | 'solo_el_pago', string, string[]]> = [
      ['cada_renglon', '40002.31', []], ['cada_renglon', '40003.19', ['100.50', '100.50']], ['cada_renglon', '40001.25', ['100.75', '100.25', '50.51']],
      ['solo_el_pago', '40002.31', []], ['solo_el_pago', '40003.19', ['100.50', '100.50']], ['solo_el_pago', '40001.25', ['100.75', '100.25', '50.51']],
    ];
    for (const [rounding, price, balancesBefore] of cases) {
      const said = `${rounding} ${price} ${balancesBefore.join(' + ')}`;
      await tenant(`MNE-001-1307 return ${said}`);
      await answeredBefore();
      await resolvePolicy(scope(), 'declaracion_redondeo_a_pesos', rounding, 'it@example.test');
      const customerId = uuidv4();
      await query(`INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by) VALUES ($1, $2, 'C-1307', 'Synthetic Customer', 'MXN', $3)`,
        [customerId, f.entityId, f.userId]);
      const invoice = await createInvoice({
        entity_id: f.entityId, customer_id: customerId, invoice_date: '2026-07-05', due_date: '2026-07-05', currency_code: 'MXN', terms: 'PUE',
        lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Service', quantity: '1', unit_price: price, tax_rate: '16' }], created_by: f.userId,
      });
      await issueInvoice(invoice.id, f.userId, { entityId: f.entityId });
      await feesCreditedWhole('2026-07');
      await fees('2026-07');
      await plainBill('2026-08');
      await remitted('2026-07', '1000.00'); // Of 2,133.34: 500.00 of each bill.
      for (const [i, amount] of balancesBefore.entries()) await file({ obligation: 'iva_monthly', period: SOURCES[i], acknowledgementNumber: `FAV-${SOURCES[i]}`, balanceInFavor: amount });

      // By hand, as July was filed: the IVA charged, less 1,600.00 of a bill and 533.33 of the other, less the earlier balances.
      const charged = Number((Number(price) * 0.16).toFixed(2));
      const before = balancesBefore.reduce((s, v) => s + Number(v), 0);
      const [paidFirst, paidNow] = [2133.33, 1066.66].map((creditable) => {
        const credited = rounding === 'cada_renglon' ? Math.floor(before) : before;
        return (rounding === 'cada_renglon' ? units(charged) - units(creditable) - units(credited) : units(charged - creditable - credited)).toFixed(2);
      });
      const wp = () => buildIvaWorkpaper({ ...scope(), year: 2026, month: 7 });
      const taken = (await wp()).priorBalance.balances.filter((b) => Number(b.creditedHere) > 0)
        .map((b) => ({ sourceAcknowledgement: b.acknowledgementNumber, amount: b.creditedHere }));
      await julyReturn('N0', paidFirst, undefined, taken);
      expect((await paper(8)).credited16, `held, ${said}`).toBe('660.0000');
      const july = await wp();
      expect([july.settlement!.resultWhole, july.priorBalance.credited], `July's paper, ${said}`).toEqual([Number(paidNow).toFixed(0), (rounding === 'cada_renglon' ? Math.floor(before) : before).toFixed(2)]);
      await julyReturn('C1', paidNow, 'N0', taken);
      expect((await wp()).settlement!.resultWhole, `the return of July and its paper, ${said}`).toBe(july.settlement!.resultWhole);
      expect(await august(), `amended with the paper's own figures, ${said}`).toBe('660.0000');
      await answerAgain();
      expect(await credits([7, 8, 9, 10]), said).toEqual(['1066.6600', '1160.0000', '0.0000', '0.0000']);

      const [first, second] = [await settle(7), await settle(8)];
      expect([first.moves['1130'], second.moves['1130'], second.moves['1137']], `the entries, ${said}`).toEqual(['-1066.66', '-660.00', '-500.00']);
      expect(await balances('2026-08-31'), `not remitted, bill by bill, ${said}`).toEqual(['566.6700', '566.6700']);
      // The DIOT declared the early bill whole in July, as the ledger credited it: over the two months it says 2,793.33, the
      // 2,226.66 of the papers and the 566.67 of that bill not remitted yet.
      expect([(await diot(7)).credited16, (await diot(8)).credited16], said).toEqual(['2133.3300', '660.0000']);
    }
  }, 480_000);

  it('M4 · 100.50 at 16 % and 100.50 at 8 % credited early are two lines of the return, 100 each: amended by 199.00 or by the 200.00 of the two lines it is held, and the key answered releases each at its rate', async () => {
    await tenant('MNE-001-1307 two rates');
    await answeredBefore();
    const billId = (await seedBill(f, {
      vendorId, method: 'PPD', vatCode: '1135', date: '2026-07-08', subtotal: '1884.38', vat: '201.00', withheld: { isr: '1.00', vat: '201.00' },
    })).id;
    await query(`UPDATE bill_lines SET unit_price = 628.13, line_amount = 628.13, tax_amount = 100.50, total_amount = 728.63, valor_actos = 628.13 WHERE bill_id = $1`, [billId]);
    await query(
      `INSERT INTO bill_lines (bill_id, line_number, account_id, description, unit_price, line_amount, tax_amount, total_amount, tax_rate, tipo_factor, valor_actos)
       VALUES ($1, 2, $2, 'Expense', 1256.25, 1256.25, 100.50, 1356.75, 8, 'tasa', 1256.25)`, [billId, f.cuentas['6100']]
    );
    await feesCreditedWhole('2026-07', billId, '1883.38');
    await remitted('2026-07', '201.00');
    const rates = async () => {
      const { creditable } = (await buildIvaWorkpaper({ ...scope(), year: 2026, month: 8 })).figures;
      return [creditable.tasa16.iva, creditable.tasa8.iva];
    };
    await julyReturn('N0', '3000.00');
    await julyReturn('C1', '3199.00', 'N0');
    expect(await rates()).toEqual(['0.0000', '0.0000']);
    await julyReturn('C2', '3399.00', 'C1');
    expect(await rates()).toEqual(['0.0000', '0.0000']);
    await answerAgain();
    expect(await rates()).toEqual(['100.5000', '100.5000']);
  }, 240_000);

});

describe('what the record also explains another way is asked, not taken as proven', () => {
  /** CFF art. 20 by hand, apart from the program's own. */
  const units = (amount: number): number => { const c = Math.round(amount * 100); return Math.floor(c / 100) + (c % 100 > 50 ? 1 : 0); };
  type Method = 'cada_renglon' | 'solo_el_pago';
  const filedAs = (method: Method, charged: number, creditable: number): string =>
    (method === 'cada_renglon' ? units(charged) - units(creditable) : units(charged - creditable)).toFixed(2);

  it('N1 · two returns of July rounded by different methods, in both orders, with the IVA inside and with the figures of July\'s own paper: August credits nothing until the key is answered', async () => {
    // [price of the sale, its IVA, the bill's subtotal, IVA, ISR, IVA withheld, paid to the vendor]
    const small = ['20014.38', 3202.30, '10.03', '1.60', '1.00', '1.07', '9.56'] as const;
    const large = ['40002.31', 6400.37, '10000.00', '1600.00', '1000.00', '1066.67', '9533.33'] as const;
    for (const [first, second] of [['cada_renglon', 'solo_el_pago'], ['solo_el_pago', 'cada_renglon']] as const) {
      for (const [price, charged, subtotal, vat, isr, held, paid] of [small, large]) {
        const said = `${first} > ${second}, ${held}`;
        await tenant(`MNE-001-1307 rounding ${said}`);
        await answeredBefore();
        await resolvePolicy(scope(), 'declaracion_redondeo_a_pesos', second, 'it@example.test');
        const customerId = uuidv4();
        await query(`INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by) VALUES ($1, $2, 'C-1307', 'Synthetic Customer', 'MXN', $3)`,
          [customerId, f.entityId, f.userId]);
        const invoice = await createInvoice({
          entity_id: f.entityId, customer_id: customerId, invoice_date: '2026-07-05', due_date: '2026-07-05', currency_code: 'MXN', terms: 'PUE',
          lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Service', quantity: '1', unit_price: price, tax_rate: '16' }], created_by: f.userId,
        });
        await issueInvoice(invoice.id, f.userId, { entityId: f.entityId });
        const billId = (await seedBill(f, { vendorId, method: 'PPD', vatCode: '1135', date: '2026-07-08', subtotal, vat, withheld: { isr, vat: held } })).id;
        await feesCreditedWhole('2026-07', billId, paid);
        await remitted('2026-07', units(Number(held)).toFixed(2));

        // The same figures, with the IVA inside, by one method and by the other: 3,200 and 3,201 for the small bill.
        await julyReturn('N0', filedAs(first, charged, Number(vat)));
        await julyReturn('C1', filedAs(second, charged, Number(vat)), 'N0');
        const same = await paper(8);
        expect([same.credited16, same.released, same.withheld.notCredited], said).toEqual(['0.0000', [], [{ period: '2026-07', amount: `${held}00` }]]);
        expect((await diot(8)).credited16, said).toBe('0.0000');
        // Amended with the figures of July's own paper: its result still does not say why it moved.
        const without = filedAs(second, charged, Number(vat) - Number(held));
        expect((await buildIvaWorkpaper({ ...scope(), year: 2026, month: 7 })).settlement!.resultWhole, said).toBe(Number(without).toFixed(0));
        await julyReturn('C2', without, 'C1');
        const amended = await paper(8);
        expect([amended.credited16, amended.released], said).toEqual(['0.0000', []]);
        for (const text of ['keeps its result and not its lines', 'C2', 'after_remittance']) expect(amended.notCredited[0], said).toContain(text);
        await answerAgain();
        const free = await paper(8);
        expect([free.credited16, free.released.length], said).toEqual([`${held}00`, 1]);
        expect((await settle(8)).moves, said).toEqual({ 1130: `-${held}`, 1131: held });
        expect((await paper(9)).credited16, said).toBe('0.0000');
      }
    }
  }, 480_000);

  const PARTS = ['0.06', '0.06', '9533.21'];
  /** July pays the first two and August the third; then the ones named are reversed in August. */
  async function threeParts(name: string, postedJuly: typeof fees, undone: readonly number[]): Promise<void> {
    await tenant(`MNE-001-1307 ${name} ${undone.join('')}`);
    await answeredBefore();
    const billId = await billed('2026-07');
    const ids = [await postedJuly('2026-07', billId, PARTS[0]), await postedJuly('2026-07', billId, PARTS[1]), await fees('2026-08', billId, PARTS[2])];
    await remitted('2026-07', '1.00');
    for (const i of undone) await reverse(ids[i], '2026-08-28');
  }
  const STATES = [[], [2], [0], [1], [0, 1], [0, 2], [0, 1, 2]] as const;
  /** Of 0.12 out of 9,533.33: 0.0201 of IVA, 0.0134 withheld and 0.0067 paid to the vendor. */
  const JULY = { withheld: '0.0134', paid: '0.0067' };

  it('N2 · 0.06 and 0.06 credited early in July and the rest paid today in August: July is named and its 0.0134 held whichever of the three is reversed in August', async () => {
    for (const undone of STATES) {
      const said = `reversed: ${undone.join(', ') || 'none'}`;
      await threeParts('evidence', feesCreditedWhole, undone);
      const [july, august, declared7, declared8] = [await paper(7), await paper(8), await diot(7), await diot(8)];
      expect(august.withheld.notCredited, said).toEqual([{ period: '2026-07', amount: JULY.withheld }]);
      expect(august.released, said).toEqual([]);
      for (const text of [july.early[0], august.early[0], declared7.early[0], declared8.early[0], (await checkWithheldVatCreditMonth(scope())).detail]) {
        expect(text, said).toContain('2026-07 (0.01)');
        expect(text, said).not.toContain('2026-08 (');
      }
      // The DIOT declared July whole, as the ledger credited it: the papers and what is held add up to the same, to the
      // cent the ledger parks in, whichever is reversed.
      expect(july.credited16, said).toBe(JULY.paid);
      const apart = Number(july.credited16) + Number(august.credited16) + Number(JULY.withheld) - Number(declared7.credited16) - Number(declared8.credited16);
      expect(Math.abs(apart), said).toBeLessThan(0.005);
      // What July's return carried, what August credits and what waits for its remittance: the IVA of what stays paid, once.
      const standing = PARTS.reduce((s, part, i) => s + (undone.some((u) => u === i) ? 0 : Number(part)), 0) * 1600 / 9533.33;
      expect(Math.abs(Number(declared7.credited16) + Number(august.credited16) + Number(august.withheld.awaitingRemittance) - standing), `once, ${said}`).toBeLessThan(0.005);
      // Both net what an undone payment withheld against what August's own withholds, and the ledger gives it back whole.
      const netted = undone.some((i) => i === 2) ? 0 : undone.length * 0.0067;
      expect(august.tieOut, `the tie-out names what was netted once it passes a cent, ${said}`).toHaveLength(netted > 0.01 ? 1 : 0);
      if (undone.some((i) => i === 2)) continue; // August has nothing in favour to take to the entry.
      const { moves } = await settle(8);
      expect(Math.abs(Number(moves['1130'] ?? 0) + Number(moves['1137'] ?? 0) + Number(august.credited16)), `the entry, ${said}`).toBeLessThan(0.01);
    }
  }, 480_000);

  it('N3 · the same three payments, all of today: the zero that rounding parked holds nothing back and names no month, whichever is reversed', async () => {
    for (const undone of STATES) {
      const said = `reversed: ${undone.join(', ') || 'none'}`;
      await threeParts('today', fees, undone);
      const august = await paper(8);
      expect([august.withheld.notCredited, august.withheld.credited.map((c) => c.amount)], said).toEqual([[], [JULY.withheld]]);
      expect(august.early[0], said).not.toMatch(/2026-0[78] \(/);
    }
  }, 480_000);

  it('N4 · the evidence is of each payment, by what the bill stood at when it was recorded: undone, paid again on an earlier day, by a cheque cashed later, and with the undo of the month of the payment', async () => {
    // July: 0.06 today, undone and recorded again on an earlier day, and 0.06 early. August: the rest, undone too.
    await tenant('MNE-001-1307 evidence mixed');
    await answeredBefore();
    const billId = await billed('2026-07');
    await reverse(await fees('2026-07', billId, '0.06'), '2026-07-28');
    await fees('2026-07', billId, '0.06');
    await feesCreditedWhole('2026-07', billId, '0.12');
    const rest = await fees('2026-08', billId, '9533.15');
    await remitted('2026-07', '1.00');
    const read = async () => { const p = await paper(8); return [p.withheld.notCredited, p.withheld.credited.map((c) => c.amount)]; };
    // 0.18 withholds 0.0201; the 0.12 credited early, 0.0134 of it.
    const expected = [[{ period: '2026-07', amount: '0.0134' }], ['0.0067']];
    expect(await read()).toEqual(expected);
    await reverse(rest, '2026-08-28');
    expect(await read(), 'the rest undone').toEqual(expected);
    await fees('2026-08', billId, '9533.15');
    expect(await read(), 'and paid again').toEqual(expected);
    await resolvePolicy(scope(), 'vendor_undo_iva_month', 'payment_month', 'it@example.test');
    expect(await read(), 'an undo counted in the month of the payment').toEqual(expected);

    // Payments of today, a cheque of 0.06 signed first and cashed after the transfer of 0.06: its zero is of rounding.
    await tenant('MNE-001-1307 evidence cheque');
    await answeredBefore();
    const other = await billed('2026-07');
    const { paymentId } = await recordVendorPayment({
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '0.06', paymentDate: '2026-07-10', paymentMethod: 'check',
      checkNumber: '1307', bankAccountId: bank, applications: [{ documentId: other, amountApplied: '0.06' }],
    }, f.userId);
    await fees('2026-07', other, '0.06');
    const transactionId = uuidv4();
    await query(
      `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched)
       VALUES ($1, $2, '2026-07-15', -0.06, 'debit', 'cheque', false)`, [transactionId, bank]
    );
    await conciliarCheque(f.entityId, paymentId, { transactionId, userId: f.userId });
    await remitted('2026-07', '1.00');
    expect((await query(`SELECT withheld_vat_parked::numeric(19,2)::text AS v FROM payment_applications WHERE bill_id = $1 ORDER BY created_at`, [other])).rows).toEqual([{ v: '0.00' }, { v: '0.01' }]);
    expect(await read()).toEqual([[], ['0.0134']]);
  }, 240_000);
});

describe('the DIOT of a month that undoes one payment and makes another', () => {
  const HALF = '4766.67';
  const REST = '4766.66';
  type Pay = typeof fees;
  /** What July paid, and what August does. The figures, by hand, of July, August and September's DIOT; `named`, what a notice says it leaves out. */
  interface Case { title: string; act: (first: Pay) => Promise<void>; july: string; august: string; stays: number; today: [number, number, number]; named: number; early: [number, number, number] }
  const CASES: Case[] = [
    { title: 'a half undone and the other paid: the acts of August are none, and the 533.33 is named', july: '533.00', august: '', stays: 800, today: [266.67, 0, 0], named: 533.33, early: [800, 0, 0],
      act: async (p) => { const b = await billed('2026-07'); const a = await p('2026-07', b, HALF); await fees('2026-08', b, REST); await reverse(a, '2026-08-28'); } },
    { title: 'undone whole', july: '1067.00', august: '', stays: 0, today: [533.33, -1600, 0], named: 1066.67, early: [1600, -1600, 0],
      act: async (p) => { await reverse(await p('2026-07'), '2026-08-28'); } },
    // August nets 2,500.00 of acts: 133.33 paid to the vendor and 266.67 withheld, which waits for September.
    { title: 'a quarter undone and the half paid', july: '533.00', august: '267.00', stays: 1200, today: [266.67, 666.67, 266.67], named: 0, early: [800, 133.33, 266.67],
      act: async (p) => { const b = await billed('2026-07'); const a = await p('2026-07', b, '2383.33'); await p('2026-07', b, '2383.34'); await fees('2026-08', b, REST); await reverse(a, '2026-08-28'); } },
    { title: 'a half undone, paid again and the other paid', july: '533.00', august: '533.00', stays: 1600, today: [266.67, 800, 533.33], named: 0, early: [800, 266.67, 533.33],
      act: async (p) => { const b = await billed('2026-07'); const a = await p('2026-07', b, HALF); await reverse(a, '2026-08-12'); await fees('2026-08', b, HALF); await fees('2026-08', b, REST); } },
    { title: 'a half undone and paid again', july: '533.00', august: '', stays: 800, today: [266.67, 0, 0], named: 533.33, early: [800, 0, 0],
      act: async (p) => { const b = await billed('2026-07'); await reverse(await p('2026-07', b, HALF), '2026-08-12'); await fees('2026-08', b, HALF); } },
    { title: 'a half undone, the other paid and another bill of the vendor', july: '533.00', august: '', stays: 960, today: [266.67, 693.33, 0], named: 0, early: [800, 160, 0],
      act: async (p) => { const b = await billed('2026-07'); const a = await p('2026-07', b, HALF); await fees('2026-08', b, REST); await reverse(a, '2026-08-28'); await plainBill('2026-08'); } },
    { title: 'a bill undone whole and another paid whole', july: '1067.00', august: '1067.00', stays: 1600, today: [533.33, -1066.67, 1066.67], named: 1066.67, early: [1600, -1066.67, 1066.67],
      act: async (p) => { const a = await p('2026-07'); await fees('2026-08', await billed('2026-08')); await reverse(a, '2026-08-28'); } },
  ];

  it.each([['today', fees], ['early', feesCreditedWhole]] as const)('P1 · July paid %s: what waits in August is what September adds, so July, August, September and what a notice names are the IVA that stays paid', async (when, first) => {
    for (const [i, c] of CASES.entries()) {
      await tenant(`MNE-001-1307 undone and paid ${when} ${i}`);
      if (when === 'early') await answeredBefore();
      await c.act(first);
      await plainBill('2026-09'); // September takes creditable IVA only beside acts of the vendor: 160.00 of its own.
      await remitted('2026-07', c.july);
      if (c.august !== '') await remitted('2026-08', c.august);
      const got: number[] = [];
      let named = 0;
      for (const m of [7, 8, 9]) {
        const d = await construirDiot({ ...scope(), anio: 2026, mes: m });
        got.push(d.renglones.reduce((sum, r) => sum + Number(r.desglose.tasa16.iva), 0) - (m === 9 ? 160 : 0));
        for (const h of d.hallazgos) if (h.codigo === 'DIOT-WITHHELD-VAT-NOT-DECLARED') named += Number((h.mensaje as { params: Record<string, string> }).params.amount);
      }
      const said = `${c.title}: ${got.map((v) => v.toFixed(4)).join(', ')}; named ${named}`;
      const [expected, namedByHand] = when === 'today' ? [c.today, c.named] : [c.early, 0];
      got.forEach((v, k) => expect(Math.abs(v - expected[k]), said).toBeLessThan(0.015));
      expect(Math.abs(named - namedByHand), said).toBeLessThan(0.015);
      expect(Math.abs(got.reduce((a, b) => a + b, named) - c.stays), said).toBeLessThan(0.015);
      if (named === 0) expect(Math.abs(got[1] - Number((await paper(8)).credited16)), `the paper of August, ${said}`).toBeLessThan(0.015);
    }
  }, 480_000);
});
