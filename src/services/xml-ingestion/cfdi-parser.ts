import type { XMLParser } from 'fast-xml-parser';
import crypto from 'crypto';
import Decimal from 'decimal.js';
import { canonicalCfdiUuid, isCfdiUuid } from '../../utils/cfdi-uuid.js';
import { ValidationError } from '../../utils/errors.js';
import { forbiddenXmlCharacter } from '../../utils/printable-text.js';
import { createXmlReader, normalizeAttributes } from '../../utils/xml-reader.js';

// ============================================================
// INTERFACES
// ============================================================

export interface CFDIImpuesto {
  /** Absent when the node omits Base: an unknown base is not a zero base (#284). */
  base?: number;
  impuesto: string; // '002' = IVA, '001' = ISR
  tipoFactor: string; // 'Tasa', 'Cuota', 'Exento'
  tasaOCuota?: number;
  importe?: number;
}

export interface CFDIConcepto {
  claveProdServ: string;
  claveUnidad: string;
  unidad?: string;
  noIdentificacion?: string;
  descripcion: string;
  cantidad: number;
  valorUnitario: number;
  importe: number;
  descuento?: number;
  objetoImp: string;
  impuestos?: {
    traslados: CFDIImpuesto[];
    retenciones: CFDIImpuesto[];
  };
  /** MNE-001-1003: the third party the concept is billed on behalf of, when the file says one. */
  onBehalfOf?: ThirdParty;
  /** The file bills the concept on behalf of a third party and gives no RFC for it (MNE-001-1430). */
  onBehalfOfUnnamed?: true;
}

/** Who an operation is carried out on behalf of: the RFC, and the name when the file gives it. */
export interface ThirdParty {
  rfc: string;
  name?: string;
}

export interface CFDIParsed {
  version: string;
  serie?: string;
  folio?: string;
  fecha: Date;
  formaPago?: string;
  metodoPago?: string;
  tipoDeComprobante: string;
  /** The issuer's postal code: text, because 01000 is not 1000 (#299). */
  lugarExpedicion?: string;
  moneda: string;
  tipoCambio?: number;
  subTotal: number;
  descuento?: number;
  total: number;

  emisor: {
    rfc: string;
    nombre: string;
    regimenFiscal: string;
  };

  receptor: {
    rfc: string;
    nombre: string;
    usoCFDI: string;
    domicilioFiscalReceptor?: string;
    regimenFiscalReceptor?: string;
  };

  conceptos: CFDIConcepto[];

  impuestos: {
    totalImpuestosTrasladados?: number;
    totalImpuestosRetenidos?: number;
    traslados: CFDIImpuesto[];
    retenciones: CFDIImpuesto[];
  };

  timbreFiscalDigital?: {
    uuid: string;
    fechaTimbrado: Date;
    rfcProvCertif: string;
    selloCFD: string;
    selloSAT: string;
    noCertificadoSAT: string;
  };

  complementos: Array<{ type: string; data: Record<string, unknown> }>;
  /**
   * CfdiRelacionados is a sibling of Comprobante, it does NOT live inside
   * <cfdi:Complemento>: looking for it among the complements never finds it,
   * and without the TipoRelacion an egreso applying an advance payment (07)
   * is indistinguishable from a return (03). CFDI 4.0 admits several nodes
   * (`cfdv40.xsd:39`, maxOccurs="unbounded"), each with its own TipoRelacion:
   * every one is kept, in the order of the file; no node is an empty list.
   */
  cfdiRelacionados: CfdiRelation[];
}

/** One CfdiRelacionados node: its TipoRelacion and the UUIDs it names. */
export interface CfdiRelation {
  tipoRelacion: string;
  uuids: string[];
}

/**
 * Declared, even when zero. The SAT's `TasaOCuota="0.000000"` and
 * `Importe="0.00"` are amounts worth 0: testing them, or the number they
 * become, for truth erases the fact that they were declared at all, and with
 * it the only thing that tells a real 0 % rate from an exemption.
 */
