import type pg from 'pg';
import { query } from '../../database/connection.js';
import { ValidationError, type KeyedText } from '../../utils/errors.js';
import { getPolicy } from '../policy/policy-service.js';
import type { PolicyContext } from '../policy/policy-service.js';
import { SAT_HEADING_GROUPING_CODES } from '../sat/anexo24/minimum-levels.js';
import { loadSatGroupingCodes } from './load-sat-grouping-codes.js';
import { C_CODAGRUP, VIGENCIA_C_CODAGRUP, rubroDe } from './sat-agrupadores-catalogo.js';

// ============================================================
// F07a · EL CATÁLOGO c_CodAgrup: LECTOR Y ESCRITOR
//
// `sat_codigos_agrupadores` la creó la 063 y nació huérfana: una tabla sin
// escritor es una promesa, y sin lector es decoración. Este módulo es las dos
// cosas, y con eso el agrupador deja de validarse contra nada.
//
// La tabla es GLOBAL a propósito (lo dice el COMMENT de la 063): el catálogo
// del SAT es un hecho publicado por la autoridad, no un dato del inquilino.
// Por eso aquí NO hay entity_id ni tenant_id en ningún WHERE — y es la única
// excepción de la casa, sostenida por la migración, no por descuido.
// ============================================================

/** Una fila del catálogo tal como vive en la base. */
export interface FilaAgrupador {
  codigo: string;
  nombre: string;
  nivel: number;
  codigo_padre: string | null;
  naturaleza: string | null;
  vigente_desde: string;
  vigente_hasta: string | null;
}

export interface ResultadoSiembraAgrupadores {
  /** Cuántos códigos trae la lista oficial que se intentó sembrar. */
  ofrecidos: number;
  /** Cuántos se insertaron de verdad en esta corrida. */
  insertados: number;
  /** Los que ya estaban con esa misma vigencia: la siembra es idempotente. */
  yaEstaban: number;
  vigencia: string;
}

/**
 * Siembra el c_CodAgrup oficial. Idempotente por (codigo, vigente_desde), que
 * es la llave primaria de la 063: correrla dos veces no duplica ni pisa.
 *
 * No borra lo que ya hubiera: si alguien cargó el catálogo de otro ejercicio,
 * ese sigue ahí con su propia vigencia, que es justo para lo que la 063 puso
 * la vigencia en la llave.
 */
export async function sembrarCatalogoAgrupadores(
  opts: { vigencia?: string; client?: pg.PoolClient } = {}
): Promise<ResultadoSiembraAgrupadores> {
  const { client, vigencia = VIGENCIA_C_CODAGRUP } = opts;
  const { listed, added } = await loadSatGroupingCodes(
    (sql, params) => (client ? client.query(sql, params) : query(sql, params)),
    vigencia
  );
  return { ofrecidos: listed, insertados: added, yaEstaban: listed - added, vigencia };
}

/** The table on a day against the official list this version carries (MNE-001-1378). */
export interface GroupingCodesState {
  /** Codes of the official list, and how many of them are in force. */
  listed: number;
  loaded: number;
  /** Codes of the list with no row of its date: `npm run migrate` adds them. */
  missing: string[];
  /** Codes of the list whose row is there and ended before the day: the load does not change them. */
  ended: { code: string; until: string }[];
  /** Codes in force that are not on the list: they are accepted, and any other is checked against them too. */
  others: string[];
}

export async function groupingCodesState(date: string): Promise<GroupingCodesState> {
  const r = await query<{ code: string; in_force: boolean; has_row: boolean; until: string | null }>(
    `SELECT codigo AS code,
            coalesce(bool_or(vigente_hasta IS NULL OR vigente_hasta >= $1::date)
              FILTER (WHERE vigente_desde <= $1::date), false) AS in_force,
            bool_or(vigente_desde = $2::date) AS has_row,
            (max(vigente_hasta) FILTER (WHERE vigente_desde <= $1::date))::text AS until
       FROM sat_codigos_agrupadores
      GROUP BY codigo
      ORDER BY codigo COLLATE "C"`,
    [date, VIGENCIA_C_CODAGRUP]
  );
  const listed = new Set(C_CODAGRUP.map((a) => a.codigo));
  const withRow = new Set(r.rows.filter((row) => row.has_row).map((row) => row.code));
  const inForce = new Set(r.rows.filter((row) => row.in_force).map((row) => row.code));
  return {
    listed: listed.size,
    loaded: [...listed].filter((code) => inForce.has(code)).length,
    missing: [...listed].filter((code) => !inForce.has(code) && !withRow.has(code)),
    ended: r.rows.flatMap((row) =>
      listed.has(row.code) && row.has_row && !row.in_force && row.until !== null ? [{ code: row.code, until: row.until }] : []),
    others: [...inForce].filter((code) => !listed.has(code)),
  };
}

