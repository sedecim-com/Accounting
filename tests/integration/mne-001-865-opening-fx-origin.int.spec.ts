import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { anotherFirmRecords } from './helpers/another-firms-rates.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { setAccountRole } from '../../src/services/accounting/account-roles-service.js';
import { importSatChart } from '../../src/services/accounting/sat-chart-import.js';
import { checkOpeningBalance, importOpeningBalance } from '../../src/services/accounting/opening-balance.js';
import { revalueForeignBalances } from '../../src/services/accounting/fx-revaluation.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-865 · #1078 · THE OPENING KEEPS THE ORIGIN OF A DOLLAR BANK
//
// The failing case of the review of 27 Nov 2026 (report 01, G03), by hand.
// A firm arrives with a dollar bank account holding USD 10,000.00, booked at
// 185,000.00 at the cut (31 Dec 2025):
//
//   ASSETS   102-001 Bank, pesos     100 000.00 D
//            102-002 Bank, dollars   185 000.00 D   ← USD 10,000.00
//   EQUITY   301     Share capital   285 000.00 A
//
// In January it deposits USD 1,000.00 at 18.80 = 18,800.00, and January
// closes at 19.00. The bank holds USD 11,000.00, worth 11,000.00 × 19.00 =
// 209,000.00 against a book value of 185,000.00 + 18,800.00 = 203,800.00:
// the revaluation is +5,200.00. An opening in pesos only leaves the
// revaluation seeing USD 1,000.00: 19,000.00 − 18,800.00 = +200.00.
//
// The implied rate of the opening is 185,000.00 ÷ 10,000.00 = 18.5.
// ============================================================

const RFC = 'XAXX010101000';
const NS = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3';

