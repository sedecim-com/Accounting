/**
 * #1373, part 2: what the opening load (`opening-balance.ts`), its comparison
 * (`opening-balance-check.ts`) and the chart import (`sat-chart-import.ts`)
 * say is a key of the catalogue.
 *
 * Each site is driven here with synthetic files. What it prints in Spanish is
 * compared with `tests/fixtures/accounting/migration-texts-es.json`, recorded
 * by this same spec on the code before the change, so the Spanish twin is what
 * the site printed, byte for byte.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  withTenant: vi.fn((_tenantId: string, act: () => Promise<unknown>) => act()),
}));
vi.mock('../../src/services/audit/audit-log.js', () => ({ registrarAuditoria: vi.fn(), tenantDe: vi.fn(() => Promise.resolve('ten-1')) }));
vi.mock('../../src/services/accounting/posting.js', () => ({ createJournalEntry: vi.fn(), attestEntryAsync: vi.fn() }));
vi.mock('../../src/services/accounting/source-file-archive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/accounting/source-file-archive.js')>()),
  archiveSourceFile: vi.fn(),
}));
vi.mock('../../src/services/accounting/opening-prior-year.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/accounting/opening-prior-year.js')>()),
  priorYearFindings: vi.fn(() => Promise.resolve([])),
  ensurePriorYear: vi.fn(),
  sealYearOfOpening: vi.fn(),
}));
vi.mock('../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));

import { judgeLanguage } from '../../scripts/language/extract.js';
import { query, withTransaction } from '../../src/database/connection.js';
import { t, type Language } from '../../src/i18n/index.js';
import { compareToSource, renderBalanceComparison } from '../../src/services/accounting/opening-balance-check.js';
import {
  checkOpeningBalance,
  importOpeningBalance,
  localizeOpeningReport,
  planOpeningBalance,
  renderOpeningBalanceReport,
  type OpeningAccountRow,
  type OpeningBalanceReport,
  type OpeningDocument,
  type OpeningFinding,
} from '../../src/services/accounting/opening-balance.js';
import {
  importSatChart,
  localizeChartImportReport,
  planSatChartImport,
  renderSatChartImportReport,
  type ExistingAccountRow,
} from '../../src/services/accounting/sat-chart-import.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { getPolicy } from '../../src/services/policy/policy-service.js';
import { readBalanzaComprobacion } from '../../src/services/sat/anexo24/balance-reader.js';
import { readCtaCatalogo } from '../../src/services/sat/anexo24/catalog-reader.js';
import { AppError } from '../../src/utils/errors.js';

const RFC = 'XAXX010101000';
const CTX = { tenantId: 'ten-1', entityId: 'ent-1' };

// ---- the files ------------------------------------------------------------

/** A trial balance file: account and SaldoFin, cutoff December 2025. */
const balance = (rows: Array<[string, string]>, rfc = RFC): string =>
  `<?xml version="1.0" encoding="UTF-8"?><BCE:Balanza xmlns:BCE="http://www.sat.gob.mx/esquemas/ContabilidadE/1_3/BalanzaComprobacion" ` +
  `Version="1.3" RFC="${rfc}" Mes="12" Anio="2025" TipoEnvio="N">` +
  rows.map(([a, end]) => `<BCE:Ctas NumCta="${a}" SaldoIni="${end}" Debe="0.00" Haber="0.00" SaldoFin="${end}"/>`).join('') +
  `</BCE:Balanza>`;

/** One row of a chart file: account, CodAgrup, Natur, Nivel, SubCtaDe. */
type ChartRow = [account: string, group: string, nature?: 'D' | 'A', level?: number, parent?: string];
const chart = (rows: ChartRow[], rfc = RFC): string =>
  `<?xml version="1.0" encoding="UTF-8"?><catalogocuentas:Catalogo ` +
  `xmlns:catalogocuentas="http://www.sat.gob.mx/esquemas/ContabilidadE/1_3/CatalogoCuentas" Version="1.3" RFC="${rfc}" Mes="12" Anio="2025">` +
  rows
    .map(
      ([a, group, nature = 'D', level = 1, parent]) =>
        `<catalogocuentas:Ctas CodAgrup="${group}" NumCta="${a}" Desc="Account ${a}"${parent === undefined ? '' : ` SubCtaDe="${parent}"`} ` +
        `Nivel="${level}" Natur="${nature}"/>`
    )
    .join('') +
  `</catalogocuentas:Catalogo>`;

