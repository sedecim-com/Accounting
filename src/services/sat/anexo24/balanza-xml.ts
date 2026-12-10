import Decimal from 'decimal.js';
import { isRealCalendarDate } from '../../../utils/calendar-date.js';
import { ValidationError } from '../../../utils/errors.js';
import { importesDeclarados, type CuentaDeBalanza, type ImportesDeclarados } from './balanza-invariantes.js';
import { serializar, type Atributo, type NodoXml } from './xml.js';
import { deliveryXmlName } from './delivery.js';

// ============================================================
// F07b · EL XML DE LA BalanzaComprobacion 1.3
//
// LA SERIALIZACIÓN NO SE ESCRIBE AQUÍ. Va por `serializar` (xml.ts), que es la
// única puerta del constructor: el escapado es estructural, los valores pasan
// por `exigirValorDeAtributo` y los atributos viajan como LISTA ORDENADA, que
// es lo que sostiene el requisito literal del catálogo de comandos —bytes
// idénticos para entradas idénticas—, porque así es como un humano compara la
// presentación de este mes contra la del anterior.
//
// Lo que sí vive aquí es la FORMA DE LA BALANZA: qué atributos lleva el nodo
// raíz, en qué orden, y qué combinaciones se niegan antes de construir nada.
//
// EL ARCHIVO SALE **SIN SELLAR**, SIEMPRE. Los atributos Sello, noCertificado
// y Certificado existen en el esquema y este módulo no los emite ni tiene por
// dónde: no hay una sola rama que cargue una llave privada, y no debe haberla.
// La e.firma es el contribuyente firmando, no el software. Construir el
// archivo y firmarlo son actos distintos y de manos distintas.
//
// CHECKED AGAINST THE OFFICIAL XSD (#397), vendored in `xsd/` with its source:
//   · What this emits validates against BalanzaComprobacion_1_3.xsd for N, C
//     and month 13 (tests/sat/anexo24/official-xsd.spec.ts).
//   · `NumOrden` and `NumTramite` are NOT emitted, and must not be: the Balanza
//     does not declare them (only the journal and the two auxiliaries do), and
//     an attribute the XSD does not declare invalidates the whole file.
// ============================================================

/** N normal, C complementaria. Es el atributo TipoEnvio del nodo raíz. */
export type TipoEnvio = 'N' | 'C';

export const NS_BALANZA = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3/BalanzaComprobacion';
export const PREFIJO_BALANZA = 'BCE';
export const UBICACION_XSD_BALANZA =
  'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3/BalanzaComprobacion/BalanzaComprobacion_1_3.xsd';
// Sin `export`: `validador.ts` ya publica esta misma constante, y dos
// exportaciones del mismo nombre chocarían el día que el barril reexporte los
// dos módulos.
const NS_XSI = 'http://www.w3.org/2001/XMLSchema-instance';
export const VERSION_BALANZA = '1.3';

// CONTRACT (MNE-001-775, #608): each rule below refuses what
// BalanzaComprobacion_1_3.xsd refuses, so the refusal names the account or the
// datum before the XSD gate of #982 names an XML line. Never laxer than the
// schema; stricter only where the schema is laxer than the datum itself, and
// each such place is said. The unit spec of this builder runs every boundary
// through the schema.

/**
 * The RFC of a legal entity (12) or an individual (13). The date digits are
 * the schema's, `[0-9]{2}[0-1][0-9][0-3][0-9]`. The homoclave is STRICTER: three
 * characters, where the schema's optional ones also admit four letters with
 * two, an RFC no taxpayer has. Spaces around it are refused, not collapsed.
 */
const RFC_RE = /^[A-ZÑ&]{3,4}[0-9]{2}[0-1][0-9][0-3][0-9][A-Z0-9]{3}$/;
/** FechaModBal is an xs:date with minInclusive 2015-01-01 (no time zone here). */
const MODIFIED_DATE_MIN = '2015-01-01';
/** NumCta: minLength 1, maxLength 100, in characters as XML Schema counts them. */
const ACCOUNT_NUMBER_MAX_LENGTH = 100;
/** The schema's amount type: an xs:decimal with these two bounds. */
const AMOUNT_MAX = new Decimal('9999999999999999999999.99');
const AMOUNT_MIN_EXCLUSIVE = new Decimal('-9999999999999999999999.99');

/**
 * Mes «13» es la BALANZA DE CIERRE del ejercicio, no un mes del calendario.
 * Es lo ÚNICO que la distingue dentro del archivo: mismo esquema, mismo
 * TipoEnvio, misma estructura. Lo que cambia está fuera, en qué movimiento
 * declara: los ajustes con los que se cierra el ejercicio.
 */
export const MES_DE_CIERRE = '13';

/** The range of Anio: minInclusive and maxInclusive of the five vendored SAT XSDs (tests/sat/anexo24/delivery.spec.ts). */
export const ANIO_MINIMO = 2015;
export const ANIO_MAXIMO = 2099;

export interface DatosDeBalanza {
  /** RFC del contribuyente. Sale de legal_entities.tax_id con tax_id_type 'rfc'. */
  rfc: string;
  anio: number;
  /** '01'..'12' para un mes, '13' para la balanza de cierre. */
  mes: string;
  tipoEnvio: TipoEnvio;
  /** Obligatoria, y sólo válida, cuando TipoEnvio es 'C'. YYYY-MM-DD. */
  fechaModBal?: string;
  /** Ya ordenadas por NumCta: el orden de las filas es parte de los bytes. */
  cuentas: readonly CuentaDeBalanza[];
}

