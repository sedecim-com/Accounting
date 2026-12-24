import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { crearActivo, type AutomobileKind } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import { recordIncomeTaxInput } from '../../src/services/fiscal/provisional-income-tax-inputs.js';
import { buildProvisionalIncomeTaxWorkpaper } from '../../src/services/fiscal/provisional-income-tax.js';

// ============================================================
// MNE-001-1232 (#1069) · THE SALE OF A CAR IS MEASURED ON ITS CAPPED BASE.
//
// LISR art. 31 (Cámara de Diputados, «Última Reforma DOF 13-11-2026»): «Para
// determinar la ganancia por la enajenación de bienes cuya inversión es
// parcialmente deducible en los términos de las fracciones II y III del
// artículo 36 de esta Ley, se considerará la diferencia entre el monto original
// de la inversión deducible disminuido por las deducciones efectuadas sobre
// dicho monto y el precio en que se enajenen los bienes.»
//
// BY HAND. A car of 400,000.00 at 25 %, in service on 2026-01-01, deducts on
// 175,000.00 (art. 36 fr. II): 43,750.00 in its twelve months of 2026. INPC
// 130.0000 in January and 136.5000 in June, the last month of the first half:
// factor 1.0500. Sold on 2026-12-31, its month used whole, for 300,000.00, with
// the panel depreciating the month of the sale:
//   pending 175,000.00 − 43,750.00 = 131,250.00, NOT updated (MNE-001-1353:
//   that paragraph has no factor); gain 168,750.00, and not 162,187.50
// A truck of the same class, cost, dates and price has no cap, and is updated:
//   pending 400,000.00 − 100,000.00 = 300,000.00 × 1.0500 = 315,000.00;
//   result −15,000.00
// Sales of the year 500,000.00: nominal income 500,000.00 + 168,750.00.
// ============================================================

apartarCatalogos('inpc_serie');

let f: Fixture;
const numbers: Record<string, string> = {};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1232 car sale', { taxRegime: '601' });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'asset_disposal_month_depreciation', 'through_disposal_month', f.userId);
  enterTenant(f.tenantId);
  await query('DELETE FROM inpc_serie WHERE (anio, mes) IN ((2026, 1), (2026, 6))');
  await query(
    `INSERT INTO inpc_serie (anio, mes, valor, base, fuente)
     VALUES (2026, 1, 130, 'MNE-001-1232 synthetic', 'manual'), (2026, 6, 136.5, 'MNE-001-1232 synthetic', 'manual')`
  );
  await recordIncomeTaxInput(entityScope(f.tenantId, f.entityId), {
    kind: 'profit_coefficient', value: '0.1000', sourceFiscalYear: 2025, sourceFiledOn: '2026-03-20',
    sourceDocument: 'Synthetic annual return 2025',
  });
  await createJournalEntry(
    f.entityId, '2026-02-10', JournalEntryType.STANDARD, 'MNE-001-1232',
    [
      { account_id: f.roles['cxc'], debit_amount: '500000.00', credit_amount: null, description: 'x' },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '500000.00', description: 'x' },
    ],
    f.userId,
    { autoPost: true }
  );

  const transport = (await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Transporte'`, [f.entityId])).rows[0].id;
  const register = async (key: string, automobile: AutomobileKind | undefined): Promise<void> => {
    const a = await crearActivo(f.entityId, {
      asset_name: `Synthetic ${key}`, category_id: transport, acquisition_date: '2026-01-01',
      acquisition_cost: '400000.00', contabilizacion: 'ya_contabilizado', automobile,
    }, f.userId);
    numbers[key] = a.asset_number;
  };
  await register('car', 'combustion');
  await register('truck', undefined);
  for (let m = 1; m <= 12; m++) await runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);

  const ctx: AgentContext = {
    tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1232', currency: 'MXN', country: 'MX',
    accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  for (const key of ['car', 'truck']) {
    const sale = await disposeAsset(f.entityId, numbers[key], '2026-12-31', 'Sold to a synthetic buyer', f.userId, {
      proceeds: '300000.00', proceedsAccount: '1111', vatTreatment: 'cfdi_to_follow',
      now: new Date('2026-12-31T18:00:00Z'),
    });
    await approveDraft(ctx, sale.draft_id, { userId: f.userId, email });
  }
}, 600_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the tax schedule of a sale reads the investment the law lets deduct', () => {
  it('a car: 131,250.00 pending of its 175,000.00 and a gain of 168,750.00, which the provisional ISR adds', async () => {
    const paper = await buildProvisionalIncomeTaxWorkpaper({
      tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 12, ptuPaidInYear: '0',
    });
    expect(paper.blockedBy).toEqual([]);
    const schedule = (key: string) => paper.assetSaleSchedules.find((s) => s.assetNumber === numbers[key]);
    expect(schedule('car')).toMatchObject({
      originalInvestment: '175000.00', deducted: '43750.00', deductedMonths: 12, pending: '131250.00',
      updateMonth: null, factor: null, updated: '131250.00', proceeds: '300000.00', result: '168750.00', blocked: null,
    });
    // No cap, no change: the truck is measured on its cost.
    expect(schedule('truck')).toMatchObject({
      originalInvestment: '400000.00', deducted: '100000.00', pending: '300000.00', updateMonth: '2026-06', factor: '1.0500', updated: '315000.00', result: '-15000.00', blocked: null,
    });
    expect(paper.assetSaleFiscalGain).toBe('168750.0000');
    expect(paper.figures.nominalIncome).toBe('668750.0000');
  });
});
