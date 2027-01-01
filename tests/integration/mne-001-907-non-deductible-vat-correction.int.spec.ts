import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { seedPolicies, resolvePolicy, reopenPolicy } from '../../src/services/policy/policy-service.js';
import { seedLegalParameters } from '../../src/services/jurisdiction/legal-parameters-seed.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { CASH_RECLASS_PRODUCER, CASH_RECLASS_REFERENCE_PREFIX } from '../../src/services/ap/cash-deductibility.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { approveDraft, createDraft, resolveReviewer } from '../../src/ai/draft-service.js';
import { resolveEntity } from '../../src/ai/context.js';
import {
  censusNonDeductibleVat,
  draftNonDeductibleVatCorrection,
  planNonDeductibleVatCorrection,
  NON_DEDUCTIBLE_VAT_CORRECTION_POLICY,
} from '../../src/services/accounting/non-deductible-vat-correction.js';

// ============================================================
// MNE-001-907 (#1075) · THE VAT OF A BILL RECLASSIFIED AS NON-DEDUCTIBLE BY
// THE AP DOOR, LEFT CREDITED IN 1130.
//
// LIVA art. 5o. fr. I: the IVA of an expense that is not deductible is not
// creditable; LISR art. 27 fr. III: cash above the limit is not deductible.
//
// Under `cash_over_limit_outside_ingestion = draft_reclassification` a cash
// payment above the limit proposes a draft that moves every debit of the
// bill's own entry to 6900 (cash-deductibility.ts): DR 6900 5,800.00 ·
// CR 6100 5,000.00 · CR 1135 800.00. The payment released the 800.00 from 1135
// to 1130 already, and the release cap does not read an approved draft's
// entry, so once approved the bill leaves 1135 at −800.00 and 1130 at 800.00.
//
//   whole   5,000.00 + 800.00 of 15 Aug, paid 5,800.00 in cash on 20 Aug
//           in 1130 800.00 → draft of 20 Aug, DR 1135 800.00 · CR 1130 800.00
//   halves  the same bill, 2,900.00 on 25 Aug and 2,900.00 on 10 Sep
//           after the first: 400.00 in 1130 and 400.00 still to be released
//           → draft of 25 Aug for 400.00; after the second, 400.00 more (Sep)
//           → draft of 10 Sep for 400.00
//   october 5,800.00 paid on 10 Oct, October's IVA return filed
//           → `preguntar` names it; `periodo_actual` dates it today (15 Nov)
//
// Both of August corrected: 1130 0.00, 1135 0.00, 6900 11,600.00.
//
// MNE-001-1189: the door no longer writes this state (its draft credits the
// VAT where it sits, and a reclassified bill releases nothing), so this spec
// writes the draft as the door wrote it before, for what was already done.
// The release cap and the DIOT now read that draft too: the second half of
// `halves` releases nothing, and August's DIOT credits none of either bill.
// ============================================================

apartarCatalogos('legal_parameters');

let f: Fixture;
let vendor: string;
let email: string;
const NOW = new Date('2026-11-15T18:00:00Z');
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

async function approve(draftId: string): Promise<string> {
  const ctx = await resolveEntity(f.entityId);
  return (await approveDraft(ctx, draftId, await resolveReviewer(f.tenantId, email), 'MNE-001-907 spec')).entryId;
}

/**
 * The AP door's reclassification draft of a bill as it wrote it before
 * MNE-001-1189 (every debit of the bill's own entry, its 1135 IVA included),
 * dated its cash payment and approved by a person.
 */
