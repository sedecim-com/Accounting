import { describe, it, expect, vi } from 'vitest';
import Decimal from 'decimal.js';

const RATES: Record<string, string> = {
  'income_tax.withholding.professional_fees_rate': '0.1000', 'income_tax.withholding.lease_rate': '0.1000',
  'income_tax.withholding.resico_rate': '0.0125', 'vat.withholding.individual_thirds': '2.0000',
  'vat.withholding.freight_rate': '0.0400', 'income_tax.restaurant_deductible_rate': '0.0850',
  'income_tax.cash_payment_deduction_limit': '2000',
};
const ROLES: Array<[string, string, string | null]> = [
  ['gasto', '6100', null], ['gasto_no_deducible', '6900', null], ['costo_ventas', '5100', null], ['activo_fijo', '1210', null],
  ['anticipo_proveedores', '1150', null], ['cxp', '2110', null], ['iva_acreditable', '1130', null], ['iva_pendiente_acreditar', '1135', null],
  // withholding_accounts_layout = by_concept (withholding-accounts.ts).
  ['isr_retenido_por_pagar', '2145', null], ['isr_retenido_por_pagar', '2144', 'lease'], ['iva_retenido_por_pagar', '2142', null],
  ['cxc', '1105', null], ['ingreso', '4100', null], ['iva_trasladado', '2130', null], ['iva_trasladado_no_cobrado', '2131', null],
];
vi.mock('../../src/database/connection.js', () => ({
  query: (sql: string, params: unknown[]) => {
    if (/FROM account_roles/.test(sql)) return Promise.resolve({ rows: ROLES.map(([role, code, qualifier]) => ({ role, code, name: code, qualifier })) });
    if (/FROM accounts WHERE entity_id/.test(sql)) return Promise.resolve({ rows: (params[1] as string[]).map((code) => ({ id: code, code })) });
    if (/FROM accounts a WHERE a.entity_id/.test(sql)) return Promise.resolve({ rows: [] });
    if (/FROM legal_parameters/.test(sql)) {
      return Promise.resolve({ rows: [{ value: RATES[params[1] as string], unit: 'rate', effective_from: '2014-01-01', source_url: 'https://example.test/law', source_note: null }] });
    }
    throw new Error(`Unexpected query: ${sql}`);
  },
}));

import { acceptedCfdi } from '../helpers/accepted-cfdi.js';
import { planearAsiento, planContabilizable } from '../../src/services/xml-ingestion/cfdi-posting-plan.js';
import { answerWithoutEntry } from '../../src/services/xml-ingestion/decision-answers.js';
import { DEFAULT_THRESHOLDS } from '../../src/services/xml-ingestion/cfdi-decisions.js';

// ============================================================
// MNE-001-1397, MNE-001-1435 · A CONCEPT WHOSE NET IS ZERO DECIDES NOTHING.
//
// An issuer writes what it gives away as a concept with a Descuento equal to its Importe. It bills nothing: no
// withholding is computed on it, no account is chosen for it, and no cent of the header is its own. Taken by its key or
// by its presence, a rent given away moved the ISR of the maintenance beside it to 2144, and a banquet given away took
// to 6900 the cent by which the header rounded the lodging.
//
// c_ClaveProdServ: 80131502 rent of real estate, 80131801 maintenance, 80101500 consulting, 90101501 restaurant,
// 90101600 catering, 90111800 lodging. Rates: ISR 10 % (LISR 106, 116), 1.25 % in RESICO (113-J); VAT two thirds; meal 8.5 %.
// ============================================================
const KEY = { rent: '80131502', maintenance: '80131801', fees: '80101500', meal: '90101501', catering: '90101600', lodging: '90111800' } as const;
interface Sold { key: string; amount: string; discount?: string; isr?: string; vatWithheld?: string; text?: string; exempt?: true; vat?: string }
type Method = 'PPD' | 'PUE';
interface Issue { regime?: string; rfc?: string; method?: Method; form?: string; issued?: true }

const sum = (cs: Sold[], of: (c: Sold) => Decimal.Value) => cs.reduce((s, c) => s.plus(of(c)), new Decimal(0));
const net = (c: Sold) => new Decimal(c.amount).minus(c.discount ?? 0);
const vatOf = (c: Sold) => new Decimal(c.vat ?? (c.exempt ? 0 : net(c).times('0.16').toDecimalPlaces(2)));
const free = (key: string, amount = '10000.00', text?: string): Sold => ({ key, amount, discount: amount, exempt: true, ...(text ? { text } : {}) });

