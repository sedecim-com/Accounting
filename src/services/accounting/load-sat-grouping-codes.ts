import type pg from 'pg';
import { daysRunningAt, type DaysRunning } from '../../utils/calendar-date.js';
import { C_CODAGRUP, VIGENCIA_C_CODAGRUP, rubroDe } from './sat-agrupadores-catalogo.js';

// ============================================================
// MNE-001-1378 (#1428) · THE ONE WRITER OF THE SAT'S GROUPING CODES
//
// Apart from the module that reads them because `npm run migrate` calls it, and
// the migrator must not load connection.ts (see the head of migrate.ts): that pool
// is the application's. Whoever calls brings the connection.
//
// WHICH DAY IS TODAY HERE. The list is one for the whole installation, and `account map`
// reads it with the day of each entity. So nothing here reads the clock of the process:
// the load writes as of the FIRST day running anywhere (UTC-12), which no entity has
// left behind, and what is said to be in force is so on EVERY day running anywhere, up
// to UTC+14 (`daysRunningAt`). A zone of the process changes neither.
// ============================================================

export const GROUPING_CODES_TABLE = 'sat_codigos_agrupadores';

export type Run = (sql: string, params: unknown[]) => Promise<pg.QueryResult>;

/**
 * THE RULE THE LOAD AND `doctor` SHARE, over the rows of one code. $1 is the day the
 * list is loaded from, $2 is the first day running now. A row that started by today and has no end, or
 * reaches the day of the list, is somebody's answer about this list: the code is in
 * force, or a person ended it, whatever the day its row starts. The load leaves such a
 * code alone. GREATEST: a row voided with an end before its own start counts by its
 * start. A row that ended before the list says nothing of it, and one that starts
 * later, be it on a day that is running already in another zone, says nothing of $2.
 */
const [STARTS, ENDS] = ['vigente_desde', 'vigente_hasta'];
const ANSWERED =
  `${STARTS} <= GREATEST($1::date, $2::date) AND (${ENDS} IS NULL OR GREATEST(${STARTS}, ${ENDS}) >= $1::date)`;

/** The next row of a code after `day` that covers a day of its own: a voided one covers none, and stops nothing. */
const startsAfter = (day: string): string => `${STARTS} > ${day} AND (${ENDS} IS NULL OR ${ENDS} >= ${STARTS})`;

/** A date as YYYY-MM-DD whatever the DateStyle of the session, which `::text` follows: JSON has one way to write it. */
const iso = (date: string): string => `to_json(${date}) #>> '{}'`;

/**
 * Loads the official list (Anexo 24): each code nobody answered for, from the day of
 * the list up to the day before the next row it has. So no two rows of a code are in
 * force on the same day, no row is changed or deleted, and a second run adds nothing.
 */
export async function loadSatGroupingCodes(
  run: Run,
  effectiveFrom: string = VIGENCIA_C_CODAGRUP,
  firstDay: string = daysRunningAt(new Date()).first
): Promise<{ listed: number; added: number }> {
  // One INSERT over UNNEST, not a thousand round trips. The nature stays NULL:
  // the SAT's table does not carry it, and the range of the heading does not
  // tell it (108, the allowance for doubtful accounts, is a 1xx credit account).
  const r = await run(
    `INSERT INTO sat_codigos_agrupadores
       (codigo, nombre, nivel, codigo_padre, naturaleza, vigente_desde, vigente_hasta)
     SELECT t.*, NULL, $1::date,
            (SELECT min(vigente_desde) - 1 FROM sat_codigos_agrupadores n
              WHERE n.codigo = t.codigo AND ${startsAfter('GREATEST($1::date, $2::date)')})
       FROM UNNEST($3::varchar[], $4::varchar[], $5::smallint[], $6::varchar[]) AS t(codigo, nombre, nivel, codigo_padre)
      WHERE NOT EXISTS (SELECT 1 FROM sat_codigos_agrupadores a WHERE a.codigo = t.codigo AND ${ANSWERED})
     ON CONFLICT (codigo, vigente_desde) DO NOTHING`,
    [
      effectiveFrom,
      firstDay,
      C_CODAGRUP.map((a) => a.codigo),
      C_CODAGRUP.map((a) => a.nombre),
      C_CODAGRUP.map((a) => a.nivel),
      C_CODAGRUP.map((a) => rubroDe(a.codigo)),
    ]
  );
  return { listed: C_CODAGRUP.length, added: r.rowCount ?? 0 };
}

/** The days of a row, both included; `until` is null when it has no end. */
export interface Days {
  since: string;
  until: string | null;
}

/** A code of the list that somebody ended (MNE-001-1378). */
export interface EndedCode {
  code: string;
  /** The last end it has, among the rows that start by `uncovered`. */
  until: string;
  /** The first of the days running now that no row of it covers. */
  uncovered: string;
  /**
   * The row that covers that day: from the day after the last one, up to the day before the
   * next one it has. Null when there is none: the last one is voided and starts on that day.
   */
  back: Days | null;
}

