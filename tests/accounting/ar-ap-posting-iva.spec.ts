import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../src/services/accounting/posting.js', () => ({
  createJournalEntry: vi.fn(async () => ({ id: 'je-1' })),
}));

import type pg from 'pg';
import {
  postInvoiceEntry,
  postBillEntry,
  postCustomerPaymentEntry,
  postVendorPaymentEntry,
} from '../../src/services/accounting/ar-ap-posting.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { logger } from '../../src/utils/logger.js';
import type { Invoice, InvoiceLine, Bill, BillLine } from '../../src/types/index.js';
import type { ContextoCambiario } from '../../src/services/accounting/moneda-origen.js';

const mockCreate = createJournalEntry as unknown as Mock;
const mockWarn = logger.warn as unknown as Mock;

const ENTITY = 'e0000000-0000-0000-0000-000000000001';
const USER = 'u0000000-0000-0000-0000-000000000001';

/**
 * A pg client that answers by SQL shape. Account roles are echoed back as
 * `acct:<role>`, so an assertion on an account_id is an assertion on the
 * ROLE the engine chose — which is the whole point of these tests.
 */
interface FakeState {
  country: string;
  standard: string;
  /** metodo_pago the ingested CFDI reports, by invoice cfdi_uuid or bill id. */
  cfdiMetodo: Record<string, string | null>;
  /** Rows the allocation/application query returns. */
  applied: Array<Record<string, unknown>>;
  /**
   * IVA still sitting in the pending account per document. A document posted
   * BEFORE cash-basis IVA existed parked nothing, and the release must
   * therefore move nothing for it — so this defaults to "fully parked" for
   * the documents these tests post, and is set to '0' to model history.
   */
  parked?: Record<string, string>;
  /** Roles que la entidad NO tiene mapeados: el motor debe plantarse. */
  rolesFaltantes?: string[];
  /** gl_account_id que devuelve bank_accounts para la cuenta vinculada. */
  bankGl?: string | null;
  /** The currency of the linked bank account (bank_accounts.currency_code). */
  bankCurrency?: string;
  /** Decision review #1506 · what the `banco` role account declares: undefined reads no row. */
  bankRoleDeclares?: { code: string; currency: string | null };
  /** rowCount of the guarded UPDATEs of a collection (1 by default). */
  updateRows?: number;
  /** Live allocations of the collection still waiting for their released IVA. */
  unreleased?: string[];
  /** MNE-001-955 part 2 · what the invoice's posted credit notes took, per role (`notesTakenFromInvoice`). */
  notes?: Record<string, { total: string; functional: string; foreign: string }>;
  /** The cxc debit the invoice was born with (`queryInvoiceEntryNetOnAccount`). */
  born?: string;
}

let state: FakeState;
let sqlLog: string[];

function fakeClient(): pg.PoolClient {
  const query = async (text: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number }> => {
    const sql = String(text).replace(/\s+/g, ' ');
    sqlLog.push(sql);

    // The collection's two guarded UPDATEs (invariant 3) find their one row.
    if (/^UPDATE (customer_payments|payment_allocations|payment_applications SET ieps_reclass_amount)/.test(sql.trim())) return { rows: [], rowCount: state.updateRows ?? 1 };
    if (sql.includes('WITH notes AS')) {
      const taken = state.notes?.[String((params ?? [])[2])];
      return { rows: taken ? [taken] : [] };
    }
    if (sql.includes('AS born')) return { rows: [{ born: state.born ?? null }] };
    if (sql.includes('FROM legal_entities')) {
      // The functional currency too: a document is posted at its minor unit (MNE-001-862).
      return { rows: [{ incorporation_country: state.country, accounting_standard: state.standard, functional_currency: 'MXN' }] };
    }
    if (sql.includes('FROM xml_documents WHERE lower(cfdi_uuid)')) {
      const uuid = String((params ?? [])[0]);
      const metodo = state.cfdiMetodo[uuid];
      return { rows: metodo === undefined ? [] : [{ metodo_pago: metodo }] };
    }
    if (sql.includes('FROM pre_registrations')) {
      const billId = String((params ?? [])[0]);
      const metodo = state.cfdiMetodo[billId];
      return { rows: metodo === undefined ? [] : [{ metodo_pago: metodo }] };
    }
    // The release cap: how much this document actually parked. Checked BEFORE
    // the generic account_roles branch because the query joins that table.
    if (sql.includes('AS parked')) {
      const documentId = String((params ?? [])[2]);
      const override = state.parked?.[documentId];
      if (override !== undefined) return { rows: [{ parked: override }] };
      // Default: whatever the applied row says the document's whole IVA is,
      // i.e. the document was posted under cash-basis rules and parked it all.
      const row = state.applied.find((r) => r.document_id === documentId);
      return { rows: [{ parked: String(row?.tax_amount ?? '0') }] };
    }
    if (sql.includes('FROM account_roles')) {
      const roles = ((params ?? [])[1] ?? []) as string[];
      const faltantes = state.rolesFaltantes ?? [];
      return {
        rows: roles
          .filter((role) => !faltantes.includes(role))
          .map((role) => ({ role, account_id: `acct:${role}` })),
      };
    }
    if (sql.includes('FOR UPDATE OF pa')) return { rows: (state.unreleased ?? []).map((id) => ({ id })) };
    // MNE-001-597 · no application here takes an early-payment discount: the
    // rows that store the discount's VAT read as none. Checked BEFORE the
    // generic branch, whose rows have another shape.
    if (sql.includes('AS taken')) return { rows: [] };
    if (sql.includes('FROM payment_allocations pa') || sql.includes('FROM payment_applications pa')) {
      return { rows: state.applied };
    }
    if (sql.includes('FROM bank_accounts')) {
      return { rows: state.bankGl === undefined ? [] : [{ account_name: 'BBVA', gl_account_id: state.bankGl, currency_code: state.bankCurrency ?? null }] };
    }
    if (sql.includes('TRIM(currency_code) AS currency FROM accounts')) {
      return { rows: state.bankRoleDeclares ? [state.bankRoleDeclares] : [] };
    }
    return { rows: [] };
  };
  return { query } as unknown as pg.PoolClient;
}

