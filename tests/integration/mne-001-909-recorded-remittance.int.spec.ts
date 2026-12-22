import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedBill } from './helpers/seeded-bill.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { recordFiledReturn, type FiledReturnFiling } from '../../src/services/fiscal/filed-returns.js';
import { generateFilingWorkpaper } from '../../src/services/fiscal/filing-workpaper.js';
import { buildIvaWorkpaper, type IvaWorkpaperOptions } from '../../src/services/fiscal/iva-workpaper.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { construirDiot } from '../../src/services/sat/diot/diot-service.js';
import { serializeSatBatch } from '../../src/services/sat/diot/sat-batch.js';
import { textIn, ValidationError } from '../../src/utils/errors.js';

/**
 * MNE-001-909 (#1075), part 2 of 2 · THE REMITTANCE IS READ FROM THE RECORD.
 *
 * Fees of 10,000.00 + 1,600.00 less 1,000.00 of ISR and 1,066.67 of IVA
 * withheld, paid whole on 2026-01-20. January's withholdings return remits in
 * whole pesos (CFF art. 20): 1,000 of ISR and 1,067 of IVA, 2,067 in all. Once
 * it is recorded (MNE-001-912), February's paper credits the 1,066.67 with no
 * flag, and never more than the record says was remitted; February's DIOT
 * declares it with the supplier. All data is synthetic.
 */

let f: Fixture;
let bank: string;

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
}

