// ============================================================
// F07c · LA DIOT — LA PUERTA DEL MÓDULO
//
// Lo que sale por aquí es lo que consumirán el CLI y las superficies. Dos
// cosas NO se exportan a propósito:
//
//   · Ningún constructor de archivo que no sea un `SerializadorDiot`. La
//     interfaz es la que obliga a declarar `esArchivoDeclarable`, y ése es el
//     campo que impide que un papel de trabajo se suba al portal.
//   · Las consultas de `hechos.ts`. El hecho que la DIOT declara son los dos
//     sucesos del mayor, y una tercera consulta «parecida» escrita en otro
//     frente sería la cuarta definición de «IVA pagado» en este proyecto.
// ============================================================

export { construirDiot, esEntregable, thirdPartyVatTreatment, unstatedRegimeTreatment, THIRD_PARTY_VAT_POLICY, type OpcionesDiot } from './diot-service.js';

export {
  bloquean,
  contarHallazgos,
  type Hallazgo,
  type Severidad,
} from './hallazgos.js';

export {
  clasificarRfc,
  normalizarRfc,
  rfcIdentificaAlTercero,
  RFC_GENERICO_NACIONAL,
  RFC_GENERICO_EXTRANJERO,
  type DiagnosticoRfc,
  type EstadoRfc,
} from './rfc.js';

export {
  resolverTercero,
  type PoliticasDelTercero,
  type TerceroCrudo,
  type TerceroDiot,
  type TipoOperacion,
  type TipoTercero,
} from './tercero.js';

export {
  acumuladoDelDocumento,
  baseDelDesglose,
  clasificarRenglon,
  desglosarDocumento,
  desgloseCero,
  ivaDelDesglose,
  porcionDelDocumento,
  repartirProporcional,
  sumarDesgloses,
  DECIMALES_DIOT,
  UNSTATED_REGIME_TREATMENTS,
  type Casilla,
  type ClaveTasa,
  type Desglose,
  type OtraTasa,
  type PoliticaBaseExenta,
  type UnstatedRegimeTreatment,
  type PorcionPagada,
  type RenglonDeGasto,
  type TipoFactor,
} from './desglose.js';

export { linesToSplit, vatLinesOfCfdi, type CfdiTaxSummary } from './cfdi-split.js';

export {
  hechosDelMes, rangoDelMes, readVendorUndoIvaMonth, withheldByApplicationMonth, withheldVatStanding, APPLICATION_CREDIT_DATE, APPLIED_ON, CREDIT_DATE,
  UNDONE_ON, type HechoPagado, type RangoDelMes, type VendorUndoIvaMonth, type WithheldByMoney,
} from './hechos.js';

export {
  exigirEntregable,
  DiotFormatoNoFundamentado,
  DiotNoEntregable,
  PAPEL_DE_TRABAJO,
  SERIALIZADOR_SAT,
  type SerializadorDiot,
} from './serializador.js';

export {
  BORDER_FIELDS,
  LAYOUT_ANSWERS,
  SAT_BATCH_LAYOUTS,
  SAT_SOURCE,
  borderRegionOfMonth,
  layoutForYear,
  notCreditableByGroup,
  returnsAboveActs,
  serializeSatBatch,
  splitCreditNotes,
  toWholeUnits,
  type LayoutAnswer,
} from './sat-batch.js';

export type {
  DiotConstruida,
  DocumentoDelRenglon,
  PeriodoDiot,
  PoliticaAplicada,
  RenglonDiot,
  TotalesDiot,
} from './modelo.js';
