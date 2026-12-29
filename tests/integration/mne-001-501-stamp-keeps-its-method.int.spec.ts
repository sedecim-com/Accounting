import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { Router } from 'express';
import { closeDatabase, query } from '../../src/database/connection.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { applyCreditNote, createCreditNote, issueCreditNote } from '../../src/services/ar/credit-note-service.js';
import { recordCustomerPayment } from '../../src/services/payments/payment-service.js';
import { listPaymentsAwaitingRep, type RunQuery } from '../../src/services/accounting/rep-expected.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry, voidJournalEntry } from '../../src/services/accounting/posting.js';
import { refuseStampedVatReclass } from '../../src/services/accounting/document-entry-door.js';
import { JournalEntryType } from '../../src/types/index.js';
import { markInvoiceCfdiCancelled } from '../../src/services/sat/cfdi-status.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import invoicesRouter from '../../src/api/rest/routes/invoices.js';
import journalEntriesRouter from '../../src/api/rest/routes/journal-entries.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';

// ============================================================
// MNE-001-501 (#1391) · THE CFDI STATES THE METHOD OF THE INVOICE, AND THE
// STAMP LEAVES THE VAT WHERE THAT METHOD OWES IT
//
// 1,000.00 at 16 % = 160.00 of VAT, 1,160.00 in all. PPD: owed when collected
// (LIVA art. 1o.-B), so it waits in 2125. An invoice issued before its method
// was asked for was posted as PUE, in 2120, and its CFDI says PPD: the stamp
// moves the 160.00. In dollars at 18.5000, 160.00 are 2,960.00 pesos.
//
// The PAC is always the double. The clock is 20 July 2026 unless a test says.
// ============================================================

const JULY = '2026-07-20';

let f: Fixture;
let srv: Servidor;
let customerId: string;

const on = (day: string) => vi.setSystemTime(new Date(`${day}T18:00:00Z`));

const answer = (simulated: boolean) => ({
  uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(), no_certificado_sat: '0000',
  sello_sat: '', provider_used: 'test', simulado: simulated,
});
const pacAnswers = (simulated = false) => vi.spyOn(pacRouter, 'stamp').mockImplementation(async () => answer(simulated));

interface Answer { status: number; body: { errors?: Array<{ message: string }>; data?: Record<string, unknown> } }
const post = (path: string, body: object = {}) =>
  pedir(srv, 'POST', `/v1/invoices/${path}`, body, { 'accept-language': 'en' }) as Promise<Answer>;
const stamp = (id: string) => post(`${id}/cfdi/stamp`);
const stamped = async (id: string) => {
  const a = await stamp(id);
  expect(a.status, JSON.stringify(a.body)).toBe(200);
};

/** An issued invoice; `method: null` is one captured before the method was asked for. */
async function issued(method: 'PUE' | 'PPD' | null, over: { date?: string; currency?: string; terms?: string } = {}) {
  const date = over.date ?? JULY;
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: date, terms: over.terms,
    currency_code: over.currency ?? 'MXN', cfdi_metodo_pago: method ?? 'PUE', created_by: f.userId,
    lines: [{
      revenue_account_id: f.cuentas['4100'], description: 'Servicio mensual', quantity: '1', unit_price: '1000.00',
      tax_rate: '16', cfdi_product_code: '84111506', cfdi_unit_code: 'E48',
    }],
  });
  if (method === null) {
    await query('UPDATE invoices SET cfdi_metodo_pago = NULL WHERE id = $1 AND entity_id = $2', [draft.id, f.entityId]);
  }
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
  return row(draft.id);
}

interface Row { id: string; number: string; method: string | null; cfdi: string | null; uuid: string | null; entry: string }
const row = async (id: string): Promise<Row> => (await query<Row>(
  `SELECT id, invoice_number AS number, cfdi_metodo_pago AS method, cfdi_status AS cfdi, cfdi_uuid AS uuid, journal_entry_id AS entry
     FROM invoices WHERE id = $1`, [id]
)).rows[0];

