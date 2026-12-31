import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));

import { classifyXml } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import { acceptedCfdi } from '../helpers/accepted-cfdi.js';
import { ROLE_MAP } from '../../src/services/xml-ingestion/account-roles-seed.js';
import type { LegalParameterInForce } from '../../src/services/jurisdiction/legal-parameters.js';
import { WITHHOLDING_KEYS, type LegalParameterReader } from '../../src/services/xml-ingestion/withholding-law.js';

// ============================================================
// MNE-001-056 · #309: a legal entity withholds 10 % ISR and two thirds of the
// VAT from an individual's fees or lease, with the rates of legal_parameters.
// The law is injected here; the integration spec reads migration 129.
// ============================================================

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', name), 'utf-8');
const FEES = fixture('honorarios-pf-612.xml');
const LEASE = fixture('arrendamiento-pf-606.xml');
const ENTITY_RFC = 'EMP010101AB1';

const LAW: Record<string, string> = {
  [WITHHOLDING_KEYS.professionalFeesIsr]: '0.1000',
  [WITHHOLDING_KEYS.leaseIsr]: '0.1000',
  [WITHHOLDING_KEYS.vatThirds]: '2.0000',
};

function readerOf(law: Record<string, string>, calls: string[] = []): LegalParameterReader {
  return async (key, onDate) => {
    calls.push(`${key}@${onDate}`);
    return {
      jurisdiction: 'MX', key, value: law[key], unit: 'rate', effectiveFrom: '2014-01-01',
      sourceUrl: 'https://example.test/law', sourceNote: null,
    } satisfies LegalParameterInForce;
  };
}

const SEEDED = new Map(Object.entries(ROLE_MAP).map(([role, code]) => [role, { code, name: code }]));
const classify = (xml: string, read: LegalParameterReader, entityRfc = ENTITY_RFC) =>
  classifyXml(acceptedCfdi(xml), {
    entityId: 'e1', entityRfc, roleMap: SEEDED, satStatus: 'vigente', vendorExists: true,
    periodOpen: true, readLegalParameter: read,
  });
const withheld = (c: Awaited<ReturnType<typeof classify>>) =>
  c.lines.filter((l) => l.role.endsWith('_retenido_por_pagar')).map((l) => [l.accountCode, l.credit]);

describe('withholdings on fees and leases, by law', () => {
  it('a lease: 10 % ISR and two thirds of the VAT, each on its own new role account', async () => {
    const calls: string[] = [];
    const c = await classify(LEASE, readerOf(LAW, calls));
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([['2141', 800], ['2142', 853.33]]);
    // The lease rate, not the fees one, read on the CFDI date.
    expect(calls).toEqual([
      `${WITHHOLDING_KEYS.leaseIsr}@2026-08-01`,
      `${WITHHOLDING_KEYS.vatThirds}@2026-08-01`,
    ]);
  });

  it('professional fees: the same figures of the law on 10 000', async () => {
    const c = await classify(FEES, readerOf(LAW));
    expect(c.verdict).toBe('ready');
    expect(withheld(c)).toEqual([['2141', 1000], ['2142', 1066.67]]);
  });

  it('the amounts are the law\'s, not the CFDI\'s: another rate books another figure and holds the entry', async () => {
    const c = await classify(LEASE, readerOf({ ...LAW, [WITHHOLDING_KEYS.leaseIsr]: '0.2000' }));
    expect(withheld(c)).toEqual([['2141', 1600], ['2142', 853.33]]);
    expect(c.verdict).toBe('needs_input');
    expect(c.warnings.join('\n')).toMatch(/ISR 1600\.00 and VAT 853\.33, but the CFDI declares ISR 800\.00/);
  });

  it('without the law in force, nothing is booked: the reader fails closed', async () => {
    const missing: LegalParameterReader = async (key) => {
      throw new Error(`no ${key}`);
    };
    await expect(classify(LEASE, missing)).rejects.toThrow(/no income_tax\.withholding\.lease_rate/);
  });

  it('an individual receiver does not withhold: the law is not read and the CFDI is booked as declared', async () => {
    const calls: string[] = [];
    const xml = LEASE.replace(/EMP010101AB1/g, 'XAXX010101000');
    const c = await classify(xml, readerOf(LAW, calls), 'XAXX010101000');
    expect(calls).toEqual([]);
    expect(withheld(c)).toEqual([['2141', 800], ['2142', 853.33]]);
  });

  it('a 612 sale of goods declaring no ISR withholding is not fees: nothing withheld, and it posts', async () => {
    // MNE-001-148: the same CFDI for legal services is held (fees-without-withholding.spec.ts).
    const calls: string[] = [];
    const goods = FEES.replace(/<cfdi:Retenciones>[\s\S]*?<\/cfdi:Retenciones>/g, '')
      .replace(' TotalImpuestosRetenidos="2066.67"', '')
      .replace('Total="9533.33"', 'Total="11600.00"')
      .replace('ClaveProdServ="80121600"', 'ClaveProdServ="44121600"');
    const c = await classify(goods, readerOf(LAW, calls));
    expect(calls).toEqual([]);
    expect(withheld(c)).toEqual([]);
    expect(c.verdict, c.reason).toBe('ready');
  });
});

