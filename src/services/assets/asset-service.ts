import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { ConflictError, NotFoundError, ValidationError, type ErrorMessageKey } from '../../utils/errors.js';
import { nextEntityNumber } from '../../utils/sequence.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { getPolicy } from '../policy/policy-service.js';
import { findLegalParameterAt, legalParameterAt } from '../jurisdiction/legal-parameters.js';
import { fiscalStratumOf, type FiscalStratum } from '../jurisdiction/jurisdiction.js';
import { DepreciationMethod } from '../../types/index.js';
import { MACRS_CLASSES, baseDeLaVida, macrsTableOf, type BaseDepreciacion } from './depreciation-math.js';
import { firstCompleteMonth } from './tax-months.js';
import { finerThanMinorUnit, minorUnitDecimals } from '../fx/conversion.js';
import { functionalCurrencyOf } from '../accounting/moneda-origen.js';

// ============================================================
// EL ALTA DE ACTIVO (F06a · 056)
//
// El esquema de activos lleva desde la 003 —tres tablas, treinta y nueve
// columnas, cuatro índices— y NINGÚN escritor: no existe un solo
// `INSERT INTO fixed_assets` en todo `src/`. De ahí se sigue todo lo demás:
// `depreciation_schedules` está vacía, `runMonthlyDepreciation` no tiene qué
// depreciar, y la pantalla donde el usuario decide capitalizar un CFDI tiene
// que confesar que la deducción mensual «no la calcula el sistema».
//
// ESTE ARCHIVO ES EL PRIMER ESCRITOR, y por eso la mitad de su trabajo es
// negativo: decidir qué NO hace.
//
// 1. NO POSTEA. Ver el bloque «LA COMPRA YA ESTÁ EN EL MAYOR» más abajo. Dar
//    de alta el activo es registrar un BIEN, no registrar un HECHO nuevo: el
//    desembolso ya lo contabilizó quien lo capturó, y un asiento aquí sería el
//    mismo gasto contado dos veces. Como el mayor es inmutable (041), ese
//    duplicado no se edita después: se revierte, y quedan dos asientos donde
//    debía haber uno.
//
// 2. NO ELIGE CRITERIO CONTABLE. Dos bifurcaciones de este alta son del
//    despacho y se leen del panel con `getPolicy`, no se codifican aquí:
//    `base_depreciacion` decide cuál de los dos métodos —el contable de la NIF
//    C-6 o el fiscal de la LISR— es el que rige el gasto que llegará al mayor,
//    y `convencion_primer_mes` decide desde qué día arranca la corrida cuando
//    el llamador no lo fija.
//
// 3. NO CONFÍA EN LA FORÁNEA PARA LA FRONTERA. `fixed_assets` tiene cuatro
//    claves foráneas —categoría y tres cuentas— y NINGUNA de ellas acota por
//    entidad: `accounts(id)` acepta la cuenta de cualquier catálogo del
//    sistema. Un alta con la categoría de otra entidad deja un activo cuya
//    depreciación va a postear, mes tras mes, contra el mayor ajeno. Por eso
//    las cuatro se comprueban con el `entity_id` DENTRO del SQL, y no leyendo
//    primero para comparar después.
//
// 4. NO RECORTA A DOS DECIMALES. Las columnas de dinero son DECIMAL(19,4) y
//    el costo entra y sale como cadena por decimal.js. Un activo de 33,333.33
//    a 36 meses reparte 925.9258 al mes: redondear el costo a dos decimales al
//    darlo de alta mueve el error a cada uno de los 36 renglones.
// ============================================================

// ── LAS CATEGORÍAS, Y POR QUÉ TIENEN QUE EXISTIR ANTES QUE NADA ─────────
//
// `fixed_assets.category_id` es NOT NULL contra `asset_categories` (003:151) y
// esa tabla no la puebla nadie: sin categorías no se puede dar de alta ni un
// activo. Está en la lista RECLAMADAS de `src/plan/criterios.ts` con dueño
// escrito —«F06/DEP-2: el alta de activo la necesita»—, así que darle escritor
// es cumplir la promesa, no inventar alcance.
//
// THE LISR RATES ARE MAXIMUMS, not useful lives. Art. 34 speaks of «por
// cientos máximos autorizados»: a taxpayer may deduct slower, never faster.
// Each class stores that maximum with its legal basis (088, read from
// `legal_parameters`) and, apart from it, a default BOOK life in months: the
// ceiling of 1200 / rate, because a longer life always deducts under the
// maximum. 30 % is exactly 40 months; 35 % is 34.29 and becomes 35. The two
// numbers are stored separately on purpose: which one reaches the ledger is
// `base_depreciacion`, and the tax run reads the rate, not this life.
//
// EL MÉTODO ES LÍNEA RECTA EN LAS SEIS. No es una preferencia: el artículo 31
// deduce las inversiones aplicando el por ciento sobre el MONTO ORIGINAL de la
// inversión, que es línea recta. Saldos decrecientes y MACRS viven en el CHECK
// del esquema porque el esquema es multipaís; en una deducción mexicana no
// tienen dónde apoyarse.
//
// LO QUE ESTE CATÁLOGO NO INTENTA: el artículo 35 fija la tasa de maquinaria
// POR ACTIVIDAD del contribuyente —hay fracciones para minería, restaurantes,
// construcción, transporte aéreo y una docena más— y esta siembra no puede
// saber a cuál pertenece la entidad. Se siembra la fracción residual, que es
// la única aplicable sin conocer el giro. The administrator gives a class the
// fraction of its own activity, or of any other good of art. 34, with
// `asset category create --lisr-rate` (MNE-001-1231, lisr-max-rates.ts).

interface EspecieDeActivo {
  /** Nombre de la categoría. Es la clave de idempotencia de la siembra. */
  nombre: string;
  /** Key in `legal_parameters` holding the maximum annual rate (088). The
   *  rate itself is law with a date, not a constant of this file. */
  maxRateKey: string;
  /** De dónde sale la tasa, para que se pueda cotejar contra la ley. */
  fundamento: string;
  /** Default BOOK life in months: the ceiling of 1200 / rate. It is only the
   *  class default the firm can change; the tax schedule reads the rate. */
  bookLifeMonths: number;
  /** Cuenta de activo del catálogo base. */
  codigoCuentaActivo: string;
}

/** Cuenta donde se acumula la depreciación (contra-activo) en el catálogo base. */
const CODIGO_DEPRECIACION_ACUMULADA = '1290';
/** Cuenta del gasto por depreciación en el catálogo base. */
const CODIGO_GASTO_DEPRECIACION = '6140';

