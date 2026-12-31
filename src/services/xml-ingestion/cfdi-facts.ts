import Decimal from 'decimal.js';
import type { CFDIParsed, CfdiRelation, ThirdParty } from './cfdi-parser.js';
import type { UnwithheldFeesPolicy } from './withholding-law.js';

// ============================================================
// CFDI FACTS
// Normalizes a parsed CFDI into the facts that determine its
// accounting treatment. Kept separate from the taxonomy so the
// rules stay declarative and auditable.
// ============================================================

/** SAT c_TipoRelacion catalog — determines the intent of an egreso CFDI. */
export const TIPO_RELACION = {
  NOTA_CREDITO: '01',
  NOTA_DEBITO: '02',
  DEVOLUCION: '03',
  SUSTITUCION: '04',
  TRASLADOS_FACTURADOS: '05',
  FACTURA_POR_TRASLADOS: '06',
  APLICACION_ANTICIPO: '07',
} as const;

export interface DoctoRelacionado {
  uuid: string;
  impSaldoAnt: number;
  impPagado: number;
  impSaldoInsoluto: number;
  numParcialidad?: number;
  monedaDR?: string;
  equivalenciaDR?: number;
  /**
   * IVA trasladado de ESTA parcialidad, del nodo ImpuestosDR/TrasladosDR.
   *
   * Es el dato del propio SAT y gana sobre cualquier prorrateo nuestro: dice
   * exactamente cuánto impuesto ampara este pago. `undefined` cuando el
   * complemento no lo trae —ObjetoImpDR '01', o un emisor que lo omite—, y
   * entonces sí hay que prorratear contra la factura original.
   */
  ivaTrasladadoDR?: number;
  /** '01' no objeto de impuesto, '02' sí objeto. */
  objetoImpDR?: string;
}

/**
 * Un nodo `Pago` del complemento: el hecho de que el dinero se movió.
 *
 * El sistema leía sólo los DoctoRelacionado —el reparto— y no el pago en sí,
 * que es lo que dice CUÁNDO se movió, CUÁNTO y POR QUÉ MEDIO. Sin `fechaPago`
 * el asiento no se puede fechar en el mes en que el IVA se causa o se
 * acredita, que es justo lo que decide en qué declaración entra.
 */
export interface PagoREP {
  fechaPago?: string;
  formaDePagoP?: string;
  monedaP?: string;
  tipoCambioP?: number;
  monto: number;
  numOperacion?: string;
  /** CtaOrdenante and CtaBeneficiario as the receipt writes them: the payer's account and the payee's. */
  payerAccount?: string;
  payeeAccount?: string;
  /** RfcEmisorCtaOrd and NomBancoOrdExt: the RFC of the payer's bank, and its name when it is a foreign one. */
  payerBankRfc?: string;
  payerBankName?: string;
  docsRelacionados: DoctoRelacionado[];
}

/**
 * One concept of the CFDI as the rules that reach only some of them read it: the meal beside a hotel
 * night (MNE-001-1435), the rent beside its maintenance (MNE-001-1397).
 */
export interface ConceptFacts {
  key: string;
  description: string;
  /** The amount of the concept before its own discount, exact as the file states it. */
  gross: number;
  /** The amount of the concept less its own discount. */
  net: number;
  /** The VAT (002) and the IEPS (003) the concept itself transfers. */
  vat: number;
  ieps: number;
  /** The TasaOCuota of that VAT, when the concept states one. */
  vatRate?: number;
  /** The ISR (001) and the VAT (002) the concept itself withholds. */
  isrWithheld: number;
  vatWithheld?: number;
}

export interface CfdiFacts {
  // Identity
  uuid: string;
  // `string & {}` keeps the SAT codes visible to the checker and to editors
  // without narrowing away whatever the XML actually carries.
  tipo: 'I' | 'E' | 'T' | 'N' | 'P' | 'R' | (string & {});
  /** emitido = the entity is the issuer. recibido = it is the receiver. */
  direction: 'emitido' | 'recibido' | 'ajeno';
  emisorRfc: string;
  receptorRfc: string;
  emisorNombre: string;
  /** The issuer's c_RegimenFiscal ('606' leases, '612' business and professional activity). */
  issuerRegime?: string;
  fecha: Date;

  // Payment
  metodoPago?: 'PUE' | 'PPD' | (string & {});
  formaPago?: string;
  /** Payment method 01 = cash: relevant for deductibility. */
  pagadoEnEfectivo: boolean;

