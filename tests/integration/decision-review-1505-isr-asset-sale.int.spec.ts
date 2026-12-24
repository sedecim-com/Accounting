import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { restoreDisposedAsset } from '../../src/services/assets/asset-restore.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import { recordIncomeTaxInput } from '../../src/services/fiscal/provisional-income-tax-inputs.js';
import { buildProvisionalIncomeTaxWorkpaper } from '../../src/services/fiscal/provisional-income-tax.js';
import type { KeyedText } from '../../src/utils/errors.js';

// ============================================================
// DECISION REVIEW #1505 · THE PROVISIONAL ISR LEAVES OUT THE BOOK GAIN ON AN
// ASSET SALE
//
// LISR art. 18 fr. IV accumulates «la ganancia derivada de la enajenación de
// activos fijos», art. 14 takes the accumulable income as the nominal income,
// and art. 31 deducts the part not yet deducted in the year of the sale,
// updated by INPC. The book gain that `asset dispose` credits to role
// utilidad_venta_activo (4330) is none of these.
//
// THE ACCEPTANCE, BY HAND. Original investment 100,000.00 at 25 months:
// 4,000.00 a month, January to May posted = 20,000.00 of depreciation, the
// book's and the deduction's. Sold on 2026-06-15 for 90,000.00 before VAT:
//
//   book gain    90,000.00 − 80,000.00             = 10,000.00 (4330)
//   fiscal gain  90,000.00 − 80,000.00 × 1.0500    =  6,000.00
//
// Sales of the year 500,000.00 (4100). Before #1505 June's nominal income
// was 510,000.00, the book gain in it. The paper must leave 4330 out
// (500,000.00). No INPC is loaded here, so the per-sale schedule of
// MNE-001-1045 (#1069) cannot update the pending deduction and the paper
// stops with a finding naming the sale instead of using either figure; the
// schedule's own figures are proved in mne-001-1045-asset-sale-tax-schedule.
// ============================================================

let f: Fixture;
let ctx: AgentContext;
let assetNumber: string;

async function post(date: string, lines: Array<[string, string | null, string | null]>) {
  return createJournalEntry(
    f.entityId, date, JournalEntryType.STANDARD, 'Decision review #1505',
    lines.map(([account_id, debit_amount, credit_amount]) => ({ account_id, debit_amount, credit_amount, description: 'x' })),
    f.userId,
    { autoPost: true }
  );
}

const paper = (month: number) =>
  // #1507: no PTU was paid in the year, said so (from May it is not taken as zero).
  buildProvisionalIncomeTaxWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month, ptuPaidInYear: '0' });

beforeAll(async () => {
  f = await crearInquilino('Decision review 1505 ISR asset sale', { taxRegime: '601' });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  ctx = {
    tenantId: f.tenantId, entityId: f.entityId, entityName: 'Decision review 1505', currency: 'MXN', country: 'MX',
    accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
  await recordIncomeTaxInput(entityScope(f.tenantId, f.entityId), {
    kind: 'profit_coefficient', value: '0.1000', sourceFiscalYear: 2025, sourceFiledOn: '2026-03-20',
    sourceDocument: 'Synthetic annual return 2025',
  });
  await post('2026-02-10', [[f.roles['cxc'], '500000.00', null], [f.cuentas['4100'], null, '500000.00']]);

  const transport = await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Transporte'`, [f.entityId]);
  const asset = await crearActivo(
    f.entityId,
    {
      asset_name: 'Synthetic van of decision review 1505', category_id: transport.rows[0].id,
      acquisition_date: '2026-01-08', acquisition_cost: '100000.00', useful_life_months: 25,
      contabilizacion: 'ya_contabilizado',
    },
    f.userId
  );
  assetNumber = asset.asset_number;
  for (const m of [1, 2, 3, 4, 5]) await runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);
  const sale = await disposeAsset(f.entityId, assetNumber, '2026-06-15', 'Sold to a synthetic buyer', f.userId, {
    proceeds: '90000.00', proceedsAccount: '1111', vatTreatment: 'cfdi_to_follow',
  });
  expect(sale).toMatchObject({ accumulated: '20000.00', book_value: '80000.00', gain_loss: '10000.00' });
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await approveDraft(ctx, sale.draft_id, { userId: f.userId, email });
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the provisional ISR and the sale of a fixed asset (LISR arts. 14, 18 fr. IV and 31)', () => {
  it('June: the 10,000.00 book gain is out of the nominal income, and the paper stops naming the sale', async () => {
    const june = await paper(6);
    expect(june.figures.nominalIncome).toBe('500000.0000');
    expect(june.incomeAccounts.map((a) => a.code)).toEqual(['4100']);
    expect(june.incomeTraceAccounts.map((a) => a.code)).toEqual(['4100']);
    expect(june.assetSaleGainAccounts).toEqual([{ code: '4330', amount: '10000.0000' }]);
    expect(june.settlement).toBeNull();
    expect(june.blockedBy).toEqual(['ISR-WP-ASSET-SALE-FISCAL-GAIN']);
    const found = june.findings.filter((h) => h.codigo === 'ISR-WP-ASSET-SALE-FISCAL-GAIN');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severidad: 'bloqueante', documentNumber: assetNumber });
    expect((found[0].mensaje as KeyedText).key).toBe('filing.workpaper.isr.finding_asset_sale_fiscal_gain');
    expect((found[0].mensaje as KeyedText).params).toMatchObject({
      asset: assetNumber, date: '2026-06-15', proceeds: '90000.00', book_result: '10000.00',
    });
    expect((found[0].mensaje as KeyedText).lists?.reason.items[0]).toMatchObject({ key: 'filing.workpaper.isr.asset_sale_blocked.inpc' });
  });

  it('May, before the sale, settles as before: the sale is named only from its month on', async () => {
    const may = await paper(5);
    expect(may.blockedBy).toEqual([]);
    expect(may.figures.nominalIncome).toBe('500000.0000');
    expect(may.assetSaleGainAccounts).toEqual([]);
  });

  it('a gain booked to 4330 by hand is left out too, and named, since no sale says what it is', async () => {
    const manual = await post('2026-08-05', [[f.roles['banco'], '1500.00', null], [f.roles['utilidad_venta_activo'], null, '1500.00']]);
    const august = await paper(8);
    expect(august.figures.nominalIncome).toBe('500000.0000');
    expect(august.assetSaleGainAccounts).toEqual([{ code: '4330', amount: '11500.0000' }]);
    expect(august.blockedBy).toEqual(['ISR-WP-ASSET-SALE-FISCAL-GAIN', 'ISR-WP-ASSET-GAIN-UNTRACED']);
    const untraced = august.findings.find((h) => h.codigo === 'ISR-WP-ASSET-GAIN-UNTRACED');
    expect((untraced?.mensaje as KeyedText).params).toMatchObject({
      accounts: '4330', entries: `${manual.entry_number} (2026-08-05)`,
    });
  });

  it('a sale undone by asset restore in the range is no sale: its mirror nets it out and nothing is named', async () => {
    await restoreDisposedAsset(f.entityId, assetNumber, 'The buyer backed out', f.userId, { date: '2026-09-10' });
    const june = await paper(6);
    expect(june.blockedBy).toEqual(['ISR-WP-ASSET-SALE-FISCAL-GAIN']);
    const september = await paper(9);
    expect(september.findings.map((h) => h.codigo)).not.toContain('ISR-WP-ASSET-SALE-FISCAL-GAIN');
    expect(september.blockedBy).toEqual(['ISR-WP-ASSET-GAIN-UNTRACED']);
    expect(september.figures.nominalIncome).toBe('500000.0000');
  });
});
