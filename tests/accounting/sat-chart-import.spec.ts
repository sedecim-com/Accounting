import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
}));
vi.mock('../../src/services/audit/audit-log.js', () => ({
  registrarAuditoria: vi.fn(),
  tenantDe: vi.fn(async () => 'tenant-1'),
}));

import {
  planSatChartImport as planByKey,
  memorandumClassifier,
  rowsInAHierarchyCycle,
  importSatChart as importByKey,
  localizeChartImportReport,
  renderSatChartImportReport as renderByKey,
  type SatChartImportReport,
  type ExistingAccountRow,
} from '../../src/services/accounting/sat-chart-import.js';
import { readCtaCatalogo } from '../../src/services/sat/anexo24/catalog-reader.js';
import { MEMORANDUM_DOCTRINE } from '../../src/services/accounting/sat-agrupador-account-type.js';
import { query, withTransaction } from '../../src/database/connection.js';
import { registrarAuditoria } from '../../src/services/audit/audit-log.js';
import { ValidationError } from '../../src/utils/errors.js';
import { createHash } from 'node:crypto';
import type { Translate } from '../../src/services/accounting/migration-findings.js';
import { t } from '../../src/i18n/index.js';

// #1373: the findings and the report are written by key. These cases read them
// in Spanish, as a surface under es-MX prints them, with the words they always had.
const es: Translate = (key, params) => t(key, params, 'es');
const planSatChartImport = (...args: Parameters<typeof planByKey>) => localizeChartImportReport(planByKey(...args), es);
const importSatChart = async (...args: Parameters<typeof importByKey>) => localizeChartImportReport(await importByKey(...args), es);
const renderSatChartImportReport = (r: SatChartImportReport) => renderByKey(r, es);

const mockQuery = query as unknown as Mock;
const mockTx = withTransaction as unknown as Mock;
const mockAudit = registrarAuditoria as unknown as Mock;

// ============================================================
// O1 · EL ALTA DE CUENTAS DESDE EL CtaCatalogo
// ============================================================

const NS = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3/CatalogoCuentas';

interface FilaXml {
  numCta: string;
  desc?: string;
  codAgrup?: string;
  nivel?: number;
  natur?: 'D' | 'A';
  subCtaDe?: string;
}

function fila(f: FilaXml): string {
  const sub = f.subCtaDe === undefined ? '' : ` SubCtaDe="${f.subCtaDe}"`;
  return (
    `<catalogocuentas:Ctas CodAgrup="${f.codAgrup ?? '100'}" NumCta="${f.numCta}" ` +
    `Desc="${f.desc ?? `Cuenta ${f.numCta}`}"${sub} Nivel="${f.nivel ?? 1}" Natur="${f.natur ?? 'D'}"/>`
  );
}