/** The lines of an entry, `account debit/credit`. */
const linesOf = async (entryId: string): Promise<string[]> => (await query<{ l: string }>(
  `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS l
     FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id WHERE l.journal_entry_id = $1 ORDER BY a.code`, [entryId]
)).rows.map((r) => r.l);

interface Reclass { id: string; date: string; status: string; reversed: boolean }
const reclassesOf = async (entryId: string): Promise<Reclass[]> => (await query<Reclass>(
  `SELECT id, entry_date::text AS date, status, reversed_by_entry_id IS NOT NULL AS reversed
     FROM journal_entries WHERE source_type = 'iva_reclass' AND source_id = $1 AND entity_id = $2`, [entryId, f.entityId]
)).rows;

/** What the entity owes in 2120 and in 2125, now. */
const owed = async () => {
  const { rows } = await query<{ code: string; v: string }>(
    `SELECT a.code, SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0))::text AS v
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.journal_entry_id
      WHERE e.entity_id = $1 AND e.status = 'posted' AND a.code IN ('2120', '2125') GROUP BY a.code`, [f.entityId]
  );
  const of = (code: string) => Number(rows.find((r) => r.code === code)?.v ?? 0);
  return { charged: of('2120'), waiting: of('2125') };
};
/** The change of both since `before`, at the cent. */
const moved = async (before: { charged: number; waiting: number }) => {
  const now = await owed();
  return [(now.charged - before.charged).toFixed(2), (now.waiting - before.waiting).toFixed(2)];
};
const count = async (table: 'journal_entries' | 'audit_log' | 'entity_sequences') =>
  (await query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ${table}`)).rows[0].n;

/** The VAT charged at 16 % in a month, whose paper agrees with the ledger. */
const chargedIn = async (month: number): Promise<number> => {
  const wp = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month });
  expect(wp.findings.map((h) => h.codigo)).not.toContain('IVA-WP-CHARGED-VS-LEDGER');
  return Number(wp.figures.charged.tasa16.iva);
};
const charged = async () => ({ july: await chargedIn(7), august: await chargedIn(8) });

const collect = async (id: string, date = '2026-08-10', amount = '1160.00', method = 'spei') => {
  on(date);
  return recordCustomerPayment({
    entityId: f.entityId, counterpartyId: customerId, paymentAmount: amount, paymentDate: date,
    paymentMethod: method as 'spei', applications: [{ documentId: id, amountApplied: amount }],
  }, f.userId);
};
const awaiting = async (paymentId: string) =>
  (await listPaymentsAwaitingRep(query as unknown as RunQuery, f.entityId)).awaiting.find((p) => p.payment_id === paymentId);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-501');
  await query(`UPDATE legal_entities SET tax_id = 'EKU9003173C9', tax_regime = '601', tax_postal_code = '06600' WHERE id = $1`, [f.entityId]);
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, tax_regime,
       tax_postal_code, uso_cfdi, payment_terms, currency_code, created_by)
     VALUES ($1, $2, 'C-501', 'Cliente Sintetico', 'URE180429TM6', 'rfc', '601', '65000', 'G03', 'Net 30', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO exchange_rates (id, from_currency, to_currency, rate, effective_date, source, rate_type, created_by)
     VALUES ($1, 'USD', 'MXN', '18.5000', $2, 'dof', 'spot', $3) ON CONFLICT DO NOTHING`,
    [uuidv4(), JULY, f.userId]
  );
  const invoices = Router();
  invoices.use(negotiateLocale, invoicesRouter);
  srv = await levantar([['/v1/invoices', invoices]], { ...sesionDe(f), permissions: ['invoices:create', 'invoices:void'] });
}, 240_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  on(JULY);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await srv?.cerrar();
  await drainAttestations(3000);
  await closeDatabase();
});