export const CATALOGO_LISR: readonly EspecieDeActivo[] = [
  {
    nombre: 'Edificios y Construcciones',
    maxRateKey: 'income_tax.depreciation_max_rate.buildings',
    fundamento: 'LISR art. 34, fr. I, inciso b) — construcciones, los demás casos',
    bookLifeMonths: 240,
    codigoCuentaActivo: '1240',
  },
  {
    nombre: 'Mobiliario y Equipo de Oficina',
    maxRateKey: 'income_tax.depreciation_max_rate.office_furniture',
    fundamento: 'LISR art. 34, fr. III',
    bookLifeMonths: 120,
    codigoCuentaActivo: '1210',
  },
  {
    nombre: 'Equipo de Cómputo',
    maxRateKey: 'income_tax.depreciation_max_rate.computers',
    fundamento:
      'LISR art. 34, fr. VII — computadoras de escritorio y portátiles, servidores, ' +
      'impresoras, lectores ópticos, digitalizadores y concentradores de red',
    bookLifeMonths: 40,
    codigoCuentaActivo: '1220',
  },
  {
    nombre: 'Equipo de Transporte',
    maxRateKey: 'income_tax.depreciation_max_rate.vehicles',
    fundamento:
      'LISR art. 34, fr. VI — automóviles, autobuses, camiones de carga, ' +
      'tractocamiones, montacargas y remolques',
    bookLifeMonths: 48,
    codigoCuentaActivo: '1230',
  },
  {
    nombre: 'Maquinaria y Equipo',
    maxRateKey: 'income_tax.depreciation_max_rate.machinery_other',
    fundamento: 'LISR art. 35, fr. XIV — otras actividades no especificadas',
    bookLifeMonths: 120,
    codigoCuentaActivo: '1260',
  },
  {
    nombre: 'Herramientas, Dados, Troqueles, Moldes y Matrices',
    maxRateKey: 'income_tax.depreciation_max_rate.dies_and_tools',
    fundamento: 'LISR art. 34, fr. VIII',
    // 1200 / 35 = 34.29 months; 35 is the whole-month ceiling (LISR art. 31
    // counts whole months), which deducts just under the maximum.
    bookLifeMonths: 35,
    codigoCuentaActivo: '1270',
  },
];

// ── MNE-001-990 (#124) · THE CLASSES OF A UNITED STATES ENTITY ──────────
//
// LISR arts. 34/35 are Mexican law. A United States entity depreciates its
// book on the useful life (ASC 360-10-35) and its tax return by MACRS class
// (IRS Pub. 946). These are the rows of Table B-1 of Pub. 946 (2025),
// «Specific depreciable assets used in all business activities», whose GDS
// recovery period does not depend on the activity (read 2026-12-01 at
// https://www.irs.gov/pub/irs-pdf/p946.pdf; quoted in us-tax.md).
//
// The class stores no maximum rate (MACRS has none) and its legal basis is
// the table row. Its default BOOK life is the GDS period, by the acceptance
// of MNE-001-990: an estimate the firm changes per asset, not a panel key.
// `asset_categories` has no MACRS column (no migration here), so the class
// travels in the basis and the life; `asset create --macrs-class` still
// writes it on the asset (MNE-001-989).
//
// NOT SEEDED: machinery and tools (their class depends on the activity,
// Table B-2), buildings (39-year, mid-month convention: MNE-001-336) and
// land improvements (no account in the base chart). The firm adds those.
interface UsAssetClass {
  name: string;
  /** Asset class of Table B-1. */
  assetClass: string;
  /** GDS recovery period in years: the MACRS class and the default book life. */
  gdsYears: number;
  /** Asset account of the base chart. */
  accountCode: string;
}

export const US_ASSET_CLASSES: readonly UsAssetClass[] = [
  { name: 'Office Furniture, Fixtures, and Equipment', assetClass: '00.11', gdsYears: 7, accountCode: '1210' },
  { name: 'Information Systems (computers and peripheral equipment)', assetClass: '00.12', gdsYears: 5, accountCode: '1220' },
  { name: 'Data Handling Equipment, except Computers', assetClass: '00.13', gdsYears: 5, accountCode: '1210' },
  { name: 'Automobiles and Taxis', assetClass: '00.22', gdsYears: 5, accountCode: '1230' },
  { name: 'Light General Purpose Trucks', assetClass: '00.241', gdsYears: 5, accountCode: '1230' },
  { name: 'Heavy General Purpose Trucks', assetClass: '00.242', gdsYears: 5, accountCode: '1230' },
];

/** One row to insert, whatever the law it comes from. */
interface ClassToSeed {
  name: string;
  lifeMonths: number;
  maxRate: string | null;
  basis: string;
  accountCode: string;
  /** What the result says was created. */
  label: string;
}

export interface ResultadoSiembraCategorias {
  /** The law the classes come from (MNE-001-990). */
  law: 'LISR' | 'MACRS';
  creadas: string[];
  yaExistian: string[];
  /** Sembradas sin cuenta de activo: el catálogo de la entidad no la trae. */
  sinCuentaDeActivo: string[];
  /** Códigos que la depreciación va a necesitar y no están en el catálogo. */
  cuentasFaltantes: string[];
}

/** The entity's fiscal stratum and declared country, by primary key. `asset category create` asks it too. */
export async function stratumOfEntity(
  client: pg.PoolClient,
  entityId: string
): Promise<{ stratum: FiscalStratum; country: string | null }> {
  const { rows } = await client.query<{ incorporation_country: string | null; accounting_standard: string | null }>(
    'SELECT incorporation_country, accounting_standard FROM legal_entities WHERE id = $1',
    [entityId]
  );
  const row = rows[0];
  if (!row) throw new NotFoundError('Entity', entityId);
  return { stratum: fiscalStratumOf(row), country: row.incorporation_country?.trim() ?? null };
}

/** A LISR class: its maximum rate in force on `asOf`, from `legal_parameters` (088). */
async function lisrClassRow(e: EspecieDeActivo, asOf: string, client: pg.PoolClient): Promise<ClassToSeed> {
  const maxRate = await legalParameterAt('MX', e.maxRateKey, asOf, client);
  const percent = new Decimal(maxRate.value).times(100).toString();
  return {
    name: e.nombre,
    lifeMonths: e.bookLifeMonths,
    maxRate: maxRate.value,
    basis: e.fundamento,
    accountCode: e.codigoCuentaActivo,
    label: `${e.nombre} (${percent}% — ${e.fundamento})`,
  };
}

/** A Table B-1 class: no maximum rate, the GDS period as its book life. */
function usClassRow(c: UsAssetClass): ClassToSeed {
  const macrs = `${c.gdsYears}-year`;
  return {
    name: c.name,
    lifeMonths: c.gdsYears * 12,
    maxRate: null,
    basis: `IRS Pub. 946 (2025), Table B-1, asset class ${c.assetClass}: GDS recovery period ${c.gdsYears} years (MACRS ${macrs} property)`,
    accountCode: c.accountCode,
    label: `${c.name} (MACRS ${macrs} — IRS Pub. 946, Table B-1, asset class ${c.assetClass})`,
  };
}