/** The header of that CFDI: SubTotal and Descuento at the cent, each rounded on its own, as Anexo 20 has them. */
const header = (cs: Sold[]) => {
  const subtotal = sum(cs, (c) => c.amount).toDecimalPlaces(2);
  const discount = sum(cs, (c) => c.discount ?? 0).toDecimalPlaces(2);
  const withheld = sum(cs, (c) => c.isr ?? 0).plus(sum(cs, (c) => c.vatWithheld ?? 0));
  return { subtotal, discount, net: subtotal.minus(discount), withheld, total: subtotal.minus(discount).plus(sum(cs, vatOf)).minus(withheld) };
};

function xml(cs: Sold[], o: Issue): string {
  const h = header(cs);
  const tax = (c: Sold) => {
    const kept = [['001', c.isr], ['002', c.vatWithheld]].filter(([, a]) => a !== undefined && Number(a) !== 0);
    const charged = vatOf(c).isZero() ? '' : `<cfdi:Traslados><cfdi:Traslado Base="${net(c).isZero() ? c.amount : net(c).toString()}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${vatOf(c).toString()}"/></cfdi:Traslados>`;
    const held = kept.length === 0 ? '' : `<cfdi:Retenciones>${kept.map(([tax, a]) => `<cfdi:Retencion Base="${net(c).toString()}" Impuesto="${tax}" TipoFactor="Tasa" TasaOCuota="0.100000" Importe="${a}"/>`).join('')}</cfdi:Retenciones>`;
    return charged + held === '' ? '' : `<cfdi:Impuestos>${charged}${held}</cfdi:Impuestos>`;
  };
  const other = `Rfc="${o.rfc ?? 'RUAL750505KX2'}"`;
  const [issuer, receiver] = o.issued ? ['Rfc="EMP010101AB1"', other] : [other, 'Rfc="EMP010101AB1"'];
  return `<?xml version="1.0" encoding="UTF-8"?><cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Serie="C" Folio="1" Fecha="2026-08-20T10:00:00" ${o.method === 'PUE' ? `FormaPago="${o.form ?? '04'}" MetodoPago="PUE"` : 'FormaPago="99" MetodoPago="PPD"'} TipoDeComprobante="I" Moneda="MXN" SubTotal="${h.subtotal.toFixed(2)}" ${h.discount.isZero() ? '' : `Descuento="${h.discount.toFixed(2)}" `}Total="${h.total.toFixed(2)}" LugarExpedicion="06600">
<cfdi:Emisor ${issuer} Nombre="Emisor" RegimenFiscal="${o.regime ?? '601'}"/><cfdi:Receptor ${receiver} Nombre="Demo" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
<cfdi:Conceptos>${cs.map((c) => `<cfdi:Concepto ClaveProdServ="${c.key}" ClaveUnidad="E48" Descripcion="${c.text ?? 'Servicio'}" Cantidad="1" ValorUnitario="${c.amount}" Importe="${c.amount}" ${c.discount ? `Descuento="${c.discount}" ` : ''}ObjetoImp="${c.exempt ? '01' : '02'}">${tax(c)}</cfdi:Concepto>`).join('')}</cfdi:Conceptos>
<cfdi:Impuestos ${h.withheld.isZero() ? '' : `TotalImpuestosRetenidos="${h.withheld.toFixed(2)}" `}TotalImpuestosTrasladados="${sum(cs, vatOf).toFixed(2)}"/><cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="14350000-1435-4435-8435-143500001435" FechaTimbrado="2026-08-20T10:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/></cfdi:Complemento></cfdi:Comprobante>`;
}

/** The plan of that CFDI: what bills something is coded to `coded-<its key>`, and what is given away to `free-<its key>`. */
const planOf = (cs: Sold[], o: Issue, answers: Record<string, string> = {}, extra: Record<string, unknown> = {}) =>
  planearAsiento({
    entityId: 'e1', entityRfc: 'EMP010101AB1', xml: acceptedCfdi(xml(cs, o)), referencia: 'BILL', answers,
    renglones: cs.map((c, i) => ({
      line_number: i + 1, descripcion: `Concept ${i + 1}`, importe: Number(c.amount), vat: vatOf(c).toNumber(),
      account_id: `${net(c).isZero() ? 'free' : 'coded'}-${c.key}`, ...(c.discount ? { discount: Number(c.discount) } : {}),
    })),
    vendorExists: true, periodOpen: true, satStatus: 'vigente', ...extra,
  });
