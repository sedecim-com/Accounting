import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { setAccountRole } from '../../src/services/accounting/account-roles-service.js';
import { importSatChart } from '../../src/services/accounting/sat-chart-import.js';
import { importOpeningBalance, type OpeningDocument, type OpeningFinding } from '../../src/services/accounting/opening-balance.js';
import { revalueForeignBalances } from '../../src/services/accounting/fx-revaluation.js';
import { ivaStillParked } from '../../src/services/accounting/iva-cash-basis.js';
import { arReconcile } from '../../src/services/ar/ar-controls.js';
import { apReconcile } from '../../src/services/ap/ap-controls.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';

// ============================================================
// MNE-001-865 part 2 · #1078 · AN OPEN DOCUMENT IN DOLLARS KEEPS ITS ORIGIN
//
// By hand. A firm arrives at the cut (31 Dec 2025) with USD 10,000.00 in
// three places, each booked at 17.2345: 10,000.00 × 17.2345 = 172,345.00.
//
//   ASSETS      102-001 Bank, pesos          100 000.00 D
//               102-002 Bank, dollars        172 345.00 D   ← USD 10,000.00 (--foreign-balances)
//               105-001 Foreign customers    172 345.00 D   ← C-1, USD 10,000.00 at 0 %
//   LIABILITIES 201-001 Foreign vendors      172 345.00 A   ← F-1, USD 10,000.00 at 0 %
//   EQUITY      301     Share capital        272 345.00 A
//
// 444,690.00 = 172,345.00 + 272,345.00: the entry foots with no plug. The
// implied rate is 172,345.00 ÷ 10,000.00 = 17.2345.
//
// January closes at 17.50: each balance is worth 175,000.00, 2,655.00 more.
// Bank and customer gain 2,655.00 each; the vendor, a liability, loses
// 2,655.00. Gain 5,310.00, loss 2,655.00. Before this part the two documents
// stopped the load (APE-CXC-MONEDA, APE-CXP-MONEDA).
// ============================================================

const RFC = 'XAXX010101000';
const NS = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3';

/** [NumCta, Desc, SubCtaDe, CodAgrup, Nivel, Natur, SaldoFin at 2025-12-31]. */
const CHART: readonly (readonly [string, string, string | null, string, number, 'D' | 'A', string])[] = [
  ['100', 'Activo', null, '100', 1, 'D', '444690.00'],
  ['102', 'Bancos', '100', '102', 2, 'D', '272345.00'],
  ['102-001', 'Banco nacional', '102', '102.01', 3, 'D', '100000.00'],
  ['102-002', 'Banco en dolares', '102', '102.02', 3, 'D', '172345.00'],
  ['105', 'Clientes', '100', '105', 2, 'D', '172345.00'],
  ['105-001', 'Clientes extranjeros', '105', '105.02', 3, 'D', '172345.00'],
  ['200', 'Pasivo', null, '200', 1, 'A', '172345.00'],
  ['201', 'Proveedores', '200', '201', 2, 'A', '172345.00'],
  ['201-001', 'Proveedores extranjeros', '201', '201.02', 3, 'A', '172345.00'],
  ['209', 'IVA trasladado no cobrado', '200', '209', 2, 'A', '0.00'],
  ['209-001', 'IVA trasladado no cobrado', '209', '209.01', 3, 'A', '0.00'],
  ['300', 'Capital contable', null, '300', 1, 'A', '272345.00'],
  ['301', 'Capital social', '300', '301', 2, 'A', '272345.00'],
];
const CHART_XML =
  `<?xml version="1.0" encoding="UTF-8"?><catalogocuentas:Catalogo xmlns:catalogocuentas="${NS}/CatalogoCuentas" ` +
  `Version="1.3" RFC="${RFC}" Mes="12" Anio="2025">` +
  CHART.map(([num, desc, parent, group, level, nature]) =>
    `<catalogocuentas:Ctas CodAgrup="${group}" NumCta="${num}" Desc="${desc}"` +
    `${parent === null ? '' : ` SubCtaDe="${parent}"`} Nivel="${level}" Natur="${nature}"/>`).join('') +
  '</catalogocuentas:Catalogo>';