  // Currency
  moneda: string;
  tipoCambio: number;
  esMonedaExtranjera: boolean;
  /** MNE-001-894: set when the CFDI is in a currency other than MXN and carries no TipoCambio; `tipoCambio` is then a 1 nobody stated. */
  exchangeRateMissing?: true;

  // Amounts
  subtotal: number;
  descuento: number;
  total: number;

  // Taxes (broken down)
  ivaTrasladado16: number;
  ivaTrasladado8: number;
  ivaTasaCero: number;
  /** Amount of EXEMPT items: does not generate creditable VAT. */
  importeExento: number;
  iepsTrasladado: number;
  isrRetenido: number;
  ivaRetenido: number;
  impuestosLocalesTrasladados: number;
  impuestosLocalesRetenidos: number;
  /**
   * What the entity has to withhold, when the law says it withholds
   * (withholding-law.ts). Set by the classifier; absent, the CFDI's own
   * withholdings are booked as declared.
   */
  withholdingDue?: { isr: number; iva: number };
  /**
   * What the `fees_without_withholding` policy did with professional fees that
   * declare no ISR withheld (MNE-001-148). Set by the classifier; the close
   * checklist reads 'record_as_issued' from the stored facts.
   */
  feesWithoutWithholding?: UnwithheldFeesPolicy;
  /**
   * 'record_as_issued' when `withholding_mismatch` booked a CFDI whose
   * withholding differs from the law's as declared (MNE-001-057); the close
   * checklist reads it from the stored facts.
   */
  withholdingMismatch?: 'record_as_issued';
  /**
   * MNE-001-1030: the total of a received cash CFDI in another currency, in MXN, at
   * the rate its door converts it at, which the cash limit of LISR 27-III is measured
   * against. Set by the classifier; absent, no rate to MXN is known.
   */
  totalInMxn?: { amount: string; rate: string; basis: string };
  /**
   * MNE-001-1058: the subtotal of a received CFDI in another currency, in the books'
   * currency at the rate its door converts it at, which the panel's thresholds are
   * measured against. Set by the classifier; absent, the subtotal is measured as stated.
   */
  subtotalInBooks?: { amount: string; currency: string; rate: string; basis: string };
  /**
   * #1508: the vendor of a received CFDI supplies merchandise for resale
   * (`vendors.supplies_merchandise`), as the door read it. Set by the classifier;
   * absent, the vendor is not marked and its line is an expense like any other.
   */
  vendorSuppliesMerchandise?: true;

  // Complements and relations
  complementos: string[];
  /**
   * MNE-001-1003: who the concepts are billed on behalf of (ACuentaTerceros, or the
   * 3.3 complement PorCuentadeTerceros), each third party once. Present only when
   * the parser named the third-party complement, and the third-party question names them.
   */
  thirdParties?: ThirdParty[];
  docsRelacionados: DoctoRelacionado[];
  /**
   * Every CfdiRelacionados node, in the order of the file: CFDI 4.0 admits
   * several, each with its TipoRelacion (`cfdv40.xsd:39`). Read it through
   * `relationsOf`, `hasRelation` and `relatedUuids`, never by its first node.
   */
  relations: CfdiRelation[];

  // Other
  usoCfdi?: string;
  /** Items with key 84111506 (advance payment) or an advance-payment description. */
  esAnticipo: boolean;
  /** The keys and the descriptions of what the CFDI bills: a concept discounted whole is in neither (`billedConcepts`). */
  clavesProdServ: string[];
  conceptosDescripcion: string;
  /** Every concept, in the order of the file, the ones given away too. `extractFacts` always sets it. */
  concepts?: ConceptFacts[];
}

const comesToACent = (amount: Decimal.Value): boolean => !new Decimal(amount).toDecimalPlaces(2).isZero();

/**
 * MNE-001-1435 · A courtesy: a concept whose discount leaves nothing of it at the cent, whatever the issuer wrote past it
 * (500.004 less 500.00). A discount that leaves a hundredth part or more took only some of it: a thousand calls of 0.012
 * less 0.008 are 4.00, and none of them was a gift. It says what a concept cost before its discount (`grossOfWhatIsSold`)
 * and which leftovers are counted together (`billedConcepts`).
 */