/**
 * Siembra las categorías de activo de la entidad.
 *
 * Idempotente con la misma forma que `seedAccountRoles`: lee lo que ya hay,
 * crea SÓLO lo que falta y no pisa nunca una elección manual. Aquí la clave de
 * idempotencia es el nombre y no un código, porque `asset_categories` no tiene
 * más identificador natural (003 no le puso UNIQUE): una categoría renombrada
 * a mano se vuelve a sembrar con el nombre original, y eso es preferible a que
 * una segunda corrida sobrescriba la vida útil que el despacho ajustó.
 *
 * The maximum rates are read from `legal_parameters` in force on `fecha`
 * (088); a missing one fails the whole seeding rather than inventing a rate.
 * Which classes follow the entity's law (MNE-001-990): LISR for Mexican
 * books, Table B-1 for a United States entity, a refusal by key for any other.
 */
export async function sembrarCategoriasDeActivo(
  entityId: string,
  /** Corre dentro de la transacción del llamador: el alta de entidad siembra
   *  catálogo, roles y categorías en un solo acto. `stratum`: the caller that
   *  already read the entity says it, and saves the read. */
  opts?: { client?: pg.PoolClient; asOf?: string; stratum?: FiscalStratum }
): Promise<ResultadoSiembraCategorias> {
  // NOTE: the UTC day is fine here: the rates in force changed last in 2014.
  const asOf = opts?.asOf ?? new Date().toISOString().slice(0, 10);
  const correr = async (client: pg.PoolClient): Promise<ResultadoSiembraCategorias> => {
    // MNE-001-990: the classes of the entity's own law, or none. A class of
    // another country's law is never invented for an entity of neither.
    const { stratum, country } = opts?.stratum
      ? { stratum: opts.stratum, country: null }
      : await stratumOfEntity(client, entityId);
    if (stratum === 'neutral') {
      throw new ValidationError(
        { key: 'error.VALIDATION_ERROR.asset.category_seed_no_law', params: { country: country ?? '' } },
        'entity'
      );
    }
    const law = stratum === 'US' ? 'MACRS' : 'LISR';
    const existentes = await client.query<{ name: string }>(
      'SELECT name FROM asset_categories WHERE entity_id = $1',
      [entityId]
    );
    const yaHay = new Set(existentes.rows.map((r) => r.name));
    const classes: readonly { name: string; there: boolean; accountCode: string; row: () => Promise<ClassToSeed> }[] =
      law === 'MACRS'
        ? US_ASSET_CLASSES.map((c) => ({
            name: c.name, there: yaHay.has(c.name), accountCode: c.accountCode, row: () => Promise.resolve(usClassRow(c)),
          }))
        : CATALOGO_LISR.map((e) => ({
            name: e.nombre, there: yaHay.has(e.nombre), accountCode: e.codigoCuentaActivo, row: () => lisrClassRow(e, asOf, client),
          }));

    // Las cuentas se resuelven POR CÓDIGO y acotadas por entidad en el mismo
    // SELECT. Los encabezados se excluyen aquí y no después: el CHECK de la
    // 001 les prohíbe movimientos manuales, así que una categoría que apunte a
    // uno produce un activo que no se puede depreciar nunca.
    const codigos = [
      ...new Set([...classes.map((c) => c.accountCode), CODIGO_DEPRECIACION_ACUMULADA, CODIGO_GASTO_DEPRECIACION]),
    ];
    const cuentas = await client.query<{ code: string; id: string }>(
      `SELECT code, id FROM accounts
        WHERE entity_id = $1 AND is_header = false AND code = ANY($2::text[])`,
      [entityId, codigos]
    );
    const idPorCodigo = new Map(cuentas.rows.map((r) => [r.code, r.id]));

    const creadas: string[] = [];
    const yaExistian: string[] = [];
    const sinCuentaDeActivo: string[] = [];

    for (const assetClass of classes) {
      if (assetClass.there) {
        yaExistian.push(assetClass.name);
        continue;
      }
      const row = await assetClass.row();
      const cuentaActivo = idPorCodigo.get(row.accountCode) ?? null;
      if (cuentaActivo === null) sinCuentaDeActivo.push(row.name);

      await client.query(
        // Las tres columnas de cuenta de `asset_categories` tienen nombres que
        // no dicen cuál es cuál. El orden de `fixed_assets` las desambigua
        // —asset, accumulated, expense— y es el que se sigue:
        // default_depreciation_account_id es la ACUMULADA (contra-activo 1290)
        // y default_expense_account_id es el GASTO (6140).
        `INSERT INTO asset_categories (
           entity_id, name, default_useful_life_years, default_useful_life_months,
           default_depreciation_method, max_tax_rate, legal_basis,
           default_asset_account_id, default_depreciation_account_id, default_expense_account_id
         ) VALUES ($1, $2, $3, $4, 'straight_line', $5, $6, $7, $8, $9)`,
        [
          entityId,
          row.name,
          Math.ceil(row.lifeMonths / 12),
          row.lifeMonths,
          row.maxRate,
          row.basis,
          cuentaActivo,
          idPorCodigo.get(CODIGO_DEPRECIACION_ACUMULADA) ?? null,
          idPorCodigo.get(CODIGO_GASTO_DEPRECIACION) ?? null,
        ]
      );
      creadas.push(row.label);
    }

    const cuentasFaltantes = [CODIGO_DEPRECIACION_ACUMULADA, CODIGO_GASTO_DEPRECIACION].filter(
      (c) => !idPorCodigo.has(c)
    );

    return { law, creadas, yaExistian, sinCuentaDeActivo, cuentasFaltantes };
  };

  return opts?.client ? correr(opts.client) : withTransaction(correr);
}

// ── LA COMPRA YA ESTÁ EN EL MAYOR ───────────────────────────────────────
//
// Un activo llega por dos caminos y en LOS DOS el desembolso ya se contabilizó
// antes de que exista la ficha del activo:
//
//   · DESDE UN CFDI. Cuando el usuario contesta `gasto_vs_activo` con
//     `activo_fijo`, `cfdi-posting-plan.ts` arma el asiento con el rol
//     `activo_fijo`, que `ROLE_MAP` manda a la 1210. El importe YA ESTÁ en la
//     cuenta de activo fijo; lo que falta es la ficha y la corrida, no el
//     cargo. La etiqueta de esa opción lo dice literalmente: «capitalized;
//     depreciation NOT computed by the system yet».
//   · DESDE UNA FACTURA DE PROVEEDOR capturada a mano, cuyo renglón se mapeó a
//     una cuenta de activo fijo. Mismo resultado por otra puerta.
//
// Queda un tercer caso, y es el que obliga a preguntar en vez de suponer: el
// activo que NO está en libros —una aportación en especie, un saldo inicial de
// migración, un bien comprado antes de que la entidad usara el sistema—.
//
// POR ESO `contabilizacion` ES OBLIGATORIA Y NO TIENE VALOR POR OMISIÓN. Un
// defecto silencioso aquí se paga dos veces: si el defecto fuera «ya está
// contabilizado», el activo aportado nunca entraría al balance; si fuera «no
// está», cada CFDI capitalizado generaría el cargo por segunda vez. Con el
// mayor inmutable (041) el segundo no se corrige editando: se revierte.
//
// Y AUN CUANDO LA RESPUESTA ES `sin_contabilizar`, ESTE MÓDULO NO POSTEA. El
// cargo se sabe —la cuenta de activo—, pero el ABONO no: puede ser el banco,
// una cuenta por pagar, o capital social si fue aportación. Eso no lo puede
// deducir el alta, y adivinarlo es exactamente lo que la casa prohíbe. Se
// devuelve un aviso que nombra el cargo y deja el abono a quien sabe cómo se
// pagó, y la ficha queda marcada para que el pendiente sea visible.