describe('an invoice captured as PPD', () => {
  it('is stamped PPD with form 99, moves nothing, and owes its VAT in the month it is collected', async () => {
    const before = { ...(await owed()), months: await charged() };
    const inv = await issued('PPD');
    expect(await linesOf(inv.entry)).toEqual(['1120 1160.00/0.00', '2125 0.00/160.00', '4100 0.00/1000.00']);
    const { rows: [entry] } = await query<{ description: string }>('SELECT description FROM journal_entries WHERE id = $1', [inv.entry]);
    expect(entry.description).not.toContain('MetodoPago missing');

    const pac = pacAnswers();
    await stamped(inv.id);
    expect(pac.mock.calls[0][0]).toContain(' MetodoPago="PPD"');
    expect(pac.mock.calls[0][0]).toContain(' FormaPago="99"');
    expect(await row(inv.id)).toMatchObject({ method: 'PPD', cfdi: 'stamped' });
    expect(await reclassesOf(inv.entry)).toEqual([]);

    const paid = await collect(inv.id);
    expect(await moved(before)).toEqual(['160.00', '0.00']);
    const after = await charged();
    expect([after.july - before.months.july, after.august - before.months.august]).toEqual([0, 160]);
    expect(await awaiting(paid.paymentId)).toMatchObject({ method: 'PPD', direction: 'issued' });
  });
});

describe('an invoice issued before the method was asked for: its VAT is in 2120 and its CFDI says PPD', () => {
  it('the stamp keeps PPD and moves 160.00 to 2125 on its own day; the collection releases it', async () => {
    const before = { ...(await owed()), months: await charged() };
    const inv = await issued(null);
    expect(await linesOf(inv.entry)).toEqual(['1120 1160.00/0.00', '2120 0.00/160.00', '4100 0.00/1000.00']);
    on('2026-07-28');
    pacAnswers();
    await stamped(inv.id);

    expect(await row(inv.id)).toMatchObject({ method: 'PPD', cfdi: 'stamped' });
    const [reclass, ...others] = await reclassesOf(inv.entry);
    expect(others).toEqual([]);
    expect(reclass).toMatchObject({ date: '2026-07-28', status: 'posted', reversed: false });
    expect(await linesOf(reclass.id)).toEqual(['2120 160.00/0.00', '2125 0.00/160.00']);
    expect(await moved(before)).toEqual(['0.00', '160.00']);
    const { rows: audit } = await query<{ v: Record<string, unknown> }>(
      `SELECT new_values AS v FROM audit_log WHERE entity_id = $1 AND new_values ? 'iva_reclass_entry_id'`, [inv.id]
    );
    expect(audit.map((a) => a.v)).toEqual([expect.objectContaining({ cfdi_metodo_pago: 'PPD', iva_reclass_entry_id: reclass.id, amount: '160.00' })]);

    const paid = await collect(inv.id);
    expect(await moved(before)).toEqual(['160.00', '0.00']);
    const after = await charged();
    expect([after.july - before.months.july, after.august - before.months.august]).toEqual([0, 160]);
    expect(await awaiting(paid.paymentId)).toMatchObject({ method: 'PPD' });
  });

  it('the word PUE in its terms does not undo what its CFDI says', async () => {
    const inv = await issued(null, { terms: 'PUE' });
    const before = await owed();
    pacAnswers();
    await stamped(inv.id);
    expect(await moved(before)).toEqual(['-160.00', '160.00']);
    await collect(inv.id);
    expect(await moved(before)).toEqual(['0.00', '0.00']);
  });

  it('in dollars at 18.5000 it moves the 2,960.00 pesos its entry charged, with their origin', async () => {
    const inv = await issued(null, { currency: 'USD' });
    pacAnswers();
    await stamped(inv.id);
    const [reclass] = await reclassesOf(inv.entry);
    expect(await linesOf(reclass.id)).toEqual(['2120 2960.00/0.00', '2125 0.00/2960.00']);
    const { rows } = await query<{ o: string }>(
      `SELECT DISTINCT currency_code || ' ' || COALESCE(foreign_debit, foreign_credit)::numeric(19,2) || ' ' || exchange_rate::numeric(19,2) AS o
         FROM journal_entry_lines WHERE journal_entry_id = $1`, [reclass.id]
    );
    expect(rows.map((r) => r.o)).toEqual(['USD 160.00 18.50']);
  });

  it('its void, once the CFDI is cancelled, leaves 2120 and 2125 at 0.00 for it', async () => {
    const before = await owed();
    const inv = await issued(null);
    pacAnswers();
    await stamped(inv.id);
    expect(await markInvoiceCfdiCancelled(f.entityId, (await row(inv.id)).uuid!)).toBe(1);
    const voided = await post(`${inv.id}/void`, { reason: 'synthetic: the customer cancelled' });
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    expect(await moved(before)).toEqual(['0.00', '0.00']);
    expect(await reclassesOf(inv.entry)).toEqual([expect.objectContaining({ reversed: true })]);
  });

  it('stamped again after its CFDI was cancelled, it is not moved twice', async () => {
    const before = await owed();
    const inv = await issued(null);
    pacAnswers();
    await stamped(inv.id);
    await markInvoiceCfdiCancelled(f.entityId, (await row(inv.id)).uuid!);
    await stamped(inv.id);
    expect(await reclassesOf(inv.entry)).toHaveLength(1);
    expect(await moved(before)).toEqual(['0.00', '160.00']);
  });

  it('a simulated folio states no method and moves nothing; the real one that follows does', async () => {
    const inv = await issued(null);
    pacAnswers(true);
    await stamped(inv.id);
    expect(await row(inv.id)).toMatchObject({ method: null, cfdi: 'failed' });
    expect(await reclassesOf(inv.entry)).toEqual([]);
    vi.restoreAllMocks();
    pacAnswers();
    await stamped(inv.id);
    expect(await row(inv.id)).toMatchObject({ method: 'PPD', cfdi: 'stamped' });
    expect(await reclassesOf(inv.entry)).toHaveLength(1);
  });

  it('a PAC that fails writes nothing: no method, no entry and no number drawn', async () => {
    const inv = await issued(null);
    const before = [await owed(), await count('journal_entries')];
    vi.spyOn(pacRouter, 'stamp').mockRejectedValueOnce(new Error('the PAC did not answer'));
    expect((await stamp(inv.id)).status).toBeGreaterThanOrEqual(500);
    expect([await owed(), await count('journal_entries')]).toEqual(before);
    expect(await row(inv.id)).toEqual(inv);
  });
});

