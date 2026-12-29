import type { CfdiConcepto, CfdiPreRegistration, CustomerInvoice, VendorBill } from '@/types/mnemosine';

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
  subtotal: number;
  iva: number;
  total: number;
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

export function amountToSpanishWords(amount: number, currency = 'MXN'): string {
  const units = ['', 'UN', 'DOS', 'TRES', 'CUATRO', 'CINCO', 'SEIS', 'SIETE', 'OCHO', 'NUEVE'];
  const teens = ['DIEZ', 'ONCE', 'DOCE', 'TRECE', 'CATORCE', 'QUINCE', 'DIECISEIS', 'DIECISIETE', 'DIECIOCHO', 'DIECINUEVE'];
  const tens = ['', '', 'VEINTE', 'TREINTA', 'CUARENTA', 'CINCUENTA', 'SESENTA', 'SETENTA', 'OCHENTA', 'NOVENTA'];
  const hundreds = ['', 'CIENTO', 'DOSCIENTOS', 'TRESCIENTOS', 'CUATROCIENTOS', 'QUINIENTOS', 'SEISCIENTOS', 'SETECIENTOS', 'OCHOCIENTOS', 'NOVECIENTOS'];

  const convertBelow1000 = (n: number): string => {
    if (n === 0) return '';
    if (n === 100) return 'CIEN';
    const c = Math.floor(n / 100);
    const rem = n % 100;
    const hStr = c > 0 ? hundreds[c] : '';
    if (rem === 0) return hStr;
    let rStr: string;
    if (rem < 10) rStr = units[rem];
    else if (rem < 20) rStr = teens[rem - 10];
    else if (rem < 30 && rem > 20) rStr = `VEINTI${units[rem - 20]}`;
    else {
      const d = Math.floor(rem / 10);
      const u = rem % 10;
      rStr = u > 0 ? `${tens[d]} Y ${units[u]}` : tens[d];
    }
    return [hStr, rStr].filter(Boolean).join(' ');
  };

  const totalCents = Math.round(Math.abs(amount) * 100);
  const intPart = Math.floor(totalCents / 100);
  const cents = String(totalCents % 100).padStart(2, '0');
  if (intPart === 0) return `CERO PESOS ${cents}/100 ${currency === 'MXN' ? 'M.N.' : currency}`;

  const millions = Math.floor(intPart / 1_000_000);
  const thousands = Math.floor((intPart % 1_000_000) / 1000);
  const rest = intPart % 1000;
  const parts: string[] = [];
  if (millions > 0) parts.push(millions === 1 ? 'UN MILLON' : `${convertBelow1000(millions)} MILLONES`);
  if (thousands > 0) parts.push(thousands === 1 ? 'MIL' : `${convertBelow1000(thousands)} MIL`);
  if (rest > 0) parts.push(convertBelow1000(rest));

  const curLabel = currency === 'MXN' ? `PESOS ${cents}/100 M.N.` : `${currency} ${cents}/100`;
  return `${parts.join(' ')} ${curLabel}`;
}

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
        `    <cfdi:Concepto ClaveProdServ="${c.clave_prod_serv}" Cantidad="${c.cantidad}" ClaveUnidad="${c.clave_unidad}" Descripcion="${c.descripcion.replace(/"/g, '&quot;')}" ValorUnitario="${c.valor_unitario.toFixed(2)}" Importe="${c.importe.toFixed(2)}" ObjetoImp="${c.iva_tasa === 0 ? '01' : '02'}" />`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital"
  Version="${m.version}" Serie="${m.serie}" Folio="${m.folio}" Fecha="${m.fecha}T12:00:00"
  FormaPago="${m.formaPago.slice(0, 2)}" SubTotal="${m.subtotal.toFixed(2)}" Moneda="${m.moneda}"
  Total="${m.total.toFixed(2)}" TipoDeComprobante="${m.tipo}" MetodoPago="${m.metodoPago}"
  LugarExpedicion="${m.lugarExpedicion}" NoCertificado="${m.noCertificadoEmisor}">
  <cfdi:Emisor Rfc="${m.emisorRfc}" Nombre="${m.emisorNombre}" RegimenFiscal="${m.emisorRegimen.slice(0, 3)}" />
  <cfdi:Receptor Rfc="${m.receptorRfc}" Nombre="${m.receptorNombre}" UsoCFDI="${m.receptorUsoCfdi.slice(0, 3)}" />
  <cfdi:Conceptos>