export type ContabilizacionDelAlta = 'ya_contabilizado' | 'sin_contabilizar';

export interface DatosDeAlta {
  asset_name: string;
  category_id: string;
  /** 'YYYY-MM-DD'. Cadena y no Date: `new Date('2026-03-01')` es medianoche
   *  UTC y al oeste de Greenwich retrocede un día. */
  acquisition_date: string;
  /** Decimal como cadena. Nunca number: la columna guarda cuatro decimales. */
  acquisition_cost: string;
  /** Dónde está ya el costo. Sin valor por omisión a propósito. */
  contabilizacion: ContabilizacionDelAlta;
  asset_number?: string;
  description?: string | null;
  salvage_value?: string;
  useful_life_years?: number;
  useful_life_months?: number;
  /** Annual TAX rate as a fraction ('0.2500'); defaults to the class maximum
   *  and can never exceed it (LISR art. 34 rates are maximums). */
  tax_rate?: string;
  depreciation_start_date?: string;
  book_depreciation_method?: DepreciationMethod;
  tax_depreciation_method?: DepreciationMethod;
  /** MNE-001-989 · The MACRS recovery class ('7-year'); required when either method is MACRS. */
  macrs_class?: string;
  /** MNE-001-916 · An automobile under LISR art. 36 fr. II, by propulsion; absent: no cap. */
  automobile?: AutomobileKind;
  asset_account_id?: string;
  accumulated_depreciation_account_id?: string;
  depreciation_expense_account_id?: string;
  vendor_id?: string | null;
  serial_number?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  location?: string | null;
  notes?: string | null;
  /** El asiento donde ya está el costo, cuando se conoce. */
  asiento_de_origen_id?: string | null;
  /** MNE-001-886 · Depreciation the asset already carries in the opening
   *  balance when it enters this system; recorded, never posted. */
  opening_accumulated_depreciation?: string;
}

export interface ResultadoDeAlta {
  id: string;
  asset_number: string;
  asset_name: string;
  acquisition_cost: string;
  /** MNE-001-886 · '0.0000' unless the asset entered with months depreciated elsewhere. */
  opening_accumulated_depreciation: string;
  current_book_value: string;
  /** Null on land (MNE-001-887, 401). */
  useful_life_years: number | null;
  useful_life_months: number | null;
  non_depreciable: boolean;
  depreciation_method: DepreciationMethod;
  /** MNE-001-989 · Null unless a method is MACRS. */
  macrs_class: string | null;
  tax_rate: string | null;
  /** MNE-001-916 · The investment the tax schedule deducts, when the law caps it; null: the cost. */
  tax_base: string | null;
  /** Where the books start. */
  depreciation_start_date: string;
  /** MNE-001-1354 · The first month the Mexican tax schedule deducts; null off LISR and on land. */
  tax_start_date: string | null;
  /** Qué decidió el panel, para que la respuesta lo pueda decir. */
  politicas: { base_depreciacion: string; convencion_primer_mes: string };
  /** What the registration left to say, each a key the surface renders in the reader's language. */
  avisos: ErrorMessageKey[];
}

const FECHA_ISO = /^\d{4}-\d{2}-\d{2}$/;

/** Fecha en 'YYYY-MM-DD' o error que nombra el campo. */
export function exigirFecha(valor: string, campo: string): string {
  const texto = valor.trim();
  if (!FECHA_ISO.test(texto)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.date_format', params: { field: campo, value: valor } }, campo);
  }
  return texto;
}

/**
 * Los años y los meses de vida útil, coherentes entre sí.
 *
 * Las dos columnas son NOT NULL y el esquema no las relaciona, así que nada
 * impide guardar 5 años y 12 meses: el motor lee los MESES y el reporte fiscal
 * lee los AÑOS, y el activo se depreciaría en un año diciendo que dura cinco.
 *
 * La regla es que los años sean el TECHO de los meses entre doce, y no la
 * igualdad `meses = años * 12`, porque las tasas de la LISR no dan años
 * enteros: el 30 % del equipo de cómputo son 40 meses, y una regla de igualdad
 * obligaría a redondear a 48 y a perder cuatro meses de deducción.
 */
export function vidaUtilCoherente(
  anios: number | undefined,
  meses: number | undefined,
  porOmisionAnios: number | null
): { anios: number; meses: number } {
  const entero = (n: number, campo: string): number => {
    if (!Number.isInteger(n) || n <= 0) {
      throw new ValidationError(
        { key: 'error.VALIDATION_ERROR.asset.life_not_positive_integer', params: { field: campo, value: String(n) } },
        campo
      );
    }
    return n;
  };

  if (anios === undefined && meses === undefined) {
    if (porOmisionAnios === null) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.life_missing' }, 'useful_life_years');
    }
    const a = entero(porOmisionAnios, 'useful_life_years');
    return { anios: a, meses: a * 12 };
  }
  if (meses === undefined) {
    const a = entero(anios as number, 'useful_life_years');
    return { anios: a, meses: a * 12 };
  }
  const m = entero(meses, 'useful_life_months');
  const derivados = Math.ceil(m / 12);
  if (anios === undefined) return { anios: derivados, meses: m };

  const a = entero(anios, 'useful_life_years');
  if (a !== derivados) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.asset.life_years_months_mismatch', params: { months: m, derived: derivados, years: a } },
      'useful_life_years'
    );
  }
  return { anios: a, meses: m };
}

/**
 * Costo y valor de salvamento, ya validados y con los cuatro decimales de la
 * columna.
 *
 * El CHECK del esquema es ESTRICTO (`acquisition_cost > salvage_value`), no
 * `>=`: un activo cuyo salvamento iguala el costo tiene base depreciable cero
 * y no es un activo depreciable, es una ficha que nunca va a producir un
 * renglón. Se rechaza aquí con el motivo, en vez de dejar que reviente el
 * CHECK con un mensaje de Postgres.
 */
export function montosDelAlta(
  costo: string,
  salvamento: string | undefined
): { costo: string; salvamento: string } {
  const leer = (valor: string, campo: string): Decimal => {
    let d: Decimal;
    try {
      d = new Decimal(valor);
    } catch {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.amount_not_a_number', params: { field: campo, value: valor } }, campo);
    }
    if (!d.isFinite()) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.amount_not_finite', params: { field: campo, value: valor } }, campo);
    }
    return d;
  };

  const c = leer(costo, 'acquisition_cost');
  if (c.lessThanOrEqualTo(0)) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.asset.cost_not_positive', params: { cost: c.toFixed(4) } },
      'acquisition_cost'
    );
  }
  const s = salvamento === undefined ? new Decimal(0) : leer(salvamento, 'salvage_value');
  if (s.isNegative()) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.asset.salvage_negative', params: { salvage: s.toFixed(4) } },
      'salvage_value'
    );
  }
  if (s.greaterThanOrEqualTo(c)) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.asset.salvage_reaches_cost', params: { salvage: s.toFixed(4), cost: c.toFixed(4) } },
      'salvage_value'
    );
  }
  return { costo: c.toFixed(4), salvamento: s.toFixed(4) };
}