beforeEach(() => {
  mockCreate.mockClear();
  mockWarn.mockClear();
  sqlLog = [];
  state = { country: 'MX', standard: 'mx_nif', cfdiMetodo: {}, applied: [] };
});

/** The lines the engine handed to createJournalEntry. */
function lines(): Array<{ account_id: string; debit_amount: string | null; credit_amount: string | null; description: string }> {
  return mockCreate.mock.calls[0][4];
}
function entryDescription(): string {
  return mockCreate.mock.calls[0][3];
}
function lineFor(accountId: string) {
  return lines().find((l) => l.account_id === accountId);
}

const invoice = (over: Partial<Invoice> = {}): Invoice =>
  ({
    id: 'inv-1',
    entity_id: ENTITY,
    invoice_number: 'INV-001',
    subtotal: '1000.0000',
    tax_amount: '160.0000',
    total_amount: '1160.0000',
    invoice_date: new Date('2026-08-15'),
    journal_entry_id: null,
    cfdi_uuid: null,
    terms: null,
    memo: null,
    ...over,
  }) as unknown as Invoice;

const invoiceLines = (): InvoiceLine[] =>
  [{ line_number: 1, description: 'Servicio', line_amount: '1000.0000', revenue_account_id: 'acct:revenue' }] as unknown as InvoiceLine[];

const bill = (over: Partial<Bill> = {}): Bill =>
  ({
    id: 'bill-1',
    entity_id: ENTITY,
    bill_number: 'BILL-001',
    subtotal: '500.0000',
    tax_amount: '80.0000',
    total_amount: '580.0000',
    bill_date: new Date('2026-08-15'),
    journal_entry_id: null,
    terms: null,
    memo: null,
    ...over,
  }) as unknown as Bill;

const billLines = (): BillLine[] =>
  [{ line_number: 1, description: 'Gasto', line_amount: '500.0000', account_id: 'acct:expense' }] as unknown as BillLine[];

const payment = (over: Record<string, unknown> = {}) => ({
  id: 'pay-1',
  entity_id: ENTITY,
  payment_number: 'PMT-001',
  payment_amount: '1160.0000',
  payment_date: new Date('2026-09-10'),
  bank_account_id: null,
  journal_entry_id: null,
  ...over,
});

// ============================================================
// ISSUANCE — THE FOUR CASES
// ============================================================

describe('the four issuance cases land in the four accounts', () => {
  it('invoice PUE → CR iva_trasladado 160', async () => {
    state.cfdiMetodo = { 'UUID-1': 'PUE' };
    await postInvoiceEntry(fakeClient(), invoice({ cfdi_uuid: 'UUID-1' }), invoiceLines(), USER);

    const iva = lineFor('acct:iva_trasladado');
    expect(iva).toBeDefined();
    expect(iva!.credit_amount).toBe('160.0000');
    expect(iva!.debit_amount).toBeNull();
    expect(iva!.description).toMatch(/IVA PUE - Invoice INV-001/);
    expect(lineFor('acct:iva_trasladado_no_cobrado')).toBeUndefined();
  });

  it('invoice PPD → CR iva_trasladado_no_cobrado 160, nothing in iva_trasladado', async () => {
    state.cfdiMetodo = { 'UUID-2': 'PPD' };
    await postInvoiceEntry(fakeClient(), invoice({ cfdi_uuid: 'UUID-2' }), invoiceLines(), USER);

    const iva = lineFor('acct:iva_trasladado_no_cobrado');
    expect(iva).toBeDefined();
    expect(iva!.credit_amount).toBe('160.0000');
    expect(iva!.description).toMatch(/IVA PPD - Invoice INV-001 · IVA not yet due/);
    expect(lineFor('acct:iva_trasladado')).toBeUndefined();
  });

  // MNE-001-492: PUE is the issuer's label, not proof of payment; the VAT waits for the payment.
  it('bill PUE → DR iva_pendiente_acreditar 80, nothing creditable yet', async () => {
    state.cfdiMetodo = { 'bill-1': 'PUE' };
    await postBillEntry(fakeClient(), bill(), billLines(), USER);

    const iva = lineFor('acct:iva_pendiente_acreditar');
    expect(iva).toBeDefined();
    expect(iva!.debit_amount).toBe('80.0000');
    expect(iva!.credit_amount).toBeNull();
    expect(iva!.description).toMatch(/IVA PUE - Bill BILL-001 · IVA not yet creditable — moves to IVA acreditable on payment/);
    expect(lineFor('acct:iva_acreditable')).toBeUndefined();
  });

  it('bill PPD → DR iva_pendiente_acreditar 80, nothing creditable yet', async () => {
    state.cfdiMetodo = { 'bill-1': 'PPD' };
    await postBillEntry(fakeClient(), bill(), billLines(), USER);

    const iva = lineFor('acct:iva_pendiente_acreditar');
    expect(iva).toBeDefined();
    expect(iva!.debit_amount).toBe('80.0000');
    expect(iva!.description).toMatch(/IVA PPD - Bill BILL-001 · IVA not yet creditable/);
    expect(lineFor('acct:iva_acreditable')).toBeUndefined();
  });

  it('the entry still balances in every case', async () => {
    state.cfdiMetodo = { 'UUID-3': 'PPD' };
    await postInvoiceEntry(fakeClient(), invoice({ cfdi_uuid: 'UUID-3' }), invoiceLines(), USER);

    const debits = lines().reduce((s, l) => s + Number(l.debit_amount ?? 0), 0);
    const credits = lines().reduce((s, l) => s + Number(l.credit_amount ?? 0), 0);
    expect(debits).toBeCloseTo(credits, 4);
  });
});

