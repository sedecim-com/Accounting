import { describe, it, expect, vi } from 'vitest';
import Decimal from 'decimal.js';

const RATES: Record<string, string> = { 'income_tax.restaurant_deductible_rate': '0.0850', 'income_tax.cash_payment_deduction_limit': '2000' };
const ROLES: Array<[string, string]> = [
  ['gasto', '6100'], ['gasto_no_deducible', '6900'], ['costo_ventas', '5100'], ['activo_fijo', '1210'], ['inventario', '1140'],
  ['cxp', '2110'], ['iva_acreditable', '1130'], ['iva_pendiente_acreditar', '1135'], ['ingreso', '4100'], ['cxc', '1105'],
  ['iva_trasladado', '2130'], ['iva_trasladado_no_cobrado', '2131'],
];
vi.mock('../../src/database/connection.js', () => ({
  query: (sql: string, params: unknown[]) => {
    if (/FROM account_roles/.test(sql)) return Promise.resolve({ rows: ROLES.map(([role, code]) => ({ role, code, name: code, qualifier: null })) });
    if (/FROM accounts WHERE entity_id/.test(sql)) return Promise.resolve({ rows: (params[1] as string[]).map((code) => ({ id: code, code })) });
    // Every line is coded to an expense account of its own, `coded-<key>`.
    if (/account_type = 'expense'/.test(sql)) return Promise.resolve({ rows: (params[1] as string[]).filter((id) => id.startsWith('coded-')).map((id) => ({ id })) });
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
// MNE-001-1435 · AN ANSWER ABOUT ONE CONCEPT NEVER CHANGES ANOTHER.
//
// A CFDI of A and B posts what A posts alone plus what B posts alone: on the same accounts, with the same VAT credited,
// whatever each one's questions are answered, in either order. Before, an answer about a banquet took the merchandise
// beside it from 5100 to 6100, an asset took the meal beside it, and a bar or a fuel took everything to 6900.
//
// c_ClaveProdServ: 10121800 merchandise, 90111800 lodging, 90101501 restaurant, 90101600 catering, 90101502 bar,
// 43211500 computer, 15101514 fuel, 01010101 the generic key. Share of a meal 0.085 (LISR art. 28 fr. XX).
// ============================================================
interface Sold { key: string; amount: string; discount?: string; text?: string; exempt?: true }
interface Issue { method?: 'PPD' | 'PUE'; form?: string; merchandise?: boolean; inventory?: string; issued?: true; policy?: string }

const net = (c: Sold) => new Decimal(c.amount).minus(c.discount ?? 0);
const vatOf = (c: Sold) => (c.exempt ? new Decimal(0) : net(c).times('0.16').toDecimalPlaces(6));
const sum = (cs: Sold[], of: (c: Sold) => Decimal.Value) => cs.reduce((s, c) => s.plus(of(c)), new Decimal(0));

function xml(cs: Sold[], o: Issue): string {
  const subtotal = sum(cs, (c) => c.amount).toDecimalPlaces(2);
  const discount = sum(cs, (c) => c.discount ?? 0).toDecimalPlaces(2);
  const vat = sum(cs, vatOf).toDecimalPlaces(2);
  const [issuer, receiver] = o.issued ? ['EMP010101AB1', 'PRO010101AB1'] : ['PRO010101AB1', 'EMP010101AB1'];
  return `<?xml version="1.0" encoding="UTF-8"?><cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Serie="C" Folio="1" Fecha="2026-08-20T10:00:00" ${o.method === 'PUE' ? `FormaPago="${o.form ?? '04'}" MetodoPago="PUE"` : 'FormaPago="99" MetodoPago="PPD"'} TipoDeComprobante="I" Moneda="MXN" SubTotal="${subtotal.toFixed(2)}" ${discount.isZero() ? '' : `Descuento="${discount.toFixed(2)}" `}Total="${subtotal.minus(discount).plus(vat).toFixed(2)}" LugarExpedicion="06600">
<cfdi:Emisor Rfc="${issuer}" Nombre="Emisor" RegimenFiscal="601"/><cfdi:Receptor Rfc="${receiver}" Nombre="Demo" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
<cfdi:Conceptos>${cs.map((c) => `<cfdi:Concepto ClaveProdServ="${c.key}" ClaveUnidad="E48" Descripcion="${c.text ?? 'Servicio'}" Cantidad="1" ValorUnitario="${c.amount}" Importe="${c.amount}" ${c.discount ? `Descuento="${c.discount}" ` : ''}ObjetoImp="${c.exempt ? '01' : '02'}">${vatOf(c).isZero() ? '' : `<cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="${net(c).toString()}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${vatOf(c).toString()}"/></cfdi:Traslados></cfdi:Impuestos>`}</cfdi:Concepto>`).join('')}</cfdi:Conceptos>
<cfdi:Impuestos TotalImpuestosTrasladados="${vat.toFixed(2)}"/><cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="14350000-1435-4435-8435-143500001435" FechaTimbrado="2026-08-20T10:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/></cfdi:Complemento></cfdi:Comprobante>`;
}

type Answers = Record<string, string>;
const planOf = (cs: Sold[], o: Issue, answers: Answers = {}, extra: Record<string, unknown> = {}) =>
  planearAsiento({
    entityId: 'e1', entityRfc: 'EMP010101AB1', xml: acceptedCfdi(xml(cs, o)), referencia: 'BILL', answers,
    renglones: cs.map((c, i) => ({
      line_number: i + 1, descripcion: `Concept ${i + 1}`, importe: Number(c.amount), vat: vatOf(c).toNumber(), account_id: `coded-${c.key}`,
      ...(c.discount ? { discount: Number(c.discount) } : {}),
    })),
    vendorExists: true, periodOpen: true, satStatus: 'vigente', merchandiseVendor: o.merchandise === true,
    thresholds: { ...DEFAULT_THRESHOLDS, inventoryPolicy: o.inventory ?? 'periodico', capitalizedNotDeductible: o.policy }, ...extra,
  });
type Plan = Awaited<ReturnType<typeof planOf>>;
const side = (p: Plan, of: 'debit_amount' | 'credit_amount') => {
  const by: Record<string, string> = {};
  for (const l of p.lineas) if (l[of] !== null) by[l.account_id] = new Decimal(by[l.account_id] ?? 0).plus(l[of] as string).toFixed(2);
  return by;
};
const debits = (p: Plan) => side(p, 'debit_amount');
const unfollowed = (p: Plan, answers: Answers, policy?: string) => answerWithoutEntry(answers, {
  lineRoles: new Set(p.clasificacion.lines.map((l) => l.role)), openedOffRoleAccount: p.openedOffRoleAccount ?? {},
  answeredOnNothing: p.clasificacion.answeredOnNothing, capitalizedNotDeductible: policy,
});
const orders = (cs: Sold[]): Sold[][] => [cs, [...cs].reverse()];
const METHODS = ['PPD', 'PUE'] as const;
const FOOD = ['gasto', 'no_deducible', 'split_85'];

const GOODS: Sold = { key: '10121800', amount: '1000.00', text: 'Alimento para aves' };
const ROOM: Sold = { key: '90111800', amount: '700.00' };
const MEAL: Sold = { key: '90101501', amount: '400.00' };
const BANQUET: Sold = { key: '90101600', amount: '500.00' };
const BAR: Sold = { key: '90101502', amount: '300.00' };
const COMPUTER: Sold = { key: '43211500', amount: '30000.00' };
const FUEL: Sold = { key: '15101514', amount: '200.00' };
const NAMED: Sold = { key: '01010101', amount: '250.00', text: 'Consumo de alimentos' };

describe.each(METHODS)('merchandise beside catering on periodic books, %s', (method) => {
  const o: Issue = { method, merchandise: true };
  // By hand: 1,000.00 at cost of sales and its 160.00 credited, whatever is said of the 500.00 + 80.00.
  it.each([
    ['gasto', { '5100': '1500.00', '1135': '240.00' }],
    ['no_deducible', { '5100': '1000.00', '1135': '160.00', '6900': '580.00' }],
    ['split_85', { '5100': '1000.00', 'coded-90101600': '42.50', '1135': '166.80', '6900': '530.70' }],
  ])('%s: the merchandise stays on 5100, in the entry and on its bill line, in either order', async (answer, expected) => {
    for (const cs of orders([GOODS, BANQUET])) {
      const p = await planOf(cs, o, { food_service_kind: answer });
      expect(planContabilizable(p)).toMatchObject({ ok: true });
      expect(debits(p)).toEqual(expected);
      expect(unfollowed(p, { food_service_kind: answer })).toBeNull();
      const goods = cs.indexOf(GOODS) + 1;
      expect(p.movedToRoleAccount).toContainEqual({ line_number: goods, account_id: '5100' });
      // The banquet's bill line says where the banquet went: cost of sales, all of it on 6900, or the account it was coded to.
      const banquet = p.movedToRoleAccount?.filter((m) => m.line_number !== goods).map((m) => m.account_id);
      expect(banquet).toEqual({ gasto: ['5100'], no_deducible: ['6900'], split_85: [] }[answer]);
    }
  });

  it('a restaurant meal cut by the panel leaves it there too, and an answer on the payment form does not move it', async () => {
    for (const cs of orders([GOODS, MEAL])) {
      expect(debits(await planOf(cs, o))).toEqual({ '5100': '1000.00', 'coded-90101501': '34.00', '1135': '165.44', '6900': '424.56' });
    }
    if (method === 'PPD') return;
    const p = await planOf([{ ...GOODS, amount: '3000.00' }], { ...o, form: '01' }, { efectivo_no_deducible: 'gasto' });
    expect(debits(p)).toEqual({ '5100': '3000.00', '1135': '480.00' });
  });
});

// ============================================================
// The table: every two and three of these kinds, each under every answer of its own question.
// ============================================================
interface Kind { sold: Sold; question?: string; answers: string[] }
const KINDS: Record<string, Kind> = {
  goods: { sold: GOODS, answers: [''] },
  // Under the cash limit of 2,000.00 with what stands beside it, so the CFDI asks nothing about its payment form.
  fewGoods: { sold: { ...GOODS, amount: '600.00' }, answers: [''] },
  room: { sold: ROOM, answers: [''] },
  exempt: { sold: { key: '91111500', amount: '90.00', exempt: true }, answers: [''] },
  meal: { sold: MEAL, question: 'consumo_restaurante', answers: FOOD },
  banquet: { sold: BANQUET, question: 'food_service_kind', answers: FOOD },
  named: { sold: NAMED, question: 'food_service_kind', answers: FOOD },
  bar: { sold: BAR, answers: [''] },
  computer: { sold: COMPUTER, question: 'gasto_vs_activo', answers: ['activo_fijo', 'gasto'] },
  fuel: { sold: FUEL, question: 'combustible_efectivo', answers: ['no_deducible', 'gasto', 'not_vehicle_fuel'] },
};
interface Context extends Issue { name: string; kinds: string[] }
const POLICY = 'vat_to_non_deductible_expense';
const CONTEXTS: Context[] = [
  ...METHODS.flatMap((method) => (['periodico', 'directo'] as const).map((inventory): Context => ({
    name: `${method}, a vendor of merchandise, ${inventory}`, method, inventory, merchandise: true, policy: POLICY,
    kinds: ['goods', 'meal', 'banquet', 'named', 'bar', 'computer'],
  }))),
  ...METHODS.map((method): Context => ({ name: `${method}, any other vendor`, method, policy: POLICY, kinds: ['room', 'exempt', 'meal', 'banquet', 'named', 'bar'] })),
  // Outside a vendor of merchandise the asset is asked of the disbursement: what has a rule of its own beside it is not the asset's.
  ...METHODS.map((method): Context => ({ name: `${method}, an asset beside food`, method, policy: POLICY, kinds: ['computer', 'meal', 'banquet', 'named', 'bar'] })),
  { name: 'PUE in cash', method: 'PUE', form: '01', policy: POLICY, kinds: ['fuel', 'room', 'meal', 'banquet', 'bar'] },
  { name: 'PUE in cash, a vendor of merchandise', method: 'PUE', form: '01', merchandise: true, policy: POLICY, kinds: ['fuel', 'fewGoods', 'meal', 'banquet'] },
];
const answersOf = (kinds: string[]): Answers[] => kinds.reduce<Answers[]>((all, k) => {
  const { question, answers } = KINDS[k];
  // One question asks of the banquet and of the meal the generic key names: it has one answer.
  return all.flatMap((before) => (question === undefined || before[question] !== undefined ? [before] : answers.map((a) => ({ ...before, [question]: a }))));
}, [{}]);
const groupsOf = (kinds: string[]): string[][] => kinds.flatMap((a, i) => kinds.slice(i + 1).flatMap((b, j) => [[a, b], ...kinds.slice(i + j + 2).map((c) => [a, b, c])]));

describe('a CFDI of several concepts posts what each one posts alone', () => {
  it.each(CONTEXTS.map((c) => [c.name, c] as const))('%s', async (_name, o) => {
    let compared = 0;
    for (const fraction of ['', '0.004', '0.0137']) for (const kinds of groupsOf(o.kinds)) for (const answers of answersOf(kinds)) {
      const sold = kinds.map((k) => ({ ...KINDS[k].sold, amount: new Decimal(KINDS[k].sold.amount).plus(fraction || 0).toString() }));
      const expected: Record<string, Decimal> = {};
      for (const [i, k] of kinds.entries()) {
        const { question } = KINDS[k];
        const own = question ? { [question]: answers[question] } : {};
        for (const [account, amount] of Object.entries(debits(await planOf([sold[i]], o, own)))) {
          expected[account] = (expected[account] ?? new Decimal(0)).plus(amount);
        }
      }
      for (const cs of orders(sold)) {
        compared += 1;
        const name = `${cs.map((c) => `${c.key} ${c.amount}`).join(' + ')} ${JSON.stringify(answers)}`;
        const p = await planOf(cs, o, answers);
        expect(planContabilizable(p), `${name}: ${p.clasificacion.reason}`).toMatchObject({ ok: true });
        const waits = unfollowed(p, answers, o.policy);
        // «Deductible» of one and «non-deductible» of the other are still judged as two answers about one CFDI: it waits.
        const { combustible_efectivo: fuel, food_service_kind: food } = answers;
        if (fuel && food && fuel !== 'not_vehicle_fuel' && (fuel === 'no_deducible') !== (food === 'no_deducible')) {
          expect(waits, name).toMatchObject({ why: 'combination' });
          continue;
        }
        expect(waits, name).toBeNull();
        const posted = debits(p);
        for (const account of new Set([...Object.keys(posted), ...Object.keys(expected)])) {
          const off = new Decimal(posted[account] ?? 0).minus(expected[account] ?? 0).abs().toNumber();
          // To the cent when the concepts state cents, but for each share cut apart; a cent a concept when they state fractions.
          expect(off, `${name} ${account}: ${posted[account]} for ${expected[account]?.toFixed(2)}`).toBeLessThanOrEqual(fraction === '' ? 0.01 : 0.01 * kinds.length);
        }
        for (const l of p.lineas) expect(new Decimal(l.debit_amount ?? l.credit_amount ?? 0).greaterThan(0), name).toBe(true);
      }
    }
    expect(compared).toBeGreaterThan(100);
  }, 300_000);
});

// An exempt concept of 100.00 beside meals of 0.02, whose VAT is 0.0032 each and 0.01 together. No concept gives a credit,
// so there is none: 0.04 + 0.01 on 6900. Each part read as nothing at the cent, the 0.01 was left on 1135.
describe.each(METHODS)('the cents of VAT are of the concepts that generated them, %s', (method) => {
  const EXEMPT: Sold = { key: '91111500', amount: '100.00', exempt: true };
  const refused = { consumo_restaurante: 'no_deducible', food_service_kind: 'no_deducible' };
  const cent = (key: string, amount = '0.02'): Sold => ({ key, amount });
  it.each([
    ['a restaurant and a catering', [cent(MEAL.key), cent(BANQUET.key)]],
    ['two restaurants', [cent(MEAL.key), cent(MEAL.key)]],
    ['two caterings', [cent(BANQUET.key), cent('90101601')]],
  ])('%s of 0.02 beside 100.00 exempt: 0.05 on 6900 and nothing on 1135', async (_name, food) => {
    for (const cs of [[EXEMPT, ...food], [...food, EXEMPT], [food[1], EXEMPT, food[0]]]) {
      const p = await planOf(cs, { method }, refused);
      expect(planContabilizable(p)).toMatchObject({ ok: true });
      expect(debits(p)).toEqual({ 'coded-91111500': '100.00', '6900': '0.05' });
    }
  });

  it('a positive fraction is not a gift: 0.004 of each of the two is the 0.01 of the header, and not of the exempt concept', async () => {
    for (const cs of orders([EXEMPT, cent(MEAL.key, '0.004'), cent(BANQUET.key, '0.004')])) {
      expect(debits(await planOf(cs, { method }, refused))).toEqual({ 'coded-91111500': '100.00', '6900': '0.01' });
    }
    // Given away, the two have nothing, and the fraction is of what is billed.
    const gift = (key: string): Sold => ({ key, amount: '500.00', discount: '500.00' });
    for (const cs of orders([{ ...EXEMPT, amount: '100.006' }, gift(MEAL.key), gift(BANQUET.key)])) {
      expect(debits(await planOf(cs, { method }, refused))).toEqual({ 'coded-91111500': '100.01' });
    }
  });

  it('in 1,500 CFDIs of concepts of up to 0.09, none credits VAT that no concept gives a credit for', async () => {
    let seed = 1859;
    const next = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
    const KEYS = [MEAL.key, BANQUET.key, '90101601', BAR.key, ROOM.key, NAMED.key];
    for (let run = 0; run < 1500; run++) {
      const small = Array.from({ length: 2 + next(4) }, (): Sold => {
        const key = KEYS[next(KEYS.length)];
        return { key, amount: new Decimal(1 + next(900)).div(10000).toString(), ...(key === NAMED.key ? { text: NAMED.text } : {}), ...(key === ROOM.key || next(4) === 0 ? { exempt: true as const } : {}) };
      });
      const answers = { consumo_restaurante: 'no_deducible', food_service_kind: next(2) ? 'no_deducible' : 'split_85' };
      const cs = next(2) ? [EXEMPT, ...small] : [...small, EXEMPT];
      const p = await planOf(cs, { method }, answers);
      const name = `run ${run} ${JSON.stringify(answers)} ${JSON.stringify(cs)}`;
      expect(planContabilizable(p), name).toMatchObject({ ok: true });
      for (const l of p.lineas) expect(new Decimal(l.debit_amount ?? l.credit_amount ?? 0).greaterThan(0), name).toBe(true);
      const kept = answers.food_service_kind === 'split_85' ? sum(cs.filter((c) => c.key !== MEAL.key && c.key !== BAR.key), vatOf).times('0.085') : new Decimal(0);
      const credited = new Decimal(debits(p)['1135'] ?? 0);
      if (kept.isZero()) expect(credited.toFixed(2), name).toBe('0.00');
      else expect(credited.minus(kept).toNumber(), name).toBeLessThanOrEqual(0.005 + 0.01 * 0.085);
    }
  }, 120_000);
});

// A computer of 30,000.00 and a banquet: answered an asset and non-deductible. Two answers about one purchase have no entry
// under `hold`; a banquet given away is no part of the purchase, and its answer contradicts nothing.
describe.each(METHODS)('an answer that falls on no amount is out before the answers are judged together, %s', (method) => {
  const GIFT: Sold = { ...BANQUET, discount: '500.00' };
  it('given away: posted under «hold», whatever is answered of it, in either order', async () => {
    for (const cs of orders([COMPUTER, GIFT])) for (const food of FOOD) for (const merchandise of [false, true]) {
      const answers = { gasto_vs_activo: 'activo_fijo', food_service_kind: food };
      const p = await planOf(cs, { method, merchandise, policy: 'hold' }, answers);
      expect(planContabilizable(p), food).toMatchObject({ ok: true });
      expect(debits(p), food).toEqual({ '1210': '30000.00', '1135': '4800.00' });
      expect(unfollowed(p, answers, 'hold'), food).toBeNull();
    }
  });

  it('billed: still held under «hold», naming both answers and the key; and with the key answered, each on its own', async () => {
    const answers = { gasto_vs_activo: 'activo_fijo', food_service_kind: 'no_deducible' };
    for (const cs of orders([COMPUTER, BANQUET])) {
      const held = await planOf(cs, { method, policy: 'hold' }, answers);
      expect(unfollowed(held, answers, 'hold')).toMatchObject({ why: 'combination', panelKey: 'capitalized_purchase_not_deductible' });
      // The computer is deducted by its depreciation, and its VAT is credited: the answer was about the banquet.
      const p = await planOf(cs, { method, policy: POLICY }, answers);
      expect(debits(p)).toEqual({ '1210': '30000.00', '1135': '4800.00', '6900': '580.00' });
      expect(unfollowed(p, answers, POLICY)).toBeNull();
    }
  });
});

describe('an answer about the whole CFDI still reaches all of it', () => {
  it('cash over the limit, answered non-deductible: merchandise, banquet and room to 6900 with their VAT', async () => {
    const o: Issue = { method: 'PUE', form: '01', merchandise: true };
    const answers = { efectivo_no_deducible: 'no_deducible', food_service_kind: 'no_deducible' };
    const p = await planOf([{ ...GOODS, amount: '3000.00' }, BANQUET], o, answers);
    expect(debits(p)).toEqual({ '6900': '4060.00' });
    expect(unfollowed(p, answers)).toBeNull();
  });

  it('an asset bought in cash beside merchandise keeps its price, and no VAT of the CFDI is credited', async () => {
    const answers = { gasto_vs_activo: 'activo_fijo', efectivo_no_deducible: 'no_deducible' };
    const p = await planOf([GOODS, COMPUTER], { method: 'PUE', form: '01', merchandise: true, policy: POLICY }, answers);
    expect(debits(p)).toEqual({ '1210': '30000.00', '6900': '5960.00' });
    expect(unfollowed(p, answers, POLICY)).toBeNull();
  });
});

// Sales of 100.004 and 0.005, and 500.005 given away: SubTotal 600.01, Descuento 500.01, revenue 100.00. The nets are 0.009
// over it, and the second has 0.005 to give: it was credited -0.004.
describe('the residual of a sale leaves no line below zero', () => {
  it('it is of the last line that has it: 99.995 and 0.005', async () => {
    const cs: Sold[] = [{ key: ROOM.key, amount: '100.004', exempt: true }, { key: ROOM.key, amount: '0.005', exempt: true }, { key: ROOM.key, amount: '500.005', discount: '500.005', exempt: true }];
    for (const sold of orders(cs)) {
      const p = await planOf(sold, { issued: true }, {}, { revenueLines: {} });
      expect(planContabilizable(p)).toMatchObject({ ok: true });
      expect(p.lineas.filter((l) => l.credit_amount !== null).map((l) => Number(l.credit_amount)).sort((a, b) => a - b)).toEqual([0.005, 99.995]);
    }
  });
});
