import Decimal from 'decimal.js';
import { query, withTenant, withTransaction } from '../../database/connection.js';
import { ValidationError } from '../../utils/errors.js';
import type { MessageParams, TranslationKey } from '../../i18n/index.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { archiveSourceFile, sourceFileOf, sourceText } from './source-file-archive.js';
import { JournalEntryType } from '../../types/index.js';
import { getPolicy, type PolicyContext } from '../policy/policy-service.js';
import { assertSatTaxpayer } from '../jurisdiction/jurisdiction.js';
import { createJournalEntry, attestEntryAsync } from './posting.js';
import { rubroDe } from './sat-agrupadores-catalogo.js';
import { MEMORANDUM_DOCTRINE, readAgrupador } from './sat-agrupador-account-type.js';
import { memorandumClassifier, rowsInAHierarchyCycle } from './sat-chart-import.js';
import { readCtaCatalogo, type CatalogFileRow } from '../sat/anexo24/catalog-reader.js';
import {
  readBalanzaComprobacion,
  type BalanceFileRead,
  type BalanceFileRow,
  type BalanceReadFinding,
  ESCALA_DEL_MAYOR,
  ENTEROS_DEL_MAYOR,
} from '../sat/anexo24/balance-reader.js';
import { naturDe, saldoDelMayor, type Natur } from '../sat/anexo24/balanza-invariantes.js';
import { compareToSource, shapesFromRows, type BalanceComparison } from './opening-balance-check.js';
import {
  queryAccountAncestry,
  queryLedgerNetsWithoutReversalPairs,
  rollUpTrialBalanceRows,
} from '../reporting/report-service.js';
import {
  openingReceivableIvaPolicy,
  prepareOpeningInvoices,
  writeOpeningInvoices,
} from '../ar/opening-invoices.js';
import {
  openingPayableIvaPolicy,
  prepareOpeningBills,
  writeOpeningBills,
} from '../ap/opening-bills.js';
import {
  documentsOnPostNotices,
  keepDraftOpeningDocuments,
  nothingWrittenAtLoad,
} from './opening-draft-documents.js';
import { DEFAULT_FUNCTIONAL_CURRENCY } from '../fx/conversion.js';
import {
  applyAccountOrigins,
  applyDocumentOrigins,
  cutoffDay,
  openingFxRatePolicy,
  originCurrencies,
  readCutoffRates,
  statesOrigin,
  type CutoffRate,
  type LineOrigin,
  type OpeningAccountOrigin,
} from './opening-fx-origin.js';
import { cutoffDayBefore, ensurePriorYear, priorYearFindings, sealYearOfOpening } from './opening-prior-year.js';

// ============================================================
// O1 · LA BALANZA DE APERTURA — LA SEGUNDA CAPA DEL ONBOARDING
//
// La capa 1 creó las cuentas desde el CtaCatalogo. Ésta les posa encima el
// saldo con el que arrancan, leído de la BalanzaComprobacion del sistema
// viejo. Es UN asiento, de tipo ajuste, con `source_type = 'opening_balance'`
// para que se pueda encontrar y deshacer, y cuadrado.
//
// La tarjeta fija la doctrina en tres frases y cada una es una regla que este
// archivo IMPLEMENTA, no que comenta:
//
// ── 1. «INICIO DE EJERCICIO» ────────────────────────────────────────────
//
// La apertura se carga al PRIMER DÍA DEL EJERCICIO, y aquí eso no es una
// convención: es un candado. La fecha del asiento no se elige ni se pasa por
// parámetro — se BUSCA. Del corte que el archivo declara (Anio/Mes) sale el
// día siguiente, y ese día tiene que ser el `start_date` de un ejercicio de
// esta entidad o no hay asiento. Si alguien trae la balanza de junio, el día
// siguiente es el 1 de julio, no existe ningún ejercicio que empiece ahí, y la
// carga se niega nombrando el archivo que sí hace falta.
//
// El defecto que eso evita es el que la tarjeta describe: una apertura cargada
// a mitad de año deja sin representar los movimientos del ejercicio ya
// transcurrido, y la balanza de diciembre no cuadra con la del sistema viejo
// por una diferencia que nadie sabe de dónde sale.
//
// WHERE THE ENTRY GOES (MNE-001-1216, the owner's option B on MNE-001-877):
// the lock finds the year that opens, and the entry is dated on the cutoff,
// the day before, as the closing balance of the PREVIOUS year. The load
// creates that year when the entity does not keep it, and it is born sealed
// and holds nothing else (opening-prior-year.ts); its carry-forward seeds the
// first month. So the first month's trial balance declares the opening as
// SaldoIni, equal to the SaldoFin the old system filed, and only its own
// movements as Debe and Haber. A load made before that change is dated on the
// first day of its year, inside it, and stays so.
//
// ── 2. «CxC/CxP DOCUMENTO A DOCUMENTO, JAMÁS AGREGADOS» ─────────────────
//
// La balanza trae UN saldo por cuenta. Para clientes y proveedores eso es un
// agregado, y un agregado es inservible: no se cobra «12 000 de clientes», se
// cobra la A-123 de 4 000 y la A-456 de 8 000.
//
// AQUÍ NO ES UNA OPINIÓN, ES MEDIBLE, y por eso la negativa no lleva puerta
// trasera. `arReconcile` (services/ar/ar-controls.ts) compara el saldo de la
// cuenta de control contra el auxiliar —facturas abiertas menos notas de
// crédito por aplicar— y LISTA APARTE los asientos manuales que tocaron el
// control sin un documento detrás, «la causa número uno de un descuadre que
// nadie encuentra». Un saldo agregado de apertura es exactamente eso: deja
// `ar reconcile` descuadrado por el importe entero de la apertura, para
// siempre, y sale en `runArChecks` como `subledger-delta`. La prueba de
// integración de este tramo lo MIDE en vez de afirmarlo.
//
// Así que: una cuenta de control con saldo de apertura o entra documento a
// documento o NO ENTRA, y como el asiento tiene que cuadrar, que no entre
// significa que no se carga nada. No hay bandera que lo salte. Un `--parcial`
// aquí sería una manera educada de escribir el defecto que este archivo
// existe para impedir.
//
// QUÉ CUENTA CUENTA COMO DE CONTROL. Primero el ROL —`cxc` y `cxp` de
// `account_roles`, que es la fuente cuando existe—, y si no hay rol, el RUBRO
// del código agrupador del SAT, que el catálogo importado sí trae. No se
// adivina por el número de cuenta: el número es del cliente y no significa
// nada fuera de su casa.
//
// ── 3. «IGUALES AL PESO» ────────────────────────────────────────────────
//
// Dos candados, los dos sin tolerancia:
//
//   · EL ASIENTO CUADRA SOLO. No hay cuenta puente, ni «capital de apertura»,
//     ni plug. La balanza de un sistema que funciona ya suma cero en el eje
//     del mayor, así que el asiento de apertura es esa misma balanza
//     transpuesta y no necesita contrapartida. Si no suma cero, el libro de
//     origen no cuadraba: se dice la diferencia y no se escribe nada. Un plug
//     habría escondido exactamente el defecto que hay que enseñar.
//
//   · NO SE CUENTA EL DINERO DOS VECES. El Anexo 24 declara el saldo de una
//     cuenta de mayor INCLUYENDO el de sus subcuentas. Posar las dos cifras
//     duplicaría el importe. Lo que se postea es el RESIDUO —lo que la cuenta
//     declara menos lo que declaran sus hijas dentro del mismo archivo—, de
//     modo que, sumado el árbol, cada cuenta vuelve a dar exactamente lo que
//     el archivo decía, en todos los niveles. Y el residuo respeta el caso que
//     un «postear sólo las hojas» rompe: la cuenta de mayor que en el sistema
//     viejo llevaba movimiento PROPIO además del de sus hijas.
//
// ── LO QUE NO ENTRA, Y POR QUÉ ──────────────────────────────────────────
//
// LAS CUENTAS DE RESULTADO. Una apertura de ejercicio no arrastra ingresos ni
// gastos: el resultado del ejercicio anterior ya vive en el capital, y volver
// a cargarlo lo contaría dos veces y estrenaría el estado de resultados del
// año nuevo con las cifras del viejo. Si el archivo trae resultado abierto es
// que el ejercicio no se cerró en el origen — se dice, con las cuentas y el
// importe, y se pide la balanza de cierre (Mes 13), que es un archivo que el
// contribuyente tiene que presentar de todas formas.
//
// MEMORANDUM ACCOUNTS (8xx), WITH `--chart` (MNE-001-456 · #621). They do not
// migrate (#219), so a row that the walk of `chart import` marks on the
// migration's catalog gets no line: it is named with the figure the source
// declares, in the report and in the audit row of the load. What that leaves
// unsafe is stopped, and the fix goes back to the source like every other stop
// here: memorandum money hanging inside a ledger account
// (APE-MEMORANDUM-INSIDE-ACCOUNT) and a subledger document on a memorandum
// account (APE-MEMORANDUM-DOCUMENT). Without `--chart` nothing is classified.
// ============================================================

/** Un auxiliar con subledger propio en este sistema. */
export type SubledgerKind = 'cxc' | 'cxp';

/**
 * Un documento abierto del auxiliar: la factura que falta por cobrar, el
 * pasivo que falta por pagar.
 *
 * Es lo que la BALANZA no puede traer y el AUXILIAR sí. Este tramo lo recibe
 * ya estructurado en vez de leer el XML del auxiliar: la lectura de ese
 * archivo es la capa 3 del onboarding, y lo que aquí hace falta fijar es el
 * CONTRATO —qué se exige para dejar entrar un saldo de control— y el candado
 * de que la suma cuadre al peso contra la balanza.
 */
export interface OpeningDocument {
  /** El NumCta de la cuenta de control, tal como lo declara la balanza. */
  cuenta: string;
  /** El folio: «A-123». Es lo que se cobra, y lo que identifica al renglón. */
  documento: string;
  /** Quién debe, o a quién se debe. */
  contraparte: string;
  /** Fecha del documento, YYYY-MM-DD. */
  fecha: string;
  /** Vencimiento, YYYY-MM-DD. Sin él no hay antigüedad de saldos. */
  vencimiento?: string;
  /**
   * El saldo ABIERTO del documento, EN LA NATURALEZA DE LA CUENTA y como
   * cadena: lo que queda por cobrar o por pagar, no el importe original. Un
   * valor contrario (una nota de crédito, un anticipo sin aplicar) es legítimo
   * y se avisa.
   */
  importe: string;
  /** UUID del CFDI que lo respalda, cuando lo hay. */
  uuid?: string;
  /**
   * ISO 4217 currency of the document. Omitted means the functional one.
   * Another one needs `foreignAmount` (MNE-001-865): the balance above stays
   * the book value of the trial balance, and the invoice or the bill is born in this
   * currency at the rate of `opening_fx_rate` (`opening-fx-origin.ts`).
   */
  currency?: string;
  /** MNE-001-865: the open balance in `currency`, positive, on the side of the book value. */
  foreignAmount?: string;
  /** Counterparty RFC: finds the existing customer or vendor before one is created. */
  rfc?: string;
  /**
   * The IVA rate inside the open balance of a payable (MNE-001-023) or a
   * receivable (MNE-001-946), as the CFDI's TasaOCuota ('0.16', '0.08', '0')
   * or 'exento'. Without it the panel key of its side decides:
   * `opening_payable_iva` (`opening-bills.ts`) or `opening_receivable_iva`
   * (`opening-invoices.ts`).
   */
  ivaRate?: string;
  /**
   * `false` when the previous system had already caused (a receivable,
   * MNE-001-946) or credited (a payable, MNE-001-1005) the IVA inside the open
   * balance, so the opening holds none of it as pending. The invoice or the
   * bill keeps its true rate, and collecting or paying it moves no IVA; the
   * fact lives in `opening_iva_pending` of its table (migrations 348, 374).
   * Omitted means pending.
   */
  ivaPending?: boolean;
}

