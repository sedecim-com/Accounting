import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill, createBill, voidBill } from '../../src/services/ap/bill-service.js';
import { censusPurchaseTaxHeld } from '../../src/services/accounting/purchase-tax-cost.js';

// ============================================================
// MNE-001-988 (#124) · SALES TAX PAID ON A PURCHASE IS COST OF THE LINE
//
// Hand figures. A United States entity approves a bill of 1,000.00 + 82.50:
// DR 6100 1,082.50 · CR 2110 1,082.50, nothing on 1136 (IRS Pub. 334,
// «Sales tax»). One of 2,000.00 to 1220 and 500.00 to 6100 + 206.25: DR 1220
// 2,165.00 · DR 6100 541.25 · CR 2110 2,706.25. A Mexican bill of 500.00 +
// 80.00 still parks 80.00 in 1135. An entity that posted to 1136 before it
// was declared of the United States: bills of 82.50 and 10.00 there, a third
// voided; the census lists 82.50 and 10.00, writes nothing, and drafts
// DR 6100 92.50 · CR 1136 92.50. Every party is synthetic.
//
// MNE-001-1057: the tax is spread by each line's own tax. 1,000.00 taxed
// 82.50 to 6100 and 500.00 exempt to 6200: DR 6100 1,082.50 · DR 6200 500.00
// (by amount it was 1,055.00 and 527.50). A legacy bill of 200.00 to 1220
// taxed 16.50 and 300.00 to 6200 exempt: the census drafts DR 1220 16.50 ·
// CR 1136 16.50 (by amount it was 6.60 and 9.90).
// ============================================================

type Row = Record<string, unknown>;
const rows = async <T extends Row = Row>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;

let us: Fixture;
let mx: Fixture;
let legacy: Fixture;
let mixed: Fixture;

async function vendorOf(f: Fixture): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, $5, 'Synthetic Supplies LLC', '98-7654321', 'ein', 'USD', $3, $4)`,
    [id, f.entityId, f.userId, f.cuentas['6100'], `V-${id.slice(0, 8)}`]
  );
  return id;
}

/** Creates and approves a bill; its number and its entry as `code debit/credit`, by code. */
async function approved(
  f: Fixture,
  lines: Array<{ code: string; amount: string; tax: string }>,
  currency: string
): Promise<{ id: string; number: string; entry: string[] }> {
  enterTenant(f.tenantId);
  const draft = await createBill({
    entity_id: f.entityId, vendor_id: await vendorOf(f), created_by: f.userId,
    bill_date: '2026-11-10', due_date: '2026-12-10', currency_code: currency,
    vendor_invoice_number: `INV-${uuidv4().slice(0, 8)}`,
    lines: lines.map((l) => ({ account_id: f.cuentas[l.code], unit_price: l.amount, tax_amount: l.tax })),
  });
  const { entry } = await approveBill(draft.id, f.userId, { entityId: f.entityId });
  const posted = await rows<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::text || '/' || COALESCE(l.credit_amount, 0)::text AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 ORDER BY a.code COLLATE "C"`,
    [entry!.id]
  );
  return { id: draft.id, number: draft.bill_number, entry: posted.map((r) => r.line) };
}

beforeAll(async () => {
  us = await crearInquilino('MNE-001-988 United States', { pais: 'US', runningYearOpen: true });
  mx = await crearInquilino('MNE-001-988 Mexico', { runningYearOpen: true });
  // Born off Mexican books before this task: the neutral chart, 1136 and its role.
  legacy = await crearInquilino('MNE-001-988 declared later', { pais: 'CA', moneda: 'USD', norma: 'us_gaap', runningYearOpen: true });
  mixed = await crearInquilino('MNE-001-1057 declared later', { pais: 'CA', moneda: 'USD', norma: 'us_gaap', runningYearOpen: true });
}, 300_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a United States entity', () => {
  it('is born without 1136 and without iva_acreditable, and keeps sales tax payable', async () => {
    expect(us.cuentas['1136']).toBeUndefined();
    expect(us.roles.iva_acreditable).toBeUndefined();
    expect(us.cuentas['2135']).toBeTruthy();
  });

  it('bill approve of 1,000.00 + 82.50 posts DR 6100 1,082.50 · CR 2110 1,082.50', async () => {
    const b = await approved(us, [{ code: '6100', amount: '1000.00', tax: '82.50' }], 'USD');
    expect(b.entry).toEqual(['2110 0/1082.5000', '6100 1082.5000/0']);
  }, 60_000);

  it('splits the tax over an asset line and an expense line by their amounts', async () => {
    const b = await approved(us, [{ code: '1220', amount: '2000.00', tax: '165.00' }, { code: '6100', amount: '500.00', tax: '41.25' }], 'USD');
    expect(b.entry).toEqual(['1220 2165.0000/0', '2110 0/2706.2500', '6100 541.2500/0']);
  }, 60_000);

  it('MNE-001-1057 · a taxed line and an exempt one: the 82.50 lands on the taxed line alone', async () => {
    const b = await approved(us, [{ code: '6100', amount: '1000.00', tax: '82.50' }, { code: '6200', amount: '500.00', tax: '0' }], 'USD');
    expect(b.entry).toEqual(['2110 0/1582.5000', '6100 1082.5000/0', '6200 500.0000/0']);
  }, 60_000);
});

