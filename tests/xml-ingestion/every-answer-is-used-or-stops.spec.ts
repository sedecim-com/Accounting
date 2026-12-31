import { describe, it, expect, vi } from 'vitest';
import Decimal from 'decimal.js';

const RATES: Record<string, string> = { 'income_tax.restaurant_deductible_rate': '0.0850', 'income_tax.cash_payment_deduction_limit': '2000' };
const ROLES: Array<[string, string]> = [
  ['gasto', '6100'], ['gasto_no_deducible', '6900'], ['costo_ventas', '5100'], ['activo_fijo', '1210'], ['inventario', '1140'], ['cxc_terceros', '1175'],
  ['gasto_anticipado', '1160'], ['anticipo_proveedores', '1125'], ['cxp', '2110'], ['iva_acreditable', '1130'], ['iva_pendiente_acreditar', '1135'], ['ieps_pendiente_acreditar', '1166'],
];
vi.mock('../../src/database/connection.js', () => ({
  query: (sql: string, params: unknown[]) => {
    if (/FROM account_roles/.test(sql)) return Promise.resolve({ rows: ROLES.map(([role, code]) => ({ role, code, name: code, qualifier: null })) });
    if (/FROM accounts WHERE entity_id/.test(sql)) return Promise.resolve({ rows: (params[1] as string[]).map((code) => ({ id: code, code })) });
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
import { answeredPerDocument, answerWithoutEntry } from '../../src/services/xml-ingestion/decision-answers.js';
import { DEFAULT_THRESHOLDS, getDecision } from '../../src/services/xml-ingestion/cfdi-decisions.js';

// ============================================================
// MNE-001-1435 · AN ANSWER THE ENTRY DOES NOT USE NEVER LEAVES THE CFDI POSTABLE.
//
// Each bill below raises several questions at once, and is planned under EVERY set of answers to them: so under every pair
// and every three. Two things are held, and neither reads the classifier's reasons. What it posts shows each answer
// (`shown`), and what waits is what cannot be followed together, stated by hand (`waits`): not a cell more, nor less.
//
// c_ClaveProdServ: 90101600 catering, 90101501 restaurant, 90101502 bar, 43211500 computer, 24111500 oven, 15101514 fuel,
// 15111510 LP gas, 90111800 lodging, 10121800 merchandise, 84111506 advance. Share of a meal 0.085 (LISR art. 28 fr. XX).
// ============================================================
interface Concept { key: string; text: string; amount: string; ieps?: string }
interface Bill { cs: Concept[]; form: '01' | '04' | 'PPD'; onBehalf?: true; merchandise?: true; inventory?: string }
type Answers = Record<string, string>;

const base = (c: Concept) => new Decimal(c.amount).plus(c.ieps ?? 0);
const vatOf = (c: Concept) => base(c).times('0.16');
const total = (cs: Concept[], of: (c: Concept) => Decimal.Value) => cs.reduce((s, c) => s.plus(of(c)), new Decimal(0));

function xml({ cs, form, onBehalf }: Bill): string {
  const [net, vat, ieps] = [total(cs, (c) => c.amount), total(cs, vatOf), total(cs, (c) => c.ieps ?? 0)];
  const third = onBehalf ? '<cfdi:ACuentaTerceros RfcACuentaTerceros="TER010101AB1" NombreACuentaTerceros="Tercero" RegimenFiscalACuentaTerceros="601" DomicilioFiscalACuentaTerceros="06600"/>' : '';
  return `<?xml version="1.0" encoding="UTF-8"?><cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Serie="C" Folio="1" Fecha="2026-08-20T10:00:00" ${form === 'PPD' ? 'FormaPago="99" MetodoPago="PPD"' : `FormaPago="${form}" MetodoPago="PUE"`} TipoDeComprobante="I" Moneda="MXN" SubTotal="${net.toFixed(2)}" Total="${net.plus(vat).plus(ieps).toFixed(2)}" LugarExpedicion="06600">
<cfdi:Emisor Rfc="PRO010101AB1" Nombre="Emisor" RegimenFiscal="601"/><cfdi:Receptor Rfc="EMP010101AB1" Nombre="Demo" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
<cfdi:Conceptos>${cs.map((c) => `<cfdi:Concepto ClaveProdServ="${c.key}" ClaveUnidad="E48" Descripcion="${c.text}" Cantidad="1" ValorUnitario="${c.amount}" Importe="${c.amount}" ObjetoImp="02"><cfdi:Impuestos><cfdi:Traslados>${c.ieps ? `<cfdi:Traslado Base="${c.amount}" Impuesto="003" TipoFactor="Tasa" TasaOCuota="0.080000" Importe="${c.ieps}"/>` : ''}<cfdi:Traslado Base="${base(c).toFixed(2)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${vatOf(c).toFixed(2)}"/></cfdi:Traslados></cfdi:Impuestos>${third}</cfdi:Concepto>`).join('')}</cfdi:Conceptos>
<cfdi:Impuestos TotalImpuestosTrasladados="${vat.plus(ieps).toFixed(2)}"/><cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="14350000-1435-4435-8435-143500001435" FechaTimbrado="2026-08-20T10:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/></cfdi:Complemento></cfdi:Comprobante>`;
}

const HOLD = 'hold';
const TO_EXPENSE = 'vat_to_non_deductible_expense';
const planOf = (b: Bill, answers: Answers = {}, policy = HOLD, extra: Record<string, unknown> = {}) =>
  planearAsiento({
    entityId: 'e1', entityRfc: 'EMP010101AB1', xml: acceptedCfdi(xml(b)), referencia: 'BILL', answers,
    renglones: b.cs.map((c, i) => ({ line_number: i + 1, descripcion: `Concept ${i + 1}`, importe: Number(c.amount), vat: vatOf(c).toNumber(), ieps: Number(c.ieps ?? 0), account_id: `coded-${c.key}` })),
    vendorExists: true, periodOpen: true, satStatus: 'vigente', merchandiseVendor: b.merchandise === true,
    thresholds: { ...DEFAULT_THRESHOLDS, inventoryPolicy: b.inventory ?? 'perpetuos', capitalizedNotDeductible: policy }, ...extra,
  });
type Plan = Awaited<ReturnType<typeof planOf>>;

/** What the inbox asks before it posts (pre-registration-service.ts): the plan is ready, and every answer of a person has its entry. */
const posts = (p: Plan, answers: Answers, policy: string): boolean =>
  planContabilizable(p).ok && answerWithoutEntry(Object.fromEntries(Object.entries(answers).filter(([id]) => answeredPerDocument(getDecision(id)))), {
    lineRoles: new Set(p.clasificacion.lines.map((l) => l.role)), openedOffRoleAccount: p.openedOffRoleAccount ?? {},
    answeredOnNothing: p.clasificacion.answeredOnNothing, capitalizedNotDeductible: policy,
  }) === null;

const ASSET = '1210 1140'.split(' ');
const is = (...keys: string[]) => (c: Concept) => keys.includes(c.key);
const [CATERING, MEAL, BAR, COMPUTER, OVEN, FUEL, GAS, ROOM, GOODS, ADVANCE] = ['90101600', '90101501', '90101502', '43211500', '24111500', '15101514', '15111510', '90111800', '10121800', '84111506'];
/** What the question on fuel paid in cash is about: LP gas is a fuel by its key, and food only by a word. */
const burns = is(FUEL, GAS);

/** The food a person is asked about: catering; and an oven or gas that only its words make food, on a CFDI paid at once with no other. */
const askedFood = (b: Bill) => (b.cs.some(is(CATERING)) ? b.cs.filter(is(CATERING)) : b.form !== 'PPD' && !b.cs.some(is(MEAL)) ? b.cs.filter((c) => is(OVEN, GAS)(c) && /restaurante/.test(c.text)) : []);

/** Whether the entry says what each answer says, read from its lines alone; the answers it does not show, by name. */
function shown(p: Plan, b: Bill, a: Answers): string[] {
  const debits: Record<string, Decimal> = {};
  for (const l of p.lineas) if (l.debit_amount !== null) debits[l.account_id] = (debits[l.account_id] ?? new Decimal(0)).plus(l.debit_amount);
  const on = (account: string) => debits[account] ?? new Decimal(0);
  /** The lines of a concept, as «account amount». */
  const linesOf = (c: Concept) => p.lineas.filter((l) => l.description === `Concept ${b.cs.indexOf(c) + 1}`).map((l) => `${l.account_id} ${new Decimal(l.debit_amount as string).toFixed(2)}`);
  const cost = (c: Concept) => (a.ieps_acreditable === 'acreditable' ? new Decimal(c.amount) : base(c));
  const share = (c: Concept) => linesOf(c).join() === `coded-${c.key} ${cost(c).times('0.085').toFixed(2)}`;
  const whole = (c: Concept) => linesOf(c).some((l) => !l.startsWith('6900') && l.endsWith(` ${cost(c).toFixed(2)}`));
  const nothing = (c: Concept) => linesOf(c).length === 0;
  const asset = (c: Concept) => linesOf(c).some((l) => ASSET.some((code) => l.startsWith(code)));
  /** Refused: no line, all of it on 6900; or an asset that keeps its price and gives no credit. */
  const refused = (cs: Concept[]) => cs.every((c) => nothing(c) || asset(c))
    && on('6900').greaterThanOrEqualTo(total(cs, (c) => vatOf(c).plus(nothing(c) ? cost(c) : 0))) && on('1135').lessThanOrEqualTo(total(b.cs.filter((c) => !cs.includes(c)), vatOf));
  const owed = on('1175').equals(total(b.cs, (c) => base(c).plus(vatOf(c))));
  const meals = b.cs.filter(is(MEAL));
  const all = a.efectivo_no_deducible === 'no_deducible';
  const CHECKS: Record<string, Record<string, () => boolean>> = {
    gasto_vs_activo: {
      activo_fijo: () => on('1210').greaterThan(0), inventario: () => on('1140').greaterThan(0), gasto: () => ASSET.every((code) => on(code).isZero()),
    },
    gasto_vs_anticipado: { gasto_anticipado: () => on('1160').greaterThan(0), gasto: () => on('1160').isZero() },
    efectivo_no_deducible: { no_deducible: () => refused(b.cs), gasto: () => on('1135').greaterThan(0) || owed },
    combustible_efectivo: {
      no_deducible: () => refused(b.cs.filter(burns)), gasto: () => b.cs.filter(burns).every(whole) || owed,
      // It leaves the concept to the other questions: what one of them says of it is checked there.
      not_vehicle_fuel: () => all || owed || b.cs.filter((c) => burns(c) && (a.food_service_kind === undefined || !askedFood(b).includes(c))).every(whole),
    },
    food_service_kind: { no_deducible: () => refused(askedFood(b)), split_85: () => askedFood(b).every(share), gasto: () => askedFood(b).every(whole) || owed },
    // The panel's, about the firm's own consumption: it yields to a cash payment refused whole and to a third party's debt.
    consumo_restaurante: { no_deducible: () => refused(meals) || owed, split_85: () => all || owed || meals.every(share), gasto: () => all || owed || meals.every(whole) },
    // The panel's too, about the firm's own purchases.
    ieps_acreditable: { acreditable: () => owed || on('1166').equals(total(b.cs, (c) => c.ieps ?? 0)), costo: () => on('1166').isZero() },
    por_cuenta_terceros: { cxc_tercero: () => owed, gasto: () => on('1175').isZero() },
    anticipo_o_gasto: { anticipo: () => on('1125').equals(total(b.cs, base)), gasto: () => on('1125').isZero() },
  };
  return Object.entries(a).filter(([id, value]) => !CHECKS[id][value]()).map(([id, value]) => `${id} = ${value}`);
}

/** By hand: the sets of answers that no entry follows. */
function waits(b: Bill, a: Answers, policy: string): boolean {
  const said = [a.efectivo_no_deducible, a.combustible_efectivo, a.food_service_kind].filter((v) => v !== undefined && v !== 'not_vehicle_fuel');
  const refused = said.includes('no_deducible');
  // «Deductible» of one and «non-deductible» of another are two answers about one CFDI.
  if (refused && said.some((v) => v !== 'no_deducible')) return true;
  const asset = a.gasto_vs_activo === 'activo_fijo' || a.gasto_vs_activo === 'inventario';
  const third = a.por_cuenta_terceros === 'cxc_tercero';
  const prepaid = a.gasto_vs_anticipado === 'gasto_anticipado';
  // Two places for one purchase; and an asset not deducted, whose VAT the firm has not said where to put.
  if ([asset, third].filter(Boolean).length > 1 || (third && refused) || (asset && refused && policy === HOLD)) return true;
  if (a.anticipo_o_gasto === 'anticipo') return false;
  // Deducted whole as a fuel and split as a meal: two answers about the same gas.
  if (!third && a.combustible_efectivo === 'gasto' && a.food_service_kind === 'split_85' && askedFood(b).some(burns)) return true;
  // An oven or gas answered «not a meal» is no food, and has no rule of its own as such.
  const food = askedFood(b).filter((c) => !(is(OVEN, GAS)(c) && a.food_service_kind === 'gasto'));
  const meals = b.cs.filter(is(MEAL));
  // Split, a meal is an expense of one's own: it is neither owed by a third party nor an asset.
  if (third) return prepaid || a.food_service_kind === 'split_85';
  // What has no rule of its own: neither food, nor a meal, nor a bar, nor fuel paid in cash.
  const rest = b.cs.filter((c) => !food.includes(c) && !meals.includes(c) && !is(BAR)(c) && !(b.form === '01' && burns(c)));
  const refusedAll = a.efectivo_no_deducible === 'no_deducible';
  if (prepaid && (asset || refusedAll || rest.length === 0)) return true;
  if (!asset) {
    if (refused) return false;
    // «An expense» said by a person needs an expense in the entry: one with a deductible part, when it says «deductible».
    const cut = b.cs.some(is(BAR)) || meals.length > 0 && a.consumo_restaurante !== 'gasto';
    const kept = food.length > 0 || b.form === '01' && b.cs.some(burns) || meals.length > 0 && a.consumo_restaurante !== 'no_deducible' || rest.length > 0 && !prepaid;
    return !kept && (a.efectivo_no_deducible === 'gasto' || !cut && (a.gasto_vs_activo === 'gasto' || a.por_cuenta_terceros === 'gasto'));
  }
  // The asset is what has no rule of its own; with nothing of that, or with an oven, the food or the meal is the asset.
  const oven = food.some(is(OVEN));
  if (rest.length > 0 && !oven) return false;
  const reachesFood = food.length > 0 && (oven || meals.length + b.cs.filter((c) => burns(c) && !food.includes(c)).length === 0);
  if (reachesFood && a.food_service_kind === 'split_85') return true;
  if (meals.length > 0 && !oven && a.consumo_restaurante !== 'gasto') return true;
  return b.cs.every(is(BAR));
}

const catering: Concept = { key: CATERING, text: 'Banquete', amount: '30000.00' };
const meal: Concept = { key: MEAL, text: 'Restaurante', amount: '30000.00' };
const computer: Concept = { key: COMPUTER, text: 'Equipo', amount: '30000.00' };
const oven: Concept = { key: OVEN, text: 'Horno para restaurante', amount: '30000.00' };
const fuel: Concept = { key: FUEL, text: 'Gasolina', amount: '30000.00' };
const gas: Concept = { key: GAS, text: 'Gas LP para restaurante', amount: '30000.00' };
const room: Concept = { key: ROOM, text: 'Hospedaje', amount: '30000.00' };
const bar: Concept = { key: BAR, text: 'Bar', amount: '30000.00' };
const goods: Concept = { key: GOODS, text: 'Alimento para aves', amount: '30000.00', ieps: '2400.00' };
/** The word that raises the question on an expense of several months. */
const yearly = (c: Concept): Concept => ({ ...c, text: `${c.text} anual` });

const FORMS = ['01', '04', 'PPD'] as const;
const SETS: Array<[string, Concept[]]> = [
  ['catering', [yearly(catering)]], ['a restaurant', [yearly(meal)]], ['a bar', [yearly(bar)]], ['fuel', [yearly(fuel)]],
  ['an oven for a restaurant', [yearly(oven)]], ['merchandise with IEPS', [yearly(goods)]],
  ['a computer and catering', [computer, yearly(catering)]], ['lodging and catering', [room, yearly(catering)]],
  ['catering and a bar', [yearly(catering), bar]], ['catering and a restaurant', [yearly(catering), meal]], ['fuel and catering', [fuel, yearly(catering)]],
  ['an oven for a restaurant and lodging', [oven, yearly(room)]], ['gas for a restaurant', [yearly(gas)]],
  ['gas for a restaurant and a bar', [yearly(gas), bar]], ['gas for a restaurant and fuel', [gas, yearly(fuel)]], ['gas for a restaurant and lodging', [gas, yearly(room)]], ['a computer and a restaurant', [computer, yearly(meal)]],
  ['a computer, catering and a restaurant', [computer, yearly(catering), meal]], ['fuel, catering and merchandise', [fuel, catering, yearly(goods)]],
];

/** Every set of answers to the questions the bill raises. `cuenta_ambigua` offers none: the coding of the lines answers it. */
async function everySet(b: Bill): Promise<Answers[]> {
  const asked = (await planOf(b)).clasificacion.decisions.filter((d) => d.options.length > 0);
  return asked.reduce<Answers[]>((all, d) => all.flatMap((before) => d.options.map((o) => ({ ...before, [d.id]: o.value }))), [{}]);
}

describe('every answer changes the entry as it says, or the CFDI waits', () => {
  it.each(SETS)('%s: under every set of answers, in both orders of the concepts and of the answers', async (_name, cs) => {
    let [posted, held] = [0, 0];
    for (const form of FORMS) for (const onBehalf of [undefined, true] as const) {
      const b: Bill = { cs, form, onBehalf };
      const sets = await everySet(b);
      expect(sets.length).toBeGreaterThan(3);
      for (const answers of sets) for (const policy of [HOLD, TO_EXPENSE]) {
        const turned: Bill = { ...b, cs: [...cs].reverse() };
        for (const [bill, a] of [[b, answers], [turned, Object.fromEntries(Object.entries(answers).reverse())]] as Array<[Bill, Answers]>) {
          const p = await planOf(bill, a, policy);
          const name = `${bill.cs.map((c) => c.text).join(' + ')} ${form}${onBehalf ? ' on behalf' : ''} ${policy} ${JSON.stringify(a)}`;
          const posting = posts(p, a, policy);
          expect(posting, `${name}: ${p.clasificacion.reason}`).toBe(!waits(bill, a, policy));
          if (!posting) { held += 1; continue; }
          posted += 1;
          expect(shown(p, bill, a), name).toEqual([]);
        }
      }
    }
    expect(posted).toBeGreaterThan(20);
    expect(held).toBeGreaterThan(20);
  }, 300_000);
});

// Catering 30,000.00 + 4,800.00 on credit. As a meal, 2,550.00 and 408.00 stay and 31,842.00 is not deducted; as an asset,
// 30,000.00 is on 1210. It went whole to 1210 with its 4,800.00 credited, and nobody was told that the split was lost.
describe('one concept answered a meal and an asset', () => {
  const b: Bill = { cs: [catering], form: 'PPD' };
  const orders = (food: string, what: string): Answers[] => [{ food_service_kind: food, gasto_vs_activo: what }, { gasto_vs_activo: what, food_service_kind: food }];

  it('waits, naming both answers, under either value of the key on refused assets; with one of the two changed it posts', async () => {
    for (const what of ['activo_fijo', 'inventario']) for (const policy of [HOLD, TO_EXPENSE]) for (const answers of orders('split_85', what)) {
      const p = await planOf(b, answers, policy);
      expect(planContabilizable(p).ok).toBe(false);
      expect(p.clasificacion.verdict).toBe('needs_input');
      expect(p.clasificacion.answersApart).toBe(`gasto_vs_activo = ${what}, food_service_kind = split_85`);
      expect(p.clasificacion.reason).toContain(p.clasificacion.answersApart);
    }
    for (const answers of orders('split_85', 'gasto')) {
      const p = await planOf(b, answers);
      expect(posts(p, answers, HOLD)).toBe(true);
      expect(p.clasificacion.lines.map((l) => [l.accountCode, l.debit ?? l.credit])).toEqual([['6100', 2550], ['1135', 408], ['6900', 31842], ['2110', 34800]]);
    }
  });

  it('equipment and catering on lines of their own post each its answer: 30,000.00 on 1210 and the catering split', async () => {
    const small: Concept = { ...catering, amount: '500.00' };
    for (const cs of [[computer, small], [small, computer]]) for (const answers of orders('split_85', 'activo_fijo')) {
      const p = await planOf({ cs, form: 'PPD' }, answers);
      expect(posts(p, answers, HOLD), p.clasificacion.reason).toBe(true);
      expect(p.clasificacion.answersApart).toBeUndefined();
      const debits = p.lineas.filter((l) => l.debit_amount !== null).map((l) => `${l.account_id} ${new Decimal(l.debit_amount as string).toFixed(2)}`).sort();
      expect(debits).toEqual(['1135 4806.80', '1210 30000.00', '6900 530.70', `coded-${CATERING} 42.50`]);
    }
  });

  it('a restaurant answered an asset waits for the panel\'s split too, answered or by default; a firm that deducts its meals whole posts it', async () => {
    const restaurant: Bill = { cs: [meal], form: 'PPD' };
    for (const panel of [{}, { consumo_restaurante: 'split_85' }, { consumo_restaurante: 'no_deducible' }] as Answers[]) {
      const p = await planOf(restaurant, { ...panel, gasto_vs_activo: 'activo_fijo' });
      expect(p.clasificacion.answersApart).toBe(`gasto_vs_activo = activo_fijo, consumo_restaurante = ${panel.consumo_restaurante ?? 'split_85'}`);
      expect(planContabilizable(p).ok).toBe(false);
    }
    expect(planContabilizable(await planOf(restaurant, { consumo_restaurante: 'gasto', gasto_vs_activo: 'activo_fijo' })).ok).toBe(true);
  });
});

// LP gas for a restaurant, 500.00 + 80.00 paid in cash, is a fuel by its key and a meal by a word: two questions about one
// concept. Answered «not fuel for vehicles» and a meal, it went whole to the expense and its 80.00 to the credit.
describe('two questions about one concept', () => {
  const small: Concept = { ...gas, amount: '500.00' };
  const drinks: Concept = { ...bar, amount: '200.00' };
  const both = (fuelIs: string, food: string): Answers[] => [{ combustible_efectivo: fuelIs, food_service_kind: food }, { food_service_kind: food, combustible_efectivo: fuelIs }];
  const debitsOf = (p: Plan) => p.lineas.filter((l) => l.debit_amount !== null).map((l) => `${l.account_id} ${new Decimal(l.debit_amount as string).toFixed(2)}`).sort();

  it.each([
    ['split_85', ['1135 6.80', '6900 530.70', `coded-${GAS} 42.50`], ['1135 6.80', '6900 762.70', `coded-${GAS} 42.50`]],
    ['no_deducible', ['6900 580.00'], ['6900 812.00']],
    ['gasto', ['1135 80.00', `coded-${GAS} 500.00`], ['1135 80.00', '6900 232.00', `coded-${GAS} 500.00`]],
  ])('not fuel for vehicles and food answered %s: the gas has that answer, alone and beside a bar', async (food, alone, besideBar) => {
    for (const answers of both('not_vehicle_fuel', food)) for (const [cs, debits] of [[[small], alone], [[small, drinks], besideBar], [[drinks, small], besideBar]] as Array<[Concept[], string[]]>) {
      const p = await planOf({ cs, form: '01' }, answers);
      expect(debitsOf(p)).toEqual(debits);
      expect(posts(p, answers, HOLD), p.clasificacion.reason).toBe(true);
    }
  });

  it('a deductible fuel and a meal to split: the CFDI waits naming both, also when another line is cut or refused', async () => {
    for (const answers of both('gasto', 'split_85')) for (const cs of [[small], [small, drinks], [drinks, small], [small, { ...fuel, amount: '100.00' }]]) {
      const p = await planOf({ cs, form: '01' }, answers);
      expect(p.clasificacion.verdict).toBe('needs_input');
      expect(p.clasificacion.answersApart).toBe('food_service_kind = split_85, combustible_efectivo = gasto');
    }
  });

  it('merchandise answered an advance of a gas already received: the answer that only keeps it whole leaves it on that expense', async () => {
    const advance: Concept = { ...gas, text: 'Anticipo de gas', amount: '500.00' };
    for (const fuelIs of ['gasto', 'not_vehicle_fuel']) {
      const answers = { anticipo_o_gasto: 'gasto', combustible_efectivo: fuelIs };
      const p = await planOf({ cs: [advance, { ...goods, ieps: undefined }], form: '01', merchandise: true, inventory: 'periodico' }, { ...answers, efectivo_no_deducible: 'gasto' });
      expect(p.clasificacion.lines.map((l) => [l.role, l.debit]).filter(([, debit]) => debit !== null)).toContainEqual(['gasto', 500]);
    }
  });
});

describe('the merchandise of a vendor that supplies it, and an advance', () => {
  it.each(['periodico', 'perpetuos'])('%s inventories, merchandise beside an oven and beside catering: each answer is shown, or it waits', async (inventory) => {
    for (const cs of [[oven, goods], [gas, goods], [catering, goods], [computer, catering, goods]]) for (const form of FORMS) for (const order of [cs, [...cs].reverse()]) {
      const b: Bill = { cs: order, form, merchandise: true, inventory };
      let [posted, tried] = [0, 0];
      for (const a of await everySet(b)) for (const policy of [HOLD, TO_EXPENSE]) {
        const p = await planOf(b, a, policy);
        tried += 1;
        if (!posts(p, a, policy)) continue;
        posted += 1;
        // On periodic books what a concept keeps whole is on 5100, so a share is told by its amount alone, in `coded-`.
        expect(shown(p, b, a), `${JSON.stringify(b)} ${policy} ${JSON.stringify(a)}`).toEqual([]);
      }
      // On credit nobody asks about the gas: its IEPS is the only question, and all of its four sets post.
      expect(posted).toBeGreaterThan(Math.min(5, tried - 1));
    }
  }, 300_000);

  it('an advance, alone and for a banquet, under every answer', async () => {
    for (const text of ['Anticipo', 'Anticipo de comida anual']) for (const form of FORMS) {
      const b: Bill = { cs: [{ key: ADVANCE, text, amount: '30000.00' }], form };
      const paid = await planOf(b, { anticipo_o_gasto: 'anticipo' });
      expect(posts(paid, { anticipo_o_gasto: 'anticipo' }, HOLD)).toBe(true);
      expect(shown(paid, b, { anticipo_o_gasto: 'anticipo' })).toEqual([]);
      const asked = (await planOf(b, { anticipo_o_gasto: 'gasto' })).clasificacion.decisions.filter((d) => d.options.length > 0);
      const sets = asked.reduce<Answers[]>((all, d) => all.flatMap((before) => d.options.map((o) => ({ ...before, [d.id]: o.value }))), [{ anticipo_o_gasto: 'gasto' }]);
      for (const a of sets) {
        const p = await planOf(b, a, TO_EXPENSE);
        const meal = a.food_service_kind === 'split_85' && a.gasto_vs_activo !== 'gasto';
        if (meal) expect(posts(p, a, TO_EXPENSE), JSON.stringify(a)).toBe(false);
        if (posts(p, a, TO_EXPENSE) && a.food_service_kind === undefined) expect(shown(p, b, a), JSON.stringify(a)).toEqual([]);
      }
      // The food was answered while the advance was an expense, and stays in the trail when that answer changes.
      for (const food of ['split_85', 'no_deducible', 'gasto']) {
        const changed = { food_service_kind: food, anticipo_o_gasto: 'anticipo' };
        expect(posts(await planOf(b, changed), changed, HOLD), food).toBe(food === 'gasto');
      }
    }
  });
});

describe('an answer that says not to post, or that no option offers', () => {
  const ASKED = { proveedor_nuevo: { vendorExists: false }, periodo_cerrado: { periodOpen: false }, cfdi_cancelado: { satStatus: 'cancelado' } } as const;
  const POSTS: Answers = { proveedor_nuevo: 'crear', periodo_cerrado: 'periodo_actual', cfdi_cancelado: 'registrar' };
  it('a vendor to point to, a period to reopen, a CFDI not to record: only the three answers that say to post it do', async () => {
    const b: Bill = { cs: [room], form: 'PPD' };
    const facts = Object.assign({}, ...Object.values(ASKED)) as Record<string, unknown>;
    const values = Object.keys(ASKED).map((id) => (getDecision(id)?.options ?? []).map((o) => [id, o.value] as const));
    for (const vendor of values[0]) for (const period of values[1]) for (const status of values[2]) {
      const answers = { gasto_vs_activo: 'gasto', ...Object.fromEntries([vendor, period, status]) } as Answers;
      const p = await planOf(b, answers, HOLD, facts);
      expect(planContabilizable(p).ok, JSON.stringify(answers)).toBe(Object.entries(POSTS).every(([id, value]) => answers[id] === value));
    }
  });

  it('a value the question does not offer leaves it asked', async () => {
    const p = await planOf({ cs: [catering], form: 'PPD' }, { gasto_vs_activo: 'gasto', food_service_kind: 'renamed' });
    expect(p.clasificacion.decisions.map((d) => d.id)).toEqual(['food_service_kind']);
    expect(planContabilizable(p).ok).toBe(false);
  });
});