/** The table on the days running now against the official list this version carries (MNE-001-1378). */
export interface GroupingCodesState {
  /** Codes of the official list, and how many of them are in force on every one of the days. */
  listed: number;
  loaded: number;
  /** Codes of the list `npm run migrate` puts in force. */
  missing: string[];
  /** Codes of the list with an end that leaves some of the days out: the load leaves them alone. */
  ended: EndedCode[];
  /** Codes in force on one of the days that are not on the list: they are accepted, and any other is checked against them too. */
  others: string[];
  /** On which of the days some code is in force: on the others nothing is checked. */
  checked: 'all' | 'some' | 'none';
}

export async function groupingCodesStateIn(run: Run, { first, last }: DaysRunning): Promise<GroupingCodesState> {
  const { rows } = (await run(
    `SELECT c.code, c.answered, d.covered, d.gap IS NULL AS in_force,
            ${iso('d.gap')} AS uncovered, ${iso('o.until')} AS until,
            ${iso('o.since')} AS back_since, o.since <= d.gap AS fits, ${iso('n.start - 1')} AS back_until
       FROM (SELECT codigo AS code, bool_or(${ANSWERED}) AS answered FROM sat_codigos_agrupadores GROUP BY codigo) c
      CROSS JOIN LATERAL (
        SELECT array_agg(covered ORDER BY day) AS covered, min(day) FILTER (WHERE NOT covered) AS gap
          FROM (SELECT day, EXISTS (SELECT 1 FROM sat_codigos_agrupadores r
                                     WHERE r.codigo = c.code AND ${STARTS} <= day AND (${ENDS} IS NULL OR ${ENDS} >= day)) AS covered
                  FROM (SELECT $2::date + i AS day FROM generate_series(0, $3::date - $2::date) i) running) e) d
      CROSS JOIN LATERAL (
        SELECT max(${ENDS}) AS until, max(GREATEST(${STARTS}, ${ENDS})) + 1 AS since
          FROM sat_codigos_agrupadores r WHERE r.codigo = c.code AND ${STARTS} <= d.gap) o
      CROSS JOIN LATERAL (
        SELECT min(${STARTS}) AS start FROM sat_codigos_agrupadores r WHERE r.codigo = c.code AND ${startsAfter('d.gap')}) n
      ORDER BY c.code COLLATE "C"`,
    [VIGENCIA_C_CODAGRUP, first, last]
  )) as {
    rows: {
      code: string; answered: boolean; covered: boolean[]; in_force: boolean;
      uncovered: string | null; until: string | null; back_since: string; fits: boolean; back_until: string | null;
    }[];
  };
  const listed = new Set(C_CODAGRUP.map((a) => a.codigo));
  const answered = new Set(rows.filter((row) => row.answered).map((row) => row.code));
  const inForce = new Set(rows.filter((row) => row.in_force).map((row) => row.code));
  const daysChecked = rows.reduce<boolean[]>((days, row) => row.covered.map((covered, i) => covered || days[i] === true), []);
  return {
    listed: listed.size,
    loaded: [...listed].filter((code) => inForce.has(code)).length,
    missing: [...listed].filter((code) => !inForce.has(code) && !answered.has(code)),
    ended: rows.flatMap((row) =>
      listed.has(row.code) && row.answered && row.uncovered !== null && row.until !== null
        ? [{ code: row.code, until: row.until, uncovered: row.uncovered, back: row.fits ? { since: row.back_since, until: row.back_until } : null }]
        : []),
    others: rows.filter((row) => !listed.has(row.code) && row.covered.includes(true)).map((row) => row.code),
    checked: !daysChecked.includes(true) ? 'none' : daysChecked.includes(false) ? 'some' : 'all',
  };
}

/**
 * Adds the row `back` says for each code, with the name its last one before it has, and
 * returns how many it added. Whoever calls read `back` with the list held, and counts.
 */
export async function addRowsAfterTheEnd(run: Run, rows: readonly (Days & { code: string })[]): Promise<number> {
  const r = await run(
    `INSERT INTO sat_codigos_agrupadores
       (codigo, nombre, nivel, codigo_padre, naturaleza, vigente_desde, vigente_hasta)
     SELECT DISTINCT ON (c.codigo) c.codigo, c.nombre, c.nivel, c.codigo_padre, c.naturaleza, d.since, d.until
       FROM UNNEST($1::varchar[], $2::date[], $3::date[]) AS d(code, since, until)
       JOIN sat_codigos_agrupadores c ON c.codigo = d.code AND c.vigente_desde < d.since
      ORDER BY c.codigo, GREATEST(c.vigente_desde, c.vigente_hasta) DESC, c.vigente_desde DESC`,
    [rows.map((row) => row.code), rows.map((row) => row.since), rows.map((row) => row.until)]
  );
  return r.rowCount ?? 0;
}