function archivo(filas: FilaXml[], rfc = 'AAA010101AAA'): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<catalogocuentas:Catalogo xmlns:catalogocuentas="${NS}" Version="1.3" RFC="${rfc}" Mes="01" Anio="2026">` +
    filas.map(fila).join('') +
    `</catalogocuentas:Catalogo>`
  );
}

const plan = (filas: FilaXml[], existentes: ExistingAccountRow[] = []) =>
  planSatChartImport(readCtaCatalogo(archivo(filas)), existentes);

const existente = (p: Partial<ExistingAccountRow> & { code: string }): ExistingAccountRow => ({
  id: `id-${p.code}`,
  name: p.name ?? `Cuenta ${p.code}`,
  account_type: p.account_type ?? 'asset',
  normal_balance: p.normal_balance ?? 'debit',
  account_level: p.account_level ?? 1,
  codigo_agrupador_sat: 'codigo_agrupador_sat' in p ? (p.codigo_agrupador_sat ?? null) : '100',
  code: p.code,
  ...(p.parent_code === undefined ? {} : { parent_code: p.parent_code }),
});

describe('planSatChartImport · la jerarquía', () => {
  it('ordena por dependencia aunque el archivo venga del revés', () => {
    // El hijo primero, el nieto antes que el hijo: `parent_id` es una clave
    // foránea, así que el orden del archivo no vale como orden de inserción.
    const p = plan([
      { numCta: '100-01-01', subCtaDe: '100-01', nivel: 3 },
      { numCta: '100-01', subCtaDe: '100', nivel: 2 },
      { numCta: '100', nivel: 1 },
    ]);
    expect(p.aCrear.map((c) => c.code)).toEqual(['100', '100-01', '100-01-01']);
    expect(p.completa).toBe(true);
  });

  it('el padre puede estar YA en la entidad y no en el archivo', () => {
    const p = plan([{ numCta: '100-01', subCtaDe: '100', nivel: 2 }], [existente({ code: '100' })]);
    expect(p.aCrear).toHaveLength(1);
    expect(p.aCrear[0].parentCode).toBe('100');
    expect(p.aCrear[0].parentYaExistia).toBe(true);
    expect(p.aCrear[0].nivelEfectivo).toBe(2);
  });

  it('un padre que no está en ningún sitio deja la cuenta fuera, con nombre propio', () => {
    const p = plan([{ numCta: '100-01', subCtaDe: '999', nivel: 2 }]);
    expect(p.aCrear).toEqual([]);
    expect(p.omitidas).toEqual([
      { fila: 1, code: '100-01', motivo: 'padre_ausente', detalle: 'SubCtaDe="999"' },
    ]);
    const h = p.findings.find((f) => f.regla === 'IMP-PADRE-AUSENTE');
    expect(h?.numCta).toBe('100-01');
    expect(h?.mensaje).toContain('999');
  });

  it('la descendencia del que se quedó fuera se queda fuera con él, y se dice', () => {
    const p = plan([
      { numCta: '100-01', subCtaDe: '999', nivel: 2 },
      { numCta: '100-01-01', subCtaDe: '100-01', nivel: 3 },
    ]);
    expect(p.omitidas.map((o) => o.motivo)).toEqual(['padre_ausente', 'padre_omitido']);
    expect(p.findings.map((f) => f.regla)).toContain('IMP-PADRE-OMITIDO');
  });

  it('un ciclo bloquea el archivo ENTERO y nombra a sus miembros', () => {
    const p = plan([
      { numCta: 'A', subCtaDe: 'B', nivel: 2 },
      { numCta: 'B', subCtaDe: 'A', nivel: 2 },
      { numCta: 'C', nivel: 1 },
    ]);
    expect(p.puedeImportarse).toBe(false);
    // Y NO se ofrece un plan a medias que alguien pudiera ejecutar.
    expect(p.aCrear).toEqual([]);
    const h = p.findings.find((f) => f.regla === 'IMP-CICLO');
    expect(h?.severidad).toBe('bloquea');
    expect(h?.mensaje).toContain('"A"');
    expect(h?.mensaje).toContain('"B"');
    expect(h?.mensaje).not.toContain('"C"');
  });

  it('una cuenta que se declara padre de sí misma es un ciclo de uno', () => {
    const p = plan([{ numCta: 'A', subCtaDe: 'A', nivel: 1 }]);
    expect(p.puedeImportarse).toBe(false);
    expect(p.omitidas[0].motivo).toBe('jerarquia_ciclica');
  });

  it('el Nivel del archivo NO se guarda: manda la jerarquía, y la diferencia se dice', () => {
    const p = plan([{ numCta: '100', nivel: 3 }]);
    expect(p.aCrear[0].nivelDeclarado).toBe(3);
    expect(p.aCrear[0].nivelEfectivo).toBe(1);
    const h = p.findings.find((f) => f.regla === 'IMP-NIVEL-DISCREPA');
    expect(h?.mensaje).toContain('account_level lo calcula el disparador');
    expect(h?.mensaje).toContain('no cuelga de nadie');
  });

  it('y en un hijo, la discrepancia de nivel nombra al padre bajo el que queda', () => {
    const p = plan([
      { numCta: '100', nivel: 1 },
      { numCta: '100-01', subCtaDe: '100', nivel: 4 },
    ]);
    const h = p.findings.find((f) => f.regla === 'IMP-NIVEL-DISCREPA');
    expect(h?.numCta).toBe('100-01');
    expect(h?.mensaje).toContain('bajo "100"');
  });
});

describe('planSatChartImport · el tipo de cuenta', () => {
  it('sale del rubro del agrupador, no del código del cliente', () => {
    const p = plan([
      { numCta: 'X-1', codAgrup: '101', natur: 'D' },
      { numCta: 'X-2', codAgrup: '201', natur: 'A' },
      { numCta: 'X-3', codAgrup: '301', natur: 'A' },
      { numCta: 'X-4', codAgrup: '401', natur: 'A' },
      { numCta: 'X-5', codAgrup: '601', natur: 'D' },
    ]);
    expect(p.aCrear.map((c) => c.accountType)).toEqual([
      'asset',
      'liability',
      'equity',
      'revenue',
      'expense',
    ]);
    expect(p.aCrear.every((c) => c.origenDelTipo === 'agrupador')).toBe(true);
  });

  it('la depreciación acumulada entra como contracuenta, no como activo raro', () => {
    const p = plan([{ numCta: '1290', codAgrup: '171', natur: 'A', desc: 'Depreciación acumulada' }]);
    expect(p.aCrear[0].accountType).toBe('contra_asset');
    expect(p.aCrear[0].normalBalance).toBe('credit');
    // Y sin aviso de contradicción: el tipo y la naturaleza concuerdan.
    expect(p.findings.map((f) => f.regla)).not.toContain('IMP-NATUR-CONTRA-TIPO');
  });

  it('las devoluciones sobre ingresos entran como ingreso deudor Y se denuncia', () => {
    const p = plan([{ numCta: '4900', codAgrup: '402', natur: 'D', desc: 'Devoluciones' }]);
    expect(p.aCrear[0].accountType).toBe('revenue');
    expect(p.aCrear[0].normalBalance).toBe('debit');
    const h = p.findings.find((f) => f.regla === 'IMP-NATUR-CONTRA-TIPO');
    expect(h?.numCta).toBe('4900');
  });

  it('el rubro 700 lo desempata la naturaleza, y lo dice en vez de callarlo', () => {
    const p = plan([
      { numCta: 'F-1', codAgrup: '700', natur: 'D' },
      { numCta: 'F-2', codAgrup: '700', natur: 'A' },
    ]);
    expect(p.aCrear.map((c) => c.accountType)).toEqual(['expense', 'revenue']);
    expect(p.aCrear.every((c) => c.origenDelTipo === 'agrupador_y_naturaleza')).toBe(true);
    expect(p.findings.filter((f) => f.regla === 'IMP-RUBRO-AMBIGUO')).toHaveLength(2);
  });

  it('sin agrupador utilizable, el tipo lo da el PADRE, y la cuenta entra avisada', () => {
    const p = plan([
      { numCta: '100', codAgrup: '101', natur: 'D' },
      { numCta: '100-01', codAgrup: '', subCtaDe: '100', nivel: 2, natur: 'D' },
      { numCta: '100-02', codAgrup: '999', subCtaDe: '100', nivel: 2, natur: 'A' },
    ]);
    expect(p.aCrear.map((c) => c.accountType)).toEqual(['asset', 'asset', 'contra_asset']);
    expect(p.aCrear.slice(1).every((c) => c.origenDelTipo === 'padre')).toBe(true);
    expect(p.findings.filter((f) => f.regla === 'IMP-TIPO-HEREDADO')).toHaveLength(2);
    expect(p.completa).toBe(true);
  });

  it('también hereda de un padre que ya vivía en la entidad', () => {
    const p = plan(
      [{ numCta: '2100-01', codAgrup: '', subCtaDe: '2100', nivel: 2, natur: 'A' }],
      [existente({ code: '2100', account_type: 'liability', normal_balance: 'credit' })]
    );
    expect(p.aCrear[0].accountType).toBe('liability');
    expect(p.aCrear[0].origenDelTipo).toBe('padre');
  });

  it('sin agrupador y sin padre NO se inventa nada: la cuenta se queda fuera', () => {
    const p = plan([{ numCta: 'Z', codAgrup: '', natur: 'D' }]);
    expect(p.aCrear).toEqual([]);
    expect(p.omitidas[0].motivo).toBe('sin_tipo_deducible');
    expect(p.completa).toBe(false);
    const h = p.findings.find((f) => f.regla === 'IMP-SIN-TIPO');
    expect(h?.mensaje).toContain('No trae CodAgrup');
  });

  it('un agrupador fuera del c_CodAgrup y sin padre también se queda fuera, con OTRO motivo', () => {
    const p = plan([{ numCta: 'Z', codAgrup: '999', natur: 'D' }]);
    const h = p.findings.find((f) => f.regla === 'IMP-SIN-TIPO');
    expect(h?.mensaje).toContain('"999" no está en el c_CodAgrup');
  });

  it('MNE-001-1280: 000 is on the list and says no type: it inherits, or stays out saying why', () => {
    const p = plan([
      { numCta: '100', codAgrup: '101', natur: 'D' },
      { numCta: '100-01', codAgrup: '000', subCtaDe: '100', nivel: 2, natur: 'D' },
      { numCta: 'Z', codAgrup: '000', natur: 'D' },
    ]);
    expect(p.aCrear.map((c) => c.accountType)).toEqual(['asset', 'asset']);
    const said = p.findings.filter((f) => f.regla === 'IMP-SIN-TIPO' || f.regla === 'IMP-TIPO-HEREDADO');
    expect(said).toHaveLength(2);
    for (const f of said) {
      expect(f.mensaje).toContain('sector financiero');
      expect(f.mensaje).not.toContain('no está en el c_CodAgrup');
      expect(f.mensaje).not.toContain('NO se podrá declarar');
    }
  });

  it('las cuentas de orden NO heredan del padre: heredar las metería en el balance', () => {
    const p = plan([
      { numCta: '100', codAgrup: '101', natur: 'D' },
      { numCta: '800', codAgrup: '801', subCtaDe: '100', nivel: 2, natur: 'D', desc: 'UFIN' },
    ]);
    expect(p.aCrear.map((c) => c.code)).toEqual(['100']);
    expect(p.omitidas[0]).toMatchObject({ code: '800', motivo: 'cuentas_de_orden' });
    const h = p.findings.find((f) => f.regla === 'IMP-CUENTAS-DE-ORDEN');
    expect(h?.mensaje).toContain('sumaría al balance dinero que no existe');
  });

  // MNE-001-019 · #219: the owner decided (2026-09-26) that memorandum accounts
  // do not migrate. Leaving them out is the doctrine, not a defect of the file.
  it('the memorandum warning cites the written doctrine, and the file exists', () => {
    const p = plan([{ numCta: '800', codAgrup: '801', natur: 'D', desc: 'UFIN' }]);
    const h = p.findings.find((f) => f.regla === 'IMP-CUENTAS-DE-ORDEN');
    expect(h?.severidad).toBe('aviso');
    expect(h?.mensaje).toContain(MEMORANDUM_DOCTRINE);
    expect(existsSync(resolve(__dirname, '../..', MEMORANDUM_DOCTRINE))).toBe(true);
  });

  // WIT-02 (PR #415): a memorandum account that ALREADY lives in the entity
  // used to skip classification, and its new subaccounts were created under it.
  describe('a memorandum account that already exists in the entity', () => {
    const existingM = () =>
      existente({ code: 'M', account_type: 'asset', normal_balance: 'debit', codigo_agrupador_sat: '801' });

    it('does not lend a type to a new child: the child is left out by doctrine', () => {
      const p = plan([{ numCta: 'C', codAgrup: '', subCtaDe: 'M', nivel: 2 }], [existingM()]);
      expect(p.aCrear).toEqual([]);
      expect(p.omitidas).toEqual([
        expect.objectContaining({ code: 'C', motivo: 'cuentas_de_orden' }),
      ]);
      expect(p.completa).toBe(true);
      const h = p.findings.find((f) => f.regla === 'IMP-CUENTAS-DE-ORDEN' && f.numCta === 'C');
      expect(h?.mensaje).toContain('ya existe en la entidad');
      expect(h?.mensaje).toContain(MEMORANDUM_DOCTRINE);
    });

    it('is not touched and the conflict is declared when the file lists it too; a rerun plans the same', () => {
      const rows = [
        { numCta: 'M', codAgrup: '801', desc: 'Cuenta M' },
        { numCta: 'C', codAgrup: '', subCtaDe: 'M', nivel: 2 },
      ];
      const first = plan(rows, [existingM()]);
      expect(first.aCrear).toEqual([]);
      expect(first.yaExistian.map((y) => y.code)).toEqual(['M']);
      expect(first.omitidas.map((o) => [o.code, o.motivo])).toEqual([['C', 'cuentas_de_orden']]);
      const conflict = first.findings.find((f) => f.regla === 'IMP-ORDEN-YA-EN-EL-MAYOR');
      expect(conflict).toMatchObject({ severidad: 'aviso', numCta: 'M' });
      expect(conflict?.mensaje).toContain('NO se toca');
      expect(plan(rows, [existingM()])).toEqual(first);
    });

    it('the file saying 8xx is enough even when the existing row carries no agrupador', () => {
      const p = plan(
        [
          { numCta: 'M', codAgrup: '801' },
          { numCta: 'C', codAgrup: '', subCtaDe: 'M', nivel: 2 },
        ],
        [existente({ code: 'M', codigo_agrupador_sat: null })]
      );
      expect(p.aCrear).toEqual([]);
      expect(p.omitidas.map((o) => o.code)).toEqual(['C']);
    });

    // WIT-03 (PR #415): the classification has to travel THROUGH an existing
    // account that hangs from a memorandum one, whatever the row order.
    describe('propagates through existing descendants, in any row order', () => {
      const chain = [
        { numCta: 'M', codAgrup: '801', nivel: 1 },
        { numCta: 'C', codAgrup: '', subCtaDe: 'M', nivel: 2 },
        { numCta: 'G', codAgrup: '', subCtaDe: 'C', nivel: 3 },
      ];
      const existing = () => [existingM(), existente({ code: 'C', codigo_agrupador_sat: null })];

      for (const [label, rows] of [
        ['M, C, G', chain],
        ['G, C, M', [...chain].reverse()],
        ['C, G, M', [chain[1], chain[2], chain[0]]],
      ] as const) {
        it(`${label}: the new grandchild is left out and the existing accounts stay as they are`, () => {
          const before = existing();
          const p = plan([...rows], before);
          expect(p.aCrear).toEqual([]);
          expect(p.omitidas).toEqual([expect.objectContaining({ code: 'G', motivo: 'cuentas_de_orden' })]);
          expect(p.completa).toBe(true);
          expect(p.yaExistian.map((y) => y.code).sort()).toEqual(['C', 'M']);
          const conflicts = p.findings.filter((f) => f.regla === 'IMP-ORDEN-YA-EN-EL-MAYOR').map((f) => f.numCta);
          expect(conflicts.sort()).toEqual(['C', 'M']);
          expect(before).toEqual(existing());
        });
      }

      it('walks the entity own tree when the file names only the grandchild', () => {
        const p = plan(
          [{ numCta: 'G', codAgrup: '', subCtaDe: 'C', nivel: 3 }],
          [existingM(), existente({ code: 'C', codigo_agrupador_sat: null, parent_code: 'M' })]
        );
        expect(p.aCrear).toEqual([]);
        expect(p.omitidas.map((o) => [o.code, o.motivo])).toEqual([['G', 'cuentas_de_orden']]);
      });

      it('an ordinary existing subtree still lends its type to a new grandchild', () => {
        const p = plan(
          [{ numCta: 'G', codAgrup: '', subCtaDe: 'C', nivel: 3 }],
          [
            existente({ code: 'P', codigo_agrupador_sat: '101' }),
            existente({ code: 'C', codigo_agrupador_sat: null, parent_code: 'P' }),
          ]
        );
        expect(p.aCrear.map((c) => [c.code, c.accountType])).toEqual([['G', 'asset']]);
        expect(p.omitidas).toEqual([]);
      });
    });
  });

  // MNE-001-419: the opening classifies with THIS walk, so it has to mark
  // exactly the file codes chart import leaves out or declares in conflict.
  describe('memorandumClassifier · the walk chart import and the opening share', () => {
    const chain = [
      { numCta: 'M', codAgrup: '801', nivel: 1 },
      { numCta: 'C', codAgrup: '', subCtaDe: 'M', nivel: 2 },
      { numCta: 'G', codAgrup: '', subCtaDe: 'C', nivel: 3 },
      { numCta: 'P', codAgrup: '101', nivel: 1 },
      { numCta: 'Q', codAgrup: '', subCtaDe: 'P', nivel: 2 },
    ];
    const orders = [
      ['M, C, G', chain],
      ['G, C, M', [...chain].reverse()],
      ['C, G, M', [chain[1], chain[2], chain[0], chain[4], chain[3]]],
    ] as const;
    const fixtures: [string, ExistingAccountRow[]][] = [
      ['nothing exists yet', []],
      ['M and C already exist', [existente({ code: 'M', codigo_agrupador_sat: '801' }), existente({ code: 'C', codigo_agrupador_sat: null })]],
      ['M exists and lost its agrupador', [existente({ code: 'M', codigo_agrupador_sat: null })]],
    ];

    for (const [order, rows] of orders) {
      for (const [label, existing] of fixtures) {
        it(`${order}, ${label}: marks M, C and G and nothing of the ordinary subtree`, () => {
          const read = readCtaCatalogo(archivo([...rows]));
          const isMemorandum = memorandumClassifier(read.rows, existing);
          const marked = read.rows.map((r) => r.numCta).filter(isMemorandum).sort();
          expect(marked).toEqual(['C', 'G', 'M']);

          const p = planSatChartImport(read, existing);
          const leftOut = p.omitidas.filter((o) => o.motivo === 'cuentas_de_orden').map((o) => o.code);
          const inLedger = p.findings.filter((f) => f.regla === 'IMP-ORDEN-YA-EN-EL-MAYOR').map((f) => f.numCta);
          expect([...leftOut, ...inLedger].sort()).toEqual(marked);
        });
      }
    }

    it('walks the entity own tree, and a code in neither tree is never memorandum', () => {
      const isMemorandum = memorandumClassifier(
        [{ numCta: 'G', codAgrup: '', subCtaDe: 'C' }],
        [
          { code: 'M', codigo_agrupador_sat: '801', parent_code: null },
          { code: 'C', codigo_agrupador_sat: null, parent_code: 'M' },
        ]
      );
      expect(['M', 'C', 'G'].map(isMemorandum)).toEqual([true, true, true]);
      expect(isMemorandum('8000')).toBe(false);
      expect(isMemorandum('')).toBe(false);
    });

    it('rowsInAHierarchyCycle names the rows chart import refuses with IMP-CICLO, and none of a sound file', () => {
      const looped = readCtaCatalogo(
        archivo([
          { numCta: 'A', subCtaDe: 'B', nivel: 2 },
          { numCta: 'B', subCtaDe: 'A', nivel: 2 },
          { numCta: 'Z' },
        ])
      );
      expect(rowsInAHierarchyCycle(looped.rows).map((r) => r.numCta)).toEqual(['A', 'B']);
      expect(planSatChartImport(looped, []).omitidas.map((o) => o.code)).toEqual(['A', 'B']);
      expect(rowsInAHierarchyCycle(readCtaCatalogo(archivo([...chain])).rows)).toEqual([]);
    });
  });

  it('a chart whose only omissions are memorandum accounts is complete: they stay out by doctrine', () => {
    const p = plan([
      { numCta: '100', codAgrup: '101', natur: 'D' },
      { numCta: '800', codAgrup: '801', natur: 'D', desc: 'UFIN' },
      { numCta: '800-01', codAgrup: '', subCtaDe: '800', nivel: 2, natur: 'D' },
    ]);
    expect(p.aCrear.map((c) => c.code)).toEqual(['100']);
    expect(p.omitidas.map((o) => [o.code, o.motivo])).toEqual([
      ['800', 'cuentas_de_orden'],
      ['800-01', 'cuentas_de_orden'],
    ]);
    expect(p.completa).toBe(true);
    const sub = p.findings.filter((f) => f.regla === 'IMP-CUENTAS-DE-ORDEN').map((f) => f.numCta);
    expect(sub).toEqual(['800', '800-01']);
  });

  it('un padre existente con un tipo que este módulo no traduce no presta tipo a nadie', () => {
    const p = plan(
      [{ numCta: 'H', codAgrup: '', subCtaDe: 'P', nivel: 2 }],
      [existente({ code: 'P', account_type: 'memorandum' })]
    );
    expect(p.omitidas[0].motivo).toBe('sin_tipo_deducible');
  });
});

describe('planSatChartImport · la idempotencia y quién gana', () => {
  it('la cuenta que ya existe NO se toca y no se duplica', () => {
    const p = plan(
      [{ numCta: '100', codAgrup: '101', desc: 'Cuenta 100' }],
      [existente({ code: '100', codigo_agrupador_sat: '101' })]
    );
    expect(p.aCrear).toEqual([]);
    expect(p.yaExistian).toEqual([{ fila: 1, code: '100', id: 'id-100', divergencias: [] }]);
    expect(p.completa).toBe(true);
  });

  it('gana el sistema, y CADA diferencia se nombra en vez de pisarse', () => {
    const p = plan(
      [{ numCta: '100', desc: 'Caja chica', codAgrup: '101.01', natur: 'A' }],
      [
        existente({
          code: '100',
          name: 'Caja (corregido a mano)',
          codigo_agrupador_sat: '101',
          normal_balance: 'debit',
        }),
      ]
    );
    expect(p.aCrear).toEqual([]);
    expect(p.yaExistian[0].divergencias).toEqual([
      { campo: 'name', enElArchivo: 'Caja chica', enElSistema: 'Caja (corregido a mano)' },
      { campo: 'codigo_agrupador_sat', enElArchivo: '101.01', enElSistema: '101' },
      { campo: 'normal_balance', enElArchivo: 'credit', enElSistema: 'debit' },
    ]);
    const h = p.findings.find((f) => f.regla === 'IMP-YA-EXISTIA-DISTINTA');
    expect(h?.severidad).toBe('aviso');
    expect(h?.mensaje).toContain('no puede borrar la corrección');
  });

  it('la naturaleza también se compara al revés: archivo deudor contra sistema acreedor', () => {
    const p = plan(
      [{ numCta: '2100', codAgrup: '201', natur: 'D' }],
      [
        existente({
          code: '2100',
          codigo_agrupador_sat: '201',
          account_type: 'liability',
          normal_balance: 'credit',
        }),
      ]
    );
    expect(p.yaExistian[0].divergencias).toEqual([
      { campo: 'normal_balance', enElArchivo: 'debit', enElSistema: 'credit' },
    ]);
  });

  it('una cuenta acreedora que coincide en todo no produce divergencia ninguna', () => {
    const p = plan(
      [{ numCta: '2100', desc: 'Cuenta 2100', codAgrup: '201', natur: 'A' }],
      [
        existente({
          code: '2100',
          codigo_agrupador_sat: '201',
          account_type: 'liability',
          normal_balance: 'credit',
        }),
      ]
    );
    expect(p.yaExistian[0].divergencias).toEqual([]);
  });

  it('la cuenta existente SIN agrupador diverge de la del archivo que sí lo trae', () => {
    const p = plan(
      [{ numCta: '100', codAgrup: '101' }],
      [existente({ code: '100', codigo_agrupador_sat: null })]
    );
    expect(p.yaExistian[0].divergencias).toEqual([
      { campo: 'codigo_agrupador_sat', enElArchivo: '101', enElSistema: '' },
    ]);
  });

  it('los hijos de una cuenta que ya existía sí se crean, colgados de ella', () => {
    const p = plan(
      [
        { numCta: '100', codAgrup: '101' },
        { numCta: '100-01', codAgrup: '101.01', subCtaDe: '100', nivel: 2 },
      ],
      [existente({ code: '100' })]
    );
    expect(p.aCrear.map((c) => c.code)).toEqual(['100-01']);
    expect(p.aCrear[0].parentYaExistia).toBe(true);
  });
});

describe('planSatChartImport · el archivo que no se puede leer', () => {
  it('no planea nada sobre un archivo con un defecto que bloquea', () => {
    const lectura = readCtaCatalogo(
      archivo([{ numCta: '100' }, { numCta: '100' }]) // NumCta duplicado
    );
    const p = planSatChartImport(lectura, []);
    expect(p.puedeImportarse).toBe(false);
    expect(p.aCrear).toEqual([]);
    expect(p.completa).toBe(false);
    expect(p.findings.map((f) => f.regla)).toContain('LEC-NUMCTA-DUPLICADO');
  });
});

// ============================================================
// LA ENVOLTURA DE E/S
// ============================================================

const ENTIDAD = { tax_id: 'AAA010101AAA', tax_id_type: 'rfc', name: 'Aceros del Norte' };

function conBase(existentes: ExistingAccountRow[], entidad: unknown = ENTIDAD): void {
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('legal_entities')) {
      return { rows: entidad === null ? [] : [entidad], rowCount: entidad === null ? 0 : 1 };
    }
    return { rows: existentes, rowCount: existentes.length };
  });
}

/** Ejecuta el cuerpo de la transacción contra un cliente de mentira que sí cuenta. */
function conTransaccion(): { inserciones: unknown[][] } {
  const inserciones: unknown[][] = [];
  mockTx.mockReset();
  mockTx.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) => {
    const client = {
      query: vi.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes('INSERT INTO accounts')) {
          inserciones.push(params);
          return { rows: [{ id: `nuevo-${String(params[1])}` }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    return fn(client);
  });
  return { inserciones };
}

describe('importSatChart · la frontera de entidad y de inquilino', () => {
  beforeEach(() => {
    mockAudit.mockReset();
  });

  it('una entidad que no es de este inquilino no devuelve fila y no existe', async () => {
    conBase([], null);
    await expect(
      importSatChart({ tenantId: 't1' }, { entityId: 'e1', xml: archivo([{ numCta: '100' }]), userId: 'u1' })
    ).rejects.toThrowError(/does not exist in this tenant/);
    // El inquilino va DENTRO del SQL, no en un filtro posterior.
    const sql = String(mockQuery.mock.calls[0][0]);
    expect(sql).toContain('tenant_id = $2');
    expect(mockQuery.mock.calls[0][1]).toEqual(['e1', 't1']);
  });

  it('una entidad sin RFC no puede recibir un archivo del Anexo 24', async () => {
    conBase([], { tax_id: '12-3456789', tax_id_type: 'ein', name: 'Norte LLC' });
    await expect(
      importSatChart({ tenantId: 't1' }, { entityId: 'e1', xml: archivo([{ numCta: '100' }]), userId: 'u1' })
    ).rejects.toMatchObject({
      // MNE-001-331: by key; the Spanish render still says «EIN y no con RFC».
      messageKey: { key: 'error.VALIDATION_ERROR.sat_taxpayer.without_rfc', params: { type: 'EIN', document: 'catalogo' } },
    });
  });

  it('el catálogo de OTRO contribuyente se rehúsa: es la equivocación cara de una migración', async () => {
    conBase([]);
    await expect(
      importSatChart(
        { tenantId: 't1' },
        { entityId: 'e1', xml: archivo([{ numCta: '100' }], 'BBB020202BB2'), userId: 'u1' }
      )
    ).rejects.toThrowError(ValidationError);
    await expect(
      importSatChart(
        { tenantId: 't1' },
        { entityId: 'e1', xml: archivo([{ numCta: '100' }], 'BBB020202BB2'), userId: 'u1' }
      )
    ).rejects.toThrowError(/BBB020202BB2/);
  });

  it('sólo lee las cuentas de ESTA entidad', async () => {
    conBase([]);
    conTransaccion();
    await importSatChart(
      { tenantId: 't1' },
      { entityId: 'e1', xml: archivo([{ numCta: '100', codAgrup: '101' }]), userId: 'u1' }
    );
    const sql = String(mockQuery.mock.calls[1][0]);
    expect(sql).toContain('FROM accounts');
    expect(sql).toContain('WHERE a.entity_id = $1');
    expect(mockQuery.mock.calls[1][1]).toEqual(['e1']);
  });
});

describe('importSatChart · escribir, o no escribir', () => {
  beforeEach(() => {
    mockAudit.mockReset();
  });

  it('crea las cuentas en orden de dependencia y guarda el agrupador tal cual', async () => {
    conBase([]);
    const { inserciones } = conTransaccion();
    const r = await importSatChart(
      { tenantId: 't1' },
      {
        entityId: 'e1',
        userId: 'u1',
        reason: 'migración desde CONTPAQi',
        xml: archivo([
          { numCta: '100-01', codAgrup: '101.01', subCtaDe: '100', nivel: 2 },
          { numCta: '100', codAgrup: '101', nivel: 1 },
        ]),
      }
    );

    expect(r.escrito).toBe(true);
    expect(r.creadas).toEqual(['100', '100-01']);
    expect(inserciones.map((p) => p[1])).toEqual(['100', '100-01']);
    // El hijo se cuelga del id que el padre acaba de recibir.
    expect(inserciones[0][6]).toBeNull();
    expect(inserciones[1][6]).toBe('nuevo-100');
    expect(inserciones[1][5]).toBe('101.01');
    // Y cada alta deja rastro, con su razón, en la MISMA transacción.
    expect(mockAudit).toHaveBeenCalledTimes(2);
    expect(mockAudit.mock.calls[0][1]).toMatchObject({
      action: 'create',
      entityType: 'account',
      reason: 'migración desde CONTPAQi',
    });
  });

  it('el agrupador vacío se guarda como NULL, que es lo que la columna significa', async () => {
    conBase([existente({ code: '100' })]);
    const { inserciones } = conTransaccion();
    await importSatChart(
      { tenantId: 't1' },
      {
        entityId: 'e1',
        userId: 'u1',
        xml: archivo([{ numCta: '100-01', codAgrup: '', subCtaDe: '100', nivel: 2 }]),
      }
    );
    expect(inserciones[0][5]).toBeNull();
  });

  it('el ensayo no escribe una sola fila', async () => {
    conBase([]);
    const { inserciones } = conTransaccion();
    const r = await importSatChart(
      { tenantId: 't1' },
      { entityId: 'e1', userId: 'u1', dryRun: true, xml: archivo([{ numCta: '100', codAgrup: '101' }]) }
    );
    expect(r.dryRun).toBe(true);
    expect(r.escrito).toBe(false);
    expect(r.aCrear).toHaveLength(1);
    expect(inserciones).toEqual([]);
    expect(mockTx).not.toHaveBeenCalled();
  });

  it('por omisión NO escribe nada si alguna cuenta se queda fuera', async () => {
    conBase([]);
    const { inserciones } = conTransaccion();
    const r = await importSatChart(
      { tenantId: 't1' },
      {
        entityId: 'e1',
        userId: 'u1',
        xml: archivo([
          { numCta: '100', codAgrup: '101' },
          { numCta: 'Z', codAgrup: '' },
        ]),
      }
    );
    expect(r.escrito).toBe(false);
    expect(r.puedeImportarse).toBe(false);
    expect(inserciones).toEqual([]);
    const h = r.findings.find((f) => f.regla === 'IMP-INCOMPLETO');
    expect(h?.severidad).toBe('bloquea');
    expect(h?.mensaje).toContain('AL PESO');
  });

  it('a memorandum account does not block the import: the rest of the chart is written', async () => {
    conBase([]);
    const { inserciones } = conTransaccion();
    const r = await importSatChart(
      { tenantId: 't1' },
      {
        entityId: 'e1',
        userId: 'u1',
        xml: archivo([
          { numCta: '100', codAgrup: '101' },
          { numCta: '800', codAgrup: '801', desc: 'UFIN' },
        ]),
      }
    );
    expect(r.escrito).toBe(true);
    expect(r.creadas).toEqual(['100']);
    expect(r.findings.find((f) => f.regla === 'IMP-INCOMPLETO')).toBeUndefined();
    expect(inserciones).toHaveLength(1);
  });

  it("reads each existing account's parent, scoped to the entity, so the memorandum walk can climb it", async () => {
    conBase([]);
    conTransaccion();
    await importSatChart(
      { tenantId: 't1' },
      { entityId: 'e1', userId: 'u1', dryRun: true, xml: archivo([{ numCta: '100', codAgrup: '101' }]) }
    );
    const sql = (mockQuery.mock.calls as [string][]).map(([s]) => s).find((s) => s.includes('FROM accounts'));
    expect(sql).toContain('AS parent_code');
    expect(sql).toMatch(/p\.entity_id = a\.entity_id/);
  });

  it('when something else blocks, the refusal counts only the rows that are a defect', async () => {
    conBase([]);
    conTransaccion();
    const r = await importSatChart(
      { tenantId: 't1' },
      {
        entityId: 'e1',
        userId: 'u1',
        xml: archivo([
          { numCta: '100', codAgrup: '101' },
          { numCta: '800', codAgrup: '801' },
          { numCta: 'Z', codAgrup: '' },
        ]),
      }
    );
    const h = r.findings.find((f) => f.regla === 'IMP-INCOMPLETO');
    expect(h?.mensaje).toContain('1 de 3 cuentas');
    expect(h?.mensaje).toContain('(sin_tipo_deducible)');
  });

  it('con --parcial escribe lo que puede, a sabiendas', async () => {
    conBase([]);
    const { inserciones } = conTransaccion();
    const r = await importSatChart(
      { tenantId: 't1' },
      {
        entityId: 'e1',
        userId: 'u1',
        parcial: true,
        xml: archivo([
          { numCta: '100', codAgrup: '101' },
          { numCta: 'Z', codAgrup: '' },
        ]),
      }
    );
    expect(r.escrito).toBe(true);
    expect(r.creadas).toEqual(['100']);
    expect(r.completa).toBe(false);
    expect(inserciones).toHaveLength(1);
  });

  it('no abre transacción cuando no hay nada nuevo que crear (reimportación limpia)', async () => {
    conBase([existente({ code: '100', codigo_agrupador_sat: '101' })]);
    conTransaccion();
    const r = await importSatChart(
      { tenantId: 't1' },
      { entityId: 'e1', userId: 'u1', xml: archivo([{ numCta: '100', codAgrup: '101' }]) }
    );
    expect(r.escrito).toBe(true);
    expect(r.creadas).toEqual([]);
    expect(r.yaExistian).toHaveLength(1);
    expect(mockTx).not.toHaveBeenCalled();
  });

  it('si otra corrida ganó la carrera, el hijo encuentra al padre igualmente', async () => {
    conBase([]);
    // ON CONFLICT DO NOTHING deja el RETURNING vacío: hay que releer el id.
    mockTx.mockReset();
    const relecturas: string[] = [];
    mockTx.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) => {
      const client = {
        query: vi.fn(async (sql: string, params: unknown[]) => {
          if (sql.includes('INSERT INTO accounts')) return { rows: [], rowCount: 0 };
          if (sql.includes('SELECT id FROM accounts')) {
            relecturas.push(String(params[0]));
            return { rows: [{ id: `ya-${String(params[0])}` }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }),
      };
      return fn(client);
    });
    const r = await importSatChart(
      { tenantId: 't1' },
      {
        entityId: 'e1',
        userId: 'u1',
        xml: archivo([
          { numCta: '100', codAgrup: '101' },
          { numCta: '100-01', codAgrup: '101.01', subCtaDe: '100', nivel: 2 },
        ]),
      }
    );
    expect(relecturas).toEqual(['100', '100-01']);
    // Nada se cuenta como creado, y nada se audita: no lo creó esta corrida.
    expect(r.creadas).toEqual([]);
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('si la cuenta ni se inserta ni se relee, se deshace TODO en vez de re-enraizar al hijo', async () => {
    conBase([]);
    mockTx.mockReset();
    mockTx.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) => {
      const client = {
        query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
      };
      return fn(client);
    });
    await expect(
      importSatChart(
        { tenantId: 't1' },
        {
          entityId: 'e1',
          userId: 'u1',
          xml: archivo([
            { numCta: '100', codAgrup: '101' },
            { numCta: '100-01', codAgrup: '101.01', subCtaDe: '100', nivel: 2 },
          ]),
        }
      )
    ).rejects.toThrowError(/neither inserted nor could be read again/);
  });

  it('un archivo ilegible no llega a abrir transacción', async () => {
    conBase([]);
    conTransaccion();
    const r = await importSatChart(
      { tenantId: 't1' },
      { entityId: 'e1', userId: 'u1', xml: archivo([{ numCta: '100' }, { numCta: '100' }]) }
    );
    expect(r.escrito).toBe(false);
    expect(mockTx).not.toHaveBeenCalled();
  });
});

describe('el informe, que es lo que lee quien migra', () => {
  beforeEach(() => {
    mockAudit.mockReset();
  });

  it('cuenta cuántas entraron, cuántas con agrupador y cuáles quedaron sin él', async () => {
    conBase([existente({ code: '100', codigo_agrupador_sat: '101' })]);
    conTransaccion();
    const r = await importSatChart(
      { tenantId: 't1' },
      {
        entityId: 'e1',
        userId: 'u1',
        xml: archivo([
          { numCta: '100', codAgrup: '101' },
          { numCta: '100-01', codAgrup: '101.01', subCtaDe: '100', nivel: 2 },
          { numCta: '100-02', codAgrup: '', subCtaDe: '100', nivel: 2 },
          { numCta: '100-03', codAgrup: '999', subCtaDe: '100', nivel: 2 },
        ]),
      }
    );

    expect(r.filasLeidas).toBe(4);
    expect(r.creadas).toEqual(['100-01', '100-02', '100-03']);
    expect(r.yaExistian.map((y) => y.code)).toEqual(['100']);
    expect(r.conAgrupadorValido).toBe(2);
    expect(r.sinAgrupadorValido).toEqual([
      { fila: 3, code: '100-02', codAgrup: '', motivo: 'ausente' },
      { fila: 4, code: '100-03', codAgrup: '999', motivo: 'fuera_de_catalogo' },
    ]);
    expect(r.rfc).toBe('AAA010101AAA');
    expect(r.anio).toBe('2026');
    expect(r.mes).toBe('01');
  });

  it('se rinde en texto con las cifras y las listas que el encargo pide', async () => {
    conBase([]);
    conTransaccion();
    const r = await importSatChart(
      { tenantId: 't1' },
      {
        entityId: 'e1',
        userId: 'u1',
        parcial: true,
        xml: archivo([
          { numCta: '100', codAgrup: '101' },
          { numCta: 'Z', codAgrup: '' },
          { numCta: 'Y', codAgrup: '999' },
        ]),
      }
    );
    const texto = renderSatChartImportReport(r);
    expect(texto).toContain('RFC AAA010101AAA · ejercicio 2026-01');
    expect(texto).toContain('1 cuentas creadas');
    expect(texto).toContain('Sin agrupador válido:');
    // El vacío se enseña como «(vacío)» y el que sí trae código, con su código.
    expect(texto).toContain('fila 2 · Z · (vacío) · ausente');
    expect(texto).toContain('fila 3 · Y · 999 · fuera_de_catalogo');
    expect(texto).toContain('No entraron:');
    expect(texto).toContain('sin_tipo_deducible');
    expect(texto).toContain('Hallazgos:');
  });

  it('el ensayo lo dice en la primera pantalla, no en la letra pequeña', async () => {
    conBase([]);
    conTransaccion();
    const r = await importSatChart(
      { tenantId: 't1' },
      { entityId: 'e1', userId: 'u1', dryRun: true, xml: archivo([{ numCta: '100', codAgrup: '101' }]) }
    );
    expect(renderSatChartImportReport(r)).toContain('NADA ESCRITO: es un ensayo');
  });

  it('y cuando se rehúsa escribir, también', async () => {
    conBase([]);
    conTransaccion();
    const r = await importSatChart(
      { tenantId: 't1' },
      { entityId: 'e1', userId: 'u1', xml: archivo([{ numCta: 'Z', codAgrup: '' }]) }
    );
    expect(renderSatChartImportReport(r)).toContain('NADA ESCRITO: ver los hallazgos');
  });
});

// MNE-001-954 · #1078: the CatalogoCuentas the chart was built from is kept by
// its bytes, in the transaction that creates the accounts, and each account's
// audit row names it.
describe('importSatChart · keeps the file it was built from', () => {
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const xml = archivo([{ numCta: '100', codAgrup: '101', nivel: 1 }]);

  /** A transaction client that answers every statement and remembers it. */
  function recordingTransaction(): { statements: Array<[string, unknown[]]> } {
    const statements: Array<[string, unknown[]]> = [];
    mockTx.mockReset();
    mockTx.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
      fn({
        query: vi.fn(async (sql: string, params: unknown[]) => {
          statements.push([sql, params]);
          return sql.includes('INSERT INTO accounts')
            ? { rows: [{ id: `new-${String(params[1])}` }], rowCount: 1 }
            : { rows: [], rowCount: 1 };
        }),
      })
    );
    return { statements };
  }

  beforeEach(() => {
    mockAudit.mockReset();
  });

  it('archives the bytes handed in, with their sha256, for this tenant and entity', async () => {
    conBase([]);
    const { statements } = recordingTransaction();
    const bytes = Buffer.from(xml, 'utf8');
    const r = await importSatChart({ tenantId: 't1' }, { entityId: 'e1', xml: bytes, userId: 'u1' });
    expect(r.escrito).toBe(true);
    const archived = statements.filter(([s]) => s.includes('INSERT INTO migration_source_files'));
    expect(archived).toHaveLength(1);
    // The tenant the entity query bound, not the session's: the two agree in production.
    expect(archived[0][1]).toEqual(['t1', 'e1', 'chart_of_accounts', bytes, sha(bytes), bytes.length, 'u1']);
    expect(mockAudit.mock.calls[0][1]).toMatchObject({
      entityType: 'account',
      newValues: { code: '100', source_sha256: sha(bytes) },
    });
  });

  it('a dry run keeps nothing', async () => {
    conBase([]);
    const { statements } = recordingTransaction();
    await importSatChart({ tenantId: 't1' }, { entityId: 'e1', xml, userId: 'u1', dryRun: true });
    expect(statements).toEqual([]);
    expect(mockTx).not.toHaveBeenCalled();
  });

  it('a chart that creates nothing keeps nothing: no account cites it', async () => {
    conBase([existente({ code: '100' })]);
    const { statements } = recordingTransaction();
    const r = await importSatChart({ tenantId: 't1' }, { entityId: 'e1', xml, userId: 'u1' });
    expect(r.creadas).toEqual([]);
    expect(statements).toEqual([]);
  });
});
