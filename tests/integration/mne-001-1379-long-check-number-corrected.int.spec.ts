import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { recordCustomerPayment, recordVendorPayment, reverseVendorPayment } from '../../src/services/payments/payment-service.js';
import {
  completePaymentTrace, type ReceiptTraceFields, type VendorTraceFields,
} from '../../src/services/payments/payment-trace-service.js';
import { generarPolizas } from '../../src/services/sat/anexo24/polizas-service.js';
import { encrypt } from '../../src/utils/encryption.js';
import { validateAgainstOfficialXsd } from '../helpers/official-xsd.js';

// ============================================================
// MNE-001-1379 (#1520) · A STORED CHEQUE NUMBER TOO LONG IS CORRECTED.
//
// Cheque/@Num admits 20 characters (PolizasPeriodo 1.3). A payment recorded
// before the capture refused a longer number blocks the vouchers file of its
// month. `payment trace record` and `receipt trace record` replace that
// number, and only that one: every other captured value stays as it is.
// Every party is synthetic.
// ============================================================

const CLABE = '012180001234567895';
const REQUEST = { tipo: 'AF' as const, numOrden: 'ABC1234567/26' };
/** 24 digits, four over the node's 20. */
const LONG = '000000000000000041234567';
const REAL = '4123456';

let f: Fixture;
let vendorId: string;
let customerId: string;
let bankId: string;

interface Paid { id: string; number: string; entry: string }

/** A cheque of 1,160.00 to the vendor, dated `date`, stored with `number` as a payment of before would be. */
async function checkPaid(date: string, number: string | null, bank: string | null = bankId): Promise<Paid> {
  const billId = uuidv4();
  const tag = billId.slice(0, 8);
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
                        amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, terms, cfdi_uuid)
     VALUES ($1,$2,$3,$4,$5,1000,160,1160,1160,0,'MXN',$6,$6,'draft',$7,'PPD',$8)`,
    [billId, f.entityId, `BILL-${tag}`, vendorId, `CFDI-${tag}`, date, f.userId, uuidv4()]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Steel',1,1000,1000,160,1160)`,
    [uuidv4(), billId, f.cuentas['6100']]
  );
  await approveBill(billId, f.userId, { entityId: f.entityId });
  const r = await recordVendorPayment(
    {
      entityId: f.entityId, paymentAmount: '1160.00', paymentDate: date, paymentMethod: 'check', bankAccountId: bankId,
      checkNumber: '1', applications: [{ documentId: billId, amountApplied: '1160.00' }],
    },
    f.userId
  );
  await query('UPDATE vendor_payments SET check_number = $1, bank_account_id = $2 WHERE id = $3', [number, bank, r.paymentId]);
  return { id: r.paymentId, number: r.paymentNumber, entry: r.journalEntry!.entry_number };
}

/** A customer's cheque of 2,320.00, dated `date` and captured with `number`. */
async function checkReceived(date: string, number = '1') {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: date, currency_code: 'MXN',
    cfdi_metodo_pago: 'PUE',
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Service', quantity: '1', unit_price: '2000.00', tax_rate: '16.0000' }],
    created_by: f.userId,
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
  return recordCustomerPayment(
    {
      entityId: f.entityId, paymentAmount: '2320.00', paymentDate: date, paymentMethod: 'check', bankAccountId: bankId,
      checkNumber: number, payerBankCode: '072', payerAccount: '1234567890',
      applications: [{ documentId: draft.id, amountApplied: '2320.00' }],
    },
    f.userId
  );
}

const correct = (id: string, fields: VendorTraceFields, reason = 'Cheque stub 4123456') =>
  completePaymentTrace(f.entityId, 'vendor', id, fields, reason, f.userId);

const storedNumber = async (table: 'vendor_payments' | 'customer_payments', id: string) =>
  (await query<{ check_number: string | null }>(`SELECT check_number FROM ${table} WHERE id = $1`, [id])).rows[0].check_number;

