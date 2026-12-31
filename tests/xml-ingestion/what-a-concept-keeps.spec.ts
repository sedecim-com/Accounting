import { describe, it, expect, vi } from 'vitest';
import Decimal from 'decimal.js';

const LAW: Record<string, string> = { 'income_tax.restaurant_deductible_rate': '0.0850', 'income_tax.cash_payment_deduction_limit': '2000' };
const ROLES: Array<[string, string]> = [
  ['gasto', '6100'], ['gasto_no_deducible', '6900'], ['costo_ventas', '5100'], ['activo_fijo', '1210'], ['inventario', '1140'], ['gasto_anticipado', '1160'],
  ['cxp', '2110'], ['iva_acreditable', '1130'], ['iva_pendiente_acreditar', '1135'],
];
vi.mock('../../src/database/connection.js', () => ({
  query: (sql: string, params: unknown[]) => {
    if (/FROM account_roles/.test(sql)) return Promise.resolve({ rows: ROLES.map(([role, code]) => ({ role, code, name: code, qualifier: null })) });
    if (/FROM accounts WHERE entity_id/.test(sql)) return Promise.resolve({ rows: (params[1] as string[]).map((code) => ({ id: code, code })) });
    if (/FROM accounts a WHERE a.entity_id/.test(sql)) return Promise.resolve({ rows: [] });
    if (/FROM legal_parameters/.test(sql)) {
      return Promise.resolve({ rows: [{ value: LAW[params[1] as string], unit: 'rate', effective_from: '2014-01-01', source_url: 'https://example.test/law', source_note: null }] });
    }
    throw new Error(`Unexpected query: ${sql}`);
  },
}));

import { acceptedCfdi } from '../helpers/accepted-cfdi.js';
import { planearAsiento, planContabilizable } from '../../src/services/xml-ingestion/cfdi-posting-plan.js';
import { answeredPerDocument, answerWithoutEntry } from '../../src/services/xml-ingestion/decision-answers.js';
import { DEFAULT_THRESHOLDS, getDecision } from '../../src/services/xml-ingestion/cfdi-decisions.js';

// ============================================================
// MNE-001-1435 · WHAT A CONCEPT KEEPS IS DECIDED ON ITS EXACT AMOUNTS, AND ROUNDED ONCE.
//
// An issuer states a concept with up to six decimals and the header with two. Four things follow, and every case below is
// one of them: a line a question was asked about counts whatever another answer left beside it; what keeps nothing
// receives nothing, not even the cent of the header; a courtesy changes no question about the rest; and no result depends
// on the order of the concepts.
//
// c_ClaveProdServ: 90111800 lodging, 90101600 catering, 90101501 restaurant, 90101502 bar, 15111510 LP gas, 80141600 a
// service. The share of a meal is 0.085 (LISR art. 28 fr. XX); fuel in cash is art. 27 fr. III.
// ============================================================
interface Concept { key: string; text: string; amount: string; less?: string; exempt?: true }
type Form = '01' | '04' | 'PPD';
const FORMS: Form[] = ['01', '04', 'PPD'];
type Answers = Record<string, string>;

const sum = (cs: readonly Concept[], of: (c: Concept) => Decimal.Value) => cs.reduce((s, c) => s.plus(of(c)), new Decimal(0));
const net = (c: Concept) => new Decimal(c.amount).minus(c.less ?? 0);
const vatOf = (c: Concept) => (c.exempt ? new Decimal(0) : net(c).times('0.16').toDecimalPlaces(6));
/** SubTotal, Descuento and VAT, each at the cent on its own, as Anexo 20 has them. */
const header = (cs: readonly Concept[]) => {
  const [subtotal, less, vat] = [sum(cs, (c) => c.amount), sum(cs, (c) => c.less ?? 0), sum(cs, vatOf)].map((d) => d.toDecimalPlaces(2));
  return { subtotal, less, vat, total: subtotal.minus(less).plus(vat) };
};

