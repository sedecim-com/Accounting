import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { t } from '../../../src/i18n/index.js';
import { REMEDIO_DE } from '../../../src/services/accounting/close-explain.js';
import { inventoryOutflowBox } from '../../../src/services/accounting/period-close.js';
import { INVENTORY_PERIOD_END_KEY, yearEndAdjustment, yearEndCountFindings } from '../../../src/services/inventory/year-end-count.js';
import type { YearEndCountCalculation } from '../../../src/services/inventory/year-end-count-link.js';
import { getPolicySpec } from '../../../src/services/policy/pending-catalog.js';

// ============================================================
// MNE-001-884 (#1464) · The year-end count apart from the database: the
// adjustment, what it tells the reviewer, the box of the close checklist and
// what the panel key and `lleva_inventarios` say.
// ============================================================

const DOCS = path.resolve(__dirname, '../../../src/ai/docs');

describe('yearEndAdjustment', () => {
  it.each([
    ['perpetual: 500,000.00 of purchases on the books', '120000.00', '500000.0000', '-380000.00'],
    ['purchases booked to cost', '120000.00', '0', '120000.00'],
    ['an opening inventory of 50,000.00 besides', '120000.00', '550000.0000', '-430000.00'],
    ['equal', '120000.00', '120000.0000', '0.00'],
    ['nothing left', '0.00', '500000.0000', '-500000.00'],
    ['no float drift', '0.30', '0.1000', '0.20'],
  ])('%s', (_case, counted, books, expected) => {
    expect(yearEndAdjustment(counted, books).toFixed(2)).toBe(expected);
  });
});

describe('yearEndCountFindings', () => {
  const calc = (adjustment: string, costAfter: string): YearEndCountCalculation => ({
    year: 2026, figures: { counted: '120000.00', source: 's' }, inventory_account: '1140', books: '0.00', adjustment,
    cost_account: '5100', cost_before: '0.00', cost_after: costAfter,
  });
  const codes = (c: YearEndCountCalculation, method: string) => yearEndCountFindings(c, method).map((f) => f.code);

  it('a count above the books is named only under perpetuos, where the purchase should be in inventory', () => {
    expect(codes(calc('120000.00', '380000.00'), 'perpetuos')).toEqual(['INVENTORY-YEAR-END-ABOVE-BOOKS']);
    expect(codes(calc('120000.00', '380000.00'), 'directo')).toEqual([]);
    expect(codes(calc('120000.00', '380000.00'), 'periodico')).toEqual([]);
  });

  it('a cost of sales below zero is named under any method', () => {
    expect(codes(calc('120000.00', '-20000.00'), 'directo')).toEqual(['INVENTORY-YEAR-END-NEGATIVE-COST']);
    expect(codes(calc('-380000.00', '0.00'), 'perpetuos')).toEqual([]);
  });
});

describe('the box inventory-outflow-recorded', () => {
  it('warns, never blocks, and names the account and the amount', () => {
    const box = inventoryOutflowBox({ account: '1140', debits: '500000.00' });
    expect(box).toMatchObject({ codigo: 'inventory-outflow-recorded', is_complete: false, severity: 'warning' });
    expect(box.details).toContain('1140 was charged 500000.00 in the fiscal year and credited nothing');
    expect(inventoryOutflowBox(null)).toMatchObject({ is_complete: true, details: undefined });
  });

  it('closing explain names the command that proposes the adjustment', () => {
    expect(REMEDIO_DE['inventory-outflow-recorded']).toMatch(/^mnemosine annual inventory close --year <year> --counted <amount>/);
  });
});

describe('the panel key inventory_period_end_method', () => {
  const s = getPolicySpec(INVENTORY_PERIOD_END_KEY)!;

  it('offers the draft, by default, and no adjustment; its text names the reader', () => {
    expect(s.options.map((o) => o.value)).toEqual(['counted_adjustment_draft', 'no_adjustment']);
    expect(s.defaultValue).toBe('counted_adjustment_draft');
    expect(s.impact).toContain('year-end-count.ts');
    expect(s.impact).toBe(t('policy.inventory_period_end_method.impact', {}, 'en'));
    expect(s.defaultRationale).toBe(t('policy.inventory_period_end_method.rationale', {}, 'en'));
  });

  it('cites C-4 and IAS 2 as the corpus carries them', () => {
    expect(fs.readFileSync(path.join(DOCS, 'nif-registro.md'), 'utf8')).toMatch(/Venta: además del ingreso, Cargo Costo de ventas · Abono Inventarios/);
    expect(fs.readFileSync(path.join(DOCS, 'niif-activos.md'), 'utf8')).toMatch(/el valor en libros del inventario se carga a costo de ventas en el mismo periodo/);
    expect(s.defaultRationale).toMatch(/NIF C-4.*IAS 2.*ADR-0006/);
  });
});

describe('lleva_inventarios says which sales post their cost, and where the year-end adjustment is', () => {
  it('in English and in Spanish', () => {
    const s = getPolicySpec('lleva_inventarios')!;
    expect(s.impact).toBe(t('policy.inventory_method.impact', {}, 'en'));
    expect(s.whatIDo).toBe(t('policy.inventory_method.what', {}, 'en'));
    expect(s.impact).toMatch(/An entity that keeps no items posts no cost for a sale under any of the three: `annual inventory close` drafts/);
    expect(t('policy.inventory_method.impact', {}, 'es')).toMatch(/Una entidad que no lleva artículos no postea el costo de ninguna venta en ninguna de las tres: `annual inventory close`/);
    for (const lang of ['en', 'es'] as const) {
      for (const key of ['impact', 'what', 'option.periodico'] as const) {
        expect(t(`policy.inventory_method.${key}`, {}, lang)).not.toMatch(/adjustment to the (counted inventory|count) is not posted|al (inventario contado|conteo) todavía no se postea/);
      }
    }
  });
});