/**
 * The statement that puts ended codes back in force, for a person to run once they
 * know the SAT still lists them: `npm run migrate` cannot, because their row is there.
 * It adds a row from the day after the end, with the name the ended one has, and up to
 * the next row somebody already wrote. No row is changed or deleted, and a second run
 * adds nothing. GREATEST: a row voided with an end before its own start.
 */
export function backInForceSql(codes: string[], date: string): string {
  const list = codes.map((code) => `'${code}'`).join(', ');
  return (
    'INSERT INTO sat_codigos_agrupadores (codigo, nombre, nivel, codigo_padre, naturaleza, vigente_desde, vigente_hasta) ' +
    'SELECT DISTINCT ON (c.codigo) c.codigo, c.nombre, c.nivel, c.codigo_padre, c.naturaleza, ' +
    'GREATEST(c.vigente_desde, c.vigente_hasta) + 1, ' +
    '(SELECT min(n.vigente_desde) - 1 FROM sat_codigos_agrupadores n ' +
    `WHERE n.codigo = c.codigo AND n.vigente_desde > DATE '${date}') ` +
    'FROM sat_codigos_agrupadores c ' +
    `WHERE c.vigente_desde <= DATE '${date}' AND c.vigente_hasta < DATE '${date}' AND c.codigo IN (${list}) ` +
    'ORDER BY c.codigo, GREATEST(c.vigente_desde, c.vigente_hasta) DESC ON CONFLICT DO NOTHING'
  );
}