/** Una cuenta de la entidad tal como está HOY. El plan se calcula contra esto. */
export interface OpeningAccountRow {
  id: string;
  code: string;
  name: string;
  /** El código del padre, o `null` en la raíz. */
  parent_code: string | null;
  account_type: string;
  normal_balance: string;
  codigo_agrupador_sat: string | null;
  is_header: boolean;
  is_active: boolean;
  allow_manual_entries: boolean;
  /** 'cxc' o 'cxp' cuando un `account_roles` la señala; null si ninguno. */
  role: string | null;
}

/** Una línea del asiento de apertura, ya con su lado elegido. */
export interface OpeningLine {
  code: string;
  accountId: string;
  /** Uno de los dos y nunca los dos: es el CHECK de la 001. */
  debit: string | null;
  credit: string | null;
  description: string;
  /** El documento que la origina, cuando la línea viene del auxiliar. */
  documento?: OpeningDocument;
  /** MNE-001-865: its balance in another currency (`--foreign-balances`), for the FX columns. */
  origin?: LineOrigin;
}

/** Qué se encontró para una cuenta de control, y si alcanza. */
export interface ControlAccountPlan {
  code: string;
  name: string;
  kind: SubledgerKind;
  /** El residuo que hay que cubrir, en la naturaleza de la cuenta. */
  residual: string;
  /** La suma de los documentos aportados, en la misma naturaleza. */
  detalle: string;
  documentos: number;
  /** true = el detalle cubre el residuo AL PESO. */
  cubierto: boolean;
}

/**
 * Un defecto de la carga. Es el mismo tipo que usan los dos lectores.
 *
 * A finding written by key (MNE-001-456) carries the key instead of prose:
 * no service reads the language, so the surface that prints it renders it
 * with `localizeOpeningReport`. Until then `mensaje` holds the key and its
 * parameters, which is language-neutral and still says everything.
 */
export type OpeningFinding = BalanceReadFinding & {
  /** The whole message, by key. */
  messageKey?: KeyedText;
  /** A sentence by key that follows the prose of `mensaje`. */
  hintKey?: KeyedText;
};

/** A text of the catalog, not yet rendered. */
interface KeyedText {
  key: TranslationKey;
  params: MessageParams;
}

/** `t()` as the surface hands it over: the CLI's, with its own language. */
export type Translate = (key: TranslationKey, params: MessageParams) => string;

/** What a keyed text reads as before a surface renders it. */
const unrendered: Translate = (key, params) => `${key} ${JSON.stringify(params)}`;

/** Renders the keyed findings of a plan or a report in the language of the surface. */
export function localizeOpeningReport<R extends { findings: readonly OpeningFinding[] }>(
  report: R,
  translate: Translate
): R {
  const findings = report.findings.map((f) => {
    const text = f.messageKey === undefined ? f.mensaje : translate(f.messageKey.key, f.messageKey.params);
    return { ...f, mensaje: f.hintKey === undefined ? text : `${text} ${translate(f.hintKey.key, f.hintKey.params)}` };
  });
  return { ...report, findings };
}

export interface OpeningPlan {
  /** El primer día del ejercicio que se abre. YYYY-MM-DD. */
  fecha: string;
  /** El ejercicio que se abre. */
  ejercicio: number;
  lines: readonly OpeningLine[];
  totalDebe: string;
  totalHaber: string;
  control: readonly ControlAccountPlan[];
  findings: readonly OpeningFinding[];
  /**
   * Memorandum rows left out of the entry, each with the figure the source
   * declares (same shape as the check's). Never added into a total: the source
   * declares each level with its subaccounts inside.
   */
  excluded: readonly { code: string; amount: string }[];
  /** false si algo impide escribir. Todo o nada: no hay carga a medias. */
  puedeCargarse: boolean;
}

/** El ejercicio que se abre, ya resuelto contra la base. */
export interface OpeningExercise {
  id: string;
  yearNumber: number;
  /** `fiscal_years.start_date`, YYYY-MM-DD. The entry is dated the day before (MNE-001-1216). */
  startDate: string;
}

// ------------------------------------------------------------
// QUÉ CUENTAS EXIGEN DETALLE
// ------------------------------------------------------------

/**
 * Los rubros del c_CodAgrup cuyo saldo es, por definición, una suma de
 * documentos que se cobran o se pagan uno a uno.
 *
 * Se enumeran de la lista oficial y no de un rango, por lo mismo que la capa 1
 * no dedujo el tipo de cuenta de un rango: dentro del 1xx conviven Clientes
 * (105), que es un auxiliar, y Estimación de cuentas incobrables (108), que es
 * una ESTIMACIÓN global y no tiene documentos que enumerar — exigirle detalle
 * sería exigir lo que no existe.
 *
 * Tampoco entran los anticipos (120 a proveedores, 206 de clientes) aunque
 * también nazcan de documentos, y la razón es la que sostiene toda esta
 * negativa: la exigencia existe porque un agregado es DEMOSTRABLEMENTE
 * inservible —`arReconcile` lo deja descuadrado para siempre—, y sobre los
 * anticipos no hay en este sistema ninguna conciliación que lo demuestre.
 * Donde no hay daño medible, la exigencia sería dogma.
 */
const RUBROS_CXC = new Set([
  '105', // Clientes
  '106', // Cuentas y documentos por cobrar a corto plazo
  '107', // Deudores diversos
  '186', // Cuentas y documentos por cobrar a largo plazo
]);

const RUBROS_CXP = new Set([
  '201', // Proveedores
  '202', // Cuentas por pagar a corto plazo
  '205', // Acreedores diversos a corto plazo
  '251', // Acreedores diversos a largo plazo
  '252', // Cuentas por pagar a largo plazo
]);

/**
 * ¿Esta cuenta exige detalle documento a documento?
 *
 * EL ROL MANDA cuando existe: `account_roles` es la traducción explícita de
 * «cxc» a una cuenta concreta y es lo que lee todo el posteo automático, así
 * que si alguien apuntó el rol a esta cuenta, ésta ES el control aunque su
 * agrupador diga otra cosa. Sólo cuando no hay rol se mira el agrupador, que
 * es lo que el catálogo importado sí trae desde el primer minuto: en una
 * migración recién empezada los roles todavía apuntan al catálogo base y las
 * cuentas del cliente no tienen ninguno.
 */
export function subledgerKindOf(cuenta: OpeningAccountRow): SubledgerKind | null {
  if (cuenta.role === 'cxc') return 'cxc';
  if (cuenta.role === 'cxp') return 'cxp';
  return subledgerKindOfGroupingCode(cuenta.codigo_agrupador_sat);
}

/**
 * The half of `subledgerKindOf` that reads only a c_CodAgrup code: its first
 * level against the lists above. `onboard` (#1510) asks it about a remote
 * account that has no row here yet, whose code follows the grouping code.
 */
export function subledgerKindOfGroupingCode(codAgrup: string | null): SubledgerKind | null {
  if (codAgrup === null || codAgrup.trim() === '') return null;
  const rubro = rubroDe(codAgrup.trim()) ?? codAgrup.trim();
  if (RUBROS_CXC.has(rubro)) return 'cxc';
  if (RUBROS_CXP.has(rubro)) return 'cxp';
  return null;
}

/** The entity's accounts as the opening plans against them, each with its parent code and its receivable or payable role. */
export async function loadOpeningAccounts(entityId: string): Promise<OpeningAccountRow[]> {
  const accounts = await query<OpeningAccountRow>(
    `SELECT a.id, a.code, a.name, p.code AS parent_code, a.account_type, a.normal_balance,
            a.codigo_agrupador_sat, a.is_header, a.is_active, a.allow_manual_entries,
            (SELECT r.role
               FROM account_roles r
              WHERE r.account_id = a.id AND r.entity_id = a.entity_id
                AND r.role IN ('cxc', 'cxp')
              ORDER BY r.role
              LIMIT 1) AS role
       FROM accounts a
       LEFT JOIN accounts p ON p.id = a.parent_id AND p.entity_id = a.entity_id
      WHERE a.entity_id = $1`,
    [entityId]
  );
  return accounts.rows;
}

/**
 * ¿Decide esta cuenta POR SÍ MISMA si es un control, o hay que preguntarle a
 * su jerarquía?
 *
 * La distinción no es cosmética: `subledgerKindOf` devuelve `null` para dos
 * cosas muy distintas —«su agrupador dice que NO es un control» (102 Bancos,
 * 108 Estimación de incobrables) y «no hay agrupador con el que saberlo»—, y
 * confundirlas es lo que abría el boquete de abajo.
 */
function decideSuPropioAuxiliar(cuenta: OpeningAccountRow): boolean {
  if (cuenta.role === 'cxc' || cuenta.role === 'cxp') return true;
  const codAgrup = cuenta.codigo_agrupador_sat;
  if (codAgrup === null || codAgrup.trim() === '') return false;
  const veredicto = readAgrupador(codAgrup).verdict;
  // 'ausente', 'fuera_de_catalogo' y 'sin_regla' NO deciden nada: el
  // agrupador que traen no está en el c_CodAgrup, así que no dice ni que sea
  // ni que no sea una cuenta de control.
  return veredicto === 'oficial' || veredicto === 'oficial_ambiguo' || veredicto === 'cuentas_de_orden';
}

/** Quién decidió que esta cuenta es (o no es) un auxiliar, y qué decidió. */
export interface SubledgerResolution {
  kind: SubledgerKind | null;
  /** El código de la cuenta que lo decidió. `null` si nadie pudo. */
  decidio: string | null;
}

/**
 * EL BOQUETE QUE ESTO CIERRA, y era alcanzable a través de la capa 1 de este
 * mismo tramo.
 *
 * `subledgerKindOf` mira SÓLO la cuenta: rol, y si no hay rol, el rubro de su
 * agrupador. Pero el importador del catálogo crea a propósito cuentas SIN
 * agrupador utilizable —`IMP-TIPO-HEREDADO`: la fila no trae CodAgrup, o el
 * que trae no está en el c_CodAgrup, y el tipo se hereda del padre—, y esas
 * cuentas quedan en la base con `codigo_agrupador_sat` nulo o irreconocible.
 *
 * Con la mirada corta, «105-001 Clientes nacionales» colgando de «105
 * Clientes» pero sin CodAgrup propio devolvía `null`, su saldo AGREGADO de
 * 12 000 entraba como un solo renglón sin un hallazgo, y la doctrina entera
 * —«o documento a documento, o no entra»— se saltaba en silencio con un
 * archivo perfectamente normal. El padre tampoco protestaba: su residuo era
 * cero porque la hija declaraba todo el importe.
 *
 * Así que cuando la cuenta no decide, decide su ANTEPASADO más cercano que sí
 * pueda — que es el mismo criterio con el que la capa 1 le da tipo a esa
 * misma cuenta: lo que el archivo declara con su jerarquía. La herencia se
 * detiene en el primer antepasado que decida, incluso si decide que NO: una
 * estimación de incobrables (108) bajo Clientes no hereda «cxc» de su padre,
 * porque su propio agrupador ya respondió.
 */
