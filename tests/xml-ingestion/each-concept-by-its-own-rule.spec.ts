import { describe, it, expect, vi } from 'vitest';
import Decimal from 'decimal.js';

const RATES: Record<string, string> = { 'income_tax.restaurant_deductible_rate': '0.0850', 'income_tax.cash_payment_deduction_limit': '2000' };
const ROLES: Array<[string, string]> = [
  ['gasto', '6100'], ['gasto_no_deducible', '6900'], ['costo_ventas', '5100'], ['activo_fijo', '1210'], ['inventario', '1140'], ['cxc_terceros', '1175'],
  ['cxp', '2110'], ['iva_acreditable', '1130'], ['iva_pendiente_acreditar', '1135'], ['ieps_pendiente_acreditar', '1166'], ['anticipo_proveedores', '1150'],
];
vi.mock('../../src/database/connection.js', () => ({
  query: (sql: string, params: unknown[]) => {
    if (/FROM account_roles/.test(sql)) return Promise.resolve({ rows: ROLES.map(([role, code]) => ({ role, code, name: code, qualifier: null })) });
    if (/FROM accounts WHERE entity_id/.test(sql)) return Promise.resolve({ rows: (params[1] as string[]).map((code) => ({ id: code, code })) });
    // Every line is coded to an expense account of its own, `coded-<kind>`.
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
import { DECISIONS, DEFAULT_THRESHOLDS } from '../../src/services/xml-ingestion/cfdi-decisions.js';

// ============================================================
// MNE-001-1435 · EACH CONCEPT LANDS WHERE ITS OWN RULE SAYS.
//
// The other tables compare the program with itself: a CFDI of two concepts with the two of one. Here `ruleOf` states the
// rule of each concept by hand and never calls the classifier, and every cell is held to it: the account and amount of
// each line, the VAT and IEPS credited, the non-deductible expense, the balance, and the account of each bill line.
//
// c_ClaveProdServ: 10121800 merchandise, 15101514 fuel, 90101600 catering, 90101502 bar, 90101501 restaurant,
// 80131502 rent of real estate (of a company: nothing is withheld), 43211500 computer, 01010101 a tip, not subject to VAT.
// ============================================================
type Kind = 'goods' | 'fuel' | 'catering' | 'bar' | 'meal' | 'rent' | 'tip' | 'computer';
const SOLD: Record<Kind, { key: string; text: string; amount: string; ieps?: string; noVat?: true }> = {
  goods: { key: '10121800', text: 'Alimento para aves', amount: '3000.00', ieps: '240.00' },
  fuel: { key: '15101514', text: 'Gasolina', amount: '900.00' },
  catering: { key: '90101600', text: 'Banquete', amount: '500.00' },
  bar: { key: '90101502', text: 'Bar', amount: '300.00' },
  meal: { key: '90101501', text: 'Restaurante', amount: '400.00' },
  rent: { key: '80131502', text: 'Renta de oficina', amount: '10000.00' },
  tip: { key: '01010101', text: 'Propina', amount: '60.00', noVat: true },
  computer: { key: '43211500', text: 'Equipo', amount: '30000.00' },
};
const KINDS = Object.keys(SOLD) as Kind[];
type Answers = Record<string, string>;
interface Issue { form: '01' | '04' | 'PPD'; merchandise: boolean; complement?: true; policy?: string; inventory?: string; taxIsCost?: true }
interface Concept { key: string; text: string; amount: string; ieps?: string; noVat?: true }

const base = (c: Concept) => new Decimal(c.amount).plus(c.ieps ?? 0);
const vatOf = (c: Concept) => (c.noVat ? new Decimal(0) : base(c).times('0.16'));
const total = (cs: Concept[], of: (c: Concept) => Decimal.Value) => cs.reduce((s, c) => s.plus(of(c)), new Decimal(0));

function xml(cs: Concept[], o: Issue): string {
  const [net, vat, ieps] = [total(cs, (c) => c.amount), total(cs, vatOf), total(cs, (c) => c.ieps ?? 0)].map((d) => d.toDecimalPlaces(2));
  const transfers = (c: Concept) => [
    ...(c.ieps ? [`<cfdi:Traslado Base="${c.amount}" Impuesto="003" TipoFactor="Tasa" TasaOCuota="0.080000" Importe="${c.ieps}"/>`] : []),
    ...(c.noVat ? [] : [`<cfdi:Traslado Base="${base(c).toString()}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${new Decimal(vatOf(c).toFixed(6)).toString()}"/>`]),
  ].join('');
  const onBehalf = o.complement ? '<cfdi:ACuentaTerceros RfcACuentaTerceros="TER010101AB1" NombreACuentaTerceros="Tercero" RegimenFiscalACuentaTerceros="601" DomicilioFiscalACuentaTerceros="06600"/>' : '';
  return `<?xml version="1.0" encoding="UTF-8"?><cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Serie="C" Folio="1" Fecha="2026-08-20T10:00:00" ${o.form === 'PPD' ? 'FormaPago="99" MetodoPago="PPD"' : `FormaPago="${o.form}" MetodoPago="PUE"`} TipoDeComprobante="I" Moneda="MXN" SubTotal="${net.toFixed(2)}" Total="${net.plus(vat).plus(ieps).toFixed(2)}" LugarExpedicion="06600">
<cfdi:Emisor Rfc="PRO010101AB1" Nombre="Emisor" RegimenFiscal="601"/><cfdi:Receptor Rfc="EMP010101AB1" Nombre="Demo" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
<cfdi:Conceptos>${cs.map((c) => `<cfdi:Concepto ClaveProdServ="${c.key}" ClaveUnidad="E48" Descripcion="${c.text}" Cantidad="1" ValorUnitario="${c.amount}" Importe="${c.amount}" ObjetoImp="${c.noVat ? '01' : '02'}">${transfers(c) === '' ? '' : `<cfdi:Impuestos><cfdi:Traslados>${transfers(c)}</cfdi:Traslados></cfdi:Impuestos>`}${onBehalf}</cfdi:Concepto>`).join('')}</cfdi:Conceptos>
<cfdi:Impuestos TotalImpuestosTrasladados="${vat.plus(ieps).toFixed(2)}"/><cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="14350000-1435-4435-8435-143500001435" FechaTimbrado="2026-08-20T10:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/></cfdi:Complemento></cfdi:Comprobante>`;
}

const POLICY = 'vat_to_non_deductible_expense';
const planOf = (cs: Concept[], o: Issue, answers: Answers = {}) =>
  planearAsiento({
    entityId: 'e1', entityRfc: 'EMP010101AB1', xml: acceptedCfdi(xml(cs, o)), referencia: 'BILL', answers,
    renglones: cs.map((c, i) => ({
      line_number: i + 1, descripcion: `Concept ${i + 1}`, importe: Number(c.amount), vat: vatOf(c).toNumber(), ieps: Number(c.ieps ?? 0), account_id: `coded-${c.text}`,
    })),
    vendorExists: true, periodOpen: true, satStatus: 'vigente', merchandiseVendor: o.merchandise, purchaseTaxIsCost: o.taxIsCost,
    thresholds: { ...DEFAULT_THRESHOLDS, inventoryPolicy: o.inventory ?? 'periodico', capitalizedNotDeductible: o.policy ?? POLICY },
  });
type Plan = Awaited<ReturnType<typeof planOf>>;
const byAccount = (p: Plan) => {
  const by: Record<string, string> = {};
  for (const l of p.lineas) if (l.debit_amount !== null) by[l.account_id] = new Decimal(by[l.account_id] ?? 0).plus(l.debit_amount).toFixed(2);
  return by;
};
/** The account of each bill line: what it was coded to, but for the ones the plan moved. */
const billAccounts = (p: Plan, cs: Concept[]) =>
  cs.map((c, i) => p.movedToRoleAccount?.find((m) => m.line_number === i + 1)?.account_id ?? `coded-${c.text}`);
const unfollowed = (p: Plan, answers: Answers, o: Issue) => {
  const { consumo_restaurante: _panel, ieps_acreditable: _ieps, ...person } = answers;
  return answerWithoutEntry(person, {
    lineRoles: new Set(p.clasificacion.lines.map((l) => l.role)), openedOffRoleAccount: p.openedOffRoleAccount ?? {},
    answeredOnNothing: p.clasificacion.answeredOnNothing, capitalizedNotDeductible: o.policy ?? POLICY,
  });
};
const orders = <T,>(cs: T[]): T[][] => [cs, [...cs].reverse()];

/** What the rule of one concept says: the account of its line, the share of it kept there, and the share of its VAT credited. */
interface Rule { account: string; kept: string; credited: string }
const REFUSED: Rule = { account: '6900', kept: '0', credited: '0' };
function ruleOf(kind: Kind, o: Issue, a: Answers): Rule {
  const coded = `coded-${SOLD[kind].text}`;
  const own = o.merchandise ? '5100' : coded;
  const whole = (account: string): Rule => ({ account, kept: '1', credited: '1' });
  // Of a vendor of merchandise the asset is the computer; of any other, the purchase: what has no rule of its own beside it too (NIF C-6).
  // Fuel has one only when it is paid in cash.
  const ofThePurchase = ['goods', 'rent', 'tip', ...(o.form === '01' ? [] : ['fuel'])];
  const isAsset = a.gasto_vs_activo === 'activo_fijo' && (kind === 'computer' || (!o.merchandise && ofThePurchase.includes(kind)));
  if (isAsset) return { account: '1210', kept: '1', credited: a.efectivo_no_deducible === 'no_deducible' ? '0' : '1' };
  if (a.efectivo_no_deducible === 'no_deducible' || kind === 'bar') return REFUSED;
  if (kind === 'fuel') return a.combustible_efectivo === 'no_deducible' ? REFUSED : whole(own);
  if (kind === 'meal') return { account: coded, kept: '0.085', credited: '0.085' };
  if (kind === 'catering') {
    if (a.food_service_kind === 'no_deducible') return REFUSED;
    return a.food_service_kind === 'split_85' ? { account: coded, kept: '0.085', credited: '0.085' } : whole(own);
  }
  return whole(kind === 'computer' && a.gasto_vs_activo === 'gasto' ? coded : own);
}

/** The questions a CFDI of those concepts raises, with what a person may answer. */
function questionsOf(kinds: Kind[], o: Issue): Array<[string, string[]]> {
  const cs = kinds.map((k) => SOLD[k]);
  const due = total(cs, (c) => base(c).plus(vatOf(c)));
  return [
    ...(o.form === '01' && due.greaterThan(2000) ? [['efectivo_no_deducible', ['no_deducible', 'gasto']] as [string, string[]]] : []),
    ...(o.form === '01' && kinds.includes('fuel') ? [['combustible_efectivo', ['no_deducible', 'gasto', 'not_vehicle_fuel']] as [string, string[]]] : []),
    ...(kinds.includes('catering') ? [['food_service_kind', ['no_deducible', 'split_85', 'gasto']] as [string, string[]]] : []),
    // By its key; or by its amount, but for merchandise at cost of sales.
    ...(kinds.includes('computer') || (!o.merchandise && total(cs, (c) => c.amount).greaterThanOrEqualTo(20_000)) ? [['gasto_vs_activo', ['activo_fijo', 'gasto']] as [string, string[]]] : []),
  ];
}
const cells = (questions: Array<[string, string[]]>): Answers[] =>
  questions.reduce<Answers[]>((all, [id, values]) => all.flatMap((before) => values.map((v) => ({ ...before, [id]: v }))), [{}]);
/** «Deductible» to one question and «non-deductible» to another are judged as two answers about one CFDI: it waits, and posts nothing. */
const contradict = (a: Answers): boolean => {
  const said = [a.efectivo_no_deducible, a.combustible_efectivo, a.food_service_kind].filter((v) => v !== undefined && v !== 'not_vehicle_fuel');
  return said.includes('no_deducible') && said.some((v) => v !== 'no_deducible');
};

async function check(kinds: Kind[], o: Issue, answers: Answers): Promise<void> {
  const cs = kinds.map((k) => SOLD[k]);
  const name = `${kinds.join(' + ')} ${JSON.stringify(o)} ${JSON.stringify(answers)}`;
  const p = await planOf(cs, o, answers);
  expect(planContabilizable(p), `${name}: ${p.clasificacion.reason}`).toMatchObject({ ok: true });
  if (contradict(answers)) {
    expect(unfollowed(p, answers, o), name).toMatchObject({ why: 'combination' });
    return;
  }
  expect(unfollowed(p, answers, o), name).toBeNull();
  const credited = answers.ieps_acreditable === 'acreditable';
  const expected: Record<string, Decimal> = {};
  const add = (account: string, amount: Decimal) => { if (!amount.isZero()) expected[account] = (expected[account] ?? new Decimal(0)).plus(amount); };
  kinds.forEach((kind, i) => {
    const rule = ruleOf(kind, o, answers);
    const cost = credited ? new Decimal(cs[i].amount) : base(cs[i]);
    const kept = cost.times(rule.kept);
    const vat = vatOf(cs[i]).times(rule.credited);
    if (rule.kept !== '0') add(rule.account, kept);
    add('1135', vat);
    add('6900', cost.minus(kept).plus(vatOf(cs[i])).minus(vat));
    if (credited) add('1166', new Decimal(cs[i].ieps ?? 0));
    // Its own line: one, on its account, at what it keeps; and none when it keeps nothing.
    const lines = p.lineas.filter((l) => l.description === `Concept ${i + 1}`);
    expect(lines.map((l) => [l.account_id, new Decimal(l.debit_amount as string).toFixed(2)]), `${name}: ${kind}`)
      .toEqual(rule.kept === '0' ? [] : [[rule.account, kept.toFixed(2)]]);
    expect(billAccounts(p, cs)[i], `${name}: bill line of ${kind}`).toBe(rule.account);
  });
  expect(byAccount(p), name).toEqual(Object.fromEntries(Object.entries(expected).map(([account, amount]) => [account, amount.toFixed(2)])));
  const credits = p.lineas.reduce((s, l) => s.plus(l.credit_amount ?? 0), new Decimal(0));
  expect(credits.toFixed(2), name).toBe(total(cs, (c) => base(c).plus(vatOf(c))).toFixed(2));
  expect(total(Object.values(byAccount(p)).map((amount) => ({ key: '', text: '', amount })), (c) => c.amount).toFixed(2), name).toBe(credits.toFixed(2));
}

const CONTEXTS: Array<[string, Issue]> = (['01', '04', 'PPD'] as const).flatMap((form) => [true, false].map((merchandise): [string, Issue] =>
  [`${form === 'PPD' ? 'on credit' : `payment form ${form}`}, ${merchandise ? 'a vendor of merchandise' : 'any other vendor'}`, { form, merchandise }]));
const IEPS: Answers[] = [{}, { ieps_acreditable: 'costo' }, { ieps_acreditable: 'acreditable' }];

describe.each(CONTEXTS)('each concept lands where its own rule says: %s', (_name, o) => {
  it('one and two concepts, in both orders, under every answer and the three treatments of IEPS', async () => {
    let checked = 0;
    const groups = [...KINDS.map((k) => [k]), ...KINDS.flatMap((a, i) => KINDS.slice(i + 1).flatMap((b) => orders([a, b])))];
    for (const kinds of groups) for (const answers of cells(questionsOf(kinds, o))) for (const ieps of kinds.includes('goods') ? IEPS : [{}]) {
      await check(kinds, o, { ...answers, ...ieps });
      checked += 1;
    }
    expect(checked).toBeGreaterThan(80);
  }, 300_000);

  it('three concepts, with the IEPS as cost', async () => {
    for (const [i, a] of KINDS.entries()) for (const [j, b] of KINDS.entries()) for (const c of KINDS.slice(j + 1)) {
      if (j <= i) continue;
      for (const answers of cells(questionsOf([a, b, c], o))) await check([b, a, c], o, { ...answers, ieps_acreditable: 'costo' });
    }
  }, 300_000);
});

// Up to six concepts, the same kind more than once, in tenths of a cent: to a cent a concept, by account.
describe('the same rule on 900 generated CFDIs that state fractions of a cent', () => {
  it('each account has what the rules of its concepts give it, and each bill line says where its concept is', async () => {
    let seed = 1858;
    const next = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
    for (let run = 0; run < 900; run++) {
      const o = CONTEXTS[next(CONTEXTS.length)][1];
      const kinds = Array.from({ length: 2 + next(5) }, () => KINDS[next(KINDS.length)]);
      const cs = kinds.map((k): Concept => ({ ...SOLD[k], ieps: undefined, amount: new Decimal(SOLD[k].amount).plus(new Decimal(next(1000)).div(1000)).toString() }));
      const possible = cells(questionsOf(kinds, o)).filter((a) => !contradict(a));
      const answers = possible[next(possible.length)];
      const p = await planOf(cs, o, answers);
      const name = `run ${run} ${JSON.stringify(o)} ${JSON.stringify(answers)} ${JSON.stringify(cs)}`;
      expect(planContabilizable(p), `${name} ${p.clasificacion.reason}`).toMatchObject({ ok: true });
      expect(p.desglose === 'generica' && p.clasificacion.lines.some((l) => l.conceptShares), name).toBe(false);
      const expected: Record<string, Decimal> = {};
      const add = (account: string, amount: Decimal) => { expected[account] = (expected[account] ?? new Decimal(0)).plus(amount); };
      for (const [i, kind] of kinds.entries()) {
        const rule = ruleOf(kind, o, answers);
        const [kept, vat] = [base(cs[i]).times(rule.kept), vatOf(cs[i]).times(rule.credited)];
        add(rule.account, kept);
        add('1135', vat);
        add('6900', base(cs[i]).minus(kept).plus(vatOf(cs[i])).minus(vat));
        expect(billAccounts(p, cs)[i], `${name}: bill line ${i + 1}`).toBe(rule.account);
      }
      const posted = byAccount(p);
      for (const account of new Set([...Object.keys(posted), ...Object.keys(expected)])) {
        expect(new Decimal(posted[account] ?? 0).minus(expected[account] ?? 0).abs().toNumber(), `${name} ${account}`).toBeLessThanOrEqual(0.01 * (kinds.length + 1));
      }
      for (const l of p.lineas) expect(new Decimal(l.debit_amount ?? l.credit_amount ?? 0).greaterThan(0), name).toBe(true);
    }
  }, 300_000);
});

/** Each expense line of the classification: its role, its account and its debit; the decisions still open; and the ones asked before any answer. */
const classified = (p: Plan) => p.clasificacion.lines.filter((l) => l.debit !== null).map((l) => `${l.role} ${l.accountCode} ${(l.debit as number).toFixed(2)}`).sort();
const asked = async (cs: Concept[], o: Issue) => (await planOf(cs, o)).clasificacion.decisions.map((d) => d.id).sort();
const everyOrder = <T,>(xs: T[]): T[][] => (xs.length < 2 ? [xs] : xs.flatMap((x, i) => everyOrder([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest])));

// A balanced entry does not prove its accounts, so each case is held in four places: the classification, the entry, the account
// carried to the bill, and the decisions (which are asked, that none is left open, and that every answer has its entry).
//
// CASE A. Computer 30,000.00 + 4,800.00 and catering 500.00 + 80.00, in cash: 30,000.00 · 4,800.00 + 580.00 = 5,380.00 · 35,380.00.
// Merchandise 3,000.00 + 480.00 beside them is in the same cash payment: 3,480.00 more on 6900 (LISR art. 27 fr. III). Paid by
// card nothing is refused but the catering: 1210 30,000.00 · 5100 3,000.00 · 1135 5,280.00 · 6900 580.00.
describe('case A · a computer beside catering, an asset and not deductible', () => {
  const PLAIN: Concept = { ...SOLD.goods, ieps: undefined };
  const answers = { gasto_vs_activo: 'activo_fijo', efectivo_no_deducible: 'no_deducible', food_service_kind: 'no_deducible' };
  const account = (goods: string) => (c: Concept) => (c === SOLD.computer ? '1210' : c === SOLD.catering ? '6900' : goods);

  it.each([true, false])('30,000.00 on 1210 and 5,380.00 on 6900 in either order (a vendor of merchandise: %s)', async (merchandise) => {
    const o: Issue = { form: '01', merchandise };
    for (const cs of orders([SOLD.computer, SOLD.catering])) {
      expect(await asked(cs, o)).toEqual(['efectivo_no_deducible', 'food_service_kind', 'gasto_vs_activo']);
      const p = await planOf(cs, o, answers);
      expect(classified(p)).toEqual(['activo_fijo 1210 30000.00', 'gasto_no_deducible 6900 5380.00']);
      expect(planContabilizable(p)).toMatchObject({ ok: true });
      expect(byAccount(p)).toEqual({ '1210': '30000.00', '6900': '5380.00' });
      expect(billAccounts(p, cs)).toEqual(cs.map(account('')));
      expect(p.clasificacion.decisions).toEqual([]);
      expect(unfollowed(p, answers, o)).toBeNull();
      // The figure the warning gives is the VAT of the asset, not the banquet's too.
      expect(p.avisos.find((w) => w.startsWith('Answered activo_fijo and non-deductible'))).toMatch(/its VAT, 4800\.00, is not creditable/);
    }
    const hold: Issue = { ...o, policy: 'hold' };
    expect(unfollowed(await planOf([SOLD.computer, SOLD.catering], hold, answers), answers, hold)).toMatchObject({ why: 'combination', panelKey: 'capitalized_purchase_not_deductible' });
  });

  it('with a third line of merchandise, in the six orders, in cash and by card', async () => {
    const { efectivo_no_deducible: _cash, ...byCard } = answers;
    for (const cs of everyOrder([SOLD.computer, SOLD.catering, PLAIN])) {
      const cash: Issue = { form: '01', merchandise: true };
      expect(await asked(cs, cash)).toEqual(['efectivo_no_deducible', 'food_service_kind', 'gasto_vs_activo']);
      const refused = await planOf(cs, cash, answers);
      expect(classified(refused)).toEqual(['activo_fijo 1210 30000.00', 'gasto_no_deducible 6900 8860.00']);
      expect(byAccount(refused)).toEqual({ '1210': '30000.00', '6900': '8860.00' });
      expect(billAccounts(refused, cs)).toEqual(cs.map(account('6900')));
      expect(refused.clasificacion.decisions).toEqual([]);
      expect(unfollowed(refused, answers, cash)).toBeNull();

      const card: Issue = { form: '04', merchandise: true };
      expect(await asked(cs, card)).toEqual(['food_service_kind', 'gasto_vs_activo']);
      const p = await planOf(cs, card, byCard);
      expect(classified(p)).toEqual(['activo_fijo 1210 30000.00', 'costo_ventas 5100 3000.00', 'gasto_no_deducible 6900 580.00', 'iva_pendiente_acreditar 1135 5280.00']);
      expect(byAccount(p)).toEqual({ '1210': '30000.00', '5100': '3000.00', '1135': '5280.00', '6900': '580.00' });
      expect(billAccounts(p, cs)).toEqual(cs.map(account('5100')));
      expect(p.clasificacion.decisions).toEqual([]);
      expect(unfollowed(p, byCard, card)).toBeNull();
    }
  });
});

// CASE B. Merchandise 3,000.00 + IEPS 240.00, VAT 3,240.00 x 0.16 = 518.40: 3,758.40. The treatment moves the IEPS, and only it.
describe('case B · stating the treatment of the IEPS does not move the merchandise', () => {
  it('not stated, as cost or as creditable, it is on 5100: in cash with the form corrected, by card and on credit', async () => {
    const treatments: Array<[Answers, string]> = [[{}, '3240.00'], [{ ieps_acreditable: 'costo' }, '3240.00'], [{ ieps_acreditable: 'acreditable' }, '3000.00']];
    for (const [treatment, cost] of treatments) for (const form of ['01', '04', 'PPD'] as const) {
      const credited = cost === '3000.00';
      const o: Issue = { form, merchandise: true };
      expect(await asked([SOLD.goods], o)).toEqual(form === '01' ? ['efectivo_no_deducible', 'ieps_acreditable'] : ['ieps_acreditable']);
      const answers: Answers = { ...(form === '01' ? { efectivo_no_deducible: 'gasto' } : {}), ...treatment };
      const p = await planOf([SOLD.goods], o, answers);
      expect(classified(p), form).toEqual([
        `costo_ventas 5100 ${cost}`, ...(credited ? ['ieps_pendiente_acreditar 1166 240.00'] : []), 'iva_pendiente_acreditar 1135 518.40',
      ]);
      expect(byAccount(p), form).toEqual({ '5100': cost, '1135': '518.40', ...(credited ? { '1166': '240.00' } : {}) });
      expect(billAccounts(p, [SOLD.goods]), form).toEqual(['5100']);
      // Not stated, the panel's default is what posts, and the question stays as advice; stated, nothing is open.
      expect(p.clasificacion.decisions.map((d) => d.id), form).toEqual(Object.keys(treatment).length === 0 ? ['ieps_acreditable'] : []);
      expect(unfollowed(p, answers, o), form).toBeNull();
    }
  });
});

// Merchandise 3,000.00 (+ 480.00), catering 500.00 (+ 80.00) and a bar bill of 300.00 (+ 48.00), 4,408.00 in cash.
describe('the answers that are about the whole CFDI, with concepts that have a rule of their own', () => {
  const PLAIN: Concept = { ...SOLD.goods, ieps: undefined };
  const three = [PLAIN, SOLD.catering, SOLD.bar];
  it('inventory of a firm on perpetual inventories, all refused: 3,000.00 to 1140, and 480.00 + 580.00 + 348.00 to 6900', async () => {
    const answers = { gasto_vs_activo: 'inventario', efectivo_no_deducible: 'no_deducible', food_service_kind: 'no_deducible' };
    const o: Issue = { form: '01', merchandise: true, inventory: 'perpetuos' };
    for (const cs of orders(three)) {
      const p = await planOf(cs, o, answers);
      expect(byAccount(p)).toEqual({ '1140': '3000.00', '6900': '1408.00' });
      expect(billAccounts(p, cs)).toEqual(cs.map((c) => (c === PLAIN ? '1140' : '6900')));
      expect(unfollowed(p, answers, o)).toBeNull();
    }
  });

  it('a third party owes all of it, the bar too; and an entity whose purchase tax is cost has the VAT with each price', async () => {
    for (const cs of orders(three)) {
      const owed = await planOf(cs, { form: '04', merchandise: true, complement: true }, { por_cuenta_terceros: 'cxc_tercero', food_service_kind: 'gasto' });
      expect(byAccount(owed)).toEqual({ '1175': '4408.00' });
      // Its IEPS too, whatever the firm does with the one of its own purchases: 4,408.00 + 240.00 and their 38.40 of VAT.
      const excise = cs.map((c) => (c === PLAIN ? SOLD.goods : c));
      const all = await planOf(excise, { form: '04', merchandise: true, complement: true }, { por_cuenta_terceros: 'cxc_tercero', food_service_kind: 'gasto', ieps_acreditable: 'acreditable' });
      expect(byAccount(all)).toEqual({ '1175': '4686.40' });
    }
    const answers = { gasto_vs_activo: 'activo_fijo', efectivo_no_deducible: 'no_deducible', food_service_kind: 'no_deducible' };
    for (const cs of orders([SOLD.computer, SOLD.catering])) {
      const p = await planOf(cs, { form: '01', merchandise: true, taxIsCost: true }, answers);
      expect(byAccount(p)).toEqual({ '1210': '34800.00', '6900': '580.00' });
      expect(billAccounts(p, cs)).toEqual(cs.map((c) => (c === SOLD.computer ? '1210' : '6900')));
    }
  });
});

// Every purchase of these is of concepts with a rule of their own, and the asset answer has no key to go by. What a person answered
// apart keeps that answer, and a bar is never an asset. Restaurant 30,000.00 + 4,800.00, catering and bar as above.
describe('an asset answered on a CFDI where every concept has a rule of its own', () => {
  const BIG: Concept = { ...SOLD.meal, amount: '30000.00' };
  const o: Issue = { form: '04', merchandise: false };
  // The firm deducts its restaurant meals whole. Under the default split of LISR art. 28 fr. XX the asset is not posted.
  it('reaches a restaurant that the firm deducts whole, and not the catering answered non-deductible; split, it waits', async () => {
    const answers = { gasto_vs_activo: 'activo_fijo', food_service_kind: 'no_deducible', consumo_restaurante: 'gasto' };
    for (const cs of orders([BIG, SOLD.catering])) {
      const p = await planOf(cs, o, answers);
      expect(planContabilizable(p)).toMatchObject({ ok: true });
      const { consumo_restaurante: _whole, ...split } = answers;
      expect((await planOf(cs, o, split)).clasificacion).toMatchObject({ verdict: 'needs_input', answersApart: 'gasto_vs_activo = activo_fijo, consumo_restaurante = split_85' });
      expect(byAccount(p)).toEqual({ '1210': '30000.00', '1135': '4800.00', '6900': '580.00' });
      expect(billAccounts(p, cs)).toEqual(cs.map((c) => (c === BIG ? '1210' : '6900')));
      expect(unfollowed(p, answers, o)).toBeNull();
    }
    // Alone, one purchase answered both ways keeps its price, and its VAT is not credited.
    const alone = await planOf([{ ...SOLD.catering, amount: '30000.00' }], o, answers);
    expect(byAccount(alone)).toEqual({ '1210': '30000.00', '6900': '4800.00' });
    expect(unfollowed(alone, answers, o)).toBeNull();
  });

  it('a bar beside it stays on 6900 with its VAT; alone, the answer has no entry and the CFDI waits', async () => {
    const answers = { gasto_vs_activo: 'activo_fijo', consumo_restaurante: 'gasto' };
    for (const cs of orders([BIG, SOLD.bar])) expect(byAccount(await planOf(cs, o, answers))).toEqual({ '1210': '30000.00', '1135': '4800.00', '6900': '348.00' });
    const alone = await planOf([{ ...SOLD.bar, amount: '30000.00' }], o, answers);
    expect(byAccount(alone)).toEqual({ '6900': '34800.00' });
    expect(unfollowed(alone, answers, o)).toMatchObject({ decision: 'gasto_vs_activo', why: 'not_followed' });
  });
});

// «Horno para restaurante» has a fixed-asset key, and on a PUE with no other meal its description raises the question on food.
// The two answers are about the oven: 30,000.00 on 1210, and its VAT follows what was said of its deduction.
describe('equipment that only a word makes food', () => {
  const OVEN: Concept = { key: '24111500', text: 'Horno para restaurante', amount: '30000.00' };
  it('answered an asset, the merchandise beside it stays on 5100, and the VAT of the oven follows the other answer', async () => {
    const o: Issue = { form: '04', merchandise: true };
    for (const cs of orders([OVEN, { ...SOLD.goods, ieps: undefined }])) for (const [food, vat] of [
      ['no_deducible', { '1135': '480.00', '6900': '4800.00' }], ['gasto', { '1135': '5280.00' }],
    ] as const) {
      const answers = { gasto_vs_activo: 'activo_fijo', food_service_kind: food };
      const p = await planOf(cs, o, answers);
      expect(byAccount(p), food).toEqual({ '1210': '30000.00', '5100': '3000.00', ...vat });
      expect(unfollowed(p, answers, o), food).toBeNull();
    }
  });

  it('its freight goes with it, of any other vendor; answered an expense, neither moves the merchandise', async () => {
    const freight: Concept = { key: '78101800', text: 'Flete', amount: '1000.00' };
    const refused = { gasto_vs_activo: 'activo_fijo', food_service_kind: 'no_deducible' };
    for (const cs of orders([OVEN, freight])) expect(byAccount(await planOf(cs, { form: '04', merchandise: false }, refused))).toEqual({ '1210': '31000.00', '1135': '160.00', '6900': '4800.00' });
    for (const cs of orders([OVEN, { ...SOLD.goods, ieps: undefined }])) {
      expect(byAccount(await planOf(cs, { form: '04', merchandise: true }, { ...refused, gasto_vs_activo: 'gasto' }))).toEqual({ '5100': '3000.00', '1135': '480.00', '6900': '34800.00' });
    }
  });
});

// ============================================================
// Every decision of cfdi-decisions.ts, and whether its answer says what the purchase is. A new one fails here until it says so.
// ============================================================
const SAYS_WHAT_IT_IS: Record<string, 'of its own concepts' | 'no'> = {
  gasto_vs_activo: 'of its own concepts', // an asset or an expense: the ones with an asset key, beside merchandise
  anticipo_o_gasto: 'of its own concepts', // an advance, or a service already received
  food_service_kind: 'of its own concepts', // a meal, a canteen, or no meal
  consumo_restaurante: 'no', // what share of a restaurant meal is deducted
  combustible_efectivo: 'no', // whether fuel paid in cash is deducted
  efectivo_no_deducible: 'no', // how it was paid
  por_cuenta_terceros: 'no', // whose expense it is
  gasto_vs_anticipado: 'no', // in which months it is an expense
  ieps_acreditable: 'no', // where its IEPS goes
  cuenta_ambigua: 'no', // which expense account: the coding of its lines says it
  proveedor_nuevo: 'no', // who sold it
  periodo_cerrado: 'no', // in which period it is posted
  cfdi_cancelado: 'no', // whether the CFDI is in force
};
describe('no decision that is not about what was bought moves the merchandise', () => {
  // Merchandise whose words raise the other questions, 6,000.00 + 480.00 of IEPS, in cash, on behalf of a third party.
  const GOODS: Concept = { key: '10121800', text: 'Licencia anual de asesoría para reventa', amount: '6000.00', ieps: '480.00' };
  const o: Issue = { form: '01', merchandise: true, complement: true };
  it('the table names every decision, and each answer that keeps it an expense leaves it on 5100, alone and with every other, in the entry and on the bill', async () => {
    expect(Object.keys(SAYS_WHAT_IT_IS).sort()).toEqual(DECISIONS.map((d) => d.id).sort());
    const kept: Answers = { efectivo_no_deducible: 'gasto', por_cuenta_terceros: 'gasto', gasto_vs_anticipado: 'gasto', ieps_acreditable: 'costo', cuenta_ambigua: '6100', periodo_cerrado: 'periodo_actual' };
    const asked = (await planOf([GOODS], o)).clasificacion.decisions.map((d) => d.id);
    expect(asked.sort()).toEqual(['cuenta_ambigua', 'efectivo_no_deducible', 'gasto_vs_anticipado', 'ieps_acreditable', 'por_cuenta_terceros']);
    for (const only of [...Object.keys(kept).map((id) => [id]), Object.keys(kept)]) {
      const p = await planOf([GOODS], o, Object.fromEntries(only.map((id) => [id, kept[id]])));
      expect(byAccount(p), only.join()).toEqual({ '5100': '6480.00', '1135': '1036.80' });
      expect(billAccounts(p, [GOODS]), only.join()).toEqual(['5100']);
    }
    const credited = await planOf([GOODS], o, { ...kept, ieps_acreditable: 'acreditable' });
    expect(byAccount(credited)).toEqual({ '5100': '6000.00', '1166': '480.00', '1135': '1036.80' });
  });

  it('an advance for a service already received is an expense, and the merchandise beside it is not', async () => {
    const service: Concept = { key: '84111506', text: 'Anticipo de servicios', amount: '500.00' };
    for (const cs of orders([service, { ...SOLD.goods, ieps: undefined }])) {
      const p = await planOf(cs, { form: '04', merchandise: true }, { anticipo_o_gasto: 'gasto' });
      expect(byAccount(p)).toEqual({ '5100': '3000.00', 'coded-Anticipo de servicios': '500.00', '1135': '560.00' });
      expect(billAccounts(p, cs)).toEqual(cs.map((c) => (c === service ? 'coded-Anticipo de servicios' : '5100')));
    }
  });
});
