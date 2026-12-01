import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));

import { classifyXml, type ClassifyOptions } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import type { LegalParameterInForce } from '../../src/services/jurisdiction/legal-parameters.js';

// ============================================================
// MNE-001-1058 (#123) · A MEXICAN ENTITY MEASURES A CFDI IN ANOTHER CURRENCY AGAINST
// ITS PESO THRESHOLDS IN PESOS.
//
// On develop 503fc3ac the classifier compared the subtotal of a received CFDI IN ITS
// OWN CURRENCY with umbral_capitalizacion_mxn and umbral_anticipado_mxn, which are
// pesos: a USD 1,500.00 purchase, posted at 18.50 as 27,750.00 pesos, stayed under a
// 20,000.00 threshold and went to expense without the question.
//
// The subtotal is measured at the rate the door posts the CFDI at
// (received_cfdi_exchange_rate, MNE-001-894), with the arithmetic it posts with
// (convertirImporte), as the cash limit of MNE-001-1030 is. Hand figures (synthetic
// CFDIs, one concept, received, transfer, PUE; thresholds 20,000.00 and 5,000.00 MXN):
//   USD 1,500.00 × 18.50 = 27,750.00 ≥ 20,000.00: asked.
//   USD 1,500.00 × 18.40 = 27,600.00 (published rate): asked.
//   USD 1,000.00 × 18.50 = 18,500.00: not asked.
//   USD 1,081.08 × 18.50 = 19,999.98: not asked; USD 1,081.09 × 18.50 = 20,000.165 → 20,000.17: asked.
//   «Suscripcion anual» USD 300.00 × 18.50 = 5,550.00 ≥ 5,000.00: deferral offered;
//   USD 250.00 × 18.50 = 4,625.00: not offered.
//   MXN 25,000.00: asked, word for word as before, with or without a rate passed.
// ============================================================

function reader() {
  return async (key: string): Promise<LegalParameterInForce> => {
    throw new Error(`unexpected read of ${key}`);
  };
}

interface Cfdi { currency: string; rate?: string; subtotal: string; iva: string; total: string; description?: string }