export function resolveSubledgerKind(
  cuenta: OpeningAccountRow,
  porCodigo: ReadonlyMap<string, OpeningAccountRow>
): SubledgerResolution {
  // El testigo de visitados es por el `parent_code` mal apuntado a mano: un
  // ciclo colgaría el proceso, y aquí no hay nada que justifique arriesgarlo.
  const visitados = new Set<string>();
  let actual: OpeningAccountRow | undefined = cuenta;
  while (actual !== undefined && !visitados.has(actual.code)) {
    visitados.add(actual.code);
    if (decideSuPropioAuxiliar(actual)) {
      return { kind: subledgerKindOf(actual), decidio: actual.code };
    }
    actual = actual.parent_code === null ? undefined : porCodigo.get(actual.parent_code);
  }
  return { kind: null, decidio: null };
}

/** Los tipos cuyo saldo NO se arrastra a un ejercicio nuevo. */
const TIPOS_DE_RESULTADO = new Set(['revenue', 'expense']);

function finding(
  regla: string,
  severidad: 'bloquea' | 'aviso',
  numCta: string | undefined,
  mensaje: string,
  fila?: number
): OpeningFinding {
  return {
    regla,
    severidad,
    ...(fila === undefined ? {} : { fila }),
    ...(numCta === undefined ? {} : { numCta }),
    mensaje,
  };
}

/**
 * El primer día DESPUÉS del corte que el archivo declara.
 *
 * Aritmética de calendario sobre las cifras del propio archivo, sin `Date`: un
 * `new Date('2025-12-31')` se interpreta en UTC, se imprime en la zona local y
 * en México devuelve el 30 de diciembre. La fecha del asiento de apertura no
 * puede depender de en qué huso corre el proceso.
 *
 * Mes «13» es la balanza de CIERRE del ejercicio, no un mes: cierra diciembre,
 * así que el día siguiente es el mismo que el de Mes 12.
 */
export function dayAfterCutoff(anio: string, mes: string): string {
  const a = Number(anio);
  const m = mes === '13' ? 12 : Number(mes);
  const siguiente = m === 12 ? { a: a + 1, m: 1 } : { a, m: m + 1 };
  return `${siguiente.a}-${String(siguiente.m).padStart(2, '0')}-01`;
}

/** El antepasado más cercano de `code` que el archivo TAMBIÉN declara. */
function antepasadoDeclarado(
  code: string,
  padre: ReadonlyMap<string, string | null>,
  declaradas: ReadonlySet<string>
): string | null {
  const visitados = new Set<string>([code]);
  let actual = padre.get(code) ?? null;
  while (actual !== null && !visitados.has(actual)) {
    if (declaradas.has(actual)) return actual;
    visitados.add(actual);
    actual = padre.get(actual) ?? null;
  }
  return null;
}

/** A finding whose whole message is written by key. */
function keyedFinding(
  rule: string,
  severity: 'bloquea' | 'aviso',
  account: string,
  key: TranslationKey,
  params: MessageParams,
  row?: number
): OpeningFinding {
  return { ...finding(rule, severity, account, unrendered(key, params), row), messageKey: { key, params } };
}

/**
 * Qué asiento se escribiría, y qué lo impide. Función PURA: mismas entradas,
 * mismo plan, sin tocar la base. Es lo que hace que el `--dry-run` sea de
 * verdad y que cada borde se pueda fijar en una prueba unitaria.
 */
