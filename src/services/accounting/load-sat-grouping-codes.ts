import type pg from 'pg';
import { C_CODAGRUP, VIGENCIA_C_CODAGRUP, rubroDe } from './sat-agrupadores-catalogo.js';

// ============================================================
// MNE-001-1378 (#1428) · THE ONE WRITER OF THE SAT'S GROUPING CODES
//
// Apart from the module that reads them because `npm run migrate` calls it, and
// the migrator must not load connection.ts (see the head of migrate.ts): that pool
// is the application's. Whoever calls brings the connection.
// ============================================================

/**
 * Loads the official list (Anexo 24). Idempotent by the primary key of 063, the
 * code and the day it is in force from: what is there is neither repeated, changed nor deleted,
 * so the list of another year stays with its own dates.
 */
export async function loadSatGroupingCodes(
  run: (sql: string, params: unknown[]) => Promise<pg.QueryResult>,
  effectiveFrom: string = VIGENCIA_C_CODAGRUP
): Promise<{ listed: number; added: number }> {
  // One INSERT over UNNEST, not a thousand round trips. The nature stays NULL:
  // the SAT's table does not carry it, and the range of the heading does not
  // tell it (108, the allowance for doubtful accounts, is a 1xx credit account).
  const r = await run(
    `INSERT INTO sat_codigos_agrupadores
       (codigo, nombre, nivel, codigo_padre, naturaleza, vigente_desde, vigente_hasta)
     SELECT t.*, NULL, $5::date, NULL
       FROM UNNEST($1::varchar[], $2::varchar[], $3::smallint[], $4::varchar[]) AS t
     ON CONFLICT (codigo, vigente_desde) DO NOTHING`,
    [
      C_CODAGRUP.map((a) => a.codigo),
      C_CODAGRUP.map((a) => a.nombre),
      C_CODAGRUP.map((a) => a.nivel),
      C_CODAGRUP.map((a) => rubroDe(a.codigo)),
      effectiveFrom,
    ]
  );
  return { listed: C_CODAGRUP.length, added: r.rowCount ?? 0 };
}
