import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { crearInquilino, crearEntidadHermana, reopenOpeningMonth, closeReopenedOpeningMonths, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import {
  createJournalEntry,
  drainAttestations,
  postJournalEntry,
  voidJournalEntry,
} from '../../src/services/accounting/posting.js';
import { importSatChart } from '../../src/services/accounting/sat-chart-import.js';
import { importOpeningBalance } from '../../src/services/accounting/opening-balance.js';
import { generarBalanza } from '../../src/services/sat/anexo24/balanza-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-1216 · #1078 · THE FIRST TRIAL BALANCE AFTER A MIGRATION DECLARES
// THE OPENING AS ITS INITIAL BALANCE
//
// The owner's answer to MNE-001-877 (option B, #1289, Q6): for every new
// load, January's Anexo 24 file declares as SaldoIni the December SaldoFin
// the client filed from the previous system, and as Debe and Haber only
// January's own movements. Before, the opening was dated January 1st, inside
// January, so the file declared SaldoIni 0.00 and the whole opening as the
// month's Debe and Haber.
//
// The opening is now the closing balance of the previous fiscal year: dated
// on the cutoff day, in a year that is born sealed and holds nothing else,
// carried into January by the carry-forward that already exists. A load made
// before this change stays where it is: its opening is dated on the first
// day of its own year, and nothing rewrites it.
//
// The migration, by hand (the chart and file of MNE-001-099's spec):
//   102-001 Banco del Bajío 50,000.00 D   ·   301 Capital social 50,000.00 A
//   January 15: capital contribution, Dr 102-001 7,500.00 / Cr 301 7,500.00.
//   January's file: 102-001 SaldoIni 50,000.00 · Debe 7,500.00 · Haber 0.00 · SaldoFin 57,500.00
//                   301     SaldoIni 50,000.00 · Debe 0.00 · Haber 7,500.00 · SaldoFin 57,500.00
//   Before: 102-001 SaldoIni 0.00 · Debe 57,500.00, and 301 SaldoIni 0.00 · Haber 57,500.00.
// ============================================================

const RFC = 'XAXX010101000';
const NS_CAT = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3/CatalogoCuentas';
const NS_BAL = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3/BalanzaComprobacion';

const ACCOUNTS = [
  { num: '100', desc: 'Activo', agrup: '100', nivel: 1, natur: 'D' },
  { num: '102', desc: 'Bancos', padre: '100', agrup: '102', nivel: 2, natur: 'D' },
  { num: '102-001', desc: 'Banco del Bajio', padre: '102', agrup: '102.01', nivel: 3, natur: 'D' },
  { num: '300', desc: 'Capital contable', agrup: '300', nivel: 1, natur: 'A' },
  { num: '301', desc: 'Capital social', padre: '300', agrup: '301', nivel: 2, natur: 'A' },
] as const;

const CHART_XML =
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<catalogocuentas:Catalogo xmlns:catalogocuentas="${NS_CAT}" Version="1.3" RFC="${RFC}" Mes="12" Anio="2025">` +
  ACCOUNTS.map(
    (c) =>
      `<catalogocuentas:Ctas CodAgrup="${c.agrup}" NumCta="${c.num}" Desc="${c.desc}"` +
      `${'padre' in c ? ` SubCtaDe="${c.padre}"` : ''} Nivel="${c.nivel}" Natur="${c.natur}"/>`
  ).join('') +
  `</catalogocuentas:Catalogo>`;

/** The December 2025 file of the previous system: every account at `balance`. */
const balanceXml = (balance: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<BCE:Balanza xmlns:BCE="${NS_BAL}" Version="1.3" RFC="${RFC}" Mes="12" Anio="2025" TipoEnvio="N">` +
  ACCOUNTS.map(
    (c) => `<BCE:Ctas NumCta="${c.num}" SaldoIni="${balance}" Debe="0.00" Haber="0.00" SaldoFin="${balance}"/>`
  ).join('') +
  `</BCE:Balanza>`;

const ctxOf = (fx: Fixture) => ({ tenantId: fx.tenantId, entityId: fx.entityId });

let tenant: Fixture;

async function accountId(fx: Fixture, code: string): Promise<string> {
  const r = await query<{ id: string }>('SELECT id FROM accounts WHERE entity_id = $1 AND code = $2', [fx.entityId, code]);
  return r.rows[0].id;
}

async function migrated(name: string): Promise<Fixture> {
  const fx = await crearEntidadHermana(tenant, name);
  await importSatChart(ctxOf(fx), { entityId: fx.entityId, xml: CHART_XML, userId: fx.userId });
  return fx;
}

async function load(fx: Fixture, balance = '50000.00') {
  return importOpeningBalance(ctxOf(fx), { entityId: fx.entityId, xml: balanceXml(balance), userId: fx.userId });
}

/** January 15: a capital contribution of 7,500.00. */
async function contribution(fx: Fixture): Promise<void> {
  await createJournalEntry(
    fx.entityId,
    '2026-01-15',
    JournalEntryType.STANDARD,
    'Capital contribution',
    [
      { account_id: await accountId(fx, '102-001'), debit_amount: '7500.00', credit_amount: null, description: '' },
      { account_id: await accountId(fx, '301'), debit_amount: null, credit_amount: '7500.00', description: '' },
    ],
    fx.userId,
    { autoPost: true }
  );
}

/** The <Ctas> nodes of January's Anexo 24 file, by account. */
async function january(fx: Fixture): Promise<Record<string, string>> {
  const b = await generarBalanza(fx.entityId, { periodo: fx.periodos[1], dryRun: true });
  return Object.fromEntries(
    b.xml
      .split('\n')
      .map((l) => /NumCta="([^"]+)" (SaldoIni="[^"]+" Debe="[^"]+" Haber="[^"]+" SaldoFin="[^"]+")/.exec(l))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => [m[1], m[2]])
  );
}