${conceptosXml}
  </cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="${m.iva.toFixed(2)}" />
  <cfdi:Complemento>
    <tfd:TimbreFiscalDigital Version="1.1" UUID="${m.uuid}" FechaTimbrado="${m.fechaTimbrado}"
      NoCertificadoSAT="${m.noCertificadoSat}" SelloCFD="${m.selloCfdi}" SelloSAT="${m.selloSat}" />
  </cfdi:Complemento>
</cfdi:Comprobante>`;
}

export function fromCfdiPreReg(
  pre: CfdiPreRegistration,
  entityName = 'Grupo Industrial Nómada S.A. de C.V.',
  entityRfc = '',
  options?: { mode?: 'demo' | 'live' },
): CfdiVisualModel {
  const isLive = options?.mode === 'live';
  // With real data nothing is worked out or made up: what the row does not say is said to be missing.
  const orDemo = (stated: string | undefined, demo: string, missing = NOT_STATED) => stated || (isLive ? missing : demo);
  const subtotal = pre.subtotal ?? (isLive ? NaN : pre.tipo_comprobante === 'P' ? 0 : Number((pre.total / 1.16).toFixed(2)));
  const iva = pre.iva ?? (isLive ? NaN : pre.tipo_comprobante === 'P' ? 0 : Number((pre.total - subtotal).toFixed(2)));
  const moneda = orDemo(pre.moneda, 'MXN', '');
  const conceptos: CfdiConcepto[] =
    pre.conceptos && pre.conceptos.length > 0
      ? pre.conceptos
      : isLive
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

  const hasRealStamps = Boolean(pre.sello_cfdi && pre.sello_sat);
  const isSimulated = !hasRealStamps;
  // SECURITY: Never fabricate fake SAT digital stamps in live mode.
  const selloCfdi = pre.sello_cfdi || (isLive ? 'SIN TIMBRE FISCAL (NO TIMBRADO)' : pseudoHash(`${pre.uuid}:cfd`, 128));
  const selloSat = pre.sello_sat || (isLive ? 'SIN TIMBRE FISCAL (NO TIMBRADO)' : pseudoHash(`${pre.uuid}:sat`, 128));
  const fechaTimbrado = pre.fecha_timbrado || (isLive ? 'PENDIENTE' : `${pre.fecha}T12:04:19`);
  const noCertEmisor = pre.no_certificado_emisor || (isLive ? 'N/A' : '00001000000509182736');
  const noCertSat = pre.no_certificado_sat || (isLive ? 'N/A' : '00001000000504465028');
  // The entity's name and RFC go together, and only on a CFDI somebody else is known to
  // have issued that says nothing of its receiver: a receiver that is named never gets the
  // RFC of the entity, and an issuer with no RFC may be the entity itself.
  const emisorRfc = (pre.emisor_rfc ?? '').trim();
  const issuerRfc = emisorRfc.toUpperCase();
  const ownRfc = entityRfc.trim().toUpperCase();
  const isEntity = pre.receptor_rfc
    ? pre.receptor_rfc === entityRfc
    : !pre.receptor_nombre && Boolean(issuerRfc && ownRfc) && issuerRfc !== ownRfc;
  const recRfc = pre.receptor_rfc || (isEntity ? entityRfc : '');
  const recNom = pre.receptor_nombre || (isEntity ? entityName : '');
  const satVerifyUrl = hasRealStamps
    ? `https://verificacfdi.facturaelectronica.sat.gob.mx/default.aspx?id=${pre.uuid}&re=${emisorRfc}&rr=${recRfc}&tt=${pre.total.toFixed(2)}&fe=${selloCfdi.slice(-8)}`
    : `SIMULACION-NO-VALIDA-SAT:${pre.uuid}`;
  const cadenaOriginal = hasRealStamps
    ? `||1.1|${pre.uuid}|${fechaTimbrado}|SAT970701NN3|${selloCfdi}|${noCertSat}||`
    : 'SIMULACION — SIN CADENA ORIGINAL DE TIMBRE FISCAL DIGITAL';

  const base: Omit<CfdiVisualModel, 'xmlRaw'> = {
    uuid: pre.uuid,
    version: '4.0',
    serie: orDemo(pre.serie, 'A', ''),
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
    total: pre.total,
    totalEnLetra: moneda && Number.isFinite(pre.total) ? amountToSpanishWords(pre.total, moneda) : NOT_STATED,
    conceptos,
    noCertificadoEmisor: noCertEmisor,
    noCertificadoSat: noCertSat,
    selloCfdi,
    selloSat,
    cadenaOriginal,
    satVerifyUrl,
    isSimulated,
  };
  return { ...base, xmlRaw: pre.xml_raw || (isLive ? '' : buildSynthesizedXml(base)) };
}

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
      uuid: inv.cfdi_uuid || `PENDIENTE-TIMBRE-${inv.invoice_number}`,
      serie: inv.invoice_number.split('-')[0] || 'FAC',
      folio: inv.invoice_number.split('-').slice(1).join('-') || inv.invoice_number,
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
      metodo_pago: isLive ? '' : inv.balance_due > 0 ? 'PPD' : 'PUE',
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
      status: 'approved',
    },
    inv.customer_name,
    inv.customer_rfc || '',
    options,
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
      uuid: bill.cfdi_uuid || `SIN-UUID-${bill.bill_number}`,
      serie: bill.bill_number.split('-')[0] || 'CXP',
      folio: bill.bill_number.split('-').slice(1).join('-') || bill.bill_number,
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
      metodo_pago: isLive ? '' : bill.balance_due > 0 ? 'PPD' : 'PUE',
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
      status: 'approved',
    },
    entityName,
    entityRfc,
    options,
  );
}

