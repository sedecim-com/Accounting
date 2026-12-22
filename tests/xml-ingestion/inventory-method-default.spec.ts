import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));

import { classifyXml } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import { DEFAULT_THRESHOLDS, type PolicyThresholds } from '../../src/services/xml-ingestion/cfdi-decisions.js';
import { ROLE_MAP } from '../../src/services/xml-ingestion/account-roles-seed.js';
import { getPolicySpec } from '../../src/services/policy/pending-catalog.js';
import { EN as en } from '../../src/i18n/en.js';
import { ES as es } from '../../src/i18n/es.js';
import { seedLawReader } from '../helpers/seed-law-reader.js';

// ============================================================
// Decision review #1508 · lleva_inventarios DEFAULTS TO PERPETUAL AND
// OFFERS THE PERIODIC METHOD.
//
// LISR art. 76 fr. XIV: a company keeps inventory control «conforme al
// sistema de inventarios perpetuos», with variations only as general rules
// allow; RLISR art. 83 is that variation (cost of sales = opening stock +
// net purchases - closing stock, with a year-end count), open by RMF 2026
// rule 3.3.3.2 to lodging, beauty salons and barbershops that provide goods,
// and bread, cakes and canapés; CFF art. 55 fr. IV: presumptive assessment
// when the inventory control is not kept.
//
// Measured on PR #1550's head 401a9ad3: the key offered `perpetuos | directo`
// with default `directo` and the rationale «Asked case by case while
// undefined»; with no answer a CFDI of 25,000.00 (over the 20,000.00
// threshold) was asked `gasto_vs_activo` with only `activo_fijo | gasto`, so
// inventory could not be answered. Now the default is `perpetuos` and the
// same CFDI offers `inventario`; `periodico` posts a merchandise vendor's
// purchase to cost of sales (5100) like `directo`, and the year-end
// adjustment to the count is `annual inventory close`'s (MNE-001-884).
// ============================================================

const GOLDEN = fs.readFileSync(path.resolve(__dirname, '..', 'golden', 'cfdi', 'pue-recibido.xml'), 'utf-8');

/** The golden received PUE CFDI as a purchase of merchandise for `subtotal` + 16 % VAT. */
function merchandise(subtotal: string, vat: string, total: string): string {
  return GOLDEN.replace('SubTotal="3500.00" Total="4060.00"', `SubTotal="${subtotal}" Total="${total}"`)
    .replace('ValorUnitario="3500.00" Importe="3500.00"', `ValorUnitario="${subtotal}" Importe="${subtotal}"`)
    .replace('ClaveProdServ="76111501"', 'ClaveProdServ="50202306"')
    .replace(/Descripcion="[^"]*"/, 'Descripcion="Refrescos surtidos para reventa, 200 cajas"')
    .replace('TotalImpuestosTrasladados="560.00"', `TotalImpuestosTrasladados="${vat}"`)
    .replace(/Base="3500.00"/g, `Base="${subtotal}"`)
    .replace(/Importe="560.00"/g, `Importe="${vat}"`);
}

const OVER = merchandise('25000.00', '4000.00', '29000.00');
const UNDER = merchandise('5000.00', '800.00', '5800.00');

const roleMap = new Map(Object.entries(ROLE_MAP).map(([role, code]) => [role, { code, name: `Cuenta ${code}` }]));
const entityRfc = /<cfdi:Receptor Rfc="([^"]+)"/.exec(GOLDEN)![1];
const base = {
  entityId: 'e1', entityRfc, roleMap, satStatus: 'vigente' as const, vendorExists: true, periodOpen: true,
  readLegalParameter: seedLawReader,
};
const policy = (inventoryPolicy: string): PolicyThresholds => ({ ...DEFAULT_THRESHOLDS, inventoryPolicy });

type Classified = Awaited<ReturnType<typeof classifyXml>>;
const entryOf = (c: Classified) =>
  c.lines.map((l) => `${l.accountCode} ${(l.debit ?? 0).toFixed(2)}/${(l.credit ?? 0).toFixed(2)}`);
const offered = (c: Classified) => c.decisions.find((d) => d.id === 'gasto_vs_activo')?.options.map((o) => o.value);

const SPEC = getPolicySpec('lleva_inventarios')!;