function xml(cs: readonly Concept[], form: Form): string {
  const h = header(cs);
  return `<?xml version="1.0" encoding="UTF-8"?><cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Serie="C" Folio="1" Fecha="2026-08-20T10:00:00" ${form === 'PPD' ? 'FormaPago="99" MetodoPago="PPD"' : `FormaPago="${form}" MetodoPago="PUE"`} TipoDeComprobante="I" Moneda="MXN" SubTotal="${h.subtotal.toFixed(2)}" ${h.less.isZero() ? '' : `Descuento="${h.less.toFixed(2)}" `}Total="${h.total.toFixed(2)}" LugarExpedicion="06600">
<cfdi:Emisor Rfc="PRO010101AB1" Nombre="Emisor" RegimenFiscal="601"/><cfdi:Receptor Rfc="EMP010101AB1" Nombre="Demo" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
<cfdi:Conceptos>${cs.map((c) => `<cfdi:Concepto ClaveProdServ="${c.key}" ClaveUnidad="E48" Descripcion="${c.text}" Cantidad="1" ValorUnitario="${c.amount}" Importe="${c.amount}" ${c.less ? `Descuento="${c.less}" ` : ''}ObjetoImp="02"><cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="${net(c).toString()}" Impuesto="002" ${c.exempt ? 'TipoFactor="Exento"' : `TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${vatOf(c).toFixed(6)}"`}/></cfdi:Traslados></cfdi:Impuestos></cfdi:Concepto>`).join('')}</cfdi:Conceptos>
<cfdi:Impuestos TotalImpuestosTrasladados="${h.vat.toFixed(2)}"/><cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="14350000-1435-4435-8435-143500001435" FechaTimbrado="2026-08-20T10:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/></cfdi:Complemento></cfdi:Comprobante>`;
}

/** The account a concept is coded to: its own, told by what it is and never by its place. */
const coded = (c: Concept) => `coded ${c.text} ${c.amount}-${c.less ?? 0}`;
const planOf = (cs: readonly Concept[], form: Form, answers: Answers = {}, extra: Record<string, unknown> = {}) =>
  planearAsiento({
    entityId: 'e1', entityRfc: 'EMP010101AB1', xml: acceptedCfdi(xml(cs, form)), referencia: 'BILL', answers,
    renglones: cs.map((c, i) => ({
      line_number: i + 1, descripcion: c.text, importe: Number(c.amount), ...(c.less ? { discount: Number(c.less) } : {}), vat: vatOf(c).toNumber(), account_id: coded(c),
    })),
    vendorExists: true, periodOpen: true, satStatus: 'vigente', thresholds: DEFAULT_THRESHOLDS, ...extra,
  });
type Plan = Awaited<ReturnType<typeof planOf>>;
const asked = (p: Plan) => p.clasificacion.decisions.map((d) => d.id).sort();
/** What each account receives, as `account amount`, sorted: the entry with no order in it. */
const entryOf = (p: Plan) => {
  const by = new Map<string, Decimal>();
  for (const l of p.lineas) by.set(l.account_id, (by.get(l.account_id) ?? new Decimal(0)).plus(l.debit_amount ?? 0).minus(l.credit_amount ?? 0));
  return [...by].map(([account, amount]) => `${account} ${amount.toFixed(2)}`).sort();
};
const on = (p: Plan, account: string) => entryOf(p).find((l) => l.startsWith(`${account} `))?.slice(account.length + 1) ?? '0.00';
/** What the inbox asks before it posts (pre-registration-service.ts). */
const posts = (p: Plan, answers: Answers): boolean =>
  p.clasificacion.answersApart === undefined && planContabilizable(p).ok && answerWithoutEntry(Object.fromEntries(Object.entries(answers).filter(([id]) => answeredPerDocument(getDecision(id)))), {
    lineRoles: new Set(p.clasificacion.lines.map((l) => l.role)), openedOffRoleAccount: p.openedOffRoleAccount ?? {}, answeredOnNothing: p.clasificacion.answeredOnNothing,
  }) === null;
const permutations = <T,>(xs: readonly T[]): T[][] => (xs.length < 2 ? [[...xs]] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest])));
const both = (fuel: string, food: string): Answers[] => [{ combustible_efectivo: fuel, food_service_kind: food }, { food_service_kind: food, combustible_efectivo: fuel }];

const STOVE = { key: '15111510', text: 'Gas LP para restaurante' };
const KITCHEN = { key: '15111510', text: 'Gas LP cocina' };
const LODGING = { key: '90111800', text: 'Hospedaje' };
const CATERING = { key: '90101600', text: 'Banquete' };
const MEAL = { key: '90101501', text: 'Desayuno' };
const BAR = { key: '90101502', text: 'Bar' };
const SERVICE = { key: '80141600', text: 'Servicio' };