/** [NumCta, Desc, SubCtaDe, CodAgrup, Nivel, Natur, SaldoFin at 2025-12-31]. */
const CHART: readonly (readonly [string, string, string | null, string, number, 'D' | 'A', string])[] = [
  ['100', 'Activo', null, '100', 1, 'D', '285000.00'],
  ['102', 'Bancos', '100', '102', 2, 'D', '285000.00'],
  ['102-001', 'Banco nacional', '102', '102.01', 3, 'D', '100000.00'],
  ['102-002', 'Banco en dolares', '102', '102.02', 3, 'D', '185000.00'],
  ['300', 'Capital contable', null, '300', 1, 'A', '285000.00'],
  ['301', 'Capital social', '300', '301', 2, 'A', '285000.00'],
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

const DOLLARS = { account: '102-002', currency: 'USD', foreignAmount: '10000.00' };

let f: Fixture;
const ctxOf = (fx: Fixture) => ({ tenantId: fx.tenantId, entityId: fx.entityId });

/** A sibling entity with the migrated chart, its dollar account under the role `banco`. */
async function migrated(name: string) {
  const own = await crearEntidadHermana(f, name);
  await importSatChart(ctxOf(own), { entityId: own.entityId, xml: CHART_XML, userId: own.userId });
  const ids = Object.fromEntries(
    (await query<{ code: string; id: string }>(`SELECT code, id FROM accounts WHERE entity_id = $1`, [own.entityId]))
      .rows.map((x) => [x.code, x.id])
  );
  await setAccountRole(own.entityId, own.tenantId, 'banco', ids['102-002'], { userId: own.userId });
  await seedPolicies(ctxOf(own));
  return { own, ids };
}
const load = (own: Fixture, foreignBalances = [DOLLARS]) =>
  importOpeningBalance(ctxOf(own), { entityId: own.entityId, xml: TRIAL_BALANCE, userId: own.userId, foreignBalances });
const answer = (own: Fixture, key: string, value: string) => resolvePolicy(ctxOf(own), key, value, own.userId, 'test');

/** The opening's lines as the ledger holds them, by account code. */
const openingLines = async (entityId: string) =>
  (await query<{ code: string; debit: string | null; credit: string | null; currency: string | null; fd: string | null; rate: string | null }>(
    `SELECT a.code, l.debit_amount::text AS debit, l.credit_amount::text AS credit, l.currency_code AS currency,
            l.foreign_debit::text AS fd, l.exchange_rate::text AS rate
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id
       JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.source_type = 'opening_balance'
      ORDER BY a.code COLLATE "C"`,
    [entityId]
  )).rows;
const entries = async (entityId: string) =>
  Number((await query<{ n: string }>('SELECT count(*) AS n FROM journal_entries WHERE entity_id = $1', [entityId])).rows[0].n);

apartarCatalogos('exchange_rates');

beforeAll(async () => {
  f = await crearInquilino('MNE-001-865 opening fx origin');
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId });
  // Another firm recorded its own for the same days (MNE-001-656).
  await anotherFirmRecords(['2026-01-31', '2025-12-31'], ['dof', 'banco_mexico']);
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2026-01-31', tasa: '19.0000', fuente: 'dof', creadoPor: f.userId });
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2025-12-31', tasa: '18.5000', fuente: 'dof', creadoPor: f.userId });
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2025-12-31', tasa: '18.4000', fuente: 'banco_mexico', creadoPor: f.userId });
}, 120_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('MNE-001-865 · the opening loads a dollar bank with its origin', () => {
  let own: Fixture;

  it('closing fx revalue of January posts +5,200.00: 11,000.00 × 19.00 − 203,800.00, not +200.00', async () => {
    own = (await migrated('MNE-001-865 the case')).own;
    const r = await load(own);
    expect(r.findings.filter((x) => x.severidad === 'bloquea')).toEqual([]);
    expect(r.escrito).toBe(true);
    // January: USD 1,000.00 deposited at 18.80 = 18,800.00, a contribution of capital.
    await createJournalEntry(
      own.entityId, '2026-01-15', JournalEntryType.STANDARD, 'USD deposit',
      [
        { account_id: (await idOf(own, '102-002')), debit_amount: '18800.00', credit_amount: null,
          currency_code: 'USD', foreign_debit: '1000.00', foreign_credit: null, exchange_rate: '18.80', description: 'USD 1,000.00 at 18.80' },
        { account_id: (await idOf(own, '301')), debit_amount: null, credit_amount: '18800.00', description: 'Capital in USD' },
      ],
      own.userId,
      { autoPost: true }
    );
    // 11,000.00 × 19.00 − 203,800.00 = +5,200.00 (an opening in pesos only gave +200.00).
    const run = await revalueForeignBalances(ctxOf(own), own.periodos[1], own.userId, { dryRun: true });
    expect(run.lines.map((l) => [l.accountCode, l.foreignBalance, l.bookBalance, l.difference])).toEqual([
      ['102-002', '11000.0000', '203800.0000', '5200.0000'],
    ]);
    expect([run.gain, run.loss]).toEqual(['5200.0000', '0.0000']);
  });

  it('opening_fx_rate = implied_by_book_value (default): 185,000.00 for USD 10,000.00 is booked at 18.5, the pesos unchanged', async () => {
    expect(await openingLines(own.entityId)).toEqual([
      { code: '102-001', debit: '100000.0000', credit: null, currency: null, fd: null, rate: null },
      { code: '102-002', debit: '185000.0000', credit: null, currency: 'USD', fd: '10000.0000', rate: '18.5000000000' },
      { code: '301', debit: null, credit: '285000.0000', currency: null, fd: null, rate: null },
    ]);
    // The opening still equals the client's balanza to the cent.
    const check = await checkOpeningBalance(ctxOf(own), { entityId: own.entityId, xml: TRIAL_BALANCE });
    expect(check.comparison.iguales).toBe(true);
  });

  it('closing_rate_at_cutoff: the cut day\'s DOF of 18.50 gives 185,000.00 back, and the load books that rate', async () => {
    const { own } = await migrated('MNE-001-865 closing rate');
    await answer(own, 'opening_fx_rate', 'closing_rate_at_cutoff');
    const r = await load(own);
    expect(r.findings.filter((x) => x.severidad === 'bloquea')).toEqual([]);
    expect(r.escrito).toBe(true);
    expect((await openingLines(own.entityId)).find((l) => l.code === '102-002')).toMatchObject({
      debit: '185000.0000', currency: 'USD', fd: '10000.0000', rate: '18.5000000000',
    });
  });

  it('closing_rate_at_cutoff at the FIX of 18.40: 184,000.00 is not the 185,000.00 the source holds, so nothing is loaded', async () => {
    const { own } = await migrated('MNE-001-865 not revalued');
    await answer(own, 'opening_fx_rate', 'closing_rate_at_cutoff');
    await answer(own, 'closing_exchange_rate_source', 'fix_banxico');
    const r = await load(own);
    expect(r.escrito).toBe(false);
    expect(r.findings.filter((x) => x.regla.startsWith('APE-FX-'))).toEqual([
      expect.objectContaining({
        regla: 'APE-FX-NOT-AT-CLOSING-RATE', severidad: 'bloquea', numCta: '102-002',
        messageKey: {
          key: 'migration.opening.fx_not_at_closing_rate',
          params: {
            account: '102-002', foreign: '10000.00', currency: 'USD', rate: '18.4000000000', source: 'banco_mexico',
            date: '2025-12-31', expected: '184000.00', book: '185000.00', gap: '1000.00',
          },
        },
      }),
    ]);
    expect(await entries(own.entityId)).toBe(0);
  });

  it('an origin on an account with no balance of its own, or in pesos, stops the load and writes nothing', async () => {
    const { own } = await migrated('MNE-001-865 refused');
    const r = await load(own, [
      { account: '102', currency: 'USD', foreignAmount: '10000.00' },
      { account: '102-001', currency: 'MXN', foreignAmount: '100000.00' },
    ]);
    expect(r.escrito).toBe(false);
    expect(r.findings.filter((x) => x.regla.startsWith('APE-FX-')).map((x) => [x.regla, x.numCta])).toEqual([
      ['APE-FX-NO-BALANCE', '102'],
      ['APE-FX-CURRENCY', '102-001'],
    ]);
    expect(await entries(own.entityId)).toBe(0);
  });
});

async function idOf(own: Fixture, code: string): Promise<string> {
  return (await query<{ id: string }>('SELECT id FROM accounts WHERE entity_id = $1 AND code = $2', [own.entityId, code])).rows[0].id;
}