export function planOpeningBalance(
  lectura: BalanceFileRead,
  cuentas: readonly OpeningAccountRow[],
  documentos: readonly OpeningDocument[],
  ejercicio: OpeningExercise,
  /** The rows of the migration's catalog (`--chart`). Without it, nothing is classified. */
  chart?: readonly CatalogFileRow[]
): OpeningPlan {
  const findings: OpeningFinding[] = [...lectura.findings];
  const excluded: { code: string; amount: string }[] = [];
  const vacio = (): OpeningPlan => ({
    fecha: ejercicio.startDate,
    ejercicio: ejercicio.yearNumber,
    lines: [],
    totalDebe: '0.0000',
    totalHaber: '0.0000',
    control: [],
    findings,
    excluded,
    puedeCargarse: false,
  });

  if (!lectura.puedeImportarse) return vacio();

  // ── EL CORTE ────────────────────────────────────────────────────────
  //
  // La regla 1 de la doctrina, comprobada aquí además de en la búsqueda del
  // ejercicio: quien nombre el ejercicio a mano tiene que toparse con esto.
  const debidoInicio = dayAfterCutoff(lectura.header.anio, lectura.header.mes);
  if (debidoInicio !== ejercicio.startDate) {
    findings.push(
      finding(
        'APE-CORTE',
        'bloquea',
        undefined,
        `El archivo declara el corte ${lectura.header.anio}-${lectura.header.mes} y el ejercicio que se ` +
          `abre empieza el ${ejercicio.startDate}, no el ${debidoInicio}. La apertura se carga al PRIMER ` +
          `día del ejercicio: entre el corte del archivo y esa fecha hay movimientos que este asiento no ` +
          `representa, y la balanza de cierre no cuadrará contra la del sistema viejo por una diferencia ` +
          `imposible de rastrear. Trae la balanza del cierre del ejercicio anterior (Mes 12 o Mes 13).`
      )
    );
    return vacio();
  }

  const porCodigo = new Map(cuentas.map((c) => [c.code, c]));
  const padre = new Map(cuentas.map((c) => [c.code, c.parent_code]));
  // The same walk as `chart import`, so the two cannot disagree on which codes
  // are 8xx. By agrupador and hierarchy, never by the digits of the code.
  const isMemorandum = chart === undefined ? () => false : memorandumClassifier(chart, cuentas);

  // ── LAS CUENTAS QUE EL ARCHIVO NOMBRA ───────────────────────────────
  const declaradas = new Set<string>();
  /** Cada fila del archivo con la cuenta que ya resolvió. */
  const resueltas: { f: BalanceFileRow; cuenta: OpeningAccountRow }[] = [];
  let faltantes = 0;
  for (const f of lectura.rows) {
    const cuenta = porCodigo.get(f.numCta);
    if (isMemorandum(f.numCta)) {
      // No line, no residual, no control-account check: the row is only named.
      const amount = new Decimal(f.saldoFin).toFixed(ESCALA_DEL_MAYOR);
      excluded.push({ code: f.numCta, amount });
      const params = { account: f.numCta, amount, doctrine: MEMORANDUM_DOCTRINE };
      findings.push(
        cuenta === undefined
          ? keyedFinding('APE-MEMORANDUM-EXCLUDED', 'aviso', f.numCta, 'migration.opening.memorandum_excluded', params, f.fila)
          : keyedFinding(
              'APE-MEMORANDUM-IN-LEDGER',
              'aviso',
              f.numCta,
              'migration.opening.memorandum_in_ledger',
              { ...params, type: cuenta.account_type },
              f.fila
            )
      );
      continue;
    }
    if (cuenta === undefined) {
      faltantes++;
      findings.push({
        ...finding(
          'APE-CUENTA-DESCONOCIDA',
          'bloquea',
          f.numCta,
          `La balanza declara un saldo para "${f.numCta}" y esa cuenta no existe en esta entidad. El ` +
            `saldo no tiene dónde posarse: importa primero el catálogo de cuentas (la capa anterior de ` +
            `esta migración), que es de donde salen el código, el nombre y la naturaleza.`,
          f.fila
        ),
        // Without the catalog nothing was classified: the row may be an 8xx one.
        ...(chart === undefined
          ? { hintKey: { key: 'migration.opening.unknown_account_chart_hint', params: { doctrine: MEMORANDUM_DOCTRINE } } }
          : {}),
      });
      continue;
    }
    declaradas.add(f.numCta);
    resueltas.push({ f, cuenta });
  }
  if (faltantes > 0) return vacio();

  // ── MEMORANDUM MONEY INSIDE A LEDGER ACCOUNT ────────────────────────
  //
  // The load cannot go on: posting the figure the account declares would put
  // memorandum money on the balance sheet, and posting less would fail the
  // check, which compares the account as the source declares it.
  let memorandumInside = false;
  if (chart !== undefined) {
    const { parentOf, natureOf } = sourceTree(cuentas, chart);
    for (const a of memorandumInsideLedgerAccounts(lectura.rows, isMemorandum, parentOf, natureOf)) {
      memorandumInside = true;
      findings.push(
        keyedFinding('APE-MEMORANDUM-INSIDE-ACCOUNT', 'bloquea', a.account, 'migration.opening.memorandum_inside_account', {
          account: a.account,
          rows: a.rows.map((r) => `${r.code} ${r.amount}`).join(' + '),
          net: a.net,
          doctrine: MEMORANDUM_DOCTRINE,
        })
      );
    }
  }

  // ── EL RESIDUO: LO QUE LA CUENTA LLEVA POR SÍ MISMA ─────────────────
  //
  // El archivo declara agregado; el mayor guarda saldo propio. Se resta lo de
  // las hijas DECLARADAS EN EL MISMO ARCHIVO, que es el conjunto que importa:
  // si el exportador sólo entregó hasta el nivel 2, sus cuentas de nivel 2 son
  // hojas para este cálculo y reciben todo su saldo, que es lo correcto.
  const mayorDe = new Map<string, Decimal>();
  for (const { f, cuenta } of resueltas) {
    mayorDe.set(f.numCta, saldoDelMayor(f.saldoFin, naturDe(cuenta.normal_balance)));
  }
  /** Lo que cada cuenta declara POR SUS HIJAS, que es lo que hay que restarle. */
  const deLasHijas = new Map<string, Decimal>();
  for (const [code, propio] of mayorDe) {
    const ancestro = antepasadoDeclarado(code, padre, declaradas);
    if (ancestro === null) continue;
    deLasHijas.set(ancestro, (deLasHijas.get(ancestro) ?? new Decimal(0)).plus(propio));
  }

  // ── LOS DOCUMENTOS DEL AUXILIAR ─────────────────────────────────────
  const porCuenta = new Map<string, OpeningDocument[]>();
  const vistos = new Set<string>();
  let documentosInvalidos = 0;
  for (const d of documentos) {
    // El separador es un NUL, que no puede aparecer ni en un código de cuenta
    // ni en un folio, así que dos claves distintas nunca colisionan.
    //
    // VA ESCAPADO, NO COMO BYTE CRUDO EN EL FUENTE, y eso no es estilo: un NUL
    // literal dentro del archivo lo convierte en BINARIO para `grep` y para
    // `file`, de modo que `grep -rn "APE-DOCUMENTO-DUPLICADO" src/` no
    // encuentra NADA — este archivo entero, el que escribe el asiento de
    // apertura, desaparece de toda búsqueda de código. Y no hay quien avise:
    // la heurística de binario de git sólo mira los primeros 8 000 bytes y el
    // NUL caía más allá, así que el diff se veía normal en la revisión.
    const clave = `${d.cuenta}\u0000${d.documento}`;
    if (isMemorandum(d.cuenta)) {
      // Not an orphan: the balanza does declare the account, and it is left out.
      documentosInvalidos++;
      findings.push(
        keyedFinding('APE-MEMORANDUM-DOCUMENT', 'bloquea', d.cuenta, 'migration.opening.memorandum_document', {
          document: d.documento,
          account: d.cuenta,
          doctrine: MEMORANDUM_DOCTRINE,
        })
      );
      continue;
    }
    if (!declaradas.has(d.cuenta)) {
      documentosInvalidos++;
      findings.push(
        finding(
          'APE-DOCUMENTO-HUERFANO',
          'bloquea',
          d.cuenta,
          `El documento "${d.documento}" dice colgar de la cuenta "${d.cuenta}", que esta balanza no ` +
            `declara. O el auxiliar y la balanza son de cortes distintos, o el código está mal escrito: ` +
            `en cualquiera de los dos casos, cargarlo posaría dinero donde el archivo no lo declara.`
        )
      );
      continue;
    }
    if (vistos.has(clave)) {
      documentosInvalidos++;
      findings.push(
        finding(
          'APE-DOCUMENTO-DUPLICADO',
          'bloquea',
          d.cuenta,
          `El documento "${d.documento}" de la cuenta "${d.cuenta}" viene dos veces. Dos renglones con ` +
            `el mismo folio se cobran dos veces y se concilian una: no se elige uno, se corrige el ` +
            `auxiliar.`
        )
      );
      continue;
    }
    vistos.add(clave);
    let importe: Decimal;
    try {
      importe = new Decimal(d.importe);
    } catch {
      documentosInvalidos++;
      findings.push(
        finding(
          'APE-DOCUMENTO-IMPORTE',
          'bloquea',
          d.cuenta,
          `El documento "${d.documento}" trae el importe "${d.importe}", que no es una cifra decimal.`
        )
      );
      continue;
    }
    // LA ESCALA DEL AUXILIAR NO SE REDONDEA EN SILENCIO (WIT-02 de #217).
    //
    // `OpeningDocument.importe` viene del llamador, no del XML, así que NO pasa
    // por `LEC-BAL-ESCALA` —el lector sí bloquea ahí—. Sin esta guarda, un
    // "4000.00005" cuadraba el residuo de su cuenta de control EN MEMORIA con
    // precisión completa y `DECIMAL(19,4)` lo redondeaba AL ESCRIBIR: el
    // auxiliar que la carga dio por cuadrado dejaba de estarlo en el mayor, y
    // por una diferencia que nadie nombró.
    //
    // Es el mismo límite y el mismo argumento que el lector: redondear cada uno
    // de ochocientos documentos es exactamente cómo se pierde el peso que esta
    // carga promete cuadrar.
    if (importe.decimalPlaces() > ESCALA_DEL_MAYOR) {
      documentosInvalidos++;
      findings.push(
        finding(
          'APE-DOCUMENTO-ESCALA',
          'bloquea',
          d.cuenta,
          `El documento "${d.documento}" de "${d.cuenta}" trae el importe "${d.importe}", con ` +
            `${importe.decimalPlaces()} decimales, y el mayor guarda ${ESCALA_DEL_MAYOR} ` +
            `(DECIMAL(19,4)). No se redondea en silencio: el auxiliar dejaría de cuadrar con su ` +
            `cuenta de control por una diferencia que nadie nombró.`
        )
      );
      continue;
    }
    // Y EL RANGO, por el otro extremo. Un importe con más enteros de los que
    // caben no se redondea: revienta al escribir, con un error de Postgres en
    // vez de un hallazgo. Se rehúsa aquí, con el folio a la vista.
    if (importe.abs().gte(new Decimal(10).pow(ENTEROS_DEL_MAYOR))) {
      documentosInvalidos++;
      findings.push(
        finding(
          'APE-DOCUMENTO-FUERA-DE-RANGO',
          'bloquea',
          d.cuenta,
          `El documento "${d.documento}" de "${d.cuenta}" trae "${d.importe}", que no cabe en ` +
            `DECIMAL(19,4): el mayor admite ${ENTEROS_DEL_MAYOR} dígitos enteros. Revisa el ` +
            `auxiliar: casi siempre es un separador de miles leído como parte del número.`
        )
      );
      continue;
    }
    if (importe.isZero()) {
      documentosInvalidos++;
      findings.push(
        finding(
          'APE-DOCUMENTO-SIN-SALDO',
          'bloquea',
          d.cuenta,
          `El documento "${d.documento}" de "${d.cuenta}" viene con saldo cero. Un documento saldado no ` +
            `es un renglón del auxiliar de apertura: si se carga, aparece abierto en la antigüedad de ` +
            `saldos y alguien lo va a intentar cobrar.`
        )
      );
      continue;
    }
    if (importe.isNegative()) {
      findings.push(
        finding(
          'APE-DOCUMENTO-CONTRARIO',
          'aviso',
          d.cuenta,
          `El documento "${d.documento}" de "${d.cuenta}" trae ${d.importe}, contrario a la naturaleza ` +
            `de la cuenta. Es legítimo —una nota de crédito o un cobro sin aplicar—, y se dice porque ` +
            `en la antigüedad de saldos va a salir como un saldo a favor.`
        )
      );
    }
    if (d.vencimiento === undefined || d.vencimiento === '') {
      findings.push(
        finding(
          'APE-SIN-VENCIMIENTO',
          'aviso',
          d.cuenta,
          `El documento "${d.documento}" de "${d.cuenta}" no trae vencimiento. Entra igual, y la ` +
            `antigüedad de saldos no lo podrá clasificar por días: para eso hace falta la fecha en la ` +
            `que se hace exigible.`
        )
      );
    }
    const lista = porCuenta.get(d.cuenta) ?? [];
    lista.push(d);
    porCuenta.set(d.cuenta, lista);
  }

  // ── LAS LÍNEAS ──────────────────────────────────────────────────────
  const lines: OpeningLine[] = [];
  const control: ControlAccountPlan[] = [];
  const resultadoAbierto: { code: string; importe: Decimal }[] = [];
  // The memorandum stop already said why: APE-NO-CUADRA must not repeat it.
  let bloqueado = documentosInvalidos > 0 || memorandumInside;

  for (const { f, cuenta } of resueltas) {
    const natur = naturDe(cuenta.normal_balance);
    const declaradoPorLasHijas = deLasHijas.get(f.numCta);
    const residuo = saldoDelMayor(f.saldoFin, natur).minus(declaradoPorLasHijas ?? new Decimal(0));

    // ── LA CUENTA QUE DECLARA MENOS QUE SUS PROPIAS HIJAS ──────────────
    //
    // Bajo la regla del Anexo 24 el saldo de una cuenta de mayor INCLUYE el
    // de sus subcuentas, así que su parte propia no puede correr en contra de
    // su naturaleza: si «105 Clientes» declara 7 000 y su única subcuenta
    // declara 12 000, el residuo son −5 000 de abono sobre una cuenta
    // deudora. El asiento se escribe igual —y sumado el árbol vuelve a dar lo
    // que el archivo decía, así que el cotejo al peso sigue en verde—, y por
    // eso mismo hay que DECIRLO: es la firma de un exportador que entregó los
    // niveles de dos cortes distintos, o que repitió una subcuenta bajo dos
    // padres, y sin este aviso el único rastro sería un abono raro en una
    // cuenta de mayor que nadie vuelve a mirar.
    //
    // Es un AVISO y no un portazo: una cuenta de mayor con movimiento propio
    // contrario a su naturaleza es rara, no imposible, y el archivo se
    // reproduce tal como vino.
    if (declaradoPorLasHijas !== undefined && saldoDelMayor(residuo.toString(), natur).isNegative()) {
      findings.push(
        finding(
          'APE-RESIDUO-CONTRARIO',
          'aviso',
          f.numCta,
          // El SaldoFin va TAL COMO EL ARCHIVO LO DECLARA —en la naturaleza de
          // la cuenta—, que es como quien lee el aviso lo tiene delante.
          `"${f.numCta}" (${cuenta.name}) declara ${f.saldoFin} y sus ` +
            `subcuentas de este mismo archivo declaran ` +
            `${saldoDelMayor(declaradoPorLasHijas.toString(), natur).toFixed(2)}: más que ella. Lo que ` +
            `se le postea es la diferencia, ` +
            `${saldoDelMayor(residuo.toString(), natur).toFixed(2)}, contraria a su naturaleza. Sumado ` +
            `el árbol cuadra con el archivo, pero un mayor que declara menos que sus hijas suele ser ` +
            `un exportador que mezcló dos cortes o que repitió una subcuenta bajo dos padres: ` +
            `compruébalo en el origen antes de dar la migración por buena.`,
          f.fila
        )
      );
    }
    const docs = porCuenta.get(f.numCta) ?? [];
    const { kind, decidio } = resolveSubledgerKind(cuenta, porCodigo);
    /** El antepasado que lo decidió, o `null` si lo decidió ella misma. */
    const heredado = decidio === null || decidio === f.numCta ? null : decidio;

    if (residuo.isZero() && docs.length === 0) {
      // Ni saldo propio ni detalle: la cuenta de mayor cuyo importe está
      // entero en sus hijas. No se postea nada y no es un defecto.
      if (kind !== null) {
        control.push({
          code: f.numCta,
          name: cuenta.name,
          kind,
          residual: '0.0000',
          detalle: '0.0000',
          documentos: 0,
          cubierto: true,
        });
      }
      continue;
    }

    // LAS CUENTAS DE RESULTADO NO SE ARRASTRAN.
    if (TIPOS_DE_RESULTADO.has(cuenta.account_type)) {
      resultadoAbierto.push({ code: f.numCta, importe: residuo });
      bloqueado = true;
      continue;
    }

    // LA CUENTA TIENE QUE PODER RECIBIR EL ASIENTO, y aquí se nombra la cuenta
    // y su bandera. `validateJournalEntry` rechaza la cabecera y la archivada
    // con el asiento entero, pero ya no la cerrada a manuales: since
    // MNE-001-643 it exempts an engine's origin, and `opening_balance` is one.
    // This check is what keeps a closed account out of the opening.
    if (!cuenta.is_active || cuenta.is_header || !cuenta.allow_manual_entries) {
      bloqueado = true;
      findings.push(
        finding(
          'APE-CUENTA-NO-POSTEABLE',
          'bloquea',
          f.numCta,
          `"${f.numCta}" (${cuenta.name}) lleva saldo de apertura y no admite asientos: ` +
            `${!cuenta.is_active ? 'está archivada' : cuenta.is_header ? 'es una cuenta cabecera' : 'tiene los asientos manuales cerrados'}. ` +
            `El saldo existe y hay que posarlo en algún sitio: abre la cuenta, o mueve el saldo a la ` +
            `subcuenta que lo lleve en el origen.`,
          f.fila
        )
      );
      continue;
    }

    if (kind !== null || docs.length > 0) {
      const suma = docs.reduce((a, d) => a.plus(saldoDelMayor(d.importe, natur)), new Decimal(0));
      const cubierto = suma.equals(residuo);

      if (kind !== null) {
        control.push({
          code: f.numCta,
          name: cuenta.name,
          kind,
          residual: saldoDelMayor(residuo.toString(), natur).toFixed(4),
          detalle: saldoDelMayor(suma.toString(), natur).toFixed(4),
          documentos: docs.length,
          cubierto,
        });
      }

      if (kind !== null && docs.length === 0) {
        bloqueado = true;
        findings.push(
          finding(
            kind === 'cxc' ? 'APE-CXC-AGREGADA' : 'APE-CXP-AGREGADA',
            'bloquea',
            f.numCta,
            `"${f.numCta}" (${cuenta.name}) es la cuenta de ${kind === 'cxc' ? 'CLIENTES' : 'PROVEEDORES'} ` +
              `y la balanza sólo trae su TOTAL: ${saldoDelMayor(residuo.toString(), natur).toFixed(2)}. ` +
              `Un total no se cobra ni se paga —se cobra la factura A-123, no «12 000 de clientes»— y ` +
              `cargado como un renglón único deja la conciliación del auxiliar descuadrada por ese ` +
              `importe para siempre: sale en 'ar reconcile' como un asiento manual sobre la cuenta de ` +
              `control, que es la causa número uno de un descuadre que nadie encuentra. Trae el auxiliar ` +
              `documento a documento de esta cuenta y vuelve a correr la carga. No hay bandera que se ` +
              `lo salte: cargar el agregado es escribir el defecto.` +
              // Cuando lo decidió un antepasado hay que DECIRLO: si no, el
              // mensaje afirma que esta cuenta es la de clientes y quien lo
              // lee va a mirar su CodAgrup —que no dice eso— y a pensar que
              // el sistema se equivocó de cuenta.
              (heredado === null
                ? ''
                : ` (Lo es porque cuelga de "${heredado}", que es la que el agrupador identifica como ` +
                  `cuenta de control: ésta no trae un CodAgrup del c_CodAgrup con el que decirlo por ` +
                  `sí misma.)`)
          )
        );
        continue;
      }

      if (!cubierto) {
        bloqueado = true;
        // MNE-001-023: the difference in the account's own nature, and said
        // with its direction. «sobran -1000.00» on a short payable read as a
        // surplus of a negative amount; the stop names what is missing.
        const diferencia = saldoDelMayor(suma.minus(residuo).toString(), natur);
        findings.push(
          finding(
            'APE-DETALLE-NO-CUADRA',
            'bloquea',
            f.numCta,
            `Los ${docs.length} documento(s) de "${f.numCta}" suman ` +
              `${saldoDelMayor(suma.toString(), natur).toFixed(2)} y la balanza declara ` +
              `${saldoDelMayor(residuo.toString(), natur).toFixed(2)} para esa cuenta: ` +
              `${diferencia.isNegative() ? 'faltan' : 'sobran'} ${diferencia.abs().toFixed(2)}. El auxiliar y la balanza del ` +
              `mismo corte tienen que decir lo mismo AL PESO; que no lo digan es un descuadre del ` +
              `origen, y cargarlo lo traería aquí convertido en un misterio.`
          )
        );
        continue;
      }

      for (const d of docs) {
        const enElMayor = saldoDelMayor(d.importe, natur);
        lines.push(lineaDe(cuenta, enElMayor, descripcionDeDocumento(ejercicio, cuenta, d), d));
      }
      continue;
    }

    lines.push(lineaDe(cuenta, residuo, descripcionDeSaldo(ejercicio, cuenta)));
  }

  if (resultadoAbierto.length > 0) {
    const total = resultadoAbierto.reduce((a, r) => a.plus(r.importe), new Decimal(0));
    findings.push(
      finding(
        'APE-RESULTADO-ABIERTO',
        'bloquea',
        undefined,
        `La balanza trae ${resultadoAbierto.length} cuenta(s) de resultado con saldo ` +
          `(${resultadoAbierto
            .slice(0, 8)
            .map((r) => `${r.code} ${r.importe.toFixed(2)}`)
            .join(', ')}${resultadoAbierto.length > 8 ? ', …' : ''}; neto ${total.toFixed(2)} en el eje ` +
          `deudor). Un ejercicio nuevo no abre con ingresos ni con gastos: el resultado del anterior ya ` +
          `está en el capital, y volver a cargarlo lo cuenta dos veces y estrena el estado de resultados ` +
          `del año con las cifras del año pasado. Cierra el ejercicio en el sistema de origen y trae su ` +
          `balanza de CIERRE (Mes 13), que es la que ya lleva el resultado llevado a capital.`
      )
    );
  }

  const totalDebe = lines.reduce((a, l) => a.plus(l.debit ?? 0), new Decimal(0));
  const totalHaber = lines.reduce((a, l) => a.plus(l.credit ?? 0), new Decimal(0));

  if (!bloqueado && lines.length === 0) {
    findings.push(
      finding(
        'APE-SIN-IMPORTES',
        'bloquea',
        undefined,
        `La balanza no declara ni un saldo distinto de cero, así que no hay apertura que cargar. Un ` +
          `asiento sin renglones no se puede postear, y decir que la carga tuvo éxito sería informar de ` +
          `un efecto que no existe.`
      )
    );
    bloqueado = true;
  }

  // EL CANDADO DEL «AL PESO»: el asiento cuadra solo o no se escribe.
  if (!bloqueado && !totalDebe.equals(totalHaber)) {
    bloqueado = true;
    findings.push(
      finding(
        'APE-NO-CUADRA',
        'bloquea',
        undefined,
        `El asiento de apertura no cuadra: ${totalDebe.toFixed(2)} al debe contra ` +
          `${totalHaber.toFixed(2)} al haber, ${totalDebe.minus(totalHaber).toFixed(2)} de diferencia. ` +
          `No se pone una cuenta puente: esta diferencia ES la del libro de origen —su activo no iguala ` +
          `a su pasivo más capital— y un plug la escondería dentro de esta contabilidad en vez de ` +
          `enseñarla. Cuádrala allá y vuelve a exportar.`
      )
    );
  }

  return {
    fecha: ejercicio.startDate,
    ejercicio: ejercicio.yearNumber,
    lines,
    totalDebe: totalDebe.toFixed(4),
    totalHaber: totalHaber.toFixed(4),
    control,
    findings,
    excluded,
    puedeCargarse: !bloqueado && findings.every((f) => f.severidad !== 'bloquea'),
  };
}

