import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
}));

import {
  LEGAL_PARAMETERS_SEED,
  seedLegalParameters,
} from '../../../src/services/jurisdiction/legal-parameters-seed.js';
import { query } from '../../../src/database/connection.js';

const mockQuery = query as unknown as Mock;

// ============================================================
// LA SEMILLA DE LA LEY, REVISADA COMO DATO (J0.2)
//
// Una semilla de parámetros legales no es código: es una TABLA DE DATOS que
// alguien transcribió de un decreto, y las tablas transcritas se degradan de
// una forma que ninguna prueba de comportamiento ve —una URL que se acorta al
// copiar, un valor con dos decimales en vez de cuatro, una fecha de captura
// puesta donde iba la de entrada en vigor—. Estas comprobaciones son sobre el
// dato, no sobre la función, y por eso valen aunque nadie llame a la semilla.
//
// Lo que NO pueden comprobar es que la cifra sea la que dice el DOF. Eso lo
// sostiene la fuente obligatoria de cada fila y la revisión humana; lo que
// aquí se impide es que una fila pierda la fuente por el camino.
// ============================================================

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [], rowCount: LEGAL_PARAMETERS_SEED.length });
});

describe('la tabla de la semilla: pocas filas, todas fundamentadas', () => {
  it('ninguna fila se queda sin fuente oficial, que es por lo que source_url es NOT NULL', () => {
    for (const p of LEGAL_PARAMETERS_SEED) {
      expect(p.sourceUrl, `${p.key} sin fuente`).toMatch(/^https:\/\/\S+$/);
      // Y la nota dice QUÉ artículo: una URL a un PDF de 313 páginas sin el
      // artículo no es una fuente, es un sitio donde buscar.
      expect(p.sourceNote.length, `${p.key} sin nota de fuente`).toBeGreaterThan(30);
    }
  });

  it('los valores son CADENA a cuatro decimales: ni float, ni dos decimales, ni notación científica', () => {
    for (const p of LEGAL_PARAMETERS_SEED) {
      expect(typeof p.value).toBe('string');
      expect(p.value, `${p.key} = ${p.value}`).toMatch(/^\d+\.\d{4}$/);
    }
  });

  it('las fechas de entrada son YYYY-MM-DD y ninguna es futura respecto de lo publicado', () => {
    for (const p of LEGAL_PARAMETERS_SEED) {
      expect(p.effectiveFrom, p.key).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // Una fecha que no existe (30 de febrero) pasa el regex y muere en el
      // `::date`: aquí se atrapa antes de llegar a la base.
      const d = new Date(`${p.effectiveFrom}T00:00:00Z`);
      expect(Number.isNaN(d.getTime()), `${p.key}: ${p.effectiveFrom} no es una fecha`).toBe(false);
      expect(d.toISOString().slice(0, 10)).toBe(p.effectiveFrom);
    }
  });

  it('no hay dos filas con la misma jurisdicción, clave y fecha: la unicidad de la 075 se respeta en el origen', () => {
    const llaves = LEGAL_PARAMETERS_SEED.map((p) => `${p.jurisdiction}|${p.key}|${p.effectiveFrom}`);
    expect(new Set(llaves).size).toBe(llaves.length);
  });

  it('las claves nacen en INGLÉS y en minúsculas con punto: son identidad de máquina (I0/I5)', () => {
    for (const p of LEGAL_PARAMETERS_SEED) {
      expect(p.key, p.key).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
    }
    // Y no se cuela ninguna de las españolas del documento rector, que se
    // escribió antes de que el épico #141 fusionara I0 e I5.
    const keys = LEGAL_PARAMETERS_SEED.map((p) => p.key).join(' ');
    expect(keys).not.toMatch(/\biva\.|lisr\.|tasa_|efectivo_max/);
  });

  it('la UMA entra el 1 de FEBRERO, que es la fila por la que existe la tabla', () => {
    const uma = LEGAL_PARAMETERS_SEED.find((p) => p.key === 'uma.daily');
    expect(uma).toBeDefined();
    // Si alguien la «corrige» a enero, la tabla vuelve a ser una fila por año
    // y el mes que la ley reparte entre dos UMA desaparece.
    expect(uma?.effectiveFrom).toBe('2026-02-01');
  });

  it('the separation exemption is 90 UMA per year of service since the UMA exists (MNE-001-375)', () => {
    const row = LEGAL_PARAMETERS_SEED.find(
      (p) => p.key === 'income_tax.exempt_cap.separation_uma_per_year_of_service'
    );
    // In UMA, not pesos: the peso figure moves every February with the UMA.
    expect(row).toMatchObject({ jurisdiction: 'MX', value: '90.0000', unit: 'UMA', effectiveFrom: '2016-01-28' });
    expect(row?.sourceUrl).toBe('https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf');
    expect(row?.sourceNote).toMatch(/art\. 93 fr\. XIII/);
    expect(row?.sourceNote).toMatch(/DOF 27-01-2016/);
  });

  // MNE-001-854 (#111): both resolutions read on dof.gob.mx on 2026-12-01.
  it('the PTU is 10 % since 2009-02-04 (Fifth Comisión Nacional resolution), kept by the Sixth (DOF 18-09-2020)', () => {
    const row = LEGAL_PARAMETERS_SEED.find((p) => p.key === 'ptu.rate' && p.effectiveFrom === '2009-02-04');
    expect(row).toMatchObject({
      jurisdiction: 'MX', value: '0.1000', unit: 'rate',
      sourceUrl: 'https://dof.gob.mx/nota_detalle.php?codigo=5600763&fecha=18/09/2020',
    });
    expect(row?.sourceNote).toMatch(/LFT art\. 117/);
    expect(row?.sourceNote).toContain('https://dof.gob.mx/nota_detalle.php?codigo=5079190&fecha=03/02/2009');
  });

  // MNE-001-1050 (#111): read on dof.gob.mx on 2026-12-22.
  it('the PTU was already 10 % from 1997-01-01 (Fourth Comisión Nacional resolution, DOF 26-12-1996), and no third row exists', () => {
    const rows = LEGAL_PARAMETERS_SEED.filter((p) => p.key === 'ptu.rate');
    expect(rows.map((r) => r.effectiveFrom)).toEqual(['1997-01-01', '2009-02-04']);
    expect(rows[0]).toMatchObject({
      jurisdiction: 'MX', value: '0.1000', unit: 'rate',
      sourceUrl: 'https://dof.gob.mx/nota_detalle.php?codigo=4907063&fecha=26/12/1996',
    });
    expect(rows[0].sourceNote).toContain('«Los trabajadores participarán en un diez por ciento de las utilidades');
    expect(rows[0].sourceNote).toContain('el día 1 de enero de 1997');
  });

  it.each([
    ['2009-02-04', '353_the_ptu_rate_comes_from_the_commission_resolutions.sql'],
    ['1997-01-01', '420_the_ptu_rate_of_the_fourth_commission_resolution.sql'],
  ])('the ptu.rate row of %s is the one %s loads, so a migrated base and a seeded one agree', (from, file) => {
    const row = LEGAL_PARAMETERS_SEED.find((p) => p.key === 'ptu.rate' && p.effectiveFrom === from);
    const sql = readFileSync(join(process.cwd(), 'src/database/migrations', file), 'utf8');
    const quoted = [row?.jurisdiction, row?.key, row?.effectiveFrom, row?.value, row?.unit, row?.sourceUrl, row?.sourceNote]
      .map((v) => `'${String(v).replace(/'/g, "''")}'`);
    expect(sql.replace(/\s+/g, ' ')).toContain(`(${quoted.join(', ')})`);
    expect(sql).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    // Insert only: the statements, without the comments, are the one INSERT.
    const statements = sql.replace(/^\s*--.*$/gm, '').replace(/'(?:[^']|'')*'/g, "''").trim();
    expect(statements).toMatch(/^INSERT INTO legal_parameters[^;]*DO NOTHING;$/);
  });

  it('sólo México: sembrar media jurisdicción haría creer que la tabla ya contesta por las dos', () => {
    expect(new Set(LEGAL_PARAMETERS_SEED.map((p) => p.jurisdiction))).toEqual(new Set(['MX']));
  });
});

