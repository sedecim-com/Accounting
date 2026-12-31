import type { CfdiConcepto, CfdiPreRegistration, CustomerInvoice, VendorBill } from '@/types/mnemosine';
import { type Amount, amountToSpanishWords, centsText, figureOf, isAmount, isPositive, quantityText, sumOf, toCents } from '@/utils/money';

export interface CfdiVisualModel {
  uuid: string;
  version: string;
  serie: string;
  folio: string;
  tipo: CfdiPreRegistration['tipo_comprobante'];
  tipoLabel: string;
  fecha: string;
  fechaTimbrado: string;
  lugarExpedicion: string;
  emisorRfc: string;
  emisorNombre: string;
  emisorRegimen: string;
  receptorRfc: string;
  receptorNombre: string;
  receptorUsoCfdi: string;
  formaPago: string;
  metodoPago: CfdiPreRegistration['metodo_pago'];
  moneda: string;
  subtotal: Amount;
  iva: Amount;
  /** What goes between the subtotal and the total, the same in the view and in the PDF. */
  desglose: Array<{ concepto: string; importe: Amount; sinImporte: string }>;
  total: Amount;
  totalEnLetra: string;
  conceptos: CfdiConcepto[];
  noCertificadoEmisor: string;
  noCertificadoSat: string;
  selloCfdi: string;
  selloSat: string;
  cadenaOriginal: string;
  satVerifyUrl: string;
  xmlRaw: string;
  isSimulated: boolean;
}

/** What the installation did not state, in the view and in the PDF. An RFC or a name is left blank. */
export const NOT_STATED = 'No informado';
const EXEMPT = 'Exento';

const TIPO_MAP: Record<string, string> = {
  I: 'I — Ingreso',
  E: 'E — Egreso',
  P: 'P — Pago (REP)',
  N: 'N — Nómina',
};

function pseudoHash(seed: string, len: number): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let out = '';
  for (let i = 0; i < len; i++) {
    h = Math.imul(h ^ (h >>> 13), 1274126177) + i * 31;
    out += chars[Math.abs(h) % chars.length];
  }
  return out;
}

/** A drawing in the shape of a QR. It does not encode the text: no reader takes an address out of it. */
export function buildQrMatrix(text: string): boolean[][] {
  const size = 21;
  const grid: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  const drawFinder = (r0: number, c0: number) => {
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 7; c++) {
        const border = r === 0 || r === 6 || c === 0 || c === 6;
        const inner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        grid[r0 + r][c0 + c] = border || inner;
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  let h = 5381;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h, 33) ^ text.charCodeAt(i)) >>> 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const inFinder =
        (r < 8 && c < 8) || (r < 8 && c >= size - 8) || (r >= size - 8 && c < 8);
      if (inFinder) continue;
      h = (Math.imul(h, 1664525) + 1013904223 + r * 17 + c * 31) >>> 0;
      grid[r][c] = (h & 3) !== 0 && ((h >>> 4) & 1) === 1;
    }
  }
  return grid;
}