// ============================================================
// NO METODO DE PAGO — THE CONSERVATIVE DEFAULT
// ============================================================

describe('a document with no MetodoPago', () => {
  it('treats an invoice as PUE, says so in the entry, and logs it', async () => {
    await postInvoiceEntry(fakeClient(), invoice(), invoiceLines(), USER);

    expect(lineFor('acct:iva_trasladado')!.credit_amount).toBe('160.0000');
    expect(lineFor('acct:iva_trasladado')!.description).toMatch(/IVA PUE \(assumed\)/);
    expect(entryDescription()).toBe('Invoice INV-001 · MetodoPago missing: PUE assumed');
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn.mock.calls[0][1]).toMatchObject({ document: 'invoice', metodo_pago_assumed: 'PUE' });
  });

  it('treats a bill as PPD, so an unpaid invoice can never inflate the crediting', async () => {
    await postBillEntry(fakeClient(), bill(), billLines(), USER);

    expect(lineFor('acct:iva_pendiente_acreditar')!.debit_amount).toBe('80.0000');
    expect(lineFor('acct:iva_acreditable')).toBeUndefined();
    expect(entryDescription()).toBe('Bill BILL-001 · MetodoPago missing: PPD assumed');
    expect(mockWarn.mock.calls[0][1]).toMatchObject({ document: 'bill', metodo_pago_assumed: 'PPD' });
  });

  it('reads an explicit code out of the terms rather than assuming', async () => {
    await postBillEntry(fakeClient(), bill({ terms: 'PUE - pagado al contado' }), billLines(), USER);

    expect(lineFor('acct:iva_pendiente_acreditar')!.description).toMatch(/^IVA PUE - Bill/);
    expect(entryDescription()).toBe('Bill BILL-001');
    expect(mockWarn).not.toHaveBeenCalled();
  });
});

// ============================================================
// NON-MEXICAN ENTITIES ARE UNTOUCHED
// ============================================================

