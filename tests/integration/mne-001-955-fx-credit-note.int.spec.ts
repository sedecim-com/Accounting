import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, bankAccountIn, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { issueInvoice } from '../../src/services/ar/invoice-service.js';
import { applyCreditNote, createCreditNote, issueCreditNote } from '../../src/services/ar/credit-note-service.js';
import { recordCustomerPayment } from '../../src/services/payments/payment-service.js';
import { arReconcile } from '../../src/services/ar/ar-controls.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { generarPolizas } from '../../src/services/sat/anexo24/polizas-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-955 (#1066), part 2 of 3 · A CUSTOMER CREDIT NOTE IN A FOREIGN
// CURRENCY POSTS AT THE RATE OF ITS INVOICE.
//
// Until now `credit-note issue` refused it (FX_CREDIT_NOTE_NOT_WIRED). The note
// lowers a receivable that was born at its invoice's rate, so it is converted
// at that rate, whatever the rate of its own day, and every line keeps its
// dollars (NIF B-15). Hand figures: invoices of USD 1,000.00 + 160.00 issued on
// 1 June at a published 17.50; notes dated 20 June, when 18.40 was published
// (the rate the note does NOT take); collections on 25 June at 18.30. Every
// party is synthetic.
// ============================================================

const INVOICE_DAY = '2026-06-01';
const NOTE_DAY = '2026-06-20';
const COLLECTION_DAY = '2026-06-25';
const NOT_WIRED = 'FX_CREDIT_NOTE_NOT_WIRED';
const NOTE_UUID = uuidv4().toUpperCase();

let f: Fixture;
let customerId: string;

apartarCatalogos('exchange_rates');

/** A USD invoice of 1,000.00 + 160.00 with method `terms`, issued on INVOICE_DAY at 17.50 unless `draft`. */
async function usdInvoice(terms: 'PUE' | 'PPD', opts: { draft?: boolean } = {}): Promise<{ id: string; number: string }> {
  const id = uuidv4();
  const number = `INV-955-${id.slice(0, 8)}`;
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount,
       total_amount, amount_due, currency_code, exchange_rate, invoice_date, due_date, status, terms, created_by)
     VALUES ($1,$2,$3,$4,1000,160,1160,1160,'USD','1.0000000000',$5,$5,'draft',$6,$7)`,
    [id, f.entityId, number, customerId, INVOICE_DAY, terms, f.userId]
  );
  await query(
    `INSERT INTO invoice_lines (id, invoice_id, line_number, description, quantity, unit_price,
       revenue_account_id, tax_amount, line_amount, total_amount, tipo_factor, tax_rate)
     VALUES ($1,$2,1,'Servicio exportado',1,1000,$3,160,1000,1160, 'tasa', 16)`,
    [uuidv4(), id, f.cuentas['4100']]
  );
  if (!opts.draft) await issueInvoice(id, f.userId, { entityId: f.entityId });
  return { id, number };
}

/** A draft note on NOTE_DAY, on `invoiceId` or, with null, on the customer alone. */
const draftNote = (
  invoiceId: string | null, subtotal: string, tax: string, type = 'descuento', cfdiUuid: string | null = null,
  relatesTo: string | null = null
) =>
  createCreditNote(
    {
      entity_id: f.entityId, customer_id: invoiceId ? undefined : customerId, invoice_id: invoiceId,
      type, subtotal, tax_amount: tax, currency_code: invoiceId ? undefined : 'USD', credit_date: NOTE_DAY,
      cfdi_uuid: cfdiUuid, relates_to_uuid: relatesTo,
    },
    f.userId
  );

/** The whole `amount` collected on COLLECTION_DAY at 18.30, into the banco role through a USD account (#1506). */
const collect = async (invoiceId: string, amount: string) =>
  recordCustomerPayment(
    {
      entityId: f.entityId, paymentAmount: amount, paymentDate: COLLECTION_DAY, paymentMethod: 'spei',
      bankAccountId: await bankAccountIn(f), applications: [{ documentId: invoiceId, amountApplied: amount }],
    },
    f.userId
  );

/** Every line of an entry: `code DR|CR amount` and, when it keeps one, `currency foreign @ rate`. */
async function linesOf(entryId: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' ||
            CASE WHEN COALESCE(l.debit_amount, 0) > 0 THEN 'DR ' || l.debit_amount::numeric(19,2)
                 ELSE 'CR ' || l.credit_amount::numeric(19,2) END ||
            COALESCE(' ' || l.currency_code || ' ' || COALESCE(l.foreign_debit, l.foreign_credit)::numeric(19,2)
                     || ' @ ' || trim(trailing '.' from trim(trailing '0' from l.exchange_rate::text)), '') AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1
      ORDER BY a.code COLLATE "C", l.debit_amount NULLS LAST`,
    [entryId]
  );
  return rows.map((r) => r.line);
}