/**
 * MNE-001-886 · The base the governing schedule spreads over the life, from
 * the same rule the run applies (`baseDeLaVida`): cost less salvage on the
 * useful life (NIF C-6), the whole cost when the tax basis applies its
 * rate, and on MACRS. An asset with no live row yet, so the base it would start on.
 */
export function depreciableBaseOf(a: {
  cost: string;
  salvage: string;
  lifeMonths: number;
  method: DepreciationMethod;
  base: BaseDepreciacion;
  taxRate: string | null;
  /** MNE-001-916 · A car's capped investment: the tax schedule spreads no more than this. */
  taxBase?: string | null;
}): string {
  return baseDeLaVida({
    acquisition_cost: a.cost,
    salvage_value: a.salvage,
    useful_life_months: a.lifeMonths,
    depreciation_start_date: new Date(0),
    method: a.method,
    annual_rate: a.base === 'tasa_lisr' && a.taxRate ? a.taxRate : undefined,
    investment_base: a.base === 'tasa_lisr' ? 'original_investment' : 'cost_less_salvage',
    ...(a.base === 'tasa_lisr' && a.taxBase ? { deductible_investment: a.taxBase } : {}),
  });
}

/**
 * MNE-001-886 · THE OPENING ACCUMULATED DEPRECIATION, validated: what the
 * opening trial balance of an asset bought before this system carries in its
 * accumulated depreciation account. Never negative, and never more than the
 * base its schedule spreads (`depreciableBaseOf`): more would leave a book
 * value under the salvage value, which no month of the life can post.
 */
export function openingAccumulated(typed: string | undefined, base: string): string {
  if (typed === undefined) return new Decimal(0).toFixed(4);
  let opening: Decimal;
  try {
    opening = new Decimal(typed.trim());
  } catch {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.asset.amount_not_a_number', params: { field: 'opening_accumulated_depreciation', value: typed } },
      'opening_accumulated_depreciation'
    );
  }
  if (opening.isNegative()) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.asset.opening_accumulated_negative', params: { opening: opening.toFixed(2) } },
      'opening_accumulated_depreciation'
    );
  }
  if (opening.greaterThan(base)) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.asset.opening_accumulated_exceeds_base', params: { opening: opening.toFixed(2), base: new Decimal(base).toFixed(2) } },
      'opening_accumulated_depreciation'
    );
  }
  return opening.toFixed(4);
}

/**
 * Desde qué día corre la depreciación cuando el llamador no lo fija.
 *
 * Bajo `mes_completo` el arranque se normaliza al día 1 del mes de
 * adquisición: eso es literalmente lo que significa la convención, y deja al motor un calendario de meses enteros sin
 * un caso especial para el primero. Bajo `proporcional_dias` el arranque es el
 * día de la compra, que es lo que el motor necesita para prorratear.
 * It is the start of the BOOKS; the tax schedule's is `taxScheduleStart`.
 */
export function inicioDeDepreciacion(adquisicion: string, convencion: string): string {
  return convencion === 'proporcional_dias' ? adquisicion : `${adquisicion.slice(0, 7)}-01`;
}

/**
 * MNE-001-1354 · Where the tax schedule starts: on the first month used whole
 * (LISR art. 31), on Mexican books only. Null elsewhere, and for MACRS, whose
 * first year is its own half-year convention: that schedule follows the book start.
 */
export async function taxScheduleStart(
  client: pg.PoolClient,
  entityId: string,
  method: DepreciationMethod | null,
  acquired: string,
  started: string
): Promise<string | null> {
  if (method === DepreciationMethod.MACRS || (await stratumOfEntity(client, entityId)).stratum !== 'MX') return null;
  return firstCompleteMonth(acquired, started);
}

/**
 * The asset's annual tax rate: the one asked for, or the class maximum.
 *
 * Above the maximum is refused, never clipped: a clipped rate would be a
 * different asset than the one the operator described.
 */
export function assetTaxRate(
  requested: string | undefined,
  classMax: string | null,
  className: string
): string | null {
  if (requested === undefined) return classMax === null ? null : new Decimal(classMax).toFixed(4);
  let rate: Decimal;
  try {
    rate = new Decimal(requested);
  } catch {
    throw new ValidationError(`The tax rate is not a number: "${requested}".`, 'tax_rate');
  }
  const ceiling = classMax === null ? new Decimal(1) : new Decimal(classMax);
  if (!rate.isFinite() || rate.lessThanOrEqualTo(0) || rate.greaterThan(ceiling)) {
    throw new ValidationError(
      `The tax rate ${requested} is outside (0, ${ceiling.toFixed(4)}]: "${className}" may deduct ` +
        'at its LISR maximum or slower, never faster.',
      'tax_rate'
    );
  }
  return rate.toFixed(4);
}

interface FilaCategoria {
  id: string;
  name: string;
  is_active: boolean;
  default_useful_life_years: number | null;
  default_useful_life_months: number | null;
  max_tax_rate: string | null;
  /** MNE-001-887 · A United States class's MACRS class (392), taken by an asset on MACRS that types none. */
  default_macrs_class: string | null;
  /** MNE-001-887 · Land (401): its assets have no life and no run. */
  non_depreciable: boolean;
  default_depreciation_method: DepreciationMethod | null;
  default_asset_account_id: string | null;
  default_depreciation_account_id: string | null;
  default_expense_account_id: string | null;
}

interface FilaActivo {
  id: string;
  asset_number: string;
}

/**
 * MNE-001-881 (#1069) · UNITS OF PRODUCTION IS REFUSED AT REGISTRATION, on
 * either book, whether typed or inherited from the class. Nothing captures
 * the period's production yet, so the monthly run could never compute a row
 * for such an asset. A declared limit of this release, not a criterion: it
 * goes away with the capture.
 */
export function refuseUnitsOfProduction(book?: DepreciationMethod, tax?: DepreciationMethod): void {
  const units = DepreciationMethod.UNITS_OF_PRODUCTION;
  const side = book === units ? 'book' : tax === units ? 'tax' : null;
  if (side === null) return;
  throw new ValidationError(
    { key: 'error.VALIDATION_ERROR.asset.units_of_production_unsupported', params: { book: side } },
    `${side}_depreciation_method`
  );
}

/**
 * MNE-001-887 · An asset of land (401) takes no life, rate, method or MACRS
 * class: each typed one is named in a refusal by key. `asset edit` asks it
 * too, with the asset's number as the name.
 */