describe('a US entity', () => {
  beforeEach(() => {
    state.country = 'US';
    state.standard = 'us_gaap';
  });

  it('keeps posting an invoice tax exactly where it always did', async () => {
    await postInvoiceEntry(fakeClient(), invoice(), invoiceLines(), USER);

    expect(lineFor('acct:iva_trasladado')!.credit_amount).toBe('160.0000');
    expect(lineFor('acct:iva_trasladado')!.description).toBe('Tax - Invoice INV-001');
    expect(entryDescription()).toBe('Invoice INV-001');
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('puts a bill tax into the cost of its line, never on a VAT role (MNE-001-988)', async () => {
    await postBillEntry(fakeClient(), bill(), billLines(), USER);

    expect(lineFor('acct:expense')!.debit_amount).toBe('580.0000');
    expect(lineFor('acct:iva_acreditable')).toBeUndefined();
    expect(lineFor('acct:iva_pendiente_acreditar')).toBeUndefined();
    expect(sqlLog.some((s) => s.includes('FROM xml_documents'))).toBe(false);
  });
});

// ============================================================
// MNE-001-862 part 2f · A DOCUMENT IS POSTED AT ITS MINOR UNIT
// ============================================================

describe('a document in the functional currency posts cents', () => {
  it('an invoice or a bill whose tax or total is finer than a cent is refused by key, and nothing is posted', async () => {
    // 10.01 at 16 % kept at four decimals: a tax of 1.6016 and a total of 11.6116
    const finer = { subtotal: '10.0100', tax_amount: '1.6016', total_amount: '11.6116' };
    await expect(postInvoiceEntry(fakeClient(), invoice(finer), invoiceLines(), USER)).rejects.toMatchObject({
      code: 'DOCUMENT_FINER_THAN_MINOR_UNIT',
      message: expect.stringMatching(/^INV-001 states 1\.6016, finer than the minor unit of MXN \(2 decimals\)/) as string,
    });
    await expect(postBillEntry(fakeClient(), bill({ ...finer, tax_amount: '1.6000' }), billLines(), USER)).rejects.toMatchObject({
      code: 'DOCUMENT_FINER_THAN_MINOR_UNIT',
      message: expect.stringMatching(/^BILL-001 states 11\.6116/) as string,
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('bill lines of 3.125 and 6.375 against 9.50 post 3.13 and 6.37, and the payable is the total', async () => {
    // 3.13 + 6.38 = 9.51: the cent the rounding added comes off the largest line. 9.50 + 1.01 = 10.51.
    const lines = [
      { line_number: 1, description: 'A', line_amount: '3.1250', account_id: 'acct:a' },
      { line_number: 2, description: 'B', line_amount: '6.3750', account_id: 'acct:b' },
    ] as unknown as BillLine[];
    await postBillEntry(fakeClient(), bill({ subtotal: '9.5000', tax_amount: '1.0100', total_amount: '10.5100' }), lines, USER);
    expect([lineFor('acct:cxp')!.credit_amount, lineFor('acct:a')!.debit_amount, lineFor('acct:b')!.debit_amount]).toEqual(['10.5100', '3.1300', '6.3700']);
  });
});

// ============================================================
// THE PAYMENT RELEASES THE IVA
// ============================================================

const appliedInvoice = (over: Record<string, unknown> = {}) => ({
  document_id: 'inv-1',
  document_number: 'INV-001',
  tax_amount: '160.0000',
  total_amount: '1160.0000',
  applied_now: '1160.0000',
  applied_total: '1160.0000',
  terms: null,
  memo: null,
  cfdi_uuid: 'UUID-PPD',
  ...over,
});

const appliedBill = (over: Record<string, unknown> = {}) => ({
  document_id: 'bill-1',
  document_number: 'BILL-001',
  tax_amount: '80.0000',
  total_amount: '580.0000',
  applied_now: '580.0000',
  applied_total: '580.0000',
  terms: null,
  memo: null,
  ...over,
});

describe('customer payment applied to a PPD invoice', () => {
  it('moves the collected IVA out of 2125 and into IVA trasladado', async () => {
    state.cfdiMetodo = { 'UUID-PPD': 'PPD' };
    state.applied = [appliedInvoice()];

    await postCustomerPaymentEntry(fakeClient(), payment(), USER);

    expect(lineFor('acct:iva_trasladado_no_cobrado')).toMatchObject({
      debit_amount: '160.0000',
      credit_amount: null,
    });
    expect(lineFor('acct:iva_trasladado')).toMatchObject({
      debit_amount: null,
      credit_amount: '160.0000',
    });
    expect(entryDescription()).toBe('Customer payment PMT-001 · IVA caused on collection: INV-001');
  });

  it('leaves the entry balanced: cash and tax are one event', async () => {
    state.cfdiMetodo = { 'UUID-PPD': 'PPD' };
    state.applied = [appliedInvoice()];

    await postCustomerPaymentEntry(fakeClient(), payment(), USER);

    const debits = lines().reduce((s, l) => s + Number(l.debit_amount ?? 0), 0);
    const credits = lines().reduce((s, l) => s + Number(l.credit_amount ?? 0), 0);
    expect(debits).toBeCloseTo(1320, 4); // 1160 bank + 160 IVA released
    expect(debits).toBeCloseTo(credits, 4);
  });

  it('releases only the collected share on a partial collection', async () => {
    state.cfdiMetodo = { 'UUID-PPD': 'PPD' };
    state.applied = [appliedInvoice({ applied_now: '580.0000', applied_total: '580.0000' })];

    await postCustomerPaymentEntry(fakeClient(), payment({ payment_amount: '580.0000' }), USER);

    expect(lineFor('acct:iva_trasladado_no_cobrado')!.debit_amount).toBe('80.0000');
    expect(lineFor('acct:iva_trasladado')!.credit_amount).toBe('80.0000');
  });

  it('releases the exact remainder on the closing collection', async () => {
    state.cfdiMetodo = { 'UUID-PPD': 'PPD' };
    // 333.33 was collected before and released 160 × 333.33 / 1,160 = 45.98 (MNE-001-862: cents); this payment settles the rest.
    state.applied = [appliedInvoice({ applied_now: '826.6700', applied_total: '1160.0000' })];

    await postCustomerPaymentEntry(fakeClient(), payment({ payment_amount: '826.6700' }), USER);

    expect(lineFor('acct:iva_trasladado_no_cobrado')!.debit_amount).toBe('114.0200');
  });

  it('fails loudly when no live allocation is there to record the IVA it released (invariant 3)', async () => {
    state.cfdiMetodo = { 'UUID-PPD': 'PPD' };
    state.applied = [appliedInvoice()];
    state.updateRows = 0;

    await expect(postCustomerPaymentEntry(fakeClient(), payment(), USER)).rejects.toThrow(/no live allocation/);
    const update = sqlLog.find((q) => q.startsWith('UPDATE payment_allocations'));
    expect(update).toMatch(/cp\.entity_id = \$4/);
    expect(update).toMatch(/iva_reclass_amount IS NULL/);
  });

  // MNE-001-459: what released nothing stores 0, so NULL keeps meaning "never stored".
  it('stores 0 on the live allocations that released nothing, and is loud when one is missed (invariant 3)', async () => {
    state.cfdiMetodo = { 'UUID-PPD': 'PUE' };
    state.applied = [appliedInvoice()];
    state.unreleased = ['alloc-1'];

    await postCustomerPaymentEntry(fakeClient(), payment(), USER);
    const zero = sqlLog.find((q) => q.includes('SET iva_reclass_amount = 0'));
    expect(zero).toMatch(/cp\.entity_id = \$2/);
    expect(zero).toMatch(/pa\.unapplied_at IS NULL AND pa\.iva_reclass_amount IS NULL/);

    state.updateRows = 0;
    await expect(postCustomerPaymentEntry(fakeClient(), payment(), USER)).rejects.toThrow(/1 live allocations released no IVA and 0 recorded it/);
  });

  // MNE-001-491 keeps the method test on the issued side: even with its IVA
  // sitting in 2125 (#668), an invoice read as PUE releases nothing.
  it('moves nothing for a PUE invoice: its IVA was already due', async () => {
    state.cfdiMetodo = { 'UUID-PPD': 'PUE' };
    state.applied = [appliedInvoice()];
    state.parked = { 'inv-1': '160.0000' };

    await postCustomerPaymentEntry(fakeClient(), payment(), USER);

    expect(lines()).toHaveLength(2);
    expect(entryDescription()).toBe('Customer payment PMT-001');
  });

  it('moves nothing when the payment applies to no document at all', async () => {
    await postCustomerPaymentEntry(fakeClient(), payment(), USER);
    expect(lines()).toHaveLength(2);
  });
});

describe('vendor payment applied to a PPD bill', () => {
  it('makes the paid IVA creditable — LIVA art. 5: on payment, not on receipt', async () => {
    state.cfdiMetodo = { 'bill-1': 'PPD' };
    state.applied = [appliedBill()];

    await postVendorPaymentEntry(fakeClient(), payment({ payment_number: 'VPMT-001', payment_amount: '580.0000' }), USER);

    expect(lineFor('acct:iva_acreditable')).toMatchObject({
      debit_amount: '80.0000',
      credit_amount: null,
    });
    expect(lineFor('acct:iva_pendiente_acreditar')).toMatchObject({
      debit_amount: null,
      credit_amount: '80.0000',
    });
    expect(entryDescription()).toBe('Vendor payment VPMT-001 · IVA creditable on payment: BILL-001');
  });

  it('moves nothing for a PUE bill that parked nothing: its IVA went to the creditable account', async () => {
    state.cfdiMetodo = { 'bill-1': 'PUE' };
    state.applied = [appliedBill()];
    state.parked = { 'bill-1': '0' };

    await postVendorPaymentEntry(fakeClient(), payment({ payment_amount: '580.0000' }), USER);
    expect(lines()).toHaveLength(2);
  });

  // MNE-001-491: where the IVA sits decides the release, not the method.
  it('releases the parked IVA of a PUE bill on payment', async () => {
    state.cfdiMetodo = { 'bill-1': 'PUE' };
    state.applied = [appliedBill()];
    state.parked = { 'bill-1': '80.0000' };

    await postVendorPaymentEntry(fakeClient(), payment({ payment_amount: '580.0000' }), USER);
    expect(lineFor('acct:iva_acreditable')).toMatchObject({ debit_amount: '80.0000', credit_amount: null });
    expect(lineFor('acct:iva_pendiente_acreditar')).toMatchObject({ debit_amount: null, credit_amount: '80.0000' });
  });

  it('does not touch the IVA of a US entity even when a bill was applied', async () => {
    state.country = 'US';
    state.standard = 'us_gaap';
    state.applied = [appliedBill()];

    await postVendorPaymentEntry(fakeClient(), payment({ payment_amount: '580.0000' }), USER);
    expect(lines()).toHaveLength(2);
  });
});

// ============================================================
// Composing with history. Every bill posted before cash-basis IVA existed
// sent its tax straight to 1130 and parked nothing. A payment applying such
// a bill must move NO IVA: crediting 1130 again would credit tax that was
// never deferred, and drive 1135 negative — the tell that the monthly
// return is wrong.
// ============================================================

describe('a document posted before the cutover releases nothing', () => {
  it('moves no IVA for a bill whose tax never reached the pending account', async () => {
    state.country = 'MX';
    state.applied = [
      {
        document_id: 'bill-old', document_number: 'B-OLD',
        tax_amount: '160.0000', total_amount: '1160.0000',
        applied_now: '1160.0000', applied_total: '1160.0000',
        terms: null, memo: null,
      },
    ];
    // The ledger says nothing is parked for it: it predates the change.
    state.parked = { 'bill-old': '0' };

    await postVendorPaymentEntry(fakeClient(), payment({ payment_number: 'VPMT-OLD', payment_amount: '1160.0000' }), USER);

    expect(lineFor('acct:iva_acreditable')).toBeUndefined();
    expect(lineFor('acct:iva_pendiente_acreditar')).toBeUndefined();
    // Cash and the payable still post: only the IVA leg is absent.
    expect(lines().length).toBe(2);
  });

  it('still releases for a bill that DID park, in the same shape as before', async () => {
    state.country = 'MX';
    state.applied = [
      {
        document_id: 'bill-new', document_number: 'B-NEW',
        tax_amount: '160.0000', total_amount: '1160.0000',
        applied_now: '1160.0000', applied_total: '1160.0000',
        terms: 'PPD', memo: null,
      },
    ];
    state.parked = { 'bill-new': '160.0000' };

    await postVendorPaymentEntry(fakeClient(), payment({ payment_number: 'VPMT-NEW', payment_amount: '1160.0000' }), USER);

    expect(lineFor('acct:iva_acreditable')).toMatchObject({ debit_amount: '160.0000', credit_amount: null });
    expect(lineFor('acct:iva_pendiente_acreditar')).toMatchObject({ debit_amount: null, credit_amount: '160.0000' });
  });

  it('caps a release at what is left when a prior payment already took some', async () => {
    state.country = 'MX';
    state.applied = [
      {
        document_id: 'bill-part', document_number: 'B-PART',
        tax_amount: '160.0000', total_amount: '1160.0000',
        applied_now: '1160.0000', applied_total: '1160.0000',
        terms: 'PPD', memo: null,
      },
    ];
    // 100 of the 160 was released by an earlier payment.
    state.parked = { 'bill-part': '60.0000' };

    await postVendorPaymentEntry(fakeClient(), payment({ payment_number: 'VPMT-PART', payment_amount: '1160.0000' }), USER);

    expect(lineFor('acct:iva_acreditable')).toMatchObject({ debit_amount: '60.0000' });
  });
});

// ============================================================
// DE DÓNDE SALE LA CUENTA DE BANCO
// ============================================================

describe('la cuenta de banco del cobro', () => {
  it('la fija la cuenta bancaria vinculada, no el rol `banco`', async () => {
    // Una entidad con varias cuentas de banco no puede mandarlas todas al
    // mismo mayor: si el cobro trae cuenta bancaria, manda su gl_account_id.
    state.bankGl = 'acct:bbva-mx';

    await postCustomerPaymentEntry(fakeClient(), payment({ bank_account_id: 'bank-1' }), USER);

    expect(lineFor('acct:bbva-mx')).toMatchObject({ debit_amount: '1160.0000', credit_amount: null });
    expect(lineFor('acct:banco')).toBeUndefined();
  });

  it('a named account with no ledger account is refused, never sent to the `banco` role (MNE-001-1332)', async () => {
    state.bankGl = null;

    await expect(postCustomerPaymentEntry(fakeClient(), payment({ bank_account_id: 'bank-1' }), USER))
      .rejects.toMatchObject({ messageKey: { key: 'error.VALIDATION_ERROR.payment.own_account_without_ledger' } });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('sin rol `banco` mapeado se planta con MISSING_ROLE_ACCOUNT en vez de asentar contra nada', async () => {
    state.rolesFaltantes = ['banco'];

    await expect(postCustomerPaymentEntry(fakeClient(), payment(), USER))
      .rejects.toMatchObject({ code: 'MISSING_ROLE_ACCOUNT' });
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

// ============================================================
// LAS DOS PUERTAS QUE TODO POSTEO CRUZA ANTES DE ASENTAR
// ============================================================

describe('idempotencia y monto cero', () => {
  // Reposteos: el cobrador y el conciliador reprocesan documentos, y un
  // documento con asiento ya emitido no puede generar el segundo.
  it('un documento YA asentado no vuelve a asentarse', async () => {
    await expect(postInvoiceEntry(fakeClient(), invoice({ journal_entry_id: 'je-9' } as Partial<Invoice>), invoiceLines(), USER)).resolves.toBeNull();
    await expect(postBillEntry(fakeClient(), bill({ journal_entry_id: 'je-9' } as Partial<Bill>), billLines(), USER)).resolves.toBeNull();
    await expect(postCustomerPaymentEntry(fakeClient(), payment({ journal_entry_id: 'je-9' }), USER)).resolves.toBeNull();
    await expect(postVendorPaymentEntry(fakeClient(), payment({ journal_entry_id: 'je-9' }), USER)).resolves.toBeNull();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  // Un asiento de importe cero no dice nada y ensucia el mayor.
  it('un documento de importe cero no produce asiento', async () => {
    await expect(postInvoiceEntry(fakeClient(), invoice({ total_amount: '0.0000' }), invoiceLines(), USER)).resolves.toBeNull();
    await expect(postBillEntry(fakeClient(), bill({ total_amount: '0.0000' }), billLines(), USER)).resolves.toBeNull();
    await expect(postCustomerPaymentEntry(fakeClient(), payment({ payment_amount: '0.0000' }), USER)).resolves.toBeNull();
    await expect(postVendorPaymentEntry(fakeClient(), payment({ payment_amount: '0.0000' }), USER)).resolves.toBeNull();
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

// ============================================================
// FOREIGN CURRENCY: THE IVA IS CAUSED AT THE PAYMENT DAY'S RATE
//
// Review of #500. The parked IVA leaves 2125/1135 at the document's rate,
// the one it was parked at; the IVA that becomes due (2120/1130) is the tax
// figure, which LIVA arts. 1-B, 5-III and 11 cause when the money moves and
// art. 20 CFF converts at that day's rate. The gap is realised difference.
// ============================================================

/** Decision review #1506 · a foreign payment names a bank account kept in its currency, here on the banco role's ledger account. */
const throughUsdBank = () => {
  state.bankGl = 'acct:banco';
  state.bankCurrency = 'USD';
};
const usdPayment = (over: Record<string, unknown> = {}) => payment({ bank_account_id: 'bank-usd', ...over });

describe('a foreign-currency payment converts the caused IVA at the payment rate', () => {
  beforeEach(throughUsdBank);
  const fxOf = (documentId: string, applied: string): ContextoCambiario => ({
    moneda: 'USD',
    monedaFuncional: 'MXN',
    tasaPago: '18.0000000000',
    fuenteTasa: 'dof',
    aplicaciones: [
      { billId: documentId, numero: documentId, aplicado: applied, descuento: '0', tasaHistorica: '17.5000000000' },
    ],
  });
  const withOrigin = (accountId: string) =>
    lines().find((l) => l.account_id === accountId) as
      | { debit_amount: string | null; credit_amount: string | null; foreign_debit?: string; foreign_credit?: string; exchange_rate?: string }
      | undefined;

  it('collecting 580 of a PPD invoice at 18.00 moves 1 400 out of 2125 and 1 440 into 2120', async () => {
    state.cfdiMetodo = { 'UUID-PPD': 'PPD' };
    state.applied = [appliedInvoice({ applied_now: '580.0000', applied_total: '580.0000' })];
    state.parked = { 'inv-1': '2800.0000' }; // 160 USD parked at 17.50

    const entry = await postCustomerPaymentEntry(
      fakeClient(),
      usdPayment({ payment_amount: '580.0000' }),
      USER,
      fxOf('inv-1', '580.00')
    );

    expect(withOrigin('acct:iva_trasladado_no_cobrado')).toMatchObject({
      debit_amount: '1400.0000', foreign_debit: '80.0000', exchange_rate: '17.5000000000',
    });
    expect(withOrigin('acct:iva_trasladado')).toMatchObject({
      credit_amount: '1440.0000', foreign_credit: '80.0000', exchange_rate: '18.0000000000',
    });
    // 10 440 in, 10 150 of receivable out, and 40 more IVA owed than parked.
    expect(lineFor('acct:utilidad_cambiaria')!.credit_amount).toBe('250.0000');
    expect(entry?.realisedFx).toEqual({ tipo: 'utilidad', montoFuncional: '250.0000' });
  });

  it('when the parked cap trims the release, the due side mirrors it instead of inventing a tax figure', async () => {
    state.cfdiMetodo = { 'UUID-PPD': 'PPD' };
    state.applied = [appliedInvoice({ applied_now: '580.0000', applied_total: '580.0000' })];
    state.parked = { 'inv-1': '1000.0000' };

    await postCustomerPaymentEntry(fakeClient(), usdPayment({ payment_amount: '580.0000' }), USER, fxOf('inv-1', '580.00'));

    expect(lineFor('acct:iva_trasladado_no_cobrado')!.debit_amount).toBe('1000.0000');
    expect(withOrigin('acct:iva_trasladado')).toMatchObject({ credit_amount: '1000.0000' });
    expect(withOrigin('acct:iva_trasladado')?.foreign_credit).toBeUndefined();
  });

  it('paying 580 of a PPD bill at 18.00 releases 1 400 from 1135 and makes 1 440 creditable', async () => {
    state.cfdiMetodo = { 'bill-1': 'PPD' };
    state.applied = [appliedBill({ tax_amount: '80.0000', total_amount: '580.0000' })];
    state.parked = { 'bill-1': '1400.0000' };

    const entry = await postVendorPaymentEntry(
      fakeClient(),
      usdPayment({ payment_amount: '580.0000' }),
      USER,
      fxOf('bill-1', '580.00')
    );

    expect(withOrigin('acct:iva_pendiente_acreditar')).toMatchObject({ credit_amount: '1400.0000' });
    expect(withOrigin('acct:iva_acreditable')).toMatchObject({
      debit_amount: '1440.0000', foreign_debit: '80.0000', exchange_rate: '18.0000000000',
    });
    // 580 × 0.50 = 290 of loss on the cash, less the 40 of extra creditable IVA.
    expect(lineFor('acct:perdida_cambiaria')!.debit_amount).toBe('250.0000');
    expect(entry?.realisedFx).toEqual({ tipo: 'perdida', montoFuncional: '250.0000' });
  });
});

// ============================================================
// Decision review #1506 · A FOREIGN PAYMENT THAT NAMES NO BANK ACCOUNT lands on
// the `banco` role account only when that account declares its currency
// (NIF B-15: only items held in a foreign currency are revalued).
// ============================================================

describe('a foreign payment that names no bank account', () => {
  const fx: ContextoCambiario = {
    moneda: 'USD', monedaFuncional: 'MXN', tasaPago: '18.0000000000', fuenteTasa: 'dof',
    aplicaciones: [{ billId: 'inv-1', numero: 'INV-001', aplicado: '1000.00', descuento: '0', tasaHistorica: '18.0000000000' }],
  };
  const receipt = () => payment({ payment_amount: '1000.0000' });

  it('is refused naming the role account by its id when no row says what it declares, and posts nothing', async () => {
    await expect(postCustomerPaymentEntry(fakeClient(), receipt(), USER, fx)).rejects.toMatchObject({
      code: 'FX_BANK_CURRENCY_MISMATCH',
      messageKey: {
        key: 'error.FX_BANK_CURRENCY_MISMATCH.no_bank_account',
        params: { payment: 'PMT-001', currency: 'USD', account: 'acct:banco', declared: 'none' },
      },
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('is refused when the role account is kept in pesos, on either side', async () => {
    state.bankRoleDeclares = { code: '1020', currency: 'MXN' };
    const refusal = { messageKey: { params: { account: '1020', declared: 'MXN' } } };
    await expect(postCustomerPaymentEntry(fakeClient(), receipt(), USER, fx)).rejects.toMatchObject(refusal);
    await expect(postVendorPaymentEntry(fakeClient(), receipt(), USER, fx)).rejects.toMatchObject(refusal);
    state.bankRoleDeclares = { code: '1020', currency: null };
    await expect(postCustomerPaymentEntry(fakeClient(), receipt(), USER, fx)).rejects.toMatchObject({
      messageKey: { params: { account: '1020', declared: 'none' } },
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('posts on the role account when it declares the payment\'s currency', async () => {
    state.bankRoleDeclares = { code: '1020', currency: 'USD' };
    await postCustomerPaymentEntry(fakeClient(), receipt(), USER, fx);
    expect(lineFor('acct:banco')!.debit_amount).toBe('18000.0000');
  });
});

// ============================================================
// MNE-001-955 part 2 · THE COLLECTION THAT, WITH THE CREDIT NOTES, SETTLES A
// FOREIGN INVOICE TAKES WHAT 1120 AND 2125 STILL HOLD OF IT.
//
// The figures of cases (b) and (d) of mne-001-955-fx-credit-note.int.spec.ts.
// ============================================================

describe('a foreign collection that settles an invoice after its credit notes', () => {
  beforeEach(throughUsdBank);
  const fxOf = (applied: string, rate: string, prior: string, total: string): ContextoCambiario => ({
    moneda: 'USD',
    monedaFuncional: 'MXN',
    tasaPago: '18.3000000000',
    fuenteTasa: 'dof',
    aplicaciones: [
      { billId: 'inv-1', numero: 'INV-001', aplicado: applied, descuento: '0', tasaHistorica: rate, priorApplied: prior, documentTotal: total },
    ],
  });
  const all = () => lines() as Array<{ account_id: string; debit_amount: string | null; credit_amount: string | null; foreign_debit?: string; foreign_credit?: string }>;

  it('(d) PPD 33.33 + 5.33 at 17.4567, a note of 11.11 + 1.78, 1.12 collected: 24.65 releases the 59.27 left, 59.28 in dollars and CR 0.01', async () => {
    // 2125: 93.04 parked − 31.07 (the note) − q(0.1544 × 17.4567) = 2.70 → 59.27 left; USD 5.33 − 1.78 − 0.1544 = 3.3956,
    // and q(3.3956 × 17.4567) = 59.28. 1120: 674.88 − 225.02 − q(1.12 × 17.4567) = 19.55 → 430.31 = q(24.65 × 17.4567).
    state.cfdiMetodo = { 'UUID-PPD': 'PPD' };
    state.applied = [appliedInvoice({ tax_amount: '5.3300', total_amount: '38.6600', applied_now: '24.6500', applied_total: '25.7700' })];
    state.parked = { 'inv-1': '93.0400' };
    state.notes = {
      iva_trasladado_no_cobrado: { total: '12.8900', functional: '31.0700', foreign: '1.7800' },
      cxc: { total: '12.8900', functional: '-225.0200', foreign: '-12.8900' },
    };
    state.born = '674.8800';

    await postCustomerPaymentEntry(fakeClient(), usdPayment({ payment_amount: '24.6500' }), USER, fxOf('24.65', '17.4567000000', '1.12', '38.66'));

    const pending = all().filter((l) => l.account_id === 'acct:iva_trasladado_no_cobrado');
    expect(pending.map((l) => [l.debit_amount, l.credit_amount, l.foreign_debit ?? null])).toEqual([
      ['59.2800', null, '3.3956'], [null, '0.0100', null],
    ]);
    expect(all().filter((l) => l.account_id === 'acct:cxc').map((l) => [l.credit_amount, l.foreign_credit ?? null]))
      .toEqual([['430.3100', '24.6500']]);
  });

  it('(b) PUE 116.00 at 17.4003, a note of 38.66, 40.00 collected: 37.34 credits 649.73 and gives back the cent 1120 does not hold', async () => {
    // 2,018.43 born − 672.70 (the note) − 696.01 = 649.72 still held; q(37.34 × 17.4003) = 649.73.
    state.applied = [];
    state.notes = { cxc: { total: '38.6600', functional: '-672.7000', foreign: '-38.6600' } };
    state.born = '2018.4300';

    await postCustomerPaymentEntry(fakeClient(), usdPayment({ payment_amount: '37.3400' }), USER, fxOf('37.34', '17.4003000000', '40.00', '116.00'));

    expect(all().filter((l) => l.account_id === 'acct:cxc').map((l) => [l.debit_amount, l.credit_amount, l.foreign_credit ?? null])).toEqual([
      [null, '649.7300', '37.3400'], ['0.0100', null, null],
    ]);
    // The bank's 683.32 less the 649.72 that left 1120 is the realized gain.
    expect(lineFor('acct:utilidad_cambiaria')!.credit_amount).toBe('33.6000');
  });
});
