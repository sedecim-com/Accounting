import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies, resolvePolicy, reopenPolicy } from '../../src/services/policy/policy-service.js';
import { seedLegalParameters } from '../../src/services/jurisdiction/legal-parameters-seed.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import {
  CASH_POLICY_KEY, CASH_RECLASS_PRODUCER, CASH_RECLASS_REFERENCE_PREFIX,
} from '../../src/services/ap/cash-deductibility.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { approveDraft, createDraft, resolveReviewer } from '../../src/ai/draft-service.js';
import { resolveEntity } from '../../src/ai/context.js';
import { censusNonDeductibleVat } from '../../src/services/accounting/non-deductible-vat-correction.js';

// ============================================================
// MNE-001-1189 (#1075) · THE AP DOOR'S NON-DEDUCTIBLE DRAFT CREDITS THE VAT
// WHERE IT SITS, AND A RECLASSIFIED BILL RELEASES NO VAT WHEN PAID.
//
// LIVA art. 5o. fr. I: the IVA of an expense that is not deductible is not
// creditable; LISR art. 27 fr. III: cash above the limit is not deductible.
//
// The bill of MNE-001-907: 5,000.00 + 800.00 of 15 Aug, typed by hand, so its
// IVA parks in 1135. Under `cash_over_limit_outside_ingestion =
// draft_reclassification` a cash payment above the limit releases its VAT from
// 1135 to 1130 and THEN proposes the draft (payment-service.ts).
//
//   whole   paid 5,800.00 in cash on 20 Aug: the 800.00 sits in 1130 that day
//           → DR 6900 5,800.00 · CR 6100 5,000.00 · CR 1130 800.00
//   halves  paid 2,900.00 on 25 Aug: 400.00 in 1130 and 400.00 in 1135
//           → DR 6900 5,800.00 · CR 6100 5,000.00 · CR 1130 400.00 · CR 1135 400.00
//           approved, its second 2,900.00 of 10 Sep releases nothing
//
// Before the change (develop 7d124d47) the draft credited 1135 by the whole
// 800.00 and the release cap did not see it: 1135 −1,200.00, 1130 1,200.00,
// and August's and September's DIOT and IVA paper credited 800.00 + 400.00
// and 400.00.
//
//   legacy  the draft as the door wrote it before (CR 1135 800.00 after the
//           payment released it): the census of MNE-001-907 still names it.
//   late    November: 2,900.00 on 10 Nov proposes the draft, and 2,900.00 on
//           12 Nov is recorded while it awaits review, so it still releases
//           400.00; once approved those 400.00 sit in 1130, and the census
//           names them (the residual this task leaves to MNE-001-907).
// ============================================================

apartarCatalogos('legal_parameters');

let f: Fixture;
let vendor: string;
let email: string;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