/** Un importe del mayor convertido en renglón: el signo elige el lado. */
function lineaDe(
  cuenta: OpeningAccountRow,
  enElMayor: Decimal,
  description: string,
  documento?: OpeningDocument
): OpeningLine {
  const positivo = enElMayor.isPositive();
  return {
    code: cuenta.code,
    accountId: cuenta.id,
    debit: positivo ? enElMayor.toFixed(4) : null,
    credit: positivo ? null : enElMayor.negated().toFixed(4),
    description,
    ...(documento === undefined ? {} : { documento }),
  };
}

function descripcionDeSaldo(ejercicio: OpeningExercise, cuenta: OpeningAccountRow): string {
  return `Apertura ${ejercicio.yearNumber} · ${cuenta.code} ${cuenta.name}`;
}

function descripcionDeDocumento(
  ejercicio: OpeningExercise,
  cuenta: OpeningAccountRow,
  d: OpeningDocument
): string {
  // El folio y la contraparte van EN LA LÍNEA, no en el asiento: el auxiliar
  // de cuenta y subcuenta del Anexo 24 se arma de los renglones, y un renglón
  // que dice «Apertura» y nada más es indistinguible de los otros ochocientos.
  const vence = d.vencimiento === undefined || d.vencimiento === '' ? '' : ` · vence ${d.vencimiento}`;
  const uuid = d.uuid === undefined || d.uuid === '' ? '' : ` · UUID ${d.uuid}`;
  return `Apertura ${ejercicio.yearNumber} · ${cuenta.code} · ${d.documento} · ${d.contraparte} · ${d.fecha}${vence}${uuid}`;
}

// ============================================================
// LA ENVOLTURA DE E/S
// ============================================================

export interface ImportOpeningBalanceOptions {
  entityId: string;
  /**
   * El texto de la BalanzaComprobacion, tal como salió del sistema de origen.
   * MNE-001-954: as a Buffer, the file's bytes, which a load keeps with their sha256.
   */
  xml: string | Buffer;
  userId: string;
  /** El auxiliar abierto de las cuentas de control, documento a documento. */
  documentos?: readonly OpeningDocument[];
  /** MNE-001-865: the balances in another currency, per account (`--foreign-balances`). */
  foreignBalances?: readonly OpeningAccountOrigin[];
  /**
   * The CatalogoCuentas XML of the same migration (`--chart`): its memorandum
   * accounts (8xx) get no line in the entry and are named with the source figure.
   */
  chartXml?: string;
  /**
   * El ejercicio que se abre. Por omisión se BUSCA: el que empieza el día
   * siguiente al corte del archivo. Nombrarlo a mano no salta el candado —el
   * plan compara las dos fechas y bloquea si no coinciden—; sirve para que el
   * mensaje diga qué ejercicio se pidió.
   */
  fiscalYearId?: string;
  /** Corre todo y NO escribe. */
  dryRun?: boolean;
  /** Por qué se carga. Va a `audit_log.reason`. */
  reason?: string | null;
}

/**
 * The panel key that decides whether the load posts or leaves a draft
 * (MNE-001-099 · #220). The owner's decision of 2026-09-26: posting is the
 * default; `borrador` leaves a draft that `entry post` applies, and whose
 * lines and date nobody edits (`updateDraftEntry`).
 */
export const OPENING_LOAD_MODE_POLICY_KEY = 'apertura_modo_de_carga';

/**
 * The panel key for a payable document of `--subledger` that does not say
 * its IVA rate (MNE-001-023); `openingPayableIvaPolicy` (ap/opening-bills.ts)
 * reads its answer.
 */
export const OPENING_PAYABLE_IVA_POLICY_KEY = 'opening_payable_iva';

/**
 * Its twin for a receivable document (MNE-001-946);
 * `openingReceivableIvaPolicy` (ar/opening-invoices.ts) reads its answer.
 */
export const OPENING_RECEIVABLE_IVA_POLICY_KEY = 'opening_receivable_iva';

/**
 * The rate of a balance of `--foreign-balances` (MNE-001-865);
 * `openingFxRatePolicy` (accounting/opening-fx-origin.ts) reads its answer.
 * Declared here, beside its reader's call.
 */
export const OPENING_FX_RATE_POLICY_KEY = 'opening_fx_rate';

/** `post` unless the key says exactly `borrador`: an unknown value falls to the default. */
export type OpeningLoadMode = 'post' | 'draft';