// ---- the entity -----------------------------------------------------------

const account = (code: string, over: Partial<OpeningAccountRow> = {}): OpeningAccountRow => ({
  id: `id-${code}`, code, name: `Account ${code}`, parent_code: null, account_type: 'asset', normal_balance: 'debit',
  codigo_agrupador_sat: null, is_header: false, is_active: true, allow_manual_entries: true, role: null, ...over,
});
const EQUITY = account('3100', { account_type: 'equity', normal_balance: 'credit' });
const inEntity = (code: string, over: Partial<ExistingAccountRow> = {}): ExistingAccountRow => ({
  id: `id-${code}`, code, name: `Account ${code}`, account_type: 'asset', normal_balance: 'debit', account_level: 1,
  codigo_agrupador_sat: '101', ...over,
});
const document = (over: Partial<OpeningDocument> = {}): OpeningDocument => ({
  cuenta: '1110', documento: 'A-1', contraparte: 'A customer', fecha: '2025-11-01', vencimiento: '2025-12-01', importe: '1000.00', ...over,
});

interface World {
  entity?: boolean;
  years?: Array<{ id?: string; year_number: number; start_date: string }>;
  yearOfThatDay?: boolean;
  accounts?: unknown[];
  standing?: string;
  lost?: 'parent' | 'account';
  loadMode?: string;
}

/** What the database answers, by a fragment of the statement. */
function world(w: World = {}): void {
  const year = { id: 'fy-1', year_number: 2026, start_date: '2026-01-01' };
  const answer = (sql: string): Promise<{ rows: unknown[] }> => {
    const rows = (): unknown[] => {
      if (sql.includes('FROM legal_entities')) {
        return w.entity === false ? [] : [{ tax_id: RFC, tax_id_type: 'rfc', name: 'Acme SA', incorporation_country: 'MX' }];
      }
      if (sql.includes('FROM fiscal_years')) {
        return sql.includes('ORDER BY start_date') ? (w.years ?? []) : w.yearOfThatDay === false ? [] : [year];
      }
      if (sql.includes('FROM accounts a')) return w.accounts ?? [account('1110'), EQUITY];
      if (sql.includes('FROM journal_entries')) {
        return w.standing === undefined ? [] : [{ entry_number: 'JE-2025-1', status: w.standing, entry_date: '2025-12-31' }];
      }
      return [];
    };
    return Promise.resolve({ rows: rows() });
  };
  (query as unknown as Mock).mockImplementation(answer);
  (getPolicy as unknown as Mock).mockResolvedValue({ value: w.loadMode ?? 'contabilizar' });
  (createJournalEntry as unknown as Mock).mockResolvedValue({ id: 'je-1', entry_number: 'JE-2025-9' });
  (withTransaction as unknown as Mock).mockImplementation((act: (c: unknown) => unknown) =>
    act({ query: (sql: string) => Promise.resolve({ rows: sql.startsWith('INSERT INTO accounts') && w.lost === undefined ? [{ id: 'new' }] : [] }) })
  );
}

// ---- how each text is read ------------------------------------------------

/** What a site prints, in one language. */
type Site = (language: Language) => Promise<string>;
const inLanguage = (language: Language) => (key: Parameters<typeof t>[0], params: Parameters<typeof t>[1]) => t(key, params, language);

const refused = (act: () => Promise<unknown>): Site => async (language) => {
  try {
    await act();
  } catch (e) {
    if (e instanceof AppError) return e.localized(language);
    throw e;
  }
  throw new Error('it did not refuse');
};

interface Report {
  findings: ReadonlyArray<Pick<OpeningFinding, 'regla' | 'mensaje'>>;
}
const messageOf = (report: Report, rule: string): string => {
  const found = report.findings.find((f) => f.regla === rule);
  if (found === undefined) throw new Error(`no ${rule}: ${report.findings.map((f) => f.regla).join(', ')}`);
  return found.mensaje;
};

/** The finding `rule` of the plan of an opening. */
const opening = (rule: string, rows: Array<[string, string]>, accounts: OpeningAccountRow[], documents: OpeningDocument[] = [], start = '2026-01-01'): Site =>
  (language) => {
    const plan = planOpeningBalance(readBalanzaComprobacion(balance(rows)), accounts, documents, { id: 'fy-1', yearNumber: 2026, startDate: start });
    return Promise.resolve(messageOf(localizeOpeningReport(plan, inLanguage(language)), rule));
  };
