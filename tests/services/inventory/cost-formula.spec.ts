import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));

import {
  INVENTORY_COST_FORMULA_KEY,
  INVENTORY_COST_FORMULAS,
  assertInventoryCostFormula,
} from '../../../src/services/inventory/cost-formula.js';
import { MANUFACTURING_ITEM_TYPES, assertMerchandise } from '../../../src/services/inventory/item-service.js';
import { getPolicySpec } from '../../../src/services/policy/pending-catalog.js';
import { ROLE_MAP } from '../../../src/services/xml-ingestion/account-roles-seed.js';
import { CATALOGO_UNIVERSAL } from '../../../src/services/accounting/chart-seed.js';
import { AppError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-1204 (#1464, part 3 of 14) · THE KEY inventory_cost_formula, THE
// LIFO REFUSALS AND WHAT AN ITEM MAY BE
//
// The key offers the weighted average (default) and FIFO; LIFO is refused by
// key citing NIF C-4 (the corpus summary) and IAS 2 under mx_nif and ifrs, and
// naming release 1.2 under us_gaap. Manufacturing is refused by key. The
// roles ajuste_inventario and estimacion_inventario are born; costo_ventas is
// migration 382's, reused.
// ============================================================

/** The refusal `fn` throws, rendered in both languages. */
function refusal(fn: () => unknown): { code: string; en: string; es: string } {
  try {
    fn();
  } catch (e) {
    const err = e as AppError;
    return { code: err.code, en: err.localized('en'), es: err.localized('es') };
  }
  throw new Error('expected a refusal');
}

describe('the panel key inventory_cost_formula', () => {
  const spec = getPolicySpec(INVENTORY_COST_FORMULA_KEY)!;

  it('is a universal accounting key whose default is the weighted average, with FIFO beside it and no LIFO', () => {
    expect(spec).toBeDefined();
    expect(spec.category).toBe('contable');
    expect(spec.jurisdictions).toBeUndefined();
    expect(spec.defaultValue).toBe('weighted_average');
    expect(spec.options.map((o) => o.value)).toEqual([...INVENTORY_COST_FORMULAS]);
    expect(spec.options.map((o) => o.value)).not.toContain('lifo');
  });

  it('takes weighted_average and fifo as they are', () => {
    expect(assertInventoryCostFormula('weighted_average', 'mx_nif')).toBe('weighted_average');
    expect(assertInventoryCostFormula('fifo', 'ifrs')).toBe('fifo');
  });
});

describe('LIFO is refused by key', () => {
  it.each(['mx_nif', 'ifrs'] as const)('on %s books, citing NIF C-4 and IAS 2 in both languages', (books) => {
    for (const answer of ['lifo', 'LIFO', 'ueps']) {
      const r = refusal(() => assertInventoryCostFormula(answer, books));
      expect(r.code).toBe('INVENTORY_LIFO_NOT_ADMITTED');
      expect(r.en).toMatch(/NIF C-4/);
      expect(r.en).toMatch(/IAS 2/);
      expect(r.en).toMatch(/UEPS no está permitido/);
      expect(r.es).toMatch(/NIF C-4/);
      expect(r.es).toMatch(/NIC 2/);
      expect(r.en).not.toMatch(/1\.2/);
    }
  });

  it('on us_gaap books, naming release 1.2', () => {
    const r = refusal(() => assertInventoryCostFormula('lifo', 'us_gaap'));
    expect(r.code).toBe('INVENTORY_LIFO_NOT_ADMITTED');
    expect(r.en).toMatch(/release 1\.2/);
    expect(r.es).toMatch(/liberación 1\.2/);
    expect(r.en).not.toMatch(/NIF C-4/);
  });

  it('a value the engine does not cost by is refused as unknown, never read as the default', () => {
    for (const answer of ['average', 'specific_identification', 'peps']) {
      const r = refusal(() => assertInventoryCostFormula(answer, 'mx_nif'));
      expect(r.code).toBe('INVENTORY_COST_FORMULA_UNKNOWN');
      expect(r.en).toContain(`"${answer}"`);
      expect(r.en).toContain('weighted_average, fifo');
    }
  });
});

describe('an item is merchandise', () => {
  it('merchandise passes', () => {
    expect(() => assertMerchandise('merchandise')).not.toThrow();
  });

  it.each([...MANUFACTURING_ITEM_TYPES])('%s is refused by key, naming what is missing', (type) => {
    const r = refusal(() => assertMerchandise(type));
    expect(r.code).toBe('INVENTORY_MANUFACTURING_NOT_SUPPORTED');
    expect(r.en).toContain(type);
    expect(r.en).toMatch(/normal capacity/);
    expect(r.es).toMatch(/capacidad normal/);
  });

  it('a type that is none of them is a validation error that lists the types', () => {
    const r = refusal(() => assertMerchandise('service'));
    expect(r.code).toBe('VALIDATION_ERROR');
    expect(r.en).toContain('merchandise, raw-material, work-in-process, finished-good');
  });
});

describe('the roles of the engine', () => {
  const universal = new Map(CATALOGO_UNIVERSAL.map((a) => [a.code, a]));

  it('ajuste_inventario is born on 5100 and estimacion_inventario on 1149; costo_ventas stays the one of migration 382', () => {
    expect(ROLE_MAP.ajuste_inventario).toBe('5100');
    expect(ROLE_MAP.estimacion_inventario).toBe('1149');
    expect(ROLE_MAP.costo_ventas).toBe('5100');
  });

  it('both point at leaves of the universal stratum of the right kind, so every entity gets them', () => {
    expect(universal.get('5100')).toMatchObject({ type: 'expense', fs: 'cogs' });
    expect(universal.get('1149')).toMatchObject({ type: 'contra_asset', balance: 'credit' });
    expect(universal.get('5100')?.header).toBeFalsy();
    expect(universal.get('1149')?.header).toBeFalsy();
  });
});