async function yearOf(fx: Fixture, yearNumber: number) {
  const year = await query<{ id: string; status: string; start_date: string; end_date: string }>(
    `SELECT id, status, start_date::text AS start_date, end_date::text AS end_date
       FROM fiscal_years WHERE entity_id = $1 AND year_number = $2`,
    [fx.entityId, yearNumber]
  );
  const periods = await query<{ period_number: number; status: string }>(
    `SELECT period_number, status FROM fiscal_periods
      WHERE entity_id = $1 AND fiscal_year_id = $2 ORDER BY period_number`,
    [fx.entityId, year.rows[0]?.id ?? null]
  );
  return { year: year.rows[0], periods: periods.rows };
}

async function openings(fx: Fixture) {
  const r = await query<{ id: string; entry_date: string; status: string; period: number; year: number; reversed: boolean }>(
    `SELECT je.id, je.entry_date::text AS entry_date, je.status, fp.period_number AS period,
            fy.year_number AS year, je.reversed_by_entry_id IS NOT NULL AS reversed
       FROM journal_entries je
       JOIN fiscal_periods fp ON fp.id = je.fiscal_period_id
       JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id
      WHERE je.entity_id = $1 AND je.source_type = 'opening_balance'
      ORDER BY je.created_at`,
    [fx.entityId]
  );
  return r.rows;
}

const BANK = (opening: string, debit: string, ending: string) =>
  `SaldoIni="${opening}" Debe="${debit}" Haber="0.00" SaldoFin="${ending}"`;
const CAPITAL = (opening: string, credit: string, ending: string) =>
  `SaldoIni="${opening}" Debe="0.00" Haber="${credit}" SaldoFin="${ending}"`;

beforeAll(async () => {
  tenant = await crearInquilino('MNE-001-1216 opening as initial balance');
  enterTenant(tenant.tenantId);
  await seedPolicies({ tenantId: tenant.tenantId });
});

