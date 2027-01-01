import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { crearInquilino, crearEntidadHermana, reopenOpeningMonth, closeReopenedOpeningMonths, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { drainAttestations, voidJournalEntry } from '../../src/services/accounting/posting.js';
import { setAccountRole } from '../../src/services/accounting/account-roles-service.js';
import { apReconcile } from '../../src/services/ap/ap-controls.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { construirDiot } from '../../src/services/sat/diot/diot-service.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { importSatChart } from '../../src/services/accounting/sat-chart-import.js';
import { importOpeningBalance, type OpeningDocument } from '../../src/services/accounting/opening-balance.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';

// ============================================================
// MNE-001-1005 · #1078 · AN OPEN PAYABLE WHOSE IVA THE PREVIOUS SYSTEM
// ALREADY CREDITED SAYS SO WITH A WORD OF ITS OWN
//
// The payable twin of `"ivaPending": false` (MNE-001-946). A firm arrives
// with two open vendor invoices at 16 %:
//
//   F-77  Papelera del Centro   11,600.00 = 10,000.00 + 1,600.00  ← its IVA
//         already credited by the previous system: it is not in 119-001
//   F-88  Tornillos Industriales 5,800.00 =  5,000.00 +   800.00  ← pending
//
//   ASSETS      102-001 Bank                          100,000.00 D
//               119-001 IVA pendiente de acreditar        800.00 D  ← F-88's only
//               → 100 Assets                          100,800.00 D
//   LIABILITIES 201-001 Vendors                        17,400.00 A  ← F-77 + F-88
//               → 200 Liabilities                      17,400.00 A
//   EQUITY      301     Share capital                  83,400.00 A
//
// 100,800.00 = 17,400.00 + 83,400.00: the entry foots with no plug.
//
// Before this task the payable side read no such word: F-77 at its true rate
// asked for 2,400.00 on 119-001, which holds 800.00, and the load stopped; the
// only way through was `"ivaRate": "0"`, a bill of 11,600.00 with no IVA and a
// line at 0 %, its rate and its base lost.
// ============================================================

const RFC = 'XAXX010101000';
const NS = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3';

/** [NumCta, Desc, SubCtaDe, CodAgrup, Nivel, Natur, SaldoFin at 2025-12-31]. */
const CHART: readonly (readonly [string, string, string | null, string, number, 'D' | 'A', string])[] = [
  ['100', 'Activo', null, '100', 1, 'D', '100800.00'],
  ['102', 'Bancos', '100', '102', 2, 'D', '100000.00'],
  ['102-001', 'Banco del Bajio', '102', '102.01', 3, 'D', '100000.00'],
  ['119', 'IVA pendiente de acreditar', '100', '119', 2, 'D', '800.00'],
  ['119-001', 'IVA pendiente de pago', '119', '119.01', 3, 'D', '800.00'],
  ['200', 'Pasivo', null, '200', 1, 'A', '17400.00'],
  ['201', 'Proveedores', '200', '201', 2, 'A', '17400.00'],
  ['201-001', 'Proveedores nacionales', '201', '201.01', 3, 'A', '17400.00'],
  ['300', 'Capital contable', null, '300', 1, 'A', '83400.00'],
  ['301', 'Capital social', '300', '301', 2, 'A', '83400.00'],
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

const F77: OpeningDocument = {
  cuenta: '201-001', documento: 'F-77', contraparte: 'Papelera del Centro', rfc: 'PCE010101AAA',
  fecha: '2025-12-01', vencimiento: '2026-01-15', importe: '11600.00', ivaRate: '0.16', ivaPending: false,
};
const F88: OpeningDocument = {
  cuenta: '201-001', documento: 'F-88', contraparte: 'Tornillos Industriales', rfc: 'TIN010101AAA',
  fecha: '2025-12-10', vencimiento: '2026-01-24', importe: '5800.00', ivaRate: '0.16',
};

let f: Fixture;
const ctxOf = (fx: Fixture) => ({ tenantId: fx.tenantId, entityId: fx.entityId });

async function migrated(name: string): Promise<Fixture> {
  const own = await crearEntidadHermana(f, name);
  await importSatChart(ctxOf(own), { entityId: own.entityId, xml: CHART_XML, userId: own.userId });
  const ids = Object.fromEntries(
    (await query<{ code: string; id: string }>(`SELECT code, id FROM accounts WHERE entity_id = $1`, [own.entityId]))
      .rows.map((x) => [x.code, x.id])
  );
  for (const [role, code] of [['cxp', '201-001'], ['banco', '102-001'], ['iva_pendiente_acreditar', '119-001']]) {
    await setAccountRole(own.entityId, own.tenantId, role, ids[code], { userId: own.userId });
  }
  return own;
}
const load = (own: Fixture, documents: OpeningDocument[] = [F77, F88]) =>
  importOpeningBalance(ctxOf(own), { entityId: own.entityId, xml: TRIAL_BALANCE, userId: own.userId, documentos: documents });

interface BillRow {
  id: string; vendor_id: string; number: string; subtotal: string; tax_amount: string; total_amount: string;
  je: string | null; lines: string | null; pending: boolean | null;
}
const billsOf = async (entityId: string) =>
  (await query<BillRow>(
    `SELECT b.id, b.vendor_id, b.vendor_invoice_number AS number, b.subtotal::text, b.tax_amount::text,
            b.total_amount::text, b.journal_entry_id::text AS je, b.opening_iva_pending AS pending,
            (SELECT string_agg(concat_ws('/', COALESCE(bl.tax_rate::text, '-'), bl.tipo_factor, bl.valor_actos::text,
                                         bl.tax_amount::text), ' | ' ORDER BY bl.line_number)
               FROM bill_lines bl WHERE bl.bill_id = b.id) AS lines
       FROM bills b WHERE b.entity_id = $1 AND b.status <> 'void' ORDER BY b.vendor_invoice_number`,
    [entityId]
  )).rows;

/** Debit balances of the posted ledger on the pending-IVA account and on the account of the role iva_acreditable. */
async function ivaBalances(own: Fixture): Promise<{ pending: string; creditable: string }> {
  const r = await query<{ role: string; b: string }>(
    `SELECT ar.role, COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS b
       FROM account_roles ar
       LEFT JOIN journal_entry_lines l ON l.account_id = ar.account_id
        AND l.journal_entry_id IN (SELECT id FROM journal_entries WHERE entity_id = $1 AND status = 'posted')
      WHERE ar.entity_id = $1 AND ar.qualifier IS NULL AND ar.role IN ('iva_pendiente_acreditar', 'iva_acreditable')
      GROUP BY ar.role`,
    [own.entityId]
  );
  const of = (role: string) => r.rows.find((x) => x.role === role)?.b ?? '0.00';
  return { pending: of('iva_pendiente_acreditar'), creditable: of('iva_acreditable') };
}
/** What each application of the bill stored as released. */
const stored = async (own: Fixture, billId: string) =>
  (await query<{ iva: string | null }>(
    `SELECT pa.iva_reclass_amount::text AS iva
       FROM payment_applications pa JOIN bills b ON b.id = pa.bill_id
      WHERE b.entity_id = $1 AND pa.bill_id = $2 ORDER BY pa.created_at`,
    [own.entityId, billId]
  )).rows.map((x) => x.iva);
const pay = (own: Fixture, bill: BillRow, amount: string, date = '2026-01-15') =>
  recordVendorPayment(
    { entityId: own.entityId, counterpartyId: bill.vendor_id, paymentAmount: amount, paymentDate: date,
      paymentMethod: 'spei', applications: [{ documentId: bill.id, amountApplied: amount }] },
    own.userId
  );

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1005 opening payable IVA credited', { runningYearOpen: true });
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId });
});