async function vendor(rfc = 'SIN060101AB1'): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, tipo_operacion, created_by)
     VALUES ($1, $2, $3, 'Synthetic Fees Vendor', $4, 'rfc', 'MXN', '03', $5)`,
    [id, f.entityId, `V-${id.slice(0, 8)}`, rfc, f.userId]
  );
  return id;
}

async function paidBill(vendorId: string, billed: string, paid: string, o: { subtotal: string; vat: string; isr?: string; vatWithheld?: string }) {
  const b = await seedBill(f, {
    vendorId, method: 'PPD', vatCode: '1135', date: billed, subtotal: o.subtotal, vat: o.vat,
    ...(o.vatWithheld ? { withheld: { isr: o.isr ?? '0.00', vat: o.vatWithheld } } : {}),
  });
  const amount = (Number(o.subtotal) + Number(o.vat) - Number(o.isr ?? 0) - Number(o.vatWithheld ?? 0)).toFixed(2);
  await recordVendorPayment({
    entityId: f.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: paid, paymentMethod: 'spei',
    bankAccountId: bank, applications: [{ documentId: b.id, amountApplied: amount }],
  }, f.userId);
  return b;
}
const FEES = { subtotal: '10000.00', vat: '1600.00', isr: '1000.00', vatWithheld: '1066.67' };

const file = (period: string, o: Partial<FiledReturnFiling> & { acknowledgementNumber: string }) =>
  recordFiledReturn(entityScope(f.tenantId, f.entityId), {
    obligation: 'withholdings', period, filedOn: '2026-12-01', amountPayable: '2067.00', withheldVatPayable: '1067.00', ...o,
  });

async function paper(month: number, withheldVatRemittances?: IvaWorkpaperOptions['withheldVatRemittances']) {
  const wp = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month, withheldVatRemittances });
  const said = (code: string) => wp.findings.filter((h) => h.codigo === code).map((h) => textIn(h.mensaje, 'en'));
  return {
    paid16: `${wp.figures.creditable.tasa16.base} / ${wp.figures.creditable.tasa16.iva}`, withheld: wp.withheldVat,
    credited: said('IVA-WP-WITHHELD-VAT-CREDITED'), notCredited: said('IVA-WP-WITHHELD-VAT-NOT-CREDITED'),
    nothing: said('IVA-WP-WITHHELD-VAT-NOTHING-WITHHELD'), tieOut: said('IVA-WP-CREDITABLE-VS-LEDGER'),
  };
}

/** The DIOT of a month: `base / creditable / withheld` of each supplier, its notices about the withheld IVA, and its SAT boxes 12, 22 and 48. */
async function diot(month: number) {
  const d = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: month });
  const { file: text, refusals } = serializeSatBatch(d, { proportion: 'taxed_only' });
  return {
    rows: d.renglones.map((r) => `${r.desglose.tasa16.base} / ${r.desglose.tasa16.iva} / ${r.ivaRetenido}`),
    notices: d.hallazgos.filter((h) => h.codigo.startsWith('DIOT-WITHHELD')).map((h) => `${h.codigo}: ${textIn(h.mensaje, 'en')}`),
    boxes: text.split('\r\n').filter(Boolean).map((l) => l.split('|')).map((x) => [x[11], x[21], x[47]]), refusals,
  };
}

describe('the recorded withholdings return', () => {
  let vendorId: string;
  beforeAll(async () => {
    await tenant('MNE-001-909 recorded remittance');
    vendorId = await vendor();
    await paidBill(vendorId, '2026-01-08', '2026-01-20', FEES);
  }, 240_000);

  it('R1 · credits February with no flag, traced to its acuse; the same acuse typed changes nothing, another is refused', async () => {
    // January's IVA went in the same submission, under the same number: it is not the remittance.
    await file('2026-01', { obligation: 'iva_monthly', acknowledgementNumber: 'OP-SYN-RET01', amountPayable: '100.00', withheldVatPayable: undefined, amountPaid: '100.00', paidOn: '2026-12-01' });
    expect((await paper(2)).paid16, 'before it is recorded').toBe('0.0000 / 0.0000');
    await file('2026-01', { acknowledgementNumber: 'OP-SYN-RET01', sameSubmission: true, amountPaid: '2067.00', paidOn: '2026-12-01' });
    const february = await paper(2);
    expect(february.paid16).toBe('0.0000 / 1066.6700');
    expect(february.withheld.credited).toEqual([
      { period: '2026-01', acknowledgement: 'OP-SYN-RET01', amount: '1066.6700', origin: 'filed_returns', remitted: '1067.0000' },
    ]);
    expect([february.withheld.notCredited, february.notCredited, february.tieOut]).toEqual([[], [], []]);
    expect(february.credited[0]).toContain('acuse OP-SYN-RET01, remitted 1067.0000 of IVA');
    expect((await paper(2, [{ period: '2026-01', acknowledgement: 'OP-SYN-RET01' }])).withheld).toEqual(february.withheld);
    const refused = await paper(2, [{ period: '2026-01', acknowledgement: 'ANOTHER' }]).then(() => null, (e: unknown) => e);
    expect((refused as ValidationError).messageKey).toEqual({
      key: 'filing.workpaper.withheld_vat.remittance_recorded', params: { period: '2026-01', stated: 'ANOTHER', recorded: 'OP-SYN-RET01' },
    });
    const fw = await generateFilingWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 2, forms: ['iva'] });
    expect(fw.sections[0].lines.find((l) => l.key === 'creditable.withheld_remitted')?.source).toMatchObject({
      kind: 'filed_returns', returns: [{ acknowledgementNumber: 'OP-SYN-RET01', period: '2026-01', amount: '1066.6700' }],
    });
    expect(fw.sections[0].inputs.withheld_vat).toMatchObject({ credited: '2026-01:OP-SYN-RET01=1066.6700', remitted: '1067.0000', checkedBySystem: true });
  }, 240_000);

  it('R2 · the DIOT: January declares 533.33 creditable and 1,066.67 withheld; February adds it to the supplier\'s acts, or names it when there are none', async () => {
    const january = await diot(1);
    expect([january.rows, january.boxes, january.refusals]).toEqual([['10000.0000 / 533.3300 / 1066.6700'], [['10000', '533', '1067']], []]);
    expect(january.notices).toEqual([expect.stringContaining('DIOT-WITHHELD-VAT-WAITS: 1066.67 of the IVA paid in 2026-01')]);
    const empty = await diot(2);
    expect(empty.rows).toEqual([]);
    expect(empty.notices).toEqual([expect.stringMatching(/^DIOT-WITHHELD-VAT-NOT-DECLARED: 1066\.67 .* only beside acts of that rate/)]);
    // The supplier is paid another 1,000.00 + 160.00 in February, with nothing withheld: 160.00 + 1,066.67.
    await paidBill(vendorId, '2026-02-03', '2026-02-10', { subtotal: '1000.00', vat: '160.00' });
    const february = await diot(2);
    expect([february.rows, february.boxes, february.refusals]).toEqual([['1000.0000 / 1226.6700 / 0.0000'], [['1000', '1227', '']], []]);
    expect(february.notices).toEqual([expect.stringContaining('DIOT-WITHHELD-VAT-CREDITED: 1066.67')]);
    expect((await paper(2)).paid16, 'the return and the DIOT credit the same').toBe('1000.0000 / 1226.6700');
  }, 240_000);

  it('R3 · a remittance paid in part credits what it covers for sure, and its complementary the rest', async () => {
    await paidBill(vendorId, '2026-03-02', '2026-03-10', FEES);
    // 1,500.00 paid of 2,067.00: the 567.00 missing are taken from the IVA, 1,067.00 − 567.00 = 500.00.
    await file('2026-03', { acknowledgementNumber: 'OP-SYN-RET03', amountPaid: '1500.00', paidOn: '2026-12-01' });
    const short = await paper(4);
    expect(short.paid16).toBe('0.0000 / 500.0000');
    expect(short.withheld).toMatchObject({ credited: [{ amount: '500.0000', remitted: '500.0000' }], notCredited: [{ period: '2026-03', amount: '566.6700' }] });
    for (const s of ['566.6700 of the 1066.6700', 'OP-SYN-RET03, covers 500.0000', 'IVA 1067.00 of the 2067.00 payable, 1500.00 paid']) expect(short.notCredited[0]).toContain(s);
    expect((await diot(4)).notices).toContainEqual(expect.stringMatching(/NOT-DECLARED: 566\.67 .* no recorded withholdings return covers it/));
    await file('2026-03', { acknowledgementNumber: 'OP-SYN-RET03B', filedOn: '2026-12-05', replacesAcknowledgement: 'OP-SYN-RET03', amountPaid: '567.00', paidOn: '2026-12-05' });
    const whole = await paper(4);
    expect([whole.paid16, whole.notCredited]).toEqual(['0.0000 / 1066.6700', []]);
    expect(whole.withheld.credited[0]).toMatchObject({ acknowledgement: 'OP-SYN-RET03B', remitted: '1067.0000' });
  }, 240_000);

  it('R4 · cents rounded down to the peso are remitted in full; a return with no payment recorded covers nothing', async () => {
    // Fees of 9,996.84 + 1,599.49 less two thirds of the VAT, 1,066.33: remitted as 1,066 (CFF art. 20).
    await paidBill(vendorId, '2026-05-02', '2026-05-10', { subtotal: '9996.84', vat: '1599.49', isr: '999.68', vatWithheld: '1066.33' });
    await file('2026-05', { acknowledgementNumber: 'OP-SYN-RET05', amountPayable: '2066.00', withheldVatPayable: '1066.00', amountPaid: '2066.00', paidOn: '2026-12-01' });
    expect((await paper(6)).withheld.credited).toMatchObject([{ amount: '1066.3300', remitted: '1066.0000' }]);
    await paidBill(vendorId, '2026-07-02', '2026-07-10', FEES);
    await file('2026-07', { acknowledgementNumber: 'OP-SYN-RET07' });
    const unpaid = await paper(8);
    expect([unpaid.withheld.credited, unpaid.withheld.notCredited]).toEqual([[], [{ period: '2026-07', amount: '1066.6700' }]]);
  }, 240_000);

  it('R5 · a recorded remittance of IVA the books never withheld credits nothing and is named', async () => {
    await file('2026-09', { acknowledgementNumber: 'OP-SYN-RET09', amountPaid: '2067.00', paidOn: '2026-12-01' });
    const october = await paper(10);
    expect([october.paid16, october.withheld.credited]).toEqual(['0.0000 / 0.0000', []]);
    expect(october.nothing).toEqual([expect.stringContaining('acuse OP-SYN-RET09, remitted 1067.00 of IVA')]);
  }, 240_000);
});

describe('what the DIOT does not move', () => {
  it('D1 · a payment the ledger credited whole stays whole in January\'s DIOT and is not declared again in February\'s', async () => {
    await tenant('MNE-001-909 DIOT before the role');
    await query(`DELETE FROM account_roles WHERE entity_id = $1 AND role = 'iva_retenido_por_acreditar'`, [f.entityId]);
    const vendorId = await vendor();
    await paidBill(vendorId, '2026-01-08', '2026-01-20', FEES);
    await paidBill(vendorId, '2026-02-03', '2026-02-10', { subtotal: '1000.00', vat: '160.00' });
    await file('2026-01', { acknowledgementNumber: 'OP-SYN-RET01', amountPaid: '2067.00', paidOn: '2026-12-01' });
    const [january, february] = [await diot(1), await diot(2)];
    expect([january.rows, january.notices]).toEqual([['10000.0000 / 1600.0000 / 1066.6700'], []]);
    expect([february.rows, february.notices]).toEqual([['1000.0000 / 160.0000 / 0.0000'], []]);
    expect((await paper(2)).paid16, 'the return credits it by the law, as part 1 did').toBe('1000.0000 / 1226.6700');
  }, 240_000);

  it('D2 · payment_month declares it with the payment', async () => {
    await tenant('MNE-001-909 DIOT payment_month');
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'withheld_vat_credit_month', 'payment_month', 'it@example.test');
    await paidBill(await vendor(), '2026-01-08', '2026-01-20', FEES);
    const january = await diot(1);
    expect([january.rows, january.boxes, january.notices]).toEqual([['10000.0000 / 1600.0000 / 1066.6700'], [['10000', '1600', '1067']], []]);
  }, 240_000);
});
