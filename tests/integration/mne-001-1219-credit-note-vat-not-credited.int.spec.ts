import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedBill } from './helpers/seeded-bill.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { CASH_RECLASS_PRODUCER, CASH_RECLASS_REFERENCE_PREFIX } from '../../src/services/accounting/iva-cash-basis.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { apReconcile } from '../../src/services/ap/ap-controls.js';
import { unapplyReceivedCreditNote } from '../../src/services/ap/vendor-credit-unapply.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { answerHeldDecision } from '../../src/services/xml-ingestion/decision-answers.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { approveDraft, createDraft, resolveReviewer } from '../../src/ai/draft-service.js';
import { resolveEntity } from '../../src/ai/context.js';

// ============================================================
// MNE-001-1219 (#1075) · THE CREDIT NOTE OF A BILL WHOSE VAT WAS NOT CREDITED
//
// LIVA art. 5o. fr. I: the VAT of an outlay that is not deductible is not
// creditable, and of one partly deductible only in that proportion. LIVA art.
// 7o., third paragraph: a discount lowers the creditable tax by the tax it
// returns. A note on such a bill has no credit to lower, or only its share.
//
// Before, whatever 1135 did not hold for the bill left 1130, which never held
// it. Every bill is 2,000.00 + 320.00 posted from the inbox, unpaid, and every
// note 200.00 + 32.00 = 232.00. Hand figures (the note's credits):
//
//   bar bill        6900 2,320.00                 → 6900 232.00
//   third party     1175 2,320.00                 → 1175 232.00
//   meal, split_85  1135 27.20 · 6100 170.00 · 6900 2,122.80
//                   → 1135 2.72 · 6100 17.00 · 6900 212.28 (a tenth of each)
//   reclassified    a bill of 5,000.00 + 800.00 moved whole to 6900 → 6900 232.00
//
// The 2,088.00 left, paid: the meal releases 27.20 − 2.72 = 24.48 and names
// 320.00 × 0.9 − 24.48 = 263.52 as not creditable; the other two credit 0.00.
// ============================================================

const golden = (name: string) => fs.readFileSync(path.join(__dirname, '..', 'golden', 'cfdi', name), 'utf8');
const NOTE = golden('nota-credito-ppd.xml');
const RELATED = '<cfdi:CfdiRelacionado UUID="22B2B2B2-0002-4B02-8B02-B2B2B2B2B002"/>';
const RFC = 'LIM040404LM8';
const svc = new PreRegistrationService();
type Row = Record<string, unknown>;
interface Bill { id: string; uuid: string }

let f: Fixture;
let email: string;
const vendor = uuidv4();
const thirdPartyVendor = uuidv4();

const rows = async <T extends Row = Row>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

/** The golden PUE as consumption of 2,000.00 + 320.00: a restaurant (90101501) or a bar (90101502). */
const consumption = (key: string): string =>
  golden('pue-recibido.xml').replace('FormaPago="03"', 'FormaPago="04"')
    .replace('Descripcion="Servicio mensual de limpieza de oficinas - agosto 2026"', 'Descripcion="Consumo de alimentos"')
    .replace('ClaveProdServ="76111501"', `ClaveProdServ="${key}"`)
    .replaceAll('3500.00', '2000.00').replaceAll('4060.00', '2320.00').replaceAll('560.00', '320.00');

