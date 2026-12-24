import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  withTenant: vi.fn(async (_tenantId: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../../src/services/audit/audit-log.js', () => ({
  registrarAuditoria: vi.fn(),
  tenantDe: vi.fn(async () => 'tenant-1'),
}));
vi.mock('../../src/services/accounting/posting.js', () => ({
  createJournalEntry: vi.fn(),
  attestEntryAsync: vi.fn(),
}));
vi.mock('../../src/services/ar/opening-invoices.js', () => ({
  openingReceivableIvaPolicy: (value: string) => (value === 'assume_zero_rate' ? value : 'require_rate'),
  prepareOpeningInvoices: vi.fn(),
  writeOpeningInvoices: vi.fn(),
  keyed: (rule: string, severity: string, account: string, key: string, params: object) =>
    ({ regla: rule, severidad: severity, numCta: account, mensaje: `${key} ${JSON.stringify(params)}`, messageKey: { key, params } }),
}));
vi.mock('../../src/services/ap/opening-bills.js', () => ({
  openingPayableIvaPolicy: (value: string) => (value === 'assume_zero_rate' ? value : 'require_rate'),
  prepareOpeningBills: vi.fn(),
  writeOpeningBills: vi.fn(),
}));
// #1510: the draft keeps its documents through the transaction's client, which is a stub here.
vi.mock('../../src/services/accounting/opening-draft-documents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/accounting/opening-draft-documents.js')>()),
  keepDraftOpeningDocuments: vi.fn(),
}));
// MNE-001-865: the cut day's closing rate, read under opening_fx_rate = closing_rate_at_cutoff.
vi.mock('../../src/services/accounting/fx-revaluation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/accounting/fx-revaluation.js')>()),
  closingRate: vi.fn(),
}));
vi.mock('../../src/services/policy/policy-service.js', () => ({
  getPolicy: vi.fn(),
}));
// MNE-001-954: the archive writes through the transaction's client, which is a stub here.
vi.mock('../../src/services/accounting/source-file-archive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/accounting/source-file-archive.js')>()),
  archiveSourceFile: vi.fn(async () => ({ archived: true })),
}));
// MNE-001-1216: the year the opening closes (its findings, its creation and
// its seal) is opening-prior-year's, with its own spec.
vi.mock('../../src/services/accounting/opening-prior-year.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/accounting/opening-prior-year.js')>()),
  priorYearFindings: vi.fn(async () => []),
  ensurePriorYear: vi.fn(),
  sealYearOfOpening: vi.fn(),
}));
// MNE-001-616: the penny check reads the ledger through report-service. The
// real helper runs (its SQL reaches the mocked `query`), wrapped in a spy so a
// test can say which layer was asked, with what, and how many times.
vi.mock('../../src/services/reporting/report-service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/services/reporting/report-service.js')>();
  return { ...real, queryLedgerNetsWithoutReversalPairs: vi.fn(real.queryLedgerNetsWithoutReversalPairs) };
});

import {
  planOpeningBalance as planByKey,
  importOpeningBalance as importByKey,
  checkOpeningBalance,
  renderOpeningBalanceReport as renderByKey,
  localizeOpeningReport,
  subledgerKindOf,
  dayAfterCutoff,
  type OpeningAccountRow,
  type OpeningDocument,
  type OpeningExercise,
  type OpeningBalanceReport,
  type OpeningFinding,
  type Translate,
} from '../../src/services/accounting/opening-balance.js';
import { readBalanzaComprobacion } from '../../src/services/sat/anexo24/balance-reader.js';
import { t } from '../../src/i18n/index.js';
import { readCtaCatalogo } from '../../src/services/sat/anexo24/catalog-reader.js';
import { query, withTransaction } from '../../src/database/connection.js';
import { registrarAuditoria } from '../../src/services/audit/audit-log.js';
import { createJournalEntry, attestEntryAsync } from '../../src/services/accounting/posting.js';
import { AccountingError, ValidationError } from '../../src/utils/errors.js';
import { prepareOpeningInvoices, writeOpeningInvoices } from '../../src/services/ar/opening-invoices.js';
import { prepareOpeningBills, writeOpeningBills } from '../../src/services/ap/opening-bills.js';
import { keepDraftOpeningDocuments } from '../../src/services/accounting/opening-draft-documents.js';
import { getPolicy } from '../../src/services/policy/policy-service.js';
import { queryLedgerNetsWithoutReversalPairs } from '../../src/services/reporting/report-service.js';
import { closingRate } from '../../src/services/accounting/fx-revaluation.js';
import { archiveSourceFile } from '../../src/services/accounting/source-file-archive.js';
import {
  ensurePriorYear,
  priorYearFindings,
  sealYearOfOpening,
} from '../../src/services/accounting/opening-prior-year.js';
import { createHash } from 'node:crypto';

const mockQuery = query as unknown as Mock;

// #1373: the findings and the report are written by key. These cases read them
// in Spanish, as a surface under es-MX prints them, with the words they always had.
const es: Translate = (key, params) => t(key, params, 'es');
const planOpeningBalance = (...args: Parameters<typeof planByKey>) => localizeOpeningReport(planByKey(...args), es);
const importOpeningBalance = async (...args: Parameters<typeof importByKey>) => localizeOpeningReport(await importByKey(...args), es);
const renderOpeningBalanceReport = (r: OpeningBalanceReport, translate: Translate = es) => renderByKey(r, translate);

const ledgerReader = queryLedgerNetsWithoutReversalPairs as unknown as Mock;
const mockTx = withTransaction as unknown as Mock;
const mockAudit = registrarAuditoria as unknown as Mock;
const mockCrear = createJournalEntry as unknown as Mock;
const mockAtestar = attestEntryAsync as unknown as Mock;
const mockPrepareInvoices = prepareOpeningInvoices as unknown as Mock;
const mockWriteInvoices = writeOpeningInvoices as unknown as Mock;
const mockPolicy = getPolicy as unknown as Mock;
const mockPrepareBills = prepareOpeningBills as unknown as Mock;
const mockWriteBills = writeOpeningBills as unknown as Mock;
const mockKeepDraftOpeningDocuments = keepDraftOpeningDocuments as unknown as Mock;
const mockPriorYearFindings = priorYearFindings as unknown as Mock;
const mockEnsurePriorYear = ensurePriorYear as unknown as Mock;
const mockSealYear = sealYearOfOpening as unknown as Mock;
/** What `apertura_modo_de_carga` answers in the test at hand. */
const loadModeIs = (value: string) =>
  mockPolicy.mockResolvedValue({ key: 'apertura_modo_de_carga', value, defined: true });

// ============================================================
// O1 · LA BALANZA DE APERTURA
// ============================================================

const NS = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3/BalanzaComprobacion';

interface FilaXml {
  numCta: string;
  /** Sólo el SaldoFin importa para la apertura; las otras tres se derivan. */
  saldoFin: string;
  saldoIni?: string;
}