// Gas for a restaurant, 500.00 + 80.00 in cash, is asked as a fuel and as food. Beside another gas of which 0.004 is left,
// the answer about the fuel fell on that line alone, came to 0.00 and was left out: the bill was posted 42.50, 6.80 and 530.70.
describe('a line asked about counts whatever is left of the lines beside it', () => {
  const gas: Concept = { ...STOVE, amount: '500.00' };
  const LEFT: Array<[string, Concept]> = [
    ['500.004 less 500.00', { ...KITCHEN, amount: '500.004', less: '500.00' }], ['500.004 less 500.004', { ...KITCHEN, amount: '500.004', less: '500.004' }],
    ['0.004 with no discount', { ...KITCHEN, amount: '0.004' }], ['0.006, a cent of its own', { ...KITCHEN, amount: '0.006' }], ['500.00', { ...KITCHEN, amount: '500.00' }],
  ];
  it.each(LEFT)('a deductible fuel and a meal to split or to refuse, beside a gas of %s: held, naming both, in every order', async (_left, other) => {
    for (const food of ['split_85', 'no_deducible']) for (const answers of both('gasto', food)) for (const cs of permutations([gas, other])) {
      const p = await planOf(cs, '01', answers);
      expect(asked(await planOf(cs, '01')), food).toEqual(['combustible_efectivo', 'food_service_kind']);
      expect(posts(p, answers), food).toBe(false);
      if (food === 'split_85') {
        expect(p.clasificacion.verdict).toBe('needs_input');
        expect(p.clasificacion.answersApart).toBe('food_service_kind = split_85, combustible_efectivo = gasto');
      }
    }
  });

  it.each(LEFT)('not fuel for vehicles, beside a gas of %s: the split of the meal is posted', async (_left, other) => {
    for (const answers of both('not_vehicle_fuel', 'split_85')) for (const cs of permutations([gas, other])) {
      const p = await planOf(cs, '01', answers);
      expect(posts(p, answers), p.clasificacion.reason).toBe(true);
      expect(on(p, coded(gas))).toBe('42.50');
      expect(on(p, '6900')).toBe('530.70');
    }
  });

  it('a bill of one cent, a gas and a lodging of half a cent each: two answers that fall on nothing do not hold it', async () => {
    for (const lodging of ['800.005', '800.006']) for (const answers of both('no_deducible', 'no_deducible')) {
      for (const cs of permutations<Concept>([{ ...STOVE, amount: '1000.005', less: '1000.00' }, { ...LODGING, amount: lodging, less: '800.00' }])) {
        expect(posts(await planOf(cs, '01', answers), answers), lodging).toBe(true);
      }
    }
  });

  it('a refused fuel and a deductible meal are held the same way, and two that agree are posted: 580.00 on 6900', async () => {
    for (const cs of permutations([gas, LEFT[0][1]])) {
      for (const answers of [...both('no_deducible', 'gasto'), ...both('no_deducible', 'split_85')]) expect(posts(await planOf(cs, '01', answers), answers)).toBe(false);
      for (const answers of both('no_deducible', 'no_deducible')) {
        const p = await planOf(cs, '01', answers);
        expect(posts(p, answers)).toBe(true);
        expect(entryOf(p)).toEqual(['2110 -580.00', '6900 580.00']);
      }
    }
  });
});

