import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { restoreDisposedAsset } from '../../src/services/assets/asset-restore.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import { getCashFlowStatement } from '../../src/services/reporting/cash-flow-service.js';
import { movimientoRealDeEfectivo, sospechososDelResiduo } from '../../src/services/reporting/cash-flow-reconcile.js';
import { JournalEntryType } from '../../src/types/index.js';

/**
 * Decision review #1504 · the cash-flow statement presents an asset sold for
 * cash in investing at its proceeds, and discloses a non-cash investing or
 * financing transaction once.
 *
 * By hand. A machine of 100,000.00 bought on 2026-01-08, 10 months of life:
 * 10,000.00 a month, January to August posted = 80,000.00 accumulated.
 *
 *   September 15th, sold for 30,000.00 (book value 20,000.00, gain 10,000.00),
 *   the only entry of September:
 *     DR 1111 30,000.00 · DR 1290 80,000.00 · CR 1230 100,000.00 · CR 4330 10,000.00
 *   Net income 10,000.00 − the gain 10,000.00 = operating 0.00;
 *   100,000.00 − 80,000.00 + 10,000.00 = investing +30,000.00, the proceeds.
 *   Before: operating −70,000.00 (the released depreciation as a non-cash
 *   add-back of −80,000.00) and investing +100,000.00.
 *
 *   October, two entries with no cash:
 *     equipment bought with a long-term loan, DR 1210 100,000.00 · CR 2210 100,000.00
 *     a contribution in kind, DR 1210 50,000.00 · CR 3100 50,000.00
 *   Disclosed at 100,000.00 and 50,000.00; before, 200,000.00 and 100,000.00.
 *
 *   November 10th, `asset restore` reverses the sale: operating 0.00 and
 *   investing −30,000.00, the proceeds given back.
 */

let f: Fixture;
let asset: { id: string; asset_number: string };
const SEP = { startDate: '2026-09-01', endDate: '2026-09-30' };
const OCT = { startDate: '2026-10-01', endDate: '2026-10-31' };
const NOV = { startDate: '2026-11-01', endDate: '2026-11-30' };
const LOAN = '2210';

const amounts = (s: { lines: Array<{ code: string; amount: string }> }) => s.lines.map((l) => [l.code, l.amount]);