export interface OpeningBalanceReport extends OpeningPlan {
  entityId: string;
  /** El RFC de la entidad, que es el que el archivo tuvo que traer. */
  rfc: string;
  /** Ejercicio y mes que declara el archivo de origen. */
  origenAnio: string;
  origenMes: string;
  dryRun: boolean;
  /** The entry's date: the cutoff, last day of the year it closes (MNE-001-1216). */
  entryDate: string;
  /** Cuántos nodos `Ctas` traía el archivo, defectuosos incluidos. */
  filasLeidas: number;
  /** What `apertura_modo_de_carga` said: posted, or left as a draft. */
  loadMode: OpeningLoadMode;
  /** The entry written (posted, or a draft under `loadMode: 'draft'`), or `null`. */
  asiento: { id: string; entry_number: string } | null;
  escrito: boolean;
  /** Customer invoices this load creates (or created) in the AR subledger; under `draft`, those `entry post` will create (#1510). */
  arInvoices: number;
  /** Vendor bills this load creates (or created) in the AP subledger (MNE-001-023); under `draft`, at `entry post`. */
  apBills: number;
}

/**
 * Lee la balanza, planea la apertura y la postea — or, when
 * `apertura_modo_de_carga` is `borrador`, leaves it as a draft for `entry post`.
 *
 * LANZA cuando la petición es imposible —la entidad no existe o no es de este
 * inquilino, el archivo no es una balanza, el RFC es de otro contribuyente, o
 * no hay ejercicio que empiece el día siguiente al corte—. Eso no es un
 * hallazgo de la carga: es el acto equivocado.
 *
 * NO lanza por lo demás: devuelve el informe con `escrito: false` y todo
 * nombrado, para que quien lo llame pueda imprimirlo entero y elegir el código
 * de salida.
 */
export async function importOpeningBalance(
  ctx: PolicyContext,
  opts: ImportOpeningBalanceOptions
): Promise<OpeningBalanceReport> {
  // EL INQUILINO ACOTA DENTRO DEL SQL, no ordena. Un id de entidad de otro
  // inquilino no devuelve fila, y no hay rama donde eso se confunda con «no
  // existe».
  const entidad = await query<{
    tax_id: string; tax_id_type: string; name: string; incorporation_country: string; functional_currency?: string;
  }>(
    `SELECT tax_id, tax_id_type, name, incorporation_country, functional_currency
       FROM legal_entities
      WHERE id = $1 AND tenant_id = $2`,
    [opts.entityId, ctx.tenantId]
  );
  const fila = entidad.rows[0];
  if (fila === undefined) {
    throw new ValidationError(`La entidad ${opts.entityId} no existe en este inquilino.`);
  }
  assertSatTaxpayer(fila, 'balanza');
  const rfc = fila.tax_id.trim().toUpperCase();

  const source = sourceFileOf(opts.xml);
  const lectura = readBalanzaComprobacion(sourceText(opts.xml));
  if (lectura.header.rfc !== rfc) {
    throw new ValidationError(
      `La balanza es del RFC ${lectura.header.rfc} y "${fila.name}" es ${rfc}. No se carga: posar los ` +
        `saldos de otro contribuyente mezcla dos contabilidades en una entidad, y separarlas después ` +
        `exige saber cuál era cuál cuenta por cuenta.`
    );
  }

  // Third-party input, refused before anything else is read or written.
  const chart = opts.chartXml === undefined ? undefined : readMigrationChart(opts.chartXml, rfc);

  const ejercicio = await ejercicioDeApertura(opts.entityId, lectura, opts.fiscalYearId);
  const closingDay = cutoffDayBefore(ejercicio.startDate);

  const cuentas = await loadOpeningAccounts(opts.entityId);

  const planned = planOpeningBalance(
    lectura,
    cuentas,
    opts.documentos ?? [],
    ejercicio,
    chart
  );

  // MNE-001-865: the origin of each balance in another currency, an account's
  // or an open document's, at the rate `opening_fx_rate` says. Neither the key
  // nor a rate is read when nothing states one.
  const origins = opts.foreignBalances ?? [];
  const functionalCurrency = fila.functional_currency ?? DEFAULT_FUNCTIONAL_CURRENCY;
  const foreignDocuments = (opts.documentos ?? []).filter((d) => statesOrigin(d, functionalCurrency));
  const fxPolicy =
    origins.length === 0 && foreignDocuments.length === 0
      ? 'implied_by_book_value'
      : openingFxRatePolicy(
          (await getPolicy({ tenantId: ctx.tenantId, entityId: opts.entityId }, OPENING_FX_RATE_POLICY_KEY)).value
        );
  const cutoffRates: ReadonlyMap<string, CutoffRate> =
    fxPolicy === 'closing_rate_at_cutoff'
      ? await readCutoffRates(
          { tenantId: ctx.tenantId, entityId: opts.entityId },
          originCurrencies([...origins, ...foreignDocuments], functionalCurrency),
          functionalCurrency,
          cutoffDay(lectura.header.anio, lectura.header.mes)
        )
      : new Map();
  const fxContext = { functionalCurrency, policy: fxPolicy, cutoffRates };
  const fxAccounts = applyAccountOrigins(planned, origins, fxContext);
  const fxDocuments = applyDocumentOrigins(fxAccounts.lines, fxContext);
  const fx = { lines: fxDocuments.lines, findings: [...fxAccounts.findings, ...fxDocuments.findings] };
  const plan: OpeningPlan = { ...planned, lines: fx.lines };

  // LA IDEMPOTENCIA VA POR EL ASIENTO QUE YA EXISTE, no por una bandera: dos
  // corridas de la apertura duplicarían todos los saldos de golpe, que es el
  // accidente más caro que esta superficie puede tener.
  const anterior = await standingOpening(opts.entityId, ejercicio.startDate, closingDay);
  const loadMode: OpeningLoadMode =
    (await getPolicy({ tenantId: ctx.tenantId, entityId: opts.entityId }, OPENING_LOAD_MODE_POLICY_KEY))
      .value === 'borrador'
      ? 'draft'
      : 'post';

  // MNE-001-022: the receivable documents also become invoices, so that
  // `ar reconcile` sees the subledger behind the control balance.
  // MNE-001-023: the mirror for the payable documents. Planned under both
  // modes, so whatever stops a posted load stops a draft one too (#1510).
  const arPlanned = await prepareOpeningInvoices(
    opts.entityId,
    plan,
    openingReceivableIvaPolicy(
      (await getPolicy({ tenantId: ctx.tenantId, entityId: opts.entityId }, OPENING_RECEIVABLE_IVA_POLICY_KEY)).value
    )
  );
  const apPlanned = await prepareOpeningBills(
    opts.entityId,
    plan,
    openingPayableIvaPolicy(
      (await getPolicy({ tenantId: ctx.tenantId, entityId: opts.entityId }, OPENING_PAYABLE_IVA_POLICY_KEY)).value
    )
  );
  // In draft mode the load writes none of them: an invoice hanging from a
  // draft would be collectable before its balance is in the ledger. The plan
  // is kept on the draft, and `entry post` writes it (opening-draft-documents.ts).
  const arInvoicePlan = loadMode === 'post' ? arPlanned : nothingWrittenAtLoad(arPlanned);
  const apBillPlan = loadMode === 'post' ? apPlanned : nothingWrittenAtLoad(apPlanned);
  const subledgerFindings = [
    ...fx.findings,
    ...arInvoicePlan.findings,
    ...apBillPlan.findings,
    ...(loadMode === 'draft' ? documentsOnPostNotices(arPlanned, apPlanned) : []),
  ];
  // MNE-001-1216: what stops the opening from closing the year before.
  const priorYear = await priorYearFindings(opts.entityId, closingDay);
  const findings: OpeningFinding[] = [...plan.findings, ...subledgerFindings, ...priorYear];
  let puedeCargarse = plan.puedeCargarse && [...subledgerFindings, ...priorYear].every((x) => x.severidad !== 'bloquea');
  if (anterior !== undefined) {
    puedeCargarse = false;
    // A draft holds the 081 slot too: two drafts posted one after the other
    // would double every balance just the same.
    const draft = anterior.status === 'draft';
    findings.push(
      finding(
        'APE-YA-CARGADA',
        'bloquea',
        undefined,
        `Esta entidad ya tiene una apertura ${draft ? 'en borrador' : 'posteada'} el ` +
          `${anterior.entry_date}: el asiento ${anterior.entry_number}. Cargarla otra vez DUPLICARÍA ` +
          `todos los saldos de una sola vez. ` +
          (draft
            ? `Aplícala con \`mnemosine entry post ${anterior.entry_number}\`, o anúlala con \`entry void\` ` +
              `y vuelve a correr ésta.`
            : `Si aquélla estaba mal, anúlala primero —queda el rastro de quién y por qué— y vuelve a ` +
              `correr ésta.`)
      )
    );
  }

  const base: OpeningBalanceReport = {
    ...plan,
    findings,
    puedeCargarse,
    entityId: opts.entityId,
    rfc,
    origenAnio: lectura.header.anio,
    origenMes: lectura.header.mes,
    dryRun: opts.dryRun === true,
    entryDate: closingDay,
    filasLeidas: lectura.rowsLeidas,
    loadMode,
    asiento: null,
    escrito: false,
    arInvoices: arPlanned.drafts.length,
    apBills: apPlanned.drafts.length,
  };

  if (!puedeCargarse || opts.dryRun === true) return base;

  const fechaDelAsiento = new Date(`${closingDay}T00:00:00`);
  // Under the load's own tenant, checked against the entity above (MNE-001-1175
  // refuses a year created under another tenant's context).
  await withTenant(ctx.tenantId, () => ensurePriorYear(opts.entityId, ejercicio.yearNumber - 1, opts.userId));
  // EL `SELECT` DE ARRIBA ES EL DIAGNÓSTICO; LA GARANTÍA ES EL ÍNDICE (WIT-01
  // de #217). Aquella consulta vive FUERA de esta transacción, así que entre
  // ella y el INSERT cabe otra corrida entera: las dos verían cero filas, las
  // dos postearían, y los saldos de apertura quedarían duplicados de una sola
  // vez. La 081 pone `uq_je_apertura_por_entidad_y_fecha` detrás; aquí se
  // traduce su rechazo a la MISMA respuesta que habría dado el diagnóstico,
  // para que quien pierda la carrera reciba un informe y no una excepción de
  // Postgres.
  let asiento: { id: string; entry_number: string };
  try {
    asiento = await withTransaction(async (client) => {
    const tenantId = await tenantDe(client, opts.entityId);
    const entry = await createJournalEntry(
      opts.entityId,
      fechaDelAsiento,
      // AJUSTE, no 'standard': la apertura no es una operación del negocio,
      // es el arrastre de un libro anterior, y el tipo tiene que decirlo para
      // quien lea el diario dentro de dos años.
      JournalEntryType.ADJUSTING,
      `Saldos de apertura del ejercicio ${ejercicio.yearNumber} · BalanzaComprobacion ` +
        `${lectura.header.anio}-${lectura.header.mes} del sistema anterior`,
      plan.lines.map((l) => ({
        account_id: l.accountId,
        debit_amount: l.debit,
        credit_amount: l.credit,
        description: l.description,
        // MNE-001-865: the engine checks foreign × rate against the line, to the cent.
        ...(l.origin === undefined
          ? {}
          : {
              currency_code: l.origin.currency,
              foreign_debit: l.debit === null ? null : l.origin.foreignAmount,
              foreign_credit: l.credit === null ? null : l.origin.foreignAmount,
              exchange_rate: l.origin.exchangeRate,
            }),
      })),
      opts.userId,
      {
        // `source_type` propio: es lo que permite encontrar la apertura entre
        // veinte mil asientos, y lo que hace idempotente esta superficie.
        sourceType: 'opening_balance',
        reference: `${rfc}${lectura.header.anio}${lectura.header.mes}B`,
        // Under `borrador` the entry is born a draft and `entry post` applies
        // it later, through the same ledger door as any other draft.
        autoPost: loadMode === 'post',
        client,
      }
    );
    // #1510: what `entry post` will write into the subledgers, kept on the draft.
    if (loadMode === 'draft') {
      await keepDraftOpeningDocuments(client, opts.entityId, entry.id, { ar: arPlanned, ap: apPlanned });
    }

    // El rastro de la CARGA, distinto del rastro del asiento: aquél dice qué
    // se posteó, éste de qué archivo salió y con cuánto detalle de auxiliar.
    await registrarAuditoria(client, {
      tenantId,
      legalEntityId: opts.entityId,
      userId: opts.userId,
      action: 'create',
      entityType: 'opening_balance',
      entityId: entry.id,
      oldValues: null,
      newValues: {
        entity_id: opts.entityId,
        fiscal_year: ejercicio.yearNumber,
        entry_date: closingDay,
        origen: `xml-sat:BalanzaComprobacion:${lectura.header.anio}-${lectura.header.mes}`,
        // MNE-001-954: the key to the file's bytes in migration_source_files.
        source_sha256: source.sha256,
        rfc,
        cuentas: plan.lines.length,
        documentos_de_auxiliar: plan.lines.filter((l) => l.documento !== undefined).length,
        ar_invoices: arPlanned.drafts.length,
        ap_bills: apPlanned.drafts.length,
        total_debe: plan.totalDebe,
        total_haber: plan.totalHaber,
        load_mode: loadMode === 'draft' ? 'borrador' : 'contabilizar',
        // An exclusion that is not written down is a difference someone hid.
        memorandum_excluded: plan.excluded,
        // MNE-001-865: each origin and the rate `opening_fx_rate` gave it.
        foreign_balances: plan.lines.flatMap((l) =>
          l.origin === undefined
            ? []
            : [{ code: l.code, ...(l.documento === undefined ? {} : { document: l.documento.documento }), ...l.origin }]
        ),
        ...(origins.length === 0 && foreignDocuments.length === 0 ? {} : { opening_fx_rate: fxPolicy }),
      },
      reason: opts.reason ?? null,
    });
    // MNE-001-954: the file this opening was built from, kept once per entity,
    // under the tenant the entity query above bound it to.
    await archiveSourceFile(client, { tenantId: ctx.tenantId, entityId: opts.entityId }, 'trial_balance', source, opts.userId);
    await writeOpeningInvoices(client, opts.entityId, opts.userId, entry.id, arInvoicePlan);
    await writeOpeningBills(client, opts.entityId, opts.userId, entry.id, apBillPlan);
    // A draft seals its year when `entry post` applies it (opening-draft-documents.ts).
    if (loadMode === 'post') await sealYearOfOpening(client, opts.entityId, entry.id, opts.userId);

    return entry;
    });
  } catch (e) {
    // MNE-001-1216: the winner may also have sealed the year before this one
    // reached it, and then its month refuses the entry instead of the index.
    if (!esAperturaDuplicada(e) && (await standingOpening(opts.entityId, ejercicio.startDate, closingDay)) === undefined) {
      throw e;
    }
    // Perdimos la carrera: otra corrida posteó la apertura de esta entidad y
    // esta fecha mientras ésta calculaba. No es un error del operador ni un
    // fallo del sistema —es la defensa funcionando—, así que se contesta con
    // el mismo hallazgo que el diagnóstico habría dado y NADA queda escrito:
    // la transacción entera se deshizo sola.
    return {
      ...base,
      puedeCargarse: false,
      findings: [
        ...base.findings,
        finding(
          'APE-YA-CARGADA',
          'bloquea',
          undefined,
          `Otra carga posteó la apertura de esta entidad el ${closingDay} mientras ésta ` +
            `calculaba, así que ésta no escribió nada. Vuelve a consultarla: si aquélla estaba mal, ` +
            `anúlala —queda el rastro de quién y por qué— y corre ésta otra vez.`
        ),
      ],
    };
  }

  // La atestación mira el asiento YA confirmado, así que se lanza después del
  // commit: dentro de la transacción leería una fila que todavía no existe.
  // A draft is attested by `postJournalEntry` when it is applied, not here.
  if (loadMode === 'post') attestEntryAsync(ctx.tenantId, opts.entityId, asiento.id);

  return {
    ...base,
    asiento: { id: asiento.id, entry_number: asiento.entry_number },
    escrito: true,
  };
}