// Lodging 1,000.004 + 160.000640 and catering 500.004 less 500.00: SubTotal 1,500.01, Descuento 500.00, so 1,000.01 between
// them. The lodging is all that is billed. The cumulative cut gave the cent to whichever concept came second.
describe('what keeps nothing receives nothing', () => {
  const room: Concept = { ...LODGING, amount: '1000.004' };
  const gift: Concept = { ...CATERING, amount: '500.004', less: '500.00' };
  it.each(FORMS)('%s: 1,000.01 on the lodging and 0.00 on the catering, whatever the answer and the order', async (form) => {
    for (const food of ['gasto', 'no_deducible', 'split_85']) for (const cs of permutations([room, gift])) {
      const answers = { food_service_kind: food };
      const p = await planOf(cs, form, answers);
      expect(posts(p, answers), `${food}: ${p.clasificacion.reason}`).toBe(true);
      expect(entryOf(p), food).toEqual([form === 'PPD' ? '1135 160.00' : on(p, '1130') === '0.00' ? '1135 160.00' : '1130 160.00', '2110 -1160.01', `${coded(room)} 1000.01`]);
      // Nor does its bill line move to an account it has no amount on.
      expect(p.movedToRoleAccount).toEqual([]);
    }
  });

  // 0.004 of each of two courtesies are 0.008 between them, and the header has the cent: it is theirs, and not of the
  // lodging, whose 1,000.004 are 1,000.00. Their answer decides it, and the bar has its own (LISR art. 28 fr. XX).
  it('two courtesies whose leftovers come to a cent between them: the cent is theirs, never of the lodging', async () => {
    const more: Concept = { ...CATERING, text: 'Bocadillos', amount: '300.004', less: '300.00' };
    const drinks = [1, 2].map((n): Concept => ({ ...BAR, text: `Bebida ${n}`, amount: '200.004', less: '200.00' }));
    const seen = new Set<string>();
    for (const cs of permutations([room, gift, more])) {
      const refused = await planOf(cs, '04', { food_service_kind: 'no_deducible' });
      expect(entryOf(refused).filter((l) => /^(6|coded)/.test(l))).toEqual(['6900 0.01', `${coded(room)} 1000.00`]);
      const kept = await planOf(cs, '04', { food_service_kind: 'gasto' });
      expect(on(kept, coded(room))).toBe('1000.00');
      expect(on(kept, '6900')).toBe('0.00');
      seen.add(entryOf(kept).join());
    }
    expect(seen.size).toBe(1);
    for (const cs of permutations([room, ...drinks])) {
      const p = await planOf(cs, '04');
      expect(asked(p)).toEqual([]);
      expect(entryOf(p).filter((l) => /^(6|coded)/.test(l))).toEqual(['6900 0.01', `${coded(room)} 1000.00`]);
    }
  });

  // An exempt service of 100.00 and eight things under a cent each, 0.032 and a VAT of 0.00512 between them: the header has
  // 0.03 and 0.01. The service charges no VAT, so none is creditable (LIVA art. 5o.) and nothing waits on 1135.
  const exempt: Concept = { ...SERVICE, amount: '100.00', exempt: true };
  const LEFTOVERS: Array<[string, string, string | undefined]> = [['500.004 less 500.00', '500.004', '500.00'], ['0.400 less 0.396', '0.400', '0.396'], ['0.004', '0.004', undefined]];
  it.each(LEFTOVERS)('eight drinks of %s beside an exempt service: 100.00 on it and 0.04 on 6900, wherever it stands', async (_each, amount, less) => {
    for (const form of ['04', 'PPD'] as Form[]) for (const at of [0, 3, 8]) {
      const drinks = Array.from({ length: 8 }, (_, n): Concept => ({ ...BAR, text: `Bebida ${n + 1}`, amount, ...(less ? { less } : {}) }));
      const p = await planOf([...drinks.slice(0, at), exempt, ...drinks.slice(at)], form);
      expect(posts(p, {}), p.clasificacion.reason).toBe(true);
      expect(entryOf(p)).toEqual(['2110 -100.04', '6900 0.04', `${coded(exempt)} 100.00`]);
    }
  });

  it.each(LEFTOVERS)('four drinks and four trays of %s, neither a cent of VAT by itself: the VAT credit is 0.00 when the food is refused', async (_each, amount, less) => {
    for (const form of ['04', 'PPD'] as Form[]) for (const turned of [false, true]) {
      const of = (kind: Pick<Concept, 'key' | 'text'>) => Array.from({ length: 4 }, (_, n): Concept => ({ ...kind, text: `${kind.text} ${n + 1}`, amount, ...(less ? { less } : {}) }));
      const cs = [exempt, ...of(BAR), ...of(CATERING)];
      const answers = { food_service_kind: 'no_deducible' };
      const p = await planOf(turned ? cs.reverse() : cs, form, answers);
      expect(posts(p, answers), p.clasificacion.reason).toBe(true);
      expect(entryOf(p)).toEqual(['2110 -100.04', '6900 0.04', `${coded(exempt)} 100.00`]);
    }
  });

  it('eight drinks discounted to the last fraction bill nothing: the service keeps its 100.00 and there is no other line', async () => {
    for (const amount of ['500.004', '500.00', '0.004']) for (const at of [0, 8]) for (const form of ['04', 'PPD'] as Form[]) {
      const drinks = Array.from({ length: 8 }, (_, n): Concept => ({ ...BAR, text: `Bebida ${n + 1}`, amount, less: amount }));
      const p = await planOf([...drinks.slice(0, at), exempt, ...drinks.slice(at)], form);
      expect(posts(p, {}), p.clasificacion.reason).toBe(true);
      expect(entryOf(p)).toEqual(['2110 -100.00', `${coded(exempt)} 100.00`]);
      expect(p.clasificacion.warnings.join()).not.toMatch(/Bar consumption/);
    }
  });

  it('beside a bar, a call of 0.004 is not refused: its bill line stays where it was coded', async () => {
    const call: Concept = { key: '83111600', text: 'Llamada', amount: '0.004' };
    for (const cs of permutations([room, call, { ...BAR, amount: '200.00' }])) {
      const p = await planOf(cs, '04');
      expect(p.movedToRoleAccount).toEqual([{ line_number: cs.findIndex((c) => c.key === BAR.key) + 1, account_id: '6900' }]);
    }
  });

  it('a thousand calls of 0.012 less 0.008 are not courtesies: 4.00 of their own, beside a service of 100.00', async () => {
    const cs: Concept[] = [{ ...SERVICE, amount: '100.00' }, ...Array.from({ length: 1000 }, (): Concept => ({ key: '83111600', text: 'Llamada', amount: '0.012', less: '0.008' }))];
    expect(entryOf(await planOf(cs, '04')).filter((l) => l.startsWith('coded'))).toEqual(['coded Llamada 0.012-0.008 4.00', 'coded Servicio 100.00-0 100.00']);
  });

  it('where the VAT is cost of each concept (books of the United States), the courtesy takes none of it either, in any order', async () => {
    const other: Concept = { ...SERVICE, amount: '333.335' };
    const seen = new Set<string>();
    for (const cs of permutations([room, gift, other])) {
      const p = await planOf(cs, '04', { food_service_kind: 'gasto' }, { purchaseTaxIsCost: true, cashBasisVat: false });
      expect(planContabilizable(p)).toMatchObject({ ok: true });
      expect(on(p, coded(gift))).toBe('0.00');
      seen.add(entryOf(p).join());
    }
    expect(seen.size).toBe(1);
  });
});