/** The trial balance of the previous system; `balances` overrides a SaldoFin by account. */
const trialBalance = (balances: Record<string, string> = {}): string =>
  `<?xml version="1.0" encoding="UTF-8"?><BCE:Balanza xmlns:BCE="${NS}/BalanzaComprobacion" ` +
  `Version="1.3" RFC="${RFC}" Mes="12" Anio="2025" TipoEnvio="N">` +
  CHART.map(([num, , , , , , balance]) => {
    const s = balances[num] ?? balance;
    return `<BCE:Ctas NumCta="${num}" SaldoIni="${s}" Debe="0.00" Haber="0.00" SaldoFin="${s}"/>`;
  }).join('') +
  '</BCE:Balanza>';

const BANK = { account: '102-002', currency: 'USD', foreignAmount: '10000.00' };
const C1: OpeningDocument = {
  cuenta: '105-001', documento: 'C-1', contraparte: 'Northwind Traders LLC', rfc: 'XEXX010101000',
  fecha: '2025-11-20', vencimiento: '2026-01-20', importe: '172345.00', ivaRate: '0',
  currency: 'USD', foreignAmount: '10000.00',
};
const F1: OpeningDocument = {
  cuenta: '201-001', documento: 'F-1', contraparte: 'Contoso Supplies Inc', rfc: 'XEXX010101000',
  fecha: '2025-12-05', vencimiento: '2026-02-05', importe: '172345.00', ivaRate: '0',
  currency: 'USD', foreignAmount: '10000.00',
};

let f: Fixture;
const ctxOf = (fx: Fixture) => ({ tenantId: fx.tenantId, entityId: fx.entityId });

/** A sibling entity with the migrated chart and the roles the load, the reconciliations and the revaluation read. */
async function migrated(name: string) {
  const own = await crearEntidadHermana(f, name);
  await importSatChart(ctxOf(own), { entityId: own.entityId, xml: CHART_XML, userId: own.userId });
  const ids = Object.fromEntries(
    (await query<{ code: string; id: string }>(`SELECT code, id FROM accounts WHERE entity_id = $1`, [own.entityId]))
      .rows.map((x) => [x.code, x.id])
  );
  for (const [role, code] of [
    ['banco', '102-002'], ['cxc', '105-001'], ['cxp', '201-001'], ['iva_trasladado_no_cobrado', '209-001'],
  ]) {
    await setAccountRole(own.entityId, own.tenantId, role, ids[code], { userId: own.userId });
  }
  await seedPolicies(ctxOf(own));
  return own;
}
const load = (own: Fixture, docs: OpeningDocument[] = [C1, F1], xml = trialBalance()) =>
  importOpeningBalance(ctxOf(own), {
    entityId: own.entityId, xml, userId: own.userId, documentos: docs, foreignBalances: [BANK],
  });
const answer = (own: Fixture, key: string, value: string) => resolvePolicy(ctxOf(own), key, value, own.userId, 'test');
const blocking = (r: { findings: readonly OpeningFinding[] }) => r.findings.filter((x) => x.severidad === 'bloquea');

/** The opening's lines on the three dollar accounts, as the ledger holds them. */
const dollarLines = async (entityId: string) =>
  (await query<{ code: string; debit: string | null; credit: string | null; currency: string | null; fd: string | null; fc: string | null; rate: string | null }>(
    `SELECT a.code, l.debit_amount::text AS debit, l.credit_amount::text AS credit, l.currency_code AS currency,
            l.foreign_debit::text AS fd, l.foreign_credit::text AS fc, l.exchange_rate::text AS rate
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id
       JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.source_type = 'opening_balance' AND l.currency_code IS NOT NULL
      ORDER BY a.code COLLATE "C"`,
    [entityId]
  )).rows;