/**
 * The migration's CatalogoCuentas as `--chart` hands it over (MNE-001-419).
 * It decides which rows stay out of the footing, so it is refused wherever
 * `chart import` would not plan on it: another taxpayer's file, a blocking
 * reading finding, or a SubCtaDe cycle. The reader itself throws on malformed
 * XML and on a root that is not <Catalogo>.
 */
function readMigrationChart(xml: string, rfc: string): readonly CatalogFileRow[] {
  const chart = readCtaCatalogo(xml);
  if (chart.header.rfc !== rfc) {
    throw new ValidationError({
      key: 'migration.chart_option.other_rfc',
      params: { fileRfc: chart.header.rfc, entityRfc: rfc },
    });
  }
  const blocking = chart.findings.filter((f) => f.severidad === 'bloquea');
  if (blocking.length > 0) {
    throw new ValidationError({
      key: 'migration.chart_option.not_importable',
      params: { findings: blocking.map((f) => `${f.regla}: ${f.mensaje}`).join(' · ') },
    });
  }
  const cycle = rowsInAHierarchyCycle(chart.rows);
  if (cycle.length > 0) {
    throw new ValidationError({
      key: 'migration.chart_option.hierarchy_cycle',
      params: { rows: cycle.map((r) => `"${r.numCta}"`).join(', ') },
    });
  }
  return chart.rows;
}

/** A ledger account whose declared figure holds memorandum money that does not net to zero. */
interface MemorandumInsideAccount {
  account: string;
  /** Its top memorandum rows, each with the figure the source declares. */
  rows: { code: string; amount: string }[];
  /** Their sum on the ledger axis (debit positive). */
  net: string;
}

/**
 * MEMORANDUM MONEY INSIDE A LEDGER ACCOUNT (#621, owner's answer 3).
 *
 * The source declares each account with its subaccounts inside, so a
 * memorandum row that hangs from a ledger account is inside that account's
 * figure. Unless those rows net to zero there, leaving them out leaves their
 * money on the balance sheet, under the parent's name.
 *
 * Each memorandum row climbs THE SOURCE'S tree to its nearest declared
 * ancestor. Only a row whose ancestor is not memorandum is summed: a
 * memorandum subtree counts once, by its top row, because that row already
 * declares the levels below it.
 */
function memorandumInsideLedgerAccounts(
  rows: readonly BalanceFileRow[],
  isMemorandum: (code: string) => boolean,
  parentOf: ReadonlyMap<string, string | null>,
  natureOf: ReadonlyMap<string, Natur>
): MemorandumInsideAccount[] {
  const declared = new Set(rows.map((r) => r.numCta));
  const inside = new Map<string, { rows: { code: string; amount: string }[]; net: Decimal }>();
  for (const r of rows) {
    if (!isMemorandum(r.numCta)) continue;
    const holder = antepasadoDeclarado(r.numCta, parentOf, declared);
    if (holder === null || isMemorandum(holder)) continue;
    const held = inside.get(holder) ?? { rows: [], net: new Decimal(0) };
    held.rows.push({ code: r.numCta, amount: new Decimal(r.saldoFin).toFixed(ESCALA_DEL_MAYOR) });
    // A code the walk marks is in the entity or in the catalog, so it has a nature.
    held.net = held.net.plus(saldoDelMayor(r.saldoFin, natureOf.get(r.numCta)!));
    inside.set(holder, held);
  }
  return [...inside]
    .filter(([, held]) => !held.net.isZero())
    .map(([account, held]) => ({ account, rows: held.rows, net: held.net.toFixed(ESCALA_DEL_MAYOR) }));
}

/**
 * THE SOURCE'S tree and natures: ours, overwritten by what the catalog
 * declares. The source added up its figures on ITS tree, so that is the one
 * the inside-account rule climbs.
 */
function sourceTree(
  accounts: readonly { code: string; parent_code: string | null; normal_balance: string }[],
  chart: readonly CatalogFileRow[]
): { parentOf: Map<string, string | null>; natureOf: Map<string, Natur> } {
  const parentOf = new Map<string, string | null>(accounts.map((a) => [a.code, a.parent_code]));
  const natureOf = new Map(accounts.map((a) => [a.code, naturDe(a.normal_balance)]));
  for (const c of chart) {
    parentOf.set(c.numCta, c.subCtaDe);
    natureOf.set(c.numCta, c.natur);
  }
  return { parentOf, natureOf };
}

export interface OpeningCheckReport {
  entityId: string;
  /** The day the opening lands on: the one after the file's cutoff. */
  asOf: string;
  comparison: BalanceComparison;
}

/**
 * THE PENNY CHECK AS AN ACT, not only as a test (`opening-balance check`).
 *
 * Reads the source trial balance and compares its SaldoFin, account by
 * account and rolled up the tree, against OUR ledger on the day the opening
 * lands. Writes nothing. Memorandum accounts stay out of the footing and are
 * reported as excluded (#219, `MEMORANDUM_DOCTRINE`): the ones the caller
 * names, and with `chartXml` every source or ledger code that the walk of
 * `chart import` marks on the migration's catalog (`memorandumClassifier`).
 * With `chartXml` it also REFUSES, before comparing, a source that hangs
 * memorandum money inside a ledger account (`memorandumInsideLedgerAccounts`).
 *
 * NOTE: reversal pairs are left out on both sides —the reversed entry
 * (`reversed_by_entry_id`) and its mirror (`reverses_entry_id`)—. A reversed
 * opening stays 'posted' dated on the opening day while its mirror is dated
 * the day it was voided, so counting the original "as of" the opening day
 * would double every balance right after a legitimate reload (087).
 */