/** ¿Hay catálogo cargado que cubra esta fecha? Distinto de «el código no está». */
export async function hayCatalogoVigente(fecha: string): Promise<boolean> {
  const r = await query<{ hay: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM sat_codigos_agrupadores
        WHERE vigente_desde <= $1::date
          AND (vigente_hasta IS NULL OR vigente_hasta >= $1::date)
     ) AS hay`,
    [fecha]
  );
  return r.rows[0]?.hay === true;
}

/** El agrupador, si existe con vigencia que cubra la fecha. */
export async function buscarAgrupador(
  codigo: string,
  fecha: string
): Promise<FilaAgrupador | null> {
  const r = await query<FilaAgrupador>(
    `SELECT codigo, nombre, nivel, codigo_padre, naturaleza,
            vigente_desde::text AS vigente_desde,
            vigente_hasta::text AS vigente_hasta
       FROM sat_codigos_agrupadores
      WHERE codigo = $1
        AND vigente_desde <= $2::date
        AND (vigente_hasta IS NULL OR vigente_hasta >= $2::date)
      ORDER BY vigente_desde DESC
      LIMIT 1`,
    [codigo, fecha]
  );
  return r.rows[0] ?? null;
}

export type VeredictoAgrupador = 'valido' | 'fuera_de_catalogo' | 'sin_catalogo';

export interface ResultadoValidacionAgrupador {
  codigo: string;
  veredicto: VeredictoAgrupador;
  /** El nombre oficial cuando el código existe: sirve para confirmar en pantalla. */
  nombre: string | null;
  /** Qué debe hacer el llamador. `sin_catalogo` nunca bloquea. */
  accion: 'aceptar' | 'aceptar_con_aviso' | 'rechazar';
  /** The warning by key, when there is one: the surface renders it in its reader's language (#1373). */
  aviso?: KeyedText;
  /** The code is accepted and is a heading that has subaccounts: which ones (MNE-001-1280). */
  headingNotice?: KeyedText;
}

/** How many subaccounts the notice names: 601 has 84, and a list of 84 is not read. */
const NAMED_SUBACCOUNTS = 12;

/**
 * MNE-001-1280 · RMF 2026 rule 2.8.1.5 fr. I (DOF 28 Dec 2025) asks each
 * account to carry the value of a first-level subaccount of the grouping
 * codes. A code of the level above is on the list, and the XSD takes it, so
 * it is accepted and this says which subaccounts it has.
 *
 * NOTE: read from the list of the tree and not from the table, so that it is
 * said too where no catalogue is loaded. The statement concepts give none:
 * the same fraction says that current assets (100.01) and the like are not
 * first-level subaccounts, so 100 has nothing to propose.
 */
export function headingNotice(code: string): KeyedText | undefined {
  if (SAT_HEADING_GROUPING_CODES.has(code)) return undefined;
  const subaccounts = C_CODAGRUP.filter((row) => rubroDe(row.codigo) === code);
  if (subaccounts.length === 0) return undefined;
  const named = subaccounts.slice(0, NAMED_SUBACCOUNTS);
  return {
    key: 'accounting.grouping_code.heading',
    params: {
      code,
      name: C_CODAGRUP.find((row) => row.codigo === code)?.nombre ?? '',
      subaccounts: named.map((row) => `${row.codigo} ${row.nombre}`).join('; '),
      more: subaccounts.length - named.length,
      last: subaccounts[subaccounts.length - 1].codigo,
    },
  };
}

/**
 * El contexto de una tanda de validaciones: la política y si hay catálogo, que
 * son lo mismo para todas las filas de un import. Resolverlo una vez evita
 * releer la política por cada línea de un CSV de mil cuentas.
 */
export interface ContextoValidacionAgrupador {
  politica: string;
  hayCatalogo: boolean;
  fecha: string;
}

export async function prepararValidacionAgrupador(
  ctx: PolicyContext,
  fecha: string
): Promise<ContextoValidacionAgrupador> {
  const [politica, hayCatalogo] = await Promise.all([
    getPolicy(ctx, 'agrupador_valor_fuera_de_catalogo'),
    hayCatalogoVigente(fecha),
  ]);
  return { politica: politica.value, hayCatalogo, fecha };
}

/**
 * Valida un código agrupador contra el catálogo oficial vigente.
 *
 * LA DECISIÓN QUE HAY QUE ARGUMENTAR — el catálogo VACÍO.
 *
 * Con la tabla sin sembrar hay tres salidas posibles y dos son mentira:
 *   · Aceptar en silencio dice «validado» de algo que nadie miró, y es
 *     exactamente el fallo que F07a vino a arreglar: un instrumento que
 *     contesta que sí porque no sabe contestar que no.
 *   · Rechazar todo obedece la política al pie de la letra y convierte una
 *     base sin sembrar en un sistema que no deja capturar NADA — castiga al
 *     contribuyente por una omisión del despacho, y encima lo hace con el
 *     mensaje equivocado («ese código no existe» cuando el que no existe es
 *     el catálogo).
 *   · Avisar nombrando la causa real es lo único que deja al usuario hacer su
 *     trabajo y saber qué le falta. Es lo que se hace.
 *
 * Por eso `sin_catalogo` NO consulta la política: la política decide qué hacer
 * con un código que el catálogo rechaza, y aquí no hay catálogo que rechace
 * nada. Un ejercicio anterior al que se sembró cae en este mismo caso, y con
 * razón: tampoco tenemos su catálogo.
 */
export async function validarCodigoAgrupador(
  ctxVal: ContextoValidacionAgrupador,
  codigo: string
): Promise<ResultadoValidacionAgrupador> {
  const notice = headingNotice(codigo);
  if (!ctxVal.hayCatalogo) {
    return {
      ...(notice && { headingNotice: notice }),
      codigo,
      veredicto: 'sin_catalogo',
      nombre: null,
      accion: 'aceptar_con_aviso',
      aviso: { key: 'accounting.grouping_code.catalog_not_seeded', params: { date: ctxVal.fecha, code: codigo, since: VIGENCIA_C_CODAGRUP } },
    };
  }

  const fila = await buscarAgrupador(codigo, ctxVal.fecha);
  if (fila) {
    return { codigo, veredicto: 'valido', nombre: fila.nombre, accion: 'aceptar', ...(notice && { headingNotice: notice }) };
  }

  const aviso: KeyedText = {
    key: 'accounting.grouping_code.not_in_catalog',
    params: { code: codigo, date: ctxVal.fecha },
  };
  return {
    codigo,
    veredicto: 'fuera_de_catalogo',
    nombre: null,
    accion: ctxVal.politica === 'avisar' ? 'aceptar_con_aviso' : 'rechazar',
    aviso,
  };
}

/** Valida y revienta si la política dice rechazar. Para el camino de una sola cuenta. */
export async function exigirAgrupadorValido(
  ctxVal: ContextoValidacionAgrupador,
  codigo: string
): Promise<ResultadoValidacionAgrupador> {
  const r = await validarCodigoAgrupador(ctxVal, codigo);
  if (r.accion === 'rechazar') {
    throw new ValidationError(r.aviso ?? { key: 'accounting.grouping_code.invalid', params: { code: codigo } });
  }
  return r;
}
