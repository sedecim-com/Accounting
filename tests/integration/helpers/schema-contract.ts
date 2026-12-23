import path from 'node:path';
import type pg from 'pg';
import { listarFuentes, escanearArchivo, type RefColumnas, type RefTabla } from './sql-scan.js';

// ============================================================
// THE CONTRACT BETWEEN THE CODE AND THE SCHEMA, AGAINST ANY DATABASE
//
// It lived inside schema-contract.int.spec.ts, which reads the suite's own
// database: one migrated from empty. MNE-001-972 asks the same of a database
// born at an earlier release and upgraded, so what both compare is here, once.
// What it covers, and what it does not, is said in that spec.
// ============================================================

const SRC = path.join(__dirname, '..', '..', '..', 'src');

/** The one thing asked of a connection: the pool's `query`, or a client's. */
export type ReadQuery = <T extends pg.QueryResultRow>(sql: string) => Promise<{ rows: T[] }>;

export interface LiveSchema {
  tables: Set<string>;
  columnsByTable: Map<string, Set<string>>;
}

/** Each list says `file:line → what`, sorted and without repeats; all three empty is the contract kept. */
export interface ContractBreaches {
  tables: string[];
  selectColumns: string[];
  insertColumns: string[];
}

export async function readLiveSchema(read: ReadQuery): Promise<LiveSchema> {
  // information_schema.tables does NOT list materialized views, and the code
  // reads two: they are added by name.
  const t = await read<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'
     UNION ALL
     SELECT matviewname FROM pg_matviews WHERE schemaname = 'public'`
  );
  const c = await read<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = 'public'`
  );
  const columnsByTable = new Map<string, Set<string>>();
  for (const r of c.rows) {
    const k = r.table_name.toLowerCase();
    if (!columnsByTable.has(k)) columnsByTable.set(k, new Set());
    columnsByTable.get(k)!.add(r.column_name.toLowerCase());
  }
  return { tables: new Set(t.rows.map((r) => r.table_name.toLowerCase())), columnsByTable };
}

/** Every query of src/ that names a table or a column `schema` does not have. */
export function contractBreaches(schema: LiveSchema): ContractBreaches {
  const tables = new Set<string>();
  const selectColumns = new Set<string>();
  const insertColumns = new Set<string>();
  const at = (r: RefTabla | RefColumnas): string => `${path.relative(path.dirname(SRC), r.archivo)}:${r.linea}`;

  for (const file of listarFuentes(SRC)) {
    const found = escanearArchivo(file);
    for (const r of found.tablas) {
      if (!schema.tables.has(r.tabla)) tables.add(`${at(r)} → table "${r.tabla}"`);
    }
    for (const [refs, into] of [[found.selects, selectColumns], [found.inserts, insertColumns]] as const) {
      for (const r of refs) {
        const columns = schema.columnsByTable.get(r.tabla);
        if (!columns) continue; // the missing table is already named above
        for (const c of r.columnas) if (!columns.has(c)) into.add(`${at(r)} → ${r.tabla}.${c}`);
      }
    }
  }
  return {
    tables: [...tables].sort(),
    selectColumns: [...selectColumns].sort(),
    insertColumns: [...insertColumns].sort(),
  };
}