// ============================================================
// MNE-001-1397 · The rent of real estate an individual collects is told by its
// concepts (c_ClaveProdServ 801315), not by the regime its CFDI states. LISR
// art. 116 and LIVA art. 1o.-A fr. II a) ask who pays, who collects and for
// what; neither asks the regime.
//
// By hand, on 10,000.00 + 1,600.00: ISR 10,000.00 × 10 % = 1,000.00; VAT
// 1,600.00 × 2 / 3 = 1,066.67. A dwelling carries no VAT (LIVA art. 20 fr. II):
// 1,000.00 alone. In RESICO, 10,000.00 × 1.25 % = 125.00 (LISR art. 113-J).
// ============================================================

describe('MNE-001-1397 · the rent of real estate is told by its concepts', () => {
  const RESICO_LAW = { ...LAW, [WITHHOLDING_KEYS.resicoIsr]: '0.0125' };
  /** The lease fixture at 10,000.00 + 1,600.00 = 11,600.00, declaring no withholding. */
  const rent = (regime: string, over: { key?: string; rfc?: string } = {}) =>
    LEASE.replace(/\s*<cfdi:Retenciones>[\s\S]*?<\/cfdi:Retenciones>/g, '')
      .replace(' TotalImpuestosRetenidos="1653.33"', '')
      .replace('Total="7626.67"', 'Total="11600.00"')
      .replace(/8000\.00/g, '10000.00').replace(/1280\.00/g, '1600.00')
      .replace('RegimenFiscal="606"', `RegimenFiscal="${regime}"`)
      .replace('ClaveProdServ="80131500"', `ClaveProdServ="${over.key ?? '80131500'}"`)
      .replace('RUAL750505KX2', over.rfc ?? 'RUAL750505KX2');
  const dwelling = (regime: string) =>
    rent(regime, { key: '80131501' })
      .replace(/TipoFactor="Tasa" TasaOCuota="0\.160000" Importe="1600\.00"/g, 'TipoFactor="Exento"')
      .replace('TotalImpuestosTrasladados="1600.00"', 'TotalImpuestosTrasladados="0.00"')
      .replace('Total="11600.00"', 'Total="10000.00"');

  it.each(['606', '612', '605', '608', '621', '625'])(
    'regime %s, nothing withheld: held and asked, with 1,000.00 of ISR and 1,066.67 of VAT', async (regime) => {
      const c = await classify(rent(regime, { key: '80131502' }), readerOf(LAW));
      expect(c.verdict).toBe('needs_input');
      expect(c.decisions.map((d) => [d.id, d.severity])).toEqual([['withholding_mismatch', 'blocking']]);
      expect(c.reason).toMatch(/^Withholding by law on a lease CFDI: ISR 1000\.00 and VAT 1066\.67, but the CFDI declares ISR 0\.00 and VAT 0\.00/);
      expect(withheld(c)).toEqual([['2141', 1000], ['2142', 1066.67]]);
    });

  it('a dwelling, exempt from VAT: 1,000.00 of ISR and no VAT', async () => {
    const c = await classify(dwelling('612'), readerOf(LAW));
    expect(c.decisions.map((d) => d.id)).toEqual(['withholding_mismatch']);
    expect(withheld(c)).toEqual([['2141', 1000]]);
  });

  it('a 612 rent that declares the withholding of the law posts, at the lease rate and on the lease account', async () => {
    const calls: string[] = [];
    const byConcept = new Map([...SEEDED, ['isr_retenido_por_pagar:lease', { code: '2144', name: 'leases' }],
      ['isr_retenido_por_pagar:professional_fees', { code: '2145', name: 'fees' }]]);
    const c = await classifyXml(acceptedCfdi(LEASE.replace('RegimenFiscal="606"', 'RegimenFiscal="612"')), {
      entityId: 'e1', entityRfc: ENTITY_RFC, roleMap: byConcept, satStatus: 'vigente', vendorExists: true,
      periodOpen: true, readLegalParameter: readerOf(LAW, calls),
    });
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([['2144', 800], ['2142', 853.33]]);
    expect(calls[0]).toBe(`${WITHHOLDING_KEYS.leaseIsr}@2026-08-01`);
  });

  it('RESICO keeps its 1.25 %: 125.00 of ISR and two thirds of the VAT', async () => {
    const c = await classify(rent('626'), readerOf(RESICO_LAW));
    expect(withheld(c)).toEqual([['2141', 125], ['2142', 1066.67]]);
    expect(c.reason).toMatch(/on a resico CFDI/);
  });

  it.each([
    ['a legal entity collects it', rent('601', { rfc: 'INM900215RN4' })],
    ['a resident abroad collects it (LISR art. 158, not 116)', rent('610')],
    ['it is a hotel night, not a lease of 801315', rent('612', { key: '90111800' })],
  ])('not this withholding when %s: the law is not read and it posts as declared', async (_why, xml) => {
    const calls: string[] = [];
    const c = await classify(xml, readerOf(LAW, calls));
    expect(calls).toEqual([]);
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([]);
  });
});