describe('seedLegalParameters — el escritor que la tabla necesitaba', () => {
  it('manda las siete columnas en arreglos de la misma longitud, en un solo viaje', async () => {
    await seedLegalParameters();
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const params = mockQuery.mock.calls[0][1] as unknown[][];
    expect(params).toHaveLength(7);
    for (const column of params) {
      expect(column).toHaveLength(LEGAL_PARAMETERS_SEED.length);
    }
    // El orden importa: UNNEST empareja por posición, y una columna cambiada
    // de sitio guardaría la fuente en la unidad sin que nada se queje.
    expect(params[1]).toContain('uma.daily');
    expect(params[3]).toContain('117.3100');
  });

  it('es idempotente: DO NOTHING, no DO UPDATE — una corrección no es un efecto colateral', async () => {
    await seedLegalParameters();
    const sql = String(mockQuery.mock.calls[0][0]).replace(/\s+/g, ' ');
    expect(sql).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(sql).not.toContain('DO UPDATE');
  });

  it('cuenta lo que insertó y lo que ya estaba, para que correrla dos veces se note', async () => {
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    const r = await seedLegalParameters();
    expect(r).toEqual({
      offered: LEGAL_PARAMETERS_SEED.length,
      inserted: 0,
      alreadyPresent: LEGAL_PARAMETERS_SEED.length,
    });
  });

  it('un rowCount nulo se lee como CERO insertadas, no como «se sembró todo»', async () => {
    // `rowCount` es `number | null` en el driver. Sin el `?? 0`, un nulo haría
    // `alreadyPresent = 6 - null = 6` y `inserted = null`, y la corrida
    // informaría de una siembra que no ocurrió — el error de esta casa: una
    // cifra que cuadra sin que nadie haya hecho el trabajo.
    mockQuery.mockResolvedValue({ rows: [], rowCount: null });
    const r = await seedLegalParameters();
    expect(r.inserted).toBe(0);
    expect(r.alreadyPresent).toBe(LEGAL_PARAMETERS_SEED.length);
  });

  it('siembra dentro de la transacción del llamador cuando le dan cliente', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 6 }) };
    const r = await seedLegalParameters({ client: client as never });
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(r.inserted).toBe(6);
  });
});
