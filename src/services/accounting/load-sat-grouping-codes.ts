import type pg from 'pg';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { C_CODAGRUP, VIGENCIA_C_CODAGRUP, rubroDe } from './sat-agrupadores-catalogo.js';

// ============================================================
// MNE-001-1378 (#1428) · THE ONE WRITER OF THE SAT'S GROUPING CODES
//
// Apart from the module that reads them because `npm run migrate` calls it, and
// the migrator must not load connection.ts (see the head of migrate.ts): that pool
// is the application's. Whoever calls brings the connection.
// ============================================================

export const GROUPING_CODES_TABLE = 'sat_codigos_agrupadores';

export type Run = (sql: string, params: unknown[]) => Promise<pg.QueryResult>;

/**
 * THE RULE THE LOAD AND `doctor` SHARE, over the rows of one code. $1 is the day the
 * list is loaded from, $2 is today. A row that started by today and has no end, or
 * reaches the day of the list, is somebody's answer about this list: the code is in
 * force, or a person ended it, whatever the day its row starts. The load leaves such a
 * code alone. GREATEST: a row voided with an end before its own start counts by its
 * start. A row that ended before the list says nothing of it, and one that starts
 * later says nothing of today.
 */
const [STARTS, ENDS] = ['vigente_desde', 'vigente_hasta'];
const ANSWERED =
  `${STARTS} <= GREATEST($1::date, $2::date) AND (${ENDS} IS NULL OR GREATEST(${STARTS}, ${ENDS}) >= $1::date)`;

/**
 * Loads the official list (Anexo 24): each code nobody answered for, from the day of
 * the list up to the day before the next row it has. So no two rows of a code are in
 * force on the same day, no row is changed or deleted, and a second run adds nothing.
 */
export async function loadSatGroupingCodes(
  run: Run,
  effectiveFrom: string = VIGENCIA_C_CODAGRUP,
  today: string = toCalendarDate(new Date())
): Promise<{ listed: number; added: number }> {
  // One INSERT over UNNEST, not a thousand round trips. The nature stays NULL:
  // the SAT's table does not carry it, and the range of the heading does not
  // tell it (108, the allowance for doubtful accounts, is a 1xx credit account).
  const r = await run(
    `INSERT INTO sat_codigos_agrupadores
       (codigo, nombre, nivel, codigo_padre, naturaleza, vigente_desde, vigente_hasta)
     SELECT t.*, NULL, $1::date,
            (SELECT min(n.vigente_desde) - 1 FROM sat_codigos_agrupadores n
              WHERE n.codigo = t.codigo AND n.vigente_desde > GREATEST($1::date, $2::date))
       FROM UNNEST($3::varchar[], $4::varchar[], $5::smallint[], $6::varchar[]) AS t(codigo, nombre, nivel, codigo_padre)
      WHERE NOT EXISTS (SELECT 1 FROM sat_codigos_agrupadores a WHERE a.codigo = t.codigo AND ${ANSWERED})
     ON CONFLICT (codigo, vigente_desde) DO NOTHING`,
    [
      effectiveFrom,
      today,
      C_CODAGRUP.map((a) => a.codigo),
      C_CODAGRUP.map((a) => a.nombre),
      C_CODAGRUP.map((a) => a.nivel),
      C_CODAGRUP.map((a) => rubroDe(a.codigo)),
    ]
  );
  return { listed: C_CODAGRUP.length, added: r.rowCount ?? 0 };
}

/** The table on a day against the official list this version carries (MNE-001-1378). */
export interface GroupingCodesState {
  /** Codes of the official list, and how many of them are in force. */
  listed: number;
  loaded: number;
  /** Codes of the list `npm run migrate` puts in force. */
  missing: string[];
  /** Codes of the list a person ended before the day, and the last end they have: the load leaves them. */
  ended: { code: string; until: string }[];
  /** Codes in force that are not on the list: they are accepted, and any other is checked against them too. */
  others: string[];
}

export async function groupingCodesStateIn(run: Run, today: string): Promise<GroupingCodesState> {
  const { rows } = (await run(
    `SELECT codigo AS code,
            coalesce(bool_or(vigente_hasta IS NULL OR vigente_hasta >= $2::date)
              FILTER (WHERE vigente_desde <= $2::date), false) AS in_force,
            bool_or(${ANSWERED}) AS answered,
            (max(vigente_hasta) FILTER (WHERE vigente_desde <= $2::date))::text AS until
       FROM sat_codigos_agrupadores
      GROUP BY codigo
      ORDER BY codigo COLLATE "C"`,
    [VIGENCIA_C_CODAGRUP, today]
  )) as { rows: { code: string; in_force: boolean; answered: boolean; until: string | null }[] };
  const listed = new Set(C_CODAGRUP.map((a) => a.codigo));
  const answered = new Set(rows.filter((row) => row.answered).map((row) => row.code));
  const inForce = new Set(rows.filter((row) => row.in_force).map((row) => row.code));
  return {
    listed: listed.size,
    loaded: [...listed].filter((code) => inForce.has(code)).length,
    missing: [...listed].filter((code) => !inForce.has(code) && !answered.has(code)),
    ended: rows.flatMap((row) =>
      listed.has(row.code) && row.answered && !row.in_force && row.until !== null ? [{ code: row.code, until: row.until }] : []),
    others: [...inForce].filter((code) => !listed.has(code)),
  };
}

/**
 * Adds a row for each code somebody ended, from the day after its last one and up to
 * the day before the next one it has, with the name the last one has. A code with no
 * day free in between gets none, so whoever calls counts the rows.
 */
export async function addRowsAfterTheEnd(
  run: Run,
  codes: string[],
  today: string
): Promise<{ code: string; since: string; until: string | null }[]> {
  const { rows } = (await run(
    `INSERT INTO sat_codigos_agrupadores
       (codigo, nombre, nivel, codigo_padre, naturaleza, vigente_desde, vigente_hasta)
     SELECT c.codigo, c.nombre, c.nivel, c.codigo_padre, c.naturaleza, c.last_day + 1, n.until
       FROM (SELECT DISTINCT ON (codigo) *, GREATEST(vigente_desde, vigente_hasta) AS last_day
               FROM sat_codigos_agrupadores
              WHERE codigo = ANY($1::varchar[]) AND vigente_desde <= $2::date
              ORDER BY codigo, GREATEST(vigente_desde, vigente_hasta) DESC, vigente_desde DESC) c
      CROSS JOIN LATERAL (SELECT min(vigente_desde) - 1 AS until FROM sat_codigos_agrupadores
              WHERE codigo = c.codigo AND vigente_desde > $2::date) n
      WHERE n.until IS NULL OR n.until > c.last_day
     RETURNING codigo AS code, vigente_desde::text AS since, vigente_hasta::text AS until`,
    [codes, today]
  )) as { rows: { code: string; since: string; until: string | null }[] };
  return rows;
}