const discountedWhole = (c: ConceptFacts): boolean => givenAway(c) && !comesToACent(c.net);
/** A discount that leaves under a hundredth part of the concept gave it away, though a cent of it is billed (20,000.00 less 19,999.99). */
const givenAway = (c: ConceptFacts): boolean => c.net < c.gross && new Decimal(c.net).times(100).lessThan(c.gross);

/**
 * MNE-001-1435 · What the concepts of the CFDI cost before any discount, courtesies apart: the amount the thresholds of
 * the panel are measured against. The exact amounts are added up and rounded once. Taken out of the SubTotal, which the
 * issuer had already rounded, a courtesy of 500.005 made 20,000.00 of a service of 19,999.99. What was given away never
 * counts at the price it was given away from, also when nothing else is billed: of it counts what is billed, a cent or more
 * of a concept, or what the leftovers of a CFDI that bills nothing else come to between them.
 */
export function grossOfWhatIsSold(f: CfdiFacts): number {
  const all = f.concepts ?? [];
  if (all.length === 0) return f.subtotal;
  const counted = all.every(discountedWhole) ? all : all.filter((c) => !discountedWhole(c));
  return counted.reduce((s, c) => s.plus(givenAway(c) ? c.net : c.gross), new Decimal(0)).toDecimalPlaces(2).toNumber();
}

/**
 * MNE-001-1397, MNE-001-1435 · The concepts that bill something, and so the only ones that decide anything: what kind of
 * purchase the CFDI is, what is withheld on it and on which account. One discounted whole has no amount for a rule to act
 * on, so its key, its words and its presence count for nothing. `by` says which amounts count: any, or the net alone for
 * the ISR, which is withheld on it. The concepts of one key are measured together, at the cent the ledger posts, so a
 * thousand calls of 0.004 are 4.00 and one alone is nothing. The courtesies of a key are measured apart from what it sells:
 * one leaves nothing whatever its key bills elsewhere, and eight drinks of 500.004 less 500.00 leave 0.032 and a VAT of
 * 0.00512, which the header has as 0.03 and 0.01. Those cents are the bar's: with each drink left out by itself they were
 * of the service beside it, and so was a VAT it never charged. Fractions of several keys that come to a cent between them
 * are something for the same reason. A CFDI that bills nothing is read whole.
 */
export function billedConcepts(concepts: readonly ConceptFacts[], by: 'any' | 'net' = 'any'): readonly ConceptFacts[] {
  const amounts = (c: ConceptFacts) => (by === 'net' ? [c.net] : [c.net, c.vat, c.ieps]);
  const groupOf = (c: ConceptFacts) => `${discountedWhole(c) ? 'given' : 'sold'} ${c.key}`;
  const sums = new Map<string, Decimal[]>();
  for (const c of concepts) {
    const before = sums.get(groupOf(c));
    sums.set(groupOf(c), amounts(c).map((a, i) => (before?.[i] ?? new Decimal(0)).plus(a)));
  }
  const some = concepts.filter((c) => amounts(c).some((a) => a !== 0));
  const leftover = [...sums.values()].filter((group) => !group.some(comesToACent));
  const together = amounts({} as ConceptFacts).map((_, i) => leftover.reduce((s, group) => s.plus(group[i]), new Decimal(0)));
  const billed = by === 'any' && together.some(comesToACent) ? some : some.filter((c) => (sums.get(groupOf(c)) ?? []).some(comesToACent));
  return billed.length > 0 ? billed : concepts;
}

/**
 * What some concepts add up to: their net amount, VAT and IEPS, exact and of what is billed alone. A tax only the
 * header states (no concept breaks it down) is shared by net amount.
 */
export function partOfConcepts(
  f: CfdiFacts, included: (c: ConceptFacts) => boolean
): { net: Decimal; vat: Decimal; ieps: Decimal } {
  const all = billedConcepts(f.concepts ?? []);
  const part = all.filter(included);
  const add = (cs: readonly ConceptFacts[], of: (c: ConceptFacts) => number) => cs.reduce((s, c) => s.plus(of(c)), new Decimal(0));
  const net = add(part, (c) => c.net);
  const whole = add(all, (c) => c.net);
  const tax = (header: Decimal, of: (c: ConceptFacts) => number): Decimal =>
    add(all, of).isZero() && !whole.isZero() ? header.times(net).div(whole) : add(part, of);
  return {
    net,
    vat: tax(new Decimal(f.ivaTrasladado16).plus(f.ivaTrasladado8), (c) => c.vat),
    ieps: tax(new Decimal(f.iepsTrasladado), (c) => c.ieps),
  };
}