async function approveReclassification(billId: string, date: string): Promise<void> {
  const draft = await createDraft(scope(), {
    payload: {
      entry_date: date,
      description: 'Reclassify to non-deductible: cash payment above the LISR art. 27 fr. III limit',
      reference: `${CASH_RECLASS_REFERENCE_PREFIX}${billId}`,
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
  await approve(draft.id);
}

async function balances(): Promise<Record<string, string>> {
  const { rows } = await query<{ code: string; balance: string }>(
    `SELECT a.code, SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::numeric(19,2)::text AS balance
       FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code IN ('1130', '1135', '6100', '6900')
      GROUP BY a.code`,
    [f.entityId]
  );
  return Object.fromEntries(rows.map((r) => [r.code, r.balance]));
}

const correctionDrafts = () =>
  query<{ id: string; status: string; reference: string; entry_date: string; lines: unknown }>(
    `SELECT id, status, payload->>'reference' AS reference, payload->>'entry_date' AS entry_date, payload->'lines' AS lines
       FROM ai_drafts WHERE entity_id = $1 AND payload->>'reference' LIKE 'non-deductible-vat:%' ORDER BY created_at, id`,
    [f.entityId]
  ).then((r) => r.rows);

async function answer(key: string, value: string): Promise<void> {
  await reopenPolicy(scope(), key, 'it@example.test').catch(() => undefined);
  await resolvePolicy(scope(), key, value, f.userId);
}

type Refusal = { messageKey?: { key: string; params?: Record<string, unknown> } };
const refused = (work: Promise<unknown>): Promise<Refusal> =>
  work.then(() => { throw new Error('it was not refused'); }, (e: unknown) => e as Refusal);

let whole: { id: string; number: string };
let halves: { id: string; number: string };
type Diot = Awaited<ReturnType<typeof construirDiot>>;
let augustDiot: Diot;

beforeAll(async () => {
  await seedLegalParameters();
  f = await crearInquilino('MNE-001-907 non-deductible VAT', { runningYearOpen: true });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  vendor = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-907', 'Proveedor 907', 'CCC030303CC3', 'rfc', 'MXN', $3)`,
    [vendor, f.entityId, f.userId]
  );
  whole = await typedBill('2026-08-15');
  halves = await typedBill('2026-08-15');
  await payCash(whole.id, '5800.00', '2026-08-20');
  await payCash(halves.id, '2900.00', '2026-08-25');
  await approveReclassification(whole.id, '2026-08-20');
  await approveReclassification(halves.id, '2026-08-25');
  augustDiot = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 8 });
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the census names each reclassified bill whose IVA a payment left in 1130, and writes nothing', () => {
  it('reproduction: the approved reclassification credits 1135 after the payment released it to 1130', async () => {
    enterTenant(f.tenantId);
    expect(await balances()).toEqual({ '1130': '1200.00', '1135': '-1200.00', '6100': '0.00', '6900': '11600.00' });
  });

  it('per bill: what the reclassification moved, what payments released, what sits in 1130, and by month', async () => {
    enterTenant(f.tenantId);
    const census = await censusNonDeductibleVat(scope());
    const byBill = new Map(census.findings.map((x) => [x.billId, x]));
    expect(census.findings).toHaveLength(2);
    expect(byBill.get(whole.id)).toMatchObject({
      billNumber: whole.number, moved: '800.0000', released: '800.0000', inCreditable: '800.0000',
      corrected: '0.0000', open: '800.0000', pendingDraft: null, reasons: [],
      byMonth: [{ month: '2026-08', amount: '800.0000', filed: false }],
    });
    expect(byBill.get(halves.id)).toMatchObject({
      moved: '800.0000', released: '400.0000', inCreditable: '400.0000', open: '400.0000',
      byMonth: [{ month: '2026-08', amount: '400.0000', filed: false }],
    });
    expect(await correctionDrafts()).toEqual([]);
  });

  it('MNE-001-1189: the DIOT of August credits none of the 1,200.00 the payments released, and names it', async () => {
    enterTenant(f.tenantId);
    const docs = augustDiot.renglones.flatMap((r) => r.documentos);
    expect(docs.find((d) => d.billId === whole.id)).toMatchObject({ ivaPagado: '0.0000', nonCreditableVat: '800.0000' });
    expect(docs.find((d) => d.billId === halves.id)).toMatchObject({ ivaPagado: '0.0000', nonCreditableVat: '400.0000' });
  });
});

