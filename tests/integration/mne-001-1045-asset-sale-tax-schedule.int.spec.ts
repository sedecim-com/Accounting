import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import { recordIncomeTaxInput } from '../../src/services/fiscal/provisional-income-tax-inputs.js';
import { buildProvisionalIncomeTaxWorkpaper } from '../../src/services/fiscal/provisional-income-tax.js';
import type { KeyedText } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1045 (#1069) · THE TAX GAIN ON THE SALE OF A FIXED ASSET, AND THE
// ACCEPTANCE OF DECISION REVIEW #1507 («18,500.00 instead of 10,000.00»).
//
// BY HAND. Two computers of 60,000.00, acquired 2025-01-10, book life 60
// months (1,000.00 a month), LISR art. 34 fr. VII at 30 % (1,500.00 a
// month). Twenty months run, January 2025 to August 2026:
//   book: 20,000.00 depreciated, book value 40,000.00
//   tax:  30,000.00 deducted,    pending    30,000.00
// Sold in September 2026, so by the panel's default the period of use in
// 2026 is January to August: eight months, the last of the first half is
// April. INPC January 2025 120.000000, April 2026 126.000000: factor 1.0500.
//   updated pending 30,000.00 × 1.0500 = 31,500.00
//   A sold for 50,000.00: book gain 10,000.00, tax gain  18,500.00
//   B sold for 20,000.00: book loss 20,000.00, tax loss −11,500.00
// Sales of the year 500,000.00 (4100), coefficient 0.1000, rate 30 %:
//   nominal income 500,000.00 + 18,500.00 = 518,500.00 (the loss waits for
//   the annual return); profit 51,850.00; tax 15,555.00.
// In October two more sales cannot be settled and stop the paper by name:
//   C, acquired 2025-02-10: no INPC for February 2025;
//   D, depreciating since 2024-06 with no row before January 2025: the
//   deductions of the 2024 return are not in the system.
// ============================================================

apartarCatalogos('inpc_serie');

const BASE = 'MNE-001-1045 sintética';
let f: Fixture;
let ctx: AgentContext;
let email: string;
const periods2025: Record<number, string> = {};
const numbers: Record<string, string> = {};

async function post(date: string, lines: Array<[string, string | null, string | null]>) {
  return createJournalEntry(
    f.entityId, date, JournalEntryType.STANDARD, 'MNE-001-1045',
    lines.map(([account_id, debit_amount, credit_amount]) => ({ account_id, debit_amount, credit_amount, description: 'x' })),
    f.userId,
    { autoPost: true }
  );
}

async function sell(key: string, date: string, proceeds: string) {
  const sale = await disposeAsset(f.entityId, numbers[key], date, 'Sold to a synthetic buyer', f.userId, {
    proceeds, proceedsAccount: '1111', vatTreatment: 'cfdi_to_follow',
  });
  await approveDraft(ctx, sale.draft_id, { userId: f.userId, email });
  return sale;
}

const paper = (month: number) =>
  buildProvisionalIncomeTaxWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month, ptuPaidInYear: '0' });

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1045 asset sale tax schedule', { taxRegime: '601' });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  ctx = {
    tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1045', currency: 'MXN', country: 'MX',
    accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;

  const year2025 = uuidv4();
  await query(
    `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
     VALUES ($1, $2, 2025, '2025-01-01', '2025-12-31', true, 'open')`,
    [year2025, f.entityId]
  );
  for (let m = 1; m <= 12; m++) {
    periods2025[m] = uuidv4();
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')`,
      [periods2025[m], year2025, f.entityId, m, `Periodo ${m}/2025`, `2025-${String(m).padStart(2, '0')}-01`,
       new Date(Date.UTC(2025, m, 0)).toISOString().slice(0, 10)]
    );
  }

  await query('DELETE FROM inpc_serie WHERE (anio, mes) IN ((2025, 1), (2025, 2), (2026, 4))');
  await query(
    `INSERT INTO inpc_serie (anio, mes, valor, base, fuente) VALUES (2025, 1, 120, $1, 'manual'), (2026, 4, 126, $1, 'manual')`,
    [BASE]
  );
  await recordIncomeTaxInput(entityScope(f.tenantId, f.entityId), {
    kind: 'profit_coefficient', value: '0.1000', sourceFiscalYear: 2025, sourceFiledOn: '2026-03-20',
    sourceDocument: 'Synthetic annual return 2025',
  });
  await post('2026-02-10', [[f.roles['cxc'], '500000.00', null], [f.cuentas['4100'], null, '500000.00']]);

  const computers = (await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Cómputo'`, [f.entityId])).rows[0].id;
  const create = async (key: string, acquired: string, start?: string) => {
    const a = await crearActivo(f.entityId, {
      asset_name: `Synthetic computer ${key} of MNE-001-1045`, category_id: computers,
      acquisition_date: acquired, acquisition_cost: '60000.00', useful_life_months: 60,
      contabilizacion: 'ya_contabilizado', ...(start ? { depreciation_start_date: start } : {}),
    }, f.userId);
    numbers[key] = a.asset_number;
  };
  await create('A', '2025-01-10');
  await create('B', '2025-01-10');
  await create('C', '2025-02-10');
  await create('D', '2024-06-01', '2024-06-01');

  for (let m = 1; m <= 12; m++) await runMonthlyDepreciation(f.entityId, periods2025[m], f.userId);
  for (let m = 1; m <= 8; m++) await runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);
  expect(await sell('A', '2026-09-15', '50000.00')).toMatchObject({ book_value: '40000.00', gain_loss: '10000.00' });
  expect(await sell('B', '2026-09-20', '20000.00')).toMatchObject({ book_value: '40000.00', gain_loss: '-20000.00' });
  await runMonthlyDepreciation(f.entityId, f.periodos[9], f.userId);
}, 600_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the tax schedule of an asset sale (LISR arts. 18 fr. IV and 31)', () => {
  it('August, before the sales, has no schedule and settles 500,000.00', async () => {
    const august = await paper(8);
    expect(august.assetSaleSchedules).toEqual([]);
    expect(august.figures.nominalIncome).toBe('500000.0000');
    expect(august.blockedBy).toEqual([]);
  });

  it('September: A puts its 18,500.00 tax gain in the nominal income, not its 10,000.00 book gain', async () => {
    const september = await paper(9);
    expect(september.blockedBy).toEqual([]);
    const [a, b] = september.assetSaleSchedules;
    expect(a).toMatchObject({
      assetNumber: numbers.A, date: '2026-09-15', acquired: '2025-01-10',
      originalInvestment: '60000.00', deducted: '30000.00', deductedMonths: 20, pending: '30000.00',
      useFrom: '2026-01', useThrough: '2026-08', updateMonth: '2026-04', factor: '1.0500',
      updated: '31500.00', proceeds: '50000.00', result: '18500.00', blocked: null,
    });
    expect(b).toMatchObject({ assetNumber: numbers.B, pending: '30000.00', updated: '31500.00', result: '-11500.00' });
    expect(september.assetSaleFiscalGain).toBe('18500.0000');
    expect(september.assetSaleGainAccounts).toEqual([{ code: '4330', amount: '10000.0000' }]);
    expect(september.figures.nominalIncome).toBe('518500.0000');
    const line = (key: string) => september.settlement?.lines.find((l) => l.key === key)?.cents;
    expect(line('estimated_profit')).toBe('51850.00');
    expect(line('tax_caused')).toBe('15555.00');
  });

  it('October: a sale with no INPC and one whose earlier deductions are unknown stop the paper by name', async () => {
    await sell('C', '2026-10-05', '10000.00');
    await sell('D', '2026-10-06', '10000.00');
    const october = await paper(10);
    expect(october.blockedBy).toEqual(['ISR-WP-ASSET-SALE-FISCAL-GAIN']);
    expect(october.figures.nominalIncome).toBe('518500.0000');
    const found = october.findings.filter((h) => h.codigo === 'ISR-WP-ASSET-SALE-FISCAL-GAIN');
    expect(found.map((h) => h.documentNumber)).toEqual([numbers.C, numbers.D]);
    const reason = (i: number) => (found[i].mensaje as KeyedText).lists?.reason.items[0];
    expect(reason(0)).toMatchObject({
      key: 'filing.workpaper.isr.asset_sale_blocked.inpc', params: { from: '2025-02', to: '2026-04' },
    });
    expect(reason(1)).toMatchObject({
      key: 'filing.workpaper.isr.asset_sale_blocked.prior_deductions', params: { started: '2024-06', first: '2025-01' },
    });
    const c = october.assetSaleSchedules.find((x) => x.assetNumber === numbers.C);
    expect(c).toMatchObject({ blocked: 'inpc', deducted: '30000.00', useThrough: '2026-09', updateMonth: null, result: null });
  });
});