const isDeclared = (v: unknown): boolean => v !== undefined && v !== null && v !== '';

/** An optional total of the ImpuestosLocales complement; an absent one adds nothing. */
const amountOf = (v: unknown): number => (isDeclared(v) ? parseFloat(String(v)) : 0);

// ============================================================
// CFDI PARSER
// ============================================================

export class CFDIParser {
  private parser: XMLParser;

  constructor() {
    // Every attribute arrives as the text of the file (keys keep their leading
    // zeros, #299) and each amount is converted below by the line that knows
    // it is one. Accents written as `&#233;` are decoded and a `&#10;` is read
    // as the space the SAT read (#218): see src/utils/xml-reader.ts.
    this.parser = createXmlReader({ trimValues: true });
  }

  /**
   * Reads a CFDI that is COMING IN: the parse below, and two refusals by key
   * that a stored XML is never asked, because a row an earlier version took
   * must still be read. The file has no character XML 1.0 does not allow
   * (§2.2; the library reports none), and its UUID has the official form. A
   * CFDI with no stamp is left to `validate`.
   */
  parseIncoming(xmlString: string): CFDIParsed {
    const character = forbiddenXmlCharacter(xmlString);
    if (character !== null) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.cfdi.forbidden_character', params: { character } });
    }
    const cfdi = this.parse(xmlString);
    const uuid = cfdi.timbreFiscalDigital?.uuid;
    if (uuid && !isCfdiUuid(uuid)) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.cfdi.uuid_form', params: { uuid } });
    }
    return cfdi;
  }

  parse(xmlString: string): CFDIParsed {
    const parsed = normalizeAttributes(this.parser.parse(xmlString));
    const comprobante = parsed.Comprobante;

    if (!comprobante) {
      throw new Error('Invalid CFDI: No Comprobante element found');
    }

    const version = String(comprobante['@_Version']);
    if (version !== '4.0' && version !== '3.3') {
      throw new Error(`Unsupported CFDI version: ${version}`);
    }

    const concepts = this.parseConceptos(comprobante.Conceptos);
    const cfdi: CFDIParsed = {
      version,
      serie: comprobante['@_Serie'],
      folio: comprobante['@_Folio'],
      fecha: new Date(comprobante['@_Fecha']),
      formaPago: comprobante['@_FormaPago'],
      metodoPago: comprobante['@_MetodoPago'],
      tipoDeComprobante: comprobante['@_TipoDeComprobante'],
      lugarExpedicion: comprobante['@_LugarExpedicion'],
      moneda: comprobante['@_Moneda'] || 'MXN',
      // MNE-001-894: absent stays absent. Every reader takes 1 for its arithmetic, and
      // `exchangeRateMissing` (cfdi-facts.ts) tells when that 1 was never stated.
      tipoCambio: isDeclared(comprobante['@_TipoCambio'])
        ? parseFloat(comprobante['@_TipoCambio'])
        : undefined,
      subTotal: parseFloat(comprobante['@_SubTotal']),
      descuento: isDeclared(comprobante['@_Descuento'])
        ? parseFloat(comprobante['@_Descuento'])
        : undefined,
      total: parseFloat(comprobante['@_Total']),

      emisor: {
        rfc: comprobante.Emisor['@_Rfc'],
        nombre: comprobante.Emisor['@_Nombre'],
        regimenFiscal: comprobante.Emisor['@_RegimenFiscal'],
      },

      receptor: {
        rfc: comprobante.Receptor['@_Rfc'],
        nombre: comprobante.Receptor['@_Nombre'],
        usoCFDI: comprobante.Receptor['@_UsoCFDI'],
        domicilioFiscalReceptor: comprobante.Receptor['@_DomicilioFiscalReceptor'],
        regimenFiscalReceptor: comprobante.Receptor['@_RegimenFiscalReceptor'],
      },

      conceptos: concepts,
      impuestos: this.parseImpuestos(comprobante.Impuestos),
      complementos: [...this.parseComplementos(comprobante.Complemento), ...this.thirdParties(concepts)],
      cfdiRelacionados: this.parseCfdiRelacionados(comprobante.CfdiRelacionados),
    };

    // Extract TimbreFiscalDigital
    const timbre = cfdi.complementos.find((c) => c.type === 'TimbreFiscalDigital');
    if (timbre) {
      const t = timbre.data;
      cfdi.timbreFiscalDigital = {
        uuid: canonicalCfdiUuid(String(t.UUID ?? '')),
        fechaTimbrado: new Date(String(t.FechaTimbrado)),
        rfcProvCertif: String(t.RfcProvCertif || ''),
        selloCFD: String(t.SelloCFD || ''),
        selloSAT: String(t.SelloSAT || ''),
        noCertificadoSAT: String(t.NoCertificadoSAT || ''),
      };
    }

    return cfdi;
  }

  /** Reads every sibling CfdiRelacionados node, each with one or several UUIDs. */
  private parseCfdiRelacionados(
    nodes: Record<string, unknown> | Array<Record<string, unknown>> | undefined
  ): CfdiRelation[] {
    if (!nodes) return [];
    return (Array.isArray(nodes) ? nodes : [nodes]).map((node) => {
      const relNode = node.CfdiRelacionado;
      const rels = Array.isArray(relNode) ? relNode : relNode ? [relNode] : [];
      return {
        tipoRelacion: String(node['@_TipoRelacion'] ?? ''),
        uuids: (rels as Array<Record<string, unknown>>)
          .map((r) => String(r['@_UUID'] ?? ''))
          .filter(Boolean),
      };
    });
  }

  private parseConceptos(conceptosNode: Record<string, unknown> | undefined): CFDIConcepto[] {
    if (!conceptosNode || !conceptosNode.Concepto) return [];

    const conceptos = Array.isArray(conceptosNode.Concepto)
      ? conceptosNode.Concepto
      : [conceptosNode.Concepto];

    return conceptos.map((c: Record<string, unknown>) => ({
      ...this.parseThirdParty(c),
      claveProdServ: String(c['@_ClaveProdServ']),
      claveUnidad: String(c['@_ClaveUnidad']),
      unidad: c['@_Unidad'] as string | undefined,
      noIdentificacion: c['@_NoIdentificacion'] as string | undefined,
      descripcion: String(c['@_Descripcion']),
      cantidad: parseFloat(String(c['@_Cantidad'])),
      valorUnitario: parseFloat(String(c['@_ValorUnitario'])),
      importe: parseFloat(String(c['@_Importe'])),
      descuento: isDeclared(c['@_Descuento']) ? parseFloat(String(c['@_Descuento'])) : undefined,
      objetoImp: String(c['@_ObjetoImp'] || ''),
      impuestos: c.Impuestos
        ? {
            traslados: this.parseImpuestosList((c.Impuestos as Record<string, unknown>).Traslados, 'Traslado'),
            retenciones: this.parseImpuestosList((c.Impuestos as Record<string, unknown>).Retenciones, 'Retencion'),
          }
        : undefined,
    }));
  }

  /**
   * CONTRACT: Anexo 20. CFDI 4.0 says on whose behalf a concept is billed in
   * its node ACuentaTerceros (cfdv40.xsd:309: RfcACuentaTerceros and
   * NombreACuentaTerceros, both required). CFDI 3.3 said it with the concept
   * complement PorCuentadeTerceros inside ComplementoConcepto (its schema,
   * version 1.1, requires the RFC attribute and leaves the name optional).
   */
  private parseThirdParty(c: Record<string, unknown>): Pick<CFDIConcepto, 'onBehalfOf' | 'onBehalfOfUnnamed'> {
    // An element with no attributes is parsed as '', so what counts is that the node is there.
    const [node] = [c.ACuentaTerceros].flat() as Array<Record<string, unknown> | undefined>;
    const [legacy] = [c.ComplementoConcepto].flat()
      .flatMap((x) => [(x as Record<string, unknown> | undefined)?.PorCuentadeTerceros].flat())
      .filter((x) => x !== undefined) as Array<Record<string, unknown>>;
    const own = node !== undefined;
    if (!own && legacy === undefined) return {};
    const rfc = own ? node['@_RfcACuentaTerceros'] : legacy['@_rfc'];
    if (!isDeclared(rfc)) return { onBehalfOfUnnamed: true };
    const name = own ? node['@_NombreACuentaTerceros'] : legacy['@_nombre'];
    return { onBehalfOf: { rfc: String(rfc), ...(isDeclared(name) ? { name: String(name) } : {}) } };
  }

  private parseImpuestos(impuestosNode: Record<string, unknown> | undefined): CFDIParsed['impuestos'] {
    if (!impuestosNode) {
      return { traslados: [], retenciones: [] };
    }

    return {
      totalImpuestosTrasladados: isDeclared(impuestosNode['@_TotalImpuestosTrasladados'])
        ? parseFloat(String(impuestosNode['@_TotalImpuestosTrasladados']))
        : undefined,
      totalImpuestosRetenidos: isDeclared(impuestosNode['@_TotalImpuestosRetenidos'])
        ? parseFloat(String(impuestosNode['@_TotalImpuestosRetenidos']))
        : undefined,
      traslados: this.parseImpuestosList(impuestosNode.Traslados, 'Traslado'),
      retenciones: this.parseImpuestosList(impuestosNode.Retenciones, 'Retencion'),
    };
  }

  private parseImpuestosList(node: unknown, itemKey: string): CFDIImpuesto[] {
    if (!node || typeof node !== 'object') return [];
    const obj = node as Record<string, unknown>;
    const items = obj[itemKey];
    if (!items) return [];

    const list = Array.isArray(items) ? items : [items];

    return list.map((i: Record<string, unknown>) => ({
      base: isDeclared(i['@_Base']) ? parseFloat(String(i['@_Base'])) : undefined,
      impuesto: String(i['@_Impuesto']),
      tipoFactor: String(i['@_TipoFactor']),
      tasaOCuota: isDeclared(i['@_TasaOCuota']) ? parseFloat(String(i['@_TasaOCuota'])) : undefined,
      importe: isDeclared(i['@_Importe']) ? parseFloat(String(i['@_Importe'])) : undefined,
    }));
  }

  /**
   * MNE-001-1003 · The operations on behalf of third parties, named as the
   * complement the third-party decision of cfdi-decisions.ts looks for,
   * whether the file said it with the 4.0 node or the 3.3 concept complement
   * (parseThirdParty). Unnamed, a CFDI billed on behalf of a third party
   * entered as the entity's own expense and nobody was asked. Each third party
   * once, in the order of the concepts.
   */
  private thirdParties(concepts: CFDIConcepto[]): Array<{ type: string; data: Record<string, unknown> }> {
    const parties = new Map<string, ThirdParty>();
    for (const c of concepts) {
      if (c.onBehalfOf && !parties.has(c.onBehalfOf.rfc)) parties.set(c.onBehalfOf.rfc, c.onBehalfOf);
    }
    return parties.size > 0 ? [{ type: 'Terceros', data: { thirdParties: [...parties.values()] } }] : [];
  }

  private parseComplementos(complementoNode: Record<string, unknown> | undefined): Array<{ type: string; data: Record<string, unknown> }> {
    if (!complementoNode) return [];

    const complementos: Array<{ type: string; data: Record<string, unknown> }> = [];

    if (complementoNode.TimbreFiscalDigital) {
      const tfd = complementoNode.TimbreFiscalDigital as Record<string, unknown>;
      complementos.push({
        type: 'TimbreFiscalDigital',
        data: {
          UUID: tfd['@_UUID'],
          FechaTimbrado: tfd['@_FechaTimbrado'],
          RfcProvCertif: tfd['@_RfcProvCertif'],
          SelloCFD: tfd['@_SelloCFD'],
          SelloSAT: tfd['@_SelloSAT'],
          NoCertificadoSAT: tfd['@_NoCertificadoSAT'],
        },
      });
    }

    if (complementoNode.Pagos) {
      complementos.push({ type: 'Pagos', data: complementoNode.Pagos as Record<string, unknown> });
    }

    if (complementoNode.Nomina) {
      complementos.push({ type: 'Nomina', data: complementoNode.Nomina as Record<string, unknown> });
    }

    // Local taxes (lodging ISH, #102) live here and not in the Impuestos node:
    // unread, a hotel CFDI's total never matches its parts.
    if (complementoNode.ImpuestosLocales) {
      const loc = complementoNode.ImpuestosLocales as Record<string, unknown>;
      complementos.push({
        type: 'ImpuestosLocales',
        data: {
          TotaldeTraslados: amountOf(loc['@_TotaldeTraslados']),
          TotaldeRetenciones: amountOf(loc['@_TotaldeRetenciones']),
        },
      });
    }

    return complementos;
  }

  calculateHash(xmlString: string): string {
    return crypto.createHash('sha256').update(xmlString).digest('hex');
  }

  validate(cfdi: CFDIParsed): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    if (!cfdi.timbreFiscalDigital?.uuid) {
      errors.push('Missing UUID (TimbreFiscalDigital)');
    }

    if (!cfdi.emisor.rfc) errors.push('Missing Emisor RFC');
    if (!cfdi.receptor.rfc) errors.push('Missing Receptor RFC');

    const rfcRegex = /^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/;
    if (cfdi.emisor.rfc && !rfcRegex.test(cfdi.emisor.rfc)) {
      errors.push('Invalid Emisor RFC format');
    }
    if (cfdi.receptor.rfc && !rfcRegex.test(cfdi.receptor.rfc)) {
      errors.push('Invalid Receptor RFC format');
    }

    // NaN/Infinity would fail every Decimal comparison below OPEN (NaN
    // comparisons return false), persist as Postgres 'NaN' and later defeat
    // the ingest auto-post gates — reject malformed amounts at the source.
    if (!Number.isFinite(cfdi.total) || !Number.isFinite(cfdi.subTotal)) {
      errors.push('Non-numeric Total/SubTotal');
      return { valid: false, errors };
    }

    // CONTRACT: Anexo 20, as the vendored cfdv40.xsd annotates both attributes.
    // SubTotal is the sum of the concepts' Importe BEFORE discounts, and the
    // header Descuento is the sum of the concepts' own (absent = 0). Netting
    // the discount here contradicted the total check below, which already
    // reads SubTotal − Descuento, so no CFDI with a discount passed both (#729).
    const sumOf = (pick: (c: CFDIConcepto) => number | undefined) =>
      cfdi.conceptos.reduce((sum, c) => sum.plus(pick(c) || 0), new Decimal(0));
    const conceptosTotal = sumOf((c) => c.importe);
    const discounts = sumOf((c) => c.descuento);

    if (conceptosTotal.minus(cfdi.subTotal).abs().greaterThan('0.01')) {
      errors.push(
        `Conceptos total ${conceptosTotal.toFixed(2)} (sum of Importe, before discounts) ` +
          `does not match SubTotal ${new Decimal(cfdi.subTotal).toFixed(2)}`
      );
    }
    if (discounts.minus(cfdi.descuento || 0).abs().greaterThan('0.01')) {
      errors.push(
        `Conceptos discounts ${discounts.toFixed(2)} (sum of the concepts' Descuento) do not match ` +
          `the header Descuento ${new Decimal(cfdi.descuento || 0).toFixed(2)}` +
          (cfdi.descuento === undefined ? ' (not declared)' : '')
      );
    }

    const locales = cfdi.complementos.find((c) => c.type === 'ImpuestosLocales')?.data;
    const calculatedTotal = new Decimal(cfdi.subTotal)
      .minus(cfdi.descuento || 0)
      .plus(cfdi.impuestos.totalImpuestosTrasladados || 0)
      .minus(cfdi.impuestos.totalImpuestosRetenidos || 0)
      .plus(amountOf(locales?.TotaldeTraslados))
      .minus(amountOf(locales?.TotaldeRetenciones));

    if (calculatedTotal.minus(cfdi.total).abs().greaterThan('0.01')) {
      errors.push('Total calculation mismatch');
    }

    return { valid: errors.length === 0, errors };
  }

  // Calculate tax breakdown by rate (16%, 8%, 0%) and retentions
  calculateTaxBreakdown(cfdi: CFDIParsed): {
    iva_16: string;
    iva_8: string;
    iva_0: string;
    isr_retenido: string;
    iva_retenido: string;
  } {
    let iva16 = new Decimal(0);
    let iva8 = new Decimal(0);
    let iva0 = new Decimal(0);
    let isrRetenido = new Decimal(0);
    let ivaRetenido = new Decimal(0);

    // NOTE: SAT keys arrive as text ("002") since #299; the width is still
    // normalized because a CFDIParsed can be built by hand, and a key written
    // as 2 would otherwise empty the breakdown in silence.
    const clave = (v: unknown) => String(v ?? '').padStart(3, '0');

    for (const concepto of cfdi.conceptos) {
      for (const t of concepto.impuestos?.traslados ?? []) {
        // Exento is not a rate: it declares no TasaOCuota, and the SAT reports
        // it on a line of its own because only a 0 % rate can be credited.
        if (clave(t.impuesto) !== '002' || t.tipoFactor !== 'Tasa') continue;
        const rate = Math.round((t.tasaOCuota ?? 0) * 100);
        if (rate === 16) iva16 = iva16.plus(t.importe ?? 0);
        else if (rate === 8) iva8 = iva8.plus(t.importe ?? 0);
        // A 0 % rate transfers no tax: what it declares is its BASE.
        else if (rate === 0) iva0 = iva0.plus(t.base ?? 0);
      }

      for (const r of concepto.impuestos?.retenciones ?? []) {
        if (clave(r.impuesto) === '001') isrRetenido = isrRetenido.plus(r.importe ?? 0);
        if (clave(r.impuesto) === '002') ivaRetenido = ivaRetenido.plus(r.importe ?? 0);
      }
    }

    return {
      iva_16: iva16.toFixed(4),
      iva_8: iva8.toFixed(4),
      iva_0: iva0.toFixed(4),
      isr_retenido: isrRetenido.toFixed(4),
      iva_retenido: ivaRetenido.toFixed(4),
    };
  }

  mapTipoComprobante(tipo: string): string {
    // F02: 'R' se RETIRÓ del mapa. Una constancia de retenciones no es un
    // CFDI: vive en otro namespace (retenciones:Retenciones, esquema
    // retencionpago) y su raíz no es cfdi:Comprobante — parse() la rechaza
    // tres candados antes de llegar aquí. Anunciar un tipo que no puede
    // llegar era una promesa falsa del parser; soportar constancias es un
    // parser PROPIO con sus pruebas, no una letra en este mapa.
    const mapping: Record<string, string> = {
      I: 'cfdi_ingreso',
      E: 'cfdi_egreso',
      T: 'cfdi_traslado',
      N: 'cfdi_nomina',
      P: 'cfdi_pago',
    };
    return mapping[tipo] || 'other';
  }
}