// ============================================================
// MNE-001-1397 · Which keys of 801315 are real estate, and rent beside another concept.
//
// c_ClaveProdServ: 80131500 to 80131503 lease real estate; 80131505 and 80131506 lease movable goods, and 80131504
// does not say. LISR art. 116 withholds on «inmuebles» alone; LIVA art. 1o.-A fr. II a) on the use of goods, so the
// VAT of the other three is still withheld and their ISR is not asked.
//
// By hand, rent 10,000.00 + 1,600.00 beside maintenance 1,000.00 + 160.00: the rent alone owes 1,000.00 and
// 1,066.67, and that is the floor. Beside consulting 5,000.00 + 800.00 (LISR art. 106): 1,500.00 and 1,600.00.
// ============================================================
describe('MNE-001-1397 · movable goods, and rent beside another concept', () => {
  /** A concept; with its own ISR, it declares its own withholding, two thirds of its VAT included. */
  type Line = [key: string, amount: number, isr?: number];
  /** An individual's CFDI of those concepts at 16 %, withholding those figures on the first one unless each declares its own. */
  const billOf = (lines: Line[], isr = 0, vat = 0, regime = '612') => {
    const own = lines.some((l) => l[2] !== undefined);
    const ownNode = ([, amount, on]: Line) => `<cfdi:Retenciones>${on ? `<cfdi:Retencion Base="${amount.toFixed(2)}" Impuesto="001" TipoFactor="Tasa" TasaOCuota="${(on / amount).toFixed(6)}" Importe="${on.toFixed(2)}"/>` : ''}<cfdi:Retencion Base="${amount.toFixed(2)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.106667" Importe="${(amount * 0.32 / 3).toFixed(2)}"/></cfdi:Retenciones>`;
    const base = lines.reduce((s, l) => s + l[1], 0);
    const two = (n: number) => n.toFixed(2);
    const withheldNode = isr + vat === 0 ? '' : `<cfdi:Retenciones>${isr ? `<cfdi:Retencion Base="${two(base)}" Impuesto="001" TipoFactor="Tasa" TasaOCuota="0.100000" Importe="${two(isr)}"/>` : ''}${vat ? `<cfdi:Retencion Base="${two(base)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.106667" Importe="${two(vat)}"/>` : ''}</cfdi:Retenciones>`;
    const kept = [['001', isr], ['002', vat]].filter(([, amount]) => amount !== 0) as Array<[string, number]>;
    const header = kept.length === 0 ? '' : `<cfdi:Retenciones>${kept.map(([tax, amount]) => `<cfdi:Retencion Impuesto="${tax}" Importe="${two(amount)}"/>`).join('')}</cfdi:Retenciones>`;
    return LEASE.replace(/<cfdi:Conceptos>[\s\S]*<\/cfdi:Conceptos>/, `<cfdi:Conceptos>${lines.map(([key, amount], i) => `
      <cfdi:Concepto ClaveProdServ="${key}" ClaveUnidad="E48" Descripcion="Concepto ${i + 1}" Cantidad="1" ValorUnitario="${two(amount)}" Importe="${two(amount)}" ObjetoImp="02"><cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="${two(amount)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${two(amount * 0.16)}"/></cfdi:Traslados>${own ? ownNode(lines[i]) : i === 0 ? withheldNode : ''}</cfdi:Impuestos></cfdi:Concepto>`).join('')}</cfdi:Conceptos>`)
      .replace('SubTotal="8000.00"', `SubTotal="${two(base)}"`)
      .replace('Total="7626.67"', `Total="${two(base * 1.16 - isr - vat)}"`)
      .replace(/<\/cfdi:Conceptos>\s*<cfdi:Impuestos [\s\S]*?<\/cfdi:Impuestos>/, `</cfdi:Conceptos><cfdi:Impuestos ${kept.length === 0 ? '' : `TotalImpuestosRetenidos="${two(isr + vat)}" `}TotalImpuestosTrasladados="${two(base * 0.16)}">${header}<cfdi:Traslados><cfdi:Traslado Base="${two(base)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${two(base * 0.16)}"/></cfdi:Traslados></cfdi:Impuestos>`)
      .replace('RegimenFiscal="606"', `RegimenFiscal="${regime}"`);
  };
  const run = (xml: string) => classify(xml, readerOf(LAW));

  it.each(['80131504', '80131505', '80131506'])('%s, nothing withheld: the VAT is asked and no ISR', async (key) => {
    const c = await run(billOf([[key, 10000]]));
    expect(c.reason).toMatch(/ISR 0\.00 and VAT 1066\.67, but the CFDI declares ISR 0\.00 and VAT 0\.00/);
    expect(withheld(c)).toEqual([['2142', 1066.67]]);
  });

  it.each([['with no ISR', 0], ['with the ISR it chose to declare', 1000]])('80131506 that withholds its VAT, %s, posts as declared', async (_why, isr) => {
    const c = await run(billOf([['80131506', 10000]], isr, 1066.67));
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([...(isr ? [['2141', isr]] : []), ['2142', 1066.67]]);
  });

  it.each(['80131500', '80131501', '80131502', '80131503'])('%s is real estate: 1,000.00 of ISR', async (key) => {
    expect((await run(billOf([[key, 10000]]))).reason).toMatch(/ISR 1000\.00 and VAT 1066\.67, but/);
  });

  const MIXED: Line[] = [['80131502', 10000], ['80131801', 1000]];
  it.each(['612', '605', '621'])('regime %s, rent beside maintenance with nothing withheld: held at the floor of the rent, 1,000.00 and 1,066.67', async (regime) => {
    const c = await run(billOf(MIXED, 0, 0, regime));
    expect(c.verdict).toBe('needs_input');
    expect(c.decisions.map((d) => d.id)).toEqual(['withholding_mismatch']);
    expect(c.reason).toMatch(/^Withholding by law on a lease CFDI: ISR 1000\.00 and VAT 1066\.67, but the CFDI declares ISR 0\.00 and VAT 0\.00/);
    expect(c.reason).toMatch(/rent 10000\.00 of 11000\.00/);
  });

  it.each([
    ['the floor itself', 1000, 1066.67], ['the whole CFDI', 1100, 1173.33], ['a cent of rounding in each tax', 999.99, 1066.66],
  ])('withheld on %s, it posts as declared', async (_on, isr, vat) => {
    const c = await run(billOf(MIXED, isr, vat));
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([['2141', isr], ['2142', vat]]);
  });

  it('two cents under the floor are held: the maintenance beside the rent rounds nothing of it', async () => {
    for (const [isr, vat] of [[999.98, 1066.67], [1000, 1066.65]]) expect((await run(billOf(MIXED, isr, vat))).verdict).toBe('needs_input');
  });

  it('withheld below the floor in one tax only: held, and the other stands as declared', async () => {
    const c = await run(billOf(MIXED, 900, 1173.33));
    expect(c.verdict).toBe('needs_input');
    expect(withheld(c)).toEqual([['2141', 1000], ['2142', 1173.33]]);
  });

  it('beside consulting under 612, both are withheld on: 1,500.00 and 1,600.00', async () => {
    const c = await run(billOf([['80131502', 10000], ['80101500', 5000]], 1000, 1066.67));
    expect(c.reason).toMatch(/ISR 1500\.00 and VAT 1600\.00, but the CFDI declares ISR 1000\.00 and VAT 1066\.67/);
  });

  it('beside a portable toilet, the VAT of both and the ISR of the rent alone', async () => {
    const c = await run(billOf([['80131502', 10000], ['80131506', 3000]]));
    expect(c.reason).toMatch(/ISR 1000\.00 and VAT 1386\.67, but/);
  });

  it('a resident abroad and a legal entity are not asked', async () => {
    for (const of of [MIXED, [['80131506', 10000], ['80131801', 1000]] as Line[]]) {
      for (const xml of [billOf(of, 0, 0, '610'), billOf(of, 0, 0, '601').replace('RUAL750505KX2', 'INM900215RN4')]) {
        expect((await run(xml)).verdict).toBe('ready');
      }
    }
  });

  // LIVA art. 1o.-A fr. II a): two thirds of the VAT of the lease of goods, whatever is billed beside it. 10,000.00 at 16 % is
  // 1,600.00, so 1,066.67; maintenance 1,000.00 beside it owes nothing by itself. LISR art. 116 is on real estate alone.
  describe('MNE-001-1397 · one lease of movable goods among other concepts owes its VAT', () => {
    const GOODS: Line[] = [['80131506', 10000], ['80131801', 1000]];
    const orders = (of: Line[]) => [of, [...of].reverse()];
    const onCredit = (xml: string) => xml.replace('FormaPago="03" MetodoPago="PUE"', 'FormaPago="99" MetodoPago="PPD"').replace(/FormaPago="\d\d"/, 'FormaPago="99"').replace('MetodoPago="PUE"', 'MetodoPago="PPD"');
    const byCard = (xml: string) => xml.replace(/FormaPago="\d\d"/, 'FormaPago="04"').replace('MetodoPago="PPD"', 'MetodoPago="PUE"');
    const paid: Array<[string, (xml: string) => string]> = [['PPD', onCredit], ['PUE by card', byCard]];
    const of = (of: Line[], key: string) => of.map((l): Line => (l[0] === '80131506' ? [key, l[1], l[2]] : l));

    it.each(paid)('nothing withheld, %s: held in both orders, for the VAT of the goods and no ISR; the rent of premises for both', async (_how, paidBy) => {
      for (const key of ['80131504', '80131505', '80131506']) for (const sold of orders(of(GOODS, key))) for (const regime of ['612', '605', '621']) {
        const c = await run(paidBy(billOf(sold, 0, 0, regime)));
        expect(c.verdict, `${key} ${regime}`).toBe('needs_input');
        expect(c.decisions.map((d) => d.id)).toEqual(['withholding_mismatch']);
        expect(c.reason).toMatch(/^Withholding by law on a lease CFDI: ISR 0\.00 and VAT 1066\.67, but the CFDI declares ISR 0\.00 and VAT 0\.00/);
        expect(c.reason).toMatch(/the VAT, on the 1600\.00 the leased concepts transfer of 1760\.00/);
        expect(withheld(c)).toEqual([['2142', 1066.67]]);
      }
      for (const sold of orders(of(GOODS, '80131502'))) {
        expect((await run(paidBy(billOf(sold)))).reason).toMatch(/ISR 1000\.00 and VAT 1066\.67, but the CFDI declares ISR 0\.00 and VAT 0\.00/);
      }
    });

    it.each([
      ['the VAT of the goods', 0, 1066.67], ['the VAT of the whole CFDI', 0, 1173.33], ['a cent under', 0, 1066.66], ['an ISR it chose to declare', 500, 1066.67],
    ])('withheld %s: it posts as declared, in both orders', async (_what, isr, vat) => {
      for (const sold of orders(GOODS)) for (const [, paidBy] of paid) {
        const c = await run(paidBy(billOf(sold, isr, vat)));
        expect(c.verdict, c.reason).toBe('ready');
        expect(withheld(c)).toEqual([...(isr ? [['2141', isr]] : []), ['2142', vat]]);
      }
    });

    it('two or three cents under the VAT of the goods is held, and so is an ISR withheld with no VAT', async () => {
      for (const sold of orders(GOODS)) for (const [isr, vat] of [[0, 1066.65], [0, 1066.64], [500, 0]]) {
        const c = await run(billOf(sold, isr, vat));
        expect(c.verdict).toBe('needs_input');
        expect(withheld(c)).toEqual([...(isr ? [['2141', isr]] : []), ['2142', 1066.67]]);
      }
    });

    it('beside consulting under 612, the VAT of both and the ISR of the fees alone, on the account of the fees', async () => {
      const fees: Line[] = [['80131506', 10000], ['80101500', 5000]];
      for (const sold of orders(fees)) {
        expect((await run(billOf(sold))).reason).toMatch(/ISR 500\.00 and VAT 1600\.00, but the CFDI declares ISR 0\.00 and VAT 0\.00/);
        const c = await run(billOf(sold, 500, 1600));
        expect(c.verdict, c.reason).toBe('ready');
        expect(withheld(c)).toEqual([['2141', 500], ['2142', 1600]]);
      }
    });

    it('in RESICO too, for the goods and for the premises: 137.50 of ISR on all of it, and the VAT of the lease is the least', async () => {
      const law = readerOf({ ...LAW, [WITHHOLDING_KEYS.resicoIsr]: '0.0125' });
      for (const key of ['80131506', '80131502']) for (const sold of orders(of(GOODS, key))) {
        const none = await classify(billOf(sold, 137.5, 0, '626'), law);
        expect(none.verdict).toBe('needs_input');
        expect(none.reason).toMatch(/on a resico CFDI: ISR 137\.50 and VAT 1066\.67, but the CFDI declares ISR 137\.50 and VAT 0\.00/);
        for (const vat of [1066.67, 1173.33]) {
          const c = await classify(billOf(sold, 137.5, vat, '626'), law);
          expect(c.verdict, c.reason).toBe('ready');
          expect(withheld(c)).toEqual([['2141', 137.5], ['2142', vat]]);
        }
      }
    });

    it('goods given away owe nothing, and maintenance alone is asked nothing', async () => {
      const gift = billOf([['80131801', 1000]]).replace('<cfdi:Conceptos>', '<cfdi:Conceptos><cfdi:Concepto ClaveProdServ="80131506" ClaveUnidad="E48" Descripcion="Equipo" Cantidad="1" ValorUnitario="10000.00" Importe="10000.00" Descuento="10000.00" ObjetoImp="02"><cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="0.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="0.00"/></cfdi:Traslados></cfdi:Impuestos></cfdi:Concepto>')
        .replace('SubTotal="1000.00"', 'SubTotal="11000.00" Descuento="10000.00"');
      for (const xml of [gift, billOf([['80131801', 1000]])]) {
        const c = await run(xml);
        expect(c.verdict, c.reason).toBe('ready');
        expect(withheld(c)).toEqual([]);
      }
    });
  });

  // The accounts of `withholding_accounts_layout = by_concept` (withholding-accounts.ts): ISR on leases 2144 (grouping
  // code 216.03), any other ISR 2145 (216.04). LISR 116 is on the rent and 106 on the fees, so each takes its own.
  describe('MNE-001-1397 · by_concept, each account takes the ISR of its own concepts', () => {
    const BY_CONCEPT = new Map([...SEEDED, ['isr_retenido_por_pagar', { code: '2145', name: 'fees' }],
      ['isr_retenido_por_pagar:lease', { code: '2144', name: 'leases' }]]);
    const byConcept = (xml: string, answers: Record<string, string> = {}, law: Record<string, string> = LAW) =>
      classifyXml(acceptedCfdi(xml), {
        entityId: 'e1', entityRfc: ENTITY_RFC, roleMap: BY_CONCEPT, satStatus: 'vigente', vendorExists: true,
        periodOpen: true, readLegalParameter: readerOf(law), answers,
      });
    const isr = (c: Awaited<ReturnType<typeof classify>>) => withheld(c).filter(([code]) => code !== '2142');
    const CONSULTED: Line[] = [['80131502', 10000], ['80101500', 5000]];

    it.each([
      ['declared concept by concept', billOf([['80131502', 10000, 1000], ['80101500', 5000, 500]], 1500, 1600)],
      ['the consulting first', billOf([['80101500', 5000, 500], ['80131502', 10000, 1000]], 1500, 1600)],
      ['declared whole on one concept, as the law\'s total', billOf(CONSULTED, 1500, 1600)],
    ])('rent 10,000.00 and consulting 5,000.00, %s: 1,000.00 to 2144 and 500.00 to 2145', async (_how, xml) => {
      const c = await byConcept(xml);
      expect(c.verdict, c.reason).toBe('ready');
      expect(isr(c)).toEqual([['2144', 1000], ['2145', 500]]);
    });

    it('each at the rate of its own article: with fees at 20 %, 1,000.00 and 1,000.00', async () => {
      const c = await byConcept(billOf(CONSULTED, 2000, 1600), {}, { ...LAW, [WITHHOLDING_KEYS.professionalFeesIsr]: '0.2000' });
      expect(c.verdict, c.reason).toBe('ready');
      expect(isr(c)).toEqual([['2144', 1000], ['2145', 1000]]);
    });

    it('one account for both keeps one line of 1,500.00', async () => {
      expect(withheld(await run(billOf(CONSULTED, 1500, 1600)))).toEqual([['2141', 1500], ['2142', 1600]]);
    });

    it('cents the issuer rounds stay on the consulting, and both add up to what the CFDI declares', async () => {
      const c = await byConcept(billOf([['80131502', 10000, 1000], ['80101500', 5000, 499.99]], 1499.99, 1600));
      expect(c.verdict, c.reason).toBe('ready');
      expect(isr(c)).toEqual([['2144', 1000], ['2145', 499.99]]);
    });

    it('rent beside maintenance: the floor is all the rent\'s; what the maintenance declares goes to 2145', async () => {
      expect(isr(await byConcept(billOf(MIXED, 1000, 1066.67)))).toEqual([['2144', 1000]]);
      const both = await byConcept(billOf([['80131502', 10000, 1000], ['80131801', 1000, 100]], 1100, 1173.34));
      expect(both.verdict, both.reason).toBe('ready');
      expect(isr(both)).toEqual([['2144', 1000], ['2145', 100]]);
    });

    it('more than the rent owes, with no figure by concept: held, naming the rent\'s 1,000.00', async () => {
      const c = await byConcept(billOf(MIXED, 1100, 1173.33));
      expect(c.verdict).toBe('needs_input');
      expect(c.reason).toMatch(/^The ISR withheld, 1100\.00, is of the rent of real estate and of something else/);
      expect(c.reason).toMatch(/the rent owes 1000\.00 by law/);
    });

    it('recorded as issued, short of the law: what each concept declares, or held when none says', async () => {
      const asIssued = { withholding_mismatch: 'record_as_issued' };
      const stated = await byConcept(billOf([['80131502', 10000, 800], ['80101500', 5000, 400]], 1200, 1600), asIssued);
      expect(stated.verdict, stated.reason).toBe('ready');
      expect(isr(stated)).toEqual([['2144', 800], ['2145', 400]]);
      const silent = await byConcept(billOf(CONSULTED, 1200, 1600), asIssued);
      expect(silent.verdict).toBe('needs_input');
      expect(silent.reason).toMatch(/^The ISR withheld, 1200\.00/);
    });

    // The VAT short of the law is what puts the CFDI under the policy; the ISR in all is the rent's by law, 1,000.00.
    // Read from the law, the whole 1,000.00 went to 2144 whatever the concepts said.
    it.each([
      [900, 100, [['2144', 900], ['2145', 100]]], [800, 200, [['2144', 800], ['2145', 200]]],
      [1050, 100, [['2144', 1050], ['2145', 100]]],
      // On one concept alone the figure is the CFDI's, as issuers write it, and the law's total: all of it the rent's.
      [1000, 0, [['2144', 1000]]], [0, 1000, [['2144', 1000]]],
      // Short of the law on one alone, it is that one's.
      [900, 0, [['2144', 900]]], [0, 700, [['2145', 700]]],
    ] as Array<[number, number, Array<[string, number]>]>)('recorded as issued, the concepts that say %d of the rent and %d of the maintenance are booked so', async (rent, other, booked) => {
      for (const sold of [[['80131502', 10000, rent], ['80131801', 1000, other]], [['80131801', 1000, other], ['80131502', 10000, rent]]] as Line[][]) {
        const xml = billOf(sold, rent + other, 0).replace(/<cfdi:Retencion [^>]*Impuesto="002"[^>]*\/>/g, '');
        const c = await byConcept(xml, { withholding_mismatch: 'record_as_issued' });
        expect(c.verdict, c.reason).toBe('ready');
        expect(isr(c)).toEqual(booked);
      }
    });

    // Two thirds of each concept's VAT, which is what the law asks: the CFDI differs in nothing, and the firm's answer is
    // the same. The ISR went whole to the rent (900 and 100 are its 1,000.00 by law), or was held (1,050 and 100).
    it.each([
      [900, 100, [['2144', 900], ['2145', 100]]], [800, 200, [['2144', 800], ['2145', 200]]],
      [1050, 100, [['2144', 1050], ['2145', 100]]],
      [1000, 0, [['2144', 1000]]], [0, 1000, [['2144', 1000]]],
    ] as Array<[number, number, Array<[string, number]>]>)('recorded as issued with the VAT of the law, %d of the rent and %d of the maintenance are booked the same', async (rent, other, booked) => {
      for (const sold of [[['80131502', 10000, rent], ['80131801', 1000, other]], [['80131801', 1000, other], ['80131502', 10000, rent]]] as Line[][]) {
        const c = await byConcept(billOf(sold, rent + other, 1173.34), { withholding_mismatch: 'record_as_issued' });
        expect(c.verdict, c.reason).toBe('ready');
        expect(withheld(c)).toEqual([...booked, ['2142', 1173.34]]);
      }
    });

    // One figure on one of the two, over what the rent owes: some of it may be the other's, and the CFDI does not say how
    // much. On the rent it waited; on the other concept the same figure went whole to 2145, the rent's 1,000.00 with it.
    // Rent 10,000.00 owes 1,000.00 (125.00 in RESICO), maintenance 11,000.00 nothing, consulting 5,000.00 owes 500.00.
    const RENT = '80131502';
    it.each([
      ['maintenance 11,000.00', '80131801', 11000, 1100, 2240, '612'],
      ['maintenance 11,000.00, with no VAT withheld', '80131801', 11000, 1100, 0, '612'],
      ['maintenance 11,000.00, the 10 % of all', '80131801', 11000, 2100, 2240, '612'],
      ['maintenance 11,000.00, five cents over', '80131801', 11000, 1000.05, 2240, '612'],
      ['consulting 5,000.00', '80101500', 5000, 1200, 1600, '612'],
      ['maintenance 11,000.00 in RESICO', '80131801', 11000, 137.5, 0, '626'],
    ] as Array<[string, string, number, number, number, string]>)('recorded as issued, one ISR over what the rent owes, beside %s: held wherever it is', async (_beside, key, amount, one, vat, regime) => {
      const law = { ...LAW, [WITHHOLDING_KEYS.resicoIsr]: '0.0125' };
      for (const [onRent, onOther] of [[one, 0], [0, one]]) {
        for (const sold of [[[RENT, 10000, onRent], [key, amount, onOther]], [[key, amount, onOther], [RENT, 10000, onRent]]] as Line[][]) {
          const xml = billOf(sold, one, vat, regime);
          const c = await byConcept(vat === 0 ? xml.replace(/<cfdi:Retencion [^>]*Impuesto="002"[^>]*\/>/g, '') : xml, { withholding_mismatch: 'record_as_issued', gasto_vs_activo: 'gasto' }, law);
          expect(c.verdict, `${onRent} and ${onOther}: ${JSON.stringify(isr(c))}`).toBe('needs_input');
          expect(c.reason).toMatch(new RegExp(`^The ISR withheld, ${one.toFixed(2)}, is of the rent of real estate and of something else`));
        }
      }
    });

    it('recorded as issued beside that maintenance, 1,000.00 and 100.00 apart go to 2144 and 2145; over two rents and two maintenances, one figure is held', async () => {
      const asIssued = { withholding_mismatch: 'record_as_issued', gasto_vs_activo: 'gasto' };
      for (const sold of [[[RENT, 10000, 1000], ['80131801', 11000, 100]], [['80131801', 11000, 100], [RENT, 10000, 1000]]] as Line[][]) {
        const c = await byConcept(billOf(sold, 1100, 2240), asIssued);
        expect(c.verdict, c.reason).toBe('ready');
        expect(isr(c)).toEqual([['2144', 1000], ['2145', 100]]);
      }
      const four = (at: number): Line[] => ([[RENT, 6000], [RENT, 4000], ['80131801', 6000], ['80131801', 5000]] as Array<[string, number]>)
        .map(([key, amount], i): Line => [key, amount, i === at ? 1100 : 0]);
      for (const at of [0, 1, 2, 3]) expect((await byConcept(billOf(four(at), 1100, 2240), asIssued)).verdict, String(at)).toBe('needs_input');
    });

    it('without that answer, what the rent declares is the law\'s or the CFDI waits', async () => {
      const over = await byConcept(billOf([['80131502', 10000, 1050], ['80131801', 1000, 100]], 1150, 1173.34));
      expect(over.verdict).toBe('needs_input');
      expect(isr(await byConcept(billOf([['80131502', 10000, 900], ['80131801', 1000, 100]], 1000, 1173.34)))).toEqual([['2144', 1000]]);
    });

    it('recorded as issued, with the ISR on the CFDI alone, the law\'s 1,000.00 is the rent\'s', async () => {
      const c = await byConcept(billOf(MIXED, 1000, 0), { withholding_mismatch: 'record_as_issued' });
      expect(c.verdict, c.reason).toBe('ready');
      expect(isr(c)).toEqual([['2144', 1000]]);
    });

    it('RESICO, rent beside maintenance at 1.25 %: 125.00 to 2144 and 12.50 to 2145; movable goods alone, 2145', async () => {
      const law = { ...LAW, [WITHHOLDING_KEYS.resicoIsr]: '0.0125' };
      const mixed = await byConcept(billOf(MIXED, 137.5, 1066.67, '626'), {}, law);
      expect(mixed.verdict, mixed.reason).toBe('ready');
      expect(isr(mixed)).toEqual([['2144', 125], ['2145', 12.5]]);
      expect(isr(await byConcept(billOf([['80131506', 10000]], 125, 1066.67, '626'), {}, law))).toEqual([['2145', 125]]);
      expect(isr(await byConcept(billOf([['80131502', 10000]], 125, 1066.67, '626'), {}, law))).toEqual([['2144', 125]]);
    });
  });
});
