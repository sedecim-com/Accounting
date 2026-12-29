import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));

import { classifyXml, type Classification } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import { getDecision } from '../../src/services/xml-ingestion/cfdi-decisions.js';
import { answeredPerDocument } from '../../src/services/xml-ingestion/decision-answers.js';
import { LegalParameterUnavailableError, type LegalParameterInForce } from '../../src/services/jurisdiction/legal-parameters.js';

// ============================================================
// Decision review #1507 (15 Dec 2026) · A BAR BILL IS NEVER DEDUCTIBLE, AND
// CATERING, A WORK-SITE CAFETERIA OR A MEAL KNOWN ONLY BY ITS DESCRIPTION IS
// ASKED, NOT SPLIT AS A RESTAURANT MEAL.
//
// LISR art. 28 fr. XX: «En ningún caso los consumos en bares serán deducibles.»
// Canteens follow fr. XXI. c_ClaveProdServ class 9010: 90101502 Bares;
// 90101600-90101604 banquets and catering; 90101700-90101701 cafeterias.
//
// Hand figures, 1,000.00 + 160.00 VAT paid by card (FormaPago 04):
//   bar: DR 6900 1,000.00 + 160.00 = 1,160.00 · CR 2110 1,160.00, no deductible share.
//   develop split it as a meal: DR 6100 85.00 · DR 1135 13.60 · DR 6900 1,061.40.
//   catering answered split_85: 85.00 and 13.60 stay; 915.00 + 146.40 = 1,061.40 to 6900.
// ============================================================

const RATE = 'income_tax.restaurant_deductible_rate';
const calls: string[] = [];
async function readRate(key: string, onDate: string): Promise<LegalParameterInForce> {
  calls.push(`${key}@${onDate}`);
  if (key !== RATE) throw new LegalParameterUnavailableError('MX', key, onDate, 'never_loaded', 'none');
  return {
    jurisdiction: 'MX', key, value: '0.0850', unit: 'rate', effectiveFrom: '2014-01-01',
    sourceUrl: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf', sourceNote: null,
  };
}

interface Bill { keys: string[]; description?: string; onCredit?: true }

/** A received CFDI of 1,000.00 + 160.00, PUE paid by card or, on credit, PPD with FormaPago 99, one concept per key, the amount split evenly. */
function xml(b: Bill): string {
  const each = 1000 / b.keys.length;
  const concept = (key: string) => `
    <cfdi:Concepto ClaveProdServ="${key}" ClaveUnidad="E48" Descripcion="${b.description ?? 'Servicio'}"
      Cantidad="1" ValorUnitario="${each.toFixed(2)}" Importe="${each.toFixed(2)}" ObjetoImp="02">
      <cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="${each.toFixed(2)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${(each * 0.16).toFixed(2)}"/></cfdi:Traslados></cfdi:Impuestos>
    </cfdi:Concepto>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital"
  Version="4.0" Serie="B" Folio="1" Fecha="2026-08-20T23:00:00" ${b.onCredit ? 'FormaPago="99" MetodoPago="PPD"' : 'FormaPago="04" MetodoPago="PUE"'}
  TipoDeComprobante="I" Moneda="MXN" SubTotal="1000.00" Total="1160.00" LugarExpedicion="06600">
  <cfdi:Emisor Rfc="BAR010101AB1" Nombre="Bar Sintetico SA" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="XAXX010101000" Nombre="Demo Corp MX" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos>${b.keys.map(concept).join('')}
  </cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="160.00"><cfdi:Traslados><cfdi:Traslado Base="1000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="160.00"/></cfdi:Traslados></cfdi:Impuestos>
  <cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="15071507-1507-4507-8507-150715071507" FechaTimbrado="2026-08-20T23:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/></cfdi:Complemento>
</cfdi:Comprobante>`;
}

const ROLES: Array<[string, string]> = [
  ['gasto', '6100'], ['gasto_no_deducible', '6900'], ['cxp', '2110'],
  ['iva_acreditable', '1130'], ['iva_pendiente_acreditar', '1135'],
];

const classify = (b: Bill, extra: Record<string, unknown> = {}) =>
  classifyXml(xml(b), {
    entityId: 'e1', entityRfc: 'XAXX010101000', roleMap: new Map(ROLES.map(([r, code]) => [r, { code, name: `Account ${code}` }])),
    satStatus: 'vigente', vendorExists: true, periodOpen: true, readLegalParameter: readRate, ...extra,
  });

