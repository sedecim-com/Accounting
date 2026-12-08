// ============================================================
// MNE-001-486 (#683): CAN A DRAFT'S DESCRIPTIONS POST WITH NO ONE READING THEM?
//
// The description of a draft, the entry's and each line's, becomes the
// concept field of the SAT journal-entry XML (Anexo 24), which takes the
// line's description or else the entry's. With `ingest_auto_post` on nobody
// reads it, so the auto-post evaluator (ingest-service.ts, `evaluarAutoPost`)
// asks this module two questions, as INTEGRITY gates no policy skips:
//
//   1. Does it have a letter? On every entity: "-", "" or "   " is a concept
//      field with nothing to read (RCFF art. 33-B-XIII asks for a description).
//      Permanent.
//   2. On Mexican books (`keepsMexicanBooks`), does it read as Spanish? RCFF
//      art. 33-B-XI and the Commerce Code (art. 37) keep the records in
//      Spanish. Provisional until MNE-001-173 renders that field from a key;
//      decided by the owner on 2026-11-17 in #683, with no panel key.
//
// THE RULE, AND EVERY ERROR GOES TO REVIEW. Case and accents are folded (the
// accent measures who typed it, not which language was written:
// scripts/language/lanes/docs.ts says why) and the text is cut into runs of
// letters; digits and punctuation separate words and count for nothing. It
// reads as Spanish when at least one word is on the Spanish list, and every
// word of three letters or more is on the Spanish list, on the neutral list,
// or in the name of the CFDI issuer. Words of one or two letters are not
// judged on their own: the A of an invoice number decides nothing.
//
// A Spanish noun or adjective also counts in its plural (Spanish morphology:
// a vowel ending adds `s`, a consonant ending adds `es`), while English
// plurals such as services or materials do not pass.
//
// NOT `classifyToken` of scripts/language/lexicon.ts: it calls every unknown
// word of three letters or more English, which is the right lean for a meter
// of the repository and the wrong one here, where the lean must be «not known
// to be Spanish». No network and no model: the same text gets the same answer.
//
// THE KNOWN LIMIT. A word spelled alike in both languages and on the list
// («total», «general», «hotel», «plan») reads as Spanish, so a text made only
// of such words passes. It is Spanish too, word by word. A text in English has
// words like «for», «the», «fees» or «invoice», which are on no list.
//
// The lists are written folded (lower case, no accents, «ñ» as «n») and the
// spec pins that, and that no word is on both.
// ============================================================

