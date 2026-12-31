import { describe, it, expect, vi } from 'vitest';
import Decimal from 'decimal.js';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));

import { classifyXml } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import { acceptedCfdi } from '../helpers/accepted-cfdi.js';
import { ROLE_MAP } from '../../src/services/xml-ingestion/account-roles-seed.js';
import type { LegalParameterInForce } from '../../src/services/jurisdiction/legal-parameters.js';
import { WITHHOLDING_KEYS, type LegalParameterReader } from '../../src/services/xml-ingestion/withholding-law.js';

// ============================================================
// MNE-001-1397 · HOW FAR A WITHHOLDING MAY BE FROM THE LAW'S AND STILL BE THE LAW'S, AND WHOSE IT IS.
//
// Anexo 20 (DOF 13-01-2022), Concepto > Impuestos > Retencion > Importe: Base × TasaOCuota, cut or rounded up at the decimals
// it is written with; the header's is the rounding of their sum, and TasaOCuota has six decimals (two thirds of 16 % is
// 0.106667). So a line that withholds may be off by its own cent, and a line that withholds nothing by none: neither the
// number of lines billed beside the rent, nor the number of its own, makes a missing tax a rounding.
//
// By hand: 10 % of the rent of real estate and of fees (LISR 106 and 116), two thirds of their VAT (LIVA 1-A II a).
// ============================================================
interface Line { key: string; amount: string; less?: string; text?: string; rate?: '0.16' | '0.08'; isr?: string; vat?: string }
type Form = 'PPD' | '04';
const FORMS: Form[] = ['PPD', '04'];
const LAW: Record<string, string> = {
  [WITHHOLDING_KEYS.professionalFeesIsr]: '0.1000', [WITHHOLDING_KEYS.leaseIsr]: '0.1000', [WITHHOLDING_KEYS.vatThirds]: '2.0000',
  [WITHHOLDING_KEYS.resicoIsr]: '0.0125', [WITHHOLDING_KEYS.freightVat]: '0.0400',
};
const read: LegalParameterReader = async (key) => ({
  jurisdiction: 'MX', key, value: LAW[key], unit: 'rate', effectiveFrom: '2014-01-01', sourceUrl: 'https://example.test/law', sourceNote: null,
} satisfies LegalParameterInForce);
const readBorderRate = async (key: string) => ({
  jurisdiction: 'MX', key, value: '0.0800', unit: 'rate', effectiveFrom: '2019-01-01', sourceUrl: 'https://example.test/border', sourceNote: null,
});

const D = (v: Decimal.Value) => new Decimal(v);
const add = (ls: readonly Line[], of: (l: Line) => Decimal.Value) => ls.reduce((s, l) => s.plus(of(l)), D(0));
const net = (l: Line) => D(l.amount).minus(l.less ?? 0);
const vatOf = (l: Line) => net(l).times(l.rate ?? '0.16').toDecimalPlaces(6);