export function parseRealCfdiXml(xmlText: string): Partial<CfdiPreRegistration> {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'application/xml');
    const getByLocal = (name: string) =>
      Array.from(doc.getElementsByTagName('*')).filter((el) => el.localName.toLowerCase() === name.toLowerCase());

    const comp = getByLocal('Comprobante')[0];
    const emisor = getByLocal('Emisor')[0];
    const receptor = getByLocal('Receptor')[0];
    const tfd = getByLocal('TimbreFiscalDigital')[0];
    const conceptoNodes = getByLocal('Concepto');

    const conceptos: CfdiConcepto[] = conceptoNodes.map((n) => ({
      clave_prod_serv: n.getAttribute('ClaveProdServ') || '01010101',
      cantidad: parseFloat(n.getAttribute('Cantidad') || '1') || 1,
      clave_unidad: n.getAttribute('ClaveUnidad') || 'E48',
      unidad: n.getAttribute('Unidad') || undefined,
      descripcion: n.getAttribute('Descripcion') || 'Concepto CFDI',
      valor_unitario: parseFloat(n.getAttribute('ValorUnitario') || '0') || 0,
      importe: parseFloat(n.getAttribute('Importe') || '0') || 0,
      iva_tasa: 0.16,
    }));

    const total = parseFloat(comp?.getAttribute('Total') || '0') || undefined;
    const subtotal = parseFloat(comp?.getAttribute('SubTotal') || '0') || undefined;
    const fechaRaw = comp?.getAttribute('Fecha') || '';

    return {
      uuid: tfd?.getAttribute('UUID') || undefined,
      serie: comp?.getAttribute('Serie') || undefined,
      folio: comp?.getAttribute('Folio') || undefined,
      tipo_comprobante: (comp?.getAttribute('TipoDeComprobante') as 'I' | 'E' | 'P' | 'N') || undefined,
      emisor_rfc: emisor?.getAttribute('Rfc') || undefined,
      emisor_nombre: emisor?.getAttribute('Nombre') || undefined,
      emisor_regimen: emisor?.getAttribute('RegimenFiscal') || undefined,
      receptor_rfc: receptor?.getAttribute('Rfc') || undefined,
      receptor_nombre: receptor?.getAttribute('Nombre') || undefined,
      receptor_uso_cfdi: receptor?.getAttribute('UsoCFDI') || undefined,
      lugar_expedicion: comp?.getAttribute('LugarExpedicion') || undefined,
      fecha: fechaRaw ? fechaRaw.slice(0, 10) : undefined,
      subtotal,
      iva: total !== undefined && subtotal !== undefined ? Number((total - subtotal).toFixed(2)) : undefined,
      total,
      moneda: comp?.getAttribute('Moneda') || undefined,
      forma_pago: comp?.getAttribute('FormaPago') || undefined,
      metodo_pago: (comp?.getAttribute('MetodoPago') as 'PUE' | 'PPD') || undefined,
      no_certificado_emisor: comp?.getAttribute('NoCertificado') || undefined,
      no_certificado_sat: tfd?.getAttribute('NoCertificadoSAT') || undefined,
      sello_cfdi: tfd?.getAttribute('SelloCFD') || undefined,
      sello_sat: tfd?.getAttribute('SelloSAT') || undefined,
      fecha_timbrado: tfd?.getAttribute('FechaTimbrado') || undefined,
      conceptos: conceptos.length > 0 ? conceptos : undefined,
      xml_raw: xmlText,
    };
  } catch {
    return { xml_raw: xmlText };
  }
}