const entry = (c: Classification) => c.lines.map((l) => `${l.role} ${(l.debit ?? 0).toFixed(2)}/${(l.credit ?? 0).toFixed(2)}`);
const ids = (c: Classification) => c.decisions.map((d) => d.id);
const WHOLE = ['gasto 1000.00/0.00', 'iva_pendiente_acreditar 160.00/0.00', 'cxp 0.00/1160.00'];
const SPLIT = ['gasto 85.00/0.00', 'iva_pendiente_acreditar 13.60/0.00', 'gasto_no_deducible 1061.40/0.00', 'cxp 0.00/1160.00'];
const NOT_DEDUCTIBLE = ['gasto_no_deducible 1160.00/0.00', 'cxp 0.00/1160.00'];
const CATERING_KEYS = ['90101600', '90101601', '90101602', '90101603', '90101604', '90101700', '90101701'];

beforeEach(() => {
  calls.length = 0;
});

describe('a bar bill (90101502) is wholly non-deductible with its VAT: LISR art. 28 fr. XX is the norm, not a choice', () => {
  it('1,000.00 + 160.00 by card posts DR 6900 1,160.00 · CR 2110 1,160.00, with no deductible share and no rate read', async () => {
    const c = await classify({ keys: ['90101502'], description: 'Consumo en bar' });
    expect(entry(c)).toEqual(NOT_DEDUCTIBLE);
    expect(ids(c)).not.toContain('consumo_restaurante');
    expect(c.verdict).toBe('ready');
    expect(calls).toEqual([]);
    expect(c.warnings.join(' ')).toMatch(/90101502.*LISR art\. 28 fr\. XX/);
  });

  it('the panel answer split_85 does not split it, and an answer «gasto» does not make it deductible', async () => {
    expect(entry(await classify({ keys: ['90101502'] }, { answers: { consumo_restaurante: 'split_85' } }))).toEqual(NOT_DEDUCTIBLE);
    expect(entry(await classify({ keys: ['90101502'] }, { answers: { consumo_restaurante: 'gasto' } })))
      .toEqual(NOT_DEDUCTIBLE);
  });

  it('a bar line beside a restaurant line takes the whole CFDI to 6900, never 8.5 % of it', async () => {
    const c = await classify({ keys: ['90101501', '90101502'] });
    expect(entry(c)).toEqual(NOT_DEDUCTIBLE);
    expect(ids(c)).not.toContain('consumo_restaurante');
  });
});

describe('catering and work-site cafeterias are asked, not split', () => {
  it('a 90101601 catering CFDI raises a blocking question and is not split', async () => {
    const c = await classify({ keys: ['90101601'], description: 'Servicio de banquete' });
    const d = c.decisions.find((x) => x.id === 'food_service_kind');
    expect(d).toMatchObject({ severity: 'blocking' });
    expect(d!.context).toMatch(/LISR art\. 28 fr\. XXI/);
    expect(ids(c)).not.toContain('consumo_restaurante');
    expect(entry(c)).toEqual(WHOLE);
    expect(c.verdict).toBe('needs_input');
    expect(calls).toEqual([]);
  });

  it('every catering and cafeteria key, even with the panel answer split_85, is asked and not split', async () => {
    for (const key of CATERING_KEYS) {
      const c = await classify({ keys: [key] }, { answers: { consumo_restaurante: 'split_85' } });
      expect(ids(c), key).toContain('food_service_kind');
      expect(entry(c), key).toEqual(WHOLE);
      expect(c.verdict, key).toBe('needs_input');
    }
    expect(calls).toEqual([]);
  });

  it('a restaurant key beside a catering key is asked too', async () => {
    const c = await classify({ keys: ['90101501', '90101603'] });
    expect(ids(c)).toContain('food_service_kind');
    expect(entry(c)).toEqual(WHOLE);
  });
});