/** A bill typed by hand (no CFDI ingestion): its door parks the IVA in 1135 (MNE-001-492). */
async function typedBill(date: string): Promise<{ id: string; number: string }> {
  const id = uuidv4();
  const number = `BILL-${id.slice(0, 8)}`;
  await query(
    `INSERT INTO bills (cfdi_uuid, id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
       amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, terms)
     VALUES (upper(gen_random_uuid()::text), $1,$2,$3,$4,$5,5000,800,5800,5800,0,'MXN',$6,$6,'draft',$7,'PUE')`,
    [id, f.entityId, number, vendor, `INV-${id.slice(0, 8)}`, date, f.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Servicio',1,5000,5000,800,5800)`,
    [uuidv4(), id, f.cuentas['6100']]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  return { id, number };
}

async function payCash(billId: string, amount: string, date: string): Promise<void> {
  await recordVendorPayment(
    { entityId: f.entityId, counterpartyId: vendor, paymentAmount: amount, paymentDate: date, paymentMethod: 'cash',
      applications: [{ documentId: billId, amountApplied: amount }] },
    f.userId
  );
}

async function approve(draftId: string): Promise<void> {
  const ctx = await resolveEntity(f.entityId);
  await approveDraft(ctx, draftId, await resolveReviewer(f.tenantId, email), 'MNE-001-1189 spec');
}

type Line = { account_code: string; debit?: number; credit?: number };
const reclassification = (billId: string) =>
  query<{ id: string; status: string; entry_date: string; lines: Line[] }>(
    `SELECT id, status, payload->>'entry_date' AS entry_date, payload->'lines' AS lines
       FROM ai_drafts WHERE entity_id = $1 AND payload->>'reference' = $2`,
    [f.entityId, `${CASH_RECLASS_REFERENCE_PREFIX}${billId}`]
  ).then((r) => r.rows);
const byAccount = (lines: Line[]) =>
  Object.fromEntries(lines.map((l) => [l.account_code, l.debit ? `DR ${l.debit}` : `CR ${l.credit}`]));

/** August and September: the legacy bill of October stays out. */
async function balances(): Promise<Record<string, string>> {
  const { rows } = await query<{ code: string; balance: string }>(
    `SELECT a.code, SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::numeric(19,2)::text AS balance
       FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code IN ('1130', '1135', '6100', '6900')
        AND je.entry_date < '2026-10-01'
      GROUP BY a.code`,
    [f.entityId]
  );
  return Object.fromEntries(rows.map((r) => [r.code, r.balance]));
}

async function answer(key: string, value: string): Promise<void> {
  await reopenPolicy(scope(), key, 'it@example.test').catch(() => undefined);
  await resolvePolicy(scope(), key, value, f.userId);
}

let whole: { id: string; number: string };
let halves: { id: string; number: string };
let legacy: { id: string; number: string };

beforeAll(async () => {
  await seedLegalParameters();
  f = await crearInquilino('MNE-001-1189 reclassified bill VAT');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  vendor = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1189', 'Proveedor 1189', 'CCC030303CC3', 'rfc', 'MXN', $3)`,
    [vendor, f.entityId, f.userId]
  );

  // The legacy case, in October so it stays out of August's and September's papers: under
  // `signal` the payment proposes nothing, and the draft is the one the door wrote before.
  legacy = await typedBill('2026-10-05');
  await payCash(legacy.id, '5800.00', '2026-10-10');
  const old = await createDraft(scope(), {
    payload: {
      entry_date: '2026-10-10',
      description: 'Reclassify to non-deductible: cash payment above the LISR art. 27 fr. III limit',
      reference: `${CASH_RECLASS_REFERENCE_PREFIX}${legacy.id}`,
      lines: [
        { account_code: '1135', credit: 800, description: 'Reclassify: cash above the LISR 27-III limit' },
        { account_code: '6100', credit: 5000, description: 'Reclassify: cash above the LISR 27-III limit' },
        { account_code: '6900', debit: 5800, description: 'Non-deductible: cash above the LISR 27-III limit' },
      ],
    },
    confidence: 1,
    reasoning: 'The draft of the AP door before MNE-001-1189.',
    model: CASH_RECLASS_PRODUCER,
  });
  await approve(old.id);

  await answer(CASH_POLICY_KEY, 'draft_reclassification');
  whole = await typedBill('2026-08-15');
  halves = await typedBill('2026-08-15');
  await payCash(whole.id, '5800.00', '2026-08-20');
  await payCash(halves.id, '2900.00', '2026-08-25');
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the draft credits the VAT in the account where it sits on its day', () => {
  it('whole: the payment released the 800.00 to 1130, so the draft credits 1130', async () => {
    enterTenant(f.tenantId);
    const drafts = await reclassification(whole.id);
    expect(drafts).toHaveLength(1);
    expect(drafts[0].entry_date).toBe('2026-08-20');
    expect(byAccount(drafts[0].lines)).toEqual({ '1130': 'CR 800', '6100': 'CR 5000', '6900': 'DR 5800' });
  });

  it('halves: 400.00 released to 1130 and 400.00 still parked in 1135', async () => {
    enterTenant(f.tenantId);
    const drafts = await reclassification(halves.id);
    expect(drafts).toHaveLength(1);
    expect(byAccount(drafts[0].lines)).toEqual({ '1130': 'CR 400', '1135': 'CR 400', '6100': 'CR 5000', '6900': 'DR 5800' });
  });

  it('approved: 1130 and 1135 at 0.00 and 6900 at 11,600.00', async () => {
    enterTenant(f.tenantId);
    for (const b of [whole, halves]) await approve((await reclassification(b.id))[0].id);
    expect(await balances()).toEqual({ '1130': '0.00', '1135': '0.00', '6100': '0.00', '6900': '11600.00' });
  });
});

describe('a bill reclassified as non-deductible releases no VAT when it is paid', () => {
  it('the second 2,900.00 of halves releases nothing: 1130 and 1135 stay at 0.00', async () => {
    enterTenant(f.tenantId);
    await payCash(halves.id, '2900.00', '2026-09-10');
    const { rows } = await query<{ stored: string }>(
      `SELECT iva_reclass_amount::text AS stored FROM payment_applications
        WHERE bill_id = $1 AND unapplied_at IS NULL ORDER BY created_at`,
      [halves.id]
    );
    expect(rows.map((r) => r.stored)).toEqual(['400.0000', '0.0000']);
    expect(await balances()).toEqual({ '1130': '0.00', '1135': '0.00', '6100': '0.00', '6900': '11600.00' });
  });
});

describe('the DIOT and the IVA paper do not credit it', () => {
  type Diot = Awaited<ReturnType<typeof construirDiot>>;
  const docOf = (diot: Diot, billId: string) => diot.renglones.flatMap((r) => r.documentos).find((d) => d.billId === billId);

  it('August: 0.00 creditable for both, their 800.00 and 400.00 named as not creditable', async () => {
    enterTenant(f.tenantId);
    const diot = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 8 });
    expect(docOf(diot, whole.id)).toMatchObject({ ivaPagado: '0.0000', nonCreditableVat: '800.0000' });
    expect(docOf(diot, halves.id)).toMatchObject({ ivaPagado: '0.0000', nonCreditableVat: '400.0000' });
  });

  it('September: the second half of halves, 0.00 creditable and 400.00 not creditable', async () => {
    enterTenant(f.tenantId);
    const diot = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 9 });
    expect(docOf(diot, halves.id)).toMatchObject({ ivaPagado: '0.0000', nonCreditableVat: '400.0000' });
  });

  it('the IVA paper of August and September credits nothing and ties to the ledger', async () => {
    enterTenant(f.tenantId);
    for (const month of [8, 9]) {
      const paper = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month });
      expect(paper.figures.creditable.tasa16.iva).toBe('0.0000');
      expect(paper.ledger.iva_acreditable).toBe('0.0000');
      expect(paper.findings.map((h) => h.codigo)).not.toContain('IVA-WP-CREDITABLE-VS-LEDGER');
    }
  });
});