describe('a Mexican entity comes out identical', () => {
  it('a bill of 500.00 + 80.00 parks its IVA in 1135', async () => {
    const b = await approved(mx, [{ code: '6100', amount: '500.00', tax: '80.00' }], 'MXN');
    expect(b.entry).toEqual(['1135 80.0000/0', '2110 0/580.0000', '6100 500.0000/0']);
  }, 60_000);
});

describe('the census of what bills left on 1136', () => {
  it('lists each live bill, writes nothing, and drafts one reclassification into the cost of the lines', async () => {
    const first = await approved(legacy, [{ code: '6100', amount: '1000.00', tax: '82.50' }], 'USD');
    const second = await approved(legacy, [{ code: '6100', amount: '100.00', tax: '10.00' }], 'USD');
    const voided = await approved(legacy, [{ code: '6100', amount: '50.00', tax: '4.13' }], 'USD');
    expect(first.entry).toEqual(['1136 82.5000/0', '2110 0/1082.5000', '6100 1000.0000/0']);
    await voidBill(voided.id, legacy.userId, { entityId: legacy.entityId, reason: 'Entered twice' });

    const ctx = { tenantId: legacy.tenantId, entityId: legacy.entityId };
    expect((await censusPurchaseTaxHeld(ctx)).applies).toBe(false);
    await query(`UPDATE legal_entities SET incorporation_country = 'US' WHERE id = $1 AND tenant_id = $2`, [legacy.entityId, legacy.tenantId]);

    const count = async () => (await rows<{ n: string }>(`SELECT count(*)::text AS n FROM journal_entries WHERE entity_id = $1`, [legacy.entityId]))[0].n;
    const before = await count();
    const census = await censusPurchaseTaxHeld(ctx);
    expect(census.bills).toEqual([
      { billNumber: first.number, billDate: '2026-11-10', account: '1136', held: '82.50' },
      { billNumber: second.number, billDate: '2026-11-10', account: '1136', held: '10.00' },
    ]);
    expect(census.balances).toEqual([{ account: '1136', balance: '92.50', fromBills: '92.50' }]);
    expect(census.draft).toEqual([
      { account: '6100', name: 'Gastos de Administración', debit: '92.50', credit: null },
      { account: '1136', name: 'Impuesto Acreditable sobre Compras', debit: null, credit: '92.50' },
    ]);
    expect(await count()).toBe(before);
  }, 120_000);
});

describe('MNE-001-1057 · the census draft spreads by the tax of each line', () => {
  it('a legacy bill with an exempt line drafts its 16.50 on the taxed line alone', async () => {
    const b = await approved(mixed, [{ code: '1220', amount: '200.00', tax: '16.50' }, { code: '6200', amount: '300.00', tax: '0' }], 'USD');
    expect(b.entry).toEqual(['1136 16.5000/0', '1220 200.0000/0', '2110 0/516.5000', '6200 300.0000/0']);
    await query(`UPDATE legal_entities SET incorporation_country = 'US' WHERE id = $1 AND tenant_id = $2`, [mixed.entityId, mixed.tenantId]);

    const census = await censusPurchaseTaxHeld({ tenantId: mixed.tenantId, entityId: mixed.entityId });
    expect(census.bills).toEqual([{ billNumber: b.number, billDate: '2026-11-10', account: '1136', held: '16.50' }]);
    expect(census.draft).toEqual([
      { account: '1220', name: 'Equipo de Cómputo', debit: '16.50', credit: null },
      { account: '1136', name: 'Impuesto Acreditable sobre Compras', debit: null, credit: '16.50' },
    ]);
  }, 120_000);
});
