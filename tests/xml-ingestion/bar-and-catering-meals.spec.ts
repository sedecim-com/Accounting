import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));

import { acceptedCfdi } from '../helpers/accepted-cfdi.js';
import { classifyXml, type Classification } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import { DEFAULT_THRESHOLDS, getDecision } from '../../src/services/xml-ingestion/cfdi-decisions.js';
import { answeredPerDocument, answerWithoutEntry } from '../../src/services/xml-ingestion/decision-answers.js';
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
  classifyXml(acceptedCfdi(xml(b)), {
    entityId: 'e1', entityRfc: 'XAXX010101000', roleMap: new Map(ROLES.map(([r, code]) => [r, { code, name: `Account ${code}` }])),
    satStatus: 'vigente', vendorExists: true, periodOpen: true, readLegalParameter: readRate, ...extra,
  });

const entry = (c: Classification) => c.lines.map((l) => `${l.role} ${(l.debit ?? 0).toFixed(2)}/${(l.credit ?? 0).toFixed(2)}`);
const ids = (c: Classification) => c.decisions.map((d) => d.id);
const WHOLE = ['gasto 1000.00/0.00', 'iva_pendiente_acreditar 160.00/0.00', 'cxp 0.00/1160.00'];
const SPLIT = ['gasto 85.00/0.00', 'iva_pendiente_acreditar 13.60/0.00', 'gasto_no_deducible 1061.40/0.00', 'cxp 0.00/1160.00'];
const NOT_DEDUCTIBLE = ['gasto_no_deducible 1160.00/0.00', 'cxp 0.00/1160.00'];
const BAR_BESIDE_RESTAURANT = ['gasto 42.50/0.00', 'iva_pendiente_acreditar 6.80/0.00', 'gasto_no_deducible 1110.70/0.00', 'cxp 0.00/1160.00'];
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

  it('a bar line beside a restaurant line keeps nothing, and the restaurant its 8.5 %', async () => {
    const c = await classify({ keys: ['90101501', '90101502'] });
    expect(ids(c)).toContain('consumo_restaurante');
    // Half of the 1,000.00 + 160.00 each: 500.00 and 80.00 of the restaurant at 0.085, and the rest with the bar.
    expect(entry(c)).toEqual(BAR_BESIDE_RESTAURANT);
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

  it('a restaurant key beside a catering key: the catering is asked, and the restaurant keeps its own rule', async () => {
    const c = await classify({ keys: ['90101501', '90101603'] });
    expect(ids(c)).toEqual(expect.arrayContaining(['food_service_kind', 'consumo_restaurante']));
    expect(c.verdict).toBe('needs_input');
    expect(entry(c)).toEqual(['gasto 542.50/0.00', 'iva_pendiente_acreditar 86.80/0.00', 'gasto_no_deducible 530.70/0.00', 'cxp 0.00/1160.00']);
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

  it('a banquet, a cafeteria and a meal on the generic key 01010101 that its description names wait for a person, unsplit', async () => {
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

// ============================================================
// MNE-001-1435 · The share is the meal's alone, on credit or paid at once. LISR art. 28 fr. XX limits «los
// consumos en restaurantes»; a hotel night on the same CFDI is not one, and LIVA art. 5o. fr. I follows the expense.
//
// Hand figures, lodging 10,000.00 + 1,600.00 and breakfast 500.00 + 80.00 = 12,180.00:
//   expense 10,000.00 + 500.00 x 0.085 = 10,042.50; VAT 1,600.00 + 80.00 x 0.085 = 1,606.80;
//   not deductible 457.50 + 73.20 = 530.70. Before, the share cut the lodging too: 892.50, 142.80 and 11,144.70.
// With discounts of 1,000.00 and 100.00 (nets 9,000.00 + 1,440.00 and 400.00 + 64.00 = 10,904.00):
//   9,034.00; 1,445.44; 366.00 + 58.56 = 424.56.
// ============================================================
interface Sold { key: string; text: string; amount: number; discount?: number }
const money = (n: number) => n.toFixed(2);
const net = (c: Sold) => c.amount - (c.discount ?? 0);
const sum = (cs: Sold[], of: (c: Sold) => number) => cs.reduce((s, c) => s + of(c), 0);

/** A received CFDI of those concepts at 16 %, PUE by card or, on credit, PPD. */
const billOf = (cs: Sold[], onCredit: boolean): string => {
  const concepts = cs.map((c) => `
    <cfdi:Concepto ClaveProdServ="${c.key}" ClaveUnidad="E48" Descripcion="${c.text}" Cantidad="1" ValorUnitario="${money(c.amount)}" Importe="${money(c.amount)}" ${c.discount ? `Descuento="${money(c.discount)}" ` : ''}ObjetoImp="02">
      <cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="${money(net(c))}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${money(net(c) * 0.16)}"/></cfdi:Traslados></cfdi:Impuestos>
    </cfdi:Concepto>`).join('');
  const base = sum(cs, net);
  const discount = sum(cs, (c) => c.discount ?? 0);
  return xml({ keys: ['90101501'], ...(onCredit ? { onCredit: true } : {}) })
    .replace(/<cfdi:Conceptos>[\s\S]*<\/cfdi:Conceptos>/, `<cfdi:Conceptos>${concepts}</cfdi:Conceptos>`)
    .replace('SubTotal="1000.00" Total="1160.00"', `SubTotal="${money(sum(cs, (c) => c.amount))}" ${discount ? `Descuento="${money(discount)}" ` : ''}Total="${money(base * 1.16)}"`)
    .replace(/TotalImpuestosTrasladados="160\.00"(.*?)Base="1000\.00"(.*?)Importe="160\.00"/, `TotalImpuestosTrasladados="${money(base * 0.16)}"$1Base="${money(base)}"$2Importe="${money(base * 0.16)}"`);
};
const classifySold = (cs: Sold[], onCredit: boolean, extra: Record<string, unknown> = {}) =>
  classifyXml(acceptedCfdi(billOf(cs, onCredit)), {
    entityId: 'e1', entityRfc: 'XAXX010101000',
    roleMap: new Map([...ROLES, ['costo_ventas', '5100']].map(([r, code]) => [r, { code, name: `Account ${code}` }])),
    satStatus: 'vigente', vendorExists: true, periodOpen: true, readLegalParameter: readRate, ...extra,
  });

// Fixture descriptions stay in Spanish: they are invoice data matched by the Spanish-language rules.
const LODGING: Sold = { key: '90111800', text: 'Hospedaje cinco noches', amount: 10000 };
const BREAKFAST: Sold = { key: '90101501', text: 'Desayuno', amount: 500 };
const MEAL_ALONE = ['gasto 10042.50/0.00', 'iva_pendiente_acreditar 1606.80/0.00', 'gasto_no_deducible 530.70/0.00', 'cxp 0.00/12180.00'];

describe.each([['on credit (PPD)', true], ['paid at once (PUE)', false]])('MNE-001-1435 · a meal beside another concept, %s', (_how, onCredit) => {
  it('a hotel bill with breakfast: only the breakfast is cut, 10,042.50 · 1,606.80 · 530.70, and the question names its figures', async () => {
    const c = await classifySold([LODGING, BREAKFAST], onCredit);
    expect(entry(c)).toEqual(MEAL_ALONE);
    expect(c.verdict).toBe('ready');
    const asked = c.decisions.find((d) => d.id === 'consumo_restaurante')!.context;
    expect(asked).toMatch(/Deductible \(8\.5%\): \S*42\.50/);
    expect(asked).toMatch(/Non-deductible: \S*457\.50/);
  });

  it('each concept takes its own discount and its own VAT: 9,034.00 · 1,445.44 · 424.56', async () => {
    const c = await classifySold([{ ...LODGING, discount: 1000 }, { ...BREAKFAST, discount: 100 }], onCredit);
    expect(entry(c)).toEqual(['gasto 9034.00/0.00', 'iva_pendiente_acreditar 1445.44/0.00', 'gasto_no_deducible 424.56/0.00', 'cxp 0.00/10904.00']);
  });

  it('the panel answered no_deducible takes the breakfast to 6900 and leaves the lodging: 10,000.00 · 1,600.00 · 580.00', async () => {
    const c = await classifySold([LODGING, BREAKFAST], onCredit, { answers: { consumo_restaurante: 'no_deducible' } });
    expect(entry(c)).toEqual(['gasto 10000.00/0.00', 'iva_pendiente_acreditar 1600.00/0.00', 'gasto_no_deducible 580.00/0.00', 'cxp 0.00/12180.00']);
    expect(calls).toEqual([]);
  });

  it('the panel answer does not reach catering beside a lodging: answered gasto, all 10,500.00 stays deductible', async () => {
    const c = await classifySold([LODGING, { ...BREAKFAST, key: '90101600' }], onCredit, {
      answers: { consumo_restaurante: 'no_deducible', food_service_kind: 'gasto' },
    });
    expect(entry(c)).toEqual(['gasto 10500.00/0.00', 'iva_pendiente_acreditar 1680.00/0.00', 'cxp 0.00/12180.00']);
  });

  it('catering, and a meal on the generic key, answered split_85: the lodging beside them stays whole', async () => {
    for (const food of [{ ...BREAKFAST, key: '90101600' }, { key: '01010101', text: 'Consumo de alimentos', amount: 500 }]) {
      const c = await classifySold([LODGING, food], onCredit, { answers: { food_service_kind: 'split_85' } });
      expect(entry(c), food.key).toEqual(MEAL_ALONE);
    }
  });
});

// Meal 500.00 + 80.00 beside an oven 1,000.00 + 160.00 = 1,740.00: expense 1,000.00 + 42.50 = 1,042.50; VAT 160.00 + 6.80
// = 166.80; not deductible 457.50 + 73.20 = 530.70. The word in the oven's description cut it too: 127.50 and 20.40.
describe.each([['on credit (PPD)', true], ['paid at once (PUE)', false]])('MNE-001-1435 · a meal on the generic key beside another key whose words name a restaurant, %s', (_how, onCredit) => {
  const MEAL: Sold = { key: '01010101', text: 'Consumo de alimentos', amount: 500 };
  const OVEN: Sold = { key: '48101500', text: 'Horno para restaurante', amount: 1000 };
  it.each([['the meal first', [MEAL, OVEN]], ['the oven first', [OVEN, MEAL]]])('%s, answered split_85: the oven stays whole, 1,042.50 · 166.80 · 530.70', async (_order, sold) => {
    const c = await classifySold(sold, onCredit, { answers: { food_service_kind: 'split_85' } });
    expect(entry(c)).toEqual(['gasto 1042.50/0.00', 'iva_pendiente_acreditar 166.80/0.00', 'gasto_no_deducible 530.70/0.00', 'cxp 0.00/1740.00']);
  });
});

// Each question's answer reaches the concepts it was asked of, all of them and no others. Known food 1,000.00 + 160.00
// and «Consumo de alimentos» on the generic key 500.00 + 80.00, in all 1,740.00. By hand:
//   catering, answered split_85: both cut, 1,500.00 x 0.085 = 127.50; VAT 20.40; not deductible 1,372.50 + 219.60 = 1,592.10.
//   restaurant, by its own rule: 85.00 + 13.60, 1,061.40 not. The generic line unanswered or «gasto»: 585.00 · 93.60;
//   split_85: 127.50 · 20.40; no_deducible: 85.00 · 13.60 · 1,641.40.
// Before, the generic line stayed whole beside either: 585.00 with the answer given, and beside a restaurant it was never asked.
describe.each([['on credit (PPD)', true], ['paid at once (PUE)', false]])('MNE-001-1435 · a meal on the generic key beside food its key names, %s', (_how, onCredit) => {
  const GENERIC: Sold = { key: '01010101', text: 'Consumo de alimentos', amount: 500 };
  const bill = (kept: string, vat: string, not: string | null) =>
    [`gasto ${kept}/0.00`, `iva_pendiente_acreditar ${vat}/0.00`, ...(not ? [`gasto_no_deducible ${not}/0.00`] : []), 'cxp 0.00/1740.00'];
  const orders = (known: Sold): Array<[string, Sold[]]> => [['the known food first', [known, GENERIC]], ['the generic first', [GENERIC, known]]];

  it.each(orders({ key: '90101600', text: 'Banquete', amount: 1000 }))('catering, %s: one question, whose answer reaches both', async (_order, sold) => {
    const asked = await classifySold(sold, onCredit);
    expect(ids(asked)).toEqual(['food_service_kind']);
    expect(asked.decisions[0].context).toMatch(/ 1,500\.00 MXN · product keys/);
    const after = async (answer: string) => entry(await classifySold(sold, onCredit, { answers: { food_service_kind: answer } }));
    expect(await after('split_85')).toEqual(bill('127.50', '20.40', '1592.10'));
    expect(await after('no_deducible')).toEqual(['gasto_no_deducible 1740.00/0.00', 'cxp 0.00/1740.00']);
    expect(await after('gasto')).toEqual(bill('1500.00', '240.00', null));
  });

  it.each(orders({ key: '90101501', text: 'Servicio', amount: 1000 }))('a restaurant, %s: the generic line is asked, and each keeps its own answer', async (_order, sold) => {
    const asked = await classifySold(sold, onCredit);
    expect(ids(asked)).toEqual(['consumo_restaurante', 'food_service_kind']);
    expect(asked.verdict).toBe('needs_input');
    expect(asked.decisions[1].context).toMatch(/ 500\.00 MXN of 1,500\.00 MXN, only line \d/);
    expect(entry(asked)).toEqual(bill('585.00', '93.60', '1061.40'));
    const after = async (answers: Record<string, string>) => {
      const c = await classifySold(sold, onCredit, { answers });
      expect(c.verdict).toBe('ready');
      return entry(c);
    };
    expect(await after({ food_service_kind: 'gasto' })).toEqual(bill('585.00', '93.60', '1061.40'));
    expect(await after({ food_service_kind: 'split_85' })).toEqual(bill('127.50', '20.40', '1592.10'));
    expect(await after({ food_service_kind: 'no_deducible' })).toEqual(bill('85.00', '13.60', '1641.40'));
    expect(await after({ consumo_restaurante: 'no_deducible', food_service_kind: 'gasto' })).toEqual(bill('500.00', '80.00', '1160.00'));
    expect(await after({ consumo_restaurante: 'no_deducible', food_service_kind: 'split_85' })).toEqual(bill('42.50', '6.80', '1690.70'));
    expect(await after({ consumo_restaurante: 'gasto', food_service_kind: 'no_deducible' })).toEqual(bill('1000.00', '160.00', '580.00'));
    expect(await after({ consumo_restaurante: 'no_deducible', food_service_kind: 'no_deducible' })).toEqual(['gasto_no_deducible 1740.00/0.00', 'cxp 0.00/1740.00']);
  });

  it('catering beside a lodging, answered no_deducible: the lodging stays, 10,000.00 · 1,600.00 · 580.00', async () => {
    const c = await classifySold([LODGING, { ...BREAKFAST, key: '90101600' }], onCredit, { answers: { food_service_kind: 'no_deducible' } });
    expect(c.verdict).toBe('ready');
    expect(entry(c)).toEqual(['gasto 10000.00/0.00', 'iva_pendiente_acreditar 1600.00/0.00', 'gasto_no_deducible 580.00/0.00', 'cxp 0.00/12180.00']);
    expect(answerWithoutEntry({ food_service_kind: 'no_deducible' }, { lineRoles: new Set(c.lines.map((l) => l.role)), openedOffRoleAccount: {} })).toBeNull();
  });
});

// The catering was given away, 500.00 less 500.00: the answer has nothing to move, the entry is the lodging's alone, and
// the door read the missing 6900 as an answer the entry ignores.
describe.each([['PPD', true], ['PUE', false]] as const)('MNE-001-1435 · an answer about a meal of 0.00 is followed with no line, %s', (_how, onCredit) => {
  const judged = async (sold: Sold[], answers: Record<string, string>) => {
    const c = await classifySold(sold, onCredit, { answers });
    return { lines: entry(c), unmet: answerWithoutEntry(answers, { lineRoles: new Set(c.lines.map((l) => l.role)), openedOffRoleAccount: {}, answeredOnNothing: c.answeredOnNothing }) };
  };
  it('catering discounted whole beside a lodging: the lodging alone, and the answer is followed', async () => {
    expect(await judged([LODGING, { ...BREAKFAST, key: '90101600', discount: 500 }], { food_service_kind: 'no_deducible' }))
      .toEqual({ lines: ['gasto 10000.00/0.00', 'iva_pendiente_acreditar 1600.00/0.00', 'cxp 0.00/11600.00'], unmet: null });
  });

  it('a cent of it is a line of 6900, and any other answer the entry has no line for is still not followed', async () => {
    const cent = await judged([LODGING, { ...BREAKFAST, key: '90101600', amount: 0.01 }], { food_service_kind: 'no_deducible' });
    expect(cent.lines).toContain('gasto_no_deducible 0.01/0.00');
    expect(cent.unmet).toBeNull();
    const roles = new Set(['gasto', 'iva_pendiente_acreditar', 'cxp']);
    expect(answerWithoutEntry({ food_service_kind: 'no_deducible' }, { lineRoles: roles, openedOffRoleAccount: {} })).toMatchObject({ why: 'not_followed' });
    expect(answerWithoutEntry({ food_service_kind: 'no_deducible', combustible_efectivo: 'no_deducible' }, { lineRoles: roles, openedOffRoleAccount: {}, answeredOnNothing: ['food_service_kind'] }))
      .toMatchObject({ decision: 'combustible_efectivo', why: 'not_followed' });
  });
});

// A discount leaves the meal at its net: 500.00 less 100.00 is 400.00, of which 34.00 is deductible and 366.00 is not.
describe('MNE-001-1435 · a question quotes the net amount its entry posts', () => {
  it.each([['PPD', true], ['PUE', false]])('%s: a meal of 500.00 less 100.00 announces 34.00 and 366.00, and posts them', async (_how, onCredit) => {
    const c = await classifySold([{ ...BREAKFAST, discount: 100 }], onCredit);
    const asked = c.decisions.find((d) => d.id === 'consumo_restaurante')!.context;
    expect(asked).toMatch(/Bar Sintetico SA · \S*400\.00 MXN\n/);
    expect(asked).toMatch(/Deductible \(8\.5%\): \S*34\.00/);
    expect(asked).toMatch(/Non-deductible: \S*366\.00/);
    expect(entry(c)).toEqual(['gasto 34.00/0.00', 'iva_pendiente_acreditar 5.44/0.00', 'gasto_no_deducible 424.56/0.00', 'cxp 0.00/464.00']);
  });

  it('catering of 500.00 less 100.00 asks about 400.00, and answered split_85 posts 34.00', async () => {
    const food = [{ ...BREAKFAST, key: '90101600', discount: 100 }];
    const asked = (await classifySold(food, true)).decisions.find((d) => d.id === 'food_service_kind')!.context;
    expect(asked).toMatch(/ · \S*400\.00 MXN · product keys 90101600/);
    expect(entry(await classifySold(food, true, { answers: { food_service_kind: 'split_85' } }))[0]).toBe('gasto 34.00/0.00');
  });
});

describe('MNE-001-1435 · on credit, a word in a description does not make a meal of an oven, a repair or a rent', () => {
  const NOT_MEALS: Sold[] = [
    { key: '48101500', text: 'Horno para restaurante', amount: 1000 },
    { key: '72101500', text: 'Mantenimiento restaurante Polanco', amount: 1000 },
    { key: '80131502', text: 'Renta de local para restaurante', amount: 1000 },
    { key: '10121800', text: 'Comida para perro 20 kg', amount: 1000 },
  ];
  it.each(NOT_MEALS)('$key «$text» posts as before, 1,000.00 · 160.00, with no question', async (sold) => {
    const c = await classifySold([sold], true);
    expect(ids(c)).not.toContain('food_service_kind');
    expect(entry(c)).toEqual(WHOLE);
    expect(c.verdict).toBe('ready');
  });

  it('merchandise under such a word keeps its cost of sales (5100) without being asked', async () => {
    const c = await classifySold([NOT_MEALS[3]], true, { merchandiseVendor: true, thresholds: { ...DEFAULT_THRESHOLDS, inventoryPolicy: 'periodico' } });
    expect(entry(c)).toEqual(['costo_ventas 1000.00/0.00', 'iva_pendiente_acreditar 160.00/0.00', 'cxp 0.00/1160.00']);
  });
});

describe('MNE-001-1435 · «gasto» answers that the question does not apply: the invoice keeps the route it had', () => {
  const generic: Sold = { key: '01010101', text: 'Comida para perro 20 kg', amount: 1000 };
  const answered = { answers: { food_service_kind: 'gasto' } };

  it.each([['PPD', true], ['PUE', false]])('%s: merchandise goes to 5100, not to 6100; without a merchandise vendor, to 6100', async (_how, onCredit) => {
    const resale = await classifySold([generic], onCredit, {
      ...answered, merchandiseVendor: true, thresholds: { ...DEFAULT_THRESHOLDS, inventoryPolicy: 'periodico' },
    });
    expect(entry(resale)).toEqual(['costo_ventas 1000.00/0.00', 'iva_pendiente_acreditar 160.00/0.00', 'cxp 0.00/1160.00']);
    expect(answerWithoutEntry(answered.answers, { lineRoles: new Set(resale.lines.map((l) => l.role)), openedOffRoleAccount: {} })).toBeNull();
    expect(entry(await classifySold([generic], onCredit, answered))).toEqual(WHOLE);
  });
});
