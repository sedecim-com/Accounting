import type { Desglose } from './desglose.js';
import type { Hallazgo } from './hallazgos.js';
import type { TerceroDiot } from './tercero.js';
import type { Proration } from '../../fiscal/iva-workpaper.js';
import type { BorderRegionDeclaration } from '../../jurisdiction/border-region.js';

// ============================================================
// F07c · LA FORMA DE LA DECLARACIÓN, SEPARADA DE CÓMO SE ESCRIBE
//
// Estos tipos son el producto verificado del módulo: importes en cadena con
// cuatro decimales, desglosados por tasa, tercero por tercero, con el rastro
// de qué documentos los componen. Viven en su propio archivo porque el
// constructor y el serializador los comparten y ninguno de los dos debe
// depender del otro: la razón entera de que el serializador esté detrás de
// una interfaz es que la forma del ARCHIVO todavía no está fundamentada y la
// de los DATOS sí.
// ============================================================

export interface PeriodoDiot {
  anio: number;
  /** 1–12. La DIOT es mensual: no hay mes 13. */
  mes: number;
  desde: string;
  hasta: string;
}

/** Qué decidió cada política, y si la contestó alguien o es el defecto. */
export interface PoliticaAplicada {
  clave: string;
  valor: string;
  /** true = la contestó el usuario; false = se está usando el defecto. */
  definida: boolean;
}

/** El rastro: qué documento aportó qué. No se declara, se revisa. */
export interface DocumentoDelRenglon {
  billId: string;
  billNumber: string;
  /** Absent on a credit note, which is not declared by its payment method. */
  metodo?: 'PUE' | 'PPD';
  /** De dónde salió el método de pago: 'document' | 'cfdi' | 'terms' | 'default'. */
  origenDelMetodo?: string;
  ivaPagado: string;
  ivaRetenido: string;
  /** MNE-001-906 · VAT paid in the month that is not creditable, when the document has any; never part of the breakdown by rate. */
  nonCreditableVat?: string;
  /**
   * MNE-001-791 · The UUID of a received credit note on the bill `billId`. Its amounts are negative, so the
   * record's are net of it; the SAT file takes them apart for the §3.2 returns fields.
   */
  creditNote?: string;
  desglose: Desglose;
}

export interface RenglonDiot {
  tercero: TerceroDiot;
  desglose: Desglose;
  /** IVA que la entidad RETUVO a este tercero en el mes. 4 decimales. */
  ivaRetenido: string;
  documentos: DocumentoDelRenglon[];
}

export interface TotalesDiot {
  desglose: Desglose;
  ivaRetenido: string;
  /** Suma del IVA de todas las casillas: lo que debe amarrar contra 1130. */
  ivaAcreditablePagado: string;
  /** MNE-001-918 · The IVA paid in the month that is not creditable: the file's §3.4 box. Set by `construirDiot`. */
  nonCreditableVat?: string;
  terceros: number;
  documentos: number;
}

export interface DiotConstruida {
  periodo: PeriodoDiot;
  /** RFC del contribuyente que declara, ya normalizado. */
  rfc: string;
  razonSocial: string;
  /** Sólo los terceros DECLARABLES. Los demás están en `hallazgos`. */
  renglones: RenglonDiot[];
  totales: TotalesDiot;
  politicas: PoliticaAplicada[];
  hallazgos: Hallazgo[];
  /**
   * MNE-001-1167 · The IVA workpaper's proportion (LIVA art. 5 fr. V) over the month's IVA paid, read by
   * `construirDiot` for every DIOT; null when the paper prorates nothing. The SAT file's §3.3 and §3.4
   * proportion boxes follow it only under `diot_creditable_iva_proportion = workpaper_proration`.
   */
  proration?: Proration | null;
  /**
   * MNE-001-1200 · The border region the entity declared (`entity edit --border-region`) and the day it
   * applies from; null when it declared none. The SAT file's 8 % goes to that region's boxes.
   */
  borderRegion?: BorderRegionDeclaration | null;
}