export function refuseLifeOnLand(
  name: string,
  typed: Pick<DatosDeAlta, 'useful_life_years' | 'useful_life_months' | 'tax_rate' | 'book_depreciation_method' | 'tax_depreciation_method' | 'macrs_class' | 'automobile' | 'opening_accumulated_depreciation'>
): void {
  const fields = (
    ['useful_life_years', 'useful_life_months', 'tax_rate', 'book_depreciation_method', 'tax_depreciation_method', 'macrs_class', 'automobile', 'opening_accumulated_depreciation'] as const
  ).filter((field) => typed[field] !== undefined);
  if (fields.length === 0) return;
  throw new ValidationError(
    { key: 'error.VALIDATION_ERROR.asset.non_depreciable_with_life', params: { name, fields: fields.join(', ') } },
    fields[0]
  );
}

/**
 * MNE-001-989 · THE MACRS CLASS IS WRITTEN ON THE ASSET, never assumed.
 *
 * Either method MACRS needs a class of Table A-1 (IRS Pub. 946): typed, or
 * the one the asset already has (`asset edit`); with none it is refused by
 * key, naming the classes. A class typed for an asset with no MACRS method is
 * refused too: it would sit on the card meaning nothing. Registration and
 * `asset edit` both ask here.
 */
export function macrsClassOf(
  book: DepreciationMethod | null | undefined,
  tax: DepreciationMethod | null | undefined,
  typed: string | undefined,
  current: string | null = null
): string | null {
  const usesMacrs = book === DepreciationMethod.MACRS || tax === DepreciationMethod.MACRS;
  if (typed === undefined) {
    if (usesMacrs) macrsTableOf(current);
    return current;
  }
  const written = typed.trim();
  macrsTableOf(written);
  if (!usesMacrs) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.asset.macrs_class_without_macrs', params: { value: written, classes: MACRS_CLASSES.join(', ') } },
      'macrs_class'
    );
  }
  return written;
}

/**
 * A TYPED start of depreciation never precedes the acquisition. The derived
 * one may (20 March becomes 1 March under the full-month convention): that is
 * the convention, not an error. Registration and `asset edit` both ask here.
 */
export function startNotBeforeAcquisition(start: string, acquired: string): void {
  if (start < acquired) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.asset.start_before_acquisition', params: { start, acquired } },
      'depreciation_start_date'
    );
  }
}

/**
 * The accounts of an asset, scoped by entity IN THE SQL and in one trip: the
 * foreign key to `accounts(id)` does not look at the chart, so without this
 * an asset could depreciate against another entity's ledger every month.
 * Header accounts are excluded by the same SELECT: the CHECK of 001 forbids
 * them postings. Registration and `asset edit` both ask here.
 */
export async function accountsOfThisEntity(
  client: pg.PoolClient,
  entityId: string,
  accounts: Record<string, string>
): Promise<void> {
  const found = await client.query<{ id: string }>(
    `SELECT id FROM accounts
      WHERE entity_id = $1 AND is_header = false AND id = ANY($2::uuid[])`,
    [entityId, [...new Set(Object.values(accounts))]]
  );
  const valid = new Set(found.rows.map((r) => r.id));
  const rejected = Object.keys(accounts).filter((field) => !valid.has(accounts[field]));
  if (rejected.length > 0) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.asset.accounts_rejected', params: { fields: rejected.join(', ') } },
      rejected[0]
    );
  }
}

/**
 * MNE-001-1043 · Since MNE-001-862 part 2c the depreciation posts in the minor
 * unit of the books' currency, so a cost or a salvage value finer than that
 * leaves a fraction no month can post. Refused by key, naming the field and the
 * amount, as the customer and vendor doors of parts 2e and 2d do; never cut.
 * Here and not in `montosDelAlta`: `asset edit` shares that one and re-reads
 * the stored cost of an asset registered at four decimals, so it calls this
 * with the amounts typed only (MNE-001-1179); an absent amount is not measured.
 * MNE-001-886 · The opening accumulated depreciation is one more entry: the
 * last month closes against it, and a fraction would be left on the card.
 */
export async function assertAtMinorUnit(
  client: pg.PoolClient,
  entityId: string,
  amounts: Partial<Record<'acquisition_cost' | 'salvage_value' | 'opening_accumulated_depreciation', string | undefined>>
): Promise<void> {
  const currency = (await functionalCurrencyOf(client, entityId)).trim();
  for (const [field, amount] of Object.entries(amounts)) {
    const finer = finerThanMinorUnit(currency, [amount]);
    if (finer !== undefined) {
      throw new ValidationError(
        {
          key: 'error.VALIDATION_ERROR.asset.amount_minor_unit',
          params: { field, amount: new Decimal(finer).toFixed(), currency, decimals: minorUnitDecimals(currency) },
        },
        field
      );
    }
  }
}

// ── MNE-001-916 · LISR ART. 36 FR. II: THE CAP ON THE INVESTMENT IN CARS ──
//
// The investment in a car is deductible up to 175,000.00, and up to
// 250,000.00 for a car propelled by rechargeable batteries or an electric one
// that also has a combustion or hydrogen engine (official texts and their
// dates in migration 396). The asset stores the investment the tax schedule
// deducts (the cost, at most the cap in force on the acquisition date) and
// the `legal_parameters` row it was measured against. The book schedule
// never reads it.
//
// It is a FACT about the asset, typed at registration, not a panel key: a
// truck of the same class (art. 34 fr. VI) has no cap, and nothing in the
// register tells a car from a truck. The exception of the second paragraph
// (a car-rental business, using the car only for it) is not typing the flag.

export const AUTOMOBILE_KINDS = ['combustion', 'electric', 'hybrid'] as const;
export type AutomobileKind = (typeof AUTOMOBILE_KINDS)[number];

/** The deductible investment of a car, and the cap row it came from. */
export interface AutomobileTaxBase {
  base: string;
  parameterId: string;
}

/**
 * The tax base of an automobile acquired on `acquired` for `cost`. Refused by
 * key for an unknown kind and outside Mexican books (the cap is Mexican law).
 * Registration and `asset edit` both ask here.
 */
export async function automobileTaxBase(
  client: pg.PoolClient,
  entityId: string,
  kind: string,
  acquired: string,
  cost: string
): Promise<AutomobileTaxBase> {
  if (!(AUTOMOBILE_KINDS as readonly string[]).includes(kind)) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.asset.automobile_kind_unknown', params: { value: kind, kinds: AUTOMOBILE_KINDS.join(', ') } },
      'automobile'
    );
  }
  if ((await stratumOfEntity(client, entityId)).stratum !== 'MX') {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.automobile_not_mexican' }, 'automobile');
  }
  // Before 2017 the law had one cap for every car: an electric one bought then takes it.
  const electricKey = 'income_tax.investment_cap.electric_automobile';
  const key =
    kind !== 'combustion' && (await findLegalParameterAt('MX', electricKey, acquired, client)) !== null
      ? electricKey
      : 'income_tax.investment_cap.automobile';
  const cap = await legalParameterAt('MX', key, acquired, client);
  const row = await client.query<{ id: string }>(
    `SELECT id FROM legal_parameters WHERE jurisdiction = 'MX' AND key = $1 AND effective_from = $2::date`,
    [key, cap.effectiveFrom]
  );
  return { base: Decimal.min(cost, cap.value).toFixed(4), parameterId: row.rows[0].id };
}