/** Spanish words that describe an entry: what a Spanish description is made of. */
export const SPANISH_WORDS: ReadonlySet<string> = new Set([
  // Function words. Left out on purpose, being English words as well: «a»,
  // «no», «me», «he», «has», «son», «once», «sale».
  'de', 'del', 'la', 'las', 'el', 'los', 'lo', 'al', 'en', 'con', 'sin', 'por', 'para', 'segun',
  'sobre', 'entre', 'desde', 'hasta', 'hacia', 'contra', 'mediante', 'durante', 'ante', 'bajo', 'tras',
  'y', 'e', 'o', 'u', 'un', 'una', 'uno', 'su', 'sus', 'que', 'como', 'cual', 'mas', 'otro', 'otra',
  'este', 'esta', 'estos', 'estas', 'ese', 'esa', 'esos', 'esas', 'mismo', 'misma', 'cada', 'todo',
  'toda', 'varios', 'varias', 'primer', 'primera', 'primero', 'segundo', 'segunda', 'tercer', 'tercera',
  'ultimo', 'ultima', 'nuevo', 'nueva', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho',
  'nueve', 'diez', 'cien', 'mil',
  // Time.
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'setiembre',
  'octubre', 'noviembre', 'diciembre', 'mes', 'ano', 'dia', 'semana', 'quincena', 'periodo', 'ejercicio',
  'fecha', 'corte', 'anual', 'mensual', 'bimestral', 'trimestral', 'semestral', 'semanal', 'quincenal',
  // The entry and its documents.
  'poliza', 'asiento', 'diario', 'registro', 'factura', 'nota', 'credito', 'debito', 'cargo', 'abono',
  'recibo', 'comprobante', 'complemento', 'fiscal', 'digital', 'folio', 'serie', 'orden', 'pedido',
  'contrato', 'convenio', 'acuerdo', 'concepto', 'adeudo', 'importe', 'monto', 'saldo', 'inicial', 'final',
  'apertura', 'cierre', 'parcial', 'total', 'subtotal', 'neto', 'bruto', 'base', 'tasa', 'cero',
  'certificado', 'sello', 'timbre', 'timbrado', 'firma', 'electronica', 'electronico',
  // What happens to money.
  'compra', 'venta', 'pago', 'cobro', 'anticipo', 'deposito', 'retiro', 'transferencia', 'traspaso',
  'devolucion', 'descuento', 'bonificacion', 'reembolso', 'provision', 'estimacion', 'ajuste',
  'reclasificacion', 'cancelacion', 'correccion', 'reversion', 'aplicacion', 'compensacion', 'liquidacion',
  'reconocimiento', 'consumo', 'adquisicion', 'contratacion', 'prestacion', 'suministro', 'entrega',
  'recepcion', 'renovacion', 'suscripcion', 'inscripcion', 'afiliacion', 'membresia', 'licencia', 'uso',
  'goce', 'temporal', 'definitivo', 'cobranza', 'importacion', 'exportacion', 'pedimento',
  // Accounts, parties and the ledger.
  'ingreso', 'egreso', 'gasto', 'costo', 'utilidad', 'perdida', 'ganancia', 'inversion', 'activo', 'pasivo',
  'capital', 'patrimonio', 'resultado', 'dividendo', 'prestamo', 'financiamiento', 'fianza', 'garantia',
  'depreciacion', 'amortizacion', 'inventario', 'mercancia', 'producto', 'entrada', 'salida', 'cuenta',
  'banco', 'bancaria', 'bancario', 'cheque', 'tarjeta', 'efectivo', 'caja', 'chica', 'fondo', 'interes',
  'moratorio', 'ordinario', 'financiero', 'financiera', 'cambiario', 'cambiaria', 'fluctuacion', 'tipo',
  'cambio', 'comision', 'proveedor', 'cliente', 'acreedor', 'deudor', 'socio', 'accionista', 'empleado',
  'trabajador', 'personal', 'contador', 'despacho', 'agente', 'aduana', 'aduanal', 'nacional', 'extranjero',
  'extranjera', 'deducible', 'acreditable', 'trasladado', 'trasladada', 'retenido', 'retenida', 'causado',
  'causada', 'devengado', 'exento', 'exenta', 'gravado', 'gravada', 'pendiente', 'correspondiente',
  'relativo', 'relativa', 'respectivo', 'respectiva', 'emitida', 'emitido', 'recibida', 'recibido',
  'pagada', 'pagado', 'cobrada', 'cobrado', 'diverso', 'diversa', 'general', 'fijo', 'variable', 'plazo',
  'integral', 'efectivamente', 'flujo',
  // Payroll and taxes.
  'nomina', 'sueldo', 'salario', 'aguinaldo', 'vacacion', 'prima', 'vacacional', 'dominical', 'finiquito',
  'indemnizacion', 'cuota', 'obrera', 'patronal', 'aportacion', 'seguro', 'social', 'vida', 'retencion',
  'impuesto', 'derecho', 'aprovechamiento', 'multa', 'recargo', 'actualizacion', 'tenencia', 'predial',
  'verificacion', 'despensa', 'vale', 'uniforme',
  // What a firm buys.
  'honorario', 'contable', 'contabilidad', 'auditoria', 'asesoria', 'consultoria', 'servicio', 'profesional',
  'tecnico', 'tecnica', 'renta', 'arrendamiento', 'alquiler', 'local', 'oficina', 'bodega', 'almacen',
  'inmueble', 'terreno', 'edificio', 'nave', 'industrial', 'comercial', 'papeleria', 'articulo', 'material',
  'insumo', 'refaccion', 'herramienta', 'equipo', 'computo', 'mobiliario', 'mueble', 'vehiculo', 'automovil',
  'camioneta', 'transporte', 'flete', 'envio', 'paqueteria', 'mensajeria', 'combustible', 'gasolina', 'diesel',
  'gas', 'lubricante', 'mantenimiento', 'reparacion', 'limpieza', 'vigilancia', 'seguridad', 'conservacion',
  'construccion', 'obra', 'mano', 'remodelacion', 'instalacion', 'luz', 'energia', 'electrica', 'electrico',
  'agua', 'potable', 'telefono', 'telefonia', 'celular', 'movil', 'red', 'dato', 'almacenamiento', 'nube',
  'dominio', 'publicidad', 'propaganda', 'mercadotecnia', 'promocion', 'anuncio', 'evento', 'reunion', 'junta',
  'viatico', 'viaje', 'hospedaje', 'alimento', 'comida', 'cafeteria', 'restaurante', 'hotel', 'avion',
  'boleto', 'pasaje', 'taxi', 'estacionamiento', 'caseta', 'peaje', 'capacitacion', 'curso', 'programa',
  'sistema', 'desarrollo', 'diseno', 'impresion', 'copia', 'fotocopia', 'medicamento', 'farmacia',
  'laboratorio', 'analisis', 'estudio', 'proyecto', 'plan', 'notario', 'notarial', 'legal', 'juridico',
  'juridica', 'tramite', 'gestion', 'administracion', 'administrativo', 'administrativa', 'operacion',
  'operativo', 'operativa', 'medico', 'medica', 'bien', 'raiz', 'natural', 'domicilio',
]);