/** A CFDI under a fresh UUID, posted from the inbox; `answer` settles the third-party question first. */
async function bill(xml: string, answer?: string): Promise<Bill> {
  const uuid = uuidv4().toUpperCase();
  const up = await svc.processXMLUpload(f.entityId, xml.replace(/ UUID="[^"]+"/, ` UUID="${uuid}"`), 'api', f.userId);
  const id = String(up.preRegistration.id);
  await query(`UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`, [id, f.entityId, f.cuentas['6100']]);
  const run = async () => svc.processToAccounting((await rows(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId]))[0], f.userId);
  if (answer) {
    await expect(run()).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    await answerHeldDecision(f.entityId, id, { decision: 'por_cuenta_terceros', answer }, f.userId);
  }
  return { id: ((await run()).bill as { id: string }).id, uuid };
}
const bar = () => bill(consumption('90101502'));
const meal = (issued = '2026-08-12') => bill(consumption('90101501').replace(/ Fecha="[^"]+"/, ` Fecha="${issued}T10:00:00"`));
const thirdParty = () => bill(golden('ask-a-cuenta-terceros.xml'), 'cxc_tercero');

/** The golden note, 200.00 + 32.00 unless said, on `bills`, dated `day`, posted from the inbox: its UUID. */
async function note(bills: Bill[], day: string, { rfc = RFC, subtotal = '200.00', vat = '32.00', total = '232.00' } = {}): Promise<string> {
  const uuid = uuidv4().toUpperCase();
  const up = await svc.processXMLUpload(f.entityId, NOTE.replace('55E5E5E5-0005-4E05-8E05-E5E5E5E5E005', uuid)
    .replace(RELATED, bills.map((b) => `<cfdi:CfdiRelacionado UUID="${b.uuid}"/>`).join(''))
    .replace('CON850101AB3', rfc).replace('Folio="501"', `Folio="${uuid.slice(0, 8)}"`).replaceAll('2026-08-20', day)
    .replaceAll('2320.00', total).replaceAll('2000.00', subtotal).replaceAll('"320.00"', `"${vat}"`), 'manual_upload', f.userId);
  await svc.processToAccounting(up.preRegistration, f.userId);
  return uuid;
}

const LINES = `(SELECT array_agg(a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2)
                                 ORDER BY a.code COLLATE "C") FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
                 WHERE l.journal_entry_id = je.id)`;
/** The lines of the note's entry on a bill, as `code debit/credit`. */
const noteLines = async (uuid: string, b: Bill) => (await rows<{ lines: string[] }>(
  `SELECT ${LINES} AS lines FROM journal_entries je
    WHERE je.entity_id = $1 AND je.source_type = 'vendor_credit_note' AND je.reference = $2 AND je.source_id = $3`,
  [f.entityId, uuid, b.id]
))[0].lines;
const entryLines = async (entryId: string) =>
  (await rows<{ lines: string[] }>(`SELECT ${LINES} AS lines FROM journal_entries je WHERE je.id = $1 AND je.entity_id = $2`, [entryId, f.entityId]))[0].lines;
const billLines = async (b: Bill) =>
  entryLines((await rows<{ e: string }>(`SELECT journal_entry_id AS e FROM bills WHERE id = $1 AND entity_id = $2`, [b.id, f.entityId]))[0].e);
const balanceOf = async (b: Bill) =>
  (await rows(`SELECT status, amount_due::numeric(19,2)::text AS due FROM bills WHERE id = $1 AND entity_id = $2`, [b.id, f.entityId]))[0];

/** Pays `amount` of the bill: the VAT lines of the payment's entry. */
async function pay(b: Bill, amount: string, date: string, counterpartyId = vendor): Promise<string[]> {
  const paid = await recordVendorPayment(
    { entityId: f.entityId, counterpartyId, paymentAmount: amount, paymentDate: date, paymentMethod: 'spei',
      applications: [{ documentId: b.id, amountApplied: amount }] },
    f.userId
  );
  return (await entryLines(paid.journalEntry!.id)).filter((l) => /^113[05] /.test(l));
}
const answer = async (key: string, value: string) => {
  await reopenPolicy(scope(), key, 'it@example.test').catch(() => undefined);
  await resolvePolicy(scope(), key, value, email);
};

/** The DIOT and the IVA paper of a month of 2026, with what both say about 1130. */
async function month(n: number) {
  const diot = await construirDiot({ ...scope(), anio: 2026, mes: n });
  const paper = await buildIvaWorkpaper({ ...scope(), year: 2026, month: n });
  return {
    diot, paper,
    docs: (b: Bill) => diot.renglones.flatMap((r) => r.documentos).filter((d) => d.billId === b.id),
    codes: [...diot.hallazgos, ...paper.findings].map((h) => h.codigo),
    credited: [diot.totales.ivaAcreditablePagado, paper.figures.creditable.tasa16.iva, paper.ledger.iva_acreditable],
  };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1219 credit note of VAT not credited');
  email = (await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]))[0].email;
  await seedPolicies(scope());
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, tipo_tercero, tipo_operacion)
     VALUES ($1, $2, 'V-1219', 'Limpieza Corporativa del Centro SA de CV', $3, 'rfc', 'MXN', $4, '04', '03'),
            ($5, $2, 'V-1219T', 'Gestoria Integral del Centro SA de CV', 'GIC050505GI5', 'rfc', 'MXN', $4, '04', '03')`,
    [vendor, f.entityId, RFC, f.userId, thirdPartyVendor]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the note leaves the accounts its bill was booked to', () => {
  it('whole · a bar bill: the 32.00 leaves 6900 with the 200.00, and nothing is credited or taken back', async () => {
    const b = await bar();
    expect(await billLines(b)).toEqual(['2110 0.00/2320.00', '6900 2320.00/0.00']);
    const uuid = await note([b], '2026-09-05');
    expect(await noteLines(uuid, b)).toEqual(['2110 232.00/0.00', '6900 0.00/232.00']);
    expect(await balanceOf(b)).toEqual({ status: 'posted', due: '2088.00' });
    expect(await pay(b, '2088.00', '2026-09-20')).toEqual([]);

    const september = await month(9);
    expect(september.credited).toEqual(['0.0000', '0.0000', '0.0000']);
    // The payment is already net of the note: 2,000.00 and 320.00 by nine tenths, all of it not creditable.
    expect(september.docs(b)).toMatchObject([{ ivaPagado: '0.0000', nonCreditableVat: '288.0000', desglose: { tasa16: { base: '1800.0000' } } }]);
    // The note does have VAT, so it is not named as one without.
    expect(september.codes).toEqual(expect.not.arrayContaining(['DIOT-CREDIT-NOTE-WITHOUT-VAT', 'DIOT-IVA-CABECERA', 'IVA-WP-CREDITABLE-VS-LEDGER']));
  }, 120_000);

  it('third party · a bill owed by a third party: 1175 goes down by the whole 232.00', async () => {
    const b = await thirdParty();
    expect(await billLines(b)).toEqual(['1175 2320.00/0.00', '2110 0.00/2320.00']);
    const uuid = await note([b], '2026-10-05', { rfc: 'GIC050505GI5' });
    expect(await noteLines(uuid, b)).toEqual(['1175 0.00/232.00', '2110 232.00/0.00']);
    expect(await pay(b, '2088.00', '2026-10-20', thirdPartyVendor)).toEqual([]);
    const october = await month(10);
    expect(october.credited).toEqual(['0.0000', '0.0000', '0.0000']);
    expect(october.diot.hallazgos.filter((h) => h.codigo === 'DIOT-THIRD-PARTY-LEFT-OUT')).toHaveLength(2);
    await answer('diot_third_party_vat', 'declare_not_creditable');
    const declared = await month(10);
    expect(declared.docs(b)).toMatchObject([{ ivaPagado: '0.0000', nonCreditableVat: '288.0000' }]);
    expect(declared.codes).not.toContain('DIOT-CREDIT-NOTE-WITHOUT-VAT');
  }, 120_000);

  it('split · a restaurant meal: a tenth of each of its three accounts, and the payment releases the 24.48 left', async () => {
    const b = await meal();
    expect(await billLines(b)).toEqual(['1135 27.20/0.00', '2110 0.00/2320.00', '6100 170.00/0.00', '6900 2122.80/0.00']);
    const uuid = await note([b], '2026-11-05');
    expect(await noteLines(uuid, b)).toEqual(['1135 0.00/2.72', '2110 232.00/0.00', '6100 0.00/17.00', '6900 0.00/212.28']);
    expect(await pay(b, '2088.00', '2026-11-20')).toEqual(['1130 24.48/0.00', '1135 0.00/24.48']);
    const november = await month(11);
    expect(november.credited).toEqual(['24.4800', '24.4800', '24.4800']);
    expect(november.docs(b)).toMatchObject([{ ivaPagado: '24.4800', nonCreditableVat: '263.5200' }]);
    expect(november.codes).toEqual(expect.not.arrayContaining(['DIOT-IVA-CABECERA', 'IVA-WP-CREDITABLE-VS-LEDGER']));
  }, 120_000);

  it('reclassified · a bill moved to 6900 after it was half paid: the note leaves 6900, not 6100 or 1130', async () => {
    const b = { id: uuidv4(), uuid: uuidv4().toUpperCase() };
    await query(
      `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, cfdi_uuid, subtotal, tax_amount, total_amount,
         amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, terms)
       VALUES ($1,$2,'BILL-1219-R',$3,'INV-1219-R',$4,5000,800,5800,5800,0,'MXN','2026-06-05','2026-06-05','draft',$5,'PUE')`,
      [b.id, f.entityId, vendor, b.uuid, f.userId]
    );
    await query(
      `INSERT INTO bill_lines (bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
       VALUES ($1,1,$2,'Servicio',1,5000,5000,800,5800)`,
      [b.id, f.cuentas['6100']]
    );
    await approveBill(b.id, f.userId, { entityId: f.entityId });
    await pay(b, '2900.00', '2026-06-10');
    // The draft the AP door writes since MNE-001-1189: half of the VAT was released to 1130.
    const draft = await createDraft(scope(), {
      payload: {
        entry_date: '2026-06-10', description: 'Reclassify to non-deductible (synthetic)', reference: `${CASH_RECLASS_REFERENCE_PREFIX}${b.id}`,
        lines: [{ account_code: '1130', credit: 400 }, { account_code: '1135', credit: 400 }, { account_code: '6100', credit: 5000 }, { account_code: '6900', debit: 5800 }],
      },
      confidence: 1, reasoning: 'MNE-001-1219 spec', model: CASH_RECLASS_PRODUCER,
    });
    await approveDraft(await resolveEntity(f.entityId), draft.id, await resolveReviewer(f.tenantId, email), 'MNE-001-1219 spec');
    const uuid = await note([b], '2026-06-15');
    expect(await noteLines(uuid, b)).toEqual(['2110 232.00/0.00', '6900 0.00/232.00']);
    expect((await month(6)).paper.ledger.iva_acreditable).toBe('0.0000');
  }, 120_000);
});

describe('several notes, several bills and the undo', () => {
  it('a meal half paid and closed by two notes leaves nothing in 1135, and 1130 keeps the 13.60 paid', async () => {
    // Issued in the month it is paid: a later CFDI would not credit it (MNE-001-1325).
    const b = await meal('2026-05-02');
    expect(await pay(b, '1160.00', '2026-05-04')).toEqual(['1130 13.60/0.00', '1135 0.00/13.60']);
    const first = await note([b], '2026-05-05', { subtotal: '333.33', vat: '53.33', total: '386.66' });
    const last = await note([b], '2026-05-06', { subtotal: '666.67', vat: '106.67', total: '773.34' });
    const vat = async (uuid: string) => (await noteLines(uuid, b)).filter((l) => /^113[05] /.test(l));
    // Cumulative targets of 27.20: at 1,546.66 of 2,320.00, 18.13; so 4.53, and 9.07 for the rest.
    expect([await vat(first), await vat(last)]).toEqual([['1135 0.00/4.53'], ['1135 0.00/9.07']]);
    expect(await balanceOf(b)).toEqual({ status: 'paid', due: '0.00' });
    expect((await month(5)).credited).toEqual(['13.6000', '13.6000', '13.6000']);
  }, 120_000);

  it('a note over a meal and a bill whose VAT sits in 1130: each share leaves its own bill\'s accounts, and no paper is blocked', async () => {
    await answer('received_credit_note_spread', 'pro_rata_by_total');
    const split = await meal();
    const seeded = await seedBill(f, { vendorId: vendor, method: 'PUE', vatCode: '1130', date: '2026-04-02', subtotal: '2000.00', vat: '320.00' });
    const uuid = await note([split, seeded], '2026-04-10', { subtotal: '400.00', vat: '64.00', total: '464.00' });
    expect(await noteLines(uuid, split)).toEqual(['1135 0.00/2.72', '2110 232.00/0.00', '6100 0.00/17.00', '6900 0.00/212.28']);
    expect(await noteLines(uuid, seeded)).toEqual(['1130 0.00/32.00', '2110 232.00/0.00', '6100 0.00/200.00']);
    const april = await month(4);
    expect(april.credited).toEqual(['288.0000', '288.0000', '288.0000']);
    expect(april.diot.totales.desglose.tasa16.base).toBe('1800.0000');
    expect(april.codes).toEqual(expect.not.arrayContaining(['DIOT-IVA-CABECERA', 'IVA-WP-CREDITABLE-VS-LEDGER']));
  }, 120_000);

  it('undone, the mirror gives each account back what the note took and the bill owes 2,320.00 again', async () => {
    const b = await meal();
    const uuid = await note([b], '2026-08-25');
    const undone = await unapplyReceivedCreditNote(f.entityId, { note: uuid, billId: b.id, reason: 'synthetic', date: '2026-08-26' }, f.userId);
    expect((await entryLines(undone.mirror.id))).toEqual(['1135 2.72/0.00', '2110 0.00/232.00', '6100 17.00/0.00', '6900 212.28/0.00']);
    expect(await balanceOf(b)).toMatchObject({ due: '2320.00' });
    expect(await pay(b, '2320.00', '2026-08-28')).toEqual(['1130 27.20/0.00', '1135 0.00/27.20']);
    expect(await apReconcile(f.entityId)).toMatchObject({ cuadra: true, partidas: [] });
  }, 120_000);
});

// MNE-001-898, part 2: the same bills, already paid. What the note gives back is a balance with the vendor (1150).
describe('a note on one of these bills once it is paid', () => {
  it('leaves the accounts of its bill, credits back only what 1130 holds, and the DIOT names it', async () => {
    const [whole, split] = [await bar(), await meal()];
    await pay(whole, '2320.00', '2026-12-05');
    expect(await pay(split, '2320.00', '2026-12-05')).toEqual(['1130 27.20/0.00', '1135 0.00/27.20']);
    expect(await noteLines(await note([whole], '2026-12-10'), whole)).toEqual(['1150 232.00/0.00', '6900 0.00/232.00']);
    const tenth = ['1130 0.00/2.72', '1150 232.00/0.00', '6100 0.00/17.00', '6900 0.00/212.28'];
    expect(await noteLines(await note([split], '2026-12-10'), split)).toEqual(tenth);
    // The rest of the meal, given back whole: 27.20 leaves 1130 with the two notes, to the cent.
    const rest = await noteLines(await note([split], '2026-12-11', { subtotal: '1800.00', vat: '288.00', total: '2088.00' }), split);
    expect(rest).toEqual(['1130 0.00/24.48', '1150 2088.00/0.00', '6100 0.00/153.00', '6900 0.00/1910.52']);
    const december = await month(12);
    expect(december.credited).toEqual(['0.0000', '0.0000', '0.0000']);
    expect(december.diot.hallazgos.filter((h) => h.codigo === 'DIOT-CREDIT-NOTE-ON-PAID-BILL')).toHaveLength(3);
    expect(december.codes).toEqual(expect.not.arrayContaining(['DIOT-CREDIT-NOTE-WITHOUT-VAT', 'DIOT-IVA-CABECERA', 'IVA-WP-CREDITABLE-VS-LEDGER']));
    expect(await apReconcile(f.entityId)).toMatchObject({ cuadra: true, partidas: [] });
  }, 120_000);
});

describe('received_credit_note_cost = purchase_returns moves the cost, never the VAT', () => {
  beforeAll(() => answer('received_credit_note_cost', 'purchase_returns'));
  afterAll(() => answer('received_credit_note_cost', 'bill_accounts'));

  it('the 200.00 goes to 5200; the VAT not credited leaves 6900, and what a third party owes is no cost', async () => {
    const [whole, split, owed] = [await bar(), await meal(), await thirdParty()];
    expect(await noteLines(await note([whole], '2026-07-05'), whole)).toEqual(['2110 232.00/0.00', '5200 0.00/200.00', '6900 0.00/32.00']);
    expect(await noteLines(await note([split], '2026-07-05'), split))
      .toEqual(['1135 0.00/2.72', '2110 232.00/0.00', '5200 0.00/200.00', '6900 0.00/29.28']);
    expect(await noteLines(await note([owed], '2026-07-05', { rfc: 'GIC050505GI5' }), owed)).toEqual(['1175 0.00/232.00', '2110 232.00/0.00']);
  }, 120_000);
});
