import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase } from '../../src/database/connection.js';
import { contractBreaches, readLiveSchema, type ContractBreaches, type LiveSchema } from './helpers/schema-contract.js';

/**
 * CONTRATO ENTRE EL CÓDIGO Y EL ESQUEMA.
 *
 * Convierte en fallo de CI cualquier consulta que nombre una tabla o una
 * columna que el esquema real no tiene. Corre contra la base efímera, que ya
 * pasó por las 35 migraciones, así que la fuente de verdad es el esquema
 * resultante y no un archivo que alguien recuerde actualizar.
 *
 * ALCANCE (deliberado, para que nadie lo confunda con cobertura total):
 * - Sí: nombres de tabla en FROM / JOIN / INSERT INTO / UPDATE.
 * - Sí: listas de columnas de INSERT INTO tabla (...).
 * - Sí: columnas de SELECT cuando la consulta toca UNA sola tabla sin alias
 *   ni JOIN, donde cada nombre pertenece sin ambigüedad a esa tabla.
 * - No: columnas en WHERE o SET, columnas de SELECT con JOIN, ni vocabularios
 *   de CHECK. Eso exige un parser de SQL de verdad.
 *
 * The comparison itself is in helpers/schema-contract.ts: the upgrade from the
 * previous release (MNE-001-972) asks the same of its own database.
 */

let schema: LiveSchema;
let breaches: ContractBreaches;

beforeAll(async () => {
  schema = await readLiveSchema(query);
  breaches = contractBreaches(schema);
});

afterAll(async () => {
  await closeDatabase();
});

describe('contrato código ↔ esquema', () => {
  it('el esquema migrado expone las tablas que el escáner necesita comparar', () => {
    expect(schema.tables.size).toBeGreaterThan(80);
    expect(schema.tables.has('legal_entities')).toBe(true);
    expect(schema.tables.has('journal_entries')).toBe(true);
  });

  it('ninguna consulta nombra una tabla que no existe', () => {
    expect(
      breaches.tables,
      `Consultas contra tablas inexistentes:\n  ${breaches.tables.join('\n  ')}`
    ).toEqual([]);
  });

  it('ningún SELECT sobre una sola tabla pide una columna que no existe', () => {
    expect(
      breaches.selectColumns,
      `SELECT contra columnas inexistentes:\n  ${breaches.selectColumns.join('\n  ')}`
    ).toEqual([]);
  });

  it('ningún INSERT nombra una columna que no existe', () => {
    expect(
      breaches.insertColumns,
      `INSERT contra columnas inexistentes:\n  ${breaches.insertColumns.join('\n  ')}`
    ).toEqual([]);
  });
});