describe('the correction: one draft per bill, for a person to post in review', () => {
  it('under list_only (the default) a request for drafts is refused by key and nothing is written', async () => {
    enterTenant(f.tenantId);
    expect((await refused(draftNonDeductibleVatCorrection(scope(), { reason: 'MNE-001-907 spec', now: NOW }))).messageKey)
      .toEqual({ key: 'ap.non_deductible_vat_correction.list_only', params: { key: NON_DEDUCTIBLE_VAT_CORRECTION_POLICY } });
    expect(await correctionDrafts()).toEqual([]);
  });

  it('August not open: under preguntar each bill is named with its way out, and nothing is drafted', async () => {
    enterTenant(f.tenantId);
    await answer(NON_DEDUCTIBLE_VAT_CORRECTION_POLICY, 'draft_correction');
    await query(`UPDATE fiscal_periods SET status = 'soft_close' WHERE id = $1`, [f.periodos[8]]);
    try {
      const plan = await planNonDeductibleVatCorrection(scope(), { now: NOW });
      expect(plan.corrections.map((c) => [c.billNumber, c.amount, c.date, c.blocked?.code, c.blocked?.policy])).toEqual(
        [whole, halves].sort((a, b) => (a.number < b.number ? -1 : 1)).map((b) => [
          b.number, b.id === whole.id ? '800.00' : '400.00', null, 'period_not_open', 'preguntar',
        ])
      );
      expect((await refused(draftNonDeductibleVatCorrection(scope(), { reason: 'MNE-001-907 spec', now: NOW }))).messageKey?.key)
        .toBe('ap.non_deductible_vat_correction.nothing_to_draft');
    } finally {
      await query(`UPDATE fiscal_periods SET status = 'open' WHERE id = $1`, [f.periodos[8]]);
    }
    expect(await correctionDrafts()).toEqual([]);
  });

  it('no reason: refused, nothing written', async () => {
    enterTenant(f.tenantId);
    expect((await refused(draftNonDeductibleVatCorrection(scope(), { reason: '  ', now: NOW }))).messageKey?.key)
      .toBe('ap.non_deductible_vat_correction.reason_required');
  });

  it('drafts DR 1135 · CR 1130 per bill on the day of its last release; a second request writes none', async () => {
    enterTenant(f.tenantId);
    const out = await draftNonDeductibleVatCorrection(scope(), { reason: 'MNE-001-907 spec', now: NOW });
    expect(out.drafts).toHaveLength(2);
    const drafts = await correctionDrafts();
    const byRef = new Map(drafts.map((d) => [d.reference, d]));
    expect(byRef.get(`non-deductible-vat:${whole.id}`)).toMatchObject({
      status: 'pending_review', entry_date: '2026-08-20',
      lines: [
        expect.objectContaining({ account_code: '1135', debit: 800 }),
        expect.objectContaining({ account_code: '1130', credit: 800 }),
      ],
    });
    expect(byRef.get(`non-deductible-vat:${halves.id}`)).toMatchObject({
      entry_date: '2026-08-25',
      lines: [
        expect.objectContaining({ account_code: '1135', debit: 400 }),
        expect.objectContaining({ account_code: '1130', credit: 400 }),
      ],
    });
    expect((await censusNonDeductibleVat(scope())).findings.map((x) => x.pendingDraft).sort())
      .toEqual(drafts.map((d) => d.id).sort());
    expect((await refused(draftNonDeductibleVatCorrection(scope(), { reason: 'again', now: NOW }))).messageKey?.key)
      .toBe('ap.non_deductible_vat_correction.nothing_to_draft');
    expect(await correctionDrafts()).toHaveLength(2);
    expect(await balances()).toMatchObject({ '1130': '1200.00', '1135': '-1200.00' });
  });

  it('posted in review: 1130 and 1135 at 0.00, 6900 at 11,600.00; neither bill is named', async () => {
    enterTenant(f.tenantId);
    for (const d of await correctionDrafts()) await approve(d.id);
    expect(await balances()).toEqual({ '1130': '0.00', '1135': '0.00', '6100': '0.00', '6900': '11600.00' });
    expect((await censusNonDeductibleVat(scope())).findings).toEqual([]);
  });

  it('MNE-001-1189: the second half releases nothing, so halves is not named again and 1130 stays at 0.00', async () => {
    enterTenant(f.tenantId);
    await payCash(halves.id, '2900.00', '2026-09-10');
    expect(await balances()).toEqual({ '1130': '0.00', '1135': '0.00', '6100': '0.00', '6900': '11600.00' });
    expect((await censusNonDeductibleVat(scope())).findings).toEqual([]);
  });

  it('the DIOT of August reads the payments, not the corrections: the same before and after', async () => {
    enterTenant(f.tenantId);
    expect(await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 8 })).toEqual(augustDiot);
  });

  it('a correction reversed, its bill is named again', async () => {
    enterTenant(f.tenantId);
    const { rows } = await query<{ entry: string }>(
      `SELECT journal_entry_id::text AS entry FROM ai_drafts WHERE entity_id = $1 AND payload->>'reference' = $2`,
      [f.entityId, `non-deductible-vat:${whole.id}`]
    );
    await reverseJournalEntry(rows[0].entry, f.userId, { reason: 'MNE-001-907 spec' });
    const census = await censusNonDeductibleVat(scope());
    expect(census.findings.map((x) => [x.billId, x.corrected, x.open])).toEqual([[whole.id, '0.0000', '800.0000']]);
  });
});