/**
 * Da de alta un activo fijo. NO postea: ver el bloque «LA COMPRA YA ESTÁ EN EL
 * MAYOR».
 */
export async function crearActivo(
  entityId: string,
  datos: DatosDeAlta,
  userId: string,
  /** `auditedSource`: the file and the row the asset came from, for its audit row (MNE-001-1269). */
  opts?: { client?: pg.PoolClient; auditedSource?: Record<string, unknown> }
): Promise<ResultadoDeAlta> {
  const correr = async (client: pg.PoolClient): Promise<ResultadoDeAlta> => {
    const tenantId = await tenantDe(client, entityId);
    const avisos: ErrorMessageKey[] = [];

    const nombre = datos.asset_name?.trim() ?? '';
    if (nombre.length === 0) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.name_empty' }, 'asset_name');
    }

    const adquisicion = exigirFecha(datos.acquisition_date, 'acquisition_date');
    const { costo, salvamento } = montosDelAlta(datos.acquisition_cost, datos.salvage_value);
    await assertAtMinorUnit(client, entityId, {
      acquisition_cost: datos.acquisition_cost,
      salvage_value: datos.salvage_value,
      opening_accumulated_depreciation: datos.opening_accumulated_depreciation,
    });

    // LA CATEGORÍA, ACOTADA POR ENTIDAD DENTRO DEL SQL. La foránea
    // `category_id → asset_categories(id)` acepta la categoría de cualquier
    // entidad del sistema, y con ella entrarían las tres cuentas por omisión
    // del catálogo AJENO. Cero filas significa a la vez «no existe» y «no es
    // tuya», y no hay ningún punto donde el programa pueda distinguirlas.
    const cat = await client.query<FilaCategoria>(
      `SELECT id, name, is_active, default_useful_life_years, default_useful_life_months,
              max_tax_rate, default_macrs_class, non_depreciable, default_depreciation_method,
              default_asset_account_id, default_depreciation_account_id, default_expense_account_id
         FROM asset_categories
        WHERE id = $1 AND entity_id = $2`,
      [datos.category_id, entityId]
    );
    const categoria = cat.rows[0];
    if (!categoria) throw new NotFoundError('Asset Category', datos.category_id);
    if (!categoria.is_active) {
      throw new ValidationError(
        { key: 'error.VALIDATION_ERROR.asset.category_inactive', params: { name: categoria.name } },
        'category_id'
      );
    }

    // MNE-001-887 · LAND HAS NO LIFE (401). What a depreciation needs is
    // refused when typed, naming it, instead of being dropped in silence.
    const land = categoria.non_depreciable;
    if (land) refuseLifeOnLand(categoria.name, datos);

    // The class life in MONTHS wins when it exists: 40 months of a computer
    // are not the 48 that its ceiling in years would give.
    const noLifeGiven = datos.useful_life_years === undefined && datos.useful_life_months === undefined;
    const vida = land
      ? { anios: null, meses: null }
      : noLifeGiven && categoria.default_useful_life_months
        ? vidaUtilCoherente(undefined, categoria.default_useful_life_months, null)
        : vidaUtilCoherente(
            datos.useful_life_years,
            datos.useful_life_months,
            categoria.default_useful_life_years
          );
    const taxRate = land ? null : assetTaxRate(datos.tax_rate, categoria.max_tax_rate, categoria.name);
    const taxBase =
      datos.automobile === undefined
        ? null
        : await automobileTaxBase(client, entityId, datos.automobile, adquisicion, costo);

    // ── LOS DOS CRITERIOS QUE NO ELIGE ESTE CÓDIGO ─────────────────────
    //
    // Un activo lleva DOS métodos a propósito (la 056 lo explica): el contable
    // sigue la vida útil de la NIF C-6 y el fiscal las tasas máximas de la
    // LISR, y son números distintos sobre el mismo bien. `depreciation_method`
    // es el que el motor lee y por tanto el que llega al mayor, así que cuál
    // de los dos ocupa esa columna es la decisión del despacho, no una
    // constante. Mientras nadie la conteste rige el defecto declarado.
    const base = await getPolicy({ tenantId, entityId }, 'base_depreciacion', client);
    const metodoContable =
      datos.book_depreciation_method ??
      categoria.default_depreciation_method ??
      DepreciationMethod.STRAIGHT_LINE;
    // La LISR art. 31 deduce aplicando el por ciento sobre el monto ORIGINAL
    // de la inversión: eso es línea recta y no admite otra cosa. El campo
    // sigue siendo parametrizable porque el esquema es multipaís.
    const metodoFiscal = datos.tax_depreciation_method ?? DepreciationMethod.STRAIGHT_LINE;
    refuseUnitsOfProduction(metodoContable, metodoFiscal);
    const onMacrs = metodoContable === DepreciationMethod.MACRS || metodoFiscal === DepreciationMethod.MACRS;
    const macrsClass = land
      ? null
      : macrsClassOf(
          metodoContable,
          metodoFiscal,
          datos.macrs_class ?? (onMacrs ? (categoria.default_macrs_class ?? undefined) : undefined)
        );
    const metodoQueRige = base.value === 'tasa_lisr' ? metodoFiscal : metodoContable;
    // MNE-001-886 · Against the base the run will spread, by the same rule.
    // Land has none: `refuseLifeOnLand` refused one typed.
    const opening = vida.meses === null ? '0.0000' : openingAccumulated(
      datos.opening_accumulated_depreciation,
      depreciableBaseOf({
        cost: costo, salvage: salvamento, lifeMonths: vida.meses, method: metodoQueRige, base: base.value as BaseDepreciacion, taxRate,
        taxBase: taxBase?.base,
      })
    );
    const bookValue = new Decimal(costo).minus(opening).toFixed(4);

    // La convención decide desde qué día corre la primera cuota; ver
    // `inicioDeDepreciacion`.
    const convencion = await getPolicy({ tenantId, entityId }, 'convencion_primer_mes', client);
    const inicio =
      datos.depreciation_start_date === undefined
        ? inicioDeDepreciacion(adquisicion, convencion.value)
        : exigirFecha(datos.depreciation_start_date, 'depreciation_start_date');

    // La comprobación es sobre la fecha EXPLÍCITA. La derivada puede caer
    // antes de la compra —del 20 de marzo se va al 1 de marzo— y eso no es un
    // error: es la convención de mes completo. Lo que no se admite es que el
    // usuario fije a mano un arranque anterior al día en que el bien existió.
    if (datos.depreciation_start_date !== undefined) startNotBeforeAcquisition(inicio, adquisicion);
    const taxStart = land ? null : await taxScheduleStart(client, entityId, metodoFiscal, adquisicion, inicio);

    // ── LAS TRES CUENTAS ───────────────────────────────────────────────
    const cuentaActivo = datos.asset_account_id ?? categoria.default_asset_account_id;
    const cuentaAcumulada =
      datos.accumulated_depreciation_account_id ?? categoria.default_depreciation_account_id;
    const cuentaGasto =
      datos.depreciation_expense_account_id ?? categoria.default_expense_account_id;

    const faltantes = [
      cuentaActivo === null || cuentaActivo === undefined ? 'asset_account_id' : null,
      cuentaAcumulada === null || cuentaAcumulada === undefined
        ? 'accumulated_depreciation_account_id'
        : null,
      cuentaGasto === null || cuentaGasto === undefined
        ? 'depreciation_expense_account_id'
        : null,
    ].filter((c): c is string => c !== null);
    if (faltantes.length > 0) {
      throw new ValidationError(
        { key: 'error.VALIDATION_ERROR.asset.accounts_missing', params: { fields: faltantes.join(', '), name: categoria.name } },
        faltantes[0]
      );
    }

    await accountsOfThisEntity(client, entityId, {
      asset_account_id: cuentaActivo as string,
      accumulated_depreciation_account_id: cuentaAcumulada as string,
      depreciation_expense_account_id: cuentaGasto as string,
    });

    // El proveedor también: `vendors(id)` es otra foránea sin frontera.
    if (datos.vendor_id !== undefined && datos.vendor_id !== null) {
      const v = await client.query<{ id: string }>(
        'SELECT id FROM vendors WHERE id = $1 AND entity_id = $2',
        [datos.vendor_id, entityId]
      );
      if (v.rows.length === 0) throw new NotFoundError('Vendor', datos.vendor_id);
    }

    const folio =
      datos.asset_number?.trim() ??
      (await nextEntityNumber(client, entityId, 'fixed_asset', 'AF', adquisicion));

    // El estado contable del costo no tiene columna: `fixed_assets` nació sin
    // ella y la 056 no la añade. Va en `tags` —JSONB libre— para que el hecho
    // quede escrito y consultable mientras no exista una columna propia. Es
    // deuda declarada, no un lugar elegido.
    const tags = {
      contabilizacion: {
        estado: datos.contabilizacion,
        asiento_de_origen_id: datos.asiento_de_origen_id ?? null,
      },
      depreciacion: {
        base: base.value,
        convencion_primer_mes: convencion.value,
        metodo_contable: metodoContable,
        metodo_fiscal: metodoFiscal,
        ...(taxStart === null ? {} : { tax_start: taxStart }),
        // MNE-001-916 · read back by `asset edit`, which measures a corrected car again.
        ...(datos.automobile === undefined ? {} : { automovil: datos.automobile }),
      },
    };

    let creado: FilaActivo;
    try {
      const ins = await client.query<FilaActivo>(
        `INSERT INTO fixed_assets (
           entity_id, asset_number, asset_name, description, category_id,
           acquisition_date, acquisition_cost, vendor_id, salvage_value,
           useful_life_years, useful_life_months, tax_rate,
           depreciation_method, book_depreciation_method, tax_depreciation_method,
           depreciation_start_date, current_book_value, accumulated_depreciation,
           asset_account_id, accumulated_depreciation_account_id,
           depreciation_expense_account_id,
           serial_number, manufacturer, model, location, notes, tags,
           status, created_by, macrs_class, opening_accumulated_depreciation,
           tax_base, tax_base_parameter_id, non_depreciable
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9,
           $10, $11, $27,
           $12, $13, $14,
           $15, $16, $29,
           $17, $18,
           $19,
           $20, $21, $22, $23, $24, $25,
           'active', $26, $28, $29, $30, $31, $32
         )
         RETURNING id, asset_number`,
        [
          entityId,
          folio,
          nombre,
          datos.description ?? null,
          categoria.id,
          adquisicion,
          costo,
          datos.vendor_id ?? null,
          salvamento,
          vida.anios,
          vida.meses,
          metodoQueRige,
          metodoContable,
          metodoFiscal,
          inicio,
          // MNE-001-886 · The book value starts at the cost less the opening
          // accumulated depreciation: this system has posted nothing yet, and
          // the accumulated figure starts at what the asset entered with.
          bookValue,
          cuentaActivo,
          cuentaAcumulada,
          cuentaGasto,
          datos.serial_number ?? null,
          datos.manufacturer ?? null,
          datos.model ?? null,
          datos.location ?? null,
          datos.notes ?? null,
          JSON.stringify(tags),
          userId,
          taxRate,
          macrsClass,
          opening,
          taxBase?.base ?? null,
          taxBase?.parameterId ?? null,
          land,
        ]
      );
      creado = ins.rows[0];
    } catch (err) {
      // 23505 es la UNIQUE(asset_number, entity_id). Se traduce porque el
      // mensaje de Postgres nombra el índice y no el problema.
      if ((err as { code?: string }).code === '23505') {
        throw new ConflictError({
          key: 'error.RESOURCE_ALREADY_EXISTS.asset.number_taken',
          params: { number: folio },
        });
      }
      throw err;
    }

    await registrarAuditoria(client, {
      tenantId,
      legalEntityId: entityId,
      userId,
      action: 'create',
      entityType: 'fixed_assets',
      entityId: creado.id,
      newValues: {
        asset_number: creado.asset_number,
        asset_name: nombre,
        acquisition_cost: costo,
        depreciation_method: metodoQueRige,
        macrs_class: macrsClass,
        useful_life_months: vida.meses,
        non_depreciable: land,
        contabilizacion: datos.contabilizacion,
        opening_accumulated_depreciation: opening,
        ...(taxBase === null ? {} : { tax_base: taxBase.base, tax_base_parameter_id: taxBase.parameterId }),
        ...opts?.auditedSource,
      },
      reason: `Alta de activo fijo (${categoria.name})`,
    });

    if (datos.contabilizacion === 'sin_contabilizar') {
      avisos.push(
        { key: 'assets.asset.create.cost_not_posted', params: { cost: costo } }
      );
    }
    if (!base.defined && !land) {
      avisos.push(
        { key: 'assets.asset.create.base_undecided', params: { base: base.value } }
      );
    }
    if (!convencion.defined && !land) {
      avisos.push(
        { key: 'assets.asset.create.convention_undecided', params: { start: inicio, convention: convencion.value } }
      );
    }

    return {
      id: creado.id,
      asset_number: creado.asset_number,
      asset_name: nombre,
      acquisition_cost: costo,
      opening_accumulated_depreciation: opening,
      current_book_value: bookValue,
      useful_life_years: vida.anios,
      useful_life_months: vida.meses,
      non_depreciable: land,
      depreciation_method: metodoQueRige,
      macrs_class: macrsClass,
      tax_rate: taxRate,
      tax_base: taxBase?.base ?? null,
      depreciation_start_date: inicio,
      tax_start_date: taxStart,
      politicas: { base_depreciacion: base.value, convencion_primer_mes: convencion.value },
      avisos,
    };
  };

  return opts?.client ? correr(opts.client) : withTransaction(correr);
}