/** The documents the load wrote, invoices then bills, in their own currency. */
const documents = async (entityId: string) =>
  (await query<{ kind: string; currency: string; total: string; due: string; subtotal: string; tax: string; rate: string }>(
    `SELECT 'invoice' AS kind, currency_code AS currency, total_amount::text AS total, amount_due::text AS due,
            subtotal::text, tax_amount::text AS tax, exchange_rate::text AS rate
       FROM invoices WHERE entity_id = $1
     UNION ALL
     SELECT 'bill', currency_code, total_amount::text, amount_due::text, subtotal::text, tax_amount::text,
            exchange_rate::text
       FROM bills WHERE entity_id = $1
     ORDER BY 1`,
    [entityId]
  )).rows;
const written = async (entityId: string) =>
  (await query<{ entries: string; invoices: string; bills: string }>(
    `SELECT (SELECT COUNT(*) FROM journal_entries WHERE entity_id = $1)::text AS entries,
            (SELECT COUNT(*) FROM invoices WHERE entity_id = $1)::text AS invoices,
            (SELECT COUNT(*) FROM bills WHERE entity_id = $1)::text AS bills`,
    [entityId]
  )).rows[0];

apartarCatalogos('exchange_rates');

beforeAll(async () => {
  f = await crearInquilino('MNE-001-865 opening fx documents');
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId });
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2025-12-31', tasa: '17.2345', fuente: 'dof', creadoPor: f.userId });
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2025-12-31', tasa: '17.3000', fuente: 'banco_mexico', creadoPor: f.userId });
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2026-01-31', tasa: '17.5000', fuente: 'dof', creadoPor: f.userId });
}, 120_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('MNE-001-865 part 2 · a customer and a vendor in dollars enter with their origin', () => {
  let own: Fixture;

  it('the load writes the invoice and the bill in USD 10,000.00 at 17.2345, and each line carries its dollars', async () => {
    own = await migrated('MNE-001-865 documents');
    const r = await load(own);
    expect(blocking(r)).toEqual([]);
    expect(r.escrito).toBe(true);
    expect(await dollarLines(own.entityId)).toEqual([
      { code: '102-002', debit: '172345.0000', credit: null, currency: 'USD', fd: '10000.0000', fc: null, rate: '17.2345000000' },
      { code: '105-001', debit: '172345.0000', credit: null, currency: 'USD', fd: '10000.0000', fc: null, rate: '17.2345000000' },
      { code: '201-001', debit: null, credit: '172345.0000', currency: 'USD', fd: null, fc: '10000.0000', rate: '17.2345000000' },
    ]);
    expect(await documents(own.entityId)).toEqual([
      { kind: 'bill', currency: 'USD', total: '10000.0000', due: '10000.0000', subtotal: '10000.0000', tax: '0.0000', rate: '17.2345000000' },
      { kind: 'invoice', currency: 'USD', total: '10000.0000', due: '10000.0000', subtotal: '10000.0000', tax: '0.0000', rate: '17.2345000000' },
    ]);
  });

  it('ar reconcile and ap reconcile give 0: USD 10,000.00 × 17.2345 = 172,345.00 on each control', async () => {
    const ar = await arReconcile(own.entityId);
    expect([ar.control_balance, ar.open_invoices, ar.delta, ar.balanced]).toEqual(['172345.00', '172345.00', '0.00', true]);
    expect(ar.foreign_open).toEqual([expect.objectContaining({ currency: 'USD', book: '172345.00' })]);
    const ap = await apReconcile(own.entityId);
    expect([ap.mayor, ap.subdiario, ap.diferencia, ap.cuadra]).toEqual(['172345.00', '172345.00', '0.00', true]);
  });

  it('closing fx revalue of January at 17.50 posts +2,655.00 on the bank and the customer and −2,655.00 on the vendor', async () => {
    const run = await revalueForeignBalances(ctxOf(own), own.periodos[1], own.userId);
    expect(run.lines.map((l) => [l.accountCode, l.foreignBalance, l.bookBalance, l.difference])).toEqual([
      ['102-002', '10000.0000', '172345.0000', '2655.0000'],
      ['105-001', '10000.0000', '172345.0000', '2655.0000'],
      ['201-001', '-10000.0000', '-172345.0000', '-2655.0000'],
    ]);
    expect([run.gain, run.loss]).toEqual(['5310.0000', '2655.0000']);
    expect(run.entry).not.toBeNull();
    // The revaluation and its day-1 mirror net to zero on each control: still 0.
    expect((await arReconcile(own.entityId)).delta).toBe('0.00');
    expect((await apReconcile(own.entityId)).diferencia).toBe('0.00');
  });

  it('closing_rate_at_cutoff at the FIX of 17.30: 173,000.00 is not the 172,345.00 the source holds, so nothing is loaded', async () => {
    const other = await migrated('MNE-001-865 documents not revalued');
    await answer(other, 'opening_fx_rate', 'closing_rate_at_cutoff');
    await answer(other, 'closing_exchange_rate_source', 'fix_banxico');
    const r = await load(other, [C1]);
    expect(r.escrito).toBe(false);
    expect(blocking(r).filter((x) => x.regla.startsWith('APE-FX-'))).toEqual([
      expect.objectContaining({ regla: 'APE-FX-NOT-AT-CLOSING-RATE', numCta: '102-002' }),
      expect.objectContaining({
        regla: 'APE-FX-NOT-AT-CLOSING-RATE', numCta: '105-001',
        messageKey: {
          key: 'migration.opening.fx_not_at_closing_rate',
          params: {
            account: '105-001 · C-1', foreign: '10000.00', currency: 'USD', rate: '17.3000000000', source: 'banco_mexico',
            date: '2025-12-31', expected: '173000.00', book: '172345.00', gap: '655.00',
          },
        },
      }),
    ]);
    expect(await written(other.entityId)).toEqual({ entries: '0', invoices: '0', bills: '0' });
  });

  it('a document in dollars that does not say its dollars stops the load, naming it, and writes nothing', async () => {
    const other = await migrated('MNE-001-865 documents without amount');
    const r = await load(other, [{ ...C1, foreignAmount: undefined }, F1]);
    expect(r.escrito).toBe(false);
    expect(blocking(r).map((x) => [x.regla, x.numCta, x.messageKey?.key])).toEqual([
      ['APE-FX-AMOUNT', '105-001', 'migration.opening.fx_document_without_amount'],
    ]);
    expect(await written(other.entityId)).toEqual({ entries: '0', invoices: '0', bills: '0' });
  });

  it('IVA at 16 % in dollars: base USD 8,620.69, IVA USD 1,379.31, parked in pesos at 1,379.31 × 17.2345 = 23,771.72', async () => {
    const other = await migrated('MNE-001-865 documents with IVA');
    const r = await load(other, [{ ...C1, ivaRate: '0.16' }, F1], trialBalance({
      '200': '196116.72', '209': '23771.72', '209-001': '23771.72', '300': '248573.28', '301': '248573.28',
    }));
    expect(blocking(r)).toEqual([]);
    expect(r.escrito).toBe(true);
    const invoice = (await query<{ id: string; subtotal: string; tax: string }>(
      `SELECT id, subtotal::text, tax_amount::text AS tax FROM invoices WHERE entity_id = $1`, [other.entityId]
    )).rows[0];
    expect([invoice.subtotal, invoice.tax]).toEqual(['8620.6900', '1379.3100']);
    // What a collection may release is the pesos the opening parked, not the dollars.
    const parked = await withTransaction((client) => ivaStillParked(client, 'issued', other.entityId, invoice.id));
    expect(parked).toBe('23771.7200');
  });
});
