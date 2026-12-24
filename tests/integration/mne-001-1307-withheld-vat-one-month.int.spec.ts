import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { checkWithheldVatCreditMonth } from '../../src/ai/doctor-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { recordFiledReturn, type FiledReturnFiling } from '../../src/services/fiscal/filed-returns.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { getPolicySpec, reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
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

/** The answer as a release before this one stored it: today no writer files it. */
const answeredBefore = () => query(
  `UPDATE policy_decisions SET status = 'resolved', resolved_value = 'payment_month', resolved_by = 'old@example.test', resolved_at = NOW()
    WHERE tenant_id = $1 AND entity_id = $2 AND key = $3`, [f.tenantId, f.entityId, KEY]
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
async function feesCreditedWhole(month: string, billId?: string, amount?: string): Promise<string> {
  const role = await query<{ account_id: string }>(
    `DELETE FROM account_roles WHERE entity_id = $1 AND role = 'iva_retenido_por_acreditar' RETURNING account_id`, [f.entityId]
  );
  const paymentId = await fees(month, billId, amount);
  await query(`INSERT INTO account_roles (tenant_id, entity_id, role, account_id) VALUES ($1, $2, 'iva_retenido_por_acreditar', $3)`,
    [f.tenantId, f.entityId, role.rows[0].account_id]);
  await query(`UPDATE payment_applications SET withheld_vat_parked = 0 WHERE payment_id = $1`, [paymentId]);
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
    credited16: wp.figures.creditable.tasa16.iva, withheld: wp.withheldVat,
    early: wp.findings.filter((h) => h.codigo === 'IVA-WP-WITHHELD-VAT-CREDITED-EARLY').map((h) => textIn(h.mensaje, 'en')),
    notCredited: wp.findings.filter((h) => h.codigo === 'IVA-WP-WITHHELD-VAT-NOT-CREDITED').map((h) => textIn(h.mensaje, 'en')),
    tieOut: wp.findings.filter((h) => h.codigo === 'IVA-WP-CREDITABLE-VS-LEDGER').map((h) => textIn(h.mensaje, 'en')),
  };
}
async function diot(month: number) {
  const d = await construirDiot({ ...scope(), anio: 2026, mes: month });
  return {
    rows: d.renglones.map((r) => `${r.desglose.tasa16.iva} / ${r.ivaRetenido}`),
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

    await file({ obligation: 'iva_monthly', acknowledgementNumber: 'OP-SYN-IVA07-C1', replacesAcknowledgement: 'OP-SYN-IVA07', filedOn: '2026-12-02' });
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
    await reopenPolicy(scope(), KEY, 'it@example.test');
    await resolvePolicy(scope(), KEY, 'after_remittance', 'it@example.test');
    expect([(await paper(10)).early, (await diot(7)).early, (await checkWithheldVatCreditMonth(scope())).level]).toEqual([[], [], 'ok']);
  }, 240_000);
});