/** The finding `rule` of an opening whose control account holds one document. */
const withDocument = (rule: string, ...documents: Array<Partial<OpeningDocument>>): Site =>
  opening(rule, [['1110', '1000.00'], ['3100', '1000.00']], [account('1110', { role: 'cxc' }), EQUITY], documents.map(document));

const load = (w: World, over: Partial<Parameters<typeof importOpeningBalance>[1]> = {}) => {
  world(w);
  return importOpeningBalance(CTX, { entityId: 'ent-1', xml: balance([['1110', '1000.00'], ['3100', '1000.00']]), userId: 'u-1', ...over });
};
const openingText = (report: OpeningBalanceReport, language: Language): string => {
  const translate = inLanguage(language);
  return renderOpeningBalanceReport(localizeOpeningReport(report, translate), translate);
};

/** The finding `rule` of the plan of a chart import. */
const chartFinding = (rule: string, rows: ChartRow[], existing: ExistingAccountRow[] = []): Site => (language) =>
  Promise.resolve(messageOf(localizeChartImportReport(planSatChartImport(readCtaCatalogo(chart(rows)), existing), inLanguage(language)), rule));
const loadChart = (w: World, rows: ChartRow[], over: Partial<Parameters<typeof importSatChart>[1]> = {}) => {
  world({ accounts: [], ...w });
  return importSatChart(CTX, { entityId: 'ent-1', xml: chart(rows), userId: 'u-1', ...over });
};
const chartText = async (report: ReturnType<typeof importSatChart>, language: Language): Promise<string> => {
  const translate = inLanguage(language);
  return renderSatChartImportReport(localizeChartImportReport(await report, translate), translate);
};

/** Two accounts of the source against the ledger's. */
const comparison = (ours: Array<[string, string]>, memorandum: string[] = []): Site => (language) => {
  const row = (r: [string, string], i: number) => ({ fila: i + 1, numCta: r[0], saldoIni: '0', debe: '0', haber: '0', saldoFin: r[1] });
  const source: Array<[string, string]> = [['1110', '100.00'], ['1120', '50.00'], ['8100', '7.00']];
  const shapes = ours.map(([code]) => ({ code, parentCode: null, natur: 'D' as const }));
  return Promise.resolve(
    renderBalanceComparison(compareToSource(source.map(row), ours.map(row), shapes, { memorandum: new Set(memorandum) } as never), inLanguage(language))
  );
};

const CUSTOMERS = account('1110', { role: 'cxc' });
const VENDORS = account('2110', { role: 'cxp', account_type: 'liability', normal_balance: 'credit' });
const PLAIN: Array<[string, string]> = [['1110', '1000.00'], ['3100', '1000.00']];
/** A chart with one row of each thing the report lists. */
const MIXED: ChartRow[] = [['100', '101'], ['200', ''], ['300', '999.99'], ['800', '801.01'], ['900', '']];