describe('a month whose IVA return is filed, and what the census does not correct', () => {
  let october: { id: string; number: string };

  it('the filed month is named; preguntar leaves the bill named, periodo_actual dates it today', async () => {
    enterTenant(f.tenantId);
    october = await typedBill('2026-10-05');
    await payCash(october.id, '5800.00', '2026-10-10');
    await approveReclassification(october.id, '2026-10-10');
    await query(
      `INSERT INTO filed_tax_returns (entity_id, obligation, period, return_type, filed_on, acknowledgement_number)
       VALUES ($1, 'iva_monthly', '2026-10-01', 'original', '2026-11-12', $2)`,
      [f.entityId, `ACK-907-${uuidv4().slice(0, 8)}`]
    );
    const x = (await censusNonDeductibleVat(scope())).findings.find((b) => b.billId === october.id)!;
    expect(x.byMonth).toEqual([{ month: '2026-10', amount: '800.0000', filed: true }]);

    const asked = (await planNonDeductibleVatCorrection(scope(), { now: NOW })).corrections.find((c) => c.billId === october.id)!;
    expect(asked).toMatchObject({ date: null, blocked: { code: 'month_filed', day: '2026-10-10', policy: 'preguntar' } });

    await answer('cfdi_periodo_cerrado', 'periodo_actual');
    const today = (await planNonDeductibleVatCorrection(scope(), { now: NOW })).corrections.find((c) => c.billId === october.id)!;
    expect(today).toMatchObject({ date: '2026-11-15', blocked: null, amount: '800.00' });
  });

  it('a release stored as NULL is named with its reason and left out of the drafts', async () => {
    enterTenant(f.tenantId);
    await query('UPDATE payment_applications SET iva_reclass_amount = NULL WHERE bill_id = $1', [october.id]);
    const x = (await censusNonDeductibleVat(scope())).findings.find((b) => b.billId === october.id)!;
    expect(x.reasons.map((r) => r.code)).toEqual(['release_not_stored']);
    const plan = await planNonDeductibleVatCorrection(scope(), { now: NOW });
    expect(plan.corrections.map((c) => c.billId)).not.toContain(october.id);
  });
});