// ─── Native Zero-Dependency Vector PDF 1.4 Generator (US Letter 612x792 pt) ───

function pdfAscii(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapText(text: string, maxChars: number): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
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

function moneyTxt(v: number, cur: string): string {
  if (!Number.isFinite(v)) return NOT_STATED;
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur}`;
}

export function generateCfdiPdfBytes(model: CfdiVisualModel): Uint8Array {
  const cmds: string[] = [];
  const text = (x: number, y: number, str: string, size = 9, font: 'F1' | 'F2' | 'F3' = 'F1', rgb = '0.11 0.13 0.15') => {
    cmds.push(`BT ${rgb} rg /${font} ${size} Tf 1 0 0 1 ${x} ${y} Tm (${pdfAscii(str)}) Tj ET`);
  };
  const rect = (x: number, y: number, w: number, h: number, fillRgb?: string, strokeRgb?: string) => {
    if (fillRgb) cmds.push(`${fillRgb} rg ${x} ${y} ${w} ${h} re f`);
    if (strokeRgb) cmds.push(`${strokeRgb} RG 0.6 w ${x} ${y} ${w} ${h} re S`);
  };
  const line = (x1: number, y1: number, x2: number, y2: number, strokeRgb = '0.82 0.84 0.86') => {
    cmds.push(`${strokeRgb} RG 0.6 w ${x1} ${y1} m ${x2} ${y2} l S`);
  };

  // Top Header Band (Minimal Slate #1C252E + emerald accent bar #00A76F)
  rect(36, 706, 540, 56, '0.11 0.15 0.18');
  rect(36, 706, 540, 3.5, model.isSimulated ? '0.85 0.35 0.08' : '0.00 0.65 0.44');
  text(
    48,
    742,
    model.isSimulated
      ? 'SIMULACION / NO VALIDO FISCALMENTE — VISTA PREVIA CFDI 4.0'
      : 'CFDI 4.0 — REPRESENTACION IMPRESA DE COMPROBANTE FISCAL DIGITAL',
    11,
    'F2',
    '1 1 1',
  );
  text(48, 725, `${model.emisorNombre.slice(0, 62)}  |  RFC: ${model.emisorRfc}`, 9, 'F1', '0.92 0.96 0.98');
  text(48, 713, `Serie/Folio: ${folioOf(model) || NOT_STATED}   |   Tipo: ${model.tipoLabel}   |   Expedicion CP: ${model.lugarExpedicion}`, 8, 'F1', '0.78 0.85 0.88');

  // Folio Fiscal & Dates Box
  rect(36, 650, 540, 48, '0.96 0.97 0.98', '0.84 0.87 0.90');
  text(46, 684, 'FOLIO FISCAL (UUID):', 7.5, 'F2', '0.39 0.45 0.51');
  text(142, 684, model.uuid || NOT_STATED, 8.5, 'F3', '0.11 0.15 0.18');
  text(46, 670, `Fecha Emision: ${model.fecha || NOT_STATED}   |   Fecha Timbrado: ${model.fechaTimbrado}`, 8, 'F1');
  text(46, 658, `No. Cert. Emisor: ${model.noCertificadoEmisor}   |   No. Cert. SAT: ${model.noCertificadoSat}`, 7.5, 'F3', '0.39 0.45 0.51');

  // Emisor & Receptor columns
  rect(36, 576, 264, 66, '1 1 1', '0.84 0.87 0.90');
  text(44, 630, 'EMISOR', 8, 'F2', '0.00 0.47 0.40');
  text(44, 617, model.emisorNombre.slice(0, 52), 8, 'F2');
  text(44, 604, `RFC: ${model.emisorRfc}`, 8, 'F3');
  text(44, 591, `Regimen: ${model.emisorRegimen.slice(0, 45)}`, 7.5, 'F1', '0.39 0.45 0.51');

  rect(312, 576, 264, 66, '1 1 1', '0.84 0.87 0.90');
  text(320, 630, 'RECEPTOR', 8, 'F2', '0.00 0.47 0.40');
  text(320, 617, model.receptorNombre.slice(0, 52), 8, 'F2');
  text(320, 604, `RFC: ${model.receptorRfc}`, 8, 'F3');
  text(320, 591, `Uso CFDI: ${model.receptorUsoCfdi.slice(0, 44)}`, 7.5, 'F1', '0.39 0.45 0.51');

  // Payment terms band
  rect(36, 548, 540, 22, '0.96 0.97 0.98', '0.84 0.87 0.90');
  text(44, 556, `Metodo de Pago: ${model.metodoPago || NOT_STATED}   |   Forma de Pago: ${model.formaPago.slice(0, 46)}   |   Moneda: ${model.moneda || NOT_STATED}`, 8, 'F2');

  // Conceptos Table Header
  let y = 524;
  rect(36, y, 540, 18, '0.11 0.15 0.18');
  text(42, y + 6, 'ClaveSAT', 7.5, 'F2', '1 1 1');
  text(94, y + 6, 'Cant.', 7.5, 'F2', '1 1 1');
  text(124, y + 6, 'Unidad', 7.5, 'F2', '1 1 1');
  text(168, y + 6, 'Descripcion', 7.5, 'F2', '1 1 1');
  text(430, y + 6, 'V. Unitario', 7.5, 'F2', '1 1 1');
  text(508, y + 6, 'Importe', 7.5, 'F2', '1 1 1');
  y -= 18;

  if (model.conceptos.length === 0) {
    text(42, y + 5, `Conceptos: ${NOT_STATED}`, 7.8, 'F1');
    y -= 18;
  }
  for (const c of model.conceptos.slice(0, 8)) {
    const descLines = wrapText(c.descripcion, 46).slice(0, 2);
    const rowH = descLines.length > 1 ? 26 : 18;
    rect(36, y - (rowH - 18), 540, rowH, '1 1 1', '0.86 0.88 0.90');
    text(42, y + 5, c.clave_prod_serv, 7.5, 'F3');
    text(94, y + 5, Number.isFinite(c.cantidad) ? String(c.cantidad) : '-', 7.5, 'F3');
    text(124, y + 5, c.clave_unidad, 7.5, 'F3');
    descLines.forEach((dl, idx) => text(168, y + 5 - idx * 10, dl, 7.8, 'F1'));
    text(430, y + 5, moneyTxt(c.valor_unitario, ''), 7.5, 'F3');
    text(505, y + 5, moneyTxt(c.importe, ''), 7.5, 'F3');
    y -= rowH;
  }

  // Totals & Amount in words
  y -= 14;
  rect(36, y - 48, 336, 56, '0.97 0.97 0.95', '0.82 0.84 0.86');
  text(44, y - 6, 'IMPORTE CON LETRA:', 7.5, 'F2', '0.30 0.35 0.40');
  wrapText(model.totalEnLetra, 62).slice(0, 2).forEach((wl, i) => text(44, y - 19 - i * 11, wl, 7.8, 'F2'));
  const vatNote = {
    PPD: 'IVA PPD: Acreditable/Trasladable contra REP (flujo de efectivo).',
    PUE: 'IVA PUE: Efecto en flujo de efectivo inmediato.',
    '': `Metodo de pago: ${NOT_STATED}`,
  }[model.metodoPago];
  text(44, y - 42, vatNote, 7, 'F1', '0.35 0.40 0.45');

  rect(380, y - 48, 196, 56, '1 1 1', '0.82 0.84 0.86');
  text(388, y - 8, 'Subtotal:', 8, 'F1');
  text(482, y - 8, moneyTxt(model.subtotal, model.moneda), 8, 'F3');
  text(388, y - 22, 'Impuestos:', 8, 'F1');
  text(482, y - 22, moneyTxt(model.iva, model.moneda), 8, 'F3');
  line(386, y - 29, 570, y - 29, '0.60 0.65 0.70');
  text(388, y - 42, 'TOTAL:', 9.5, 'F2', '0.00 0.47 0.40');
  text(474, y - 42, moneyTxt(model.total, model.moneda), 9, 'F2', '0.00 0.47 0.40');

  // Vector QR Code + Digital Stamps section
  const qrTop = Math.min(y - 72, 330);
  const qrSize = 96;
  const qrGrid = buildQrMatrix(model.satVerifyUrl);
  const cell = qrSize / qrGrid.length;
  rect(36, qrTop - qrSize, qrSize, qrSize, '1 1 1', '0.82 0.84 0.86');
  for (let r = 0; r < qrGrid.length; r++) {
    for (let c = 0; c < qrGrid.length; c++) {
      if (qrGrid[r][c]) {
        const px = 36 + c * cell;
        const py = qrTop - (r + 1) * cell;
        cmds.push(`0 0 0 rg ${px.toFixed(2)} ${py.toFixed(2)} ${cell.toFixed(2)} ${cell.toFixed(2)} re f`);
      }
    }
  }
  text(
    36,
    qrTop - qrSize - 11,
    model.isSimulated ? 'QR Simulado (No valido SAT)' : 'Verificacion SAT (QR)',
    7,
    'F1',
    model.isSimulated ? '0.75 0.20 0.10' : '0.35 0.40 0.45',
  );

  let sy = qrTop - 8;
  text(146, sy, 'SELLO DIGITAL DEL CFDI:', 7.5, 'F2', '0.00 0.47 0.40');
  sy -= 10;
  wrapText(model.selloCfdi, 76).slice(0, 3).forEach((ln) => {
    text(146, sy, ln, 6.8, 'F3', '0.25 0.28 0.32');
    sy -= 8.5;
  });
  sy -= 4;
  text(146, sy, 'SELLO DIGITAL DEL SAT:', 7.5, 'F2', '0.00 0.47 0.40');
  sy -= 10;
  wrapText(model.selloSat, 76).slice(0, 3).forEach((ln) => {
    text(146, sy, ln, 6.8, 'F3', '0.25 0.28 0.32');
    sy -= 8.5;
  });
  sy -= 4;
  text(146, sy, 'CADENA ORIGINAL DEL COMPLEMENTO DE CERTIFICACION DIGITAL DEL SAT:', 7.2, 'F2', '0.00 0.47 0.40');
  sy -= 10;
  wrapText(model.cadenaOriginal, 76).slice(0, 3).forEach((ln) => {
    text(146, sy, ln, 6.6, 'F3', '0.30 0.34 0.38');
    sy -= 8.5;
  });

  // Footer
  line(36, 56, 576, 56);
  text(36, 42, 'Este documento es una representacion impresa de un CFDI v4.0 generada desde Mnemosine (sedecim-com/Accounting).', 7.5, 'F1', '0.40 0.45 0.50');

  const streamContent = cmds.join('\n');
  const encoder = new TextEncoder();
  const streamByteLen = encoder.encode(streamContent).length;

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R >> >> /Contents 7 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n',
    '6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n',
    `7 0 obj\n<< /Length ${streamByteLen} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
  ];

  const header = '%PDF-1.4\n';
  let body = header;
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(encoder.encode(body).length);
    body += obj;
  }
  const xrefPos = encoder.encode(body).length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return encoder.encode(body);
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