function buildSynthesizedXml(m: Omit<CfdiVisualModel, 'xmlRaw'>): string {
  const conceptosXml = m.conceptos
    .map(
      (c) =>
        `    <cfdi:Concepto ClaveProdServ="${c.clave_prod_serv}" Cantidad="${c.cantidad}" ClaveUnidad="${c.clave_unidad}" Descripcion="${c.descripcion.replace(/"/g, '&quot;')}" ValorUnitario="${centsText(c.valor_unitario)}" Importe="${centsText(c.importe)}" ObjetoImp="${c.iva_tasa === 0 ? '01' : '02'}" />`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital"
  Version="${m.version}" Serie="${m.serie}" Folio="${m.folio}" Fecha="${m.fecha}T12:00:00"
  FormaPago="${m.formaPago.slice(0, 2)}" SubTotal="${centsText(m.subtotal)}" Moneda="${m.moneda}"
  Total="${centsText(m.total)}" TipoDeComprobante="${m.tipo}" MetodoPago="${m.metodoPago}"
  LugarExpedicion="${m.lugarExpedicion}" NoCertificado="${m.noCertificadoEmisor}">
  <cfdi:Emisor Rfc="${m.emisorRfc}" Nombre="${m.emisorNombre}" RegimenFiscal="${m.emisorRegimen.slice(0, 3)}" />
  <cfdi:Receptor Rfc="${m.receptorRfc}" Nombre="${m.receptorNombre}" UsoCFDI="${m.receptorUsoCfdi.slice(0, 3)}" />
  <cfdi:Conceptos>
${conceptosXml}
  </cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="${centsText(m.iva)}" />
  <cfdi:Complemento>
    <tfd:TimbreFiscalDigital Version="1.1" UUID="${m.uuid}" FechaTimbrado="${m.fechaTimbrado}"
      NoCertificadoSAT="${m.noCertificadoSat}" SelloCFD="${m.selloCfdi}" SelloSAT="${m.selloSat}" />
  </cfdi:Complemento>
</cfdi:Comprobante>`;
}

export function fromCfdiPreReg(
  pre: Omit<CfdiPreRegistration, 'status' | 'requires_approval' | 'approval_status'>,
  entityName = 'Grupo Industrial Nómada S.A. de C.V.',
  entityRfc = '',
  options?: { mode?: 'demo' | 'live'; notStamped?: boolean },
): CfdiVisualModel {
  // With real data, or with the file of a document, nothing is worked out or made up: what it does not say is said to be
  // missing. The examples of the demonstration are the only ones completed, and they bring no file.
  const asGiven = options?.mode === 'live' || Boolean(pre.xml_raw);
  const orDemo = (stated: string | undefined, demo: string, missing = NOT_STATED) => stated || (asGiven ? missing : demo);
  // Nor is an amount worked out from the others: what is left of a total is not a tax (it may be a discount, or a withholding).
  const subtotal = pre.subtotal ?? NaN;
  const iva = pre.iva ?? NaN;
  const desglose = [
    { concepto: 'Descuento', importe: pre.descuento },
    { concepto: 'Impuestos trasladados', importe: iva, sinImporte: pre.iva_exento ? EXEMPT : NOT_STATED },
    { concepto: 'Impuestos retenidos', importe: pre.retenciones },
    { concepto: 'Traslados locales', importe: pre.locales_trasladados },
    { concepto: 'Retenciones locales', importe: pre.locales_retenidos },
  ].flatMap(({ concepto, importe = NaN, sinImporte = '' }) => (sinImporte || toCents(importe) ? [{ concepto, importe, sinImporte }] : []));
  const moneda = orDemo(pre.moneda, 'MXN', '');
  const conceptos: CfdiConcepto[] =
    pre.conceptos && pre.conceptos.length > 0
      ? pre.conceptos
      : asGiven
        ? []
        : [
          {
            clave_prod_serv: pre.tipo_comprobante === 'P' ? '84111506' : '81112101',
            cantidad: 1,
            clave_unidad: pre.tipo_comprobante === 'P' ? 'ACT' : 'E48',
            unidad: pre.tipo_comprobante === 'P' ? 'Actividad' : 'Servicio',
            descripcion: pre.tipo_comprobante === 'P' ? 'Pago (Complemento REP 2.0)' : pre.suggested_account,
            valor_unitario: subtotal,
            importe: subtotal,
            iva_tasa: pre.tipo_comprobante === 'P' ? 0 : 0.16,
          },
        ];

  // Only a whole fiscal stamp takes the mark of a simulation off: its UUID, its day, its certificate and both seals.
  const hasRealStamps = Boolean(pre.uuid && pre.fecha_timbrado && pre.no_certificado_sat && pre.sello_cfdi && pre.sello_sat);
  const isSimulated = !hasRealStamps;
  // SECURITY: Never fabricate fake SAT digital stamps in live mode.
  // Nor is a document said to be unstamped because its list gives no stamp: only its status says so.
  const unstamped = (said: string) => (options?.notStamped ? said : NOT_STATED);
  const selloCfdi = pre.sello_cfdi || (asGiven ? unstamped('SIN TIMBRE FISCAL (NO TIMBRADO)') : pseudoHash(`${pre.uuid}:cfd`, 128));
  const selloSat = pre.sello_sat || (asGiven ? unstamped('SIN TIMBRE FISCAL (NO TIMBRADO)') : pseudoHash(`${pre.uuid}:sat`, 128));
  const fechaTimbrado = pre.fecha_timbrado || (asGiven ? unstamped('PENDIENTE') : `${pre.fecha}T12:04:19`);
  const noCertEmisor = pre.no_certificado_emisor || (asGiven ? unstamped('N/A') : '00001000000509182736');
  const noCertSat = pre.no_certificado_sat || (asGiven ? unstamped('N/A') : '00001000000504465028');
  // The entity's name and RFC go together, and only on a CFDI somebody else is known to
  // have issued whose list says nothing of its receiver, never on a file that names none: a receiver that is named never gets the
  // RFC of the entity, and an issuer with no RFC may be the entity itself.
  const emisorRfc = (pre.emisor_rfc ?? '').trim();
  const issuerRfc = emisorRfc.toUpperCase();
  const ownRfc = entityRfc.trim().toUpperCase();
  const isEntity = pre.receptor_rfc
    ? pre.receptor_rfc === entityRfc
    : !pre.xml_raw && !pre.receptor_nombre && Boolean(issuerRfc && ownRfc) && issuerRfc !== ownRfc;
  const recRfc = pre.receptor_rfc || (isEntity ? entityRfc : '');
  const recNom = pre.receptor_nombre || (isEntity ? entityName : '');
  const satVerifyUrl = hasRealStamps
    ? `https://verificacfdi.facturaelectronica.sat.gob.mx/default.aspx?id=${pre.uuid}&re=${emisorRfc}&rr=${recRfc}&tt=${centsText(pre.total)}&fe=${selloCfdi.slice(-8)}`
    : `SIMULACION-NO-VALIDA-SAT:${pre.uuid}`;
  const cadenaOriginal = hasRealStamps
    ? `||1.1|${pre.uuid}|${fechaTimbrado}|${pre.rfc_prov_certif || NOT_STATED}|${selloCfdi}|${noCertSat}||`
    : 'SIMULACION — SIN CADENA ORIGINAL DE TIMBRE FISCAL DIGITAL';

  const base: Omit<CfdiVisualModel, 'xmlRaw'> = {
    uuid: pre.uuid,
    version: pre.version_cfdi ?? (asGiven ? '' : '4.0'),
    // A number with no series in it is given one that is blank: the demo's stands only for one nobody gave.
    serie: pre.serie ?? (asGiven ? '' : 'A'),
    folio: orDemo(pre.folio, pre.id.slice(-4).toUpperCase(), ''),
    tipo: pre.tipo_comprobante,
    tipoLabel: TIPO_MAP[pre.tipo_comprobante] || pre.tipo_comprobante || NOT_STATED,
    fecha: pre.fecha,
    fechaTimbrado,
    lugarExpedicion: orDemo(pre.lugar_expedicion, '06600'),
    emisorRfc,
    emisorNombre: pre.emisor_nombre ?? '',
    emisorRegimen: orDemo(pre.emisor_regimen, '601 - General de Ley Personas Morales'),
    receptorRfc: recRfc,
    receptorNombre: recNom,
    receptorUsoCfdi: orDemo(pre.receptor_uso_cfdi, pre.tipo_comprobante === 'P' ? 'CP01 - Pagos' : 'G03 - Gastos en general'),
    formaPago: orDemo(pre.forma_pago, pre.metodo_pago === 'PPD' ? '99 - Por definir' : '03 - Transferencia electrónica de fondos'),
    metodoPago: pre.metodo_pago,
    moneda,
    subtotal,
    iva,
    desglose,
    total: pre.total,
    totalEnLetra: moneda && isAmount(pre.total) ? amountToSpanishWords(pre.total, moneda) : NOT_STATED,
    conceptos,
    noCertificadoEmisor: noCertEmisor,
    noCertificadoSat: noCertSat,
    selloCfdi,
    selloSat,
    cadenaOriginal,
    satVerifyUrl,
    isSimulated,
  };
  return { ...base, xmlRaw: pre.xml_raw || (asGiven ? '' : buildSynthesizedXml(base)) };
}

/** Series and folio of a demo number. With real data the number is one datum, and nothing says which part of it is a series. */
const numberParts = (number: string, isLive: boolean): { serie: string; folio: string } => {
  const dash = isLive ? -1 : number.indexOf('-');
  return dash > 0 ? { serie: number.slice(0, dash), folio: number.slice(dash + 1) } : { serie: '', folio: number };
};

export function fromCustomerInvoice(
  inv: CustomerInvoice,
  entityName: string,
  entityRfc: string,
  options?: { mode?: 'demo' | 'live' },
): CfdiVisualModel {
  // The list gives neither the method nor the lines, and a balance does not tell the method.
  const isLive = options?.mode === 'live';
  return fromCfdiPreReg(
    {
      id: inv.id,
      uuid: inv.cfdi_uuid || (isLive ? '' : `PENDIENTE-TIMBRE-${inv.invoice_number}`),
      ...numberParts(inv.invoice_number, isLive),
      tipo_comprobante: 'I',
      emisor_rfc: entityRfc,
      emisor_nombre: entityName,
      receptor_rfc: inv.customer_rfc || '',
      receptor_nombre: inv.customer_name,
      fecha: inv.issue_date,
      subtotal: inv.subtotal,
      iva: inv.tax,
      total: inv.total,
      moneda: inv.currency,
      metodo_pago: isLive ? '' : isPositive(inv.balance_due) ? 'PPD' : 'PUE',
      conceptos: isLive ? [] : [
        {
          clave_prod_serv: '80101500',
          cantidad: 1,
          clave_unidad: 'E48',
          unidad: 'Servicio',
          descripcion: `Servicios facturados según comprobante ${inv.invoice_number}`,
          valor_unitario: inv.subtotal,
          importe: inv.subtotal,
          iva_tasa: 0.16,
        },
      ],
      suggested_account: '4010-01 · Ventas y Servicios Gravados 16%',
      classification_reason: 'CFDI emitido desde módulo Clientes CxC.',
      confidence: 1,
    },
    inv.customer_name,
    inv.customer_rfc || '',
    { ...options, notStamped: !inv.cfdi_uuid && ['none', 'pending', 'failed'].includes(inv.cfdi_status) },
  );
}

export function fromVendorBill(
  bill: VendorBill,
  entityName: string,
  entityRfc: string,
  options?: { mode?: 'demo' | 'live' },
): CfdiVisualModel {
  const isLive = options?.mode === 'live';
  return fromCfdiPreReg(
    {
      id: bill.id,
      uuid: bill.cfdi_uuid || (isLive ? '' : `SIN-UUID-${bill.bill_number}`),
      ...numberParts(bill.bill_number, isLive),
      tipo_comprobante: 'I',
      emisor_rfc: bill.vendor_rfc || '',
      emisor_nombre: bill.vendor_name,
      receptor_rfc: entityRfc,
      receptor_nombre: entityName,
      fecha: bill.issue_date,
      subtotal: bill.subtotal,
      iva: bill.tax,
      total: bill.total,
      moneda: bill.currency,
      metodo_pago: isLive ? '' : isPositive(bill.balance_due) ? 'PPD' : 'PUE',
      conceptos: isLive ? [] : [
        {
          clave_prod_serv: '81112101',
          cantidad: 1,
          clave_unidad: 'E48',
          unidad: 'Servicio',
          descripcion: `Servicios recibidos de ${bill.vendor_name} (${bill.bill_number})`,
          valor_unitario: bill.subtotal,
          importe: bill.subtotal,
          iva_tasa: 0.16,
        },
      ],
      suggested_account: '2010-01 · Proveedores Nacionales',
      classification_reason: 'Factura de proveedor CxP.',
      confidence: 1,
    },
    entityName,
    entityRfc,
    options,
  );
}

/** What an element says of itself. CFDI before 3.3 write the names of their attributes in lower case. */
const attr = (node: Element | undefined, name: string): string | undefined =>
  Array.from(node?.attributes ?? []).find((a) => a.name.toLowerCase() === name.toLowerCase())?.value.trim() || undefined;

/** The amount of an attribute, with the digits it is written with. */
const stated = (node: Element | undefined, attribute: string): Amount | undefined => {
  const given = attr(node, attribute);
  return isAmount(given) ? given : undefined;
};

const LOCAL_TAXES_NAMESPACE = 'http://www.sat.gob.mx/implocal';
const CFDI_NAMESPACES = ['http://www.sat.gob.mx/cfd/4', 'http://www.sat.gob.mx/cfd/3'];
/** How a CFDI 3.3 or 4.0 says it is paid. Before them the same words named other things, so none is read as one of these. */
const METHODS = ['PUE', 'PPD'] as const;
const STAMP_NAMESPACE = 'http://www.sat.gob.mx/TimbreFiscalDigital';
const UUID_SHAPE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The children of an element with that name in that namespace, whatever its prefix. */
const childrenOf = (node: Element, namespace: string | null, name: string): Element[] =>
  Array.from(node.children).filter((el) => el.namespaceURI === namespace && el.localName === name);

/**
 * The receipt of the file: its root, in a namespace of the SAT's CFDI. One inside another document is a part of
 * that document, and a file the browser could not read to its end is none, though some keep what they had read.
 */
const receiptOf = (doc: Document): Element | null => {
  const root = doc.documentElement;
  if (root.localName !== 'Comprobante' || !CFDI_NAMESPACES.includes(root.namespaceURI ?? '')) return null;
  return Array.from(root.children).some((el) => el.localName === 'parsererror') ? null : root;
};

/**
 * The taxes the receipt states: in its own summary or, without one, in its concepts. The total it gives of them goes
 * first, and then the sum of their amounts, if none is missing. They are never what is left between the subtotal and
 * the total: that may be a discount, and it hides what was withheld (MNE-001-1440).
 */
const statedTaxes = (receipt: Element, concepts: Element[]): Pick<CfdiPreRegistration, 'iva' | 'iva_desglosado' | 'iva_exento' | 'retenciones'> => {
  const own = (nodes: Element[], name: string) => nodes.flatMap((el) => childrenOf(el, receipt.namespaceURI, name));
  const summary = own([receipt], 'Impuestos');
  const sources = [summary, own(concepts, 'Impuestos')];
  const isExempt = (tax: Element) => attr(tax, 'TipoFactor')?.toLowerCase() === 'exento';
  // The code of the SAT, or the name that CFDI before 3.3 write.
  const isIva = (tax: Element) => ['002', 'IVA'].includes(attr(tax, 'Impuesto')?.toUpperCase() ?? '');
  const sum = (taxes: Element[]) => (taxes.length > 0 ? sumOf(taxes.map((tax) => stated(tax, 'Importe') ?? NaN)) : undefined);
  const read = (total: string, group: string, each: string) => {
    const lists = sources.map((source) => own(own(source, group), each));
    const taxed = lists.map((taxes) => taxes.filter((tax) => !isExempt(tax)));
    /** The first source that lists taxes and the amount of each. */
    const whole = taxed.find((taxes) => isAmount(sum(taxes)));
    const listed = whole ? sum(whole) : taxed.some((taxes) => taxes.length > 0) ? NaN : undefined;
    return { taxes: lists.flat(), amount: (summary.length === 1 ? stated(summary[0], total) : undefined) ?? listed, iva: sum((whole ?? []).filter(isIva)) };
  };
  const transferred = read('TotalImpuestosTrasladados', 'Traslados', 'Traslado');
  return {
    iva: transferred.amount,
    iva_desglosado: transferred.iva,
    iva_exento: (transferred.amount === undefined && transferred.taxes.length > 0 && transferred.taxes.every(isExempt)) || undefined,
    retenciones: read('TotalImpuestosRetenidos', 'Retenciones', 'Retencion').amount,
  };
};

/**
 * What the receipt says, each datum read only from its own element: an issuer named inside a complement, an
 * addenda, a comment or the name of the receiver is not the issuer of the receipt (MNE-001-1440). Its fiscal
 * stamp is the one in its own complement and in the namespace of the SAT; of several, none is known to be its own.
 * The seals are read, not verified.
 */
export function parseRealCfdiXml(xmlText: string): Partial<CfdiPreRegistration> {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'application/xml');
    const comp = receiptOf(doc);
    if (!comp) return { xml_raw: xmlText };
    /** The parts of the receipt itself, in its own namespace. */
    const parts = (name: string) => childrenOf(comp, comp.namespaceURI, name);
    const emisor = parts('Emisor')[0];
    const receptor = parts('Receptor')[0];
    const stamps = parts('Complemento').flatMap((el) => childrenOf(el, STAMP_NAMESPACE, 'TimbreFiscalDigital'));
    const tfd = stamps.length === 1 && UUID_SHAPE.test(attr(stamps[0], 'UUID') ?? '') ? stamps[0] : undefined;
    const conceptoNodes = parts('Conceptos').flatMap((el) => childrenOf(el, comp.namespaceURI, 'Concepto'));

    const conceptos: CfdiConcepto[] = conceptoNodes.map((n) => ({
      clave_prod_serv: attr(n, 'ClaveProdServ') ?? '',
      cantidad: stated(n, 'Cantidad') ?? NaN,
      clave_unidad: attr(n, 'ClaveUnidad') ?? '',
      unidad: attr(n, 'Unidad'),
      descripcion: attr(n, 'Descripcion') ?? '',
      valor_unitario: stated(n, 'ValorUnitario') ?? NaN,
      importe: stated(n, 'Importe') ?? NaN,
    }));

    const locals = parts('Complemento').flatMap((el) => childrenOf(el, LOCAL_TAXES_NAMESPACE, 'ImpuestosLocales'));
    const localTaxes = locals.length === 1 ? locals[0] : undefined;
    const fechaRaw = attr(comp, 'Fecha') || '';

    return {
      uuid: attr(tfd, 'UUID'),
      version_cfdi: attr(comp, 'Version'),
      serie: attr(comp, 'Serie'),
      folio: attr(comp, 'Folio'),
      tipo_comprobante: attr(comp, 'TipoDeComprobante')?.[0].toUpperCase() as CfdiPreRegistration['tipo_comprobante'] | undefined,
      emisor_rfc: attr(emisor, 'Rfc'),
      emisor_nombre: attr(emisor, 'Nombre'),
      emisor_regimen: attr(emisor, 'RegimenFiscal'),
      receptor_rfc: attr(receptor, 'Rfc'),
      receptor_nombre: attr(receptor, 'Nombre'),
      receptor_uso_cfdi: attr(receptor, 'UsoCFDI'),
      lugar_expedicion: attr(comp, 'LugarExpedicion'),
      fecha: fechaRaw ? fechaRaw.slice(0, 10) : undefined,
      subtotal: stated(comp, 'SubTotal'),
      descuento: stated(comp, 'Descuento'),
      ...statedTaxes(comp, conceptoNodes),
      locales_trasladados: stated(localTaxes, 'TotaldeTraslados'),
      locales_retenidos: stated(localTaxes, 'TotaldeRetenciones'),
      total: stated(comp, 'Total'),
      moneda: attr(comp, 'Moneda'),
      forma_pago: attr(comp, 'FormaPago'),
      metodo_pago: METHODS.find((method) => method === attr(comp, 'MetodoPago')?.toUpperCase()),
      no_certificado_emisor: attr(comp, 'NoCertificado'),
      no_certificado_sat: attr(tfd, 'NoCertificadoSAT'),
      sello_cfdi: attr(tfd, 'SelloCFD'),
      sello_sat: attr(tfd, 'SelloSAT'),
      fecha_timbrado: attr(tfd, 'FechaTimbrado'),
      rfc_prov_certif: attr(tfd, 'RfcProvCertif'),
      conceptos: conceptos.length > 0 ? conceptos : undefined,
      xml_raw: xmlText,
    };
  } catch {
    return { xml_raw: xmlText };
  }
}