/**
 * Words that are not Spanish and do not make a text English: abbreviations of
 * Mexican law and the SAT, currencies, company forms, and the few loanwords a
 * Spanish description keeps as they are. They never count as the Spanish word.
 */
export const NEUTRAL_WORDS: ReadonlySet<string> = new Set([
  'srl', 'sapi', 'sab', 'sas', 'rfc', 'curp', 'cfdi', 'uuid', 'xml', 'pdf', 'iva', 'isr', 'ieps', 'ish',
  'isn', 'imss', 'infonavit', 'fonacot', 'sar', 'afore', 'sat', 'spei', 'tpv', 'mxn', 'usd', 'eur', 'pue',
  'ppd', 'rep', 'nif', 'niif', 'lisr', 'liva', 'cff', 'rmf', 'internet', 'software', 'hardware', 'web', 'app',
]);

/** Lower case, accents and other combining marks removed («ñ» becomes «n»). */
export function foldText(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase();
}

/** The folded runs of letters of a text; digits and punctuation only separate them. */
export function wordsOf(text: string): string[] {
  return foldText(text).match(/\p{L}+/gu) ?? [];
}

/** True when the text has at least one letter, in any script. */
export function hasLetter(text: string): boolean {
  return /\p{L}/u.test(text);
}

/** On the list, or its Spanish plural: a vowel ending plus `s`, a consonant ending plus `es`. */
function onList(list: ReadonlySet<string>, word: string): boolean {
  if (list.has(word)) return true;
  if (word.endsWith('es') && /[^aeiou]$/.test(word.slice(0, -2)) && list.has(word.slice(0, -2))) return true;
  return word.endsWith('s') && /[aeiou]$/.test(word.slice(0, -1)) && list.has(word.slice(0, -1));
}

/** The rule above: one Spanish word, and no word of three letters or more off every list. */
export function readsAsSpanish(text: string, issuerName?: string | null): boolean {
  const issuerWords = new Set(wordsOf(issuerName ?? ''));
  let spanishWord = false;
  for (const word of wordsOf(text)) {
    if (onList(SPANISH_WORDS, word)) {
      spanishWord = true;
    } else if (word.length >= 3 && !onList(NEUTRAL_WORDS, word) && !issuerWords.has(word)) {
      return false;
    }
  }
  return spanishWord;
}

/** Which description stops the auto-post, and why. `line` is 1-based; null is the entry's. */
export interface DescriptionProblem {
  kind: 'no_letter' | 'not_spanish';
  line: number | null;
}

/**
 * The first description of a stored draft that may not post unread: the
 * entry's, then each line that carries its own. A line with no description
 * posts the entry's (draft-service.ts, `l.description ?? …`), which is checked
 * already; an empty one is kept by `??` and checked. Anything but a string
 * (the payload is model-written JSONB) has no letter.
 */
export function findDescriptionProblem(
  payload: { description?: unknown; lines?: unknown },
  opts: { mexicanBooks: boolean; issuerName?: string | null }
): DescriptionProblem | null {
  const lines = Array.isArray(payload.lines) ? (payload.lines as Array<{ description?: unknown } | null>) : [];
  const texts: Array<{ text: unknown; line: number | null }> = [
    { text: payload.description, line: null },
    ...lines.flatMap((l, i) =>
      l?.description === undefined || l.description === null ? [] : [{ text: l.description, line: i + 1 }]
    ),
  ];
  for (const { text, line } of texts) {
    if (typeof text !== 'string' || !hasLetter(text)) return { kind: 'no_letter', line };
    if (opts.mexicanBooks && !readsAsSpanish(text, opts.issuerName)) return { kind: 'not_spanish', line };
  }
  return null;
}
