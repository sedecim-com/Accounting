import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { insertLegacyPostedEntry } from './helpers/legacy-entry.js';
import { drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { applyVendorPayment, recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { approveDraft, resolveReviewer } from '../../src/ai/draft-service.js';
import { resolveEntity } from '../../src/ai/context.js';
import { JournalEntryType } from '../../src/types/index.js';
import {
  censusSplitMealOvercredit,
  draftSplitMealCorrection,
  planSplitMealCorrection,
} from '../../src/services/accounting/split-meal-overcredit.js';

// ============================================================
// MNE-001-1054 (#1075) · A SPLIT RESTAURANT MEAL PAID IN PARTS BEFORE
// MNE-001-1031 IS CORRECTED: A CENSUS NAMES THE VAT CREDITED TWICE, AND A
// DRAFT A PERSON POSTS IN `mnemosine review` PUTS IT BACK IN 1135.
//
// LIVA art. 5o. fr. I credits a partly deductible expense's VAT only «en la
// proporción en la que dichas erogaciones sean deducibles», and fr. III only
// what is «efectivamente pagado en el mes de que se trate» (read 2026-12-01).
//
// Before #1152 each payment of a split meal released the whole 27.20 the meal
// parked, because the cap did not net the payments before it. The three meals
// of MNE-001-1031, paid as the old writer paid them (each payment's release
// stored and posted at 27.20), reproduced here with `insertLegacyPostedEntry`
// on top of what the current writer posts:
//
//   halves     1,160.00 Sep 10 + 1,160.00 Oct 3          released 54.40, should 27.20 (13.60 + 13.60), excess 27.20
//   thirds       800.00 Sep 12 + 800.00 Sep 20 + 720.00 Oct 5
//                                                       released 81.60, should 27.20 (9.38 + 9.38 + 8.44), excess 54.40
//   on account 1,160.00 applied Sep 25 + 1,160.00 Oct 7 released 54.40, should 27.20 (13.60 + 13.60), excess 27.20
//
//   1130 = 7 × 27.20 = 190.40; 1135 = 3 × 27.20 − 190.40 = −108.80; excess 108.80.
//   By month: September 13.60 + (27.20 − 9.38) + (27.20 − 9.38) + 13.60 = 62.84;
//             October   13.60 + (27.20 − 8.44) + 13.60 = 45.96. 62.84 + 45.96 = 108.80.
//
// The person names November: one draft dated 2026-11-30, DR 1135 27.20 / 54.40
// / 27.20, CR 1130 108.80. Posted in review: 1130 = 81.60, 1135 = 0.00.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const RFC = 'LIM040404LM8';

/** The golden received PUE as a meal of 2,000.00 + 320.00 paid by card, with a fresh UUID (as MNE-001-1031). */
const mealXml = () =>
  // Fixture description stays in Spanish: it is invoice data matched by the Spanish-language rules.
  GOLDEN.replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuidv4().toUpperCase()}"`)
    .replace('FormaPago="03"', 'FormaPago="04"')
    .replace('Descripcion="Servicio mensual de limpieza de oficinas - agosto 2026"', 'Descripcion="Consumo de alimentos en restaurante"')
    // Keyed 90101501 (Restaurantes): a meal only its description names is asked, not split (decision review #1507).
    .replace('ClaveProdServ="76111501"', 'ClaveProdServ="90101501"')
    .replace('SubTotal="3500.00" Total="4060.00"', 'SubTotal="2000.00" Total="2320.00"')
    .replace('ValorUnitario="3500.00" Importe="3500.00"', 'ValorUnitario="2000.00" Importe="2000.00"')
    .replace('TotalImpuestosTrasladados="560.00"', 'TotalImpuestosTrasladados="320.00"')
    .replace('Base="3500.00"', 'Base="2000.00"')
    .replace('Importe="560.00"', 'Importe="320.00"');

let f: Fixture;
let vendor: string;
let email: string;

async function post(): Promise<string> {
  const up = await service.processXMLUpload(f.entityId, mealXml(), 'api', f.userId);
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [up.preRegistration.id, f.entityId, f.cuentas['6100']]
  );
  const row = await query<Record<string, unknown>>(
    `SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [up.preRegistration.id, f.entityId]
  );
  return ((await service.processToAccounting(row.rows[0], f.userId)).bill as { id: string }).id;
}

/**
 * What the writer before #1152 left for one application: its release stored
 * at the whole 27.20, and the 1130/1135 lines of the difference posted on the
 * payment's day. In an entry of their own, with no source: a payment has one
 * entry (`uq_je_document_source`), and the ledger's balances are what count.
 */
async function asBefore1031(applicationId: string, paymentId: string, date: string): Promise<void> {
  const { rows } = await query<{ stored: string }>(
    'SELECT iva_reclass_amount::numeric(19,2)::text AS stored FROM payment_applications WHERE id = $1', [applicationId]
  );
  const extra = (27.2 - Number(rows[0].stored)).toFixed(2);
  await query('UPDATE payment_applications SET iva_reclass_amount = 27.20 WHERE id = $1', [applicationId]);
  await insertLegacyPostedEntry({
    entityId: f.entityId, date, entryType: JournalEntryType.STANDARD, userId: f.userId,
    description: 'Vendor payment release as written before MNE-001-1031',
    reference: `before-1031:${paymentId}`,
    lines: [
      { account_id: f.cuentas['1130'], debit_amount: extra, credit_amount: null, description: 'IVA released' },
      { account_id: f.cuentas['1135'], debit_amount: null, credit_amount: extra, description: 'IVA released' },
    ],
  });
}

async function pay(billId: string | null, amount: string, date: string): Promise<{ id: string }> {
  const r = await recordVendorPayment(
    { entityId: f.entityId, counterpartyId: vendor, paymentAmount: amount, paymentDate: date, paymentMethod: 'credit_card',
      ...(billId ? { applications: [{ documentId: billId, amountApplied: amount }] } : { applications: [], onAccount: true }) },
    f.userId
  );
  return { id: r.paymentId };
}

/** Pays the bill as the old writer did. */
async function payBefore1031(billId: string, amount: string, date: string): Promise<void> {
  const p = await pay(billId, amount, date);
  const app = await query<{ id: string }>(
    'SELECT id FROM payment_applications WHERE payment_id = $1 AND bill_id = $2', [p.id, billId]
  );
  await asBefore1031(app.rows[0].id, p.id, date);
}

async function balances(): Promise<Array<{ code: string; balance: string }>> {
  const { rows } = await query<{ code: string; balance: string }>(
    `SELECT a.code, SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::numeric(19,2)::text AS balance
       FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code IN ('1130', '1135')
      GROUP BY a.code ORDER BY a.code COLLATE "C"`,
    [f.entityId]
  );
  return rows;
}

async function drafts(): Promise<Array<{ id: string; status: string }>> {
  const { rows } = await query<{ id: string; status: string }>(
    `SELECT id, status FROM ai_drafts WHERE entity_id = $1 ORDER BY created_at`, [f.entityId]
  );
  return rows;
}

type Refusal = { messageKey?: { key: string; params?: Record<string, unknown> } };
const refused = (work: Promise<unknown>): Promise<Refusal> =>
  work.then(() => { throw new Error('it was not refused'); }, (e: unknown) => e as Refusal);

const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

let halves: string;
let thirds: string;
let later: string;
type Diot = Awaited<ReturnType<typeof construirDiot>>;
const diotBefore: Record<number, Diot> = {};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1054 split meal paid before 1031');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  vendor = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-rest', 'Limpieza Corporativa del Centro SA de CV', $3, 'rfc', 'MXN', $4)`,
    [vendor, f.entityId, RFC, f.userId]
  );
  halves = await post();
  thirds = await post();
  later = await post();
  await payBefore1031(halves, '1160.00', '2026-09-10');
  await payBefore1031(thirds, '800.00', '2026-09-12');
  const onAccount = await pay(null, '1160.00', '2026-09-15');
  await applyVendorPayment(f.entityId, onAccount.id, [{ documentId: later, amountApplied: '1160.00' }], f.userId, { date: '2026-09-25' });
  const applied = await query<{ id: string }>(
    'SELECT id FROM payment_applications WHERE payment_id = $1 AND bill_id = $2', [onAccount.id, later]
  );
  await asBefore1031(applied.rows[0].id, onAccount.id, '2026-09-25');
  await payBefore1031(thirds, '800.00', '2026-09-20');
  await payBefore1031(halves, '1160.00', '2026-10-03');
  await payBefore1031(thirds, '720.00', '2026-10-05');
  await payBefore1031(later, '1160.00', '2026-10-07');
  for (const month of [9, 10]) {
    diotBefore[month] = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: month });
  }
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the census names, per meal, what the payments before MNE-001-1031 credited twice, and writes nothing', () => {
  it('reproduction: the ledger the old writer left holds 190.40 in 1130 and −108.80 in 1135', async () => {
    expect(await balances()).toEqual([{ code: '1130', balance: '190.40' }, { code: '1135', balance: '-108.80' }]);
  });

  it('each meal: what it parked, released, should have released, and the excess, per payment and per month', async () => {
    const before = await drafts();
    const census = await censusSplitMealOvercredit(scope());
    const byBill = new Map(census.findings.map((x) => [x.billId, x]));
    expect(census.findings).toHaveLength(3);
    expect(byBill.get(halves)).toMatchObject({
      parked: '27.2000', released: '54.4000', should: '27.2000', excess: '27.2000', reasons: [],
      byMonth: [{ month: '2026-09', excess: '13.6000' }, { month: '2026-10', excess: '13.6000' }],
    });
    expect(byBill.get(thirds)!.payments.map((p) => [p.creditDate, p.stored, p.should, p.excess])).toEqual([
      ['2026-09-12', '27.2000', '9.3800', '17.8200'],
      ['2026-09-20', '27.2000', '9.3800', '17.8200'],
      ['2026-10-05', '27.2000', '8.4400', '18.7600'],
    ]);
    expect(byBill.get(thirds)).toMatchObject({ released: '81.6000', should: '27.2000', excess: '54.4000' });
    expect(byBill.get(later)).toMatchObject({
      excess: '27.2000', byMonth: [{ month: '2026-09', excess: '13.6000' }, { month: '2026-10', excess: '13.6000' }],
    });
    expect(census).toMatchObject({
      excess: '108.8000', corrected: '0.0000', open: '108.8000',
      byMonth: [{ month: '2026-09', excess: '62.8400' }, { month: '2026-10', excess: '45.9600' }],
    });
    expect(await drafts()).toEqual(before);
  });
});

