import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));

import { classifyXml } from '../../src/services/xml-ingestion/cfdi-classifier.js';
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
  classifyXml(xml, {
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
    const c = await classifyXml(LEASE.replace('RegimenFiscal="606"', 'RegimenFiscal="612"'), {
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