export async function checkOpeningBalance(
  ctx: PolicyContext,
  opts: {
    entityId: string;
    xml: string;
    /**
     * Source codes that are memorandum accounts (8xx). They do not migrate
     * (#219), so they are left out of the footing and named as excluded
     * instead of reported as missing from our chart.
     */
    memorandumCodes?: readonly string[];
    /** The CatalogoCuentas XML of the same migration (`--chart`). */
    chartXml?: string;
  }
): Promise<OpeningCheckReport> {
  const entity = await query<{ tax_id: string }>(
    `SELECT tax_id FROM legal_entities WHERE id = $1 AND tenant_id = $2`,
    [opts.entityId, ctx.tenantId]
  );
  const row = entity.rows[0];
  if (row === undefined) {
    throw new ValidationError(`La entidad ${opts.entityId} no existe en este inquilino.`);
  }
  const source = readBalanzaComprobacion(opts.xml);
  const rfc = row.tax_id.trim().toUpperCase();
  if (source.header.rfc !== rfc) {
    throw new ValidationError(
      `La balanza es del RFC ${source.header.rfc} y la entidad es ${rfc}: no hay nada que cotejar.`
    );
  }
  const chart = opts.chartXml === undefined ? null : readMigrationChart(opts.chartXml, rfc);
  const asOf = dayAfterCutoff(source.header.anio, source.header.mes);
  const ledger = await queryLedgerNetsWithoutReversalPairs(opts.entityId, asOf);
  const memorandum = new Set(opts.memorandumCodes ?? []);
  if (chart !== null) {
    const isMemorandum = memorandumClassifier(chart, ledger);
    const { parentOf, natureOf: sourceNature } = sourceTree(ledger, chart);
    const inside = memorandumInsideLedgerAccounts(source.rows, isMemorandum, parentOf, sourceNature);
    if (inside.length > 0) {
      const detail = inside
        .map((a) => `${a.account}: ${a.rows.map((r) => `${r.code} ${r.amount}`).join(' + ')} = ${a.net}`)
        .join('; ');
      throw new ValidationError(
        { key: 'migration.check.memorandum_inside_account', params: { detail, doctrine: MEMORANDUM_DOCTRINE } },
        undefined,
        { accounts: inside }
      );
    }
    for (const code of [...source.rows.map((r) => r.numCta), ...ledger.map((r) => r.code)]) {
      if (isMemorandum(code)) memorandum.add(code);
    }
  }
  const shapes = shapesFromRows(ledger);
  // Ours, rolled up the tree by THE roll-up (#323), since both sides of
  // compareToSource declare each ledger account with its subaccounts inside,
  // then written like a file row: each balance in the account's own nature.
  const rolled = rollUpTrialBalanceRows(
    ledger.map((r) => ({
      account_id: r.id,
      account_code: r.code,
      account_name: r.code,
      account_type: r.normal_balance,
      debit_total: '0',
      credit_total: '0',
      ending_balance: r.net,
    })),
    await queryAccountAncestry(opts.entityId)
  );
  const natureOf = new Map(ledger.map((r) => [r.code, naturDe(r.normal_balance)]));
  const ours: BalanceFileRow[] = rolled.map((r, i) => ({
    fila: i + 1,
    numCta: r.account_code,
    saldoIni: '0',
    debe: '0',
    haber: '0',
    saldoFin: saldoDelMayor(r.ending_balance, natureOf.get(r.account_code)!).toFixed(ESCALA_DEL_MAYOR),
  }));
  return {
    entityId: opts.entityId,
    asOf,
    comparison: compareToSource(source.rows, ours, shapes, 'SaldoFin', memorandum),
  };
}

/**
 * The entity's standing opening of this year, if any. Both days: one loaded
 * before MNE-001-1216 is dated on the first day of the year it opens, one
 * loaded since on the day before.
 */
async function standingOpening(
  entityId: string,
  startDate: string,
  closingDay: string
): Promise<{ entry_number: string; status: string; entry_date: string } | undefined> {
  const r = await query<{ entry_number: string; status: string; entry_date: string }>(
    `SELECT entry_number, status, entry_date::text AS entry_date
       FROM journal_entries
      WHERE entity_id = $1 AND source_type = 'opening_balance'
        AND entry_date IN ($2::date, $3::date) AND status <> 'void'
        AND reversed_by_entry_id IS NULL
      LIMIT 1`,
    [entityId, startDate, closingDay]
  );
  return r.rows[0];
}

/**
 * ¿Es este error el índice de apertura diciendo que ya hay una?
 *
 * Se mira el NOMBRE del índice y no sólo el código 23505: en la misma
 * transacción se insertan también las líneas y la cabecera, y confundir
 * cualquier choque de unicidad con «ya estaba cargada» convertiría un defecto
 * distinto en un mensaje tranquilizador.
 */
function esAperturaDuplicada(e: unknown): boolean {
  const err = e as { code?: string; constraint?: string; message?: string };
  return (
    err?.code === '23505' &&
    (err.constraint === 'uq_je_apertura_por_entidad_y_fecha' ||
      (err.message ?? '').includes('uq_je_apertura_por_entidad_y_fecha'))
  );
}

/**
 * El ejercicio que empieza el día SIGUIENTE al corte del archivo.
 *
 * Aquí es donde la regla «inicio de ejercicio» deja de ser un comentario: la
 * fecha no se elige, se busca, y si no existe un ejercicio que empiece ese día
 * no hay asiento que escribir. Se nombran los ejercicios que la entidad SÍ
 * tiene, porque el error real casi siempre es que falta crear el nuevo.
 */
async function ejercicioDeApertura(
  entityId: string,
  lectura: BalanceFileRead,
  fiscalYearId?: string
): Promise<OpeningExercise> {
  if (fiscalYearId !== undefined) {
    const r = await query<{ id: string; year_number: number; start_date: string }>(
      `SELECT id, year_number, start_date::text AS start_date
         FROM fiscal_years WHERE id = $1 AND entity_id = $2`,
      [fiscalYearId, entityId]
    );
    const e = r.rows[0];
    if (!e) {
      throw new ValidationError(
        `El ejercicio ${fiscalYearId} no existe o no es de esta entidad. La apertura no cruza entidades.`
      );
    }
    return { id: e.id, yearNumber: e.year_number, startDate: e.start_date };
  }

  const inicio = dayAfterCutoff(lectura.header.anio, lectura.header.mes);
  const r = await query<{ id: string; year_number: number; start_date: string }>(
    `SELECT id, year_number, start_date::text AS start_date
       FROM fiscal_years WHERE entity_id = $1 AND start_date = $2::date`,
    [entityId, inicio]
  );
  const e = r.rows[0];
  if (e) return { id: e.id, yearNumber: e.year_number, startDate: e.start_date };

  const todos = await query<{ year_number: number; start_date: string }>(
    `SELECT year_number, start_date::text AS start_date
       FROM fiscal_years WHERE entity_id = $1 ORDER BY start_date`,
    [entityId]
  );
  throw new ValidationError(
    `La balanza cierra el corte ${lectura.header.anio}-${lectura.header.mes}, así que la apertura va ` +
      `al ${inicio}, y esta entidad no tiene ningún ejercicio que empiece ese día` +
      (todos.rows.length === 0
        ? ` (no tiene ninguno). Crea el ejercicio y sus periodos antes de cargar la apertura: sin ` +
          `periodo abierto no hay dónde postear.`
        : ` (tiene: ${todos.rows.map((t) => `${t.year_number} desde ${t.start_date}`).join(', ')}). ` +
          `Crea el ejercicio que arranca ese día, o trae la balanza del cierre del ejercicio anterior ` +
          `al que quieres abrir.`)
  );
}

/**
 * El informe en texto. Quien migra necesita ver QUÉ entró y qué no antes de
 * confiar en el sistema, y lo está mirando en una terminal.
 *
 * `translate` is the surface's `t()`: it writes the one line here that has a
 * key. The findings come already rendered, by `localizeOpeningReport`.
 */
export function renderOpeningBalanceReport(r: OpeningBalanceReport, translate: Translate = unrendered): string {
  const l: string[] = [];
  l.push(
    `Apertura del ejercicio ${r.ejercicio} · RFC ${r.rfc} · desde la balanza ${r.origenAnio}-${r.origenMes}`
  );
  l.push(`  Asiento al ${r.entryDate} · ${r.filasLeidas} filas leídas · ${r.lines.length} renglones`);
  l.push(`  Debe ${r.totalDebe} · Haber ${r.totalHaber}`);
  if (r.excluded.length > 0) {
    l.push(`  ${translate('migration.opening.memorandum_excluded_header', { doctrine: MEMORANDUM_DOCTRINE })}`);
    for (const x of r.excluded) l.push(`    ${x.code} ${x.amount}`);
  }
  const withOrigin = r.lines.filter((x) => x.origin !== undefined);
  if (withOrigin.length > 0) {
    l.push(`  ${translate('migration.opening.fx_origin_header', {})}`);
    for (const x of withOrigin) {
      const where = x.documento === undefined ? x.code : `${x.code} ${x.documento.documento}`;
      l.push(`    ${where} · ${x.origin?.currency} ${x.origin?.foreignAmount} × ${x.origin?.exchangeRate} = ${x.debit ?? x.credit}`);
    }
  }
  const conDocumento = r.lines.filter((x) => x.documento !== undefined).length;
  if (conDocumento > 0) {
    l.push(`  ${conDocumento} renglón(es) vienen del auxiliar, documento a documento.`);
  }
  if (r.loadMode === 'draft') {
    // #1510: written by `entry post`, not by the load.
    if (r.arInvoices > 0) l.push(`  ${translate('migration.opening.report.receivables_on_post', { count: r.arInvoices })}`);
    if (r.apBills > 0) l.push(`  ${translate('migration.opening.report.payables_on_post', { count: r.apBills })}`);
  } else {
    if (r.arInvoices > 0) {
      l.push(`  ${r.arInvoices} factura(s) de clientes entran al auxiliar de CxC, ligadas a la apertura.`);
    }
    if (r.apBills > 0) {
      l.push(`  ${r.apBills} factura(s) de proveedores entran al auxiliar de CxP, ligadas a la apertura.`);
    }
  }
  if (r.control.length > 0) {
    l.push('  Cuentas de control:');
    for (const c of r.control) {
      l.push(
        `    ${c.code} (${c.kind}) · balanza ${c.residual} · auxiliar ${c.detalle} · ` +
          `${c.documentos} documento(s) · ${c.cubierto ? 'cuadra' : 'NO CUADRA'}`
      );
    }
  }
  if (r.asiento === null) {
    l.push(r.dryRun ? '  NADA ESCRITO: es un ensayo (--dry-run).' : '  NADA ESCRITO: ver los hallazgos.');
    if (r.dryRun && r.loadMode === 'draft') {
      l.push('  Con apertura_modo_de_carga = borrador, la carga dejará un BORRADOR sin postear.');
    }
  } else if (r.loadMode === 'draft') {
    l.push(
      `  BORRADOR: asiento ${r.asiento.entry_number}. Aplícalo con ` +
        `\`mnemosine entry post ${r.asiento.entry_number}\`; sus renglones y su fecha no se editan.`
    );
  } else {
    l.push(`  POSTEADO: asiento ${r.asiento.entry_number}.`);
  }
  if (r.findings.length > 0) {
    l.push('  Hallazgos:');
    for (const f of r.findings) {
      const donde = f.fila === undefined ? '' : ` fila ${f.fila}`;
      const cuenta = f.numCta === undefined ? '' : ` ${f.numCta}`;
      l.push(`    [${f.severidad}] ${f.regla}${donde}${cuenta}: ${f.mensaje}`);
    }
  }
  return l.join('\n');
}