/**
 * MNE-001-1047 · LIVA art. 1o.-B: the VAT of a PPD invoice is owed when it is
 * collected. The entry that moved it, reversed or voided alone, put 160.00 back
 * in 2120 while the CFDI said PPD; the collection then released nothing and
 * the tax was declared in no month.
 */
describe('the entry that moved the VAT of a stamped invoice is not undone alone', () => {
  const WHY = 'synthetic: it looked like a mistake';
  const parked = async () => {
    const inv = await issued(null);
    pacAnswers();
    await stamped(inv.id);
    const [reclass] = await reclassesOf(inv.entry);
    const { rows: [entry] } = await query<{ id: string; entry_number: string; source_type: string; reversed_by_entry_id: null }>(
      'SELECT id, entry_number, source_type, reversed_by_entry_id FROM journal_entries WHERE id = $1', [reclass.id]
    );
    return { inv, entry };
  };

  it('entry reverse and entry void are refused naming `invoice void`, by the service, the preview and REST, and nothing is written; August releases 160.00', async () => {
    const months = await charged();
    const { inv, entry } = await parked();
    await drainAttestations(3000);
    const before = [await owed(), await count('journal_entries'), await count('audit_log')];
    const refusal = {
      code: 'DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR',
      messageKey: {
        key: 'error.DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR',
        params: { entry: entry.entry_number, source: 'iva_reclass', command: 'invoice void' },
      },
    };
    await expect(reverseJournalEntry(entry.id, f.userId, { reason: WHY })).rejects.toMatchObject(refusal);
    await expect(voidJournalEntry(entry.id, f.userId, WHY)).rejects.toMatchObject(refusal);
    await expect(refuseStampedVatReclass(null, { tenantId: f.tenantId, entityId: f.entityId }, entry)).rejects.toMatchObject(refusal);
    const s = await levantar([['/v1/journal-entries', journalEntriesRouter]], sesionDe(f));
    try {
      for (const door of ['reverse', 'void']) {
        expect([door, (await pedir(s, 'POST', `/v1/journal-entries/${entry.id}/${door}`, { reason: WHY })).status]).toEqual([door, 422]);
      }
    } finally {
      await s.cerrar();
    }
    expect([await owed(), await count('journal_entries'), await count('audit_log')]).toEqual(before);

    await collect(inv.id);
    const after = await charged();
    expect([after.july - months.july, after.august - months.august]).toEqual([0, 160]);
  });

  it('invoice void still reverses the invoice and its reclass; reversed, the reclass is refused as any entry already reversed', async () => {
    const before = await owed();
    const { inv, entry } = await parked();
    await markInvoiceCfdiCancelled(f.entityId, (await row(inv.id)).uuid!);
    const voided = await post(`${inv.id}/void`, { reason: 'synthetic: the customer cancelled' });
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    expect(await moved(before)).toEqual(['0.00', '0.00']);
    await expect(reverseJournalEntry(entry.id, f.userId, { reason: WHY })).rejects.toMatchObject({ code: 'ALREADY_REVERSED' });
  });

  it('a reclass whose source is a purchase, any other entry, or missing is reversed and voided as before', async () => {
    const post100 = (sourceType: string, sourceId: string) => createJournalEntry(
      f.entityId, JULY, JournalEntryType.CORRECTION, 'Synthetic',
      [
        { account_id: f.cuentas['1135'], debit_amount: '100.00', credit_amount: null, description: 'x' },
        { account_id: f.cuentas['1130'], debit_amount: null, credit_amount: '100.00', description: 'x' },
      ],
      f.userId, { autoPost: true, sourceType, sourceId }
    );
    const sources = [(await post100('bill', uuidv4())).id, (await post100('bank_fee', uuidv4())).id, uuidv4()];
    for (const source of sources) {
      await expect(reverseJournalEntry((await post100('iva_reclass', source)).id, f.userId, { reason: WHY })).resolves.toMatchObject({ status: 'posted' });
      expect((await voidJournalEntry((await post100('iva_reclass', source)).id, f.userId, WHY)).reversed_by_entry_id).not.toBeNull();
    }
  });

  it("the source is looked for in the entry's own tenant and entity", async () => {
    const { entry } = await parked();
    await expect(refuseStampedVatReclass(null, { tenantId: uuidv4(), entityId: f.entityId }, entry)).resolves.toBeUndefined();
    await expect(refuseStampedVatReclass(null, { tenantId: f.tenantId, entityId: uuidv4() }, entry)).resolves.toBeUndefined();
  });
});