async function auditRows(table: string, id: string) {
  return (await query<{ user_id: string; old_values: Record<string, unknown>; new_values: Record<string, unknown>; reason: string }>(
    `SELECT user_id, old_values, new_values, reason FROM audit_log
      WHERE entity_type = $1 AND entity_id = $2 AND new_values->>'evento' = 'complete_trace'`, [table, id]
  )).rows;
}

const month = (m: string, by?: string) =>
  generarPolizas(f.entityId, { periodo: `2026-${m}`, solicitud: REQUEST, ...(by !== undefined ? { generadoPor: by } : {}) });
const blocking = (r: Awaited<ReturnType<typeof month>>) => r.hallazgos.filter((h) => h.severity === 'blocking');
const archivedOf = async (m: number) =>
  (await query<{ hash: string }>(
    `SELECT to_jsonb(a)::text AS hash FROM sat_anexo24_artefactos a WHERE entity_id = $1 AND tipo = 'poliza' AND anio = 2026 AND mes = $2`,
    [f.entityId, m]
  )).rows;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1379 long cheque number');
  await query(`UPDATE legal_entities SET name = 'Entidad de Prueba SA', tax_id = 'EPR010101AB1' WHERE id = $1`, [f.entityId]);
  [vendorId, customerId, bankId] = [uuidv4(), uuidv4(), uuidv4()];
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'V-1379','Proveedor Puntual SA','PPU010101AB1','rfc','MXN',$3)`,
    [vendorId, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, currency_code, created_by)
     VALUES ($1,$2,'C-1379','Cliente Puntual SA','CPU010101AB1','MXN',$3)`,
    [customerId, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, sat_bank_code,
                                clabe_encrypted, clabe_last4, is_active)
     VALUES ($1,$2,'Operativa BBVA','BBVA México',$3,'MXN','012',$4,$5,true)`,
    [bankId, f.entityId, f.roles['banco'], encrypt(CLABE), CLABE.slice(-4)]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a cheque of 1,160.00 stored with a number of 24 digits', () => {
  let p: Paid;

  it('blocks the month, and its finding names the command that corrects it', async () => {
    p = await checkPaid('2026-05-12', '1');
    expect((await month('05', f.userId)).artefacto).not.toBeNull();
    await query('UPDATE vendor_payments SET check_number = $1 WHERE id = $2', [LONG, p.id]);

    const before = await month('05');
    expect(before.puedeEntregarse).toBe(false);
    expect(blocking(before).map((h) => h.referencia)).toEqual([p.entry]);
    expect(blocking(before)[0].detalle).toContain(LONG);
    expect(blocking(before)[0].detalle).toContain(`\`payment trace record ${p.number} --check-number <número> --reason <motivo>\``);
    expect(blocking(before)[0].detalle).not.toContain('Hoy ningún comando lo completa');
  }, 90_000);

  it('a dry run says what it would replace, and a new number of 21 characters is refused: nothing is written', async () => {
    const preview = await completePaymentTrace(f.entityId, 'vendor', p.id, { checkNumber: REAL }, '', f.userId, { dryRun: true });
    expect(preview.filled).toEqual([{ column: 'check_number', flag: '--check-number', shown: REAL, replaces: LONG }]);
    await expect(correct(p.id, { checkNumber: '1'.repeat(21) })).rejects.toMatchObject({
      messageKey: { key: 'payment.trace.too_long', params: { flag: '--check-number', max: 20, length: 21 } },
    });
    expect(await storedNumber('vendor_payments', p.id)).toBe(LONG);
    expect(await auditRows('vendor_payments', p.id)).toEqual([]);
  });

  it('corrected to 4123456, the file of the month can be delivered with that number, and the trail keeps the old one', async () => {
    const archived = await archivedOf(5);
    expect(archived).toHaveLength(1);
    const entries = async () => (await query<{ n: number }>('SELECT COUNT(*)::int AS n FROM journal_entries WHERE entity_id = $1', [f.entityId])).rows[0].n;
    const entriesBefore = await entries();

    const r = await correct(p.id, { checkNumber: REAL });
    expect(r.filled).toEqual([{ column: 'check_number', flag: '--check-number', shown: REAL, replaces: LONG }]);
    expect(r).toMatchObject({ journalEntry: p.entry, period: '2026-05', archivedVoucherFiles: 1 });
    expect(await entries()).toBe(entriesBefore);

    const after = await month('05');
    expect([blocking(after), after.puedeEntregarse]).toEqual([[], true]);
    expect(after.xml).toContain(
      `<PLZ:Cheque Num="${REAL}" BanEmisNal="012" CtaOri="${CLABE}" Fecha="2026-05-12" ` +
        `Benef="Proveedor Puntual SA" RFC="PPU010101AB1" Monto="1160.00" Moneda="MXN"/>`
    );
    expect(validateAgainstOfficialXsd(after.xml, 'journal')).toEqual({ valid: true, errors: [] });
    // The file archived before stays byte by byte.
    expect(await archivedOf(5)).toEqual(archived);

    const rows = await auditRows('vendor_payments', p.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: f.userId, reason: 'Cheque stub 4123456', old_values: { check_number: LONG },
      new_values: { evento: 'complete_trace', check_number: REAL, journal_entry: p.entry, archived_voucher_files: 1 },
    });
  }, 90_000);

  it('the same correction again is unchanged, and another number is now refused: it is short, so it stays', async () => {
    const again = await correct(p.id, { checkNumber: REAL });
    expect([again.filled, again.unchanged.map((x) => x.shown)]).toEqual([[], [REAL]]);
    await expect(correct(p.id, { checkNumber: '4123457' })).rejects.toMatchObject({
      messageKey: { key: 'payment.trace.already_captured', params: { flag: '--check-number', stored: REAL } },
    });
    expect(await storedNumber('vendor_payments', p.id)).toBe(REAL);
    expect(await auditRows('vendor_payments', p.id)).toHaveLength(1);
  });
});