/** What the receivable control holds of `entries`, in pesos and in dollars. */
async function receivableOf(entries: string[]): Promise<{ mxn: string; usd: string }> {
  const { rows: [r] } = await query<{ mxn: string; usd: string }>(
    `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS mxn,
            COALESCE(SUM(COALESCE(l.foreign_debit, 0) - COALESCE(l.foreign_credit, 0)), 0)::numeric(19,2)::text AS usd
       FROM journal_entry_lines l
      WHERE l.journal_entry_id = ANY($1::uuid[]) AND l.account_id = $2`,
    [entries, f.roles.cxc]
  );
  return r;
}

const entryOfInvoice = async (id: string): Promise<string> =>
  (await query<{ e: string }>('SELECT journal_entry_id AS e FROM invoices WHERE id = $1', [id])).rows[0].e;

/** A refusal that posted nothing: the same entries, and the note still a draft without one. */
async function refusedWithNothingPosted(noteId: string): Promise<AppError> {
  const count = async () =>
    (await query<{ n: number }>('SELECT count(*)::int AS n FROM journal_entries WHERE entity_id = $1', [f.entityId])).rows[0].n;
  const before = await count();
  const e = await issueCreditNote(f.entityId, noteId, f.userId).catch((x: unknown) => x);
  expect(e).toBeInstanceOf(AppError);
  expect(await count()).toBe(before);
  const { rows: [note] } = await query<{ status: string; journal_entry_id: string | null }>(
    'SELECT status, journal_entry_id FROM credit_notes WHERE id = $1', [noteId]
  );
  expect(note).toEqual({ status: 'draft', journal_entry_id: null });
  return e as AppError;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-955 part 2 · USD credit notes');
  await seedPolicies({ tenantId: f.tenantId });
  for (const [day, rate] of [[INVOICE_DAY, '17.5000'], [NOTE_DAY, '18.4000'], [COLLECTION_DAY, '18.3000']]) {
    await fijarTipo({ par: exigirPar('USD/MXN'), fecha: day, tasa: rate, fuente: 'dof', creadoPor: f.userId });
  }
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'C-955','Cliente de exportación','XEXX010101000','rfc','USD',$3)`,
    [customerId, f.entityId, f.userId]
  );
});

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('MNE-001-955 part 2 · a USD credit note posts at its invoice\'s rate', () => {
  it('on a PUE invoice: DR 4400 1,750.00, DR 2120 280.00, CR 1120 2,030.00, each with its dollars at 17.50, not 18.40', async () => {
    const invoice = await usdInvoice('PUE');
    const note = await draftNote(invoice.id, '100.00', '16.00', 'descuento', NOTE_UUID);
    const issued = await issueCreditNote(f.entityId, note.id, f.userId);
    expect(await linesOf(issued.journalEntry!.id)).toEqual([
      '1120 CR 2030.00 USD 116.00 @ 17.5',
      '2120 DR 280.00 USD 16.00 @ 17.5',
      '4400 DR 1750.00 USD 100.00 @ 17.5',
    ]);
    expect(issued.journalEntry!.description).toContain('USD 116.0000 @ 17.5');

    // Applied, the invoice owes USD 1,044.00; the receivable still squares with its subledger.
    await applyCreditNote(f.entityId, note.id, [{ invoiceId: invoice.id, amount: '116.00' }], f.userId);
    expect((await arReconcile(f.entityId)).balanced).toBe(true);

    // Collected in full at 18.30: AR leaves at 17.50 (18,270.00), and the invoice's receivable ends at zero in both.
    const receipt = await collect(invoice.id, '1044.00');
    const collection = receipt.journalEntry!.id;
    expect(await linesOf(collection)).toContain('1120 CR 18270.00 USD 1044.00 @ 17.5');
    expect(await receivableOf([await entryOfInvoice(invoice.id), issued.journalEntry!.id, collection]))
      .toEqual({ mxn: '0.00', usd: '0.00' });
  });

  it('on an uncollected PPD invoice: its 16.00 of VAT leaves 2125 at 17.50 (280.00), and the collection releases the rest', async () => {
    const invoice = await usdInvoice('PPD');
    const note = await draftNote(invoice.id, '100.00', '16.00');
    const issued = await issueCreditNote(f.entityId, note.id, f.userId);
    expect(await linesOf(issued.journalEntry!.id)).toEqual([
      '1120 CR 2030.00 USD 116.00 @ 17.5',
      '2125 DR 280.00 USD 16.00 @ 17.5',
      '4400 DR 1750.00 USD 100.00 @ 17.5',
    ]);
    await applyCreditNote(f.entityId, note.id, [{ invoiceId: invoice.id, amount: '116.00' }], f.userId);

    // USD 1,044.00 collected: 2125 gives up the other 144.00 at 17.50 (2,520.00, 2,800.00 in all), caused at 18.30.
    const receipt = await collect(invoice.id, '1044.00');
    const collection = receipt.journalEntry!.id;
    const lines = await linesOf(collection);
    expect(lines).toContain('2125 DR 2520.00 USD 144.00 @ 17.5');
    expect(lines).toContain('2120 CR 2635.20 USD 144.00 @ 18.3');

    // The IVA paper of June reads the note's 280.00 on 2125 as what the invoice had parked, in pesos.
    const june = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 6 });
    expect(june.findings.filter((h) => h.codigo === 'IVA-WP-CREDIT-NOTE-AFTER-COLLECTION').map((h) => h.documentId))
      .not.toContain(note.id);
  });

  it('the Anexo 24 vouchers of June declare its CFDI in USD with TipCamb 17.5, the rate its entry used', async () => {
    const june = await generarPolizas(f.entityId, { periodo: f.periodos[6], solicitud: { tipo: 'AF', numOrden: 'ABC1234567/26' }, dryRun: true });
    expect(june.xml).toContain(`UUID_CFDI="${NOTE_UUID}" RFC="XEXX010101000" MontoTotal="116.00" Moneda="USD" TipCamb="17.5"/>`);
  });

  it('the cent the conversion leaves goes where fx_conversion_cent_difference says: CR 4320 0.01 by default', async () => {
    // 100.03 × 17.5 = 1,750.525 → 1,750.53; 16.01 × 17.5 = 280.175 → 280.18; 116.04 × 17.5 = 2,030.70.
    const invoice = await usdInvoice('PUE');
    const note = await draftNote(invoice.id, '100.03', '16.01');
    const issued = await issueCreditNote(f.entityId, note.id, f.userId);
    expect(await linesOf(issued.journalEntry!.id)).toEqual([
      '1120 CR 2030.70 USD 116.04 @ 17.5',
      '2120 DR 280.18 USD 16.01 @ 17.5',
      '4320 CR 0.01',
      '4400 DR 1750.53 USD 100.03 @ 17.5',
    ]);
  });
});

describe('MNE-001-955 part 2 · what still refuses, by key, posting nothing', () => {
  it('a USD note with no invoice: it has no rate to post at', async () => {
    // #1513: a note with VAT and no invoice names the CFDI it lowers.
    const note = await draftNote(null, '100.00', '16.00', 'descuento', null, '3F2504E0-4F89-11D3-9A0C-0305E82C3301');
    const e = await refusedWithNothingPosted(note.id);
    expect(e.code).toBe(NOT_WIRED);
    expect(e.messageKey?.key).toBe('error.FX_CREDIT_NOTE_NOT_WIRED.no_invoice');
    expect(e.message).toContain('--invoice');
  });

  it('a USD advance note: the advance keeps the rate it was collected at, not its invoice\'s', async () => {
    const invoice = await usdInvoice('PUE');
    const note = await draftNote(invoice.id, '100.00', '16.00', 'anticipo');
    const e = await refusedWithNothingPosted(note.id);
    expect(e.code).toBe(NOT_WIRED);
    expect(e.messageKey?.key).toBe('error.FX_CREDIT_NOTE_NOT_WIRED.advance');
  });

  it('a USD note on an invoice never posted converted: its 1.0 capture rate is no rate', async () => {
    const invoice = await usdInvoice('PUE', { draft: true });
    const note = await draftNote(invoice.id, '100.00', '16.00');
    const e = await refusedWithNothingPosted(note.id);
    expect(e.code).toBe(NOT_WIRED);
    expect(e.messageKey?.key).toBe('error.FX_CREDIT_NOTE_NOT_WIRED.invoice_rate');
    expect(e.message).toContain(invoice.number);
  });

  it('a USD note whose VAT a collection already caused: 2125 keeps 140.00 and the note gives back 280.00', async () => {
    // USD 1,102.00 collected releases 152.00 × 17.50 = 2,660.00 of the 2,800.00 parked; 140.00 (USD 8.00) is left.
    const invoice = await usdInvoice('PPD');
    await collect(invoice.id, '1102.00');
    const note = await draftNote(invoice.id, '100.00', '16.00');
    const e = await refusedWithNothingPosted(note.id);
    expect(e.code).toBe(NOT_WIRED);
    expect(e.messageKey?.key).toBe('error.FX_CREDIT_NOTE_NOT_WIRED.vat_caused');
    expect(e.message).toContain('280.00');
    expect(e.message).toContain('140.00');
  });

  it('after all of it, the receivable control still squares with its subledger', async () => {
    expect((await arReconcile(f.entityId)).balanced).toBe(true);
  });
});

// ============================================================
// The rounding a note leaves on the receivable. The note credits q(note × rate) and the cash credits
// q(cash × rate), telescoped over its tranches; the invoice was born at q(total × rate). The two halves can
// miss the whole by a cent, and the tranche that closes the invoice must take what the receivable still
// holds, so the cent lands on 4320 / 6320 and never stays on 1120. Hand figures per case below.
// ============================================================
describe('MNE-001-955 part 2 · after a note and the last collection, the invoice leaves nothing on 1120 or 2125', () => {
  const RATES: Array<[string, string]> = [
    ['2026-07-01', '17.4567'], ['2026-07-10', '18.1000'], ['2026-07-20', '18.3000'],
    ['2026-08-03', '17.4003'], ['2026-08-10', '18.1000'], ['2026-08-20', '18.3000'],
  ];
  beforeAll(async () => {
    for (const [day, rate] of RATES) {
      await fijarTipo({ par: exigirPar('USD/MXN'), fecha: day, tasa: rate, fuente: 'dof', creadoPor: f.userId });
    }
  });

  /** A USD invoice of `subtotal` + `vat`, issued on `day` at that day's rate. */
  async function invoiceOn(day: string, subtotal: string, vat: string, terms: 'PUE' | 'PPD'): Promise<{ id: string; entry: string }> {
    const id = uuidv4();
    const total = (Number(subtotal) + Number(vat)).toFixed(2);
    await query(
      `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount,
         total_amount, amount_due, currency_code, exchange_rate, invoice_date, due_date, status, terms, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7,'USD','1.0000000000',$8,$8,'draft',$9,$10)`,
      [id, f.entityId, `INV-955R-${id.slice(0, 8)}`, customerId, subtotal, vat, total, day, terms, f.userId]
    );
    await query(
      `INSERT INTO invoice_lines (id, invoice_id, line_number, description, quantity, unit_price,
         revenue_account_id, tax_amount, line_amount, total_amount, tipo_factor, tax_rate)
       VALUES ($1,$2,1,'Servicio exportado',1,$3,$4,$5,$3,$6, 'tasa', CASE WHEN $5::numeric > 0 THEN 16 ELSE 0 END)`,
      [uuidv4(), id, subtotal, f.cuentas['4100'], vat, total]
    );
    await issueInvoice(id, f.userId, { entityId: f.entityId });
    return { id, entry: await entryOfInvoice(id) };
  }

  /** A note on `invoiceId` dated `day`, issued and applied whole; its entry. */
  async function noteOn(invoiceId: string, day: string, subtotal: string, vat: string): Promise<string> {
    const note = await createCreditNote(
      { entity_id: f.entityId, invoice_id: invoiceId, type: 'descuento', subtotal, tax_amount: vat, credit_date: day },
      f.userId
    );
    const issued = await issueCreditNote(f.entityId, note.id, f.userId);
    const total = (Number(subtotal) + Number(vat)).toFixed(2);
    await applyCreditNote(f.entityId, note.id, [{ invoiceId, amount: total }], f.userId);
    return issued.journalEntry!.id;
  }

  /** `amount` collected on `day` at that day's rate; its entry. */
  async function collectOn(invoiceId: string, day: string, amount: string): Promise<string> {
    const r = await recordCustomerPayment(
      {
        entityId: f.entityId, paymentAmount: amount, paymentDate: day, paymentMethod: 'spei',
        bankAccountId: await bankAccountIn(f), applications: [{ documentId: invoiceId, amountApplied: amount }],
      },
      f.userId
    );
    return r.journalEntry!.id;
  }

  /** What `role` holds of `entries`, in pesos and in dollars. */
  async function heldOn(role: string, entries: string[]): Promise<{ mxn: string; usd: string }> {
    const { rows: [r] } = await query<{ mxn: string; usd: string }>(
      `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS mxn,
              COALESCE(SUM(COALESCE(l.foreign_debit, 0) - COALESCE(l.foreign_credit, 0)), 0)::numeric(19,2)::text AS usd
         FROM journal_entry_lines l
        WHERE l.journal_entry_id = ANY($1::uuid[]) AND l.account_id = $2`,
      [entries, f.roles[role]]
    );
    return r;
  }

  /** How many lines the entries put on the FX accounts. */
  async function fxLines(entries: string[]): Promise<number> {
    const fx = await query<{ n: number }>(
      `SELECT count(*)::int AS n FROM journal_entry_lines l
        WHERE l.journal_entry_id = ANY($1::uuid[]) AND l.account_id = ANY($2::uuid[])`,
      [entries, [f.roles.utilidad_cambiaria, f.roles.perdida_cambiaria]]
    );
    return fx.rows[0].n;
  }

  it('(a) PPD 33.33 + 5.33 at 17.4567, a note of 11.11 + 1.78, then 10.00 at 18.10 and 15.77 at 18.30', async () => {
    // Born: 1120 DR 674.88 (q(38.66 × 17.4567) = q(674.876022)), 2125 CR 93.04 (q(5.33 × 17.4567)).
    // Note: 1120 CR 225.02 (q(12.89 × 17.4567)), 2125 DR 31.07 (q(1.78 × 17.4567)).
    // Cash: 1120 CR 174.57 + 275.29 (telescoped to q(25.77 × 17.4567) = 449.86); 674.88 − 225.02 − 449.86 = 0.
    const invoice = await invoiceOn('2026-07-01', '33.33', '5.33', 'PPD');
    const note = await noteOn(invoice.id, '2026-07-05', '11.11', '1.78');
    const first = await collectOn(invoice.id, '2026-07-10', '10.00');
    const last = await collectOn(invoice.id, '2026-07-20', '15.77');
    const entries = [invoice.entry, note, first, last];
    expect(await heldOn('cxc', entries)).toEqual({ mxn: '0.00', usd: '0.00' });
    expect(await heldOn('iva_trasladado_no_cobrado', entries)).toEqual({ mxn: '0.00', usd: '0.00' });
    expect(await fxLines([first, last])).toBeGreaterThan(0);
  });

  it('(b) PUE 100.00 + 16.00 at 17.4003, a note of 33.33 + 5.33, then 40.00 and 37.34: the cent leaves 1120 into the realized difference', async () => {
    // Born: 1120 DR q(116 × 17.4003) = q(2,018.4348) = 2,018.43.
    // Note: 1120 CR q(38.66 × 17.4003) = q(672.695598) = 672.70.
    // Cash: q(40 × 17.4003) = 696.01, then q(77.34 × 17.4003) − 696.01 = q(1,345.739202) − 696.01 = 649.73.
    // 672.70 + 696.01 + 649.73 = 2,018.44: telescoping the cash alone would leave 1120 at −0.01.
    const invoice = await invoiceOn('2026-08-03', '100.00', '16.00', 'PUE');
    const note = await noteOn(invoice.id, '2026-08-05', '33.33', '5.33');
    const first = await collectOn(invoice.id, '2026-08-10', '40.00');
    const last = await collectOn(invoice.id, '2026-08-20', '37.34');
    const entries = [invoice.entry, note, first, last];
    expect(await heldOn('cxc', entries)).toEqual({ mxn: '0.00', usd: '0.00' });
    // 2120 keeps the invoice's VAT less the note's, each at 17.4003: q(16 × r) − q(5.33 × r) = 278.40 − 92.74.
    expect(await heldOn('iva_trasladado', entries)).toEqual({ mxn: '-185.66', usd: '-10.67' });
    // The last tranche: CR 1120 649.73 (USD 37.34 @ 17.4003), and DR 1120 0.01 without origin, because 1120 holds
    // 2,018.43 − 672.70 − 696.01 = 649.72; the bank's q(37.34 × 18.30) = 683.32 less 649.72 is 33.60 of gain.
    expect(await linesOf(last)).toEqual(expect.arrayContaining([
      '1120 CR 649.73 USD 37.34 @ 17.4003', '1120 DR 0.01', '4320 CR 33.60',
    ]));
  });

  it('(c) as (a), with the note after the first collection, while the rest of its VAT is still parked', async () => {
    const invoice = await invoiceOn('2026-07-01', '33.33', '5.33', 'PPD');
    const first = await collectOn(invoice.id, '2026-07-10', '10.00');
    const note = await noteOn(invoice.id, '2026-07-12', '11.11', '1.78');
    const last = await collectOn(invoice.id, '2026-07-20', '15.77');
    const entries = [invoice.entry, first, note, last];
    expect(await heldOn('cxc', entries)).toEqual({ mxn: '0.00', usd: '0.00' });
    expect(await heldOn('iva_trasladado_no_cobrado', entries)).toEqual({ mxn: '0.00', usd: '0.00' });
  });

  it('(d) as (a), collected 1.12 then 24.65: 2125 still holds 59.27, which no USD amount at 17.4567 reproduces', async () => {
    // 2125 after the note and 1.12: 93.04 − 31.07 − q(0.1544 × 17.4567) = 93.04 − 31.07 − 2.70 = 59.27 (USD
    // 5.33 − 1.78 − 0.1544 = 3.3956). q(3.3956 × 17.4567) = q(59.2760) = 59.28: DR 59.28 with its origin, CR 0.01 without.
    const invoice = await invoiceOn('2026-07-01', '33.33', '5.33', 'PPD');
    const note = await noteOn(invoice.id, '2026-07-05', '11.11', '1.78');
    const first = await collectOn(invoice.id, '2026-07-10', '1.12');
    const last = await collectOn(invoice.id, '2026-07-20', '24.65');
    const entries = [invoice.entry, note, first, last];
    expect(await heldOn('cxc', entries)).toEqual({ mxn: '0.00', usd: '0.00' });
    expect(await heldOn('iva_trasladado_no_cobrado', entries)).toEqual({ mxn: '0.00', usd: '0.00' });
    expect(await linesOf(last)).toEqual(expect.arrayContaining(['2125 DR 59.28 USD 3.40 @ 17.4567', '2125 CR 0.01']));
  });
});