type Plan = Awaited<ReturnType<typeof planOf>>;
const side = (p: Plan, of: 'debit_amount' | 'credit_amount') => {
  const by: Record<string, string> = {};
  for (const l of p.lineas) if (l[of] !== null) by[l.account_id] = new Decimal(by[l.account_id] ?? 0).plus(l[of] as string).toFixed(2);
  return by;
};
const debits = (p: Plan) => side(p, 'debit_amount');
const credits = (p: Plan) => side(p, 'credit_amount');
const isrOf = (p: Plan) => Object.entries(credits(p)).filter(([a]) => a === '2144' || a === '2145');
const unfollowed = (p: Plan, answers: Record<string, string>) => answerWithoutEntry(answers, {
  lineRoles: new Set(p.clasificacion.lines.map((l) => l.role)), openedOffRoleAccount: p.openedOffRoleAccount ?? {}, answeredOnNothing: p.clasificacion.answeredOnNothing,
});
const orders = (cs: Sold[]): Sold[][] => [cs, [...cs].reverse()];
const METHODS: Method[] = ['PPD', 'PUE'];
const POLICIES: Array<Record<string, string>> = [{}, { withholding_mismatch: 'record_as_issued' }];

// Maintenance 1,000.00 + 160.00 with ISR 100.00 and VAT 106.67: 100.00 to 2145. With a rent of 10,000.00 given away, 2144 took them.
describe('a rent given away beside maintenance under regime 612, by_concept', () => {
  it.each(METHODS)('%s: the 100.00 of the maintenance stays on 2145, in either order, recorded as issued or not', async (method) => {
    const paid: Sold = { key: KEY.maintenance, amount: '1000.00', isr: '100.00', vatWithheld: '106.67' };
    for (const answers of POLICIES) {
      for (const cs of orders([paid, free(KEY.rent)])) {
        const p = await planOf(cs, { regime: '612', method }, answers);
        expect(planContabilizable(p), JSON.stringify(answers)).toMatchObject({ ok: true });
        expect(credits(p)).toEqual({ '2145': '100.00', '2142': '106.67', '2110': '953.33' });
        expect(debits(p)).toEqual({ [`coded-${KEY.maintenance}`]: '1000.00', '1135': '160.00' });
      }
    }
  });

  it('nor does what bills nothing hide what is all rent, or all fees', async () => {
    // All the CFDI bills is the rent: 1,000.00 is the law's, and 1,100.00 is not, as without the maintenance.
    const rent: Sold = { key: KEY.rent, amount: '10000.00', isr: '1100.00', vatWithheld: '1066.67' };
    expect((await planOf([rent, free(KEY.maintenance)], { regime: '612' })).clasificacion.reason).toMatch(/ISR 1000\.00 and VAT 1066\.67, but the CFDI declares ISR 1100\.00/);
    // Fees with no ISR withheld wait for a substitute, whatever is given with them.
    const fees = await planOf([{ key: KEY.fees, amount: '5000.00' }, free('44121600')], { regime: '612' });
    expect(fees.clasificacion.reason).toMatch(/^Professional fees from an individual/);
  });
});