describe('what stays as it was', () => {
  it('a number of exactly 20 characters is not replaced', async () => {
    const p = await checkPaid('2026-06-12', LONG.slice(0, 20));
    await expect(correct(p.id, { checkNumber: REAL })).rejects.toMatchObject({ messageKey: { key: 'payment.trace.already_captured' } });
    expect(await storedNumber('vendor_payments', p.id)).toBe(LONG.slice(0, 20));
  }, 60_000);

  it('a payment with 24 digits takes its --bank, with the number as it is', async () => {
    const p = await checkPaid('2026-06-13', LONG, null);
    const r = await correct(p.id, { bankAccountId: bankId }, 'June statement');
    expect(r.filled.map((x) => x.flag)).toEqual(['--bank']);
    const kept = await query('SELECT check_number, bank_account_id FROM vendor_payments WHERE id = $1', [p.id]);
    expect(kept.rows).toEqual([{ check_number: LONG, bank_account_id: bankId }]);
    expect((await auditRows('vendor_payments', p.id))[0].old_values).toEqual({ bank_account_id: null });
  }, 60_000);

  it('of two corrections at once, one writes and the other is refused', async () => {
    const p = await checkPaid('2026-06-14', LONG);
    const outcomes = await Promise.allSettled([correct(p.id, { checkNumber: REAL }), correct(p.id, { checkNumber: '4123457' })]);
    expect(outcomes.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await auditRows('vendor_payments', p.id)).toHaveLength(1);
  }, 60_000);
});