// Two services of one key, one description and 100.004 each, one exempt: 200.008, so 200.01 between them. All the CFDI says
// of them is alike; the firm posts them apart, and the cent followed the place each had in the file.
describe('two concepts alike that the firm posts apart', () => {
  const alike: Concept[] = [{ ...SERVICE, amount: '100.004', exempt: true }, { ...SERVICE, amount: '100.004' }];
  type Place = { account: string; centre?: string };
  /** The debit of each destination, `account centre amount`: `places[i]` is where the firm posts `alike[i]`. */
  const byPlace = async (order: number[], places: Place[], form: Form) => {
    const cs = order.map((i) => alike[i]);
    const p = await planOf(cs, form, {}, {
      renglones: cs.map((c, at) => ({
        line_number: at + 1, descripcion: c.text, importe: Number(c.amount), vat: vatOf(c).toNumber(), account_id: places[order[at]].account,
        ...(places[order[at]].centre ? { cost_center_id: places[order[at]].centre } : {}),
      })),
    });
    expect(posts(p, {}), p.clasificacion.reason).toBe(true);
    return p.lineas.filter((l) => l.expense).map((l) => `${l.account_id} ${l.cost_center_id ?? '-'} ${new Decimal(l.debit_amount ?? 0).toFixed(2)}`).sort();
  };
  it.each([
    ['an account and a centre each', [{ account: 'A', centre: 'north' }, { account: 'B', centre: 'south' }]],
    ['the other way round', [{ account: 'B', centre: 'south' }, { account: 'A', centre: 'north' }]],
    ['one account, a centre each', [{ account: 'A', centre: 'south' }, { account: 'A', centre: 'north' }]],
    ['one account, one of them with no centre', [{ account: 'A' }, { account: 'A', centre: 'north' }]],
    ['an account each, one centre', [{ account: 'B', centre: 'north' }, { account: 'A', centre: 'north' }]],
  ] as Array<[string, Place[]]>)('%s: each destination receives the same in both orders', async (_where, places) => {
    for (const form of ['04', 'PPD'] as Form[]) {
      const one = await byPlace([0, 1], places, form);
      expect(one.map((l) => l.slice(l.lastIndexOf(' ') + 1)).sort()).toEqual(['100.00', '100.01']);
      expect(await byPlace([1, 0], places, form)).toEqual(one);
    }
  });
});