afterAll(async () => {
  await closeReopenedOpeningMonths();
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a new load (MNE-001-1216)', () => {
  let fx: Fixture;

  beforeAll(async () => {
    fx = await migrated('MNE-001-1216 new load');
    const r = await load(fx);
    expect(r.findings.filter((x) => x.severidad === 'bloquea')).toEqual([]);
    expect(r.escrito).toBe(true);
    await contribution(fx);
  });

  it("T1 · January's Anexo 24 file declares December's filed SaldoFin as SaldoIni, and only January's movements", async () => {
    const jan = await january(fx);
    expect(jan['102-001']).toBe(BANK('50000.00', '7500.00', '57500.00'));
    expect(jan['102']).toBe(BANK('50000.00', '7500.00', '57500.00'));
    expect(jan['100']).toBe(BANK('50000.00', '7500.00', '57500.00'));
    expect(jan['301']).toBe(CAPITAL('50000.00', '7500.00', '57500.00'));
    expect(jan['300']).toBe(CAPITAL('50000.00', '7500.00', '57500.00'));
  });

  it('T2 · the opening is the closing balance of 2025, dated on the cutoff day, its only entry', async () => {
    expect(await openings(fx)).toEqual([
      expect.objectContaining({ entry_date: '2025-12-31', status: 'posted', year: 2025, period: 12, reversed: false }),
    ]);
    const others = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM journal_entries
        WHERE entity_id = $1 AND entry_date <= '2025-12-31' AND source_type IS DISTINCT FROM 'opening_balance'`,
      [fx.entityId]
    );
    expect(others.rows[0].n).toBe('0');
  });

  it('T3 · 2025 is born sealed: every period hard-closed and the year closed', async () => {
    const { year, periods } = await yearOf(fx, 2025);
    expect(year).toMatchObject({ status: 'closed', start_date: '2025-01-01', end_date: '2025-12-31' });
    expect(periods.map((p) => p.period_number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(new Set(periods.map((p) => p.status))).toEqual(new Set(['hard_close']));
  });

  it("T4 · the carry-forward seeds January's beginning balances with the file's", async () => {
    const r = await query<{ code: string; beginning: string }>(
      `SELECT a.code, ab.beginning_balance::text AS beginning
         FROM account_balances ab JOIN accounts a ON a.id = ab.account_id
        WHERE ab.entity_id = $1 AND ab.fiscal_period_id = $2 AND ab.beginning_balance <> 0
        ORDER BY a.code COLLATE "C"`,
      [fx.entityId, fx.periodos[1]]
    );
    expect(r.rows).toEqual([
      { code: '102-001', beginning: '50000.0000' },
      { code: '301', beginning: '-50000.0000' },
    ]);
  });

  it('T5 · loading it again is refused as already loaded', async () => {
    const again = await load(fx);
    expect(again.escrito).toBe(false);
    expect(again.findings.map((x) => x.regla)).toContain('APE-YA-CARGADA');
  });
});

describe('a reload after a void (087)', () => {
  it('T6 · is refused while December 2025 is sealed, and loads into it once reopened', async () => {
    const fx = await migrated('MNE-001-1216 reload');
    const first = await load(fx);
    await voidJournalEntry(first.asiento?.id ?? '', fx.userId, 'wrong source file', { mirrorDate: '2026-01-02' });

    const refused = await load(fx, '60000.00');
    expect(refused.escrito).toBe(false);
    const sealed = refused.findings.find((x) => x.regla === 'APE-EJERCICIO-ANTERIOR-SELLADO');
    expect(sealed).toMatchObject({ severidad: 'bloquea', messageKey: { key: 'migration.opening.prior_year_sealed' } });
    expect(sealed?.messageKey?.params).toMatchObject({ year: 2025, date: '2025-12-31' });

    await reopenOpeningMonth(fx);

    const second = await load(fx, '60000.00');
    expect(second.findings.filter((x) => x.severidad === 'bloquea')).toEqual([]);
    expect(second.escrito).toBe(true);
    expect((await openings(fx)).map((o) => [o.entry_date, o.reversed])).toEqual([
      ['2025-12-31', true],
      ['2025-12-31', false],
    ]);
    const after = await yearOf(fx, 2025);
    expect(after.year.status).toBe('closed');
    expect(new Set(after.periods.map((p) => p.status))).toEqual(new Set(['hard_close']));

    // The first opening is in 2025 and its mirror on January 2nd: January
    // begins with both, and the mirror is January's own movement.
    await contribution(fx);
    const jan = await january(fx);
    expect(jan['102-001']).toBe(`SaldoIni="110000.00" Debe="7500.00" Haber="50000.00" SaldoFin="67500.00"`);
    expect(jan['301']).toBe(`SaldoIni="110000.00" Debe="50000.00" Haber="7500.00" SaldoFin="67500.00"`);
  });

  it('T7 · reopened first and voided with its mirror on the cutoff day, January begins with the new file alone', async () => {
    const fx = await migrated('MNE-001-1216 clean reload');
    const first = await load(fx);
    await reopenOpeningMonth(fx);
    await voidJournalEntry(first.asiento?.id ?? '', fx.userId, 'wrong source file', { mirrorDate: '2025-12-31' });
    const second = await load(fx, '60000.00');
    expect(second.escrito).toBe(true);
    expect((await yearOf(fx, 2025)).year.status).toBe('closed');
    await contribution(fx);
    const jan = await january(fx);
    expect(jan['102-001']).toBe(BANK('60000.00', '7500.00', '67500.00'));
    expect(jan['301']).toBe(CAPITAL('60000.00', '7500.00', '67500.00'));
  });
});

describe('a load made before this change (dated on the first day of its own year)', () => {
  it('T8 · stays where it is: January still declares it as movement, no 2025 is created, and a load is refused', async () => {
    const fx = await migrated('MNE-001-1216 earlier load');
    await createJournalEntry(
      fx.entityId,
      '2026-01-01',
      JournalEntryType.ADJUSTING,
      'Saldos de apertura del ejercicio 2026 · before MNE-001-1216',
      [
        { account_id: await accountId(fx, '102-001'), debit_amount: '50000.00', credit_amount: null, description: '' },
        { account_id: await accountId(fx, '301'), debit_amount: null, credit_amount: '50000.00', description: '' },
      ],
      fx.userId,
      { autoPost: true, sourceType: 'opening_balance' }
    );
    await contribution(fx);

    const again = await load(fx);
    expect(again.escrito).toBe(false);
    expect(again.findings.map((x) => x.regla)).toContain('APE-YA-CARGADA');

    expect((await yearOf(fx, 2025)).year).toBeUndefined();
    expect((await openings(fx)).map((o) => [o.entry_date, o.year, o.period])).toEqual([['2026-01-01', 2026, 1]]);
    const jan = await january(fx);
    expect(jan['102-001']).toBe(BANK('0.00', '57500.00', '57500.00'));
  });
});

describe('a previous year this system already keeps', () => {
  it('T9 · with an entry of its own, the load is refused: the opening would count that year twice', async () => {
    const fx = await migrated('MNE-001-1216 year with entries');
    const before = await load(fx);
    expect(before.escrito).toBe(true);
    // A stray entry typed in 2025 after reopening it: what a load must not
    // land on top of, once its opening is voided.
    await reopenOpeningMonth(fx);
    await createJournalEntry(
      fx.entityId,
      '2025-12-15',
      JournalEntryType.STANDARD,
      'A December sale typed in this system',
      [
        { account_id: await accountId(fx, '102-001'), debit_amount: '100.00', credit_amount: null, description: '' },
        { account_id: await accountId(fx, '301'), debit_amount: null, credit_amount: '100.00', description: '' },
      ],
      fx.userId,
      { autoPost: true }
    );
    await voidJournalEntry(before.asiento?.id ?? '', fx.userId, 'wrong source file', { mirrorDate: '2025-12-31' });

    const refused = await load(fx);
    expect(refused.escrito).toBe(false);
    const found = refused.findings.find((x) => x.regla === 'APE-EJERCICIO-ANTERIOR-CON-MOVIMIENTOS');
    expect(found).toMatchObject({ severidad: 'bloquea', messageKey: { key: 'migration.opening.prior_year_has_entries' } });
    expect(found?.messageKey?.params).toMatchObject({ year: 2025, count: 1 });
  });
});

describe('apertura_modo_de_carga = borrador', () => {
  it('T10 · the draft waits in an open 2025, and `entry post` seals the year it closes', async () => {
    const fx = await migrated('MNE-001-1216 draft');
    await resolvePolicy(ctxOf(fx), 'apertura_modo_de_carga', 'borrador', fx.userId, 'MNE-001-1216');
    const r = await load(fx);
    expect(r.loadMode).toBe('draft');
    expect(r.escrito).toBe(true);
    expect((await openings(fx)).map((o) => [o.entry_date, o.status, o.year])).toEqual([['2025-12-31', 'draft', 2025]]);
    expect((await yearOf(fx, 2025)).year.status).toBe('open');

    await postJournalEntry(r.asiento?.id ?? '', fx.userId);
    const { year, periods } = await yearOf(fx, 2025);
    expect(year.status).toBe('closed');
    expect(new Set(periods.map((p) => p.status))).toEqual(new Set(['hard_close']));
    await contribution(fx);
    expect((await january(fx))['102-001']).toBe(BANK('50000.00', '7500.00', '57500.00'));
  });
});