describe('what a move of that day would misstate is a 422 before the PAC, and nothing is written', () => {
  const refused = async (id: string, words: string) => {
    const before = [await owed(), await count('journal_entries'), await count('audit_log'), await row(id)];
    const pac = pacAnswers();
    const a = await stamp(id);
    expect(a.status, JSON.stringify(a.body)).toBe(422);
    expect(a.body.errors![0].message).toContain(words);
    expect(pac).not.toHaveBeenCalled();
    expect([await owed(), await count('journal_entries'), await count('audit_log'), await row(id)]).toEqual(before);
  };

  it('a live collection: its VAT is already owed', async () => {
    const inv = await issued(null);
    await collect(inv.id, '2026-07-22', '580.00');
    await drainAttestations(3000);
    await refused(inv.id, 'it has a collection applied');
  });

  it('an entry of a month before the stamp', async () => {
    const inv = await issued(null, { date: '2026-06-15' });
    await drainAttestations(3000);
    await refused(inv.id, 'was posted as owed in 2026-06, and the stamp would be of 2026-07-20');
  });

  it('a credit note that already took VAT out of 2120', async () => {
    const inv = await issued(null);
    const note = await createCreditNote({
      entity_id: f.entityId, customer_id: customerId, invoice_id: inv.id, type: 'devolucion', credit_date: JULY,
      subtotal: '200.00', tax_amount: '32.00',
    }, f.userId);
    await issueCreditNote(f.entityId, note.id, f.userId);
    await drainAttestations(3000);
    await refused(inv.id, 'a credit note already took part of it out');
  });

  it('a closed month: what the ledger refuses is refused before there is a CFDI', async () => {
    const inv = await issued(null);
    await drainAttestations(3000);
    const july = `UPDATE fiscal_periods SET status = $2 WHERE entity_id = $1 AND start_date = '2026-07-01'`;
    await query(july, [f.entityId, 'hard_close']);
    try {
      await refused(inv.id, 'No open fiscal period');
    } finally {
      await query(july, [f.entityId, 'open']);
    }
  });
});