function archivo(filas: FilaXml[], cab: Partial<{ rfc: string; mes: string; anio: string }> = {}): string {
  const cuerpo = filas
    .map(
      (f) =>
        `<BCE:Ctas NumCta="${f.numCta}" SaldoIni="${f.saldoIni ?? f.saldoFin}" Debe="0.00" ` +
        `Haber="0.00" SaldoFin="${f.saldoFin}"/>`
    )
    .join('');
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<BCE:Balanza xmlns:BCE="${NS}" Version="1.3" RFC="${cab.rfc ?? 'XAXX010101000'}" ` +
    `Mes="${cab.mes ?? '12'}" Anio="${cab.anio ?? '2025'}" TipoEnvio="N">${cuerpo}</BCE:Balanza>`
  );
}

const cuenta = (p: Partial<OpeningAccountRow> & { code: string }): OpeningAccountRow => ({
  id: `id-${p.code}`,
  code: p.code,
  name: p.name ?? `Cuenta ${p.code}`,
  parent_code: 'parent_code' in p ? (p.parent_code ?? null) : null,
  account_type: p.account_type ?? 'asset',
  normal_balance: p.normal_balance ?? 'debit',
  codigo_agrupador_sat: 'codigo_agrupador_sat' in p ? (p.codigo_agrupador_sat ?? null) : null,
  is_header: p.is_header ?? false,
  is_active: p.is_active ?? true,
  allow_manual_entries: p.allow_manual_entries ?? true,
  role: 'role' in p ? (p.role ?? null) : null,
});

const EJERCICIO: OpeningExercise = { id: 'fy-2026', yearNumber: 2026, startDate: '2026-01-01' };

const CHART_NS = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3/CatalogoCuentas';
/** code, CodAgrup, Natur, SubCtaDe. */
type ChartRow = [string, string, ('D' | 'A')?, string?];
const chart = (rows: ChartRow[], rfc = 'XAXX010101000') =>
  `<?xml version="1.0" encoding="UTF-8"?><catalogocuentas:Catalogo xmlns:catalogocuentas="${CHART_NS}" ` +
  `Version="1.3" RFC="${rfc}" Mes="12" Anio="2025">` +
  rows
    .map(
      ([code, group, nature = 'D', parent]) =>
        `<catalogocuentas:Ctas CodAgrup="${group}" NumCta="${code}" Desc="Account ${code}"` +
        `${parent === undefined ? '' : ` SubCtaDe="${parent}"`} Nivel="1" Natur="${nature}"/>`
    )
    .join('') +
  `</catalogocuentas:Catalogo>`;
const BASE: ChartRow[] = [['1110', '101'], ['3100', '301', 'A']];
const PAIR: ChartRow[] = [['802-01', '802.01'], ['802-02', '802.02', 'A']];

const plan = (
  filas: FilaXml[],
  cuentas: OpeningAccountRow[],
  documentos: OpeningDocument[] = [],
  cab: Partial<{ rfc: string; mes: string; anio: string }> = {},
  ejercicio: OpeningExercise = EJERCICIO,
  /** The migration's catalog (`--chart`), as rows. */
  chartRows?: ChartRow[]
) =>
  planOpeningBalance(
    readBalanzaComprobacion(archivo(filas, cab)),
    cuentas,
    documentos,
    ejercicio,
    chartRows === undefined ? undefined : readCtaCatalogo(chart(chartRows)).rows
  );

const reglas = (p: { findings: readonly { regla: string }[] }) => p.findings.map((f) => f.regla);

// ------------------------------------------------------------
// 1 · LA FECHA: «INICIO DE EJERCICIO» COMO CANDADO
// ------------------------------------------------------------

describe('dayAfterCutoff · aritmética de calendario sin Date', () => {
  it('diciembre abre el ejercicio siguiente', () => {
    expect(dayAfterCutoff('2025', '12')).toBe('2026-01-01');
  });

  it('Mes 13 —la balanza de cierre— cierra diciembre igual', () => {
    expect(dayAfterCutoff('2025', '13')).toBe('2026-01-01');
  });

  it('cualquier otro mes da el primero del siguiente, con su cero delante', () => {
    expect(dayAfterCutoff('2025', '06')).toBe('2025-07-01');
    expect(dayAfterCutoff('2025', '09')).toBe('2025-10-01');
  });
});

describe('el corte tiene que ser el del cierre del ejercicio anterior', () => {
  it('la balanza de JUNIO no abre el ejercicio: bloquea y pide la que sí', () => {
    const p = plan([{ numCta: '1110', saldoFin: '100.00' }], [cuenta({ code: '1110' })], [], {
      mes: '06',
      anio: '2025',
    });
    expect(p.puedeCargarse).toBe(false);
    const h = p.findings.find((f) => f.regla === 'APE-CORTE');
    expect(h?.mensaje).toContain('2025-07-01');
    expect(h?.mensaje).toContain('Mes 12 o Mes 13');
    expect(p.lines).toEqual([]);
  });

  it('la de diciembre del año anterior sí', () => {
    const p = plan([{ numCta: '1110', saldoFin: '100.00' }], [cuenta({ code: '1110' })]);
    expect(reglas(p)).not.toContain('APE-CORTE');
  });
});

// ------------------------------------------------------------
// 2 · EL RESIDUO: NO CONTAR EL DINERO DOS VECES
// ------------------------------------------------------------

describe('planOpeningBalance · el residuo', () => {
  const arbol = [
    cuenta({ code: '1100' }),
    cuenta({ code: '1110', parent_code: '1100' }),
    cuenta({ code: '1120', parent_code: '1100' }),
    cuenta({ code: '2100', normal_balance: 'credit', account_type: 'liability' }),
  ];

  it('la cuenta de mayor NO se postea cuando su saldo está entero en las hijas', () => {
    const p = plan(
      [
        { numCta: '1100', saldoFin: '130.00' },
        { numCta: '1110', saldoFin: '100.00' },
        { numCta: '1120', saldoFin: '30.00' },
        { numCta: '2100', saldoFin: '130.00' },
      ],
      arbol
    );
    expect(p.lines.map((l) => l.code)).toEqual(['1110', '1120', '2100']);
    expect(p.totalDebe).toBe('130.0000');
    expect(p.totalHaber).toBe('130.0000');
    expect(p.puedeCargarse).toBe(true);
  });

  it('la cuenta de mayor CON movimiento propio recibe su residuo', () => {
    // El caso que un «postear sólo las hojas» pierde: 130 declarado con 100 en
    // la hija deja 30 que el sistema viejo llevaba directamente en el mayor.
    const p = plan(
      [
        { numCta: '1100', saldoFin: '130.00' },
        { numCta: '1110', saldoFin: '100.00' },
        { numCta: '2100', saldoFin: '130.00' },
      ],
      arbol
    );
    expect(p.lines.map((l) => [l.code, l.debit, l.credit])).toEqual([
      ['1100', '30.0000', null],
      ['1110', '100.0000', null],
      ['2100', null, '130.0000'],
    ]);
  });

  it('el nieto se resta al ABUELO cuando el padre no viene en el archivo', () => {
    const conNieto = [...arbol, cuenta({ code: '1111', parent_code: '1110' })];
    const p = plan(
      [
        { numCta: '1100', saldoFin: '100.00' },
        { numCta: '1111', saldoFin: '100.00' },
        { numCta: '2100', saldoFin: '100.00' },
      ],
      conNieto
    );
    expect(p.lines.map((l) => l.code)).toEqual(['1111', '2100']);
    expect(p.puedeCargarse).toBe(true);
  });

  it('el signo lo elige la NATURALEZA, no el número: la acreedora se abona', () => {
    const p = plan(
      [
        { numCta: '1110', saldoFin: '500.00' },
        { numCta: '2100', saldoFin: '500.00' },
      ],
      arbol
    );
    expect(p.lines.find((l) => l.code === '2100')).toMatchObject({
      debit: null,
      credit: '500.0000',
    });
  });

  it('una acreedora SOBREGIRADA —saldo deudor— se carga, que es lo que dice el archivo', () => {
    const p = plan(
      [
        { numCta: '1110', saldoFin: '-40.00' },
        { numCta: '2100', saldoFin: '-40.00' },
      ],
      arbol
    );
    expect(p.lines.find((l) => l.code === '2100')).toMatchObject({ debit: '40.0000', credit: null });
    expect(p.lines.find((l) => l.code === '1110')).toMatchObject({ credit: '40.0000', debit: null });
    expect(p.puedeCargarse).toBe(true);
  });

  it('una cuenta en ceros no produce renglón: el CHECK de la 001 prohíbe el importe cero', () => {
    const p = plan(
      [
        { numCta: '1110', saldoFin: '10.00' },
        { numCta: '1120', saldoFin: '0.00' },
        { numCta: '2100', saldoFin: '10.00' },
      ],
      arbol
    );
    expect(p.lines.map((l) => l.code)).toEqual(['1110', '2100']);
  });
});

// ------------------------------------------------------------
// 3 · EL CANDADO DEL «AL PESO»
// ------------------------------------------------------------

describe('el asiento cuadra solo o no se escribe', () => {
  it('un libro de origen descuadrado se NOMBRA y no se pone una cuenta puente', () => {
    const p = plan(
      [
        { numCta: '1110', saldoFin: '100.00' },
        { numCta: '2100', saldoFin: '99.00' },
      ],
      [cuenta({ code: '1110' }), cuenta({ code: '2100', normal_balance: 'credit', account_type: 'liability' })]
    );
    expect(p.puedeCargarse).toBe(false);
    const h = p.findings.find((f) => f.regla === 'APE-NO-CUADRA');
    expect(h?.mensaje).toContain('1.00 de diferencia');
    expect(h?.mensaje).toContain('No se pone una cuenta puente');
  });

  it('una balanza toda en ceros no es una apertura', () => {
    const p = plan([{ numCta: '1110', saldoFin: '0.00' }], [cuenta({ code: '1110' })]);
    expect(reglas(p)).toContain('APE-SIN-IMPORTES');
    expect(p.puedeCargarse).toBe(false);
  });

  it('un archivo que el lector ya rechazó no se planea', () => {
    const roto = archivo([{ numCta: '1110', saldoFin: '1.00' }]).replace('NumCta="1110"', '');
    const p = planOpeningBalance(readBalanzaComprobacion(roto), [], [], EJERCICIO);
    expect(p.puedeCargarse).toBe(false);
    expect(p.lines).toEqual([]);
    expect(reglas(p)).toContain('LEC-BAL-NUMCTA-AUSENTE');
  });
});

// ------------------------------------------------------------
// 4 · LO QUE NO ENTRA
// ------------------------------------------------------------

describe('lo que no entra en una apertura', () => {
  it('una cuenta que el catálogo no creó bloquea y manda a la capa anterior', () => {
    const p = plan([{ numCta: '105-999', saldoFin: '10.00' }], []);
    const h = p.findings.find((f) => f.regla === 'APE-CUENTA-DESCONOCIDA');
    expect(h?.numCta).toBe('105-999');
    expect(h?.mensaje).toContain('importa primero el catálogo');
    expect(p.lines).toEqual([]);
  });

  it('el resultado abierto bloquea: un ejercicio nuevo no abre con ingresos', () => {
    const p = plan(
      [
        { numCta: '1110', saldoFin: '100.00' },
        { numCta: '4100', saldoFin: '100.00' },
      ],
      [
        cuenta({ code: '1110' }),
        cuenta({ code: '4100', normal_balance: 'credit', account_type: 'revenue' }),
      ]
    );
    const h = p.findings.find((f) => f.regla === 'APE-RESULTADO-ABIERTO');
    expect(h?.mensaje).toContain('4100');
    expect(h?.mensaje).toContain('Mes 13');
    expect(p.puedeCargarse).toBe(false);
  });

  it('una cuenta de resultado EN CEROS no bloquea: es lo que trae un cierre bien hecho', () => {
    const p = plan(
      [
        { numCta: '1110', saldoFin: '100.00' },
        { numCta: '4100', saldoFin: '0.00' },
        { numCta: '2100', saldoFin: '100.00' },
      ],
      [
        cuenta({ code: '1110' }),
        cuenta({ code: '4100', normal_balance: 'credit', account_type: 'revenue' }),
        cuenta({ code: '2100', normal_balance: 'credit', account_type: 'liability' }),
      ]
    );
    expect(reglas(p)).not.toContain('APE-RESULTADO-ABIERTO');
    expect(p.puedeCargarse).toBe(true);
  });

  it('con más de ocho cuentas de resultado el mensaje se recorta Y LO DICE', () => {
    // El informe tiene que caber en una pantalla: enumerar cuarenta cuentas
    // esconde el mensaje que importa.
    const nueve = Array.from({ length: 9 }, (_, i) => `41${i}0`);
    const p = plan(
      [
        { numCta: '1110', saldoFin: '900.00' },
        ...nueve.map((c) => ({ numCta: c, saldoFin: '100.00' })),
      ],
      [
        cuenta({ code: '1110' }),
        ...nueve.map((c) =>
          cuenta({ code: c, normal_balance: 'credit', account_type: 'revenue' })
        ),
      ]
    );
    const h = p.findings.find((f) => f.regla === 'APE-RESULTADO-ABIERTO');
    expect(h?.mensaje).toContain('9 cuenta(s) de resultado');
    expect(h?.mensaje).toContain(', …');
    expect(h?.mensaje).not.toContain('4180 ');
  });

  it('una cuenta CABECERA con saldo se nombra a ella, no al asiento entero', () => {
    const p = plan(
      [
        { numCta: '1100', saldoFin: '100.00' },
        { numCta: '2100', saldoFin: '100.00' },
      ],
      [
        cuenta({ code: '1100', is_header: true }),
        cuenta({ code: '2100', normal_balance: 'credit', account_type: 'liability' }),
      ]
    );
    const h = p.findings.find((f) => f.regla === 'APE-CUENTA-NO-POSTEABLE');
    expect(h?.mensaje).toContain('es una cuenta cabecera');
    expect(p.puedeCargarse).toBe(false);
  });

  it('una cuenta archivada, y una con los asientos manuales cerrados, también', () => {
    const archivada = plan(
      [{ numCta: '1110', saldoFin: '1.00' }],
      [cuenta({ code: '1110', is_active: false })]
    );
    expect(archivada.findings.find((f) => f.regla === 'APE-CUENTA-NO-POSTEABLE')?.mensaje).toContain(
      'está archivada'
    );
    const cerrada = plan(
      [{ numCta: '1110', saldoFin: '1.00' }],
      [cuenta({ code: '1110', allow_manual_entries: false })]
    );
    expect(cerrada.findings.find((f) => f.regla === 'APE-CUENTA-NO-POSTEABLE')?.mensaje).toContain(
      'asientos manuales cerrados'
    );
  });
});

// ------------------------------------------------------------
// 4b · MEMORANDUM ACCOUNTS STAY OUT OF THE ENTRY (MNE-001-456 · #621)
// ------------------------------------------------------------

// Every figure is by hand: the base is 1110 at 1,000.00 debit and 3100 at
// 1,000.00 credit, so the entry totals 1000.0000 on each side.
describe('planOpeningBalance · with the migration catalog (--chart)', () => {
  const ACCOUNTS = [
    cuenta({ code: '1110' }),
    cuenta({ code: '3100', normal_balance: 'credit', account_type: 'equity' }),
  ];
  const UNDER_1000 = [cuenta({ code: '1000' }), cuenta({ code: '1110', parent_code: '1000' }), ACCOUNTS[1]];
  const rows = (...r: [string, string][]): FilaXml[] => r.map(([code, balance]) => ({ numCta: code, saldoFin: balance }));
  const SOURCE = rows(['1110', '1000.00'], ['3100', '1000.00']);
  const PAIR_ROWS = rows(['802-01', '50000.00'], ['802-02', '50000.00']);
  const BOTH_EXCLUDED = [
    { code: '802-01', amount: '50000.0000' },
    { code: '802-02', amount: '50000.0000' },
  ];
  const withChart = (
    sourceRows: FilaXml[],
    accounts: OpeningAccountRow[],
    chartRows: ChartRow[],
    documents: OpeningDocument[] = []
  ) => localizeOpeningReport(plan(sourceRows, accounts, documents, {}, EJERCICIO, chartRows), t);
  const found = (p: { findings: readonly OpeningFinding[] }, rule: string) =>
    p.findings.filter((f) => f.regla === rule);

  it('a pair at the root gets no line, and each row is named with the figure the source declares', () => {
    const p = withChart([...SOURCE, ...PAIR_ROWS], ACCOUNTS, [...BASE, ...PAIR]);
    expect(p.puedeCargarse).toBe(true);
    expect(p.lines.map((l) => l.code)).toEqual(['1110', '3100']);
    expect([p.totalDebe, p.totalHaber]).toEqual(['1000.0000', '1000.0000']);
    expect(p.excluded).toEqual(BOTH_EXCLUDED);
    const notices = found(p, 'APE-MEMORANDUM-EXCLUDED');
    expect(notices.map((f) => f.numCta)).toEqual(['802-01', '802-02']);
    expect(notices[0].messageKey).toEqual({
      key: 'migration.opening.memorandum_excluded',
      params: { account: '802-01', amount: '50000.0000', doctrine: 'docs/memorandum-accounts.md' },
    });
    // Before a surface renders it, the message is the key and its parameters.
    const source = readBalanzaComprobacion(archivo([...SOURCE, ...PAIR_ROWS]));
    const raw = planByKey(source, ACCOUNTS, [], EJERCICIO, readCtaCatalogo(chart([...BASE, ...PAIR])).rows);
    expect(raw.findings[0].mensaje).toBe(
      'migration.opening.memorandum_excluded {"account":"802-01","amount":"50000.0000","doctrine":"docs/memorandum-accounts.md"}'
    );
    for (const f of notices) expect(f.mensaje).toContain('docs/memorandum-accounts.md');
    expect(p.findings.every((f) => f.severidad === 'aviso')).toBe(true);
  });

  it('without the catalog nothing is classified: it blocks as before, and says how to pass --chart', () => {
    const raw = plan([...SOURCE, ...PAIR_ROWS], ACCOUNTS);
    // The service reads no language: the hint travels as a key until the surface renders it.
    expect(raw.findings.map((f) => f.hintKey?.key)).toEqual(Array(2).fill('migration.opening.unknown_account_chart_hint'));
    expect(raw.findings[0].messageKey?.key).toBe('migration.opening.account_unknown');
    const p = localizeOpeningReport(raw, es);
    expect(reglas(p)).toEqual(['APE-CUENTA-DESCONOCIDA', 'APE-CUENTA-DESCONOCIDA']);
    for (const f of p.findings) expect(f.mensaje).toMatch(/importa primero el catálogo.* --chart <file>/);
    expect(p.lines).toEqual([]);
    expect(p.excluded).toEqual([]);
    expect(p.puedeCargarse).toBe(false);
  });

  it('a row that is neither in the entity nor memorandum still blocks, and the exclusions are still listed', () => {
    const p = withChart([...SOURCE, ...PAIR_ROWS, ...rows(['1999', '10.00'])], ACCOUNTS, [...BASE, ...PAIR, ['1999', '101']]);
    const unknown = found(p, 'APE-CUENTA-DESCONOCIDA');
    expect(unknown.map((f) => f.numCta)).toEqual(['1999']);
    expect(unknown[0].mensaje).not.toContain('--chart');
    expect(p.lines).toEqual([]);
    expect(p.puedeCargarse).toBe(false);
    expect(p.excluded).toEqual(BOTH_EXCLUDED);
  });

  it('a code the catalog does not name is never memorandum, whatever its digits', () => {
    const p = withChart([...SOURCE, ...rows(['802-99', '10.00'])], ACCOUNTS, BASE);
    expect(found(p, 'APE-CUENTA-DESCONOCIDA').map((f) => f.numCta)).toEqual(['802-99']);
    expect(p.excluded).toEqual([]);
  });

  it('a subtree of three levels stays out whole, each level with its own figure', () => {
    // Only 8000 carries an 8xx agrupador: the levels below are memorandum by the hierarchy.
    const p = withChart(
      [...SOURCE, ...rows(['8000', '0.00'], ['8100', '0.00'], ['8110', '5000.00'], ['8120', '5000.00'])],
      ACCOUNTS,
      [...BASE, ['8000', '800'], ['8100', '101', 'D', '8000'], ['8110', '101', 'D', '8100'], ['8120', '101', 'A', '8100']]
    );
    expect(p.puedeCargarse).toBe(true);
    expect(p.excluded).toEqual([
      { code: '8000', amount: '0.0000' },
      { code: '8100', amount: '0.0000' },
      { code: '8110', amount: '5000.0000' },
      { code: '8120', amount: '5000.0000' },
    ]);
    expect(p.lines.map((l) => l.code)).toEqual(['1110', '3100']);
  });

  it('one side of a pair inside a ledger account stops the load, naming both, and APE-NO-CUADRA does not repeat it', () => {
    // 1000 declares 51,000.00: its child 1110 plus the 50,000.00 of 802-01 inside it.
    const p = withChart(
      rows(['1000', '51000.00'], ['1110', '1000.00'], ['3100', '1000.00'], ['802-01', '50000.00']),
      UNDER_1000,
      [['1000', '100'], ['1110', '101', 'D', '1000'], BASE[1], ['802-01', '802.01', 'D', '1000']]
    );
    const stops = found(p, 'APE-MEMORANDUM-INSIDE-ACCOUNT');
    expect(stops.map((f) => f.numCta)).toEqual(['1000']);
    expect(stops[0].mensaje).toContain('802-01 50000.0000');
    expect(stops[0].mensaje).toContain('docs/memorandum-accounts.md');
    expect(reglas(p)).not.toContain('APE-NO-CUADRA');
    expect(p.puedeCargarse).toBe(false);
    expect(p.excluded).toEqual([{ code: '802-01', amount: '50000.0000' }]);
  });

  it('a pair split between an asset and a liability would balance, and is stopped on both accounts', () => {
    const p = withChart(
      rows(['1000', '51000.00'], ['1110', '1000.00'], ['2000', '50000.00'], ['3100', '1000.00'], ...PAIR_ROWS.map((r) => [r.numCta, r.saldoFin] as [string, string])),
      [...UNDER_1000, cuenta({ code: '2000', normal_balance: 'credit', account_type: 'liability' })],
      [['1000', '100'], ['1110', '101', 'D', '1000'], ['2000', '200', 'A'], BASE[1], ['802-01', '802.01', 'D', '1000'], ['802-02', '802.02', 'A', '2000']]
    );
    // Without the stop the entry foots: 51,000.00 on each side, the pair on the balance sheet.
    expect([p.totalDebe, p.totalHaber]).toEqual(['51000.0000', '51000.0000']);
    expect(found(p, 'APE-MEMORANDUM-INSIDE-ACCOUNT').map((f) => f.numCta)).toEqual(['1000', '2000']);
    expect(p.puedeCargarse).toBe(false);
  });

  it('both sides inside the same ledger account net to zero there, and the load goes through', () => {
    const p = withChart(
      [...rows(['1000', '1000.00']), ...SOURCE, ...PAIR_ROWS],
      UNDER_1000,
      [['1000', '100'], ['1110', '101', 'D', '1000'], BASE[1], ['802-01', '802.01', 'D', '1000'], ['802-02', '802.02', 'A', '1000']]
    );
    expect(reglas(p)).toEqual(['APE-MEMORANDUM-EXCLUDED', 'APE-MEMORANDUM-EXCLUDED']);
    expect(p.puedeCargarse).toBe(true);
    expect(p.lines.map((l) => l.code)).toEqual(['1110', '3100']);
  });

  it('an unequal pair leaves the rest unbalanced: APE-NO-CUADRA, with the exclusions still listed', () => {
    const p = withChart(
      rows(['1110', '1000.00'], ['3100', '11000.00'], ['802-01', '50000.00'], ['802-02', '40000.00']),
      ACCOUNTS,
      [...BASE, ...PAIR]
    );
    expect(found(p, 'APE-NO-CUADRA')[0].mensaje).toContain('a difference of -10000.00');
    expect(p.puedeCargarse).toBe(false);
    expect(p.excluded).toEqual([
      { code: '802-01', amount: '50000.0000' },
      { code: '802-02', amount: '40000.0000' },
    ]);
  });

  it('a subledger document on a memorandum account stops the load and says why', () => {
    const p = withChart([...SOURCE, ...PAIR_ROWS], ACCOUNTS, [...BASE, ...PAIR], [
      { cuenta: '802-01', documento: 'A-1', contraparte: 'X', fecha: '2025-10-01', importe: '50000.00' },
    ]);
    const stop = found(p, 'APE-MEMORANDUM-DOCUMENT');
    expect(stop.map((f) => [f.numCta, f.severidad])).toEqual([['802-01', 'bloquea']]);
    expect(stop[0].mensaje).toContain('A-1');
    expect(reglas(p)).not.toContain('APE-DOCUMENTO-HUERFANO');
    expect(p.puedeCargarse).toBe(false);
  });

  it('a memorandum account that already exists in the entity gets no line, and the report says it should not be there', () => {
    const p = withChart(
      [...SOURCE, ...PAIR_ROWS],
      [...ACCOUNTS, cuenta({ code: '802-01', codigo_agrupador_sat: '802.01' })],
      [...BASE, ...PAIR]
    );
    expect(p.lines.map((l) => l.code)).toEqual(['1110', '3100']);
    const inLedger = found(p, 'APE-MEMORANDUM-IN-LEDGER');
    expect(inLedger.map((f) => [f.numCta, f.severidad])).toEqual([['802-01', 'aviso']]);
    expect(inLedger[0].mensaje).toContain('docs/memorandum-accounts.md');
    expect(found(p, 'APE-MEMORANDUM-EXCLUDED').map((f) => f.numCta)).toEqual(['802-02']);
    expect(p.excluded).toEqual(BOTH_EXCLUDED);
    expect(p.puedeCargarse).toBe(true);
  });
});

// ------------------------------------------------------------
// 5 · CxC / CxP: DOCUMENTO A DOCUMENTO, JAMÁS AGREGADOS
// ------------------------------------------------------------

describe('subledgerKindOf · qué cuenta exige detalle', () => {
  it('EL ROL MANDA cuando existe', () => {
    expect(subledgerKindOf(cuenta({ code: 'X', role: 'cxc' }))).toBe('cxc');
    expect(subledgerKindOf(cuenta({ code: 'X', role: 'cxp' }))).toBe('cxp');
  });

  it('sin rol, el RUBRO del agrupador: 105 Clientes, 201 Proveedores', () => {
    expect(subledgerKindOf(cuenta({ code: 'X', codigo_agrupador_sat: '105.01' }))).toBe('cxc');
    expect(subledgerKindOf(cuenta({ code: 'X', codigo_agrupador_sat: '201' }))).toBe('cxp');
    expect(subledgerKindOf(cuenta({ code: 'X', codigo_agrupador_sat: '186.01' }))).toBe('cxc');
    expect(subledgerKindOf(cuenta({ code: 'X', codigo_agrupador_sat: '252' }))).toBe('cxp');
  });

  it('la ESTIMACIÓN de incobrables (108) NO exige detalle: no tiene documentos', () => {
    expect(subledgerKindOf(cuenta({ code: 'X', codigo_agrupador_sat: '108.01' }))).toBeNull();
  });

  it('ni el banco, ni una cuenta sin agrupador, ni una con el agrupador vacío', () => {
    expect(subledgerKindOf(cuenta({ code: 'X', codigo_agrupador_sat: '102.01' }))).toBeNull();
    expect(subledgerKindOf(cuenta({ code: 'X' }))).toBeNull();
    expect(subledgerKindOf(cuenta({ code: 'X', codigo_agrupador_sat: '  ' }))).toBeNull();
  });

  it('un agrupador que no está en el c_CodAgrup no se convierte en control por parecerse', () => {
    expect(subledgerKindOf(cuenta({ code: 'X', codigo_agrupador_sat: '999' }))).toBeNull();
  });
});

describe('la negativa a cargar CxC agregada', () => {
  const cxcYBanco = [
    cuenta({ code: '1120', codigo_agrupador_sat: '105.01', name: 'Clientes' }),
    cuenta({ code: '2110', codigo_agrupador_sat: '201.01', normal_balance: 'credit', account_type: 'liability' }),
    cuenta({ code: '1110', codigo_agrupador_sat: '102.01' }),
  ];
  const balanza = [
    { numCta: '1110', saldoFin: '2000.00' },
    { numCta: '1120', saldoFin: '12000.00' },
    { numCta: '2110', saldoFin: '14000.00' },
  ];

  it('sin auxiliar NO se carga NADA, y el mensaje dice qué se rompería', () => {
    const p = plan(balanza, cxcYBanco);
    expect(p.puedeCargarse).toBe(false);
    const h = p.findings.find((f) => f.regla === 'APE-CXC-AGREGADA');
    expect(h?.numCta).toBe('1120');
    expect(h?.mensaje).toContain('12000.00');
    expect(h?.mensaje).toContain('ar reconcile');
    expect(h?.mensaje).toContain('No hay bandera que se lo salte');
    expect(reglas(p)).toContain('APE-CXP-AGREGADA');
  });

  it('el informe enseña las cuentas de control aunque la carga se niegue', () => {
    const p = plan(balanza, cxcYBanco);
    expect(p.control).toEqual([
      {
        code: '1120',
        name: 'Clientes',
        kind: 'cxc',
        residual: '12000.0000',
        detalle: '0.0000',
        documentos: 0,
        cubierto: false,
      },
      expect.objectContaining({ code: '2110', kind: 'cxp' }),
    ]);
  });

  it('CON el auxiliar entra UN RENGLÓN POR DOCUMENTO, con folio y contraparte', () => {
    const documentos: OpeningDocument[] = [
      { cuenta: '1120', documento: 'A-123', contraparte: 'Aceros SA', fecha: '2025-11-02', vencimiento: '2025-12-02', importe: '4000.00' },
      { cuenta: '1120', documento: 'A-456', contraparte: 'Bravo SC', fecha: '2025-11-20', vencimiento: '2026-01-19', importe: '8000.00', uuid: 'UU-1' },
      { cuenta: '2110', documento: 'F-77', contraparte: 'Papelera', fecha: '2025-12-01', vencimiento: '2026-01-01', importe: '14000.00' },
    ];
    const p = plan(balanza, cxcYBanco, documentos);
    expect(p.puedeCargarse).toBe(true);
    const cxc = p.lines.filter((l) => l.code === '1120');
    expect(cxc.map((l) => l.debit)).toEqual(['4000.0000', '8000.0000']);
    expect(cxc[0].description).toContain('A-123');
    expect(cxc[0].description).toContain('Aceros SA');
    expect(cxc[0].description).toContain('vence 2025-12-02');
    expect(cxc[1].description).toContain('UUID UU-1');
    expect(cxc[0].documento?.documento).toBe('A-123');
    expect(p.control.every((c) => c.cubierto)).toBe(true);
  });

  it('el auxiliar que no cuadra contra la balanza bloquea CON LA DIFERENCIA', () => {
    const documentos: OpeningDocument[] = [
      { cuenta: '1120', documento: 'A-123', contraparte: 'Aceros SA', fecha: '2025-11-02', importe: '4000.00' },
      { cuenta: '1120', documento: 'A-456', contraparte: 'Bravo SC', fecha: '2025-11-20', importe: '7999.00' },
      { cuenta: '2110', documento: 'F-77', contraparte: 'Papelera', fecha: '2025-12-01', importe: '14000.00' },
    ];
    const p = plan(balanza, cxcYBanco, documentos);
    const h = p.findings.find((f) => f.regla === 'APE-DETALLE-NO-CUADRA');
    expect(h?.numCta).toBe('1120');
    expect(h?.mensaje).toContain('11999.00');
    expect(h?.mensaje).toContain('12000.00');
    // MNE-001-023: a short subledger says what is MISSING, not «sobran -1.00».
    expect(h?.mensaje).toContain('faltan 1.00');
    expect(h?.mensaje).not.toContain('-1.00');
    expect(p.puedeCargarse).toBe(false);
  });

  it('a payable subledger that does not tie stops too, naming the account and the direction (MNE-001-023)', () => {
    const receivableDocs: OpeningDocument[] = [
      { cuenta: '1120', documento: 'A-1', contraparte: 'Aceros SA', fecha: '2025-11-02', importe: '12000.00' },
    ];
    const short = plan(balanza, cxcYBanco, [
      ...receivableDocs,
      { cuenta: '2110', documento: 'F-77', contraparte: 'Papelera', fecha: '2025-12-01', importe: '13000.00' },
    ]);
    const h = short.findings.find((f) => f.regla === 'APE-DETALLE-NO-CUADRA');
    expect(h?.numCta).toBe('2110');
    expect(h?.mensaje).toContain('suman 13000.00 y la balanza declara 14000.00 para esa cuenta: faltan 1000.00');
    expect(short.puedeCargarse).toBe(false);

    const over = plan(balanza, cxcYBanco, [
      ...receivableDocs,
      { cuenta: '2110', documento: 'F-77', contraparte: 'Papelera', fecha: '2025-12-01', importe: '14500.00' },
    ]);
    expect(over.findings.find((f) => f.regla === 'APE-DETALLE-NO-CUADRA')?.mensaje).toContain('sobran 500.00');
  });

  it('un documento sin vencimiento entra y se AVISA: la antigüedad no lo podrá clasificar', () => {
    const documentos: OpeningDocument[] = [
      { cuenta: '1120', documento: 'A-1', contraparte: 'X', fecha: '2025-11-02', importe: '12000.00' },
      { cuenta: '2110', documento: 'F-1', contraparte: 'Y', fecha: '2025-11-02', vencimiento: '2026-01-01', importe: '14000.00' },
    ];
    const p = plan(balanza, cxcYBanco, documentos);
    expect(reglas(p)).toContain('APE-SIN-VENCIMIENTO');
    expect(p.puedeCargarse).toBe(true);
  });

  it('una nota de crédito —importe contrario— entra y se avisa', () => {
    const documentos: OpeningDocument[] = [
      { cuenta: '1120', documento: 'A-1', contraparte: 'X', fecha: '2025-11-02', vencimiento: '2025-12-02', importe: '12500.00' },
      { cuenta: '1120', documento: 'NC-9', contraparte: 'X', fecha: '2025-12-02', vencimiento: '2025-12-02', importe: '-500.00' },
      { cuenta: '2110', documento: 'F-1', contraparte: 'Y', fecha: '2025-11-02', vencimiento: '2026-01-01', importe: '14000.00' },
    ];
    const p = plan(balanza, cxcYBanco, documentos);
    expect(reglas(p)).toContain('APE-DOCUMENTO-CONTRARIO');
    expect(p.lines.find((l) => l.documento?.documento === 'NC-9')).toMatchObject({
      debit: null,
      credit: '500.0000',
    });
    expect(p.puedeCargarse).toBe(true);
  });

  it('un documento de una cuenta que la balanza no declara es huérfano y bloquea', () => {
    const p = plan(balanza, cxcYBanco, [
      { cuenta: '9999', documento: 'A-1', contraparte: 'X', fecha: '2025-11-02', importe: '1.00' },
    ]);
    expect(reglas(p)).toContain('APE-DOCUMENTO-HUERFANO');
    expect(p.puedeCargarse).toBe(false);
  });

  it('el mismo folio dos veces bloquea: se cobraría dos veces', () => {
    const doc: OpeningDocument = { cuenta: '1120', documento: 'A-1', contraparte: 'X', fecha: '2025-11-02', importe: '6000.00' };
    const p = plan(balanza, cxcYBanco, [doc, { ...doc }]);
    expect(reglas(p)).toContain('APE-DOCUMENTO-DUPLICADO');
    expect(p.puedeCargarse).toBe(false);
  });

  it('un importe con MÁS DE CUATRO DECIMALES bloquea: el mayor no lo redondea en silencio', () => {
    // WIT-02 de #217. `OpeningDocument.importe` viene del llamador, no del XML,
    // así que no pasa por `LEC-BAL-ESCALA`. Sin la guarda, este documento
    // cuadraba el residuo de su cuenta de control EN MEMORIA con precisión
    // completa y `DECIMAL(19,4)` lo redondeaba AL ESCRIBIR: el auxiliar que la
    // carga dio por cuadrado dejaba de estarlo en el mayor.
    const p = plan(balanza, cxcYBanco, [
      { cuenta: '1120', documento: 'A-1', contraparte: 'X', fecha: '2025-11-02', importe: '6000.00005' },
    ]);
    expect(reglas(p)).toContain('APE-DOCUMENTO-ESCALA');
    expect(p.puedeCargarse).toBe(false);
    // Y el mensaje dice CUÁNTOS decimales trae y cuántos caben: sin las dos
    // cifras, quien lo lee no sabe qué corregir.
    const h = p.findings.find((f) => f.regla === 'APE-DOCUMENTO-ESCALA');
    expect(h?.mensaje).toContain('5 decimales');
    expect(h?.mensaje).toContain('DECIMAL(19,4)');
  });

  it('CUATRO decimales exactos SÍ entran: el límite es el del mayor, no uno más estricto', () => {
    // El borde por el lado bueno. Una guarda que se pasara de celosa rechazaría
    // auxiliares perfectamente representables, que es el defecto simétrico.
    const p = plan(balanza, cxcYBanco, [
      { cuenta: '1120', documento: 'A-1', contraparte: 'X', fecha: '2025-11-02', importe: '6000.0001' },
    ]);
    expect(reglas(p)).not.toContain('APE-DOCUMENTO-ESCALA');
  });

  it('un importe que no cabe en DECIMAL(19,4) bloquea antes de reventar en Postgres', () => {
    // Dieciséis enteros: uno más de los quince que caben. Sin la guarda, esto
    // no se redondea — revienta al escribir, con un error de la base en vez de
    // un hallazgo con el folio a la vista.
    const p = plan(balanza, cxcYBanco, [
      { cuenta: '1120', documento: 'A-1', contraparte: 'X', fecha: '2025-11-02', importe: '1000000000000000.00' },
    ]);
    expect(reglas(p)).toContain('APE-DOCUMENTO-FUERA-DE-RANGO');
    expect(p.puedeCargarse).toBe(false);
  });

  it('un documento con saldo cero bloquea: saldría abierto en la antigüedad', () => {
    const p = plan(balanza, cxcYBanco, [
      { cuenta: '1120', documento: 'A-1', contraparte: 'X', fecha: '2025-11-02', importe: '0.00' },
    ]);
    expect(reglas(p)).toContain('APE-DOCUMENTO-SIN-SALDO');
    expect(p.puedeCargarse).toBe(false);
  });

  it('un importe que no es un decimal bloquea', () => {
    const p = plan(balanza, cxcYBanco, [
      { cuenta: '1120', documento: 'A-1', contraparte: 'X', fecha: '2025-11-02', importe: 'doce mil' },
    ]);
    expect(reglas(p)).toContain('APE-DOCUMENTO-IMPORTE');
    expect(p.puedeCargarse).toBe(false);
  });

  it('detalle en una cuenta que NO es de control se ACEPTA: más detalle nunca es peor', () => {
    const p = plan(
      [
        { numCta: '1110', saldoFin: '2000.00' },
        { numCta: '2100', saldoFin: '2000.00' },
      ],
      [
        cuenta({ code: '1110', codigo_agrupador_sat: '102.01' }),
        cuenta({ code: '2100', normal_balance: 'credit', account_type: 'liability' }),
      ],
      [
        { cuenta: '1110', documento: 'CHQ-1', contraparte: 'Banco', fecha: '2025-12-31', vencimiento: '2025-12-31', importe: '1200.00' },
        { cuenta: '1110', documento: 'CHQ-2', contraparte: 'Banco', fecha: '2025-12-31', vencimiento: '2025-12-31', importe: '800.00' },
      ]
    );
    expect(p.puedeCargarse).toBe(true);
    expect(p.lines.filter((l) => l.code === '1110')).toHaveLength(2);
    // No es cuenta de control, así que no sale en el cuadro de control.
    expect(p.control).toEqual([]);
  });

  it('una cuenta de control EN CEROS no exige auxiliar', () => {
    const p = plan(
      [
        { numCta: '1110', saldoFin: '10.00' },
        { numCta: '1120', saldoFin: '0.00' },
        { numCta: '2100', saldoFin: '10.00' },
      ],
      [
        cuenta({ code: '1110' }),
        cuenta({ code: '1120', codigo_agrupador_sat: '105.01' }),
        cuenta({ code: '2100', normal_balance: 'credit', account_type: 'liability' }),
      ]
    );
    expect(p.puedeCargarse).toBe(true);
    expect(p.control).toEqual([
      expect.objectContaining({ code: '1120', residual: '0.0000', cubierto: true }),
    ]);
  });
});

// ------------------------------------------------------------
// 6 · LA ENVOLTURA DE E/S
// ------------------------------------------------------------

interface Escenario {
  entidad?: { tax_id: string; tax_id_type: string; name: string }[];
  ejercicios?: { id: string; year_number: number; start_date: string }[];
  todosLosEjercicios?: { year_number: number; start_date: string }[];
  cuentas?: OpeningAccountRow[];
  yaCargada?: { entry_number: string; status?: string; entry_date?: string }[];
}

function conBase(e: Escenario = {}): void {
  mockQuery.mockImplementation((sql: string) => {
    if (sql.includes('FROM legal_entities')) {
      return { rows: e.entidad ?? [{ tax_id: 'XAXX010101000', tax_id_type: 'rfc', name: 'Acme SA' }] };
    }
    if (sql.includes('FROM fiscal_years') && sql.includes('ORDER BY start_date')) {
      return { rows: e.todosLosEjercicios ?? [] };
    }
    if (sql.includes('FROM fiscal_years')) {
      return { rows: e.ejercicios ?? [{ id: 'fy-2026', year_number: 2026, start_date: '2026-01-01' }] };
    }
    if (sql.includes('FROM accounts a')) {
      return {
        rows:
          e.cuentas ??
          [
            cuenta({ code: '1110' }),
            cuenta({ code: '3100', normal_balance: 'credit', account_type: 'equity' }),
          ],
      };
    }
    if (sql.includes('FROM journal_entries')) {
      return { rows: (e.yaCargada ?? []).map((r) => ({ status: 'posted', entry_date: '2025-12-31', ...r })) };
    }
    throw new Error(`consulta no prevista: ${sql}`);
  });
}

const XML_SIMPLE = archivo([
  { numCta: '1110', saldoFin: '1000.00' },
  { numCta: '3100', saldoFin: '1000.00' },
]);

const CTX = { tenantId: 'tenant-1', entityId: 'ent-1' };
const OPTS = { entityId: 'ent-1', xml: XML_SIMPLE, userId: 'user-1' };

beforeEach(() => {
  vi.clearAllMocks();
  mockTx.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) => fn({}));
  mockCrear.mockResolvedValue({ id: 'je-1', entry_number: 'JE-2026-0001' });
  mockPrepareInvoices.mockResolvedValue({ drafts: [], findings: [], voids: [] });
  mockPrepareBills.mockResolvedValue({ drafts: [], findings: [], voids: [] });
  loadModeIs('contabilizar');
  conBase();
});

describe('importOpeningBalance · lo que LANZA', () => {
  it('una entidad de otro inquilino no existe: el inquilino ACOTA dentro del SQL', async () => {
    conBase({ entidad: [] });
    await expect(importOpeningBalance(CTX, OPTS)).rejects.toThrow(/does not exist in this tenant/);
    const sql = mockQuery.mock.calls[0][0] as string;
    expect(sql).toContain('tenant_id = $2');
  });

  it('una entidad sin RFC no puede presentar el Anexo 24', async () => {
    conBase({ entidad: [{ tax_id: '12-3456789', tax_id_type: 'ein', name: 'Acme Inc' }] });
    // MNE-001-331: by key; the Spanish render still says «EIN y no con RFC».
    await expect(importOpeningBalance(CTX, OPTS)).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.sat_taxpayer.without_rfc', params: { type: 'EIN', document: 'balanza' } },
    });
  });

  it('la balanza de OTRO contribuyente se rechaza nombrando los dos RFC', async () => {
    const ajena = archivo([{ numCta: '1110', saldoFin: '1.00' }], { rfc: 'AAA010101AAA' });
    await expect(importOpeningBalance(CTX, { ...OPTS, xml: ajena })).rejects.toThrow(
      /AAA010101AAA.*XAXX010101000/s
    );
  });

  it('sin ejercicio que empiece el día siguiente al corte NO HAY ASIENTO, y se dice cuál falta', async () => {
    conBase({ ejercicios: [], todosLosEjercicios: [{ year_number: 2025, start_date: '2025-01-01' }] });
    await expect(importOpeningBalance(CTX, OPTS)).rejects.toThrow(/2026-01-01/);
    await expect(importOpeningBalance(CTX, OPTS)).rejects.toThrow(/2025 from 2025-01-01/);
  });

  it('sin ningún ejercicio, el mensaje dice que hay que crearlo con sus periodos', async () => {
    conBase({ ejercicios: [], todosLosEjercicios: [] });
    await expect(importOpeningBalance(CTX, OPTS)).rejects.toThrow(/it has none/);
  });

  it('un ejercicio nombrado a mano que no es de la entidad se rechaza', async () => {
    conBase({ ejercicios: [] });
    await expect(
      importOpeningBalance(CTX, { ...OPTS, fiscalYearId: 'fy-ajeno' })
    ).rejects.toThrow(/does not exist or is not of this entity/);
  });

  it('nombrar el ejercicio a mano NO salta el candado del corte', async () => {
    conBase({ ejercicios: [{ id: 'fy-2030', year_number: 2030, start_date: '2030-01-01' }] });
    const r = await importOpeningBalance(CTX, { ...OPTS, fiscalYearId: 'fy-2030' });
    expect(r.escrito).toBe(false);
    expect(r.findings.map((f) => f.regla)).toContain('APE-CORTE');
  });
});

describe('importOpeningBalance · la carrera que el índice de la 081 corta', () => {
  it('el choque de unicidad se contesta con APE-YA-CARGADA, no con una excepción de Postgres', async () => {
    // Quien pierde la carrera tiene que recibir un INFORME. Una excepción de
    // Postgres saliendo por la superficie le diría al operador «algo reventó»
    // de un caso que el sistema entiende perfectamente.
    mockTx.mockImplementation(() => {
      const e = new Error('duplicate key value violates unique constraint "uq_je_apertura_por_entidad_y_fecha"') as Error & {
        code?: string;
        constraint?: string;
      };
      e.code = '23505';
      e.constraint = 'uq_je_apertura_por_entidad_y_fecha';
      throw e;
    });
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(false);
    expect(r.asiento).toBeNull();
    expect(r.findings.map((f) => f.regla)).toContain('APE-YA-CARGADA');
    expect(r.findings.find((f) => f.regla === 'APE-YA-CARGADA')?.mensaje).toContain('mientras ésta');
  });

  it('se reconoce por el NOMBRE del índice: otro choque de unicidad SÍ sale', async () => {
    // En la misma transacción entran la cabecera y las líneas. Tragarse
    // cualquier 23505 como «ya estaba cargada» convertiría un defecto distinto
    // —una llave de asiento repetida, por ejemplo— en un mensaje tranquilizador.
    mockTx.mockImplementation(() => {
      const e = new Error('duplicate key value violates unique constraint "uq_je_entry_number"') as Error & {
        code?: string;
        constraint?: string;
      };
      e.code = '23505';
      e.constraint = 'uq_je_entry_number';
      throw e;
    });
    await expect(importOpeningBalance(CTX, OPTS)).rejects.toThrow(/uq_je_entry_number/);
  });

  it('a 23505 that names no index, by constraint or by message, also goes out', async () => {
    // A wrapper can drop both fields. With no index named, nothing proves the
    // clash was the opening's race, so the error is not swallowed.
    const bare = { code: '23505' };
    mockTx.mockImplementation(() => {
      throw bare;
    });
    await expect(importOpeningBalance(CTX, OPTS)).rejects.toBe(bare);
  });

  it('MNE-001-1216: the winner may have sealed the year first; with its opening standing, the loser gets the report', async () => {
    let lookups = 0;
    const base = mockQuery.getMockImplementation() as (sql: string) => unknown;
    mockQuery.mockImplementation((sql: string) => {
      if (!sql.includes("source_type = 'opening_balance'")) return base(sql);
      lookups += 1;
      return { rows: lookups === 1 ? [] : [{ entry_number: 'JE-2025-0001', status: 'posted', entry_date: '2025-12-31' }] };
    });
    mockTx.mockImplementation(() => {
      throw new Error('Validation failed: period is hard_close');
    });
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(false);
    expect(r.findings.find((f) => f.regla === 'APE-YA-CARGADA')?.mensaje).toContain('el 2025-12-31 mientras ésta');
  });

  it('un error que no es de unicidad tampoco se disfraza', async () => {
    mockTx.mockImplementation(() => {
      throw new Error('la conexión se cayó');
    });
    await expect(importOpeningBalance(CTX, OPTS)).rejects.toThrow(/la conexión se cayó/);
  });
});

describe('importOpeningBalance · lo que ESCRIBE', () => {
  it('postea UN asiento de ajuste, al día del corte (MNE-001-1216) y con su source_type', async () => {
    const r = await importOpeningBalance(CTX, { ...OPTS, reason: 'migración desde CONTPAQi' });
    expect(r.escrito).toBe(true);
    expect(r.asiento).toEqual({ id: 'je-1', entry_number: 'JE-2026-0001' });

    type Renglon = { account_id: string; debit_amount: string | null; credit_amount: string | null; description: string };
    const [entityId, fecha, tipo, descripcion, lineas, userId, opciones] = mockCrear.mock.calls[0] as [
      string,
      Date,
      string,
      string,
      Renglon[],
      string,
      Record<string, unknown>,
    ];
    expect(entityId).toBe('ent-1');
    expect(fecha.getFullYear()).toBe(2025);
    expect(fecha.getMonth()).toBe(11);
    expect(fecha.getDate()).toBe(31);
    expect(r.fecha).toBe('2026-01-01');
    expect(r.entryDate).toBe('2025-12-31');
    expect(tipo).toBe('adjusting');
    expect(descripcion).toContain('Saldos de apertura del ejercicio 2026');
    expect(descripcion).toContain('2025-12');
    expect(lineas).toHaveLength(2);
    expect(lineas[0]).toMatchObject({ account_id: 'id-1110', debit_amount: '1000.0000', credit_amount: null });
    expect(lineas[0].description).toContain('Apertura 2026');
    expect(lineas[1]).toMatchObject({ account_id: 'id-3100', debit_amount: null, credit_amount: '1000.0000' });
    expect(lineas[1].description).toContain('3100');
    expect(userId).toBe('user-1');
    expect(opciones).toMatchObject({
      sourceType: 'opening_balance',
      reference: 'XAXX010101000202512B',
      autoPost: true,
    });
  });

  it('deja rastro de la CARGA aparte del rastro del asiento, y con la razón', async () => {
    await importOpeningBalance(CTX, { ...OPTS, reason: 'migración' });
    const entrada = mockAudit.mock.calls[0][1] as Record<string, unknown>;
    expect(entrada.entityType).toBe('opening_balance');
    expect(entrada.reason).toBe('migración');
    expect(entrada.newValues).toMatchObject({
      fiscal_year: 2026,
      entry_date: '2025-12-31',
      origen: 'xml-sat:BalanzaComprobacion:2025-12',
      cuentas: 2,
      documentos_de_auxiliar: 0,
    });
  });

  it('la atestación se lanza DESPUÉS del commit', async () => {
    const orden: string[] = [];
    mockTx.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) => {
      const r = await fn({});
      orden.push('commit');
      return r;
    });
    mockAtestar.mockImplementation(() => orden.push('atestacion'));
    await importOpeningBalance(CTX, OPTS);
    expect(orden).toEqual(['commit', 'atestacion']);
  });

  it('--dry-run recorre todo el camino y NO escribe', async () => {
    const r = await importOpeningBalance(CTX, { ...OPTS, dryRun: true });
    expect(r.escrito).toBe(false);
    expect(r.dryRun).toBe(true);
    expect(r.lines).toHaveLength(2);
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('con un hallazgo bloqueante no escribe y devuelve el informe entero', async () => {
    conBase({ cuentas: [cuenta({ code: '1110' })] });
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(false);
    expect(r.findings.map((f) => f.regla)).toContain('APE-CUENTA-DESCONOCIDA');
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('una apertura YA POSTEADA no se repite: duplicaría todos los saldos', async () => {
    conBase({ yaCargada: [{ entry_number: 'JE-2026-0001' }] });
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(false);
    const h = r.findings.find((f) => f.regla === 'APE-YA-CARGADA');
    expect(h?.mensaje).toContain('JE-2026-0001');
    expect(h?.mensaje).toContain('DUPLICARÍA');
    expect(h?.mensaje).toContain('2025-12-31');
  });

  it('MNE-001-1216: the standing opening is looked for on both days, the year start (loads before) and the cutoff', async () => {
    conBase({ yaCargada: [{ entry_number: 'JE-2026-0001', entry_date: '2026-01-01' }] });
    const r = await importOpeningBalance(CTX, OPTS);
    const lookup = mockQuery.mock.calls.find(([sql]) => (sql as string).includes("source_type = 'opening_balance'"));
    expect(lookup?.[0]).toContain('entry_date IN ($2::date, $3::date)');
    expect(lookup?.[1]).toEqual(['ent-1', '2026-01-01', '2025-12-31']);
    expect(r.findings.find((f) => f.regla === 'APE-YA-CARGADA')?.mensaje).toContain('el 2026-01-01');
    expect(mockEnsurePriorYear).not.toHaveBeenCalled();
  });

  it('MNE-001-1216: creates the year it closes before its transaction, and seals it in the one that posts', async () => {
    const order: string[] = [];
    mockEnsurePriorYear.mockImplementationOnce(async () => order.push('ensure'));
    mockTx.mockImplementationOnce(async (fn: (c: unknown) => Promise<unknown>) => {
      order.push('begin');
      return fn({ tx: 1 });
    });
    mockSealYear.mockImplementationOnce(async () => order.push('seal'));
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(true);
    expect(mockPriorYearFindings).toHaveBeenCalledWith('ent-1', '2025-12-31');
    expect(mockEnsurePriorYear).toHaveBeenCalledWith('ent-1', 2025, 'user-1');
    expect(mockSealYear).toHaveBeenCalledWith({ tx: 1 }, 'ent-1', 'je-1', 'user-1');
    expect(order).toEqual(['ensure', 'begin', 'seal']);
  });

  it('MNE-001-1216: a blocking finding of the year before stops the load, and nothing is created', async () => {
    mockPriorYearFindings.mockResolvedValueOnce([
      { regla: 'APE-EJERCICIO-ANTERIOR-SELLADO', severidad: 'bloquea', mensaje: 'migration.opening.prior_year_sealed {}' },
    ]);
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(false);
    expect(r.puedeCargarse).toBe(false);
    expect(r.findings.map((f) => f.regla)).toContain('APE-EJERCICIO-ANTERIOR-SELLADO');
    expect(mockEnsurePriorYear).not.toHaveBeenCalled();
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('el detalle del auxiliar viaja hasta el asiento y se cuenta en el rastro', async () => {
    conBase({
      cuentas: [
        cuenta({ code: '1110', codigo_agrupador_sat: '105.01' }),
        cuenta({ code: '3100', normal_balance: 'credit', account_type: 'equity' }),
      ],
    });
    const r = await importOpeningBalance(CTX, {
      ...OPTS,
      documentos: [
        { cuenta: '1110', documento: 'A-1', contraparte: 'X', fecha: '2025-10-01', vencimiento: '2025-11-01', importe: '600.00' },
        { cuenta: '1110', documento: 'A-2', contraparte: 'Y', fecha: '2025-10-02', vencimiento: '2025-11-02', importe: '400.00' },
      ],
    });
    expect(r.escrito).toBe(true);
    expect(r.lines.filter((l) => l.documento !== undefined)).toHaveLength(2);
    const entrada = mockAudit.mock.calls[0][1] as { newValues: Record<string, unknown> };
    expect(entrada.newValues.documentos_de_auxiliar).toBe(2);
  });
});

// MNE-001-456 · #621: the load takes the migration's catalog as `chartXml`.
describe('importOpeningBalance · with the migration catalog (--chart)', () => {
  const xml = archivo([
    { numCta: '1110', saldoFin: '1000.00' },
    { numCta: '3100', saldoFin: '1000.00' },
    { numCta: '802-01', saldoFin: '50000.00' },
    { numCta: '802-02', saldoFin: '50000.00' },
  ]);
  const WITH_CHART = { ...OPTS, xml, chartXml: chart([...BASE, ...PAIR]) };
  const EXCLUDED = [
    { code: '802-01', amount: '50000.0000' },
    { code: '802-02', amount: '50000.0000' },
  ];

  it.each<[string, string, string | RegExp]>([
    ["another taxpayer's catalog", chart(BASE, 'AAA010101AAA'), 'migration.chart_option.other_rfc'],
    ['a BalanzaComprobacion passed as --chart', XML_SIMPLE, /se esperaba <Catalogo>/],
  ])('refuses %s before the fiscal year is looked up and before any write', async (_label, chartXml, expected) => {
    const e = (await importOpeningBalance(CTX, { ...OPTS, chartXml }).catch((x: unknown) => x)) as ValidationError;
    expect(e).toBeInstanceOf(ValidationError);
    if (typeof expected === 'string') expect(e.messageKey?.key).toBe(expected);
    else expect(e.message).toMatch(expected);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('posts no line on the pair, and the audit row of the load lists what it left out', async () => {
    const r = await importOpeningBalance(CTX, WITH_CHART);
    expect(r.escrito).toBe(true);
    expect(r.excluded).toEqual(EXCLUDED);
    const lines = mockCrear.mock.calls[0][4] as { account_id: string }[];
    expect(lines.map((l) => l.account_id)).toEqual(['id-1110', 'id-3100']);
    const auditRow = mockAudit.mock.calls[0][1] as { newValues: Record<string, unknown> };
    expect(auditRow.newValues).toMatchObject({ total_debe: '1000.0000', total_haber: '1000.0000' });
    expect(auditRow.newValues.memorandum_excluded).toEqual(EXCLUDED);
  });

  it('under borrador the draft leaves the pair out the same way', async () => {
    loadModeIs('borrador');
    const r = await importOpeningBalance(CTX, WITH_CHART);
    expect(r.loadMode).toBe('draft');
    expect(mockCrear.mock.calls[0][6]).toMatchObject({ autoPost: false });
    expect((mockCrear.mock.calls[0][4] as { account_id: string }[]).map((l) => l.account_id)).toEqual(['id-1110', 'id-3100']);
    expect(r.excluded).toEqual(EXCLUDED);
  });

  it('the text report names each excluded code with the source figure and cites the doctrine', async () => {
    const report = localizeOpeningReport(await importOpeningBalance(CTX, { ...WITH_CHART, dryRun: true }), t);
    const text = renderOpeningBalanceReport(report, t);
    expect(text).toContain(`  ${t('migration.opening.memorandum_excluded_header', { doctrine: 'docs/memorandum-accounts.md' })}`);
    expect(text).toContain(`[warning] APE-MEMORANDUM-EXCLUDED row 3 802-01: ${report.findings[0].mensaje}`);
    expect(report.findings[0].mensaje).toContain('50000.0000');
    expect(text).toContain('    802-01 50000.0000');
    expect(text).toContain('    802-02 50000.0000');
    const plain = renderOpeningBalanceReport(await importOpeningBalance(CTX, { ...OPTS, dryRun: true }));
    expect(plain).not.toContain('docs/memorandum-accounts.md');
  });
});

// ------------------------------------------------------------
// 7 · EL INFORME
// ------------------------------------------------------------

describe('renderOpeningBalanceReport', () => {
  it('dice qué entró, qué no, y por qué', async () => {
    conBase({
      cuentas: [
        cuenta({ code: '1110', codigo_agrupador_sat: '105.01', name: 'Clientes' }),
        cuenta({ code: '3100', normal_balance: 'credit', account_type: 'equity' }),
      ],
    });
    const r = await importOpeningBalance(CTX, OPTS);
    const texto = renderOpeningBalanceReport(r);
    expect(texto).toContain('Apertura del ejercicio 2026');
    expect(texto).toContain('XAXX010101000');
    expect(texto).toContain('Asiento al 2025-12-31');
    expect(texto).toContain('1110 (cxc)');
    expect(texto).toContain('NO CUADRA');
    expect(texto).toContain('NADA ESCRITO: ver los hallazgos.');
    expect(texto).toContain('APE-CXC-AGREGADA');
  });

  it('cuando se postea, dice el número del asiento y cuántos renglones vienen del auxiliar', async () => {
    conBase({
      cuentas: [
        cuenta({ code: '1110', codigo_agrupador_sat: '105.01' }),
        cuenta({ code: '3100', normal_balance: 'credit', account_type: 'equity' }),
      ],
    });
    const r = await importOpeningBalance(CTX, {
      ...OPTS,
      documentos: [
        { cuenta: '1110', documento: 'A-1', contraparte: 'X', fecha: '2025-10-01', vencimiento: '2025-11-01', importe: '1000.00' },
      ],
    });
    const texto = renderOpeningBalanceReport(r);
    expect(texto).toContain('POSTEADO: asiento JE-2026-0001');
    expect(texto).toContain('1 renglón(es) vienen del auxiliar');
    expect(texto).toContain('cuadra');
  });

  it('un hallazgo con NÚMERO DE FILA lo enseña: es lo que se va a arreglar en el archivo', async () => {
    conBase({ cuentas: [cuenta({ code: '1110' })] });
    const r = await importOpeningBalance(CTX, OPTS);
    expect(renderOpeningBalanceReport(r)).toContain('APE-CUENTA-DESCONOCIDA fila 2 3100');
  });

  it('un hallazgo SIN cuenta —el del archivo entero— también se imprime entero', async () => {
    conBase({ yaCargada: [{ entry_number: 'JE-2026-0001' }] });
    const r = await importOpeningBalance(CTX, OPTS);
    expect(renderOpeningBalanceReport(r)).toContain('[bloquea] APE-YA-CARGADA: Esta entidad');
  });

  it('en ensayo lo dice, en vez de dejar creer que escribió', async () => {
    const r = await importOpeningBalance(CTX, { ...OPTS, dryRun: true });
    expect(renderOpeningBalanceReport(r)).toContain('NADA ESCRITO: es un ensayo');
  });
});

// ------------------------------------------------------------
// 8 · apertura_modo_de_carga (MNE-001-099 · #220)
// ------------------------------------------------------------

describe('apertura_modo_de_carga · posting stays the default, draft is the opt-in', () => {
  it('reads the key for THIS entity, not only for the tenant', async () => {
    await importOpeningBalance(CTX, { ...OPTS, dryRun: true });
    expect(mockPolicy).toHaveBeenCalledWith(
      { tenantId: 'tenant-1', entityId: 'ent-1' },
      'apertura_modo_de_carga'
    );
  });

  it('contabilizar posts, and the report says so before anything is written', async () => {
    const preview = await importOpeningBalance(CTX, { ...OPTS, dryRun: true });
    expect(preview.loadMode).toBe('post');
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.loadMode).toBe('post');
    expect(mockCrear.mock.calls[0][6]).toMatchObject({ autoPost: true });
    expect(mockAtestar).toHaveBeenCalledTimes(1);
  });

  it('borrador leaves a draft: no autoPost, no attestation, and the report names entry post', async () => {
    loadModeIs('borrador');
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.loadMode).toBe('draft');
    expect(r.escrito).toBe(true);
    expect(r.asiento).toEqual({ id: 'je-1', entry_number: 'JE-2026-0001' });
    expect(mockCrear.mock.calls[0][6]).toMatchObject({ sourceType: 'opening_balance', autoPost: false });
    expect(mockAtestar).not.toHaveBeenCalled();
    const auditRow = mockAudit.mock.calls[0][1] as { newValues: Record<string, unknown> };
    expect(auditRow.newValues.load_mode).toBe('borrador');
    const text = renderOpeningBalanceReport(r);
    expect(text).toContain('BORRADOR: asiento JE-2026-0001');
    expect(text).toContain('mnemosine entry post JE-2026-0001');
    expect(text).not.toContain('POSTEADO');
  });

  it('a dry run under borrador says the load will leave a draft', async () => {
    loadModeIs('borrador');
    const r = await importOpeningBalance(CTX, { ...OPTS, dryRun: true });
    expect(renderOpeningBalanceReport(r)).toContain('dejará un BORRADOR');
    loadModeIs('contabilizar');
    const p = await importOpeningBalance(CTX, { ...OPTS, dryRun: true });
    expect(renderOpeningBalanceReport(p)).not.toContain('BORRADOR');
  });

  it('a stored value outside the catalog stops the load, and nothing is posted in its place (MNE-001-1276)', async () => {
    mockPolicy.mockRejectedValue(new AccountingError('POLICY_VALUE_UNKNOWN', 'as getPolicy refuses it'));
    await expect(importOpeningBalance(CTX, OPTS)).rejects.toMatchObject({ code: 'POLICY_VALUE_UNKNOWN' });
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('an opening draft already standing blocks a second load and says how to finish it', async () => {
    conBase({ yaCargada: [{ entry_number: 'JE-2026-0001', status: 'draft' }] });
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(false);
    const h = r.findings.find((f) => f.regla === 'APE-YA-CARGADA');
    expect(h?.mensaje).toContain('en borrador');
    expect(h?.mensaje).toContain('entry post');
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('MNE-001-1216: a draft does not seal its year at load; `entry post` does', async () => {
    loadModeIs('borrador');
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.loadMode).toBe('draft');
    expect(mockEnsurePriorYear).toHaveBeenCalledWith('ent-1', 2025, 'user-1');
    expect(mockSealYear).not.toHaveBeenCalled();
  });
});

describe('el tipo de error', () => {
  it('lo que lanza es ValidationError, que es lo que el CLI traduce', async () => {
    conBase({ entidad: [] });
    await expect(importOpeningBalance(CTX, OPTS)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('checkOpeningBalance · the penny check writes nothing and compares SaldoFin', () => {
  const ledger = (net1110: string, net3100: string) => [
    { id: 'id-1110', code: '1110', parent_code: null, normal_balance: 'debit', net: net1110 },
    { id: 'id-3100', code: '3100', parent_code: null, normal_balance: 'credit', net: net3100 },
  ];
  const withLedger = (
    rows: unknown[],
    entity: unknown[] = [{ tax_id: ' xaxx010101000 ' }],
    ancestry: unknown[] = [
      { account_id: 'id-1110', account_level: 1, ancestors: [] },
      { account_id: 'id-3100', account_level: 1, ancestors: [] },
    ]
  ) => {
    mockQuery.mockReset();
    mockQuery
      .mockResolvedValueOnce({ rows: entity })
      .mockResolvedValueOnce({ rows })
      .mockResolvedValueOnce({ rows: ancestry });
  };

  it('an entity of another tenant does not exist: the tenant scopes inside the SQL', async () => {
    withLedger([], []);
    await expect(checkOpeningBalance(CTX, { entityId: 'ent-1', xml: XML_SIMPLE })).rejects.toThrow(
      /does not exist in this tenant/
    );
    expect(mockQuery.mock.calls[0][0] as string).toContain('tenant_id = $2');
  });

  it("another taxpayer's trial balance is refused naming both RFCs", async () => {
    withLedger(ledger('0', '0'));
    const otherTaxpayer = archivo([{ numCta: '1110', saldoFin: '1.00' }], { rfc: 'AAA010101AAA' });
    await expect(checkOpeningBalance(CTX, { entityId: 'ent-1', xml: otherTaxpayer })).rejects.toThrow(
      /AAA010101AAA.*XAXX010101000/s
    );
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('equal to the penny: the ledger is read as of the day after the cutoff, reversals left out', async () => {
    withLedger(ledger('1000.0000', '-1000.0000'));
    const r = await checkOpeningBalance(CTX, { entityId: 'ent-1', xml: XML_SIMPLE });
    expect(r.asOf).toBe('2026-01-01');
    expect(r.entityId).toBe('ent-1');
    expect(r.comparison.iguales).toBe(true);
    expect(r.comparison.diferencias).toEqual([]);
    const [sql, params] = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(params).toEqual(['ent-1', '2026-01-01']);
    expect(sql).toContain('reversed_by_entry_id IS NULL');
    expect(sql).toContain('reverses_entry_id IS NULL');
    expect(mockCrear).not.toHaveBeenCalled();
    expect(mockTx).not.toHaveBeenCalled();
  });

  it('reads the ledger once through report-service, as of the opening day (MNE-001-616)', async () => {
    // By hand: 1110 debit 1 000.0000 and 3100 credit 1 000.0000 (net −1 000.0000)
    // against a source that declares 1 000.00 for each: equal to the penny.
    ledgerReader.mockClear();
    withLedger(ledger('1000.0000', '-1000.0000'));
    const r = await checkOpeningBalance(CTX, { entityId: 'ent-1', xml: XML_SIMPLE });
    expect(ledgerReader.mock.calls).toEqual([['ent-1', '2026-01-01']]);
    // The entity, the ledger, the ancestry: three statements, as before the move.
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(r.comparison.iguales).toBe(true);
  });

  it('a penny off is a difference, in the account nature', async () => {
    withLedger(ledger('999.9900', '-999.9900'));
    const r = await checkOpeningBalance(CTX, { entityId: 'ent-1', xml: XML_SIMPLE });
    expect(r.comparison.iguales).toBe(false);
    expect(r.comparison.diferencias.map((d) => d.numCta).sort()).toEqual(['1110', '3100']);
  });

  it('a ledger account is compared WITH its subaccounts, as the source declares it (#323)', async () => {
    withLedger(
      [
        { id: 'id-1100', code: '1100', parent_code: null, normal_balance: 'debit', net: '0' },
        { id: 'id-1110', code: '1110', parent_code: '1100', normal_balance: 'debit', net: '1000.0000' },
        { id: 'id-3100', code: '3100', parent_code: null, normal_balance: 'credit', net: '-1000.0000' },
      ],
      undefined,
      [
        { account_id: 'id-1100', account_level: 1, ancestors: [] },
        { account_id: 'id-1110', account_level: 2, ancestors: ['id-1100'] },
        { account_id: 'id-3100', account_level: 1, ancestors: [] },
      ]
    );
    const xml = archivo([
      { numCta: '1100', saldoFin: '1000.00' },
      { numCta: '1110', saldoFin: '1000.00' },
      { numCta: '3100', saldoFin: '1000.00' },
    ]);
    const r = await checkOpeningBalance(CTX, { entityId: 'ent-1', xml });
    expect(r.comparison.diferencias).toEqual([]);
    expect(r.comparison.iguales).toBe(true);
  });

  it('a memorandum account the source declares is left out of the footing by name (#219)', async () => {
    withLedger(ledger('1000.0000', '-1000.0000'));
    const xml = archivo([
      { numCta: '1110', saldoFin: '1000.00' },
      { numCta: '3100', saldoFin: '1000.00' },
      { numCta: '800', saldoFin: '75000.00' },
    ]);
    const r = await checkOpeningBalance(CTX, { entityId: 'ent-1', xml, memorandumCodes: ['800'] });
    expect(r.comparison.iguales).toBe(true);
    expect(r.comparison.faltantes).toEqual([]);
    expect(r.comparison.excluded).toEqual([{ code: '800', amount: '75000.0000' }]);
  });

  // MNE-001-419 · #621: with `chartXml`, the list comes from the migration's
  // catalog, through the walk `chart import` uses. Every figure is by hand.
  describe('with the migration catalog (--chart)', () => {
    const source = (...extra: [string, string][]) =>
      archivo([['1110', '1000.00'], ['3100', '1000.00'], ...extra].map(([code, balance]) => ({ numCta: code, saldoFin: balance })));
    const WITH_PAIR = source(['802-01', '75000.00'], ['802-02', '75000.00']);
    const ours = (code: string, extra: object) => [
      ...ledger('1000.0000', '-1000.0000'),
      { id: `id-${code}`, code, parent_code: null, normal_balance: 'debit', net: '0', codigo_agrupador_sat: null, ...extra },
    ];
    const check = (xml: string, rows: ChartRow[]) =>
      checkOpeningBalance(CTX, { entityId: 'ent-1', xml, chartXml: chart(rows) });
    const refusal = async (xml: string, chartXml: string) =>
      (await checkOpeningBalance(CTX, { entityId: 'ent-1', xml, chartXml }).catch((e: unknown) => e)) as ValidationError;
    beforeEach(() => withLedger(ledger('1000.0000', '-1000.0000')));
    // A refusal leaves queued answers behind; they must not reach the next describe.
    afterEach(() => mockQuery.mockReset());

    it('a CUFIN pair is left out by name with the source figure, and the check comes out equal', async () => {
      const without = await checkOpeningBalance(CTX, { entityId: 'ent-1', xml: WITH_PAIR });
      expect(without.comparison.faltantes).toEqual(['802-01', '802-02']);

      withLedger(ledger('1000.0000', '-1000.0000'));
      const r = await check(WITH_PAIR, [...BASE, ...PAIR]);
      expect(r.comparison).toMatchObject({ iguales: true, comparadas: 2 });
      expect(r.comparison.excluded).toEqual([
        { code: '802-01', amount: '75000.0000' },
        { code: '802-02', amount: '75000.0000' },
      ]);
      expect(mockQuery.mock.calls[1][0] as string).toContain('a.codigo_agrupador_sat');
    });

    it('a memorandum account already in our ledger with no money is excluded by name and is no surplus', async () => {
      withLedger(ours('802-01', { codigo_agrupador_sat: '802.01' }));
      const r = await check(WITH_PAIR, [...BASE, ...PAIR]);
      expect(r.comparison.sobrantes).toEqual([]);
      expect(r.comparison.excluded.map((e) => e.code)).toEqual(['802-01', '802-02']);
      expect(r.comparison.iguales).toBe(true);
    });

    it('money our ledger carries on a memorandum account is surplus, even under an account the source declares', async () => {
      // 1110 holds 500.00 of its own and 500.00 on a stored-802.01 subaccount:
      // rolled up it equals the 1,000.00 the source declares, and still fails.
      withLedger(
        [
          ...ledger('500.0000', '-1000.0000'),
          { ...ours('802-01', { parent_code: '1110', net: '500.0000', codigo_agrupador_sat: '802.01' })[2] },
        ],
        undefined,
        [
          { account_id: 'id-1110', account_level: 1, ancestors: [] },
          { account_id: 'id-3100', account_level: 1, ancestors: [] },
          { account_id: 'id-802-01', account_level: 2, ancestors: ['id-1110'] },
        ]
      );
      const r = await check(XML_SIMPLE, BASE);
      expect(r.comparison.diferencias).toEqual([]);
      expect(r.comparison.sobrantes).toEqual([{ numCta: '802-01', importe: '500.0000' }]);
      expect(r.comparison.iguales).toBe(false);
    });

    describe('memorandum money inside a ledger account is refused before the comparison', () => {
      const UNDER_1000: ChartRow[] = [['1000', '100'], ['1110', '101', 'D', '1000'], BASE[1]];
      const NESTED: ChartRow[] = [
        ...UNDER_1000,
        ['802', '802', 'D', '1000'],
        ['802-01', '802.01', 'D', '802'],
        ['802-02', '802.02', 'A', '1000'],
      ];
      const nested = (credit: string) =>
        source(['1000', '1000.00'], ['802', '50000.00'], ['802-01', '50000.00'], ['802-02', credit]);

      it('one side of a pair under 1000: names 1000, 802-01 and the 50,000.00', async () => {
        const e = await refusal(
          source(['1000', '51000.00'], ['802-01', '50000.00']),
          chart([...UNDER_1000, ['802-01', '802.01', 'D', '1000']])
        );
        expect(e).toBeInstanceOf(ValidationError);
        expect(e.messageKey?.key).toBe('migration.check.memorandum_inside_account');
        expect(e.details).toEqual({
          accounts: [{ account: '1000', rows: [{ code: '802-01', amount: '50000.0000' }], net: '50000.0000' }],
        });
        for (const lang of ['en', 'es'] as const) {
          expect(e.localized(lang)).toContain('1000: 802-01 50000.0000 = 50000.0000');
          expect(e.localized(lang)).toContain('docs/memorandum-accounts.md');
        }
      });

      it('only the top memorandum row under 1000 counts: a nested pair that nets to zero is not refused', async () => {
        // 802 (D 50,000.00) already holds 802-01; summing every level would refuse this with 50,000.00.
        const r = await check(nested('50000.00'), NESTED);
        expect(r.comparison.excluded.map((x) => x.code)).toEqual(['802', '802-01', '802-02']);
      });

      it('the same tree with 100,000.00 on the credit side: refused with a net of -50,000.00', async () => {
        // Summing every level would give 50,000 + 50,000 - 100,000 = 0 and let it through.
        const e = await refusal(nested('100000.00'), chart(NESTED));
        expect(e.details).toEqual({
          accounts: [
            {
              account: '1000',
              rows: [
                { code: '802', amount: '50000.0000' },
                { code: '802-02', amount: '100000.0000' },
              ],
              net: '-50000.0000',
            },
          ],
        });
      });

      it("climbs the source's tree, not ours: the catalog's SubCtaDe and Natur win over the entity's", async () => {
        // Our 802-01 hangs from 1110; the source hangs it from the root, where nothing holds it.
        withLedger(ours('802-01', { parent_code: '1110', normal_balance: 'credit' }));
        expect((await check(WITH_PAIR, [...BASE, ...PAIR])).comparison.iguales).toBe(true);
      });

      it('a memorandum row the catalog does not name is placed by our own tree and nature', async () => {
        withLedger(ours('802-01', { parent_code: '1110', normal_balance: 'credit', codigo_agrupador_sat: '802.01' }));
        const e = await refusal(source(['802-01', '300.00']), chart(BASE));
        expect(e.details).toEqual({
          accounts: [{ account: '1110', rows: [{ code: '802-01', amount: '300.0000' }], net: '-300.0000' }],
        });
      });
    });

    it.each<[string, string, string | RegExp]>([
      ["another taxpayer's catalog", chart(BASE, 'AAA010101AAA'), 'migration.chart_option.other_rfc'],
      ['a BalanzaComprobacion passed as --chart', XML_SIMPLE, /se esperaba <Catalogo>/],
      ['a blocking reading finding (duplicate NumCta)', chart([...BASE, BASE[0]]), 'migration.chart_option.not_importable'],
      ['a SubCtaDe cycle', chart([['A', '101', 'D', 'B'], ['B', '101', 'D', 'A']]), 'migration.chart_option.hierarchy_cycle'],
    ])('a --chart that chart import would not take is refused before the ledger is read: %s', async (_label, chartXml, expected) => {
      const e = await refusal(XML_SIMPLE, chartXml);
      expect(e).toBeInstanceOf(ValidationError);
      if (typeof expected === 'string') expect(e.messageKey?.key).toBe(expected);
      else expect(e.message).toMatch(expected);
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });
  });
});

describe('importOpeningBalance · the AR invoices of the opening (MNE-001-022)', () => {
  const DRAFTS = [{ number: 'A-1' }, { number: 'A-2' }];

  it('writes them in the SAME transaction, linked to the opening entry, and counts them', async () => {
    const tx = { tx: true };
    mockTx.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) => fn(tx));
    const invoices = { drafts: DRAFTS, findings: [], voids: ['stale-1'] };
    mockPrepareInvoices.mockResolvedValue(invoices);
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(true);
    expect(r.arInvoices).toBe(2);
    expect(mockPrepareInvoices).toHaveBeenCalledWith('ent-1', expect.objectContaining({ lines: r.lines }), 'require_rate');
    // #1510: the drafts AND the stale invoices of a reversed opening to void, in the same transaction.
    expect(mockWriteInvoices).toHaveBeenCalledWith(tx, 'ent-1', 'user-1', 'je-1', invoices);
    const auditEntry = mockAudit.mock.calls[0][1] as { newValues: Record<string, unknown> };
    expect(auditEntry.newValues.ar_invoices).toBe(2);
    expect(renderOpeningBalanceReport(r)).toContain('2 factura(s) de clientes entran al auxiliar de CxC');
  });

  it('reads opening_receivable_iva for THIS entity and hands its answer to the invoices plan (MNE-001-946)', async () => {
    mockPolicy.mockImplementation(async (_scope: unknown, key: string) => ({
      key,
      value: key === 'opening_receivable_iva' ? 'assume_zero_rate' : 'contabilizar',
      defined: true,
    }));
    mockPrepareInvoices.mockResolvedValue({ drafts: [], findings: [] });
    await importOpeningBalance(CTX, OPTS);
    expect(mockPolicy).toHaveBeenCalledWith({ tenantId: CTX.tenantId, entityId: 'ent-1' }, 'opening_receivable_iva');
    expect(mockPrepareInvoices).toHaveBeenCalledWith('ent-1', expect.anything(), 'assume_zero_rate');
    // The payable key keeps its own answer: one key per side.
    expect(mockPrepareBills).toHaveBeenCalledWith('ent-1', expect.anything(), 'require_rate');
  });

  it('a blocking finding of the invoices stops the whole load: no entry, no invoice', async () => {
    const blocking = { regla: 'APE-CXC-OTRA-CUENTA', severidad: 'bloquea', numCta: '1110', mensaje: 'rol' };
    mockPrepareInvoices.mockResolvedValue({ drafts: DRAFTS, findings: [blocking] });
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(false);
    expect(r.findings).toContainEqual(blocking);
    expect(mockCrear).not.toHaveBeenCalled();
    expect(mockWriteInvoices).not.toHaveBeenCalled();
  });

  it('under borrador they are planned but not written: the plan is kept on the draft for entry post (#1510)', async () => {
    loadModeIs('borrador');
    const tx = { tx: true };
    mockTx.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) => fn(tx));
    const invoices = { drafts: [{ number: 'A-1', accountCode: '1110' }, { number: 'A-2', accountCode: '1110' }], findings: [], voids: [] };
    mockPrepareInvoices.mockResolvedValue(invoices);
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(true);
    expect(r.loadMode).toBe('draft');
    expect(mockPrepareInvoices).toHaveBeenCalledWith('ent-1', expect.objectContaining({ lines: r.lines }), 'require_rate');
    expect(mockWriteInvoices).toHaveBeenCalledWith(tx, 'ent-1', 'user-1', 'je-1', { drafts: [], findings: [], voids: [] });
    expect(mockKeepDraftOpeningDocuments).toHaveBeenCalledWith(tx, 'ent-1', 'je-1', {
      ar: invoices, ap: { drafts: [], findings: [], voids: [] },
    });
    expect(r.findings).toContainEqual(expect.objectContaining({
      regla: 'APE-CXC-BORRADOR', severidad: 'aviso', numCta: '1110',
      messageKey: { key: 'migration.opening.receivables_on_post', params: { count: 2 } },
    }));
    expect(r.arInvoices).toBe(2);
    const auditEntry = mockAudit.mock.calls[0][1] as { newValues: Record<string, unknown> };
    expect(auditEntry.newValues.ar_invoices).toBe(2);
    expect(renderOpeningBalanceReport(r, t)).toContain(t('migration.opening.report.receivables_on_post', { count: 2 }));
    expect(renderOpeningBalanceReport(r, t)).not.toContain('factura(s) de clientes entran');
  });

  it('under contabilizar nothing is kept on the entry: the documents were written with it', async () => {
    mockPrepareInvoices.mockResolvedValue({ drafts: DRAFTS, findings: [] });
    await importOpeningBalance(CTX, OPTS);
    expect(mockKeepDraftOpeningDocuments).not.toHaveBeenCalled();
  });

  it('a warning is reported and does not stop the load', async () => {
    const warning = { regla: 'APE-CXC-SIN-ROL', severidad: 'warning', numCta: '1110', mensaje: 'sin rol' };
    mockPrepareInvoices.mockResolvedValue({ drafts: [], findings: [warning] });
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(true);
    expect(r.findings).toContainEqual(warning);
    expect(renderOpeningBalanceReport(r)).not.toContain('factura(s) de clientes');
  });
});

// ------------------------------------------------------------
// MNE-001-023 · the payable documents also become bills
// ------------------------------------------------------------

describe('importOpeningBalance · the AP bills of the opening (MNE-001-023)', () => {
  const DRAFTS = [{ vendorInvoiceNumber: 'F-77' }, { vendorInvoiceNumber: 'F-88' }, { vendorInvoiceNumber: 'F-99' }];

  it('writes them in the SAME transaction as the opening entry and the invoices, and counts them', async () => {
    const tx = { tx: true };
    mockTx.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) => fn(tx));
    const bills = { drafts: DRAFTS, findings: [], voids: ['stale-1'] };
    mockPrepareBills.mockResolvedValue(bills);
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(true);
    expect(r.apBills).toBe(3);
    expect(mockPrepareBills).toHaveBeenCalledWith('ent-1', expect.objectContaining({ lines: r.lines }), 'require_rate');
    // The drafts AND the stale bills of a reversed opening to void, in the same transaction.
    expect(mockWriteBills).toHaveBeenCalledWith(tx, 'ent-1', 'user-1', 'je-1', bills);
    const auditEntry = mockAudit.mock.calls[0][1] as { newValues: Record<string, unknown> };
    expect(auditEntry.newValues.ap_bills).toBe(3);
    expect(renderOpeningBalanceReport(r)).toContain('3 factura(s) de proveedores entran al auxiliar de CxP');
  });

  it('reads opening_payable_iva for THIS entity and hands its answer to the bills plan', async () => {
    mockPolicy.mockImplementation(async (_scope: unknown, key: string) => ({
      key,
      value: key === 'opening_payable_iva' ? 'assume_zero_rate' : 'contabilizar',
      defined: true,
    }));
    mockPrepareBills.mockResolvedValue({ drafts: [], findings: [], voids: [] });
    await importOpeningBalance(CTX, OPTS);
    expect(mockPolicy).toHaveBeenCalledWith({ tenantId: CTX.tenantId, entityId: 'ent-1' }, 'opening_payable_iva');
    expect(mockPrepareBills).toHaveBeenCalledWith('ent-1', expect.anything(), 'assume_zero_rate');
  });

  it('a blocking finding of the bills stops the whole load: no entry, no invoice, no bill', async () => {
    const blocking = { regla: 'APE-CXP-OTRA-CUENTA', severidad: 'bloquea', numCta: '2110', mensaje: 'rol' };
    mockPrepareBills.mockResolvedValue({ drafts: DRAFTS, findings: [blocking] });
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(false);
    expect(r.findings).toContainEqual(blocking);
    expect(mockCrear).not.toHaveBeenCalled();
    expect(mockWriteInvoices).not.toHaveBeenCalled();
    expect(mockWriteBills).not.toHaveBeenCalled();
  });

  it('under borrador they are planned, none is written or voided, and the plan waits on the draft (#1510)', async () => {
    loadModeIs('borrador');
    const tx = { tx: true };
    mockTx.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) => fn(tx));
    const bills = { drafts: DRAFTS.map((d) => ({ ...d, accountCode: '2110' })), findings: [], voids: ['stale-1'] };
    mockPrepareBills.mockResolvedValue(bills);
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(true);
    expect(mockWriteBills).toHaveBeenCalledWith(tx, 'ent-1', 'user-1', 'je-1', { drafts: [], findings: [], voids: [] });
    expect(mockKeepDraftOpeningDocuments).toHaveBeenCalledWith(tx, 'ent-1', 'je-1', {
      ar: { drafts: [], findings: [], voids: [] }, ap: bills,
    });
    expect(r.findings).toContainEqual(expect.objectContaining({
      regla: 'APE-CXP-BORRADOR', severidad: 'aviso', numCta: '2110',
      messageKey: { key: 'migration.opening.payables_on_post', params: { count: 3 } },
    }));
    expect(r.apBills).toBe(3);
    expect(renderOpeningBalanceReport(r, t)).toContain(t('migration.opening.report.payables_on_post', { count: 3 }));
  });

  it('under borrador a blocking finding of the bills stops the draft too: no entry, nothing kept', async () => {
    loadModeIs('borrador');
    const blocking = { regla: 'APE-CXP-SIN-TASA', severidad: 'bloquea', numCta: '2110', mensaje: 'tasa' };
    mockPrepareBills.mockResolvedValue({ drafts: [], findings: [blocking], voids: [] });
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(false);
    expect(r.findings).toContainEqual(blocking);
    expect(mockCrear).not.toHaveBeenCalled();
    expect(mockKeepDraftOpeningDocuments).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------
// MNE-001-865 · #1078 · a balance in another currency keeps its origin
// ------------------------------------------------------------

describe('importOpeningBalance · --foreign-balances (MNE-001-865)', () => {
  const DOLLARS = [{ account: '1110', currency: 'USD', foreignAmount: '50.00' }];
  type Line = Record<string, string | null | undefined>;
  const linesHanded = () => (mockCrear.mock.calls[0] as unknown[])[4] as Line[];
  const keysRead = () => mockPolicy.mock.calls.map((c) => c[1] as string);

  it('hands the origin to the engine on the line\'s side, at the rate 1,000.00 ÷ USD 50.00 = 20, and says so in the audit row', async () => {
    const r = await importOpeningBalance(CTX, { ...OPTS, foreignBalances: DOLLARS });
    expect(r.escrito).toBe(true);
    expect(keysRead()).toContain('opening_fx_rate');
    expect(linesHanded()).toEqual([
      expect.objectContaining({
        account_id: 'id-1110', debit_amount: '1000.0000', credit_amount: null,
        currency_code: 'USD', foreign_debit: '50.0000', foreign_credit: null, exchange_rate: '20',
      }),
      expect.objectContaining({ account_id: 'id-3100', credit_amount: '1000.0000' }),
    ]);
    expect('currency_code' in linesHanded()[1]).toBe(false);
    expect((mockAudit.mock.calls[0][1] as { newValues: Record<string, unknown> }).newValues).toMatchObject({
      foreign_balances: [{ code: '1110', currency: 'USD', foreignAmount: '50.0000', exchangeRate: '20' }],
      opening_fx_rate: 'implied_by_book_value',
    });
    const text = renderOpeningBalanceReport(localizeOpeningReport(r, t), t);
    expect(text).toContain('1110 · USD 50.0000 × 20 = 1000.0000');
  });

  it('without --foreign-balances the key is not read and no line carries a currency', async () => {
    await importOpeningBalance(CTX, OPTS);
    expect(keysRead()).not.toContain('opening_fx_rate');
    expect(linesHanded().every((l) => !('currency_code' in l))).toBe(true);
  });

  it('closing_rate_at_cutoff reads the cut day\'s rate once per currency; a credit balance takes its origin on the credit side', async () => {
    mockPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
      key, value: key === 'opening_fx_rate' ? 'closing_rate_at_cutoff' : 'contabilizar', defined: true,
    }));
    const mockRate = closingRate as unknown as Mock;
    mockRate.mockResolvedValue({ tasa: '20.0000000000', fuente: 'dof', fecha: '2025-12-31' });
    conBase({
      cuentas: [cuenta({ code: '1110' }), cuenta({ code: '2500', normal_balance: 'credit', account_type: 'liability' })],
    });
    const xml = archivo([{ numCta: '1110', saldoFin: '1000.00' }, { numCta: '2500', saldoFin: '1000.00' }]);
    const r = await importOpeningBalance(CTX, {
      ...OPTS, xml, foreignBalances: [{ account: '2500', currency: 'USD', foreignAmount: '50.00' }],
    });
    expect(r.escrito).toBe(true);
    expect(mockRate).toHaveBeenCalledTimes(1);
    expect(mockRate).toHaveBeenCalledWith({}, CTX, 'USD', 'MXN', '2025-12-31');
    expect(linesHanded()[1]).toMatchObject({
      account_id: 'id-2500', credit_amount: '1000.0000', currency_code: 'USD',
      foreign_debit: null, foreign_credit: '50.0000', exchange_rate: '20.0000000000',
    });
    expect(renderOpeningBalanceReport(r, t)).toContain('2500 · USD 50.0000 × 20.0000000000 = 1000.0000');
  });

  it('part 2: a customer document in dollars reads the key without --foreign-balances, and its line carries USD 50.00 at 20', async () => {
    conBase({
      cuentas: [
        cuenta({ code: '1110', codigo_agrupador_sat: '105.01' }),
        cuenta({ code: '3100', normal_balance: 'credit', account_type: 'equity' }),
      ],
    });
    const r = await importOpeningBalance(CTX, {
      ...OPTS,
      documentos: [
        { cuenta: '1110', documento: 'A-1', contraparte: 'X', fecha: '2025-10-01', vencimiento: '2025-11-01', importe: '1000.00',
          currency: 'USD', foreignAmount: '50.00' },
      ],
    });
    expect(r.escrito).toBe(true);
    expect(keysRead()).toContain('opening_fx_rate');
    expect(linesHanded()[0]).toMatchObject({
      account_id: 'id-1110', debit_amount: '1000.0000', currency_code: 'USD', foreign_debit: '50.0000', exchange_rate: '20',
    });
    // The invoices plan sees the origin on the document's line.
    const handed = (mockPrepareInvoices.mock.calls[0] as unknown[])[1] as { lines: { origin?: { exchangeRate: string } }[] };
    expect(handed.lines[0].origin?.exchangeRate).toBe('20');
    expect((mockAudit.mock.calls[0][1] as { newValues: Record<string, unknown> }).newValues).toMatchObject({
      foreign_balances: [{ code: '1110', document: 'A-1', currency: 'USD', foreignAmount: '50.0000', exchangeRate: '20' }],
      opening_fx_rate: 'implied_by_book_value',
    });
    expect(renderOpeningBalanceReport(r, t)).toContain('1110 A-1 · USD 50.0000 × 20 = 1000.0000');
  });

  it('part 2: a document in dollars without its dollars stops the load by key, and nothing is posted', async () => {
    conBase({
      cuentas: [
        cuenta({ code: '1110', codigo_agrupador_sat: '105.01' }),
        cuenta({ code: '3100', normal_balance: 'credit', account_type: 'equity' }),
      ],
    });
    const r = await importOpeningBalance(CTX, {
      ...OPTS,
      documentos: [
        { cuenta: '1110', documento: 'A-1', contraparte: 'X', fecha: '2025-10-01', vencimiento: '2025-11-01', importe: '1000.00', currency: 'USD' },
      ],
    });
    expect(r.escrito).toBe(false);
    expect(r.findings).toContainEqual(expect.objectContaining({
      regla: 'APE-FX-AMOUNT', numCta: '1110',
      messageKey: { key: 'migration.opening.fx_document_without_amount', params: { document: '1110 · A-1', currency: 'USD', book: '1000.00' } },
    }));
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('a refused origin stops the whole load: nothing is posted', async () => {
    const r = await importOpeningBalance(CTX, { ...OPTS, foreignBalances: [{ account: '1110', currency: 'MXN', foreignAmount: '50.00' }] });
    expect(r.puedeCargarse).toBe(false);
    expect(r.escrito).toBe(false);
    expect(r.findings).toContainEqual(expect.objectContaining({ regla: 'APE-FX-CURRENCY', severidad: 'bloquea', numCta: '1110' }));
    expect(mockCrear).not.toHaveBeenCalled();
  });
});

// MNE-001-954 · #1078: the balanza the opening was built from is kept by its
// bytes, in the load's transaction, and the load's audit row names it.
describe('importOpeningBalance · keeps the file it was built from', () => {
  const mockArchive = archiveSourceFile as unknown as Mock;
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

  it('archives the bytes handed in, with their sha256, before the commit', async () => {
    const order: string[] = [];
    mockTx.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) => {
      const r = await fn({ stub: 'tx' });
      order.push('commit');
      return r;
    });
    mockArchive.mockImplementation(async () => {
      order.push('archive');
      return { archived: true };
    });
    const bytes = Buffer.from(XML_SIMPLE, 'utf8');
    const r = await importOpeningBalance(CTX, { ...OPTS, xml: bytes });
    expect(r.escrito).toBe(true);
    expect(mockArchive).toHaveBeenCalledTimes(1);
    const [client, scope, kind, file, userId] = mockArchive.mock.calls[0] as [unknown, unknown, string, { bytes: Buffer; sha256: string }, string];
    expect(client).toEqual({ stub: 'tx' });
    expect(scope).toEqual({ tenantId: 'tenant-1', entityId: 'ent-1' });
    expect(kind).toBe('trial_balance');
    expect(file.bytes).toBe(bytes);
    expect(file.sha256).toBe(sha(bytes));
    expect(userId).toBe('user-1');
    expect(order).toEqual(['archive', 'commit']);
  });

  it('the audit row of the load carries the fingerprint', async () => {
    await importOpeningBalance(CTX, OPTS);
    const audited = mockAudit.mock.calls[0][1] as { newValues: Record<string, unknown> };
    expect(audited.newValues.source_sha256).toBe(sha(Buffer.from(XML_SIMPLE, 'utf8')));
  });

  it('a dry run keeps nothing', async () => {
    const r = await importOpeningBalance(CTX, { ...OPTS, dryRun: true });
    expect(r.escrito).toBe(false);
    expect(mockArchive).not.toHaveBeenCalled();
  });

  it('a refused load keeps nothing', async () => {
    conBase({ cuentas: [cuenta({ code: '1110' })] });
    const r = await importOpeningBalance(CTX, OPTS);
    expect(r.escrito).toBe(false);
    expect(mockArchive).not.toHaveBeenCalled();
  });
});