const SITES: Record<string, Site> = {
  // ---- opening-balance.ts · the findings
  'opening.APE-CORTE': opening('APE-CORTE', PLAIN, [account('1110'), EQUITY], [], '2027-01-01'),
  'opening.APE-CUENTA-DESCONOCIDA': opening('APE-CUENTA-DESCONOCIDA', PLAIN, [EQUITY]),
  'opening.APE-DOCUMENTO-HUERFANO': withDocument('APE-DOCUMENTO-HUERFANO', { cuenta: '1199' }),
  'opening.APE-DOCUMENTO-DUPLICADO': withDocument('APE-DOCUMENTO-DUPLICADO', {}, {}),
  'opening.APE-DOCUMENTO-IMPORTE': withDocument('APE-DOCUMENTO-IMPORTE', { importe: 'a lot' }),
  'opening.APE-DOCUMENTO-ESCALA': withDocument('APE-DOCUMENTO-ESCALA', { importe: '1000.00005' }),
  'opening.APE-DOCUMENTO-FUERA-DE-RANGO': withDocument('APE-DOCUMENTO-FUERA-DE-RANGO', { importe: '1e16' }),
  'opening.APE-DOCUMENTO-SIN-SALDO': withDocument('APE-DOCUMENTO-SIN-SALDO', { importe: '0' }),
  'opening.APE-DOCUMENTO-CONTRARIO': withDocument('APE-DOCUMENTO-CONTRARIO', { importe: '-5.00' }),
  'opening.APE-SIN-VENCIMIENTO': withDocument('APE-SIN-VENCIMIENTO', { vencimiento: '' }),
  'opening.APE-RESIDUO-CONTRARIO': opening('APE-RESIDUO-CONTRARIO', [['1100', '70.00'], ['1110', '120.00'], ['3100', '70.00']], [
    account('1100'), account('1110', { parent_code: '1100' }), EQUITY,
  ]),
  'opening.APE-CUENTA-NO-POSTEABLE archived': opening('APE-CUENTA-NO-POSTEABLE', PLAIN, [account('1110', { is_active: false }), EQUITY]),
  'opening.APE-CUENTA-NO-POSTEABLE header': opening('APE-CUENTA-NO-POSTEABLE', PLAIN, [account('1110', { is_header: true }), EQUITY]),
  'opening.APE-CUENTA-NO-POSTEABLE closed': opening('APE-CUENTA-NO-POSTEABLE', PLAIN, [account('1110', { allow_manual_entries: false }), EQUITY]),
  'opening.APE-CXC-AGREGADA': opening('APE-CXC-AGREGADA', PLAIN, [CUSTOMERS, EQUITY]),
  'opening.APE-CXC-AGREGADA inherited': opening('APE-CXC-AGREGADA', [['1110-01', '1000.00'], ['3100', '1000.00']], [
    CUSTOMERS, account('1110-01', { parent_code: '1110' }), EQUITY,
  ]),
  'opening.APE-CXP-AGREGADA': opening('APE-CXP-AGREGADA', [['1110', '1000.00'], ['2110', '1000.00']], [account('1110'), VENDORS]),
  'opening.APE-DETALLE-NO-CUADRA short': withDocument('APE-DETALLE-NO-CUADRA', { importe: '900.00' }),
  'opening.APE-DETALLE-NO-CUADRA over': withDocument('APE-DETALLE-NO-CUADRA', { importe: '900.00' }, { documento: 'A-2', importe: '200.00' }),
  'opening.APE-RESULTADO-ABIERTO': opening('APE-RESULTADO-ABIERTO', PLAIN, [account('1110', { account_type: 'expense' }), EQUITY]),
  'opening.APE-RESULTADO-ABIERTO nine': opening(
    'APE-RESULTADO-ABIERTO',
    Array.from({ length: 9 }, (_, i): [string, string] => [`600${i}`, '1.00']),
    Array.from({ length: 9 }, (_, i) => account(`600${i}`, { account_type: 'expense' }))
  ),
  'opening.APE-SIN-IMPORTES': opening('APE-SIN-IMPORTES', [['1110', '0.00']], [account('1110')]),
  'opening.APE-NO-CUADRA': opening('APE-NO-CUADRA', [['1110', '1000.00'], ['3100', '900.00']], [account('1110'), EQUITY]),
  'opening.APE-YA-CARGADA posted': async (l) => messageOf(localizeOpeningReport(await load({ standing: 'posted' }), inLanguage(l)), 'APE-YA-CARGADA'),
  'opening.APE-YA-CARGADA draft': async (l) => messageOf(localizeOpeningReport(await load({ standing: 'draft' }), inLanguage(l)), 'APE-YA-CARGADA'),
  'opening.APE-YA-CARGADA meanwhile': async (l) => {
    world();
    (withTransaction as unknown as Mock).mockRejectedValue({ code: '23505', constraint: 'uq_je_apertura_por_entidad_y_fecha' });
    const report = await importOpeningBalance(CTX, { entityId: 'ent-1', xml: balance(PLAIN), userId: 'u-1' });
    return messageOf(localizeOpeningReport(report, inLanguage(l)), 'APE-YA-CARGADA');
  },
  // ---- opening-balance.ts · the refusals
  'opening.entity': refused(() => load({ entity: false })),
  'opening.other taxpayer': refused(() => load({}, { xml: balance(PLAIN, 'AAA010101AAA') })),
  'opening.year by id': refused(() => load({ yearOfThatDay: false }, { fiscalYearId: 'fy-9' })),
  'opening.no year at all': refused(() => load({ yearOfThatDay: false })),
  'opening.no year that day': refused(() =>
    load({ yearOfThatDay: false, years: [{ year_number: 2024, start_date: '2024-01-01' }, { year_number: 2025, start_date: '2025-01-01' }] })
  ),
  'check.entity': refused(() => (world({ entity: false }), checkOpeningBalance(CTX, { entityId: 'ent-1', xml: balance(PLAIN) }))),
  'check.other taxpayer': refused(() => (world(), checkOpeningBalance(CTX, { entityId: 'ent-1', xml: balance(PLAIN, 'AAA010101AAA') }))),
  // ---- opening-balance.ts · the report
  'opening.report posted': async (l) => openingText(await load({}), l),
  'opening.report dry run, draft': async (l) => openingText(await load({ loadMode: 'borrador' }, { dryRun: true }), l),
  'opening.report draft': async (l) => openingText({ ...(await load({}, { dryRun: true })), loadMode: 'draft', asiento: { id: 'je', entry_number: 'JE-1' } }, l),
  'opening.report stopped': async (l) => openingText(await load({ accounts: [CUSTOMERS, EQUITY] }), l),
  'opening.report unknown account': async (l) => openingText(await load({ accounts: [EQUITY] }), l),
  'opening.report subledger': async (l) => {
    const plan = planOpeningBalance(readBalanzaComprobacion(balance(PLAIN)), [CUSTOMERS, EQUITY], [document()], { id: 'fy-1', yearNumber: 2026, startDate: '2026-01-01' });
    return openingText({ ...(await load({}, { dryRun: true })), ...plan, arInvoices: 1, apBills: 2 }, l);
  },
  // ---- opening-balance-check.ts
  'comparison.equal': comparison([['1110', '100.00'], ['1120', '50.00'], ['8100', '7.00']]),
  'comparison.equal, memorandum out': comparison([['1110', '100.00'], ['1120', '50.00']], ['8100']),
  'comparison.different': comparison([['1110', '90.00'], ['1190', '3.00'], ['8100', '7.00']], ['8100']),
  // ---- sat-chart-import.ts · the findings
  'chart.IMP-CICLO': chartFinding('IMP-CICLO', [['100', '101', 'D', 2, '200'], ['200', '101', 'D', 2, '100']]),
  'chart.IMP-CUENTAS-DE-ORDEN by group': chartFinding('IMP-CUENTAS-DE-ORDEN', [['800', '801.01']]),
  'chart.IMP-CUENTAS-DE-ORDEN by parent': chartFinding('IMP-CUENTAS-DE-ORDEN', [['800-01', '101', 'D', 2, '800']], [inEntity('800', { codigo_agrupador_sat: '801.01' })]),
  'chart.IMP-CUENTAS-DE-ORDEN by new parent': async (l) => {
    const plan = planSatChartImport(readCtaCatalogo(chart([['800', '801.01'], ['800-01', '101', 'D', 2, '800']])), []);
    return localizeChartImportReport(plan, inLanguage(l)).findings[1].mensaje;
  },
  'chart.IMP-ORDEN-YA-EN-EL-MAYOR': chartFinding('IMP-ORDEN-YA-EN-EL-MAYOR', [['800', '801.01']], [inEntity('800')]),
  'chart.IMP-YA-EXISTIA-DISTINTA': chartFinding('IMP-YA-EXISTIA-DISTINTA', [['100', '102', 'A']], [inEntity('100', { name: 'Cash' })]),
  'chart.IMP-PADRE-OMITIDO': chartFinding('IMP-PADRE-OMITIDO', [['200', ''], ['200-01', '101', 'D', 2, '200']]),
  'chart.IMP-PADRE-AUSENTE': chartFinding('IMP-PADRE-AUSENTE', [['200-01', '101', 'D', 2, '200']]),
  'chart.IMP-RUBRO-AMBIGUO expense': chartFinding('IMP-RUBRO-AMBIGUO', [['700', '700', 'D']]),
  'chart.IMP-RUBRO-AMBIGUO revenue': chartFinding('IMP-RUBRO-AMBIGUO', [['700', '700', 'A']]),
  'chart.IMP-SIN-TIPO absent': chartFinding('IMP-SIN-TIPO', [['200', '']]),
  'chart.IMP-SIN-TIPO unknown': chartFinding('IMP-SIN-TIPO', [['200', '999.99']]),
  'chart.IMP-TIPO-HEREDADO absent': chartFinding('IMP-TIPO-HEREDADO', [['100', '101'], ['100-01', '', 'D', 2, '100']]),
  'chart.IMP-TIPO-HEREDADO unknown': chartFinding('IMP-TIPO-HEREDADO', [['100', '101'], ['100-01', '999.99', 'D', 2, '100']]),
  'chart.IMP-NIVEL-DISCREPA root': chartFinding('IMP-NIVEL-DISCREPA', [['100', '101', 'D', 3]]),
  'chart.IMP-NIVEL-DISCREPA under': chartFinding('IMP-NIVEL-DISCREPA', [['100', '101'], ['100-01', '101', 'D', 3, '100']]),
  'chart.IMP-NATUR-CONTRA-TIPO': chartFinding('IMP-NATUR-CONTRA-TIPO', [['402', '402', 'D']]),
  // The site named `--parcial`, a flag the command never had: it is `--partial`, in both languages.
  'chart.IMP-INCOMPLETO': async (l) =>
    messageOf(localizeChartImportReport(await loadChart({}, [['100', '101'], ['200', '']]), inLanguage(l)), 'IMP-INCOMPLETO').replace('--partial', '--parcial'),
  // ---- sat-chart-import.ts · the refusals
  'chart.entity': refused(() => loadChart({ entity: false }, [['100', '101']])),
  'chart.other taxpayer': refused(() => loadChart({}, [], { xml: chart([['100', '101']], 'AAA010101AAA') })),
  'chart.account lost': refused(() => loadChart({ lost: 'account' }, [['100', '101']])),
  // ---- sat-chart-import.ts · the report
  'chart.report stopped': async (l) => (await chartText(loadChart({}, MIXED), l)).replace('--partial', '--parcial'),
  'chart.report dry run': (l) => chartText(loadChart({}, MIXED, { dryRun: true, parcial: true }), l),
  'chart.report written': (l) => chartText(loadChart({ accounts: [inEntity('100')] }, [['100', '101'], ['110', '102']]), l),
};