// How much is withheld and where each amount goes are two rules. LISR art. 114 fr. I and art. 116: income «por otorgar el
// uso o goce temporal de bienes inmuebles». Neither asks the regime, so what the CFDI states on the maintenance is not
// the rent's because the issuer is of 606. Rent 10,000.00 and maintenance 1,000.00, ISR 1,000.00 and 100.00.
describe('regime 606, by_concept: each stated amount goes to the account of its concept', () => {
  const both = (rent: string | undefined, other: string | undefined): Sold[] => [
    { key: KEY.rent, amount: '10000.00', vatWithheld: '1066.67', ...(rent ? { isr: rent } : {}) },
    { key: KEY.maintenance, amount: '1000.00', vatWithheld: '106.67', ...(other ? { isr: other } : {}) },
  ];
  it.each(['606', '612'])('regime %s: 1,000.00 to 2144 and 100.00 to 2145, in either order, recorded as issued or not', async (regime) => {
    for (const method of METHODS) for (const answers of POLICIES) for (const cs of orders(both('1000.00', '100.00'))) {
      const p = await planOf(cs, { regime, method }, answers);
      expect(planContabilizable(p)).toMatchObject({ ok: true });
      expect(isrOf(p)).toEqual([['2144', '1000.00'], ['2145', '100.00']]);
    }
  });

  it('606 is still withheld on whole: 900.00 and 100.00 are held against 1,100.00, and recorded as issued they stand', async () => {
    const held = await planOf(both('900.00', '100.00'), { regime: '606' });
    expect(held.clasificacion.reason).toMatch(/ISR 1100\.00 and VAT 1173\.33, but the CFDI declares ISR 1000\.00/);
    const issued = await planOf(both('900.00', '100.00'), { regime: '606' }, POLICIES[1]);
    expect(planContabilizable(issued)).toMatchObject({ ok: true });
    expect(isrOf(issued)).toEqual([['2144', '900.00'], ['2145', '100.00']]);
  });

  it('stated on one concept alone, it is the lessor\'s withholding and is not parted, as before', async () => {
    for (const cs of [both('1100.00', undefined), both(undefined, '1100.00')]) {
      for (const answers of POLICIES) expect(isrOf(await planOf(cs, { regime: '606' }, answers))).toEqual([['2144', '1100.00']]);
    }
    for (const answers of POLICIES) expect(isrOf(await planOf([both(undefined, '100.00')[1]], { regime: '606' }, answers))).toEqual([['2144', '100.00']]);
  });
});

// Lodging 1,000.004 and catering 500.004 given away: SubTotal 1,500.01, Descuento 500.00, 1,000.01 between them. The
// cent is of the lodging, the only thing billed. Read as «the header less the lodging», it was the catering's: 0.01 to 6900.
describe('the cent the header rounds is not of a meal given away', () => {
  it.each(METHODS)('%s: 1,000.01 on the lodging with any of the three answers, and nothing on 6900', async (method) => {
    const cs: Sold[] = [{ key: KEY.lodging, amount: '1000.004', vat: '160.00' }, free(KEY.catering, '500.004')];
    for (const sold of orders(cs)) for (const answer of ['gasto', 'no_deducible', 'split_85']) {
      const answers = { food_service_kind: answer };
      const p = await planOf(sold, { rfc: 'HOT010101AB1', method }, answers);
      expect(planContabilizable(p), answer).toMatchObject({ ok: true });
      expect(debits(p), answer).toEqual({ [`coded-${KEY.lodging}`]: '1000.01', '1135': '160.00' });
      expect(credits(p), answer).toEqual({ '2110': '1160.01' });
      expect(unfollowed(p, answers), answer).toBeNull();
    }
    const restaurant = await planOf([cs[0], free(KEY.meal, '500.004')], { rfc: 'HOT010101AB1', method }, { consumo_restaurante: 'no_deducible' });
    expect(debits(restaurant)).toEqual({ [`coded-${KEY.lodging}`]: '1000.01', '1135': '160.00' });
  });

  it('what a discount leaves of under half a cent is nothing either: 0.004 of a rent, and 0.004 of a banquet', async () => {
    const paid: Sold = { key: KEY.maintenance, amount: '1000.00', isr: '100.00', vatWithheld: '106.67' };
    for (const cs of orders([paid, { key: KEY.rent, amount: '10000.004', discount: '10000.00', exempt: true }])) {
      for (const answers of POLICIES) {
        const p = await planOf(cs, { regime: '612' }, answers);
        expect(planContabilizable(p)).toMatchObject({ ok: true });
        expect(isrOf(p)).toEqual([['2145', '100.00']]);
      }
    }
    for (const cs of orders([{ key: KEY.lodging, amount: '1000.004', vat: '160.00' }, { key: KEY.catering, amount: '500.004', discount: '500.00', exempt: true }])) {
      for (const answer of ['gasto', 'no_deducible', 'split_85']) {
        const answers = { food_service_kind: answer };
        const p = await planOf(cs, { rfc: 'HOT010101AB1' }, answers);
        expect(planContabilizable(p), answer).toMatchObject({ ok: true });
        expect(debits(p)['6900'], answer).toBeUndefined();
        expect(unfollowed(p, answers), answer).toBeNull();
      }
    }
  });

  it('on the generic key 01010101 too, beside a service on that same key', async () => {
    const service: Sold = { key: '01010101', amount: '1000.004', vat: '160.00' };
    for (const cs of orders([service, free('01010101', '500.004', 'Consumo de alimentos')])) {
      for (const answer of ['gasto', 'no_deducible', 'split_85']) {
        const p = await planOf(cs, { rfc: 'HOT010101AB1' }, { food_service_kind: answer });
        expect(debits(p), answer).toEqual({ 'coded-01010101': '1000.01', '1135': '160.00' });
      }
    }
  });

  it('a meal given away whose VAT was charged takes that VAT and no cent of the lodging', async () => {
    const cs: Sold[] = [{ key: KEY.lodging, amount: '1000.004', vat: '160.00' }, { key: KEY.catering, amount: '500.004', discount: '500.004', vat: '80.00' }];
    const p = await planOf(cs, { rfc: 'HOT010101AB1' }, { food_service_kind: 'no_deducible' });
    expect(debits(p)).toEqual({ [`coded-${KEY.lodging}`]: '1000.01', '1135': '160.00', '6900': '80.00' });
  });
});

