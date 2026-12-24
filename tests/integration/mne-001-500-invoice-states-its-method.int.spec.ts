import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase, query } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-500 (#1391) · AN INVOICE HAS A PLACE FOR ITS PAYMENT METHOD
//
// c_MetodoPago has two values, PUE and PPD. The column takes those two or
// nothing, and nothing means the invoice did not say: no row is filled in.
// ============================================================

let mx: Fixture;
let customerId: string;

beforeAll(async () => {
  mx = await crearInquilino('MNE-001-500', { pais: 'MX' });
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, payment_terms, currency_code, created_by)
     VALUES ($1, $2, 'C-500', 'Cliente 500', 'Net 30', 'MXN', $3)`,
    [customerId, mx.entityId, mx.userId]
  );
});
afterAll(async () => { await closeDatabase(); });

async function insert(method?: string | null): Promise<string | null> {
  const id = uuidv4();
  const said = method !== undefined;
  const { rows } = await query<{ cfdi_metodo_pago: string | null }>(
    `INSERT INTO invoices (id, entity_id, customer_id, invoice_number, invoice_date, due_date, subtotal, tax_amount,
       total_amount, amount_due, currency_code, created_by${said ? ', cfdi_metodo_pago' : ''})
     VALUES ($1, $2, $3, $4, '2026-07-20', '2026-09-03', 1000, 160, 1160, 1160, 'MXN', $5${said ? ', $6' : ''})
     RETURNING cfdi_metodo_pago`,
    [id, mx.entityId, customerId, `F-500-${id.slice(0, 8)}`, mx.userId, ...(said ? [method] : [])]
  );
  return rows[0].cfdi_metodo_pago;
}

describe('MNE-001-500 · invoices.cfdi_metodo_pago', () => {
  it('keeps PUE and PPD as they are stated', async () => {
    expect(await insert('PUE')).toBe('PUE');
    expect(await insert('PPD')).toBe('PPD');
  });

  it('is null on an invoice that did not say, and nothing fills it in', async () => {
    expect(await insert()).toBeNull();
    const { rows } = await query<{ nullable: string; fallback: string | null }>(
      `SELECT is_nullable AS nullable, column_default AS fallback FROM information_schema.columns
        WHERE table_name = 'invoices' AND column_name = 'cfdi_metodo_pago'`
    );
    expect(rows).toEqual([{ nullable: 'YES', fallback: null }]);
  });

  it.each(['pue', 'PIP', '99', ''])('refuses %j, which is not in c_MetodoPago', async (value) => {
    await expect(insert(value)).rejects.toThrow(/invoices_cfdi_metodo_pago_check/);
  });
});