describe('the correction: one draft, in the month the person names, for a person to post in review', () => {
  let draftId: string;
  let entryId: string;

  it('the dry run for November: DR 1135 per meal, CR 1130 108.80, dated 30 November, and nothing written', async () => {
    const plan = await planSplitMealCorrection(scope(), '2026-11');
    expect(plan.payload.entry_date).toBe('2026-11-30');
    expect(plan.payload.lines.map((l) => [l.account_code, l.debit ?? null, l.credit ?? null])).toEqual([
      ['1135', 27.2, null],
      ['1135', 54.4, null],
      ['1135', 27.2, null],
      ['1130', null, 108.8],
    ]);
    expect(plan.total).toBe('108.80');
    expect(await drafts()).toEqual([]);
  });

  it('a first period that starts after the 1st is found by its month (MNE-001-348)', async () => {
    await query(`UPDATE fiscal_periods SET start_date = '2026-12-15' WHERE id = $1`, [f.periodos[12]]);
    const plan = await planSplitMealCorrection(scope(), '2026-12')
      .finally(() => query(`UPDATE fiscal_periods SET start_date = '2026-12-01' WHERE id = $1`, [f.periodos[12]]));
    expect(plan.payload.entry_date).toBe('2026-12-31');
  });

  it('a month before the last one with excess, a month not open, a month unreadable, or no reason: refused, nothing written', async () => {
    expect((await refused(planSplitMealCorrection(scope(), '2026-09'))).messageKey)
      .toEqual({ key: 'ap.split_meal_correction.month_before_excess', params: { month: '2026-09', last: '2026-10' } });
    expect((await refused(planSplitMealCorrection(scope(), 'noviembre'))).messageKey)
      .toEqual({ key: 'ap.split_meal_correction.month_unreadable', params: { value: 'noviembre' } });
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1`, [f.periodos[12]]);
    expect((await refused(draftSplitMealCorrection(scope(), { month: '2026-12', reason: 'into a closed month' }))).messageKey)
      .toEqual({
        key: 'ap.split_meal_correction.period_not_open',
        params: { date: '2026-12-31', period: 'Periodo 12/2026', status: 'hard_close' },
      });
    await query(`UPDATE fiscal_periods SET status = 'open' WHERE id = $1`, [f.periodos[12]]);
    expect((await refused(draftSplitMealCorrection(scope(), { month: '2026-11', reason: '  ' }))).messageKey?.key)
      .toBe('ap.split_meal_correction.reason_required');
    expect(await drafts()).toEqual([]);
  });

  it('two requests at once leave one draft; the other is refused and names it, and nothing is posted', async () => {
    const both = await Promise.allSettled([
      draftSplitMealCorrection(scope(), { month: '2026-11', reason: 'MNE-001-1054 spec, first' }),
      draftSplitMealCorrection(scope(), { month: '2026-11', reason: 'MNE-001-1054 spec, second' }),
    ]);
    const won = both.filter((r) => r.status === 'fulfilled');
    const lost = both.filter((r) => r.status === 'rejected');
    expect([won.length, lost.length]).toEqual([1, 1]);
    draftId = (won[0] as PromiseFulfilledResult<{ draftId: string }>).value.draftId;
    expect(((lost[0] as PromiseRejectedResult).reason as Refusal).messageKey)
      .toEqual({ key: 'ap.split_meal_correction.draft_pending', params: { draft: draftId } });
    expect(await drafts()).toEqual([{ id: draftId, status: 'pending_review' }]);
    expect(await balances()).toEqual([{ code: '1130', balance: '190.40' }, { code: '1135', balance: '-108.80' }]);
  });

  it('posted by a person in review: 1130 holds 81.60 and 1135 0.00, the census names nothing, and a new request says so', async () => {
    const ctx = await resolveEntity(f.entityId);
    entryId = (await approveDraft(ctx, draftId, await resolveReviewer(f.tenantId, email), 'MNE-001-1054 spec')).entryId;
    const entry = await query<{ entry_date: string; status: string }>(
      `SELECT entry_date::text, status FROM journal_entries WHERE id = $1`, [entryId]
    );
    expect(entry.rows[0]).toEqual({ entry_date: '2026-11-30', status: 'posted' });
    expect(await balances()).toEqual([{ code: '1130', balance: '81.60' }, { code: '1135', balance: '0.00' }]);
    const census = await censusSplitMealOvercredit(scope());
    expect(census).toMatchObject({ findings: [], corrected: '108.8000', open: '0.0000' });
    expect((await refused(planSplitMealCorrection(scope(), '2026-11'))).messageKey?.key)
      .toBe('ap.split_meal_correction.nothing_left');
  });

  it('the DIOT of September and October reads the payments, not the correction: the same before and after', async () => {
    for (const month of [9, 10]) {
      expect(await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: month })).toEqual(diotBefore[month]);
    }
    const halvesSept = diotBefore[9].renglones.flatMap((r) => r.documentos).find((d) => d.billId === halves);
    expect(halvesSept).toMatchObject({ ivaPagado: '13.6000' });
  });

  it('the correction reversed, the census names the 108.80 again', async () => {
    await reverseJournalEntry(entryId, f.userId, { reason: 'MNE-001-1054 spec' });
    const census = await censusSplitMealOvercredit(scope());
    expect(census).toMatchObject({ excess: '108.8000', corrected: '0.0000', open: '108.8000' });
    expect(census.findings).toHaveLength(3);
  });
});

describe('what the census does not correct by itself', () => {
  it('a release stored as NULL is named with its reason, not guessed, and left out of the draft', async () => {
    await query('UPDATE payment_applications SET iva_reclass_amount = NULL WHERE bill_id = $1', [later]);
    const census = await censusSplitMealOvercredit(scope());
    const x = census.findings.find((b) => b.billId === later)!;
    expect(x.reasons.map((r) => r.code)).toEqual(['release_not_stored']);
    expect(census.open).toBe('81.6000');
    const plan = await planSplitMealCorrection(scope(), '2026-11');
    expect(plan.payload.lines.map((l) => [l.account_code, l.debit ?? null, l.credit ?? null])).toEqual([
      ['1135', 27.2, null],
      ['1135', 54.4, null],
      ['1130', null, 81.6],
    ]);
  });
});