describe('the other payments it reaches', () => {
  it('a reversed payment, of a hard-closed month, is corrected too', async () => {
    const p = await checkPaid('2026-07-10', LONG);
    await reverseVendorPayment(f.entityId, p.id, { reason: 'Cheque returned', date: '2026-08-05' }, f.userId);
    await query(`UPDATE fiscal_periods SET status = 'hard_close', hard_close_date = NOW() WHERE id = $1`, [f.periodos[7]]);
    const r = await correct(p.id, { checkNumber: REAL });
    expect(r).toMatchObject({ status: 'reversed', period: '2026-07', periodStatus: 'hard_close' });
    expect(await storedNumber('vendor_payments', p.id)).toBe(REAL);
    expect((await month('07')).xml).toContain(`<PLZ:Cheque Num="${REAL}"`);
  }, 90_000);

  it("a customer's cheque, with `receipt trace record`: its file is blocked by that command, then delivered", async () => {
    const got = await checkReceived('2026-09-04');
    await query('UPDATE customer_payments SET check_number = $1 WHERE id = $2', [LONG, got.paymentId]);
    const named = (r: Awaited<ReturnType<typeof month>>) => blocking(r).filter((h) => h.referencia === got.journalEntry!.entry_number);
    expect(named(await month('09'))[0].detalle).toContain(
      `\`receipt trace record ${got.paymentNumber} --check-number <número> --reason <motivo>\``
    );

    const fields: ReceiptTraceFields = { checkNumber: REAL };
    const r = await completePaymentTrace(f.entityId, 'customer', got.paymentId, fields, 'Deposit slip', f.userId);
    expect(r.filled[0]).toMatchObject({ shown: REAL, replaces: LONG });
    const after = await month('09');
    expect(named(after)).toEqual([]);
    expect(after.xml).toContain(`<PLZ:Cheque Num="${REAL}" BanEmisNal="072" CtaOri="1234567890"`);
    expect((await auditRows('customer_payments', got.paymentId))[0].old_values).toEqual({ check_number: LONG });
  }, 90_000);
});

// U+1D7DA is one character for the schema and for the column, and two UTF-16 units: 20 characters measure 21 in JavaScript.
describe('the length is counted in characters, as the schema counts it', () => {
  const [TWENTY, TWENTY_ONE] = [19, 20].map((digits) => '1'.repeat(digits) + '\u{1D7DA}');
  const CAPTURED = { messageKey: { key: 'payment.trace.already_captured' } };

  it('a payment and a receipt take a number of 20, the file carries both, and neither is replaced', async () => {
    const p = await checkPaid('2026-10-12', TWENTY);
    const got = await checkReceived('2026-10-13', TWENTY);
    expect(await storedNumber('customer_payments', got.paymentId)).toBe(TWENTY);

    const file = await month('10');
    expect([blocking(file), file.xml.split(`<PLZ:Cheque Num="${TWENTY}"`).length - 1]).toEqual([[], 2]);
    expect(validateAgainstOfficialXsd(file.xml, 'journal')).toEqual({ valid: true, errors: [] });

    await expect(correct(p.id, { checkNumber: REAL })).rejects.toMatchObject(CAPTURED);
    await expect(completePaymentTrace(f.entityId, 'customer', got.paymentId, { checkNumber: REAL }, 'Deposit slip', f.userId)).rejects.toMatchObject(CAPTURED);
    expect([await storedNumber('vendor_payments', p.id), await storedNumber('customer_payments', got.paymentId)]).toEqual([TWENTY, TWENTY]);
  }, 120_000);

  it('a number of 21 is refused at capture; stored, it blocks its month and is replaced, by one of 20 too', async () => {
    await expect(checkReceived('2026-11-10', TWENTY_ONE)).rejects.toMatchObject({ messageKey: { key: 'error.VALIDATION_ERROR.payment.cheque_too_long' } });
    const p = await checkPaid('2026-11-12', TWENTY_ONE);
    const got = await checkReceived('2026-11-13');
    await query('UPDATE customer_payments SET check_number = $1 WHERE id = $2', [TWENTY_ONE, got.paymentId]);
    expect(blocking(await month('11')).map((h) => h.referencia).sort()).toEqual([p.entry, got.journalEntry!.entry_number].sort());

    await expect(correct(p.id, { checkNumber: TWENTY_ONE.replace('1', '2') })).rejects.toMatchObject({
      messageKey: { key: 'payment.trace.too_long', params: { max: 20, length: 21 } },
    });
    expect((await correct(p.id, { checkNumber: TWENTY })).filled[0]).toMatchObject({ shown: TWENTY, replaces: TWENTY_ONE });
    const r = await completePaymentTrace(f.entityId, 'customer', got.paymentId, { checkNumber: REAL }, 'Deposit slip', f.userId);
    expect(r.filled[0]).toMatchObject({ shown: REAL, replaces: TWENTY_ONE });
    expect(blocking(await month('11'))).toEqual([]);
  }, 120_000);
});