function xml(o: Cfdi): string {
  const rateAttribute = o.rate ? ` TipoCambio="${o.rate}"` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital"
  Version="4.0" Serie="A" Folio="1" Fecha="2026-08-20T12:00:00" FormaPago="03" MetodoPago="PUE"
  TipoDeComprobante="I" Moneda="${o.currency}"${rateAttribute} SubTotal="${o.subtotal}" Total="${o.total}" LugarExpedicion="06600">
  <cfdi:Emisor Rfc="SIN060101AB1" Nombre="Proveedor SA" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="XAXX010101000" Nombre="Demo Corp MX" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos>
    <cfdi:Concepto ClaveProdServ="01010101" ClaveUnidad="E48" Descripcion="${o.description ?? 'Servicio general'}"
      Cantidad="1" ValorUnitario="${o.subtotal}" Importe="${o.subtotal}" ObjetoImp="02">
      <cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="${o.subtotal}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${o.iva}"/></cfdi:Traslados></cfdi:Impuestos>
    </cfdi:Concepto>
  </cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="${o.iva}"/>
  <cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEE1058" FechaTimbrado="2026-08-20T12:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/></cfdi:Complemento>
</cfdi:Comprobante>`;
}

const ROLE_MAP = new Map(
  [['gasto', '6100'], ['activo_fijo', '1500'], ['gasto_anticipado', '1160'], ['cxp', '2110'], ['iva_acreditable', '1130'], ['iva_pendiente_acreditar', '1135']]
    .map(([r, code]) => [r, { code, name: `Cuenta ${code}` }])
);

const THRESHOLDS: ClassifyOptions['thresholds'] = {
  capitalizationThreshold: 20000, restaurantPolicy: 'split_85', iepsTreatment: 'costo', inventoryPolicy: 'directo', prepaidThreshold: 5000,
};

const classify = (o: Cfdi, extra: Partial<ClassifyOptions> = {}) =>
  classifyXml(xml(o), {
    entityId: 'e1', entityRfc: 'XAXX010101000', roleMap: ROLE_MAP, satStatus: 'vigente', vendorExists: true,
    periodOpen: true, readLegalParameter: reader(), functionalCurrency: 'MXN', thresholds: THRESHOLDS, ...extra,
  });

/** USD `subtotal` + 16 % VAT at the CFDI's TipoCambio 18.50. */
function usd(subtotal: string, iva: string, total: string, description?: string): Cfdi {
  return { currency: 'USD', rate: '18.50', subtotal, iva, total, description };
}
const atDocumentRate = (rate = '18.5') => ({ foreignRate: { rate, basis: 'document_rate' } });
const ids = (c: { decisions: Array<{ id: string }> }) => c.decisions.map((d) => d.id);
const question = (c: { decisions: Array<{ id: string; context: string }> }, id: string) => c.decisions.find((d) => d.id === id);

describe('the capitalization threshold meets a USD CFDI in pesos, at the rate its door posts it at', () => {
  it('USD 1,500.00 at the document rate 18.50 is 27,750.00 pesos: asked, and the question says both figures and the rate', async () => {
    const c = await classify(usd('1500.00', '240.00', '1740.00'), atDocumentRate());
    expect(ids(c)).toContain('gasto_vs_activo');
    expect(c.verdict).toBe('needs_input');
    expect(question(c, 'gasto_vs_activo')!.context).toMatch(
      /^Proveedor SA · 1,500\.00 USD = 27,750\.00 MXN at 18\.5 \(received_cfdi_exchange_rate = document_rate\) · "Servicio general"\n/
    );
  });

  it('at the published rate 18.40 it is 27,600.00 pesos, and the question names that answer of the key', async () => {
    const c = await classify(usd('1500.00', '240.00', '1740.00'), { foreignRate: { rate: '18.4', basis: 'published_rate' } });
    expect(question(c, 'gasto_vs_activo')!.context).toContain('1,500.00 USD = 27,600.00 MXN at 18.4 (received_cfdi_exchange_rate = published_rate)');
  });

  it('USD 1,000.00 × 18.50 = 18,500.00 pesos stays under 20,000.00: not asked, posted as an expense', async () => {
    const c = await classify(usd('1000.00', '160.00', '1160.00'), atDocumentRate());
    expect(ids(c)).not.toContain('gasto_vs_activo');
    expect(c.verdict).toBe('ready');
  });

  it('the edge is the threshold itself, in posted pesos: 19,999.98 is not asked, 20,000.17 is', async () => {
    const under = await classify(usd('1081.08', '172.97', '1254.05'), atDocumentRate());
    expect(ids(under)).not.toContain('gasto_vs_activo');
    const over = await classify(usd('1081.09', '172.97', '1254.06'), atDocumentRate());
    expect(question(over, 'gasto_vs_activo')!.context).toContain('1,081.09 USD = 20,000.17 MXN at 18.5');
  });
});

describe('the deferral floor meets a USD CFDI in pesos too', () => {
  it('«Suscripcion anual» USD 300.00 × 18.50 = 5,550.00 pesos reaches 5,000.00: offered, in pesos on both sides', async () => {
    const c = await classify(usd('300.00', '48.00', '348.00', 'Suscripcion anual de software'), atDocumentRate());
    const d = question(c, 'gasto_vs_anticipado');
    expect(d).toBeDefined();
    expect(d!.context).toContain('300.00 USD = 5,550.00 MXN at 18.5 (received_cfdi_exchange_rate = document_rate)');
    expect(d!.context).toContain('the effective deferral floor of 5,000.00 MXN');
  });

  it('USD 250.00 × 18.50 = 4,625.00 pesos stays under the floor: not offered', async () => {
    const c = await classify(usd('250.00', '40.00', '290.00', 'Suscripcion anual de software'), atDocumentRate());
    expect(ids(c)).not.toContain('gasto_vs_anticipado');
  });
});

describe('a CFDI in pesos comes out identical', () => {
  const mxn: Cfdi = { currency: 'MXN', subtotal: '25000.00', iva: '4000.00', total: '29000.00' };

  it('a rate passed changes nothing in its classification', async () => {
    expect(await classify(mxn, atDocumentRate())).toEqual(await classify(mxn));
  });

  it('asked on 25,000.00, word for word as before', async () => {
    const c = await classify(mxn);
    expect(question(c, 'gasto_vs_activo')!.context).toMatch(/^Proveedor SA · 25,000\.00 MXN · "Servicio general"\n/);
    expect(c.facts).not.toHaveProperty('subtotalInBooks');
  });
});