// ─── Native Zero-Dependency Vector PDF 1.4 Generator (US Letter 612x792 pt) ───

/** What WinAnsi draws between 0x80 and 0x9F, of what a name or a description brings. */
const WIN_ANSI: Record<string, number> = {
  '€': 0x80, '…': 0x85, 'Š': 0x8a, 'Ž': 0x8e, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, 'š': 0x9a, 'ž': 0x9e, 'Ÿ': 0x9f,
};

/**
 * One character of a PDF string in WinAnsi, the encoding its fonts declare. An RFC may carry Ñ or &,
 * and the one with N in its place is of somebody else, so they are kept. A byte over ASCII goes as an
 * octal escape: the offsets of the file count one byte per character. What the font cannot draw loses
 * its accent, or is a «?».
 */
const pdfChar = (char: string): string => {
  const code = WIN_ANSI[char] ?? char.codePointAt(0) ?? 0;
  if ('\\()'.includes(char)) return `\\${char}`;
  if (code >= 0x20 && code <= 0x7e) return char;
  if (char in WIN_ANSI || (code > 0xa0 && code <= 0xff)) return `\\${code.toString(8)}`;
  if (/\s/.test(char)) return ' ';
  const bare = char.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return /^[A-Za-z]$/.test(bare) ? bare : '?';
};
const pdfText = (text: string): string => Array.from(text.normalize('NFC'), pdfChar).join('');

