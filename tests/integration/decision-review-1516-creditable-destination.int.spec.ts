import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { setAccountGovernance } from '../../src/services/accounting/account-service.js';
import { buildIvaWorkpaper, type IvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { textIn } from '../../src/utils/errors.js';

// ============================================================
// DECISION REVIEW #1516 · THE PROPORTION GOES ON THE MIXED VAT ONLY
//
// LIVA art. 5o. fr. V: VAT on what serves only taxed acts is credited whole
// (inc. a), on what serves only non-taxed acts never (inc. b), and only the
// rest by the proportion (inc. c). Art. 5o.-C fr. VI leaves the interest out
// of the values of the proportion.
//
//   2026-05  sale PUE 800 000.00 at 16 % (128 000.00) · sale PUE 200 000.00 exempt
//            sale PUE 50 000.00 exempt on 4300, grouping code 702.08 (interest)
//            bill 6100 100 000.00 + 16 000.00 · bill 6200 50 000.00 + 8 000.00
//            bill 6300 50 000.00 + 8 000.00, all paid in the month
//
// Acts: 800 000 taxed of 1 000 000 (the interest is not an act of the
// proportion): factor 0.80.
//   Nobody classified: 0.80 × 32 000 = 25 600.00, as before.
//   6100 taxed_only, 6300 exempt_only: 16 000 + 0.80 × 8 000 = 22 400.00,
//   payable 128 000 − 22 400 = 105 600.00; 9 600.00 is not creditable.
// ============================================================

let f: Fixture;
let customerId: string;
let vendorId: string;
let unclassified: IvaWorkpaper;
let classified: IvaWorkpaper;

async function sale(date: string, account: string, price: string, rate: string | null): Promise<void> {
  const draft = await createInvoice({
    entity_id: f.entityId,
    customer_id: customerId,
    invoice_date: date,
    due_date: date,
    currency_code: 'MXN',
    cfdi_metodo_pago: 'PUE',
    lines: [{
      revenue_account_id: f.cuentas[account], description: 'Servicio', quantity: '1', unit_price: price,
      tax_rate: rate, tax_code: rate === null ? 'exento' : null,
    }],
    created_by: f.userId,
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
}

async function paidBill(date: string, account: string, amount: string, iva: string): Promise<void> {
  const id = uuidv4();
  const total = (Number(amount) + Number(iva)).toFixed(4);
  await query(
    `INSERT INTO bills (cfdi_uuid, id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount,
       total_amount, amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, terms)
     VALUES (upper(gen_random_uuid()::text), $1,$2,$3,$4,$3,$5,$6,$7,$7,0,'MXN',$8,$8,'draft',$9,'PUE')`,
    [id, f.entityId, `BILL-${id.slice(0, 8)}`, vendorId, amount, iva, total, date, f.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price,
       line_amount, tax_amount, total_amount, tax_rate, tipo_factor)
     VALUES ($1,$2,1,$3,'Insumo',1,$4,$4,$5,$6,'16.00','tasa')`,
    [uuidv4(), id, f.cuentas[account], amount, iva, total]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  await recordVendorPayment(
    {
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: total, paymentDate: date,
      paymentMethod: 'spei', applications: [{ documentId: id, amountApplied: total }],
    },
    f.userId
  );
}

const build = (): Promise<IvaWorkpaper> => buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 5 });

beforeAll(async () => {
  f = await crearInquilino('Decision review 1516 destino del IVA');
  await seedPolicies({ tenantId: f.tenantId });
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-1516', 'Cliente Sintético SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1516', 'Proveedor Sintético SA', 'PSI010101AA1', 'rfc', 'MXN', $3)`,
    [vendorId, f.entityId, f.userId]
  );
  // The interest earned, by its SAT grouping code (Anexo 24): «Intereses a favor de personas morales nacional».
  await query(`UPDATE accounts SET codigo_agrupador_sat = '702.08' WHERE id = $1`, [f.cuentas['4300']]);

  await sale('2026-05-04', '4100', '800000', '16');
  await sale('2026-05-05', '4100', '200000', null);
  await sale('2026-05-06', '4300', '50000', null);
  await paidBill('2026-05-10', '6100', '100000.0000', '16000.0000');
  await paidBill('2026-05-11', '6200', '50000.0000', '8000.0000');
  await paidBill('2026-05-12', '6300', '50000.0000', '8000.0000');

  unclassified = await build();
  await setAccountGovernance(f.cuentas['6100'], { iva_credit_destination: 'taxed_only' }, f.userId, 'Gasto exclusivo de actos gravados');
  await setAccountGovernance(f.cuentas['6300'], { iva_credit_destination: 'exempt_only' }, f.userId, 'Gasto exclusivo de actos exentos');
  classified = await build();
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('art. 5o.-C fr. VI: the interest is not an act of the proportion', () => {
  it('800 000.00 taxed of 1 000 000.00, factor 0.80, with the 50 000.00 of interest left out', () => {
    expect(unclassified.figures.charged.exento.base).toBe('250000.0000');
    expect(unclassified.figures.proration).toMatchObject({
      taxedActs: '800000.0000', totalActs: '1000000.0000', factor: '0.800000', paid: '32000.0000',
    });
  });
});

describe('an entity that classifies nothing keeps the figure of before', () => {
  it('every expense is mixed: 0.80 × 32 000.00 = 25 600.00', () => {
    expect(unclassified.figures.proration?.creditable).toBe('25600.0000');
    expect(unclassified.figures.proration?.destinations).toBeUndefined();
    expect(unclassified.findings.map((h) => h.codigo)).toContain('IVA-WP-PRORATION-OVER-ALL-PAID');
  });
});

describe('the administrator states the destination of each expense account (LIVA art. 5o. fr. V)', () => {
  it('credits 16 000.00 + 0.80 × 8 000.00 = 22 400.00, not 25 600.00', () => {
    expect(classified.figures.proration).toEqual({
      method: 'monthly',
      reference: { desde: '2026-05-01', hasta: '2026-05-31' },
      taxedActs: '800000.0000',
      totalActs: '1000000.0000',
      factor: '0.800000',
      paid: '32000.0000',
      creditable: '22400.0000',
      destinations: { taxedOnly: '16000.0000', exemptOnly: '8000.0000', mixed: '8000.0000' },
    });
  });

  it('the settlement subtracts the 22 400.00: 128 000.00 − 22 400.00 = 105 600.00 payable', () => {
    expect(classified.settlement?.lines.find((l) => l.key === 'creditable.prorated')).toMatchObject({ cents: '22400.00', sign: -1 });
    expect(classified.settlement?.resultCents).toBe('105600.00');
  });

  it('names the split and the 9 600.00 not credited, which the ledger still holds in iva_acreditable', () => {
    const finding = classified.findings.find((h) => h.codigo === 'IVA-WP-PRORATION-BY-DESTINATION');
    expect(finding?.severidad).toBe('aviso');
    expect(textIn(finding!.mensaje, 'en')).toMatch(/16000\.0000 is on expenses used only for taxed .* 8000\.0000 on expenses used only for acts that pay no VAT/);
    expect(textIn(finding!.mensaje, 'en')).toMatch(/non-creditable share \(9600\.0000\)/);
    expect(classified.findings.map((h) => h.codigo)).not.toContain('IVA-WP-PRORATION-OVER-ALL-PAID');
    expect(classified.ledger.iva_acreditable).toBe('32000.0000');
  });

  it('the answer is audited with who gave it and why', async () => {
    const { rows } = await query<{ user_id: string; old_values: unknown; new_values: unknown; reason: string }>(
      `SELECT user_id, old_values, new_values, reason FROM audit_log
        WHERE entity_type = 'account' AND entity_id = $1 ORDER BY timestamp DESC LIMIT 1`,
      [f.cuentas['6300']]
    );
    expect(rows[0]).toMatchObject({
      user_id: f.userId,
      old_values: { iva_credit_destination: null },
      new_values: { iva_credit_destination: 'exempt_only' },
      reason: 'Gasto exclusivo de actos exentos',
    });
  });

  it('a user without settings:manage cannot answer it, and the account keeps its destination', async () => {
    const accountant = uuidv4();
    await query(
      `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name, roles, permissions, accessible_entities, is_active)
       VALUES ($1, $2, $3, 'x', 'Contador', 'Sintético', '["contador"]'::jsonb, '["accounts:update","settings:read"]'::jsonb, $4::jsonb, true)`,
      [accountant, f.tenantId, `c-${accountant.slice(0, 8)}@example.test`, JSON.stringify([f.entityId])]
    );
    await expect(setAccountGovernance(f.cuentas['6300'], { iva_credit_destination: 'mixed' }, accountant))
      .rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
    const { rows } = await query<{ d: string }>('SELECT iva_credit_destination AS d FROM accounts WHERE id = $1', [f.cuentas['6300']]);
    expect(rows[0].d).toBe('exempt_only');
  });

  it('a revenue account states no destination: only what a bill posts to', async () => {
    await expect(setAccountGovernance(f.cuentas['4100'], { iva_credit_destination: 'taxed_only' }, f.userId))
      .rejects.toThrow(/only an expense or an asset/);
  });
});
