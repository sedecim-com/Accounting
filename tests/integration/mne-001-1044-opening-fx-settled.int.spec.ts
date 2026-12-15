import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { setAccountRole } from '../../src/services/accounting/account-roles-service.js';
import { importSatChart } from '../../src/services/accounting/sat-chart-import.js';
import { importOpeningBalance, type OpeningDocument } from '../../src/services/accounting/opening-balance.js';
import { recordCustomerPayment, recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { arReconcile } from '../../src/services/ar/ar-controls.js';
import { apReconcile } from '../../src/services/ap/ap-controls.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';

// ============================================================
// MNE-001-1044 · #1078 · A DOLLAR DOCUMENT OF THE OPENING IS COLLECTED AND
// PAID END TO END, WITH ITS REALIZED DIFFERENCE
//
// The opening of MNE-001-865 part 2 (mne-001-865-opening-fx-documents), by
// hand. At the cut (31 Dec 2025) the firm holds USD 10,000.00 in the bank,
// owes USD 10,000.00 to F-1 and is owed USD 10,000.00 by C-1, each booked at
// 17.2345: 10,000.00 × 17.2345 = 172,345.00.
//
// On 15 Jan 2026 the DOF publishes 17.50. Each document is settled whole that
// day, at that rate: 10,000.00 × 17.50 = 175,000.00.
//
//   Collect C-1   102-002 DR 175,000.00  USD 10,000.00 @ 17.50
//                 105-001 CR 172,345.00  USD 10,000.00 @ 17.2345
//                 4320    CR   2,655.00  realized gain  (NIF B-15)
//
//   Pay F-1       201-001 DR 172,345.00  USD 10,000.00 @ 17.2345
//                 102-002 CR 175,000.00  USD 10,000.00 @ 17.50
//                 6320    DR   2,655.00  realized loss  (NIF B-15)
//
// 175,000.00 − 172,345.00 = 2,655.00 on each side. Both controls end at 0.00
// with nothing open, so ar reconcile and ap reconcile give 0, and the bank
// still holds USD 10,000.00 at 172,345.00.
// ============================================================

const RFC = 'XAXX010101000';
const NS = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3';
const DAY = '2026-01-15';

/** [NumCta, Desc, SubCtaDe, CodAgrup, Nivel, Natur, SaldoFin at 2025-12-31]: the 865 chart. */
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
const TRIAL_BALANCE =
  `<?xml version="1.0" encoding="UTF-8"?><BCE:Balanza xmlns:BCE="${NS}/BalanzaComprobacion" ` +
  `Version="1.3" RFC="${RFC}" Mes="12" Anio="2025" TipoEnvio="N">` +
  CHART.map(([num, , , , , , s]) =>
    `<BCE:Ctas NumCta="${num}" SaldoIni="${s}" Debe="0.00" Haber="0.00" SaldoFin="${s}"/>`).join('') +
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
let own: Fixture;
let dollarBank: string;
const ctxOf = (fx: Fixture) => ({ tenantId: fx.tenantId, entityId: fx.entityId });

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
      ORDER BY a.code COLLATE "C"`,
    [entryId]
  );
  return rows.map((r) => r.line);
}

/** The bank's ledger balance, in pesos and in its dollars. */
const bankBalance = async () =>
  (await query<{ book: string; usd: string }>(
    `SELECT SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::numeric(19,2)::text AS book,
            SUM(COALESCE(l.foreign_debit, 0) - COALESCE(l.foreign_credit, 0))::numeric(19,2)::text AS usd
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id
       JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code = '102-002'`,
    [own.entityId]
  )).rows[0];

const documentOf = async (table: 'invoices' | 'bills') =>
  (await query<{ id: string; due: string; status: string; rate: string }>(
    `SELECT id, amount_due::numeric(19,2)::text AS due, status, exchange_rate::text AS rate
       FROM ${table} WHERE entity_id = $1`,
    [own.entityId]
  )).rows;

apartarCatalogos('exchange_rates');

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1044 opening fx settled');
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId });
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2025-12-31', tasa: '17.2345', fuente: 'dof', creadoPor: f.userId });
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: DAY, tasa: '17.5000', fuente: 'dof', creadoPor: f.userId });

  own = await crearEntidadHermana(f, 'MNE-001-1044 migrated');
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
  // The dollar account the firm moves the money through, on the migrated 102-002.
  dollarBank = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, is_active)
     VALUES ($1, $2, 'Cuenta en dolares', 'Banco de prueba', $3, 'USD', true)`,
    [dollarBank, own.entityId, ids['102-002']]
  );
  const r = await importOpeningBalance(ctxOf(own), {
    entityId: own.entityId, xml: TRIAL_BALANCE, userId: own.userId, documentos: [C1, F1], foreignBalances: [BANK],
  });
  expect(r.findings.filter((x) => x.severidad === 'bloquea')).toEqual([]);
  expect(r.escrito).toBe(true);
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('MNE-001-1044 · the dollar documents of the opening are settled at 17.50 with their realized difference', () => {
  it('collecting C-1 whole at 17.50: 175,000.00 into the bank, 172,345.00 out of 105-001, 2,655.00 of gain on 4320', async () => {
    const [invoice] = await documentOf('invoices');
    expect(invoice.rate).toBe('17.2345000000');
    const r = await recordCustomerPayment({
      entityId: own.entityId, paymentAmount: '10000.00', paymentDate: DAY, paymentMethod: 'spei',
      bankAccountId: dollarBank, applications: [{ documentId: invoice.id, amountApplied: '10000.00' }],
    }, own.userId);
    expect(await linesOf(r.journalEntry!.id)).toEqual([
      '102-002 DR 175000.00 USD 10000.00 @ 17.5',
      '105-001 CR 172345.00 USD 10000.00 @ 17.2345',
      '4320 CR 2655.00',
    ]);
    expect(await documentOf('invoices')).toEqual([expect.objectContaining({ due: '0.00', status: 'paid' })]);
  });

  it('paying F-1 whole at 17.50: 172,345.00 off 201-001, 175,000.00 out of the bank, 2,655.00 of loss on 6320', async () => {
    const [bill] = await documentOf('bills');
    expect(bill.rate).toBe('17.2345000000');
    const r = await recordVendorPayment({
      entityId: own.entityId, paymentAmount: '10000.00', paymentDate: DAY, paymentMethod: 'wire',
      bankAccountId: dollarBank, applications: [{ documentId: bill.id, amountApplied: '10000.00' }],
    }, own.userId);
    expect(await linesOf(r.journalEntry!.id)).toEqual([
      '102-002 CR 175000.00 USD 10000.00 @ 17.5',
      '201-001 DR 172345.00 USD 10000.00 @ 17.2345',
      '6320 DR 2655.00',
    ]);
    expect(r.diferenciaCambiaria).toMatchObject({ tipo: 'perdida', montoFuncional: '2655.0000', tasaPago: '17.5000000000' });
    expect(await documentOf('bills')).toEqual([expect.objectContaining({ due: '0.00', status: 'paid' })]);
  });

  it('ar reconcile and ap reconcile give 0 with nothing open, and the bank still holds USD 10,000.00 at 172,345.00', async () => {
    const ar = await arReconcile(own.entityId);
    expect([ar.control_balance, ar.open_invoices, ar.delta, ar.balanced]).toEqual(['0.00', '0.00', '0.00', true]);
    const ap = await apReconcile(own.entityId);
    expect([ap.mayor, ap.subdiario, ap.diferencia, ap.cuadra]).toEqual(['0.00', '0.00', '0.00', true]);
    expect(await bankBalance()).toEqual({ book: '172345.00', usd: '10000.00' });
  });
});