describe('the lleva_inventarios key', () => {
  it('offers perpetuos, periodico and directo, and defaults to perpetuos', () => {
    expect(SPEC.options.map((o) => o.value)).toEqual(['perpetuos', 'periodico', 'directo']);
    expect(SPEC.defaultValue).toBe('perpetuos');
  });

  it('the rationale names LISR art. 76 fr. XIV, in the catalog and in both languages', () => {
    expect(SPEC.defaultRationale).toMatch(/LISR art\. 76 fr\. XIV/);
    expect(en['policy.inventory_method.rationale']).toMatch(/LISR art\. 76 fr\. XIV/);
    expect(es['policy.inventory_method.rationale']).toMatch(/LISR art\. 76 fr\. XIV/);
  });

  it('the periodic option names RLISR art. 83 and RMF rule 3.3.3.2', () => {
    for (const label of [
      SPEC.options.find((o) => o.value === 'periodico')!.label,
      en['policy.inventory_method.option.periodico'],
      es['policy.inventory_method.option.periodico'],
    ]) {
      expect(label).toMatch(/RLISR art\. 83/);
      expect(label).toMatch(/3\.3\.3\.2/);
    }
  });

  it('nothing says «case by case», which the code never did, and perpetuos does not promise a cost on sale', () => {
    for (const text of [SPEC.defaultRationale, SPEC.ifSkipped, en['policy.inventory_method.rationale'], en['policy.inventory_method.if_skipped']]) {
      expect(text).not.toMatch(/case by case/i);
    }
    for (const text of [es['policy.inventory_method.rationale'], es['policy.inventory_method.if_skipped']]) {
      expect(text).not.toMatch(/caso por caso/i);
    }
    expect(SPEC.options[0].label).not.toMatch(/cost on sale/i);
    expect(en['policy.inventory_method.option.perpetuos']).not.toMatch(/cost on sale/i);
    expect(es['policy.inventory_method.option.perpetuos']).not.toMatch(/costo al vender/i);
  });

  it('DEFAULT_THRESHOLDS.inventoryPolicy follows the catalog', () => {
    expect(DEFAULT_THRESHOLDS.inventoryPolicy).toBe(SPEC.defaultValue);
  });
});

describe('with no answer (the default thresholds)', () => {
  it('a merchandise CFDI of 25,000.00, over the 20,000.00 threshold, is held offering inventario', async () => {
    const c = await classifyXml(OVER, base);
    expect(offered(c)).toEqual(['activo_fijo', 'gasto', 'inventario']);
    expect(c.verdict).toBe('needs_input');
  });

  it('a vendor marked as a merchandise supplier is asked at 5,000.00 too, and nothing posts', async () => {
    const c = await classifyXml(UNDER, { ...base, merchandiseVendor: true });
    expect(offered(c)).toEqual(['activo_fijo', 'gasto', 'inventario']);
    expect(c.verdict).toBe('needs_input');
  });
});

describe('lleva_inventarios = periodico', () => {
  it('a vendor marked as a merchandise supplier debits 5100 5,000.00 as purchases of the year, with no question', async () => {
    const c = await classifyXml(UNDER, { ...base, merchandiseVendor: true, thresholds: policy('periodico') });
    expect(entryOf(c)).toEqual(['5100 5000.00/0.00', '1135 800.00/0.00', '2110 0.00/5800.00']);
    expect(c.lines[0].role).toBe('costo_ventas');
    expect(c.decisions.map((d) => d.id)).not.toContain('gasto_vs_activo');
    expect(c.verdict).toBe('ready');
  });

  it('the same vendor at 25,000.00 is not asked either: the amount does not make a purchase an asset', async () => {
    const c = await classifyXml(OVER, { ...base, merchandiseVendor: true, thresholds: policy('periodico') });
    expect(entryOf(c)[0]).toBe('5100 25000.00/0.00');
    expect(c.decisions.map((d) => d.id)).not.toContain('gasto_vs_activo');
  });

  it('an unmarked vendor over the threshold is asked without inventario: the periodic method keeps no 1140 during the year', async () => {
    const c = await classifyXml(OVER, { ...base, thresholds: policy('periodico') });
    expect(offered(c)).toEqual(['activo_fijo', 'gasto']);
  });
});
