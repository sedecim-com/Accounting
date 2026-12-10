import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));

import { classifyXml, type ClassifyOptions } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import type { LegalParameterInForce } from '../../src/services/jurisdiction/legal-parameters.js';
import { DEFAULT_THRESHOLDS } from '../../src/services/xml-ingestion/cfdi-decisions.js';

// ============================================================
// MNE-001-1030 (#123) · THE CASH LIMIT OF LISR ART. 27 FR. III IS MEASURED IN PESOS.
//
// «…los pagos cuyo monto exceda de $2,000.00 se efectúen mediante transferencia…»
// (LISR art. 27 fr. III, https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, read
// 2026-12-01), and «Las contribuciones y sus accesorios se causarán y pagarán en moneda
// nacional» (CFF art. 20). The limit is the row of legal_parameters, 2,000.00 MXN.
//
// On develop 953bb515 the question compared the CFDI's total IN ITS OWN CURRENCY with
// that row: USD 1,500.00 paid in cash, which at 18.50 is 27,750.00 pesos, was not asked,
// so its expense was deducted and its IVA credited where the law denies both.
//
// Hand figures (synthetic CFDIs, one concept, received, FormaPago 01, PUE):
//   USD 1,293.10 + 206.90 (16 %) = 1,500.00; × 18.50 = 27,750.00 > 2,000.00: asked.
//   The same at the published 18.40: 1,500.00 × 18.40 = 27,600.00: asked.
//   USD 100.00 (0 %) × 20.00 = 2,000.00, not above: not asked.
//   USD 100.01 (0 %) × 20.00 = 2,000.20, above: asked.
//   USD 100.00 × 18.50 = 1,850.00: not asked.
//   MXN 5,000.00 + 800.00 = 5,800.00: asked, as before, word for word.
// ============================================================

const CASH = 'income_tax.cash_payment_deduction_limit';
const LISR = 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf';

function reader(calls: string[] = []) {
  return async (key: string, onDate: string): Promise<LegalParameterInForce> => {
    calls.push(`${key}@${onDate}`);
    if (key !== CASH) throw new Error(`unexpected read of ${key}`);
    return { jurisdiction: 'MX', key, value: '2000.0000', unit: 'MXN', effectiveFrom: '2014-01-01', sourceUrl: LISR, sourceNote: null };
  };
}

interface Cfdi { currency: string; rate?: string; subtotal: string; iva: string; total: string }

