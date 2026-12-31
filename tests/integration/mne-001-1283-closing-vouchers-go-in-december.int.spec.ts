import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { encrypt } from '../../src/utils/encryption.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { addEntrySupport } from '../../src/services/accounting/entry-support-service.js';
import { entityScope } from '../../src/database/scope.js';
import { periodFiledRecord } from '../../src/services/accounting/period-filed-record.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { generarAuxiliar, generarPolizas } from '../../src/services/sat/anexo24/polizas-service.js';

// ============================================================
// MNE-001-1283 (#1782) · the vouchers file and both auxiliaries name a month
// from 01 to 12: the official schemas list no other, and only the balance has
// a month 13. So December's files carry the vouchers of the year-end period
// too. Postgres and the real xmllint, offline.
//
//   November  a sale of 700.00
//   December  a sale of 1,000.00, with its CFDI
//   Period 13 an adjustment of 300.00, with its CFDI
//
// And a cheque number of 21 characters: the Cheque node takes 20.
// Synthetic data; runs as superuser like its siblings.
// ============================================================

let f: Fixture;
let yearEnd: string;
let year: number;
const entries: Record<'november' | 'december' | 'adjustment', string> = { november: '', december: '', adjustment: '' };

const AUDIT = { tipo: 'AF', numOrden: 'ABC1234567/26' } as const;
const LONG_NUMBER = '123456789012345678901';
const DECEMBERS = uuidv4().toUpperCase();
const ADJUSTMENTS = uuidv4().toUpperCase();
const CLABE = '012180001234567891';

async function cfdi(uuid: string, total: string) {
  await query(
    `INSERT INTO xml_documents (id, entity_id, document_type, cfdi_uuid, cfdi_version, cfdi_fecha, emisor_rfc, receptor_rfc,
                                import_source, subtotal, total, xml_content, xml_hash, processing_status, sat_validation_status)
     VALUES ($1, $2, 'cfdi_ingreso', $3, '4.0', $4, 'CCC030303CC3', 'XAXX010101000', 'manual_upload', $5, $5, '<xml/>', $6, 'completed', 'valid')`,
    [uuidv4(), f.entityId, uuid.toLowerCase(), `${year}-12-10`, total, uuidv4().replace(/-/g, '')]
  );
}

async function entry(
  date: Date | string, debit: string, credit: string, amount: string,
  over: { period?: string; type?: JournalEntryType } = {}
): Promise<string> {
  const je = await createJournalEntry(
    f.entityId, date, over.type ?? JournalEntryType.STANDARD, 'Voucher',
    [
      { account_id: f.cuentas[debit], debit_amount: amount, credit_amount: null, description: 'Voucher' },
      { account_id: f.cuentas[credit], debit_amount: null, credit_amount: amount, description: 'Voucher' },
    ],
    f.userId,
    { autoPost: true, ...(over.period !== undefined ? { fiscalPeriodId: over.period } : {}) }
  );
  return je.entry_number;
}

const vouchers = (period: string, generatedBy?: string) =>
  generarPolizas(f.entityId, { periodo: period, solicitud: AUDIT, ...(generatedBy !== undefined ? { generadoPor: generatedBy } : {}) });
const auxiliary = (kind: 'folios' | 'accounts', period: string) =>
  generarAuxiliar(f.entityId, kind, { periodo: period, solicitud: AUDIT });

