import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import { crearInquilino, crearEntidadHermana, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import {
  applyVendorPayment, recordCustomerPayment, recordVendorPayment, unapplyVendorPayment,
} from '../../src/services/payments/payment-service.js';
import { generarAuxiliar, generarPolizas } from '../../src/services/sat/anexo24/polizas-service.js';
import { encrypt } from '../../src/utils/encryption.js';
import { JournalEntryType } from '../../src/types/index.js';
import { validateAgainstOfficialXsd } from '../helpers/official-xsd.js';

// ============================================================
// MNE-001-1284 (#1532) · THE VOUCHER OF A PAYMENT NAMES WHAT IT SETTLES.
//
// PolizasPeriodo_1_3.xsd:24 asks for the CFDI "tanto en la provisión, como en
// el pago y/o cobro de cada una de las cuentas y subcuentas que se vean
// afectadas", and RMF 2026 rule 2.8.1.5 fr. III asks each voucher to tell the
// folios that support it. One month per case, posted by the real services and
// judged by the official XSD. Hand figures; every party is synthetic.
//
//   March      a PUE bill of 1,160.00 paid by transfer
//   April      three PPD bills paid at once, with the payment's own REP
//   May        an advance, applied to a bill later in the month and then taken off
//   June       a bill of USD 116.00 paid in part, at another rate
//   July       an invoice collected by transfer, with its REP
//   August     a bill with no folio and one whose vendor has a malformed RFC
//   September  a pay run and the entry that pays it
//   October    a row that joins this entity's payment to its sister's bill
//   November   a payment that leaves part on account, and the check that clears it
// ============================================================

const AUDIT = { tipo: 'AF', numOrden: 'ABC1234567/26' } as const;
const CLABE = '012180001234567895';
const VENDOR_RFC = 'CCC030303CC3';
const CUSTOMER_RFC = 'CPU010101AB1';

let f: Fixture;
let sister: Fixture;
let bankId: string;
let vendorId: string;

const uuid = (): string => uuidv4().toUpperCase();
const on = (month: number, d: number): string => fechaEnPeriodo(month, d).toISOString().slice(0, 10);

async function vendor(taxId = VENDOR_RFC, fixture = f): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,$3,'Aceros Sinteticos SA',$4,'rfc','MXN',$5)`,
    [id, fixture.entityId, `V-${id.slice(0, 8)}`, taxId, fixture.userId]
  );
  return id;
}

interface BillSpec { month: number; day?: number; subtotal: string; terms: 'PUE' | 'PPD'; cfdi: string | null; vendorId?: string; currency?: string; rate?: string }

/** An approved bill with 16 % VAT; its number is the one its entries name. */
async function bill(number: string, s: BillSpec, fixture = f): Promise<{ id: string; total: string; entry: string }> {
  const id = uuidv4();
  const tax = new Decimal(s.subtotal).times('0.16').toFixed(2);
  const total = new Decimal(s.subtotal).plus(tax).toFixed(2);
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
                        amount_due, amount_paid, currency_code, exchange_rate, bill_date, due_date, status, created_by, terms, cfdi_uuid)
     VALUES ($1,$2,$3,$4,$3,$5,$6,$7,$7,0,$8,$9,$10,$10,'draft',$11,$12,$13)`,
    [id, fixture.entityId, number, s.vendorId ?? vendorId, s.subtotal, tax, total, s.currency ?? 'MXN', s.rate ?? '1',
      on(s.month, s.day ?? 2), fixture.userId, s.terms, s.cfdi]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Servicio',1,$4,$4,$5,$6)`,
    [uuidv4(), id, fixture.cuentas['6100'], s.subtotal, tax, total]
  );
  await approveBill(id, fixture.userId, { entityId: fixture.entityId });
  return { id, total, entry: await entryOf('bill', id) };
}

async function entryOf(sourceType: string, sourceId: string): Promise<string> {
  const r = await query<{ entry_number: string }>(
    `SELECT entry_number FROM journal_entries WHERE source_type = $1 AND source_id = $2 ORDER BY created_at DESC LIMIT 1`,
    [sourceType, sourceId]
  );
  return r.rows[0]?.entry_number ?? `(no ${sourceType} entry)`;
}