describe('an invoice stated PUE', () => {
  it('is not stamped while nothing says the form it is paid with, and then states the form of its receipt', async () => {
    const before = await owed();
    const inv = await issued('PUE');
    const pac = pacAnswers();
    const early = await stamp(inv.id);
    expect(early.status, JSON.stringify(early.body)).toBe(422);
    expect(early.body.errors![0].message).toContain('RMF 2026, 2.7.1.39');
    expect(pac).not.toHaveBeenCalled();

    // Two receipts: the form of the largest amount (guide of the Anexo 20).
    await collect(inv.id, '2026-07-22', '160.00', 'cash');
    await collect(inv.id, '2026-07-23', '1000.00', 'spei');
    await stamped(inv.id);
    expect(pac.mock.calls[0][0]).toContain(' MetodoPago="PUE"');
    expect(pac.mock.calls[0][0]).toContain(' FormaPago="03"');
    expect(await row(inv.id)).toMatchObject({ method: 'PUE', cfdi: 'stamped' });
    expect(await reclassesOf(inv.entry)).toEqual([]);
    expect(await moved(before)).toEqual(['160.00', '0.00']);
  });

  it('collected by a method that names no form of the SAT catalog, it is refused by key', async () => {
    const inv = await issued('PUE');
    await collect(inv.id, '2026-07-22', '1160.00', 'other');
    const pac = pacAnswers();
    const a = await stamp(inv.id);
    expect(a.status).toBe(422);
    expect(a.body.errors![0].message).toContain('c_FormaPago');
    expect(pac).not.toHaveBeenCalled();
  });
});

describe('a credit note on an invoice whose stamp moved its VAT', () => {
  it('linked to it, takes its VAT out of 2125; not linked, it is refused', async () => {
    const inv = await issued(null);
    pacAnswers();
    await stamped(inv.id);
    const note = async (invoiceId?: string) => {
      const cn = await createCreditNote({
        entity_id: f.entityId, customer_id: customerId, type: 'devolucion', credit_date: JULY,
        // A note that names no invoice gives back no VAT (decision review #1513).
        subtotal: '200.00', ...(invoiceId ? { invoice_id: invoiceId, tax_amount: '32.00' } : { tax_amount: '0' }),
      }, f.userId);
      const { journalEntry } = await issueCreditNote(f.entityId, cn.id, f.userId);
      return { id: cn.id, entry: journalEntry!.id };
    };
    const linked = await note(inv.id);
    expect(await linesOf(linked.entry)).toContain('2125 32.00/0.00');
    const apart = await note();
    await expect(applyCreditNote(f.entityId, apart.id, [{ invoiceId: inv.id, amount: '200.00' }], f.userId))
      .rejects.toMatchObject({ messageKey: { key: 'credit_note.apply.unlinked_to_ppd' } });

    // What is left is collected: 928.00, of which 128.00 are VAT, and nothing stays in 2125.
    await applyCreditNote(f.entityId, linked.id, [{ invoiceId: inv.id, amount: '232.00' }], f.userId);
    const before = await owed();
    await collect(inv.id, '2026-08-10', '928.00');
    expect(await moved(before)).toEqual(['128.00', '-128.00']);
  });
});