function xml(o: Cfdi): string {
  const vatRate = o.iva === '0.00' ? '0.000000' : '0.160000';
  const rateAttribute = o.rate ? ` TipoCambio="${o.rate}"` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital"
  Version="4.0" Serie="A" Folio="1" Fecha="2026-08-20T12:00:00" FormaPago="01" MetodoPago="PUE"
  TipoDeComprobante="I" Moneda="${o.currency}"${rateAttribute} SubTotal="${o.subtotal}" Total="${o.total}" LugarExpedicion="06600">
  <cfdi:Emisor Rfc="SIN060101AB1" Nombre="Proveedor SA" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="XAXX010101000" Nombre="Demo Corp MX" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos>
    <cfdi:Concepto ClaveProdServ="01010101" ClaveUnidad="E48" Descripcion="Servicio general"
      Cantidad="1" ValorUnitario="${o.subtotal}" Importe="${o.subtotal}" ObjetoImp="02">
      <cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="${o.subtotal}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="${vatRate}" Importe="${o.iva}"/></cfdi:Traslados></cfdi:Impuestos>
    </cfdi:Concepto>
  </cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="${o.iva}"/>
  <cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEE030" FechaTimbrado="2026-08-20T12:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/></cfdi:Complemento>
</cfdi:Comprobante>`;
}

const ROLE_MAP = new Map(
  [['gasto', '6100'], ['gasto_no_deducible', '6900'], ['cxp', '2110'], ['iva_acreditable', '1130'], ['iva_pendiente_acreditar', '1135']]
    .map(([r, code]) => [r, { code, name: `Cuenta ${code}` }])
);

const classify = (o: Cfdi, extra: Partial<ClassifyOptions> = {}, calls: string[] = []) =>
  classifyXml(xml(o), {
    entityId: 'e1', entityRfc: 'XAXX010101000', roleMap: ROLE_MAP, satStatus: 'vigente', vendorExists: true,
    periodOpen: true, readLegalParameter: reader(calls), functionalCurrency: 'MXN', ...extra,
  });

const usd1500 = (rate = '18.50'): Cfdi => ({ currency: 'USD', rate, subtotal: '1293.10', iva: '206.90', total: '1500.00' });
const usdZeroRate = (total: string, rate: string): Cfdi => ({ currency: 'USD', rate, subtotal: total, iva: '0.00', total });
const mxn5800: Cfdi = { currency: 'MXN', subtotal: '5000.00', iva: '800.00', total: '5800.00' };
const atDocumentRate = (rate: string) => ({ foreignRate: { rate, basis: 'document_rate' } });
const ids = (c: { decisions: Array<{ id: string }> }) => c.decisions.map((d) => d.id);
const cashQuestion = (c: { decisions: Array<{ id: string; context: string }> }) => c.decisions.find((d) => d.id === 'efectivo_no_deducible');
const LIMIT_TEXT =
  `The LISR does not allow deducting cash payments exceeding 2,000.00 MXN (${CASH}, in force since 2014-01-01: ${LISR}). ` +
  'The VAT would not be creditable either.';

describe('a received CFDI in another currency, paid in cash, is measured in pesos at the rate its door converts it at', () => {
  it('USD 1,500.00 at the document rate 18.50 is 27,750.00 pesos: asked, and the question says both figures and the rate', async () => {
    const c = await classify(usd1500(), atDocumentRate('18.5'));
    expect(ids(c)).toContain('efectivo_no_deducible');
    expect(c.verdict).toBe('needs_input');
    expect(cashQuestion(c)!.context).toBe(
      'Proveedor SA · 1,500.00 USD = 27,750.00 MXN at 18.5 (received_cfdi_exchange_rate = document_rate) · payment method 01 (cash)\n' +
        LIMIT_TEXT
    );
  });

  it('at the published rate 18.40 it is 27,600.00 pesos, and the question names that answer of the key', async () => {
    const c = await classify(usd1500('18.50'), { foreignRate: { rate: '18.4', basis: 'published_rate' } });
    expect(cashQuestion(c)!.context).toContain('1,500.00 USD = 27,600.00 MXN at 18.4 (received_cfdi_exchange_rate = published_rate)');
  });

  it('answered «no_deducible», the expense and its IVA go to the non-deductible account, in the CFDI\'s currency for the door to convert', async () => {
    // MNE-001-1058: its subtotal is 1,293.10 × 18.50 = 23,922.35 pesos, above the default 20,000.00
    // capitalization threshold, so the asset question is asked too; this firm's line is 50,000.00.
    const thresholds = { ...DEFAULT_THRESHOLDS, capitalizationThreshold: 50000 };
    const c = await classify(usd1500(), { ...atDocumentRate('18.5'), thresholds, answers: { efectivo_no_deducible: 'no_deducible' } });
    expect(c.lines.map((l) => `${l.role} ${l.debit ?? 0}/${l.credit ?? 0}`)).toEqual(['gasto_no_deducible 1500/0', 'cxp 0/1500']);
    expect(c.verdict).toBe('ready');
  });

  it('the edge is the law\'s «exceda»: USD 100.00 × 20.00 = 2,000.00 is not asked, USD 100.01 × 20.00 = 2,000.20 is', async () => {
    const at = await classify(usdZeroRate('100.00', '20.00'), atDocumentRate('20'));
    expect(ids(at)).not.toContain('efectivo_no_deducible');
    expect(at.verdict).toBe('ready');
    const above = await classify(usdZeroRate('100.01', '20.00'), atDocumentRate('20'));
    expect(cashQuestion(above)!.context).toContain('100.01 USD = 2,000.20 MXN at 20 (received_cfdi_exchange_rate = document_rate)');
  });

  it('USD 100.00 × 18.50 = 1,850.00 pesos stays below the limit: not asked', async () => {
    const c = await classify(usdZeroRate('100.00', '18.50'), atDocumentRate('18.5'));
    expect(ids(c)).not.toContain('efectivo_no_deducible');
    expect(c.verdict).toBe('ready');
  });
});

describe('with no rate to pesos the CFDI waits, and says which rate it waits for', () => {
  it('books in pesos and no answer of received_cfdi_exchange_rate: held on the currency, naming the key, and the limit is not even read', async () => {
    const calls: string[] = [];
    const c = await classify(usd1500(), {}, calls);
    expect(c.verdict).toBe('needs_input');
    expect(c.decisions).toMatchObject([{ id: 'received_foreign_currency', topic: 'received_cfdi_exchange_rate' }]);
    expect(c.lines).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('books in USD, a CFDI in USD: nothing converts it to pesos, so it is asked, naming the missing rate, never judged as 1,500.00 pesos', async () => {
    const c = await classify(usd1500(), { functionalCurrency: 'USD' });
    expect(c.verdict).toBe('needs_input');
    expect(cashQuestion(c)!.context).toBe(
      'Proveedor SA · 1,500.00 USD · payment method 01 (cash)\n' +
        'No exchange rate from USD to MXN is known for this CFDI, so its total cannot be measured against the limit in pesos. ' +
        LIMIT_TEXT
    );
  });
});

describe('a CFDI in pesos comes out identical', () => {
  it('books in pesos: 5,800.00 is asked with the same words as before', async () => {
    const c = await classify(mxn5800);
    expect(cashQuestion(c)!.context).toBe(`Proveedor SA · 5,800.00 MXN · payment method 01 (cash)\n${LIMIT_TEXT}`);
  });

  it('books in USD: a CFDI in pesos is measured as it states it, not at the rate that converts it to USD', async () => {
    const toUsd = { functionalCurrency: 'USD', ...atDocumentRate('0.05') };
    const c = await classify(mxn5800, toUsd);
    expect(cashQuestion(c)!.context).toBe(`Proveedor SA · 5,800.00 MXN · payment method 01 (cash)\n${LIMIT_TEXT}`);
    const small = await classify({ currency: 'MXN', subtotal: '1900.00', iva: '0.00', total: '1900.00' }, toUsd);
    expect(ids(small)).not.toContain('efectivo_no_deducible');
  });
});
