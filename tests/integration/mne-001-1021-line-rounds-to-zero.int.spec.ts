import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice } from '../../src/services/ar/invoice-service.js';
import { approveBill, createBill } from '../../src/services/ap/bill-service.js';
import type { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1021 (#1066) · A DOCUMENT LINE THAT ROUNDS TO 0.00 IS REFUSED BY KEY, AGAINST POSTGRES.
//
// Since MNE-001-862 part 2f each line of a document is taken to the minor unit
// of its currency, half-up. A line of 0.004 pesos is 0.00 rounded, and no entry
// posts a line of 0.00 (`journal_entry_lines` checks > 0): the invoice was
// written and its issue failed on a constraint that named nothing. By hand:
//
//   invoice  100.00 + 0.004 at 16 %: 0.004 < 0.005 → 0.00, refused at creation
//   bill      99.996 + 0.004 = 100.00, IVA 16.00, total 116.00: at approval
//             100.00 and 0.00, the sum foots so no cent moves; refused
//
// Every party is synthetic.
// ============================================================

const KEY = 'error.VALIDATION_ERROR.document_line_rounds_to_zero';
const PARAMS = { amount: '0.004', currency: 'MXN', unit: '0.01', zero: '0.00' };

let f: Fixture;
let customerId: string;
let vendorId: string;

async function refusal(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    return e as AppError;
  }
  throw new Error('expected a refusal');
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1021 a line that rounds to nothing');
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-1021', 'Cliente Sintetico SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'V-1021', 'Proveedor Sintetico SA', 'MXN', $3)`,
    [vendorId, f.entityId, f.userId]
  );
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('an invoice with a line of 0.004 pesos', () => {
  const invoice = (price: string) =>
    createInvoice({
      entity_id: f.entityId, customer_id: customerId, invoice_date: '2026-03-02', due_date: '2026-03-02', currency_code: 'MXN',
      cfdi_metodo_pago: 'PUE',
      lines: [
        { revenue_account_id: f.roles.ingreso, quantity: '1', unit_price: '100.00', tax_rate: '16' },
        { revenue_account_id: f.roles.ingreso, quantity: '1', unit_price: price, tax_rate: '16' },
      ],
      created_by: f.userId,
    });

  it('is refused at creation by key, naming its amount, the unit and the 0.00 it rounds to', async () => {
    const e = await refusal(invoice('0.004'));
    expect(e.statusCode).toBe(422);
    expect(e.messageKey).toEqual({ key: KEY, params: PARAMS });
  });

  it('writes nothing: no invoice, and the next one still takes the first folio', async () => {
    const r = await query<{ n: string }>(`SELECT count(*)::text AS n FROM invoices WHERE entity_id = $1`, [f.entityId]);
    expect(r.rows[0].n).toBe('0');
    const next = await invoice('0.005');
    expect(next.invoice_number).toMatch(/-0*1$/);
    expect(next.total_amount).toBe('116.0100');
  });
});

describe('a bill of 99.996 + 0.004 pesos', () => {
  let billId: string;

  beforeAll(async () => {
    const draft = await createBill({
      entity_id: f.entityId, vendor_id: vendorId, created_by: f.userId, bill_date: '2026-03-02', due_date: '2026-03-02',
      currency_code: 'MXN', vendor_invoice_number: `F-${uuidv4().slice(0, 8)}`,
      lines: [
        { account_id: f.cuentas['6100'], unit_price: '99.996', tax_amount: '16.00' },
        { account_id: f.cuentas['6100'], unit_price: '0.004' },
      ],
    });
    billId = draft.id;
  }, 240_000);

  it('is refused at approval by key, naming the line that rounds to 0.00', async () => {
    const e = await refusal(approveBill(billId, f.userId, { entityId: f.entityId }));
    expect(e.messageKey).toEqual({ key: KEY, params: PARAMS });
  });

  it('stays a draft with no entry', async () => {
    const r = await query<{ status: string; je: string | null }>(
      `SELECT status, journal_entry_id::text AS je FROM bills WHERE id = $1 AND entity_id = $2`,
      [billId, f.entityId]
    );
    expect(r.rows[0]).toEqual({ status: 'draft', je: null });
  });
});