/** The voucher numbers the file names, in its order. */
const numbers = (xml: string): string[] => [...xml.matchAll(/NumUnIdenPol="([^"]+)"/g)].map((m) => m[1]);
/** The opening tag of an account in the accounts auxiliary. */
const account = (xml: string, code: string): string => new RegExp(`<[^<]*NumCta="${code}"[^>]*>`).exec(xml)?.[0] ?? '';

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1283 closing vouchers');
  year = fechaEnPeriodo(12, 1).getUTCFullYear();
  yearEnd = uuidv4();
  await query(
    `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name,
       start_date, end_date, period_type, status)
     VALUES ($1, $2, $3, 13, $4, $5, $5, 'adjustment', 'open')`,
    [yearEnd, f.fiscalYearId, f.entityId, `Year-end adjustments ${year}`, `${year}-12-31`]
  );
  entries.november = await entry(fechaEnPeriodo(11, 10), '1140', '4100', '700.0000');
  entries.december = await entry(fechaEnPeriodo(12, 10), '1140', '4100', '1000.0000');
  entries.adjustment = await entry(`${year}-12-31`, '6100', '1140', '300.0000', { period: yearEnd });
  await cfdi(DECEMBERS, '1000.00');
  await cfdi(ADJUSTMENTS, '300.00');
  await addEntrySupport(f.entityId, entries.december, DECEMBERS, f.userId);
  await addEntrySupport(f.entityId, entries.adjustment, ADJUSTMENTS, f.userId);
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe("December's files carry the vouchers of the year-end period", () => {
  it('the vouchers: December and period 13 under Mes 12, each once, and the SAT schema accepts the file', async () => {
    const p = await vouchers(f.periodos[12], f.userId);
    expect(p.xml).toContain('Mes="12"');
    expect(numbers(p.xml)).toEqual([entries.december, entries.adjustment]);
    expect([p.hallazgos, p.puedeEntregarse, p.artefacto !== null]).toEqual([[], true, true]);
    expect(p.meta).toMatchObject({ mes: '12', polizas: 2 });
  });

  it('the same file whether the month is given by its id or by its date', async () => {
    const byId = await vouchers(f.periodos[12]);
    expect((await vouchers(`${year}-12`)).hash).toBe(byId.hash);
  });

  it('the voucher-folio auxiliary names both, each once', async () => {
    const a = await auxiliary('folios', f.periodos[12]);
    expect(a.xml).toContain('Mes="12"');
    expect(numbers(a.xml)).toEqual([entries.december, entries.adjustment]);
    expect([a.findings, a.deliverable]).toEqual([[], true]);
  });

  it('the accounts auxiliary: the final balance is the one after the adjustments', async () => {
    const a = await auxiliary('accounts', f.periodos[12]);
    expect(a.xml).toContain('Mes="12"');
    expect([a.findings, a.deliverable]).toEqual([[], true]);
    expect(account(a.xml, '1140')).toContain('SaldoIni="700.00" SaldoFin="1400.00"');
    expect(account(a.xml, '4100')).toContain('SaldoIni="700.00" SaldoFin="1700.00"');
    expect(account(a.xml, '6100')).toContain('SaldoIni="0.00" SaldoFin="300.00"');
  });

  it('November is not touched by it', async () => {
    expect(numbers((await vouchers(f.periodos[11])).xml)).toEqual([entries.november]);
    expect(account((await auxiliary('accounts', f.periodos[11])).xml, '1140')).toContain('SaldoIni="0.00" SaldoFin="700.00"');
  });

  it('the year-end period asked for by its id or its name is refused, and the refusal names December', async () => {
    const refusal = { messageKey: { key: 'e_accounting.request.closing_in_december' } };
    await expect(vouchers(yearEnd)).rejects.toMatchObject(refusal);
    await expect(vouchers(`Year-end adjustments ${year}`)).rejects.toMatchObject(refusal);
    await expect(auxiliary('accounts', yearEnd)).rejects.toMatchObject(refusal);
  });

  it('what was filed for the year-end period names the December voucher file, and not its balance', async () => {
    const record = await periodFiledRecord(entityScope(f.tenantId, f.entityId), yearEnd);
    expect(record.anexo24_files.map((a) => [a.kind, a.month])).toEqual([['poliza', 12]]);
  });

  it('closing entries the reports leave out are vouchers all the same: the balance follows them', async () => {
    const scope = { tenantId: f.tenantId, entityId: f.entityId };
    await seedPolicies({ tenantId: f.tenantId });
    await resolvePolicy(scope, 'informes_asientos_de_cierre', 'excluir_siempre', f.userId);
    await entry(`${year}-12-31`, '4100', '3200', '1700.0000', { period: yearEnd, type: JournalEntryType.CLOSING });
    const a = await auxiliary('accounts', f.periodos[12]);
    expect(account(a.xml, '4100')).toContain('SaldoIni="700.00" SaldoFin="0.00"');
    expect(account(a.xml, '3200')).toContain('SaldoIni="0.00" SaldoFin="1700.00"');
  });
});