function validar(d: DatosDeBalanza): void {
  if (!RFC_RE.test(d.rfc)) {
    // An entity identified by an EIN or another number cannot file it either.
    throw new ValidationError({ key: 'anexo24.balance.rfc', params: { rfc: d.rfc } });
  }
  if (!/^(0[1-9]|1[0-3])$/.test(d.mes)) {
    throw new ValidationError({ key: 'anexo24.balance.month', params: { month: d.mes } });
  }
  if (!Number.isInteger(d.anio) || d.anio < ANIO_MINIMO || d.anio > ANIO_MAXIMO) {
    throw new ValidationError({
      key: 'anexo24.balance.year',
      params: { year: String(d.anio), min: ANIO_MINIMO, max: ANIO_MAXIMO },
    });
  }
  // FechaModBal es la fecha en que se modificó la balanza. Sin ella, una
  // complementaria no dice QUÉ presentación corrige.
  if (d.tipoEnvio === 'C' && d.fechaModBal === undefined) {
    throw new ValidationError({ key: 'anexo24.balance.amended_without_date' });
  }
  if (d.tipoEnvio === 'N' && d.fechaModBal !== undefined) {
    throw new ValidationError({ key: 'anexo24.balance.normal_with_date' });
  }
  if (
    d.fechaModBal !== undefined &&
    !(isRealCalendarDate(d.fechaModBal) && d.fechaModBal >= MODIFIED_DATE_MIN)
  ) {
    throw new ValidationError({ key: 'anexo24.balance.modified_date', params: { date: d.fechaModBal } });
  }
  if (d.cuentas.length === 0) {
    // El esquema pide al menos un nodo Ctas. Y una balanza vacía que se
    // presenta es peor que un error: se acepta, y declara que no hubo nada.
    throw new ValidationError({
      key: 'anexo24.balance.no_accounts',
      params: { month: d.mes, year: String(d.anio) },
    });
  }
  // One pass: the length of each NumCta, and the ones that repeat.
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const c of d.cuentas) {
    const account = c.num_cta;
    const length = [...account].length;
    if (length === 0 || length > ACCOUNT_NUMBER_MAX_LENGTH) {
      throw new ValidationError({
        key: 'anexo24.balance.account_number_length',
        params: { account, length },
      });
    }
    if (seen.has(account)) repeated.add(account);
    seen.add(account);
  }
  if (repeated.size > 0) {
    throw new ValidationError({
      key: 'anexo24.balance.repeated_account',
      params: { accounts: [...repeated].join(', ') },
    });
  }
}

/** Each declared amount within the schema's amount type, or the refusal naming the account and the column. */
function requireAmountsInRange(account: string, amounts: ImportesDeclarados): void {
  for (const column of ['SaldoIni', 'Debe', 'Haber', 'SaldoFin'] as const) {
    const amount = amounts[column];
    const v = new Decimal(amount);
    if (v.gt(AMOUNT_MAX) || v.lte(AMOUNT_MIN_EXCLUSIVE)) {
      throw new ValidationError({
        key: 'anexo24.balance.amount_out_of_range',
        params: { account, column, amount },
      });
    }
  }
}

/** El árbol de la balanza. Separado de la serialización para poder inspeccionarlo. */
export function nodoDeBalanza(d: DatosDeBalanza): NodoXml {
  validar(d);

  const raiz: Atributo[] = [
    ['xmlns:xsi', NS_XSI],
    [`xmlns:${PREFIJO_BALANZA}`, NS_BALANZA],
    ['xsi:schemaLocation', `${NS_BALANZA} ${UBICACION_XSD_BALANZA}`],
    ['Version', VERSION_BALANZA],
    ['RFC', d.rfc],
    ['Mes', d.mes],
    ['Anio', String(d.anio)],
    ['TipoEnvio', d.tipoEnvio],
    ['FechaModBal', d.fechaModBal],
  ];

  return {
    nombre: `${PREFIJO_BALANZA}:Balanza`,
    atributos: raiz,
    hijos: d.cuentas.map((c) => {
      const i = importesDeclarados(c);
      requireAmountsInRange(c.num_cta, i);
      return {
        nombre: `${PREFIJO_BALANZA}:Ctas`,
        atributos: [
          ['NumCta', c.num_cta],
          ['SaldoIni', i.SaldoIni],
          ['Debe', i.Debe],
          ['Haber', i.Haber],
          ['SaldoFin', i.SaldoFin],
        ] as Atributo[],
      };
    }),
  };
}

/**
 * El XML. Sin fecha de generación, sin identificadores internos y sin nada que
 * cambie entre dos corridas con los mismos datos.
 */
export function construirBalanzaXml(d: DatosDeBalanza): string {
  return serializar(nodoDeBalanza(d));
}

/** The SAT name of the file: RFC + year + month + BN (normal) or BC (amended); the source is in delivery.ts. */
export function nombreDelArchivo(
  d: Pick<DatosDeBalanza, 'rfc' | 'anio' | 'mes' | 'tipoEnvio'>
): string {
  return deliveryXmlName({ rfc: d.rfc, year: d.anio, month: d.mes }, d.tipoEnvio === 'C' ? 'trialBalanceAmended' : 'trialBalanceNormal');
}