/** An individual's CFDI of those lines to a legal entity, its header as Anexo 20 has it: each amount is the rounding of a sum. */
function xml(ls: readonly Line[], form: Form, regime = '612', rfc = 'RUAL750505KX2'): string {
  const [subtotal, less, isr, vatWithheld] = [add(ls, (l) => l.amount), add(ls, (l) => l.less ?? 0), add(ls, (l) => l.isr ?? 0), add(ls, (l) => l.vat ?? 0)].map((d) => d.toDecimalPlaces(2));
  const rates = [...new Set(ls.map((l) => l.rate ?? '0.16'))].map((rate) => {
    const of = ls.filter((l) => (l.rate ?? '0.16') === rate);
    return { rate, base: add(of, net).toDecimalPlaces(2), vat: add(of, vatOf).toDecimalPlaces(2) };
  });
  const vat = rates.reduce((s, r) => s.plus(r.vat), D(0));
  const kept = isr.plus(vatWithheld);
  const own = (l: Line) => [['001', l.isr], ['002', l.vat]].filter(([, amount]) => amount !== undefined && !D(amount).isZero())
    .map(([tax, amount]) => `<cfdi:Retencion Base="${net(l).toString()}" Impuesto="${tax}" TipoFactor="Tasa" TasaOCuota="0.100000" Importe="${amount}"/>`).join('');
  const total = [['001', isr], ['002', vatWithheld]].filter(([, amount]) => !(amount as Decimal).isZero())
    .map(([tax, amount]) => `<cfdi:Retencion Impuesto="${tax as string}" Importe="${(amount as Decimal).toFixed(2)}"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Serie="R" Folio="1" Fecha="2026-08-20T10:00:00" ${form === 'PPD' ? 'FormaPago="99" MetodoPago="PPD"' : 'FormaPago="04" MetodoPago="PUE"'} TipoDeComprobante="I" Moneda="MXN" SubTotal="${subtotal.toFixed(2)}" ${less.isZero() ? '' : `Descuento="${less.toFixed(2)}" `}Total="${subtotal.minus(less).plus(vat).minus(kept).toFixed(2)}" LugarExpedicion="06600">
<cfdi:Emisor Rfc="${rfc}" Nombre="Emisor" RegimenFiscal="${regime}"/><cfdi:Receptor Rfc="EMP010101AB1" Nombre="Demo" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
<cfdi:Conceptos>${ls.map((l) => `<cfdi:Concepto ClaveProdServ="${l.key}" ClaveUnidad="E48" Descripcion="${l.text ?? 'Concepto'}" Cantidad="1" ValorUnitario="${l.amount}" Importe="${l.amount}" ${l.less ? `Descuento="${l.less}" ` : ''}ObjetoImp="02"><cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="${net(l).toString()}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="${l.rate ?? '0.16'}0000" Importe="${vatOf(l).toFixed(6)}"/></cfdi:Traslados>${own(l) ? `<cfdi:Retenciones>${own(l)}</cfdi:Retenciones>` : ''}</cfdi:Impuestos></cfdi:Concepto>`).join('')}</cfdi:Conceptos>
<cfdi:Impuestos ${kept.isZero() ? '' : `TotalImpuestosRetenidos="${kept.toFixed(2)}" `}TotalImpuestosTrasladados="${vat.toFixed(2)}">${total ? `<cfdi:Retenciones>${total}</cfdi:Retenciones>` : ''}<cfdi:Traslados>${rates.map((r) => `<cfdi:Traslado Base="${r.base.toFixed(2)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="${r.rate}0000" Importe="${r.vat.toFixed(2)}"/>`).join('')}</cfdi:Traslados></cfdi:Impuestos>
<cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="13970000-1397-4397-8397-139700001397" FechaTimbrado="2026-08-20T10:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/></cfdi:Complemento></cfdi:Comprobante>`;
}

const SEEDED = new Map(Object.entries(ROLE_MAP).map(([role, code]) => [role, { code, name: code }]));
/** `withholding_accounts_layout = by_concept`: ISR on leases 2144, any other 2145. */
const BY_CONCEPT = new Map([...SEEDED, ['isr_retenido_por_pagar', { code: '2145', name: 'fees' }], ['isr_retenido_por_pagar:lease', { code: '2144', name: 'leases' }]]);
interface Of { regime?: string; rfc?: string; answers?: Record<string, string>; roleMap?: typeof SEEDED }
const run = (ls: readonly Line[], form: Form, { regime, rfc, answers = {}, roleMap = SEEDED }: Of = {}) =>
  classifyXml(acceptedCfdi(xml(ls, form, regime, rfc)), {
    entityId: 'e1', entityRfc: 'EMP010101AB1', roleMap, satStatus: 'vigente', vendorExists: true, periodOpen: true, readLegalParameter: read, readBorderRate,
    answers: { gasto_vs_activo: 'gasto', ...answers },
  });
type Run = Awaited<ReturnType<typeof run>>;
const withheld = (c: Run) => c.lines.filter((l) => l.role.endsWith('_retenido_por_pagar')).map((l) => [l.accountCode, l.credit]);
const isHeld = (c: Run) => c.verdict === 'needs_input' && c.decisions.some((d) => d.id === 'withholding_mismatch');
const orders = (group: readonly Line[], beside: readonly Line[]) => [[...group, ...beside], [...beside, ...group]];
const times = (n: number, line: Line): Line[] => Array.from({ length: n }, () => line);

const GOODS = '80131506';
const PREMISES = '80131502';
const MAINTENANCE = '80131801';

// Rent 10.00 + 1.60: two thirds of 1.60 is 1.07, and 10 % of 10.00 is 1.00. Maintenance owes neither.
describe('MNE-001-1397 · what is billed beside the rent excuses nothing of it', () => {
  const BESIDE: Array<[string, Line[]]> = [
    ['one line of 106.00', [{ key: MAINTENANCE, amount: '106.00' }]], ['105 lines', [...times(104, { key: MAINTENANCE, amount: '1.00' }), { key: MAINTENANCE, amount: '2.00' }]],
    ['106 lines of 1.00', times(106, { key: MAINTENANCE, amount: '1.00' })], ['1,060 lines of 0.10', times(1060, { key: MAINTENANCE, amount: '0.10' })],
  ];
  it.each(BESIDE.flatMap(([how, beside]) => FORMS.map((form) => [how, form, beside] as const)))('beside maintenance in %s, %s, nothing withheld: held for the whole tax, and the right one posts', async (_how, form, beside) => {
    for (const [key, isr] of [[GOODS, 0], [PREMISES, 1]] as const) {
      for (const ls of orders([{ key, amount: '10.00' }], beside)) {
        const none = await run(ls, form);
        expect(isHeld(none), key).toBe(true);
        expect(none.reason).toMatch(new RegExp(`ISR ${isr}\\.00 and VAT 1\\.07, but the CFDI declares ISR 0\\.00 and VAT 0\\.00`));
        expect(withheld(none)).toEqual([...(isr ? [['2141', 1]] : []), ['2142', 1.07]]);
      }
      for (const ls of orders([{ key, amount: '10.00', vat: '1.07', ...(isr ? { isr: '1.00' } : {}) }], beside)) {
        const right = await run(ls, form);
        expect(right.verdict, right.reason).toBe('ready');
        expect(withheld(right)).toEqual([...(isr ? [['2141', 1]] : []), ['2142', 1.07]]);
      }
    }
  });

  it.each(BESIDE)('two cents short beside maintenance in %s is held, one is not', async (_how, beside) => {
    for (const [vat, held] of [['1.05', true], ['1.06', false], ['1.08', false]] as const) {
      for (const ls of orders([{ key: GOODS, amount: '10.00', vat }], beside)) expect(isHeld(await run(ls, 'PPD')), vat).toBe(held);
    }
  });

  // By concept, ISR 1,001.00 stated on the rent alone: a peso over the 1,000.00 it owes, and whose it is nobody says.
  it('by_concept, one ISR of 1,001.00 over a rent of 10,000.00 is held beside maintenance of 99.00 in one line and in 99', async () => {
    const rent = (isr: string): Line => ({ key: PREMISES, amount: '10000.00', isr, vat: '1066.67' });
    for (const beside of [[{ key: MAINTENANCE, amount: '99.00' }], times(99, { key: MAINTENANCE, amount: '1.00' })]) for (const form of FORMS) {
      for (const ls of orders([rent('1001.00')], beside)) for (const answers of [{}, { withholding_mismatch: 'record_as_issued' }] as Array<Record<string, string>>) {
        const c = await run(ls, form, { roleMap: BY_CONCEPT, answers });
        expect(c.verdict).toBe('needs_input');
        expect(c.reason).toMatch(/^The ISR withheld, 1001\.00, is of the rent of real estate and of something else/);
      }
      for (const ls of orders([rent('1000.00')], beside)) expect(withheld(await run(ls, form, { roleMap: BY_CONCEPT }))).toEqual([['2144', 1000], ['2142', 1066.67]]);
    }
  });

  // 833.35 owes 83.335: at the cent 83.34, 1,000.08 in twelve for the 1,000.02 of the law. 33.35 of maintenance states 3.34.
  it('by_concept, each account takes what its own lines state, whatever number they are; one line of rent short of its own holds it', async () => {
    const rent: Line = { key: PREMISES, amount: '833.35', isr: '83.34', vat: '88.89' };
    const upkeep: Line = { key: MAINTENANCE, amount: '33.35', isr: '3.34', vat: '3.56' };
    for (const n of [1, 12]) for (const m of [1, 40]) for (const form of FORMS) for (const ls of orders(times(n, rent), times(m, upkeep))) {
      const c = await run(ls, form, { roleMap: BY_CONCEPT });
      expect(c.verdict, c.reason).toBe('ready');
      expect(withheld(c).slice(0, 2)).toEqual([['2144', D('83.34').times(n).toNumber()], ['2145', D('3.34').times(m).toNumber()]]);
    }
    for (const ls of orders([...times(11, rent), { ...rent, isr: '80.00' }], times(40, upkeep))) {
      expect((await run(ls, 'PPD', { roleMap: BY_CONCEPT })).reason).toMatch(/^The ISR withheld, 1130\.34, is of the rent/);
    }
  });

  it('nor do its own lines: a rent of 40.00 in a thousand lines of 0.04, each of them under half a cent of tax, owes 4.00 and 4.27', async () => {
    for (const ls of [[{ key: PREMISES, amount: '40.00' }], times(1000, { key: PREMISES, amount: '0.04' })]) {
      const c = await run(ls, 'PPD');
      expect(isHeld(c)).toBe(true);
      expect(withheld(c)).toEqual([['2141', 4], ['2142', 4.27]]);
    }
    // 0.01 of each 0.14 is the cut of its 0.014, and 10.00 in all of the 14.00 it owes: that is another rate and not a rounding.
    expect(isHeld(await run(times(1000, { key: PREMISES, amount: '0.14', isr: '0.01', vat: '0.014933' }), 'PPD'))).toBe(true);
  });

  it('a rent that one of its lines leaves with nothing withheld is held, however many state theirs', async () => {
    const line: Line = { key: PREMISES, amount: '100.00', isr: '10.00', vat: '10.67' };
    for (const last of [{ key: PREMISES, amount: '5.00' }, { key: PREMISES, amount: '5.00', isr: '0.50' }, { key: PREMISES, amount: '5.00', vat: '0.53' }]) {
      expect(isHeld(await run([...times(200, line), last], 'PPD'))).toBe(true);
      expect(isHeld(await run([last, ...times(200, line)], '04'))).toBe(true);
    }
    expect((await run([...times(200, line), { key: PREMISES, amount: '5.00', isr: '0.50', vat: '0.53' }], 'PPD')).verdict).toBe('ready');
    // 20.00 more of rent with nothing withheld, 2.00 of the 102.00 it owes, in one line and in five hundred of 0.04.
    const thousand: Line = { key: PREMISES, amount: '1000.00', isr: '100.00', vat: '106.67' };
    for (const silent of [[{ key: PREMISES, amount: '20.00' }], times(500, { key: PREMISES, amount: '0.04' })]) {
      for (const ls of orders([thousand], silent)) expect(isHeld(await run(ls, 'PPD'))).toBe(true);
      for (const ls of orders([thousand], silent.map((l) => ({ ...l, isr: D(l.amount).times('0.1').toString(), vat: D(l.amount).times('0.106667').toDecimalPlaces(6).toString() })))) {
        expect((await run(ls, 'PPD')).verdict).toBe('ready');
      }
    }
    // Withholding nothing is no rounding of a cent owed either.
    expect(isHeld(await run([{ key: PREMISES, amount: '0.10' }], 'PPD'))).toBe(true);
    expect((await run([{ key: PREMISES, amount: '0.10', isr: '0.01', vat: '0.01' }], 'PPD')).verdict).toBe('ready');
  });
});

// ============================================================
// The oracle. It writes the withholding of a rent the ways an issuer writes the right one and the ways it is wrong, splits the
// rent and what is billed beside it at random, and knows the answer from how it wrote it: never from the program.
// ============================================================
/** Numbers that repeat (mulberry32), so a red run is the same run again. */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
type Writes = (net: Decimal, rate: string) => Decimal;
const RIGHT: Array<[string, Writes]> = [
  ['six decimals', (n, r) => n.times(r).toDecimalPlaces(6)], ['the nearest cent', (n, r) => n.times(r).toDecimalPlaces(2)],
  ['cut at the cent', (n, r) => n.times(r).toDecimalPlaces(2, Decimal.ROUND_DOWN)], ['rounded up', (n, r) => n.times(r).toDecimalPlaces(2, Decimal.ROUND_UP)],
];
/** Each is far from the law's by two cents at least on 100.00. */
const WRONG: Array<[string, Writes]> = [
  ['nothing', () => D(0)], ['nine tenths of it', (n, r) => n.times(r).times('0.9').toDecimalPlaces(2)],
  ['another rate: 10 % of VAT, or 10.6667 % of ISR', (n, r) => n.times(r === '0.1' ? '0.106667' : '0.1').toDecimalPlaces(2)],
  ['one part in a hundred more', (n, r) => n.times(r).times('1.01').toDecimalPlaces(2)],
];

describe('MNE-001-1397 · the verdict is of the amounts, not of how many lines carry them', () => {
  const split = (random: () => number, cents: number, n: number): string[] => {
    // No part under 5.00, so that the cent of a line is a rounding of what it withholds and shows a rate a hundredth apart in all.
    const cuts = Array.from({ length: n - 1 }, () => Math.floor(random() * (cents - n * 500))).sort((a, b) => a - b);
    return [...cuts, cents - n * 500].map((cut, i) => D(cut - (i === 0 ? 0 : cuts[i - 1]) + 500).div(100).toFixed(2));
  };
  /** Those amounts are what each line bills: some at 8 %, whose two thirds are written 0.053333, and some after a discount of 7.00. */
  const write = (parts: string[], key: string, isr: Writes, vat: Writes, border: boolean, less: boolean): Line[] => parts.map((amount) => ({
    key, amount: less ? D(amount).plus(7).toFixed(2) : amount, ...(less ? { less: '7.00' } : {}), ...(border ? { rate: '0.08' as const } : {}),
    vat: vat(D(amount), border ? '0.053333' : '0.106667').toString(), ...(key === PREMISES ? { isr: isr(D(amount), '0.1').toString() } : {}),
  }));

  // 240 rents for each form of payment, ten in each case: the CI measures the coverage of the whole sweep.
  const TENS = FORMS.flatMap((form) => Array.from({ length: 24 }, (_, ten): [typeof form, number] => [form, ten]));
  it.each(TENS)('%s, ten rents of the draw %i, each in one line and in several, beside something else in none, one and many', async (form, ten) => {
    const random = seeded((form === 'PPD' ? 1397 : 20261231) + ten);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)];
    for (let i = 0; i < 10; i += 1) {
      const cents = 10000 + Math.floor(random() * 9000000);
      const key = pick([GOODS, PREMISES]);
      const [good, right] = pick(RIGHT);
      const [bad, wrong] = pick(WRONG);
      const some = Math.floor(random() * 3) + 1;
      const [border, less] = [random() < 0.3, random() < 0.3];
      for (const n of [1, 2 + Math.floor(random() * 18)]) for (const beside of [[], [{ key: MAINTENANCE, amount: '60.00' }], times(60, { key: MAINTENANCE, amount: '1.00' })]) {
        const parts = split(random, cents, n);
        const at = `case ${ten}.${i}: ${key} ${cents} cents in ${n} beside ${beside.length}${border ? ' at 8 %' : ''}`;
        const ok = await run(pick(orders(write(parts, key, right, right, border, less), beside)), form, { regime: key === GOODS ? '612' : pick(['612', '605']) });
        expect(ok.verdict, `${at}, ${good}: ${ok.reason}`).toBe('ready');
        // Wrong in the VAT, in the ISR, or in both.
        const isr = key === PREMISES && some !== 1 ? wrong : right;
        const no = await run(pick(orders(write(parts, key, isr, some === 2 && key === PREMISES ? right : wrong, border, less), beside)), form);
        // More than the rent owes is not told from what is withheld on the rest, when there is a rest: the law sets the least.
        const isrMore = key === PREMISES && some !== 1 && (bad.startsWith('one part') || bad.startsWith('another'));
        const vatMore = (some !== 2 || key === GOODS) && (bad.startsWith('one part') || (border && bad.startsWith('another')));
        const vatLess = (some !== 2 || key === GOODS) && !vatMore;
        if (beside.length > 0 && (isrMore || vatMore) && !vatLess) continue;
        expect(isHeld(no), `${at}, ${bad}`).toBe(true);
      }
    }
  });

  it('stated whole on one of its lines, by the law or at the 0.106667 of the CFDI, it posts in one line and in twelve; two cents off neither', async () => {
    // 60,000.00: 6,000.00 of ISR; two thirds of 9,600.00 is 6,400.00, and at 0.106667 it is 6,400.02.
    const rent = (n: number, vat: string): Line[] => Array.from({ length: n }, (_, i): Line => ({ key: PREMISES, amount: D(60000).div(n).toFixed(2), ...(i === 0 ? { isr: '6000.00', vat } : {}) }));
    for (const n of [1, 12]) for (const beside of [[], times(40, { key: MAINTENANCE, amount: '1.00' })]) {
      for (const vat of ['6400.00', '6400.02', '6399.99']) expect((await run([...rent(n, vat), ...beside], 'PPD')).verdict, `${n} ${vat}`).toBe('ready');
      expect(isHeld(await run([...rent(n, '6399.98'), ...beside], 'PPD')), String(n)).toBe(true);
    }
  });

  it('fees of 612, a lessor of 606, RESICO and freight: lines rounded one by one post, and a tax left out of one does not', async () => {
    const amounts = ['33.35', '47.77', '101.09', '250.55', '19.99', '77.77', '12.35', '60.05'];
    const of = (key: string, isr: string | null, vat: string | null): Line[] => amounts.map((amount) => ({
      key, amount, ...(isr ? { isr: D(amount).times(isr).toFixed(2) } : {}), ...(vat ? { vat: D(amount).times(vat).toFixed(2) } : {}),
    }));
    const kinds: Array<[string, Line[], Of]> = [
      ['fees', of('80101500', '0.1', '0.106667'), {}], ['lessor', of(MAINTENANCE, '0.1', '0.106667'), { regime: '606' }],
      ['RESICO goods', of('44121600', '0.0125', null), { regime: '626' }], ['RESICO fees', of('80101500', '0.0125', '0.106667'), { regime: '626' }],
      ['freight', of('78101802', null, '0.04'), { regime: '601', rfc: 'TCA010101AB2' }],
    ];
    for (const [kind, ls, how] of kinds) {
      const right = await run(ls, 'PPD', how);
      expect(right.verdict, `${kind}: ${right.reason}`).toBe('ready');
      for (const tax of ['isr', 'vat'] as const) {
        if (ls[3][tax] === undefined) continue;
        expect(isHeld(await run(ls.map((l, i) => (i === 3 ? { ...l, [tax]: undefined } : l)), 'PPD', how)), `${kind} ${tax}`).toBe(true);
      }
    }
  });
});