beforeEach(() => world());

describe('#1373 · the Spanish twin prints what each site printed before', () => {
  it('every site, byte for byte', async () => {
    const printed: Record<string, string> = {};
    for (const [site, read] of Object.entries(SITES)) printed[site] = await read('es');
    await expect(`${JSON.stringify(printed, null, 2)}\n`).toMatchFileSnapshot('../fixtures/accounting/migration-texts-es.json');
  });
});

describe('#1373 · the English comes from the catalogue', () => {
  it.each(Object.keys(SITES))('%s is not Spanish', async (site) => {
    const [en, es] = [await SITES[site]('en'), await SITES[site]('es')];
    expect(en).not.toBe(es);
    // Codes, policy values and the SAT's own names are typed as they are; the file readers' findings (LEC-*) are still prose.
    const prose = en.replace(/\w+_\w+( = \w+)?/g, '').replace('UFIN del ejercicio', '');
    for (const line of prose.split('\n').filter((l) => !l.includes(' LEC-'))) expect(judgeLanguage(line).spanish, line).toBe(false);
  });

  it('a chart short of a type tells the flag that exists, in both languages', async () => {
    for (const language of ['en', 'es'] as const) {
      const report = localizeChartImportReport(await loadChart({}, [['100', '101'], ['200', '']]), inLanguage(language));
      expect(messageOf(report, 'IMP-INCOMPLETO')).toContain('--partial');
      expect(report.omitidas[0].detalle).toBe(language === 'en' ? 'no CodAgrup and no parent to inherit from' : 'sin CodAgrup y sin padre del que heredar');
    }
  });
});

describe('#1373 · what does not follow the reader', () => {
  it('a finding nobody rendered yet says its key and its figures', () => {
    const plan = planSatChartImport(readCtaCatalogo(chart([['100', '102', 'A']])), [inEntity('100', { name: 'Cash' })]);
    const [found] = plan.findings;
    expect(found.mensaje).toContain('migration.chart.already_different {"account":"100"');
    expect(found.messageKey?.lists?.differences).toHaveLength(3);
  });

  it('the description stored with the opening entry stays in Spanish', async () => {
    await load({});
    expect((createJournalEntry as unknown as Mock).mock.calls.at(-1)?.[3]).toBe(
      'Saldos de apertura del ejercicio 2026 · BalanzaComprobacion 2025-12 del sistema anterior'
    );
  });

  it('the findings of the file readers are printed as they were written', () => {
    const plan = planSatChartImport(readCtaCatalogo(chart([['100', '101'], ['100', '101']])), []);
    const repeated = (findings: Report['findings']) => findings.find((f) => f.regla === 'LEC-NUMCTA-DUPLICADO')?.mensaje;
    expect(repeated(localizeChartImportReport(plan, inLanguage('en')).findings)).toBe(repeated(plan.findings));
  });
});