afterAll(async () => {
  await closeReopenedOpeningMonths();
  await drainAttestations(3000);
  await closeDatabase();
});

describe('MNE-001-1005: an open payable whose IVA the previous system already credited says so with a word of its own', () => {
  it('without the word the true rate stops the load (2,400.00 asked, 800.00 parked): the answer is not a false rate 0', async () => {
    const own = await migrated('MNE-001-1005 without the word');
    const r = await load(own, [{ ...F77, ivaPending: undefined }, F88]);
    expect(r.escrito).toBe(false);
    const stop = r.findings.filter((x) => x.severidad === 'bloquea');
    expect(stop.map((x) => [x.regla, x.numCta])).toEqual([['APE-CXP-IVA-SIN-SALDO', '119-001']]);
    expect(stop[0].mensaje).toContain('2400.00');
    expect(stop[0].mensaje).toContain('800.00');
    // The finding names the word that says it, instead of only «fix the rate».
    expect(stop[0].messageKey?.key).toBe('migration.opening.payable_iva_not_parked');
    expect(await billsOf(own.entityId)).toEqual([]);
  });

  it('F-77 keeps 10,000.00 + 1,600.00 at 16 %, asks nothing of 119-001, is named by a warning, and its column says false', async () => {
    const own = await migrated('MNE-001-1005 the case');
    const r = await load(own);
    expect(r.findings.filter((x) => x.severidad === 'bloquea')).toEqual([]);
    expect(r.escrito).toBe(true);
    expect(r.apBills).toBe(2);
    expect(r.findings.filter((x) => x.regla.startsWith('APE-CXP-'))).toEqual([
      expect.objectContaining({
        regla: 'APE-CXP-IVA-YA-ACREDITADO', severidad: 'aviso', numCta: '201-001',
        messageKey: { key: 'migration.opening.payable_iva_settled', params: { count: 1, tax: '1600.00', documents: 'F-77' } },
      }),
    ]);
    expect(await billsOf(own.entityId)).toEqual([
      expect.objectContaining({
        number: 'F-77', subtotal: '10000.0000', tax_amount: '1600.0000', total_amount: '11600.0000',
        je: r.asiento?.id, lines: '16.00/tasa/10000.0000/1600.0000', pending: false,
      }),
      expect.objectContaining({
        number: 'F-88', subtotal: '5000.0000', tax_amount: '800.0000', total_amount: '5800.0000',
        lines: '16.00/tasa/5000.0000/800.0000', pending: true,
      }),
    ]);
    const ap = await apReconcile(own.entityId);
    expect([ap.mayor, ap.subdiario, ap.diferencia]).toEqual(['17400.00', '17400.00', '0.00']);
  });

  it('paying both releases 800.00 for F-88 and nothing for F-77; January\'s DIOT and IVA paper count F-88 only', async () => {
    const own = await migrated('MNE-001-1005 paid');
    expect((await load(own)).escrito).toBe(true);
    const [f77, f88] = await billsOf(own.entityId);
    expect(await ivaBalances(own)).toEqual({ pending: '800.00', creditable: '0.00' });

    await pay(own, f77, '11600.00');
    // Nothing parked for F-77, nothing released: 119-001 keeps F-88's 800.00 and creditable IVA does not move.
    expect(await ivaBalances(own)).toEqual({ pending: '800.00', creditable: '0.00' });
    expect(await stored(own, f77.id)).toEqual(['0.0000']);

    await pay(own, f88, '5800.00');
    expect(await ivaBalances(own)).toEqual({ pending: '0.00', creditable: '800.00' });
    expect(await stored(own, f88.id)).toEqual(['800.0000']);
    expect((await apReconcile(own.entityId)).diferencia).toBe('0.00');

    // F-77's IVA was credited before the opening: January's DIOT declares F-88 alone, and nothing for F-77.
    const diot = await construirDiot({ tenantId: own.tenantId, entityId: own.entityId, anio: 2026, mes: 1 });
    const declared = diot.renglones.flatMap((x) => x.documentos.map((d) => d.billId));
    expect(declared).toEqual([f88.id]);
    expect(diot.hallazgos.filter((h) => h.documentId === f77.id)).toEqual([]);
    const wp = await buildIvaWorkpaper({ tenantId: own.tenantId, entityId: own.entityId, year: 2026, month: 1 });
    expect(wp.contributions.creditable.map((c) => c.documentId)).toEqual([f88.id]);
    expect(Number(wp.figures.creditable.tasa16.iva).toFixed(2)).toBe('800.00');
    // The month of its own date, before go-live, reads it as credited then, whole; F-88 waits for its payment.
    const december = await construirDiot({ tenantId: own.tenantId, entityId: own.entityId, anio: 2025, mes: 12 });
    expect(december.renglones.flatMap((x) => x.documentos.map((d) => d.billId))).toEqual([f77.id]);
    expect(december.renglones[0].desglose.tasa16).toEqual({ base: '10000.0000', iva: '1600.0000' });
  });

  it('a reload after voiding the opening (087) takes F-77 over and keeps its word', async () => {
    const own = await migrated('MNE-001-1005 reload');
    const first = await load(own, [{ ...F77, ivaPending: undefined, ivaRate: '0' }, F88]);
    expect(first.escrito).toBe(true);
    const [before] = await billsOf(own.entityId);
    expect(before).toMatchObject({ subtotal: '11600.0000', tax_amount: '0.0000', pending: true });

    await voidJournalEntry(first.asiento?.id ?? '', own.userId, 'F-77 said a false rate 0');
    // MNE-001-1216: the opening closes a sealed 2025; reloading it reopens its December.
    await reopenOpeningMonth(own);
    const second = await load(own);
    expect(second.escrito).toBe(true);
    expect((await billsOf(own.entityId))[0]).toMatchObject({
      id: before.id, subtotal: '10000.0000', tax_amount: '1600.0000', je: second.asiento?.id,
      lines: '16.00/tasa/10000.0000/1600.0000', pending: false,
    });
  });

  it('the column: bills.opening_iva_pending is a nullable boolean with no default (migration 374)', async () => {
    const col = await query<{ data_type: string; is_nullable: string; column_default: string | null }>(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'bills' AND column_name = 'opening_iva_pending'`
    );
    expect(col.rows).toEqual([{ data_type: 'boolean', is_nullable: 'YES', column_default: null }]);
  });
});