// c_ClaveProdServ 84111506 («Servicios de facturación») is the key of an advance (Anexo 20 filling guide, appendix 6), which may be for goods. 1,600.00 × 2 / 3 =
// 1,066.67 of the lease; consulting of 1,000.00 owes 100.00 and 106.67 more.
describe('MNE-001-1397 · the key of an advance says nothing of a fee', () => {
  const answers = { anticipo_o_gasto: 'gasto' };
  const lease = (own: Partial<Line> = {}): Line => ({ key: GOODS, amount: '10000.00', vat: '1066.67', ...own });
  const other = (key: string, text: string, own: Partial<Line> = {}): Line => ({ key, amount: '1000.00', text, ...own });

  it('beside a lease that withholds its own VAT, an advance for merchandise asks nothing more; consulting asks both', async () => {
    for (const form of FORMS) for (const text of ['Anticipo del bien o servicio', 'Mercancia']) {
      for (const ls of orders([lease()], [other('84111506', text)])) {
        const c = await run(ls, form, { answers });
        expect(c.verdict, c.reason).toBe('ready');
        expect(withheld(c)).toEqual([['2142', 1066.67]]);
      }
      expect((await run([other('84111506', text)], form, { answers })).verdict).toBe('ready');
    }
    for (const form of FORMS) for (const text of ['Consultoria', 'Anticipo de consultoria']) for (const ls of orders([lease()], [other('80101500', text)])) {
      const c = await run(ls, form, { answers });
      expect(isHeld(c)).toBe(true);
      expect(c.reason).toMatch(/ISR 100\.00 and VAT 1173\.33, but the CFDI declares ISR 0\.00 and VAT 1066\.67/);
    }
  });

  it('the lease beside it is still asked for, and what the CFDI withholds on the advance stands', async () => {
    for (const ls of orders([lease({ vat: undefined })], [other('84111506', 'Anticipo del bien o servicio')])) {
      expect((await run(ls, 'PPD', { answers })).reason).toMatch(/ISR 0\.00 and VAT 1066\.67, but the CFDI declares ISR 0\.00 and VAT 0\.00/);
    }
    for (const ls of orders([lease()], [other('84111506', 'Anticipo del bien o servicio', { isr: '100.00', vat: '106.67' })])) {
      const c = await run(ls, 'PPD', { answers });
      expect(c.verdict, c.reason).toBe('ready');
      expect(withheld(c)).toEqual([['2141', 100], ['2142', 1173.34]]);
    }
  });

  it('in RESICO: 1.25 % of it all, and the VAT of the lease or of the fees beside it alone', async () => {
    const resico = { regime: '626', answers };
    const advance = (own: Partial<Line> = {}) => other('84111506', 'Anticipo del bien o servicio', { isr: '12.50', ...own });
    for (const of of [lease({ isr: '125.00' }), { ...lease({ isr: '125.00' }), key: '80101500' }]) {
      for (const ls of orders([of], [advance()])) expect((await run(ls, 'PPD', resico)).verdict).toBe('ready');
      for (const ls of orders([{ ...of, vat: undefined }], [advance()])) expect((await run(ls, 'PPD', resico)).reason).toMatch(/ISR 137\.50 and VAT 1066\.67, but/);
    }
    for (const vat of [undefined, '106.67']) expect((await run([advance({ vat })], 'PPD', resico)).verdict, String(vat)).toBe('ready');
  });

  // 81102401 builds power lines and 81101711 makes electronic components: a business (Código de Comercio art. 75 fr. VI and VII,
  // CFF art. 16), so no personal service (LIVA art. 14, last paragraph), under the family of engineering.
  it('nor do the two keys of the engineering family that build and that manufacture; the engineering beside them does', async () => {
    for (const key of ['81102401', '81101711']) {
      for (const ls of orders([lease()], [other(key, 'Obra')])) expect((await run(ls, 'PPD')).verdict, key).toBe('ready');
      expect((await run([other(key, 'Obra')], 'PPD')).verdict, key).toBe('ready');
    }
    for (const key of ['81101500', '81102400', '81101700']) expect(isHeld(await run([lease(), other(key, 'Proyecto')], 'PPD')), key).toBe(true);
  });
});

