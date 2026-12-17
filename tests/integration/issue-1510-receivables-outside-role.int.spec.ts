import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { setAccountRole } from '../../src/services/accounting/account-roles-service.js';
import { arReconcile } from '../../src/services/ar/ar-controls.js';
import { importSatChart } from '../../src/services/accounting/sat-chart-import.js';
import { importOpeningBalance, type OpeningDocument } from '../../src/services/accounting/opening-balance.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';

// ============================================================
// DECISION REVIEW #1510 · RECEIVABLES ON 105 AND 107 TOGETHER LOAD WITH THEIR DOCUMENTS
//
// RCFF art. 33 apartado B fr. V asks to relate each operation with the
// balances that give the final figures of the accounts, and the Anexo 24
// código agrupador keeps 105 Clientes and 107 Deudores diversos apart. A firm
// arriving with both had no way in: 107 without documents blocks as an
// aggregate (APE-CXC-AGREGADA), and with them every account other than the
// one of the `cxc` role blocked (APE-CXC-OTRA-CUENTA). The payable side
// already kept the documents of another account as opening lines, with a
// warning; this is its mirror. By hand:
//
//   ASSETS      102-001 Bank                    100 000 D
//               105-001 Customers               116 000 D   ← A-123, 100,000 + 16,000 of IVA
//               107-001 Sundry debtors            5 000 D   ← D-7, a loan to an employee
//               → 100 Assets                    221 000 D
//   LIABILITIES 209-001 IVA not yet collected    16 000 A   ← the IVA of A-123
//               → 200 Liabilities                16 000 A
//   EQUITY      301     Share capital           205 000 A
//
// 221 000 = 16 000 + 205 000: the entry foots with no plug. One invoice of
// 116,000.00 on 105-001, one opening line of 5,000.00 on 107-001, and a
// warning naming 107-001.
// ============================================================

const RFC = 'XAXX010101000';
const NS = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3';

/** [NumCta, Desc, SubCtaDe, CodAgrup, Nivel, Natur, SaldoFin at 2025-12-31]. */
const CHART: readonly (readonly [string, string, string | null, string, number, 'D' | 'A', string])[] = [
  ['100', 'Activo', null, '100', 1, 'D', '221000.00'],
  ['102', 'Bancos', '100', '102', 2, 'D', '100000.00'],
  ['102-001', 'Banco del Bajio', '102', '102.01', 3, 'D', '100000.00'],
  ['105', 'Clientes', '100', '105', 2, 'D', '116000.00'],
  ['105-001', 'Clientes nacionales', '105', '105.01', 3, 'D', '116000.00'],
  ['107', 'Deudores diversos', '100', '107', 2, 'D', '5000.00'],
  ['107-001', 'Funcionarios y empleados', '107', '107.01', 3, 'D', '5000.00'],
  ['200', 'Pasivo', null, '200', 1, 'A', '16000.00'],
  ['209', 'IVA trasladado no cobrado', '200', '209', 2, 'A', '16000.00'],
  ['209-001', 'IVA trasladado no cobrado', '209', '209.01', 3, 'A', '16000.00'],
  ['300', 'Capital contable', null, '300', 1, 'A', '205000.00'],
  ['301', 'Capital social', '300', '301', 2, 'A', '205000.00'],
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
  CHART.map(([num, , , , , , s]) => `<BCE:Ctas NumCta="${num}" SaldoIni="${s}" Debe="0.00" Haber="0.00" SaldoFin="${s}"/>`)
    .join('') +
  '</BCE:Balanza>';

const A123: OpeningDocument = {
  cuenta: '105-001', documento: 'A-123', contraparte: 'Aceros del Norte SA', rfc: 'ANO010101AAA',
  fecha: '2025-11-02', vencimiento: '2025-12-02', importe: '116000.00', ivaRate: '0.16',
};
/** A sundry debtor is no sale: it carries no IVA rate, and none is asked of it. */
const D7: OpeningDocument = {
  cuenta: '107-001', documento: 'D-7', contraparte: 'Juan Perez Lopez', fecha: '2025-10-15', vencimiento: '2026-04-15',
  importe: '5000.00',
};

let f: Fixture;
const ctxOf = (fx: Fixture) => ({ tenantId: fx.tenantId, entityId: fx.entityId });

beforeAll(async () => {
  f = await crearInquilino('#1510 receivables outside the cxc role');
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId });
});

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('#1510: receivables on 105 and 107 together load with their documents', () => {
  it('105-001 (role cxc) becomes one invoice of 116,000.00; 107-001 stays one opening line of 5,000.00, named by a warning', async () => {
    const own = await crearEntidadHermana(f, '#1510 105 and 107');
    await importSatChart(ctxOf(own), { entityId: own.entityId, xml: CHART_XML, userId: own.userId });
    const ids = Object.fromEntries(
      (await query<{ code: string; id: string }>(`SELECT code, id FROM accounts WHERE entity_id = $1`, [own.entityId]))
        .rows.map((x) => [x.code, x.id])
    );
    for (const [role, code] of [['cxc', '105-001'], ['banco', '102-001'], ['iva_trasladado_no_cobrado', '209-001']]) {
      await setAccountRole(own.entityId, own.tenantId, role, ids[code], { userId: own.userId });
    }

    const r = await importOpeningBalance(ctxOf(own), {
      entityId: own.entityId, xml: TRIAL_BALANCE, userId: own.userId, documentos: [A123, D7],
    });
    expect(r.findings.filter((x) => x.severidad === 'bloquea')).toEqual([]);
    expect(r.escrito).toBe(true);
    expect(r.arInvoices).toBe(1);
    expect(r.findings.filter((x) => x.regla === 'APE-CXC-FUERA-DEL-ROL')).toEqual([
      expect.objectContaining({
        severidad: 'aviso', numCta: '107-001',
        messageKey: {
          key: 'migration.opening.receivable_outside_role',
          params: { account: '107-001', roleAccount: '105-001', count: 1, documents: 'D-7' },
        },
      }),
    ]);

    const invoices = await query<{ invoice_number: string; total_amount: string; tax_amount: string; je: string }>(
      `SELECT invoice_number, total_amount::text, tax_amount::text, journal_entry_id::text AS je
         FROM invoices WHERE entity_id = $1`,
      [own.entityId]
    );
    expect(invoices.rows).toEqual([
      { invoice_number: 'A-123', total_amount: '116000.0000', tax_amount: '16000.0000', je: r.asiento?.id },
    ]);
    const on107 = await query<{ debit: string | null; credit: string | null }>(
      `SELECT l.debit_amount::text AS debit, l.credit_amount::text AS credit
         FROM journal_entry_lines l
         JOIN journal_entries je ON je.id = l.journal_entry_id AND je.entity_id = $1
        WHERE l.journal_entry_id = $2 AND l.account_id = $3`,
      [own.entityId, r.asiento?.id, ids['107-001']]
    );
    expect(on107.rows).toEqual([{ debit: '5000.0000', credit: null }]);
    expect((await query(`SELECT 1 FROM customers WHERE entity_id = $1`, [own.entityId])).rowCount).toBe(1);

    // `ar reconcile` reads the role account only: 116,000.00 against the one invoice.
    const reconciliation = await arReconcile(own.entityId);
    expect([reconciliation.control_balance, reconciliation.delta]).toEqual(['116000.00', '0.00']);
  });
});