// The rules that read a key or a word of any concept, each beside a lodging of 1,000.00 + 160.00.
describe('no other rule reads what is given away', () => {
  const ROOM: Sold = { key: KEY.lodging, amount: '1000.00' };
  const ALONE = { [`coded-${KEY.lodging}`]: '1000.00', '1135': '160.00' };
  const hotel = (cs: Sold[], answers: Record<string, string> = {}, o: Issue = {}, extra: Record<string, unknown> = {}) => planOf(cs, { rfc: 'HOT010101AB1', ...o }, answers, extra);

  it.each([
    ['a drink of a bar (90101502)', free('90101502', '200.00')],
    ['an advance (84111506)', free('84111506', '200.00')],
    ['the word advance', free('80141600', '200.00', 'Anticipo de cortesía')],
    ['a computer, a key of fixed assets (43211500)', free('43211500', '9000.00')],
    ['a list price that passes the capitalization threshold', free('80141600', '30000.00')],
    ['a yearly policy, by its words', free('84131500', '9000.00', 'Seguro anual')],
    ['fuel, paid in cash', free('15101514', '100.00')],
  ])('%s: the entry is the lodging\'s and nothing is asked', async (_what, given) => {
    for (const o of [{ method: 'PPD' }, { method: 'PUE', form: '01' }] as Issue[]) {
      for (const cs of orders([ROOM, given])) {
        const p = await hotel(cs, {}, o);
        expect(p.clasificacion.decisions.map((d) => d.id)).toEqual([]);
        expect(planContabilizable(p)).toMatchObject({ ok: true });
        expect(debits(p)).toEqual(ALONE);
      }
    }
  });

  it('merchandise beside catering given away stays on the cost of sales, whatever the answer', async () => {
    const goods: Sold = { key: '10121800', amount: '1000.00' };
    const extra = { merchandiseVendor: true, thresholds: { ...DEFAULT_THRESHOLDS, inventoryPolicy: 'periodico' } };
    for (const answer of ['gasto', 'no_deducible', 'split_85']) {
      const p = await hotel([goods, free(KEY.catering, '500.00')], { food_service_kind: answer }, {}, extra);
      expect(p.clasificacion.lines.map((l) => [l.role, l.debit]), answer).toContainEqual(['costo_ventas', 1000]);
      expect(unfollowed(p, { food_service_kind: answer }), answer).toBeNull();
    }
  });

  it('a restaurant bill with a lodging given away is all of it a meal: refused, it stays on 6900 when it is answered an expense', async () => {
    const p = await hotel([{ key: KEY.meal, amount: '20000.00' }, free(KEY.lodging, '500.00')], { consumo_restaurante: 'no_deducible', gasto_vs_activo: 'gasto' });
    expect(debits(p)).toEqual({ '6900': '23200.00' });
  });

  it('the account a line with nothing to post is coded to, or is missing, changes no entry', async () => {
    const cs: Sold[] = [{ key: '43211500', amount: '30000.00' }, free('43211600', '500.00')];
    const asset = await planOf(cs, { rfc: 'HOT010101AB1' }, { gasto_vs_activo: 'activo_fijo' }, {
      renglones: [{ line_number: 1, descripcion: 'Computer', importe: 30000, account_id: '1210' }, { line_number: 2, descripcion: 'Cable', importe: 500, discount: 500, account_id: '6200' }],
    });
    expect(unfollowed(asset, { gasto_vs_activo: 'activo_fijo' })).toBeNull();
    const uncoded = await planOf([ROOM, free('80141600')], { rfc: 'HOT010101AB1' }, {}, {
      renglones: [{ line_number: 1, descripcion: 'Room', importe: 1000, account_id: 'coded-room' }, { line_number: 2, descripcion: 'Gift', importe: 10000, discount: 10000 }],
    });
    expect(debits(uncoded)).toEqual({ 'coded-room': '1000.00', '1135': '160.00' });
  });

  it('freight withholds 4 % of what it bills: 40.00, not the 20.00 that a gift at its list price left', async () => {
    const haul: Sold = { key: '78101802', amount: '1000.00', vatWithheld: '40.00' };
    const p = await planOf([haul, free('78101802', '500.00')], { rfc: 'TRA010101AB1' });
    expect(planContabilizable(p)).toMatchObject({ ok: true });
    expect(credits(p)).toMatchObject({ '2142': '40.00' });
  });

  it('a sale: the residual of the header is revenue of the last line that sells something', async () => {
    const cs: Sold[] = [{ key: KEY.lodging, amount: '1000.004', vat: '160.00' }, free(KEY.maintenance, '500.004')];
    const p = await planOf(cs, { rfc: 'CLI010101AB1', issued: true }, {}, { revenueLines: {} });
    expect(Object.keys(credits(p)).filter((a) => a.startsWith('free'))).toEqual([]);
    expect(credits(p)[`coded-${KEY.lodging}`]).toBe('1000.01');
  });

  it('a CFDI that bills nothing is read whole, and a thousand calls of 0.004 are 4.00', async () => {
    const calls = await hotel(Array.from({ length: 1000 }, () => ({ key: '83111600', amount: '0.004', vat: '0.00064' })));
    expect(debits(calls)[`coded-83111600`]).toBe('4.00');
    expect((await hotel([free('84111506', '200.00')])).clasificacion.case?.id).toBe('ingreso_recibido_anticipo');
  });
});