describe('a meal known only by its description is asked, not split', () => {
  it('«Consumo de alimentos en restaurante» on a key outside 9010 raises the question and is not split', async () => {
    // Fixture description stays in Spanish: it is invoice data matched by the Spanish-language rules.
    const c = await classify({ keys: ['01010101'], description: 'Consumo de alimentos en restaurante' });
    expect(c.decisions.find((x) => x.id === 'food_service_kind')).toMatchObject({ severity: 'blocking' });
    expect(entry(c)).toEqual(WHOLE);
    expect(c.verdict).toBe('needs_input');
  });

  it('a restaurant key (90101501) keeps the advisory question and the default split', async () => {
    const c = await classify({ keys: ['90101501'] });
    expect(ids(c)).not.toContain('food_service_kind');
    expect(c.decisions.find((x) => x.id === 'consumo_restaurante')).toMatchObject({ severity: 'advisory', default: 'split_85' });
    expect(entry(c)).toEqual(SPLIT);
  });
});

describe('the answer of a person, per document, decides it', () => {
  it('is a question answered per document: blocking, and every option names its role', () => {
    expect(answeredPerDocument(getDecision('food_service_kind'))).toBe(true);
  });

  it('split_85 splits it as a meal at the rate of its date: 85.00 · 13.60 · 1,061.40', async () => {
    const c = await classify({ keys: ['90101601'] }, { answers: { food_service_kind: 'split_85' } });
    expect(entry(c)).toEqual(SPLIT);
    expect(c.verdict).toBe('ready');
    expect(calls).toEqual([`${RATE}@2026-08-20`]);
  });

  it('no_deducible takes it whole to 6900 with its VAT; gasto keeps it whole as deductible', async () => {
    expect(entry(await classify({ keys: ['90101700'] }, { answers: { food_service_kind: 'no_deducible' } }))).toEqual(NOT_DEDUCTIBLE);
    const c = await classify({ keys: ['90101604'] }, { answers: { food_service_kind: 'gasto' } });
    expect(entry(c)).toEqual(WHOLE);
    expect(c.verdict).toBe('ready');
    expect(calls).toEqual([]);
  });
});

// MNE-001-1435 · LISR art. 28 fr. XX and LIVA art. 5o. fr. I do not ask how the CFDI is to be paid: the same
// food invoiced on credit gets the same two questions, and the same hand figures of the header.
describe('MNE-001-1435 · food invoiced on credit (PPD) gets the questions of the PUE one', () => {
  const PPD = 'ingreso_recibido_ppd';

  it('a restaurant meal is split by default, and the rate is read on its date', async () => {
    const c = await classify({ keys: ['90101501'], onCredit: true });
    expect(c.case!.id).toBe(PPD);
    expect(c.decisions.find((x) => x.id === 'consumo_restaurante')).toMatchObject({ severity: 'advisory', default: 'split_85' });
    expect(entry(c)).toEqual(SPLIT);
    expect(c.verdict).toBe('ready');
    expect(calls).toEqual([`${RATE}@2026-08-20`]);
  });

  it('the firm\'s panel answer reaches it: no_deducible takes it whole to 6900, gasto keeps it whole', async () => {
    const meal: Bill = { keys: ['90101501'], onCredit: true };
    expect(entry(await classify(meal, { answers: { consumo_restaurante: 'no_deducible' } }))).toEqual(NOT_DEDUCTIBLE);
    expect(entry(await classify(meal, { answers: { consumo_restaurante: 'gasto' } }))).toEqual(WHOLE);
  });

  it('a banquet, a cafeteria and a meal only its description names wait for a person, unsplit', async () => {
    const foods: Bill[] = [{ keys: ['90101601'] }, { keys: ['90101700'] }, { keys: ['01010101'], description: 'Consumo de alimentos' }];
    for (const food of foods) {
      const c = await classify({ ...food, onCredit: true }, { answers: { consumo_restaurante: 'split_85' } });
      expect(ids(c), food.keys[0]).toEqual(['food_service_kind']);
      expect(entry(c), food.keys[0]).toEqual(WHOLE);
      expect(c.verdict, food.keys[0]).toBe('needs_input');
    }
    expect(calls).toEqual([]);
    const answered = await classify({ keys: ['90101601'], onCredit: true }, { answers: { food_service_kind: 'split_85' } });
    expect(entry(answered)).toEqual(SPLIT);
  });

  it('a bar bill stays wholly non-deductible, with no question', async () => {
    const c = await classify({ keys: ['90101502'], onCredit: true });
    expect(entry(c)).toEqual(NOT_DEDUCTIBLE);
    expect(ids(c)).toEqual([]);
  });
});