// The capitalization threshold is 20,000.00 and the floor of a prepaid expense 5,000.00. SubTotal 20,500.00 less the exact
// 500.005 of the courtesy, rounded again, was 20,000.00 for a service of 19,999.99.
describe('a courtesy does not alter a limit', () => {
  const yearly = (amount: string): Concept => ({ ...SERVICE, text: 'Servicio anual', amount });
  const FRACTIONS = ['500.00', '500.004', '500.005', '500.006', '0.505', '19999.995', '4999.995', '500.004999', '500.000001'];
  /** Each courtesy written with the whole of its amount as discount, and with the discount at the cent below it. */
  const courtesies: Concept[] = FRACTIONS.flatMap((amount): Concept[] => {
    const cents = new Decimal(amount).toDecimalPlaces(2, Decimal.ROUND_DOWN);
    const whole: Concept = { ...SERVICE, text: 'Cortesia', amount, less: amount };
    return new Decimal(amount).minus(cents).lessThan('0.005') && !cents.equals(amount) ? [whole, { ...whole, less: cents.toFixed(2) }] : [whole];
  });
  const CASES: Array<[string, string[]]> = [
    ['4999.99', []], ['4999.994', []], ['4999.995', ['gasto_vs_anticipado']], ['5000.00', ['gasto_vs_anticipado']],
    ['19999.99', ['gasto_vs_anticipado']], ['19999.994', ['gasto_vs_anticipado']], ['19999.995', ['gasto_vs_activo', 'gasto_vs_anticipado']], ['20000.00', ['gasto_vs_activo', 'gasto_vs_anticipado']],
  ];
  it.each(CASES)('%s asks %j, alone and beside one, two or three courtesies of any fraction, of its key or another', async (amount, questions) => {
    for (const form of ['04', 'PPD'] as Form[]) {
      expect(asked(await planOf([yearly(amount)], form))).toEqual(questions);
      for (const courtesy of courtesies) for (const key of [SERVICE.key, '44121600']) {
        const gifts = [1, 2, 3].map((n): Concept => ({ ...courtesy, key, text: `Cortesia ${n}` }));
        for (const cs of [[yearly(amount), gifts[0]], [gifts[0], yearly(amount)], [gifts[0], yearly(amount), gifts[1]], [...gifts, yearly(amount)]]) {
          expect(asked(await planOf(cs, form)), `${amount} with ${cs.length - 1} of ${courtesy.amount} less ${courtesy.less}, key ${key}`).toEqual(questions);
        }
      }
    }
  });

  // Two services of 500.004 less 500.00 leave 0.01 between them. With nothing else billed, every gross amount was counted
  // again, and a gift of 20,000.00 beside them asked whether that cent was an asset.
  const LEFT = [yearly('500.004'), { ...yearly('500.004'), text: 'Poliza anual' }].map((c): Concept => ({ ...c, less: '500.00' }));
  it.each(['4999.99', '5000.00', '19999.99', '20000.00', '20000.004', '95000.00'])('nor when it is all that is billed besides leftovers: a gift of %s asks nothing, of any key, in any order', async (amount) => {
    const less = new Decimal(amount).toDecimalPlaces(2).toFixed(2);
    for (const form of ['04', 'PPD'] as Form[]) for (const key of [SERVICE.key, '44121600']) for (const cs of [
      ...permutations([...LEFT, { ...SERVICE, key, text: 'Cortesia', amount, less: amount }]), ...permutations([...LEFT, { ...SERVICE, key, text: 'Seguro anual', amount, less }]),
      ...permutations([{ ...yearly(amount), less }, { ...yearly('0.01'), key }]),
    ]) expect(asked(await planOf(cs, form)), cs.map((c) => `${c.amount} less ${c.less ?? 0}`).join(', ')).toEqual([]);
  });

  // A gift is often billed for a cent, since a CFDI of nothing is hard to issue: what counts is the cent.
  it('nor one billed for a cent, alone or beside a service under the limit; a discount that leaves a hundredth is a price', async () => {
    const forACent = (amount: string): Concept => ({ ...yearly(amount), text: 'Seguro anual', less: new Decimal(amount).minus('0.01').toFixed(2) });
    for (const form of ['04', 'PPD'] as Form[]) {
      expect(asked(await planOf([forACent('30000.00')], form))).toEqual([]);
      for (const cs of permutations([forACent('30000.00'), yearly('4999.98')])) expect(asked(await planOf(cs, form))).toEqual([]);
      for (const cs of permutations([forACent('30000.00'), yearly('19999.98')])) expect(asked(await planOf(cs, form))).toEqual(['gasto_vs_anticipado']);
      expect(asked(await planOf([{ ...yearly('20000.00'), less: '19800.00' }], form))).toEqual(['gasto_vs_activo', 'gasto_vs_anticipado']);
    }
  });

  it('nor one whose VAT was charged', async () => {
    const p = await planearAsiento({
      entityId: 'e1', entityRfc: 'EMP010101AB1', referencia: 'BILL', vendorExists: true, periodOpen: true, satStatus: 'vigente',
      xml: acceptedCfdi(xml([yearly('19999.99'), { ...SERVICE, amount: '500.00', less: '500.00' }], 'PPD')
        .replace('Base="0" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="0.000000"', 'Base="500.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="80.00"')
        .replace('Total="23199.99"', 'Total="23279.99"').replace('TotalImpuestosTrasladados="3200.00"', 'TotalImpuestosTrasladados="3280.00"')),
      renglones: [], answers: {},
    });
    expect(p.clasificacion.facts.ivaTrasladado16).toBeCloseTo(3280, 1);
    expect(asked(p)).toEqual(['gasto_vs_anticipado']);
  });

  it('the parts of a service count before its own discount, as they did: 20,000.00 less 1,000.00 is asked', async () => {
    expect(asked(await planOf([{ ...SERVICE, amount: '20000.00', less: '1000.00' }], 'PPD'))).toEqual(['gasto_vs_activo']);
    expect(asked(await planOf([{ ...SERVICE, amount: '9999.996' }, { ...LODGING, amount: '9999.999' }], 'PPD'))).toEqual(['gasto_vs_activo']);
    expect(asked(await planOf([{ ...SERVICE, amount: '9999.996' }, { ...LODGING, amount: '9999.998' }], 'PPD'))).toEqual([]);
  });
});