beforeAll(async () => {
  f = await crearInquilino('Decision review 1504 cash flow');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  f.cuentas[LOAN] = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1, $2, 'Prestamo bancario a largo plazo', 'liability', 'long_term_liabilities', $3, 'credit', $4)`,
    [f.cuentas[LOAN], LOAN, f.entityId, f.userId]
  );
  const transport = await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Transporte'`,
    [f.entityId]
  );
  asset = await crearActivo(
    f.entityId,
    {
      asset_name: 'Synthetic machine', category_id: transport.rows[0].id, acquisition_date: '2026-01-08',
      acquisition_cost: '100000.00', useful_life_months: 10, contabilizacion: 'ya_contabilizado',
    },
    f.userId
  );
  for (const m of [1, 2, 3, 4, 5, 6, 7, 8]) await runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);

  const d = await disposeAsset(f.entityId, asset.asset_number, '2026-09-15', 'Sold to a synthetic buyer', f.userId, {
    proceeds: '30000.00',
    proceedsAccount: '1111',
    // Decision review #1505: on Mexican books a sale by proceeds declares its VAT treatment; the machine's CFDI is still to come.
    vatTreatment: 'cfdi_to_follow',
  });
  expect(d).toMatchObject({ accumulated: '80000.00', book_value: '20000.00', gain_loss: '10000.00' });
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await approveDraft(
    {
      tenantId: f.tenantId, entityId: f.entityId, entityName: 'Decision review 1504', currency: 'MXN', country: 'MX',
      accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
    },
    d.draft_id,
    { userId: f.userId, email }
  );

  for (const [description, credit, amount] of [
    ['Equipment bought with a long-term loan', LOAN, '100000.0000'],
    ['Equipment contributed in kind', '3100', '50000.0000'],
  ] as const) {
    await createJournalEntry(
      f.entityId,
      '2026-10-05',
      JournalEntryType.STANDARD,
      description,
      [
        { account_id: f.cuentas['1210'], debit_amount: amount, credit_amount: null, description },
        { account_id: f.cuentas[credit], debit_amount: null, credit_amount: amount, description },
      ],
      f.userId,
      { autoPost: true }
    );
  }
}, 240_000);

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('Decision review #1504 · an asset sold for cash lands in investing at its proceeds', () => {
  it('ACCEPTANCE: September, operating 0.00 (10,000.00 less the gain) and investing +30,000.00', async () => {
    const cf = await getCashFlowStatement(f.entityId, SEP);
    expect(cf.net_income).toBe('10000.0000');
    expect(amounts(cf.operating_activities.non_cash)).toEqual([['4330', '-10000.0000']]);
    expect(cf.operating_activities.total).toBe('0.0000');
    expect(amounts(cf.investing_activities)).toEqual([
      ['1230', '100000.0000'],
      ['1290', '-80000.0000'],
      ['4330', '10000.0000'],
    ]);
    expect(cf.investing_activities.total).toBe('30000.0000');
    expect(cf.financing_activities.total).toBe('0.0000');
    expect(cf.non_cash_transactions).toEqual([]);
    // The ledger's cash moved the same 30,000.00: the statement still ties.
    expect(cf.net_change_in_cash).toBe('30000.0000');
    expect((await movimientoRealDeEfectivo(f.entityId, SEP)).variacion).toBe('30000.0000');
    expect(cf.self_check?.all_classified).toBe(true);
  }, 60_000);

  it('the residue suspects classify the gain of the sale as investing, with the cost and the released depreciation', async () => {
    const cash = (await query<{ id: string }>(`SELECT id FROM accounts WHERE entity_id = $1 AND code = '1111'`, [f.entityId])).rows[0].id;
    const s = await sospechososDelResiduo(f.entityId, { ...SEP, cuentas: [cash], limite: 10 });
    expect(s.map((x) => [x.counterpart_code, x.categoria_probable]).sort()).toEqual([
      ['1230', 'inversion'],
      ['1290', 'inversion'],
      ['4330', 'inversion'],
    ]);
  }, 60_000);
});

describe('Decision review #1504 · a non-cash investing or financing transaction is disclosed once', () => {
  it('October: the loan at 100,000.00 and the contribution in kind at 50,000.00, and nothing in the three activities', async () => {
    const cf = await getCashFlowStatement(f.entityId, OCT);
    expect(cf.non_cash_transactions.map((o) => [o.description, o.amount])).toEqual([
      ['Equipment bought with a long-term loan', '100000.0000'],
      ['Equipment contributed in kind', '50000.0000'],
    ]);
    expect([cf.operating_activities.total, cf.investing_activities.total, cf.financing_activities.total]).toEqual([
      '0.0000',
      '0.0000',
      '0.0000',
    ]);
  }, 60_000);
});

describe('Decision review #1504 · the reversal of a sale is presented as its mirror', () => {
  it('November, asset restore: operating 0.00 and investing −30,000.00, the proceeds given back', async () => {
    await restoreDisposedAsset(f.entityId, asset.asset_number, 'The buyer backed out', f.userId, { date: '2026-11-10' });
    const cf = await getCashFlowStatement(f.entityId, NOV);
    expect(cf.net_income).toBe('-10000.0000');
    expect(cf.operating_activities.total).toBe('0.0000');
    expect(cf.investing_activities.total).toBe('-30000.0000');
    expect(cf.net_change_in_cash).toBe('-30000.0000');
    // September to November together: the sale and its mirror cancel, and no
    // disposal line is printed.
    const all = await getCashFlowStatement(f.entityId, { startDate: SEP.startDate, endDate: NOV.endDate });
    expect(all.investing_activities.lines.filter((l) => l.on_disposal)).toEqual([]);
    expect(all.operating_activities.non_cash.lines.filter((l) => l.on_disposal)).toEqual([]);
  }, 120_000);
});