function wrapText(text: string, maxChars: number): string[] {
  const clean = text.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return [clean || ''];
  const words = clean.split(' ');
  const out: string[] = [];
  let line = '';
  for (const w of words) {
    if (w.length > maxChars) {
      if (line) {
        out.push(line);
        line = '';
      }
      for (let i = 0; i < w.length; i += maxChars) out.push(w.slice(i, i + maxChars));
    } else if (!line) {
      line = w;
    } else if (line.length + 1 + w.length <= maxChars) {
      line += ` ${w}`;
    } else {
      out.push(line);
      line = w;
    }
  }
  if (line) out.push(line);
  return out.length ? out : [''];
}

/** `$1,160.00 USD`, or that nobody stated it. A unit price keeps the decimals it has beyond the cent. */
const moneyTxt = (amount: Amount, currency: string, everyDecimal = false): string => {
  const figure = figureOf(amount, 'en-US', '', everyDecimal);
  return figure === null ? NOT_STATED : `$${figure} ${currency}`.trim();
};

type Font = 'F1' | 'F2' | 'F3';
const INK = '0.11 0.13 0.15';
const GREY = '0.39 0.45 0.51';
const GREEN = '0.00 0.47 0.40';
const BORDER = '0.84 0.87 0.90';
/** Where the page ends for what flows, above its footer. */
const BOTTOM = 66;
/** How many letters of the fixed-width font fit: each is 0.6 of its size, so what is given is wrapped by measure and never drawn over the edge. */
const fits = (width: number, size: number): number => Math.floor(width / (size * 0.6));