/**
 * MNE-001-1435 · The VAT the CFDI transfers, as its total has it. The CFDI standard (Anexo 20, DOF 13-01-2022, the header's
 * transferred taxes) states the VAT of each rate apart, each the rounding of its own sum: lodging of 100.03 at 8 % (8.0024)
 * and a bar of 10.02 at 16 % (1.6032) are 8.00 and 1.60, and the 9.61 of the two together left the entry a cent apart from
 * the total.
 */
export function transferredVat(f: Pick<CfdiFacts, 'ivaTrasladado16' | 'ivaTrasladado8'>): Decimal {
  const rates = [f.ivaTrasladado16, f.ivaTrasladado8].filter((vat) => vat !== 0).map((vat) => new Decimal(vat));
  return rates.length === 1 ? rates[0] : rates.reduce((s, vat) => s.plus(vat.toDecimalPlaces(2)), new Decimal(0));
}

const CLAVE_ANTICIPO = '84111506';
const FORMA_PAGO_EFECTIVO = '01';

function num(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Normalizes a SAT key to its fixed width. Since #299 the parser keeps keys
 * as the text of the file ("002"); the width is still enforced because a key
 * that reached here as the number 2 —the parser ran with parseAttributeValue
 * until then— would compare unequal to '002' and empty the per-item tax
 * breakdown in silence.
 */
function clave(v: unknown, width: number): string {
  if (v === undefined || v === null || v === '') return '';
  return String(v).padStart(width, '0');
}
const impuestoClave = (v: unknown) => clave(v, 3);
const objetoImpClave = (v: unknown) => clave(v, 2);

/**
 * MNE-001-894: a CFDI in a currency other than MXN has to state its TipoCambio,
 * so one that carries none states no rate. It is said so, never read as 1.
 */
export function exchangeRateMissing(cfdi: Pick<CFDIParsed, 'moneda' | 'tipoCambio'>): boolean {
  return cfdi.tipoCambio === undefined && cfdi.moneda !== 'MXN' && cfdi.moneda !== 'XXX';
}

/**
 * Extracts the facts. `entityRfc` decides the direction: it is the piece
 * missing from today's pipeline, which makes an issued CFDI get recorded
 * as an expense (turning sales into purchases).
 */
export function extractFacts(cfdi: CFDIParsed, entityRfc: string): CfdiFacts {
  const rfc = entityRfc.toUpperCase();
  const emisor = (cfdi.emisor.rfc || '').toUpperCase();
  const receptor = (cfdi.receptor.rfc || '').toUpperCase();

  const direction: CfdiFacts['direction'] =
    emisor === rfc ? 'emitido' : receptor === rfc ? 'recibido' : 'ajeno';

  const tax = breakdownTaxes(cfdi);
  const pagos = extractPagos(cfdi);
  const concepts = cfdi.conceptos.map(conceptFacts);
  const billed = billedConcepts(concepts);

  return {
    uuid: cfdi.timbreFiscalDigital?.uuid ?? '',
    tipo: cfdi.tipoDeComprobante,
    direction,
    emisorRfc: emisor,
    receptorRfc: receptor,
    emisorNombre: cfdi.emisor.nombre ?? '',
    issuerRegime: clave(cfdi.emisor.regimenFiscal, 3) || undefined,
    fecha: cfdi.fecha,

    metodoPago: cfdi.metodoPago,
    formaPago: clave(cfdi.formaPago, 2) || undefined,
    pagadoEnEfectivo: clave(cfdi.formaPago, 2) === FORMA_PAGO_EFECTIVO,

    moneda: cfdi.moneda,
    tipoCambio: num(cfdi.tipoCambio) || 1,
    esMonedaExtranjera: cfdi.moneda !== 'MXN' && cfdi.moneda !== 'XXX',
    ...(exchangeRateMissing(cfdi) ? { exchangeRateMissing: true as const } : {}),

    subtotal: num(cfdi.subTotal),
    descuento: num(cfdi.descuento),
    total: num(cfdi.total),

    ...tax,

    complementos: cfdi.complementos.map((c) => c.type),
    ...thirdPartiesOf(cfdi),
    docsRelacionados: pagos,
    relations: cfdi.cfdiRelacionados,

    usoCfdi: cfdi.receptor.usoCFDI,
    esAnticipo: billed.some(isAdvance),
    clavesProdServ: billed.map((c) => c.key).filter(Boolean),
    conceptosDescripcion: billed.map((c) => c.description).join(' | ').slice(0, 500),
    concepts,
  };
}

function conceptFacts(c: CFDIParsed['conceptos'][number]): ConceptFacts {
  const stated = (taxes: CFDIParsed['impuestos']['traslados'] | undefined, key: string) =>
    (taxes ?? [])
      .filter((t) => impuestoClave(t.impuesto) === key)
      .reduce((s, t) => s.plus(num(t.importe)), new Decimal(0))
      .toNumber();
  const vatRate = c.impuestos?.traslados?.find((t) => impuestoClave(t.impuesto) === '002')?.tasaOCuota;
  return {
    key: c.claveProdServ ?? '',
    description: c.descripcion ?? '',
    gross: num(c.importe),
    net: new Decimal(num(c.importe)).minus(num(c.descuento)).toNumber(),
    vat: stated(c.impuestos?.traslados, '002'),
    ieps: stated(c.impuestos?.traslados, '003'),
    ...(vatRate === undefined ? {} : { vatRate }),
    isrWithheld: stated(c.impuestos?.retenciones, '001'),
    vatWithheld: stated(c.impuestos?.retenciones, '002'),
  };
}

/**
 * Tax breakdown by rate and type. Distinguishes EXEMPT from 0% rate:
 * for accounting they are not the same — exempt items are not subject to
 * the tax and generate no creditable VAT, while the 0% rate is subject to
 * it and does allow crediting. Also splits out IEPS (003), which the
 * previous breakdown ignored.
 */
function breakdownTaxes(cfdi: CFDIParsed) {
  let iva16 = new Decimal(0);
  let iva8 = new Decimal(0);
  let iva0 = new Decimal(0);
  let exento = new Decimal(0);
  let ieps = new Decimal(0);
  let isrRet = new Decimal(0);
  let ivaRet = new Decimal(0);

  for (const c of cfdi.conceptos) {
    // ObjetoImp 01 = not subject to tax, 02 = subject, 03 = subject but not obligated
    // An item with no transferred taxes and a nonzero amount is exempt/not subject.
    const traslados = c.impuestos?.traslados ?? [];
    const tieneIva = traslados.some((t) => impuestoClave(t.impuesto) === '002');
    if (!tieneIva && objetoImpClave(c.objetoImp) === '01') {
      // Net of its discount: the base of a freight withholding leaves out what the exempt concept bills, not its list price.
      exento = exento.plus(num(c.importe)).minus(num(c.descuento));
    }

    for (const t of traslados) {
      const importe = new Decimal(num(t.importe));
      const imp = impuestoClave(t.impuesto);
      if (imp === '003') {
        ieps = ieps.plus(importe);
        continue;
      }
      if (imp !== '002') continue;
      // Exento declares no rate at all. Reading its absent TasaOCuota as a zero
      // dropped it into the 0 % bucket, which is the one that can be credited.
      if (t.tipoFactor === 'Exento') {
        exento = exento.plus(num(t.base));
        continue;
      }
      const tasa = Math.round(num(t.tasaOCuota) * 100);
      if (tasa === 16) iva16 = iva16.plus(importe);
      else if (tasa === 8) iva8 = iva8.plus(importe);
      // Real 0% rate: the tax amount is 0, what matters is the BASE
      else if (tasa === 0) iva0 = iva0.plus(num(t.base));
    }
    for (const r of c.impuestos?.retenciones ?? []) {
      const importe = new Decimal(num(r.importe));
      const impR = impuestoClave(r.impuesto);
      if (impR === '001') isrRet = isrRet.plus(importe);
      if (impR === '002') ivaRet = ivaRet.plus(importe);
    }
  }

  // Fallback to the global Impuestos node: some CFDIs have no per-item breakdown.
  if (iva16.isZero() && iva8.isZero()) {
    const globalTraslado = num(cfdi.impuestos.totalImpuestosTrasladados);
    if (globalTraslado > 0) iva16 = new Decimal(globalTraslado);
  }
  if (isrRet.isZero() && ivaRet.isZero()) {
    const globalRet = num(cfdi.impuestos.totalImpuestosRetenidos);
    if (globalRet > 0) isrRet = new Decimal(globalRet); // no breakdown: assume ISR
  }

  const locales = extractImpuestosLocales(cfdi);

  return {
    ivaTrasladado16: iva16.toNumber(),
    ivaTrasladado8: iva8.toNumber(),
    ivaTasaCero: iva0.toNumber(),
    importeExento: exento.toNumber(),
    iepsTrasladado: ieps.toNumber(),
    isrRetenido: isrRet.toNumber(),
    ivaRetenido: ivaRet.toNumber(),
    impuestosLocalesTrasladados: locales.trasladados,
    impuestosLocalesRetenidos: locales.retenidos,
  };
}

/**
 * Local taxes (lodging ISH, state payroll taxes) live in their own
 * complement, NOT in the Impuestos node: if they are not read, the CFDI
 * total does not match the sum of its parts and the journal entry does
 * not balance.
 */
export function extractImpuestosLocales(cfdi: CFDIParsed): { trasladados: number; retenidos: number } {
  const c = cfdi.complementos.find((x) => x.type === 'ImpuestosLocales');
  if (!c) return { trasladados: 0, retenidos: 0 };
  const d = c.data;
  return {
    trasladados: num(d.TotaldeTraslados ?? d.totaldeTraslados),
    retenidos: num(d.TotaldeRetenciones ?? d.totaldeRetenciones),
  };
}

/** The third parties the parser named (cfdi-parser.ts, `thirdParties`). */
export function thirdPartiesOf(cfdi: CFDIParsed): { thirdParties?: ThirdParty[] } {
  const parties = cfdi.complementos.find((x) => x.type === 'Terceros')?.data.thirdParties;
  return Array.isArray(parties) && parties.length > 0 ? { thirdParties: parties as ThirdParty[] } : {};
}

/** DoctoRelacionado from the Pagos complement: which invoice and how much was applied. */
function extractPagos(cfdi: CFDIParsed): DoctoRelacionado[] {
  return extractPagosCompletos(cfdi).flatMap((p) => p.docsRelacionados);
}

/**
 * El complemento de Pagos entero: los nodos `Pago` con sus DoctoRelacionado.
 *
 * `extractPagos` se queda con el reparto aplanado porque es lo que consume la
 * taxonomía, pero para ligar un REP contra un pago ya registrado hace falta el
 * nodo Pago: su fecha, su importe y su forma de pago son el hecho económico —
 * los DoctoRelacionado sólo dicen cómo se reparte.
 */
export function extractPagosCompletos(cfdi: CFDIParsed): PagoREP[] {
  const c = cfdi.complementos.find((x) => x.type === 'Pagos');
  if (!c) return [];
  const data = c.data;
  const pagoNode = data.Pago ?? data.pago;
  const pagos = Array.isArray(pagoNode) ? pagoNode : pagoNode ? [pagoNode] : [];

  const out: PagoREP[] = [];
  for (const p of pagos as Array<Record<string, unknown>>) {
    const drNode = p.DoctoRelacionado ?? p.doctoRelacionado;
    const drs = Array.isArray(drNode) ? drNode : drNode ? [drNode] : [];
    const docs: DoctoRelacionado[] = [];
    for (const dr of drs as Array<Record<string, unknown>>) {
      docs.push({
        uuid: String(dr['@_IdDocumento'] ?? dr.IdDocumento ?? ''),
        impSaldoAnt: num(dr['@_ImpSaldoAnt'] ?? dr.ImpSaldoAnt),
        impPagado: num(dr['@_ImpPagado'] ?? dr.ImpPagado),
        impSaldoInsoluto: num(dr['@_ImpSaldoInsoluto'] ?? dr.ImpSaldoInsoluto),
        numParcialidad: num(dr['@_NumParcialidad'] ?? dr.NumParcialidad) || undefined,
        monedaDR: (dr['@_MonedaDR'] ?? dr.MonedaDR) as string | undefined,
        equivalenciaDR: num(dr['@_EquivalenciaDR'] ?? dr.EquivalenciaDR) || undefined,
        objetoImpDR: objetoImpClave(dr['@_ObjetoImpDR'] ?? dr.ObjetoImpDR) || undefined,
        ivaTrasladadoDR: ivaDeLaParcialidad(dr),
      });
    }
    out.push({
      fechaPago: (p['@_FechaPago'] ?? p.FechaPago) as string | undefined,
      // NOTE: SAT codes carry their leading zero; `clave` enforces the
      // catalog width, so a code that arrives as the number 3 still compares
      // equal to '03' (the parser produced numbers until #299).
      formaDePagoP: clave(p['@_FormaDePagoP'] ?? p.FormaDePagoP, 2) || undefined,
      monedaP: (p['@_MonedaP'] ?? p.MonedaP) as string | undefined,
      tipoCambioP: num(p['@_TipoCambioP'] ?? p.TipoCambioP) || undefined,
      monto: num(p['@_Monto'] ?? p.Monto),
      numOperacion: (p['@_NumOperacion'] ?? p.NumOperacion) as string | undefined,
      payerAccount: (p['@_CtaOrdenante'] ?? p.CtaOrdenante) as string | undefined,
      payeeAccount: (p['@_CtaBeneficiario'] ?? p.CtaBeneficiario) as string | undefined,
      payerBankRfc: (p['@_RfcEmisorCtaOrd'] ?? p.RfcEmisorCtaOrd) as string | undefined,
      payerBankName: (p['@_NomBancoOrdExt'] ?? p.NomBancoOrdExt) as string | undefined,
      docsRelacionados: docs,
    });
  }
  return out;
}

/**
 * El IVA trasladado de una parcialidad, de ImpuestosDR/TrasladosDR/TrasladoDR.
 *
 * Sólo IVA (impuesto 002) y sólo traslados: las retenciones de IVA e ISR son
 * otro asiento y no se compensan aquí. Devuelve `undefined` —no cero— cuando
 * el nodo no viene, porque cero y «no dijo» llevan a decisiones distintas:
 * cero significa que esa parcialidad no ampara impuesto, y «no dijo» obliga a
 * prorratear contra la factura original.
 */
function ivaDeLaParcialidad(dr: Record<string, unknown>): number | undefined {
  const imp = (dr.ImpuestosDR ?? dr['@_ImpuestosDR']) as Record<string, unknown> | undefined;
  if (!imp) return undefined;
  const trasNode = imp.TrasladosDR ?? imp.trasladosDR;
  if (!trasNode) return undefined;
  const cont = trasNode as Record<string, unknown>;
  const uno = cont.TrasladoDR ?? cont.trasladoDR;
  const lista = Array.isArray(uno) ? uno : uno ? [uno] : [];
  let total = 0;
  let vio = false;
  for (const t of lista as Array<Record<string, unknown>>) {
    // 002 es IVA. Llega como el número 2 por la coerción del parser.
    if (impuestoClave(t['@_ImpuestoDR'] ?? t.ImpuestoDR) !== '002') continue;
    total += num(t['@_ImporteDR'] ?? t.ImporteDR);
    vio = true;
  }
  return vio ? total : undefined;
}

/**
 * The relations as facts carry them. The ones stored before MNE-001-895
 * (`cfdi_classifications.facts`) kept the single node the parser read then, as
 * `tipoRelacion` and `uuidsRelacionados`.
 */
type WithRelations = { relations?: CfdiRelation[]; tipoRelacion?: string; uuidsRelacionados?: string[] };

/**
 * CfdiRelacionados: the TipoRelacion changes the meaning of a CFDI (07 =
 * advance payment application, 03 = return, 04 = substitution), and one CFDI
 * can carry several nodes. Facts in the stored shape of one node are read as a
 * list of one.
 */
export function relationsOf(f: WithRelations): CfdiRelation[] {
  if (f.relations) return f.relations;
  const uuids = f.uuidsRelacionados ?? [];
  return f.tipoRelacion || uuids.length > 0 ? [{ tipoRelacion: f.tipoRelacion ?? '', uuids }] : [];
}

/** Whether any node carries this TipoRelacion. */
export const hasRelation = (f: WithRelations, tipo: string): boolean =>
  relationsOf(f).some((r) => r.tipoRelacion === tipo);

/** The UUIDs named under any of `tipos`, in the order of the file; under every node when none is given. */
export function relatedUuids(f: WithRelations, ...tipos: string[]): string[] {
  return relationsOf(f)
    .filter((r) => tipos.length === 0 || tipos.includes(r.tipoRelacion))
    .flatMap((r) => r.uuids);
}

/** A concept that is an advance by its key, or by its description: the Spanish word "anticipo" of real invoice data, not to be translated. */
export const isAdvance = (c: ConceptFacts): boolean => c.key === CLAVE_ANTICIPO || /\banticipo\b/i.test(c.description);