type PaymentInput = Parameters<typeof recordVendorPayment>[0];
async function pay(month: number, day: number, amount: string, applications: PaymentInput['applications'], over: Partial<PaymentInput> = {}) {
  const r = await recordVendorPayment(
    {
      entityId: f.entityId, paymentAmount: amount, paymentDate: on(month, day), paymentMethod: 'spei', bankAccountId: bankId,
      cuentaDestino: '002180009876543210', bancoDestinoSat: '002', applications, ...over,
    },
    f.userId
  );
  return { id: r.paymentId, entry: r.journalEntry?.entry_number ?? '' };
}

interface Line { account: string; uuids: string[]; payments: string[] }

/** The month's file, both schemas asked, and its vouchers read back line by line. */
async function month(m: number) {
  const opts = { periodo: f.periodos[m], solicitud: AUDIT, dryRun: true };
  const journal = await generarPolizas(f.entityId, opts);
  const folios = await generarAuxiliar(f.entityId, 'folios', opts);
  expect(validateAgainstOfficialXsd(journal.xml, 'journal')).toEqual({ valid: true, errors: [] });
  expect(validateAgainstOfficialXsd(folios.xml, 'voucherAuxiliary')).toEqual({ valid: true, errors: [] });
  const block = (xml: string, tag: string, entry: string): string =>
    xml.split(`<${tag} `).find((b) => b.includes(`NumUnIdenPol="${entry}"`)) ?? '';
  const uuidsIn = (xml: string): string[] => [...xml.matchAll(/UUID_CFDI="([^"]+)"/g)].map((x) => x[1].toUpperCase());
  const lines = (entry: string): Line[] =>
    block(journal.xml, 'PLZ:Poliza', entry).split('<PLZ:Transaccion ').slice(1).map((t) => ({
      account: /NumCta="([^"]+)"/.exec(t)?.[1] ?? '',
      uuids: uuidsIn(t).sort(),
      payments: [...t.matchAll(/<PLZ:(Transferencia|Cheque|OtrMetodoPago) /g)].map((x) => x[1]),
    }));
  return {
    journal,
    folios,
    lines,
    xmlOf: (entry: string) => block(journal.xml, 'PLZ:Poliza', entry),
    /** Every folio of the voucher, once, and the same voucher's folios in the auxiliary. */
    uuids: (entry: string) => {
      const mine = [...new Set(lines(entry).flatMap((l) => l.uuids))].sort();
      expect(uuidsIn(block(folios.xml, 'RepAuxFol:DetAuxFol', entry)).sort()).toEqual(mine);
      return mine;
    },
    findings: (entry: string) => journal.hallazgos.filter((h) => h.referencia === entry),
  };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1284 what a payment settles');
  sister = await crearEntidadHermana(f, 'MNE-001-1284 sister');
  bankId = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id,
       currency_code, sat_bank_code, clabe_encrypted, clabe_last4, is_active)
     VALUES ($1,$2,'Operativa BBVA','BBVA México',$3,'MXN','012',$4,$5,true)`,
    [bankId, f.entityId, f.roles['banco'], encrypt(CLABE), CLABE.slice(-4)]
  );
  vendorId = await vendor();
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('what a vendor payment settles', () => {
  it('a PUE bill paid by transfer: its CFDI is on every line of the purchase and of the payment', async () => {
    const cfdi = uuid();
    const b = await bill('BILL-1', { month: 3, subtotal: '1000.00', terms: 'PUE', cfdi });
    const p = await pay(3, 12, '1160.00', [{ documentId: b.id, amountApplied: '1160.00' }]);
    const r = await month(3);
    expect(r.lines(b.entry).map((l) => l.uuids)).toEqual([[cfdi], [cfdi], [cfdi]]);
    const paid = r.lines(p.entry);
    expect(paid.map((l) => l.uuids)).toEqual(paid.map(() => [cfdi]));
    expect(paid.map((l) => [l.account, l.payments])).toEqual([['2110', []], ['1111', ['Transferencia']], ['1130', []], ['1135', []]]);
    expect(r.uuids(p.entry)).toEqual([cfdi]);
    expect(r.xmlOf(p.entry)).toContain(`<PLZ:CompNal UUID_CFDI="${cfdi}" RFC="${VENDOR_RFC}" MontoTotal="1160.00"/>`);
    expect(r.journal.puedeEntregarse).toBe(true);
  }, 90_000);

  it('three PPD bills and the REP: four folios, and a line that names one bill carries only that one and the REP', async () => {
    const [one, two, three, rep] = [uuid(), uuid(), uuid(), uuid()];
    const b1 = await bill('BILL-11', { month: 4, subtotal: '100.00', terms: 'PPD', cfdi: one });
    const b2 = await bill('BILL-111', { month: 4, subtotal: '200.00', terms: 'PPD', cfdi: two });
    const b3 = await bill('BILL-1111', { month: 4, subtotal: '300.00', terms: 'PPD', cfdi: three });
    const p = await pay(4, 20, '696.00', [
      { documentId: b1.id, amountApplied: '116.00' }, { documentId: b2.id, amountApplied: '232.00' }, { documentId: b3.id, amountApplied: '348.00' },
    ], { cfdiUuid: rep, cfdiPagoIndice: 0 });
    const r = await month(4);
    expect(r.uuids(p.entry)).toEqual([one, two, three, rep].sort());
    const named = await query<{ line_number: number; description: string }>(
      `SELECT l.line_number, l.description FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
        WHERE e.entity_id = $1 AND e.entry_number = $2 ORDER BY l.line_number`, [f.entityId, p.entry]
    );
    const lines = r.lines(p.entry);
    const ofBill = (description: string): string[] =>
      description.endsWith('Bill BILL-11') ? [one, rep]
        : description.endsWith('Bill BILL-111') ? [two, rep]
          : description.endsWith('Bill BILL-1111') ? [three, rep] : [one, two, three, rep];
    expect(lines.map((l) => l.uuids)).toEqual(named.rows.map((l) => ofBill(l.description).sort()));
    // The PPD VAT of each bill moves from 1135 to 1130 on lines of its own.
    expect(lines.filter((l) => l.uuids.length === 2)).toHaveLength(6);
    expect(r.journal.puedeEntregarse).toBe(true);
  }, 90_000);

  it('an advance names no bill until it is applied; the application names it, and so does taking it off', async () => {
    const cfdi = uuid();
    const advance = await pay(5, 4, '1160.00', [], { onAccount: true, counterpartyId: vendorId, currencyCode: 'MXN' });
    const b = await bill('BILL-5', { month: 5, day: 6, subtotal: '500.00', terms: 'PPD', cfdi });
    await applyVendorPayment(f.entityId, advance.id, [{ documentId: b.id, amountApplied: '580.00' }], f.userId, { date: on(5, 10) });
    const applied = await entryOf('vendor_application', advance.id);
    await unapplyVendorPayment(f.entityId, advance.id, { billId: b.id, reason: 'wrong bill', date: on(5, 12) }, f.userId);
    const undone = await entryOf('vendor_unapplication', advance.id);
    const r = await month(5);
    expect(r.uuids(advance.entry)).toEqual([]);
    for (const entry of [applied, undone]) {
      expect(r.uuids(entry), entry).toEqual([cfdi]);
      expect(r.lines(entry).every((l) => l.uuids.length === 1), entry).toBe(true);
    }
  }, 90_000);

  it('a USD bill paid in part: its CFDI at its whole total and its own rate, not the payment\'s', async () => {
    const cfdi = uuid();
    const usd = uuidv4();
    await query(
      `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, sat_bank_code, clabe_encrypted, clabe_last4, is_active)
       VALUES ($1,$2,'Dolares BBVA','BBVA México',$3,'USD','012',$4,$5,true)`,
      [usd, f.entityId, f.cuentas['1112'], encrypt('012180001234567808'), '7808']
    );
    const b = await bill('BILL-6', { month: 6, subtotal: '100.00', terms: 'PUE', cfdi, currency: 'USD', rate: '17.25' });
    const p = await pay(6, 15, '58.00', [{ documentId: b.id, amountApplied: '58.00' }], { bankAccountId: usd, exchangeRate: '18.5', currencyCode: 'USD' });
    const r = await month(6);
    expect(r.uuids(p.entry)).toEqual([cfdi]);
    expect(r.xmlOf(p.entry)).toContain(`<PLZ:CompNal UUID_CFDI="${cfdi}" RFC="${VENDOR_RFC}" MontoTotal="116.00" Moneda="USD" TipCamb="17.25"/>`);
    expect(r.xmlOf(p.entry)).toContain('Monto="58.00" Moneda="USD" TipCamb="18.5"/>');
  }, 90_000);

  it('a document with no folio, or with a malformed RFC, is named and never made up', async () => {
    const [good, badRfc] = [uuid(), uuid()];
    const other = await vendor('CCC0303');
    const b1 = await bill('BILL-8A', { month: 8, subtotal: '100.00', terms: 'PUE', cfdi: good });
    const b2 = await bill('BILL-8B', { month: 8, subtotal: '200.00', terms: 'PUE', cfdi: null });
    const b3 = await bill('BILL-8C', { month: 8, subtotal: '300.00', terms: 'PUE', cfdi: badRfc, vendorId: other });
    const p = await pay(8, 9, '348.00', [{ documentId: b1.id, amountApplied: '116.00' }, { documentId: b2.id, amountApplied: '232.00' }]);
    const q = await pay(8, 9, '348.00', [{ documentId: b3.id, amountApplied: '348.00' }]);
    const r = await month(8);
    expect(r.uuids(p.entry)).toEqual([good]);
    expect(r.findings(p.entry).map((h) => [h.check, h.severity])).toEqual([['origin-cfdi-without-node', 'warning']]);
    expect(r.findings(p.entry)[0].messageKey).toEqual({ key: 'anexo24.voucher.settled_without_uuid', params: { count: 1, documents: 'BILL-8B' } });
    expect(r.folios.findings.filter((h) => h.referencia === p.entry)).toHaveLength(1);
    expect(r.uuids(q.entry)).toEqual([]);
    const said = r.findings(q.entry).filter((h) => h.check === 'comprobante-sin-rfc-usable');
    expect(said).toHaveLength(1);
    expect(said[0].detalle).toContain(badRfc);
    expect(said[0].detalle).toContain('BILL-8C');
  }, 90_000);

  it('what is left on account carries no bill, and the entry of the check that clears names the bill it moves', async () => {
    const [one, two] = [uuid(), uuid()];
    const b1 = await bill('BILL-11A', { month: 11, subtotal: '100.00', terms: 'PPD', cfdi: one });
    const b2 = await bill('BILL-11B', { month: 11, subtotal: '200.00', terms: 'PPD', cfdi: two });
    const p = await pay(11, 9, '400.00', [{ documentId: b1.id, amountApplied: '116.00' }, { documentId: b2.id, amountApplied: '232.00' }], { onAccount: true });
    const cleared = await createJournalEntry(f.entityId, on(11, 20), JournalEntryType.STANDARD, 'Cheque cleared', [
      { account_id: f.cuentas['1130'], debit_amount: '32.00', credit_amount: null, description: 'IVA now creditable - cheque 7 cleared - Bill BILL-11B' },
      { account_id: f.cuentas['1135'], debit_amount: null, credit_amount: '32.00', description: 'IVA released from 1135 - Bill BILL-11B' },
    ], f.userId, { autoPost: true, sourceType: 'bank_check_clearing', sourceId: p.id });
    const r = await month(11);
    expect(r.uuids(p.entry)).toEqual([one, two].sort());
    expect(r.lines(p.entry).filter((l) => l.uuids.length === 0)).toHaveLength(1);
    expect(r.uuids(cleared.entry_number)).toEqual([two]);
    expect(r.xmlOf(cleared.entry_number)).not.toContain('<PLZ:Transferencia');
  }, 90_000);

  it('a row that joins this entity\'s payment to another entity\'s bill never brings its folio', async () => {
    const [mine, theirs] = [uuid(), uuid()];
    const b = await bill('BILL-10', { month: 10, subtotal: '100.00', terms: 'PUE', cfdi: mine });
    const foreign = await bill('BILL-10S', { month: 10, subtotal: '100.00', terms: 'PUE', cfdi: theirs, vendorId: await vendor(VENDOR_RFC, sister) }, sister);
    const p = await pay(10, 9, '116.00', [{ documentId: b.id, amountApplied: '116.00' }]);
    await query(`INSERT INTO payment_applications (payment_id, bill_id, amount_applied) VALUES ($1,$2,1)`, [p.id, foreign.id]);
    const r = await month(10);
    expect(r.uuids(p.entry)).toEqual([mine]);
    expect(r.journal.xml.toUpperCase()).not.toContain(theirs);
  }, 90_000);
});

describe('what a receipt and a pay run settle', () => {
  it('an invoice collected by transfer: the REP and the invoice, on the bank line too', async () => {
    const [cfdi, rep] = [uuid(), uuid()];
    const customerId = uuidv4();
    await query(
      `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, currency_code, created_by)
       VALUES ($1,$2,'C-1284','Cliente Puntual SA',$3,'MXN',$4)`, [customerId, f.entityId, CUSTOMER_RFC, f.userId]
    );
    const invoiceId = uuidv4();
    await query(
      `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, invoice_date, due_date, subtotal, tax_amount, total_amount,
                             amount_due, amount_paid, currency_code, status, created_by, terms, cfdi_uuid)
       VALUES ($1,$2,'INV-7',$3,$4,$4,1000,160,1160,1160,0,'MXN','sent',$5,'PPD',$6)`,
      [invoiceId, f.entityId, customerId, on(7, 2), f.userId, cfdi]
    );
    await createJournalEntry(f.entityId, on(7, 2), JournalEntryType.STANDARD, 'Invoice INV-7', [
      { account_id: f.roles['cxc'], debit_amount: '1160.00', credit_amount: null, description: 'Invoice INV-7' },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '1000.00', description: 'Servicio' },
      { account_id: f.roles['iva_trasladado_no_cobrado'], debit_amount: null, credit_amount: '160.00', description: 'IVA' },
    ], f.userId, { autoPost: true, sourceType: 'invoice', sourceId: invoiceId });
    const r = await recordCustomerPayment({
      entityId: f.entityId, paymentAmount: '1160.00', paymentDate: on(7, 9), paymentMethod: 'spei', bankAccountId: bankId,
      payerBankCode: '002', payerAccount: '002180009876543210', cfdiUuid: rep, cfdiPagoIndice: 0,
      applications: [{ documentId: invoiceId, amountApplied: '1160.00' }],
    }, f.userId);
    const file = await month(7);
    const lines = file.lines(r.journalEntry!.entry_number);
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(lines.every((l) => l.uuids.join() === [cfdi, rep].sort().join())).toBe(true);
    expect(lines.filter((l) => l.payments.length > 0).map((l) => l.account)).toEqual(['1111']);
    expect(file.uuids(r.journalEntry!.entry_number)).toEqual([cfdi, rep].sort());
  }, 90_000);

  it('the entry that pays a run carries the receipts of the run', async () => {
    const receipt = uuid();
    const [schedule, period, run, employee] = [uuidv4(), uuidv4(), uuidv4(), uuidv4()];
    await query(`INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start) VALUES ($1,$2,$3,'Mensual','monthly','MX',$4)`,
      [schedule, f.tenantId, f.entityId, on(9, 1)]);
    await query(`INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year) VALUES ($1,$2,$3,$4,$5,$5,2026)`,
      [period, f.tenantId, schedule, on(9, 1), on(9, 28)]);
    await query(`INSERT INTO pay_runs (id, tenant_id, pay_period_id, status, tax_year_used) VALUES ($1,$2,$3,'approved',2026)`, [run, f.tenantId, period]);
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, country_code, rfc, currency_code)
       VALUES ($1,$2,$3,'E-1','Persona','Sintética','2024-01-01','MX','XOJI740919U48','MXN')`, [employee, f.tenantId, f.entityId]);
    await query(`INSERT INTO paychecks (tenant_id, pay_run_id, employee_id, gross_earnings, net_pay, cfdi_uuid, cfdi_status) VALUES ($1,$2,$3,8450.50,8450.50,$4,'stamped')`,
      [f.tenantId, run, employee, receipt]);
    const paid = await createJournalEntry(f.entityId, on(9, 28), JournalEntryType.STANDARD, 'Pago de nómina', [
      { account_id: f.cuentas['2140'], debit_amount: '8450.50', credit_amount: null, description: 'Neto' },
      { account_id: f.roles['banco'], debit_amount: null, credit_amount: '8450.50', description: 'Banco' },
    ], f.userId, { autoPost: true, sourceType: 'pay_run_payment', sourceId: run });
    const r = await month(9);
    expect(r.uuids(paid.entry_number)).toEqual([receipt]);
    expect(r.lines(paid.entry_number).map((l) => l.uuids)).toEqual([[receipt], [receipt]]);
  }, 90_000);
});