/** The columns of the concepts, `x` being the right edge of a figure. */
const COLUMNS: Array<{ title: string; x: number; width: number; right?: boolean; of: (c: CfdiConcepto) => string }> = [
  { title: 'ClaveSAT', x: 42, width: 46, of: (c) => c.clave_prod_serv || '-' },
  { title: 'Cant.', x: 90, width: 60, of: (c) => quantityText(c.cantidad, '-') },
  { title: 'Unidad', x: 152, width: 34, of: (c) => c.clave_unidad || '-' },
  { title: 'Descripcion', x: 190, width: 164, of: (c) => c.descripcion || '-' },
  { title: 'V. Unitario', x: 462, width: 104, right: true, of: (c) => moneyTxt(c.valor_unitario, '', true) },
  { title: 'Importe', x: 570, width: 104, right: true, of: (c) => moneyTxt(c.importe, '') },
];

/**
 * The document, on as many pages as it takes: every concept, and every text whole. A box is as tall as
 * what it says, and what does not fit goes on on the next page, under the same title.
 */
export function generateCfdiPdfBytes(model: CfdiVisualModel): Uint8Array {
  const pages: string[][] = [[]];
  let y = 762;
  const draw = (command: string) => pages[pages.length - 1].push(command);
  const text = (x: number, at: number, str: string, size = 9, font: Font = 'F1', rgb = INK) => {
    draw(`BT ${rgb} rg /${font} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${at.toFixed(2)} Tm (${pdfText(str)}) Tj ET`);
  };
  /** Fixed-width text that ends at `edge`. */
  const textTo = (edge: number, at: number, str: string, size: number, rgb = INK) => text(edge - str.length * size * 0.6, at, str, size, 'F3', rgb);
  const rect = (x: number, at: number, w: number, h: number, fillRgb?: string, strokeRgb?: string) => {
    if (fillRgb) draw(`${fillRgb} rg ${x} ${at.toFixed(2)} ${w} ${h.toFixed(2)} re f`);
    if (strokeRgb) draw(`${strokeRgb} RG 0.6 w ${x} ${at.toFixed(2)} ${w} ${h.toFixed(2)} re S`);
  };
  const line = (x1: number, x2: number, at: number, strokeRgb = '0.82 0.84 0.86') => draw(`${strokeRgb} RG 0.6 w ${x1} ${at.toFixed(2)} m ${x2} ${at.toFixed(2)} l S`);

  const cfdi = ['CFDI', model.version].filter(Boolean).join(' ');
  const title = model.isSimulated
    ? `SIMULACION / NO VALIDO FISCALMENTE — VISTA PREVIA ${cfdi}`
    : `${cfdi} — REPRESENTACION IMPRESA DE COMPROBANTE FISCAL DIGITAL`;
  /** The band every page opens with. */
  const band = (lines: Array<[text: string, rgb: string]>) => {
    const height = 30 + lines.length * 11;
    rect(36, y - height, 540, height, '0.11 0.15 0.18');
    rect(36, y - height, 540, 3.5, model.isSimulated ? '0.85 0.35 0.08' : '0.00 0.65 0.44');
    text(48, y - 18, title, 11, 'F2', '1 1 1');
    lines.forEach(([said, rgb], i) => text(48, y - 32 - i * 11, said, 8, 'F3', rgb));
    y -= height + 8;
  };
  /** Room for that much, on another page if this one has none left. `again` repeats what heads it. */
  const room = (height: number, again?: () => void) => {
    if (y - height >= BOTTOM) return;
    pages.push([]);
    y = 762;
    band(wrapText(`UUID: ${model.uuid || NOT_STATED} (continuacion)`, fits(516, 8)).map((said) => [said, '0.92 0.96 0.98']));
    again?.();
  };
  /** Several data on a line, as many as fit, and each of them whole. */
  const joined = (data: string[], width: number, size: number): string[] => {
    const lines: string[] = [];
    for (const datum of data) {
      const last = lines.at(-1);
      if (last !== undefined && `${last}   |   ${datum}`.length <= fits(width, size)) lines[lines.length - 1] = `${last}   |   ${datum}`;
      else lines.push(...wrapText(datum, fits(width, size)));
    }
    return lines;
  };
  type Said = { lines: string[]; size?: number; font?: Font; rgb?: string };
  const heightOf = (said: Said[]) => said.reduce((sum, s) => sum + s.lines.length * 12, 12);
  const box = (x: number, width: number, height: number, said: Said[], fill = '1 1 1') => {
    rect(x, y - height, width, height, fill, BORDER);
    let at = y - 14;
    for (const { lines, size = 8, font = 'F3', rgb } of said) for (const l of lines) { text(x + 8, at, l, size, font, rgb); at -= 12; }
  };

  band([
    ...joined([model.emisorNombre, `RFC: ${model.emisorRfc || NOT_STATED}`].filter(Boolean), 516, 8).map((said): [string, string] => [said, '0.92 0.96 0.98']),
    ...joined([`Serie/Folio: ${folioOf(model) || NOT_STATED}`, `Tipo: ${model.tipoLabel}`, `Expedicion CP: ${model.lugarExpedicion}`], 516, 8).map((said): [string, string] => [said, '0.78 0.85 0.88']),
  ]);

  // Fiscal folio, dates and certificates
  const folio: Said[] = [
    { lines: joined([`FOLIO FISCAL (UUID): ${model.uuid || NOT_STATED}`], 524, 8.5), size: 8.5 },
    { lines: joined([`Fecha Emision: ${model.fecha || NOT_STATED}`, `Fecha Timbrado: ${model.fechaTimbrado}`], 524, 8) },
    { lines: joined([`No. Cert. Emisor: ${model.noCertificadoEmisor}`, `No. Cert. SAT: ${model.noCertificadoSat}`], 524, 7.5), size: 7.5, rgb: GREY },
  ];
  box(36, 540, heightOf(folio), folio, '0.96 0.97 0.98');
  y -= heightOf(folio) + 8;

  // Issuer and receiver, side by side
  const party = (kind: string, name: string, rfc: string, last: string): Said[] => [
    { lines: [kind], font: 'F2', rgb: GREEN },
    { lines: name ? wrapText(name, fits(248, 8)) : [] },
    { lines: wrapText(`RFC: ${rfc || NOT_STATED}`, fits(248, 8)) },
    { lines: wrapText(last, fits(248, 7.5)), size: 7.5, rgb: GREY },
  ];
  const parties = [
    party('EMISOR', model.emisorNombre, model.emisorRfc, `Regimen: ${model.emisorRegimen}`),
    party('RECEPTOR', model.receptorNombre, model.receptorRfc, `Uso CFDI: ${model.receptorUsoCfdi}`),
  ];
  const tallest = Math.max(...parties.map(heightOf));
  room(tallest);
  parties.forEach((said, i) => box(36 + i * 276, 264, tallest, said));
  y -= tallest + 8;

  // Payment terms
  const terms: Said[] = [{ lines: joined([`Metodo de Pago: ${model.metodoPago || NOT_STATED}`, `Forma de Pago: ${model.formaPago}`, `Moneda: ${model.moneda || NOT_STATED}`], 524, 7.5), size: 7.5 }];
  room(heightOf(terms));
  box(36, 540, heightOf(terms), terms, '0.96 0.97 0.98');
  y -= heightOf(terms) + 8;

  // Concepts
  const tableHeader = () => {
    rect(36, y - 18, 540, 18, '0.11 0.15 0.18');
    for (const { title: said, x, right } of COLUMNS) {
      if (right) textTo(x, y - 12, said, 7, '1 1 1');
      else text(x, y - 12, said, 7, 'F3', '1 1 1');
    }
    y -= 18;
  };
  room(50);
  tableHeader();
  if (model.conceptos.length === 0) {
    text(42, y - 12, `Conceptos: ${NOT_STATED}`, 7.8, 'F1');
    y -= 18;
  }
  for (const concept of model.conceptos) {
    const cells = COLUMNS.map((column) => wrapText(column.of(concept), fits(column.width, 7)));
    const count = Math.max(...cells.map((cell) => cell.length));
    // A row stays on one page, unless its text alone would take most of one.
    room(Math.min(count * 9 + 7, 300), tableHeader);
    y -= 3;
    for (let i = 0; i < count; i++) {
      room(13, tableHeader);
      COLUMNS.forEach(({ x, right }, c) => {
        const said = cells[c][i];
        if (!said) return;
        if (right) textTo(x, y - 8, said, 7);
        else text(x, y - 8, said, 7, 'F3');
      });
      y -= 9;
    }
    y -= 4;
    line(36, 576, y);
  }
  y -= 10;

  // Totals, and the total in words
  const vatNote = {
    PPD: 'IVA PPD: Acreditable/Trasladable contra REP (flujo de efectivo).',
    PUE: 'IVA PUE: Efecto en flujo de efectivo inmediato.',
    '': `Metodo de pago: ${NOT_STATED}`,
  }[model.metodoPago];
  const words: Said[] = [
    { lines: ['IMPORTE CON LETRA:'], size: 7.5, font: 'F2', rgb: '0.30 0.35 0.40' },
    { lines: wrapText(model.totalEnLetra, fits(268, 7.8)), size: 7.8 },
    { lines: [vatNote], size: 7, font: 'F1', rgb: '0.35 0.40 0.45' },
  ];
  const totalsHeight = Math.max(heightOf(words), 44 + model.desglose.length * 14);
  room(totalsHeight);
  box(36, 284, totalsHeight, words, '0.97 0.97 0.95');
  rect(328, y - totalsHeight, 248, totalsHeight, '1 1 1', '0.82 0.84 0.86');
  text(336, y - 16, 'Subtotal:', 8, 'F1');
  textTo(570, y - 16, moneyTxt(model.subtotal, model.moneda), 8);
  model.desglose.forEach(({ concepto, importe, sinImporte }, i) => {
    text(336, y - 30 - i * 14, `${concepto}:`, 8, 'F1');
    textTo(570, y - 30 - i * 14, isAmount(importe) ? moneyTxt(importe, model.moneda) : sinImporte, 8);
  });
  const totalAt = y - 36 - model.desglose.length * 14;
  line(334, 570, totalAt + 14, '0.60 0.65 0.70');
  text(336, totalAt, 'TOTAL:', 9, 'F2', GREEN);
  textTo(570, totalAt, moneyTxt(model.total, model.moneda), 8.5, GREEN);
  y -= totalsHeight + 14;

  // The drawing of a QR, which carries no address to read: it never says that it verifies. The stamps go beside it.
  const qrSize = 96;
  room(qrSize + 16);
  const qrGrid = buildQrMatrix(model.satVerifyUrl);
  const cell = qrSize / qrGrid.length;
  rect(36, y - qrSize, qrSize, qrSize, '1 1 1', '0.82 0.84 0.86');
  qrGrid.forEach((row, r) => row.forEach((on, c) => {
    if (on) draw(`0 0 0 rg ${(36 + c * cell).toFixed(2)} ${(y - (r + 1) * cell).toFixed(2)} ${cell.toFixed(2)} ${cell.toFixed(2)} re f`);
  }));
  text(36, y - qrSize - 11, model.isSimulated ? 'QR Simulado (No valido SAT)' : 'QR ilustrativo (no verifica)', 7, 'F1', '0.75 0.20 0.10');
  y -= 8;
  for (const [heading, stamp] of [
    ['SELLO DIGITAL DEL CFDI:', model.selloCfdi],
    ['SELLO DIGITAL DEL SAT:', model.selloSat],
    ['CADENA ORIGINAL DEL COMPLEMENTO DE CERTIFICACION DIGITAL DEL SAT:', model.cadenaOriginal],
  ]) {
    room(20);
    text(146, y, heading, 7.2, 'F2', GREEN);
    y -= 10;
    for (const said of wrapText(stamp, fits(430, 6.8))) {
      room(8.5);
      text(146, y, said, 6.8, 'F3', '0.25 0.28 0.32');
      y -= 8.5;
    }
    y -= 4;
  }

  const encoder = new TextEncoder();
  const contents = pages.map((commands, i) => {
    const footer = `Este documento es una representacion impresa de un ${cfdi} generada desde Mnemosine (sedecim-com/Accounting).`;
    return [
      ...commands,
      '0.82 0.84 0.86 RG 0.6 w 36 56 m 576 56 l S',
      `BT 0.40 0.45 0.50 rg /F1 7.5 Tf 1 0 0 1 36 42 Tm (${pdfText(footer)}) Tj ET`,
      `BT 0.40 0.45 0.50 rg /F3 7.5 Tf 1 0 0 1 505 42 Tm (${pdfText(`Página ${i + 1} de ${pages.length}`)}) Tj ET`,
    ].join('\n');
  });

  // Objects 1 to 5 are the catalogue, the tree and the fonts; then each page, and its contents after it.
  const pageObject = (i: number) => 6 + i * 2;
  const bodies = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${contents.map((_, i) => `${pageObject(i)} 0 R`).join(' ')}] /Count ${contents.length} >>`,
    ...['Helvetica', 'Helvetica-Bold', 'Courier'].map((font) => `<< /Type /Font /Subtype /Type1 /BaseFont /${font} /Encoding /WinAnsiEncoding >>`),
    ...contents.flatMap((stream, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${pageObject(i) + 1} 0 R >>`,
      `<< /Length ${encoder.encode(stream).length} >>\nstream\n${stream}\nendstream`,
    ]),
  ];

  // Every byte of the file is ASCII, so its length is that of its text.
  let body = '%PDF-1.4\n';
  const offsets = bodies.map((object, i) => {
    const at = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('');
  return encoder.encode(
    `${body}xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`,
  );
}

/** Series and folio of a document, or only the one it states. */
export const folioOf = (model: Pick<CfdiVisualModel, 'serie' | 'folio'>): string => [model.serie, model.folio].filter(Boolean).join('-');

const fileNameOf = (model: CfdiVisualModel, extension: 'pdf' | 'xml'): string =>
  `${['CFDI', folioOf(model), model.uuid.slice(0, 8)].filter(Boolean).join('_')}.${extension}`;

export function downloadCfdiPdf(model: CfdiVisualModel): string {
  const bytes = generateCfdiPdfBytes(model);
  const blob = new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' });
  const filename = fileNameOf(model, 'pdf');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return filename;
}

export function downloadCfdiXml(model: CfdiVisualModel): string {
  const blob = new Blob([model.xmlRaw], { type: 'application/xml;charset=utf-8;' });
  const filename = fileNameOf(model, 'xml');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return filename;
}