describe('the census of MNE-001-907 still finds what was done before', () => {
  it('names the legacy bill with its 800.00 in 1130, and neither bill of the door', async () => {
    enterTenant(f.tenantId);
    const census = await censusNonDeductibleVat(scope());
    expect(census.findings.map((x) => [x.billId, x.moved, x.released, x.inCreditable, x.open])).toEqual([
      [legacy.id, '800.0000', '800.0000', '800.0000', '800.0000'],
    ]);
  });

  it('a payment recorded while the draft awaits review still releases; once approved, the census names it', async () => {
    enterTenant(f.tenantId);
    const late = await typedBill('2026-11-05');
    await payCash(late.id, '2900.00', '2026-11-10');
    await payCash(late.id, '2900.00', '2026-11-12');
    const drafts = await reclassification(late.id);
    expect(drafts).toHaveLength(1);
    expect(byAccount(drafts[0].lines)).toEqual({ '1130': 'CR 400', '1135': 'CR 400', '6100': 'CR 5000', '6900': 'DR 5800' });
    await approve(drafts[0].id);
    const x = (await censusNonDeductibleVat(scope())).findings.find((b) => b.billId === late.id);
    expect(x).toMatchObject({
      moved: '400.0000', released: '800.0000', inCreditable: '400.0000', open: '400.0000',
      byMonth: [{ month: '2026-11', amount: '400.0000', filed: false }],
    });
    const diot = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 11 });
    expect(diot.renglones.flatMap((r) => r.documentos).find((d) => d.billId === late.id))
      .toMatchObject({ ivaPagado: '0.0000', nonCreditableVat: '800.0000' });
  });
});