// Anexo 20, Traslados > Traslado > Importe: the header states the VAT of each rate apart, each the rounding of its own sum.
// Lodging 100.03 at 8 % is 8.0024 and a bar 10.02 at 16 % is 1.6032: 8.00 + 1.60, and not the 9.61 of the two together.
describe('MNE-001-1435 · the VAT of two rates is rounded rate by rate, as the header states it', () => {
  const entry = async (ls: Line[], form: Form) => {
    const c = await run(ls, form, { regime: '601', rfc: 'PRO010101AB1' });
    const side = (of: 'debit' | 'credit') => c.lines.reduce((s, l) => s.plus(l[of] ?? 0), D(0)).toFixed(2);
    return { c, debits: side('debit'), credits: side('credit') };
  };
  it.each([['100.03', '10.02', '119.65', '8.00'], ['100.07', '10.04', '119.73', '8.01']])('lodging of %s at the border rate and a bar of %s at the general one: it balances at %s, with %s of VAT of the lodging', async (lodging, bar, total, vat) => {
    for (const form of FORMS) for (const ls of orders([{ key: '90111800', amount: lodging, rate: '0.08' }], [{ key: '90101502', amount: bar }])) {
      const { c, debits, credits } = await entry(ls, form);
      expect(c.verdict, c.reason).toBe('ready');
      expect([debits, credits]).toEqual([total, total]);
      expect(c.lines.filter((l) => /VAT/.test(l.description ?? '') && l.role.startsWith('iva_')).map((l) => l.debit?.toFixed(2))).toEqual([vat]);
    }
  });

  it('any two amounts at the two rates balance, a sale of ours too', async () => {
    const random = seeded(1435);
    for (let i = 0; i < 300; i += 1) {
      const [a, b] = [0, 0].map(() => D(Math.floor(random() * 50000) + 1).div(100).toFixed(2));
      const { c, debits, credits } = await entry([{ key: '90111800', amount: a, rate: '0.08' }, { key: '44121600', amount: b }], FORMS[i % 2]);
      expect([c.verdict, debits], `${a} at 8 % and ${b} at 16 %: ${c.reason}`).toEqual(['ready', credits]);
    }
    const sale = await classifyXml(acceptedCfdi(xml([{ key: '90111800', amount: '100.03', rate: '0.08' }, { key: '44121600', amount: '10.02' }], '04', '601', 'PRO010101AB1')), {
      entityId: 'e1', entityRfc: 'PRO010101AB1', roleMap: SEEDED, satStatus: 'vigente', vendorExists: true, periodOpen: true, readLegalParameter: read, readBorderRate, borderRegion: { region: 'northern', from: '2026-01-01' },
    });
    expect(sale.lines.find((l) => l.role === 'iva_trasladado')?.credit).toBe(9.6);
    expect(sale.verdict, sale.reason).toBe('ready');
  });
});