// ============================================================
// The table. A CFDI of what is billed, and the same one with one or two concepts given away: the same accounts and the
// same amounts, whatever the kind, the order, the regime, the method, the discount of the rest and the firm's answer.
// ============================================================
const ISR_RATE: Record<string, string> = { '606': '0.10', '612': '0.10', '626': '0.0125' };
const NET: Record<keyof typeof KEY, string> = { rent: '10000', maintenance: '1000', fees: '5000', meal: '500', catering: '300', lodging: '1000' };
type Kind = keyof typeof KEY;
const BILLED: Kind[][] = [
  ['maintenance'], ['rent'], ['fees'], ['lodging'], ['meal'], ['rent', 'maintenance'], ['rent', 'fees'], ['lodging', 'meal'], ['lodging', 'catering'], ['meal', 'catering'],
];
const GIVEN: Kind[][] = [
  ['rent'], ['fees'], ['maintenance'], ['meal'], ['lodging'], ['catering'], ['rent', 'rent'], ['rent', 'meal'], ['fees', 'maintenance'], ['lodging', 'catering'], ['meal', 'meal'],
];

/** A concept that bills its net, before a discount of its own of 100.00 when `discounted`, with the withholdings of an individual. */
function sold(kind: Kind, regime: string, fine: boolean, discounted: boolean): Sold {
  const due = new Decimal(NET[kind]);
  const withheld = regime === '626' || kind === 'rent' || kind === 'maintenance' || kind === 'fees';
  const vat = due.times('0.16');
  return {
    key: KEY[kind], amount: due.plus(discounted ? 100 : 0).plus(fine ? '0.004' : 0).toString(), vat: vat.toFixed(2), ...(discounted ? { discount: '100' } : {}),
    ...(withheld ? { isr: due.times(ISR_RATE[regime]).toFixed(2) } : {}),
    ...(withheld && (regime !== '626' || kind === 'rent' || kind === 'fees') ? { vatWithheld: vat.times(2).div(3).toFixed(2) } : {}),
  };
}

