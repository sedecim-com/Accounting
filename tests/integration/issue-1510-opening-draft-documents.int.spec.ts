import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { drainAttestations, postJournalEntry, voidJournalEntry } from '../../src/services/accounting/posting.js';
import { setAccountRole } from '../../src/services/accounting/account-roles-service.js';
import { arReconcile } from '../../src/services/ar/ar-controls.js';
import { apReconcile } from '../../src/services/ap/ap-controls.js';
import { listInvoices } from '../../src/services/ar/invoice-service.js';
import { recordCustomerPayment, recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { importSatChart } from '../../src/services/accounting/sat-chart-import.js';
import { importOpeningBalance, type OpeningDocument } from '../../src/services/accounting/opening-balance.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';

// ============================================================
// DECISION REVIEW #1510 · A DRAFT OPENING CREATES ITS MIGRATED INVOICES AND
// BILLS WHEN IT IS POSTED
//
// Under `apertura_modo_de_carga = borrador` the load left a draft and wrote
// no invoice and no bill: one hanging from a draft would be collectable
// before its balance is in the ledger. But posting the draft had no opening
// hook, so the `--subledger` documents never became documents at all, and
// the IVA the opening parks as not yet collected (LIVA art. 1o.-B) or not yet
// paid (art. 5o. fr. III) had nothing whose collection or payment releases it.
//
// The case, by hand. One open customer invoice and one open vendor bill:
//
//   A-123  Aceros del Norte      116,000.00 = 100,000.00 + 16,000.00
//   F-88   Tornillos Industriales  5,800.00 =   5,000.00 +    800.00
//
//   ASSETS      102-001 Bank                          100,000.00 D
//               105-001 Customers                     116,000.00 D  ← A-123
//               119-001 IVA pendiente de acreditar        800.00 D  ← F-88's IVA
//               → 100 Assets                          216,800.00 D
//   LIABILITIES 201-001 Vendors                         5,800.00 A  ← F-88
//               209-001 IVA trasladado no cobrado      16,000.00 A  ← A-123's IVA
//               → 200 Liabilities                      21,800.00 A
//   EQUITY      301     Share capital                 195,000.00 A
//
// 216,800.00 = 21,800.00 + 195,000.00. 209-001 carries the role the seeded
// 2125 carries by default (`iva_trasladado_no_cobrado`); 2120 is the seeded
// IVA due. Collecting A-123 in full moves 16,000.00 from 209-001 to 2120.
// ============================================================

const RFC = 'XAXX010101000';
const NS = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3';

/** [NumCta, Desc, SubCtaDe, CodAgrup, Nivel, Natur, SaldoFin at 2025-12-31]. */
const CHART: readonly (readonly [string, string, string | null, string, number, 'D' | 'A', string])[] = [
  ['100', 'Activo', null, '100', 1, 'D', '216800.00'],
  ['102', 'Bancos', '100', '102', 2, 'D', '100000.00'],
  ['102-001', 'Banco del Bajio', '102', '102.01', 3, 'D', '100000.00'],
  ['105', 'Clientes', '100', '105', 2, 'D', '116000.00'],
  ['105-001', 'Clientes nacionales', '105', '105.01', 3, 'D', '116000.00'],
  ['119', 'IVA pendiente de acreditar', '100', '119', 2, 'D', '800.00'],
  ['119-001', 'IVA pendiente de pago', '119', '119.01', 3, 'D', '800.00'],
  ['200', 'Pasivo', null, '200', 1, 'A', '21800.00'],
  ['201', 'Proveedores', '200', '201', 2, 'A', '5800.00'],
  ['201-001', 'Proveedores nacionales', '201', '201.01', 3, 'A', '5800.00'],
  ['209', 'IVA trasladado no cobrado', '200', '209', 2, 'A', '16000.00'],
  ['209-001', 'IVA trasladado no cobrado', '209', '209.01', 3, 'A', '16000.00'],
  ['300', 'Capital contable', null, '300', 1, 'A', '195000.00'],
  ['301', 'Capital social', '300', '301', 2, 'A', '195000.00'],
];
const CHART_XML =
  `<?xml version="1.0" encoding="UTF-8"?><catalogocuentas:Catalogo xmlns:catalogocuentas="${NS}/CatalogoCuentas" ` +
  `Version="1.3" RFC="${RFC}" Mes="12" Anio="2025">` +
  CHART.map(([num, desc, parent, group, level, nature]) =>
    `<catalogocuentas:Ctas CodAgrup="${group}" NumCta="${num}" Desc="${desc}"` +
    `${parent === null ? '' : ` SubCtaDe="${parent}"`} Nivel="${level}" Natur="${nature}"/>`).join('') +
  '</catalogocuentas:Catalogo>';
const TRIAL_BALANCE =
  `<?xml version="1.0" encoding="UTF-8"?><BCE:Balanza xmlns:BCE="${NS}/BalanzaComprobacion" ` +
  `Version="1.3" RFC="${RFC}" Mes="12" Anio="2025" TipoEnvio="N">` +
  CHART.map(([num, , , , , , s]) => `<BCE:Ctas NumCta="${num}" SaldoIni="${s}" Debe="0.00" Haber="0.00" SaldoFin="${s}"/>`).join('') +
  '</BCE:Balanza>';

const A123: OpeningDocument = {
  cuenta: '105-001', documento: 'A-123', contraparte: 'Aceros del Norte SA', rfc: 'ANO010101AAA',
  fecha: '2025-11-02', vencimiento: '2025-12-02', importe: '116000.00', ivaRate: '0.16',
};
const F88: OpeningDocument = {
  cuenta: '201-001', documento: 'F-88', contraparte: 'Tornillos Industriales', rfc: 'TIN010101AAA',
  fecha: '2025-12-10', vencimiento: '2026-01-24', importe: '5800.00', ivaRate: '0.16',
};

let f: Fixture;
const ctxOf = (fx: Fixture) => ({ tenantId: fx.tenantId, entityId: fx.entityId });

/** A sibling entity with the migrated chart, its roles, and the opening left as a draft. */
async function drafting(name: string): Promise<Fixture> {
  const own = await crearEntidadHermana(f, name);
  await importSatChart(ctxOf(own), { entityId: own.entityId, xml: CHART_XML, userId: own.userId });
  const ids = Object.fromEntries(
    (await query<{ code: string; id: string }>(`SELECT code, id FROM accounts WHERE entity_id = $1`, [own.entityId]))
      .rows.map((x) => [x.code, x.id])
  );
  for (const [role, code] of [
    ['cxc', '105-001'], ['cxp', '201-001'], ['banco', '102-001'],
    ['iva_trasladado_no_cobrado', '209-001'], ['iva_pendiente_acreditar', '119-001'],
  ]) {
    await setAccountRole(own.entityId, own.tenantId, role, ids[code], { userId: own.userId });
  }
  // Entity scope: the tenant's row keeps the default.
  await resolvePolicy(ctxOf(own), 'apertura_modo_de_carga', 'borrador', own.userId, 'decision review #1510');
  return own;
}
const load = (own: Fixture, documents: OpeningDocument[] = [A123, F88]) =>
  importOpeningBalance(ctxOf(own), { entityId: own.entityId, xml: TRIAL_BALANCE, userId: own.userId, documentos: documents });

const documentsOf = async (entityId: string) =>
  (await query<{ kind: string; number: string; total: string; tax: string; je: string; pending: boolean | null }>(
    `SELECT 'invoice' AS kind, invoice_number AS number, total_amount::text AS total, tax_amount::text AS tax,
            journal_entry_id::text AS je, opening_iva_pending AS pending
       FROM invoices WHERE entity_id = $1
     UNION ALL
     SELECT 'bill', vendor_invoice_number, total_amount::text, tax_amount::text,
            journal_entry_id::text, opening_iva_pending
       FROM bills WHERE entity_id = $1
     ORDER BY 1, 2`,
    [entityId]
  )).rows;

/** Credit balance of the posted ledger by account code; debit balance for the asset codes. */
async function balances(own: Fixture): Promise<Record<string, string>> {
  const codes = ['209-001', '2120', '119-001', '105-001', '201-001'];
  const r = await query<{ code: string; b: string }>(
    `SELECT a.code, COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0)::numeric(19,2)::text AS b
       FROM accounts a
       LEFT JOIN journal_entry_lines l ON l.account_id = a.id
        AND l.journal_entry_id IN (SELECT id FROM journal_entries WHERE entity_id = $1 AND status = 'posted')
      WHERE a.entity_id = $1 AND a.code = ANY($2::text[]) GROUP BY a.code`,
    [own.entityId, codes]
  );
  return Object.fromEntries(codes.map((c) => [c, (r.rows.find((x) => x.code === c)?.b ?? '0.00').replace(/^-/, '')]));
}

beforeAll(async () => {
  f = await crearInquilino('Decision review #1510 draft opening documents');
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId });
});

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('#1510: a draft opening creates its migrated invoices and bills when it is posted', () => {
  let own: Fixture;
  let entryId = '';

  it('the draft load plans both documents, writes neither, and says they enter when it is posted', async () => {
    own = await drafting('#1510 the case');
    const r = await load(own);
    expect(r.findings.filter((x) => x.severidad === 'bloquea')).toEqual([]);
    entryId = r.asiento?.id ?? '';
    expect(r).toMatchObject({ loadMode: 'draft', escrito: true, arInvoices: 1, apBills: 1 });
    expect(r.findings.filter((x) => x.regla.endsWith('-BORRADOR'))).toEqual([
      expect.objectContaining({
        regla: 'APE-CXC-BORRADOR', severidad: 'aviso', numCta: '105-001',
        messageKey: { key: 'migration.opening.receivables_on_post', params: { count: 1 } },
      }),
      expect.objectContaining({
        regla: 'APE-CXP-BORRADOR', severidad: 'aviso', numCta: '201-001',
        messageKey: { key: 'migration.opening.payables_on_post', params: { count: 1 } },
      }),
    ]);
    // Nothing collectable while the balance is not in the ledger.
    expect(await documentsOf(own.entityId)).toEqual([]);
  });

  it('entry post writes A-123 and F-88 in the same act, hanging from the opening, and both subledgers tie', async () => {
    await postJournalEntry(entryId, own.userId);
    expect(await documentsOf(own.entityId)).toEqual([
      { kind: 'bill', number: 'F-88', total: '5800.0000', tax: '800.0000', je: entryId, pending: true },
      { kind: 'invoice', number: 'A-123', total: '116000.0000', tax: '16000.0000', je: entryId, pending: true },
    ]);
    const listed = await listInvoices(own.entityId);
    expect(listed.rows.map((x) => [x.invoice_number, x.status, Number(x.amount_due).toFixed(2)])).toEqual([
      ['A-123', 'sent', '116000.00'],
    ]);
    expect((await arReconcile(own.entityId)).delta).toBe('0.00');
    const ap = await apReconcile(own.entityId);
    expect([ap.mayor, ap.subdiario, ap.diferencia]).toEqual(['5800.00', '5800.00', '0.00']);
  });

  it('collecting A-123 in full moves 16,000.00 from 209-001 to 2120; paying F-88 releases its 800.00', async () => {
    const [invoice] = (await listInvoices(own.entityId)).rows;
    await recordCustomerPayment(
      { entityId: own.entityId, counterpartyId: invoice.customer_id, paymentAmount: '116000.00', paymentDate: '2026-01-15',
        paymentMethod: 'spei', applications: [{ documentId: invoice.id, amountApplied: '116000.00' }] },
      own.userId
    );
    const bill = (await query<{ id: string; vendor_id: string }>(
      `SELECT id, vendor_id FROM bills WHERE entity_id = $1`, [own.entityId]
    )).rows[0];
    await recordVendorPayment(
      { entityId: own.entityId, counterpartyId: bill.vendor_id, paymentAmount: '5800.00', paymentDate: '2026-01-20',
        paymentMethod: 'spei', applications: [{ documentId: bill.id, amountApplied: '5800.00' }] },
      own.userId
    );
    expect(await balances(own)).toEqual({
      '209-001': '0.00', '2120': '16000.00', '119-001': '0.00', '105-001': '0.00', '201-001': '0.00',
    });
  });

  it('a draft voided instead of posted never writes a document', async () => {
    const voided = await drafting('#1510 voided draft');
    const r = await load(voided);
    expect(r.escrito).toBe(true);
    await voidJournalEntry(r.asiento?.id ?? '', voided.userId, 'the wrong file');
    expect(await documentsOf(voided.entityId)).toEqual([]);
  });

  it('a document that would stop a posted load stops the draft load too, and nothing is written', async () => {
    const stopped = await drafting('#1510 no rate');
    const r = await load(stopped, [{ ...A123, ivaRate: undefined }, F88]);
    expect(r.escrito).toBe(false);
    expect(r.findings.filter((x) => x.severidad === 'bloquea').map((x) => x.regla)).toEqual(['APE-CXC-SIN-TASA']);
    const entries = await query(`SELECT 1 FROM journal_entries WHERE entity_id = $1`, [stopped.entityId]);
    expect(entries.rowCount).toBe(0);
  });

  it('without --subledger documents the draft still loads, and posting it writes no document', async () => {
    const plain = await crearEntidadHermana(f, '#1510 no documents');
    // Only a bank and the capital: no control account, so no document is asked for.
    const kept = new Set(['100', '102', '102-001', '300', '301']);
    const rows = CHART.filter(([num]) => kept.has(num)).map(([num, desc, parent, group, level, nature]) =>
      [num, desc, parent, group, level, nature, '100000.00'] as const);
    const chart = CHART_XML.replace(/<catalogocuentas:Ctas [^>]*NumCta="([^"]+)"[^>]*\/>/g, (m, num: string) => (kept.has(num) ? m : ''));
    const balance =
      `<?xml version="1.0" encoding="UTF-8"?><BCE:Balanza xmlns:BCE="${NS}/BalanzaComprobacion" ` +
      `Version="1.3" RFC="${RFC}" Mes="12" Anio="2025" TipoEnvio="N">` +
      rows.map(([num, , , , , , s]) => `<BCE:Ctas NumCta="${num}" SaldoIni="${s}" Debe="0.00" Haber="0.00" SaldoFin="${s}"/>`).join('') +
      '</BCE:Balanza>';
    await importSatChart(ctxOf(plain), { entityId: plain.entityId, xml: chart, userId: plain.userId });
    await resolvePolicy(ctxOf(plain), 'apertura_modo_de_carga', 'borrador', plain.userId, 'decision review #1510');
    const r = await importOpeningBalance(ctxOf(plain), { entityId: plain.entityId, xml: balance, userId: plain.userId });
    expect(r.findings.filter((x) => x.severidad === 'bloquea')).toEqual([]);
    expect(r).toMatchObject({ loadMode: 'draft', escrito: true, arInvoices: 0, apBills: 0 });
    const posted = await postJournalEntry(r.asiento?.id ?? '', plain.userId);
    expect(posted.status).toBe('posted');
    expect(await documentsOf(plain.entityId)).toEqual([]);
  });

  it('migration 382 adds one nullable jsonb to journal_entries, with no default', async () => {
    const column = await query<{ data_type: string; is_nullable: string; column_default: string | null }>(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'journal_entries' AND column_name = 'opening_documents'`
    );
    expect(column.rows).toEqual([{ data_type: 'jsonb', is_nullable: 'YES', column_default: null }]);
  });
});