// ============================================================
// The oracle, written apart from the program: what is asked, what waits and what each account may receive, by hand from the
// concepts alone. It never reads a line role, a share or a reason.
// ============================================================
const underACent = (cs: readonly Concept[]) => sum(cs, net).lessThan('0.005') && sum(cs, vatOf).lessThan('0.005');
/**
 * Whether a concept leaves the buyer owing nothing at the cent: by itself, with the other leftovers of its key, and with
 * those of the other keys that come to none either. Two of 0.004 are a cent, and the header has it.
 */
const keepsNothing = (c: Concept, cs: readonly Concept[]): boolean => {
  if (net(c).isZero() && vatOf(c).isZero()) return true;
  if (!underACent([c])) return false;
  const left = cs.filter((o) => underACent([o]));
  const ofKey = (key: string) => left.filter((o) => o.key === key);
  return underACent(ofKey(c.key)) && underACent(left.filter((o) => underACent(ofKey(o.key))));
};
const isGas = (c: Concept) => c.key === STOVE.key;
const isFood = (c: Concept, all: readonly Concept[]) => c.key === CATERING.key || (c.text === STOVE.text && all.every((o) => ![CATERING.key, MEAL.key].includes(o.key)));

/** The questions of that CFDI, from what it bills. Food given away is asked too, and nothing else is. */
function questions(cs: readonly Concept[], form: Form): string[] {
  const billed = cs.filter((c) => !keepsNothing(c, cs));
  const has = (is: (c: Concept) => boolean) => billed.some(is);
  const food = form === 'PPD' ? cs.some((c) => c.key === CATERING.key) : billed.some((c) => isFood(c, billed)) || cs.some((c) => c.key === CATERING.key) || (!has((c) => c.key === MEAL.key) && cs.some((c) => isFood(c, cs)));
  return [
    ...(form === '01' && has(isGas) ? ['combustible_efectivo'] : []), ...(has((c) => c.key === MEAL.key) ? ['consumo_restaurante'] : []),
    ...(form === '01' && header(cs).total.greaterThan(2000) ? ['efectivo_no_deducible'] : []), ...(food ? ['food_service_kind'] : []),
  ].sort();
}

/** The share of each concept that is deducted: null when two answers about it say different things. */
function shareOf(c: Concept, cs: readonly Concept[], form: Form, a: Answers): number | null {
  if (c.key === BAR.key) return 0;
  const SHARE: Record<string, number> = { no_deducible: 0, split_85: 0.085, gasto: 1 };
  if (c.key === MEAL.key) return SHARE[a.consumo_restaurante];
  const fuel = form === '01' && isGas(c) && a.combustible_efectivo !== 'not_vehicle_fuel' ? SHARE[a.combustible_efectivo] : undefined;
  const food = isFood(c, cs.filter((o) => !keepsNothing(o, cs))) && !(form === 'PPD' && isGas(c)) ? SHARE[a.food_service_kind] : undefined;
  if (fuel !== undefined && food !== undefined && fuel !== food) return null;
  return food ?? fuel ?? 1;
}

/**
 * Whether the bill waits: one concept with two different answers, or «deductible» to one question and «not» to another.
 * `least`: a concept of half a cent bills one by itself, and the header of the bill may have none for it.
 */
function waits(cs: readonly Concept[], form: Form, a: Answers, least = '0'): boolean {
  const billed = cs.filter((c) => !keepsNothing(c, cs) && net(c).greaterThanOrEqualTo(least));
  if (billed.some((c) => shareOf(c, cs, form, a) === null)) return true;
  const said = [a.efectivo_no_deducible, form === '01' && billed.some(isGas) ? a.combustible_efectivo : undefined, billed.some((c) => isFood(c, cs.filter((o) => !keepsNothing(o, cs))) && !(form === 'PPD' && isGas(c))) ? a.food_service_kind : undefined];
  return said.includes('no_deducible') && said.some((v) => v === 'gasto' || v === 'split_85');
}

const LODGE_LESS = ['1000.004', '1000.005', '1000.006'];
/** Every kind at x.xx4, x.xx5 and x.xx6: whole, less a part, and less all of it, exactly and at the cent. */
const POOL: Concept[] = [STOVE, KITCHEN, LODGING, CATERING, MEAL, BAR].flatMap((kind, k) =>
  LODGE_LESS.map((amount) => new Decimal(amount).minus(k * 100).toFixed(3)).flatMap((amount): Concept[] => [
    { ...kind, amount }, { ...kind, amount, less: '100.002' }, { ...kind, amount, less: amount }, { ...kind, amount, less: amount.slice(0, -1) },
  ]));