describe('a cheque number of more than 20 characters', () => {
  let billId: string;
  let bankId: string;

  const pay = (checkNumber: string) =>
    recordVendorPayment(
      {
        entityId: f.entityId, paymentAmount: '1160.00', paymentDate: fechaEnPeriodo(5, 12), paymentMethod: 'check',
        bankAccountId: bankId, checkNumber, applications: [{ documentId: billId, amountApplied: '1160.00' }],
      },
      f.userId
    );

  beforeAll(async () => {
    [billId, bankId] = [uuidv4(), uuidv4()];
    const vendorId = uuidv4();
    await query(
      `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, sat_bank_code,
                                  clabe_encrypted, clabe_last4, is_active)
       VALUES ($1, $2, 'Cheques', 'BBVA', $3, 'MXN', '012', $4, $5, true)`,
      [bankId, f.entityId, f.cuentas['1120'], encrypt(CLABE), CLABE.slice(-4)]
    );
    await query(
      `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
       VALUES ($1, $2, 'V-1283', 'Aceros del Norte', 'CCC030303CC3', 'rfc', 'MXN', $3)`,
      [vendorId, f.entityId, f.userId]
    );
    await query(
      `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
                          amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, terms, cfdi_uuid)
       VALUES ($1, $2, 'BILL-1283', $3, 'CFDI-1283', 1000, 160, 1160, 1160, 0, 'MXN', $4, $4, 'draft', $5, 'PPD', $6)`,
      [billId, f.entityId, vendorId, fechaEnPeriodo(5), f.userId, uuidv4()]
    );
    await query(
      `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
       VALUES ($1, $2, 1, $3, 'Steel', 1, 1000, 1000, 160, 1160)`,
      [uuidv4(), billId, f.cuentas['6100']]
    );
    await approveBill(billId, f.userId, { entityId: f.entityId });
  }, 120_000);

  it('is refused by key when the payment is recorded, as a receipt refuses it, and nothing is written', async () => {
    await expect(pay(LONG_NUMBER)).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.payment.cheque_too_long', params: { cheque: LONG_NUMBER } },
    });
    const kept = await query('SELECT id FROM vendor_payments WHERE entity_id = $1', [f.entityId]);
    expect(kept.rows).toEqual([]);
  });

  it('already stored, it blocks the file with the number of its voucher and the command that corrects it', async () => {
    const paid = await pay(LONG_NUMBER.slice(0, 20));
    expect((await vouchers(f.periodos[5])).puedeEntregarse).toBe(true);

    // What a payment recorded before this refusal looks like.
    await query('UPDATE vendor_payments SET check_number = $1 WHERE id = $2 AND entity_id = $3', [LONG_NUMBER, paid.paymentId, f.entityId]);
    const { entry_number: number } = (await query<{ entry_number: string }>(
      `SELECT je.entry_number FROM journal_entries je JOIN vendor_payments vp ON vp.journal_entry_id = je.id
        WHERE vp.id = $1 AND je.entity_id = $2`,
      [paid.paymentId, f.entityId]
    )).rows[0];
    const p = await vouchers(f.periodos[5]);
    expect(p.puedeEntregarse).toBe(false);
    expect(p.hallazgos.map((h) => [h.severity, h.referencia])).toEqual([['blocking', number]]);
    expect(p.hallazgos[0].detalle).toContain(LONG_NUMBER);
    expect(p.hallazgos[0].detalle).toContain('20 caracteres');
    expect(p.hallazgos[0].detalle).toContain(`payment trace record ${paid.paymentNumber} --check-number`);
  });
});