describe.each(['606', '612', '626'])('a concept given away changes no account and no amount, regime %s', (regime) => {
  it.each(METHODS)('%s: every kind billed beside every kind given away', async (method) => {
    const plans = new Map<string, Plan>();
    let compared = 0;
    let ready = 0;
    for (const kinds of BILLED) for (const fine of [false, true]) for (const discounted of [false, true]) {
      const billed = kinds.map((k) => sold(k, regime, fine, discounted));
      for (const policy of POLICIES) for (const food of ['split_85', 'no_deducible', 'gasto']) {
        const answers: Record<string, string> = { ...policy, food_service_kind: food, consumo_restaurante: food === 'gasto' ? 'split_85' : food };
        for (const given of GIVEN) {
          // The answers are three only where food is billed or given away.
          if (food !== 'split_85' && ![...kinds, ...given].some((k) => k === 'meal' || k === 'catering')) continue;
          const gifts = given.map((k, i) => free(KEY[k], fine ? `${1500 + i}.004` : `${1500 + i}.00`));
          for (const [cs, rest] of [[[...billed, ...gifts], billed], [[...gifts, ...[...billed].reverse()], [...billed].reverse()]]) {
            const key = JSON.stringify([rest, answers]);
            const alone = plans.get(key) ?? await planOf(rest, { regime, method }, answers);
            plans.set(key, alone);
            const name = `${kinds.join('+')} with ${given.join('+')} given, fine=${fine} discounted=${discounted} ${JSON.stringify(answers)} ${cs[0].key} first`;
            const p = await planOf(cs, { regime, method }, answers);
            compared += 1;
            expect(p.clasificacion.verdict, `${name}: ${p.clasificacion.reason}`).toBe(alone.clasificacion.verdict);
            expect(p.clasificacion.reason.split('. The law')[0], name).toBe(alone.clasificacion.reason.split('. The law')[0]);
            const cent = header(cs).net.minus(header(billed).net);
            expect(cent.abs().toNumber(), name).toBeLessThanOrEqual(0.01);
            // The withholdings and the VAT are the billed concepts', to the cent, on the same accounts.
            for (const account of ['2144', '2145', '2142', '1135']) {
              expect(credits(p)[account] ?? debits(p)[account], `${name} ${account}`).toBe(credits(alone)[account] ?? debits(alone)[account]);
            }
            // The rest is equal too; only the cent the header itself gains or loses moves, on what is billed.
            const [now, before] = [debits(p), debits(alone)];
            expect(Object.keys(now).filter((a) => a.startsWith('free')), name).toEqual([]);
            expect(Object.keys(now).sort(), name).toEqual(Object.keys(before).sort());
            for (const account of Object.keys(now)) {
              const moved = new Decimal(now[account]).minus(before[account]);
              expect(moved.abs().lessThanOrEqualTo(cent.abs()), `${name} ${account}: ${before[account]} to ${now[account]}`).toBe(true);
            }
            if (!kinds.some((k) => k === 'meal' || k === 'catering')) expect(now['6900'], name).toBeUndefined();
            for (const l of p.lineas) expect(new Decimal(l.debit_amount ?? l.credit_amount ?? 0).greaterThan(0), `${name} ${l.account_id}`).toBe(true);
            // The door judges the answer of a question that was asked: only catering raises it.
            if ([...kinds, ...given].includes('catering')) expect(unfollowed(p, { food_service_kind: food }), name).toBeNull();
            if (p.clasificacion.verdict !== 'ready') continue;
            ready += 1;
            expect(planContabilizable(p), name).toMatchObject({ ok: true });
            const h = header(cs);
            const posted = Object.values(now).reduce((s, a) => s.plus(a), new Decimal(0));
            expect(posted.toFixed(2), name).toBe(h.net.plus(sum(cs, vatOf)).toFixed(2));
            expect(credits(p)['2110'], name).toBe(h.total.toFixed(2));
            const isr = isrOf(p).reduce((s, [, a]) => s.plus(a), new Decimal(0));
            expect(isr.toFixed(2), name).toBe(sum(cs, (c) => c.isr ?? 0).toFixed(2));
          }
        }
      }
    }
    // So that a table that compares nothing, or holds everything, is not green.
    expect(compared).toBeGreaterThan(3000);
    expect(ready).toBeGreaterThan(compared / 2);
  }, 300_000);
});
