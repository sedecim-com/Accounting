import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));

import { classifyXml } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import { DEFAULT_THRESHOLDS, type PolicyThresholds } from '../../src/services/xml-ingestion/cfdi-decisions.js';
import { ROLE_MAP } from '../../src/services/xml-ingestion/account-roles-seed.js';
import { seedLawReader } from '../helpers/seed-law-reader.js';

// ============================================================
// Decision review #1508 · A MERCHANDISE PURCHASE BELOW THE CAPITALIZATION
// THRESHOLD NO LONGER POSTS TO ADMINISTRATIVE EXPENSES.
//
// LISR art. 76 fr. XIV: a persona moral keeps inventory control under the
// perpetual system; LISR art. 39: the cost of goods sold is deducted in the
// year of the sale; Anexo 24, código agrupador 501: cost of sales.
//
// Measured on develop f89ea9a4: with lleva_inventarios = perpetuos, a received
// CFDI of 5,000.00 + 800.00 = 5,800.00 from a vendor of merchandise is never
// asked `gasto_vs_activo` (only 20,000.00 or a fixed-asset key raise it) and
// posts DR 6100 5,000.00 «Gastos de Administración»; under directo too. Now
// the vendor says it supplies merchandise for resale: under perpetuos the
// question is raised whatever the amount, with `inventario` on offer, and
// answered it debits 1140 5,000.00; under directo the same CFDI debits 5100
// «Costo de Ventas» 5,000.00. The role map is the seed's own (account-roles-seed.ts).
// ============================================================

const GOLDEN = fs.readFileSync(path.resolve(__dirname, '..', 'golden', 'cfdi', 'pue-recibido.xml'), 'utf-8');

/** The golden received PUE CFDI as a purchase of merchandise: 5,000.00 + 800.00 = 5,800.00. */
const MERCHANDISE = GOLDEN.replace('SubTotal="3500.00" Total="4060.00"', 'SubTotal="5000.00" Total="5800.00"')
  .replace('ValorUnitario="3500.00" Importe="3500.00"', 'ValorUnitario="5000.00" Importe="5000.00"')
  .replace('ClaveProdServ="76111501"', 'ClaveProdServ="50202306"')
  .replace(/Descripcion="[^"]*"/, 'Descripcion="Refrescos surtidos para reventa, 200 cajas"')
  .replace('TotalImpuestosTrasladados="560.00"', 'TotalImpuestosTrasladados="800.00"')
  .replace(/Base="3500.00"/g, 'Base="5000.00"')
  .replace(/Importe="560.00"/g, 'Importe="800.00"');

const roleMap = new Map(Object.entries(ROLE_MAP).map(([role, code]) => [role, { code, name: `Cuenta ${code}` }]));
const entityRfc = /<cfdi:Receptor Rfc="([^"]+)"/.exec(GOLDEN)![1];
const policy = (inventoryPolicy: string): PolicyThresholds => ({ ...DEFAULT_THRESHOLDS, inventoryPolicy });

const classify = (inventoryPolicy: string, extra: Record<string, unknown> = {}) =>
  classifyXml(MERCHANDISE, {
    entityId: 'e1', entityRfc, roleMap, satStatus: 'vigente', vendorExists: true, periodOpen: true,
    readLegalParameter: seedLawReader, thresholds: policy(inventoryPolicy), ...extra,
  });

const entryOf = (c: Awaited<ReturnType<typeof classify>>) =>
  c.lines.map((l) => `${l.accountCode} ${(l.debit ?? 0).toFixed(2)}/${(l.credit ?? 0).toFixed(2)}`);

describe('a vendor that supplies merchandise for resale, under lleva_inventarios = perpetuos', () => {
  it('5,000.00 is held on gasto_vs_activo with the inventario option, below the 20,000.00 threshold', async () => {
    const c = await classify('perpetuos', { merchandiseVendor: true });
    const d = c.decisions.find((x) => x.id === 'gasto_vs_activo');
    expect(d?.options.map((o) => o.value)).toEqual(['activo_fijo', 'gasto', 'inventario']);
    expect(d?.context).toMatch(/merchandise for resale/);
    expect(c.verdict).toBe('needs_input');
  });

  it('answered inventario it debits 1140 5,000.00, not 6100', async () => {
    const c = await classify('perpetuos', { merchandiseVendor: true, answers: { gasto_vs_activo: 'inventario' } });
    // 5,000.00 to inventory + 800.00 of VAT pending until paid = 5,800.00 owed.
    expect(entryOf(c)).toEqual(['1140 5000.00/0.00', '1135 800.00/0.00', '2110 0.00/5800.00']);
    expect(c.verdict).toBe('ready');
  });
});

describe('a vendor that supplies merchandise for resale, under lleva_inventarios = directo', () => {
  it('the same CFDI debits 5100 «Costo de Ventas» 5,000.00, with no question', async () => {
    const c = await classify('directo', { merchandiseVendor: true });
    expect(entryOf(c)).toEqual(['5100 5000.00/0.00', '1135 800.00/0.00', '2110 0.00/5800.00']);
    expect(c.lines[0].role).toBe('costo_ventas');
    expect(c.decisions.map((d) => d.id)).not.toContain('gasto_vs_activo');
    expect(c.verdict).toBe('ready');
  });

  it("a fixed-asset key is still asked, and a person's answer wins over cost of sales", async () => {
    const asset = MERCHANDISE.replace('ClaveProdServ="50202306"', 'ClaveProdServ="43211507"');
    const opts = {
      entityId: 'e1', entityRfc, roleMap, satStatus: 'vigente' as const, vendorExists: true, periodOpen: true,
      readLegalParameter: seedLawReader, thresholds: policy('directo'), merchandiseVendor: true,
    };
    expect((await classifyXml(asset, opts)).decisions.map((d) => d.id)).toContain('gasto_vs_activo');
    const answered = await classifyXml(asset, { ...opts, answers: { gasto_vs_activo: 'activo_fijo' } });
    expect(entryOf(answered)[0]).toBe('1210 5000.00/0.00');
  });
});

describe('a vendor not marked as a merchandise supplier (the default) keeps the entry of before', () => {
  it.each(['perpetuos', 'directo'])('under %s: 5,000.00 to 6100 and no question', async (inventoryPolicy) => {
    const c = await classify(inventoryPolicy);
    expect(entryOf(c)).toEqual(['6100 5000.00/0.00', '1135 800.00/0.00', '2110 0.00/5800.00']);
    expect(c.decisions.map((d) => d.id)).not.toContain('gasto_vs_activo');
  });
});