const FOOD = ['gasto', 'no_deducible', 'split_85'];
const ANSWERS: Answers[] = ['gasto', 'no_deducible', 'not_vehicle_fuel'].flatMap((fuel) => FOOD.flatMap((food) => FOOD.map((meal) => (
  { combustible_efectivo: fuel, food_service_kind: food, consumo_restaurante: meal, efectivo_no_deducible: 'gasto', gasto_vs_activo: 'gasto' }))));

/** Judges a CFDI in every order of its concepts; true when it is posted. */
async function judge(cs: readonly Concept[], form: Form, all: Answers): Promise<boolean> {
  const name = `${form} ${JSON.stringify(cs)}`;
  const raised = questions(cs, form);
  const answers = Object.fromEntries(Object.entries(all).filter(([id]) => raised.includes(id) || id === 'consumo_restaurante'));
  const seen = new Set<string>();
  let posted = false;
  for (const order of permutations(cs)) {
    expect(asked(await planOf(order, form, {})), name).toEqual(raised);
    const p = await planOf(order, form, answers);
    const told = `${name} ${JSON.stringify(answers)}: ${p.clasificacion.reason}`;
    posted = posts(p, answers);
    // A bar alone is refused by the law, and an answer «it is an expense» has nothing to follow it there.
    const nothingLeft = cs.every((c) => keepsNothing(c, cs) || shareOf(c, cs, form, answers) === 0);
    const expected = waits(cs, form, answers);
    if (!nothingLeft && expected === waits(cs, form, answers, '0.01')) expect(posted, told).toBe(!expected);
    seen.add(posted ? entryOf(p).join(' · ') : 'held');
    if (!posted) continue;
    const h = header(cs);
    const debit = p.lineas.reduce((s, l) => s.plus(l.debit_amount ?? 0), new Decimal(0));
    expect(debit.toFixed(2), told).toBe(h.total.toFixed(2));
    expect(on(p, '2110'), told).toBe(h.total.negated().toFixed(2));
    let refused = new Decimal(0);
    let creditable = new Decimal(0);
    for (const c of cs) {
      const said = shareOf(c, cs, form, answers);
      // Two answers about it, and the bill posts: the header has no cent for it. Only half a cent can be there.
      if (!keepsNothing(c, cs) && said === null) expect(net(c).toNumber(), told).toBeLessThan(0.01);
      const share = keepsNothing(c, cs) ? 0 : said ?? 0;
      if (share === 0) expect(on(p, coded(c)), `${told} · ${coded(c)}`).toBe('0.00');
      // Its own amount at its share, and the cents the header rounded, never more than two of them.
      expect(new Decimal(on(p, coded(c))).minus(net(c).times(share)).abs().toNumber(), `${told} · ${coded(c)}`).toBeLessThanOrEqual(0.02);
      if (!keepsNothing(c, cs)) refused = refused.plus(net(c).plus(vatOf(c)).times(1 - share));
      creditable = creditable.plus(vatOf(c).times(share));
    }
    if (refused.isZero()) expect(on(p, '6900'), told).toBe('0.00');
    else expect(new Decimal(on(p, '6900')).minus(refused).abs().toNumber(), told).toBeLessThanOrEqual(0.03);
    const credit = new Decimal(on(p, '1130')).plus(on(p, '1135'));
    if (creditable.isZero()) expect(credit.toFixed(2), told).toBe('0.00');
    else expect(credit.minus(creditable).abs().toNumber(), told).toBeLessThanOrEqual(0.02);
  }
  expect([...seen], `${name} ${JSON.stringify(answers)}: the order of the concepts changed the entry`).toHaveLength(1);
  return posted;
}

describe.each(FORMS)('every order of two and three concepts against the oracle, %s', (form) => {
  let seed = 1435;
  const next = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const drawn = (size: number): Concept[] => {
    const cs = new Set<Concept>();
    while (cs.size < size) cs.add(POOL[next(POOL.length)]);
    return [...cs];
  };
  it.each([[2, 240], [3, 80]])('%i concepts, %i CFDIs, with the answers to each question', async (size, runs) => {
    let [posted, held] = [0, 0];
    for (let run = 0; run < runs; run++) {
      const cs = drawn(size);
      if (cs.every((c) => keepsNothing(c, cs))) continue;
      if (await judge(cs, form, ANSWERS[next(ANSWERS.length)])) posted += 1;
      else held += 1;
    }
    expect(posted).toBeGreaterThan(runs / 3);
    if (form === '01') expect(held).toBeGreaterThan(5);
  }, 300_000);
});
