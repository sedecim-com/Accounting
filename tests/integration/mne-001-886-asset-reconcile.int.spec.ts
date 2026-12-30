import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createJournalEntry, postJournalEntry, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { getPeriodCloseStatus } from '../../src/services/accounting/period-close.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { reconcileAssetRegister, type RegisterTie } from '../../src/services/assets/asset-reconcile.js';

/**
 * MNE-001-886 (#1069), part 2 · `asset reconcile --as-of` ties the register
 * to its control accounts, and the close box warns when they differ.
 *
 * THE ISSUE'S CASE, ONE YEAR EARLIER (the fixture's year is 2026). The
 * opening balance of 1 January 2026 carries a machine of 240,000.00 on 1260
 * and 72,000.00 of accumulated depreciation on 1290 (36 months × 2,000.00):
 *
 *   1260 Dr 240,000.00 · 1290 Cr 72,000.00 · 3100 Cr 168,000.00
 *
 * January posts 2,000.00 (6140 Dr / 1290 Cr) on 31 January.
 *
 *   WITH --opening-accumulated 72000.00   1290: register 74,000.00 = ledger 74,000.00 → ties, exit 0
 *   WITHOUT it (a sister entity)          1290: register  2,000.00 ≠ ledger 74,000.00 → differs by 72,000.00
 *
 * The cost ties in both (240,000.00 on 1260); every other class account is
 * 0.00 on both sides.
 */

let f: Fixture;
let sister: Fixture;
let januaryEntry: string;

const categoryId = async (fx: Fixture, name: string): Promise<string> =>
  (await query<{ id: string }>('SELECT id FROM asset_categories WHERE entity_id = $1 AND name = $2', [fx.entityId, name]))
    .rows[0].id;

async function openingBalance(fx: Fixture): Promise<void> {
  const e = await createJournalEntry(
    fx.entityId,
    new Date('2026-01-01T12:00:00'),
    'standard' as never,
    'Opening balance: a lathe depreciated in another system',
    [
      { account_id: fx.cuentas['1260'], debit_amount: '240000.00', credit_amount: null, description: 'lathe' },
      { account_id: fx.cuentas['1290'], debit_amount: null, credit_amount: '72000.00', description: 'accumulated' },
      { account_id: fx.cuentas['3100'], debit_amount: null, credit_amount: '168000.00', description: 'capital' },
    ] as never,
    fx.userId
  );
  await postJournalEntry(e.id, fx.userId);
}

async function registerLathe(fx: Fixture, opening?: string): Promise<void> {
  await crearActivo(
    fx.entityId,
    {
      asset_name: 'Synthetic lathe',
      category_id: await categoryId(fx, 'Maquinaria y Equipo'),
      acquisition_date: '2023-01-01',
      acquisition_cost: '240000.00',
      useful_life_months: 120,
      contabilizacion: 'ya_contabilizado',
      ...(opening === undefined ? {} : { opening_accumulated_depreciation: opening }),
    },
    fx.userId
  );
  const run = await runMonthlyDepreciation(fx.entityId, fx.periodos[1], fx.userId);
  expect(run.errors).toEqual([]);
}

const row = (tie: RegisterTie, code: string) => tie.rows.find((r) => r.code === code);
const box = async (fx: Fixture, month: number) => {
  const st = await getPeriodCloseStatus(fx.periodos[month], fx.entityId);
  return { st, box: st.checklist.find((c) => c.codigo === 'asset-register-delta')! };
};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-886 asset reconcile');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  sister = await crearEntidadHermana(f, 'MNE-001-886 reconcile without the opening');
  await seedPolicies({ tenantId: sister.tenantId, entityId: sister.entityId });
  enterTenant(f.tenantId);
  for (const fx of [f, sister]) await openingBalance(fx);
  await registerLathe(f, '72000.00');
  await registerLathe(sister);
  januaryEntry = (
    await query<{ id: string }>(
      `SELECT ds.journal_entry_id AS id FROM depreciation_schedules ds
         JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $1
        WHERE ds.is_posted AND ds.fiscal_period_id = $2`,
      [f.entityId, f.periodos[1]]
    )
  ).rows[0].id;
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('with the opening accumulated depreciation, the register ties', () => {
  it('at 31 January: 240,000.00 on 1260 and 74,000.00 on 1290, both sides, and every other class account at 0.00', async () => {
    const tie = await reconcileAssetRegister(f.tenantId, f.entityId, '2026-01-31');
    expect(tie.as_of).toBe('2026-01-31');
    expect(tie.balanced).toBe(true);
    expect(row(tie, '1260')).toMatchObject({
      role: 'cost', assets: 1, register: '240000.00', ledger: '240000.00', difference: '0.00',
    });
    expect(row(tie, '1290')).toMatchObject({
      role: 'accumulated', assets: 1, register: '74000.00', ledger: '74000.00', difference: '0.00',
    });
    expect(tie.rows.map((r) => r.code)).toEqual(expect.arrayContaining(['1210', '1220', '1230', '1240', '1270']));
    for (const r of tie.rows.filter((x) => !['1260', '1290'].includes(x.code))) {
      expect(r, r.code).toMatchObject({ assets: 0, register: '0.00', ledger: '0.00', difference: '0.00' });
    }
  });

  it('at 15 January, before the month was posted, both sides hold the opening 72,000.00', async () => {
    const tie = await reconcileAssetRegister(f.tenantId, f.entityId, '2026-01-15');
    expect(tie.balanced).toBe(true);
    expect(row(tie, '1290')).toMatchObject({ register: '72000.00', ledger: '72000.00' });
  });

  it('before the asset existed on the books (2022) the register holds nothing and neither does the ledger', async () => {
    const tie = await reconcileAssetRegister(f.tenantId, f.entityId, '2022-12-31');
    expect(tie.balanced).toBe(true);
    expect(row(tie, '1260')).toMatchObject({ assets: 0, register: '0.00', ledger: '0.00' });
  });

  it('the close box of January is green and warns nothing; closing explain lists no account', async () => {
    const { st, box: b } = await box(f, 1);
    expect(b).toMatchObject({ is_complete: true, severity: 'warning', item: 'Fixed-asset register agrees with its control accounts' });
    expect(b.details).toBeUndefined();
    expect(st.warnings.join('\n')).not.toContain('Fixed-asset register');
    expect((await explainCloseCheck(f.entityId, f.periodos[1], 'asset-register-delta')).total).toBe(0);
  });
});

describe('without the opening accumulated depreciation, it differs by the 72,000.00', () => {
  it('reconcile names 1290: register 2,000.00, ledger 74,000.00, difference 72,000.00; the cost still ties', async () => {
    const tie = await reconcileAssetRegister(sister.tenantId, sister.entityId, '2026-01-31');
    expect(tie.balanced).toBe(false);
    expect(row(tie, '1290')).toMatchObject({ register: '2000.00', ledger: '74000.00', difference: '72000.00' });
    expect(row(tie, '1260')).toMatchObject({ register: '240000.00', ledger: '240000.00', difference: '0.00' });
    expect(tie.rows.filter((r) => r.difference !== '0.00').map((r) => r.code)).toEqual(['1290']);
  });

  it('the close box warns with the figures and does not block', async () => {
    const { st, box: b } = await box(sister, 1);
    expect(b).toMatchObject({
      is_complete: false,
      severity: 'warning',
      details: '1290 (accumulated): register 2000.00, ledger 74000.00, difference 72000.00 ' +
        '(asset reconcile --as-of 2026-01-31 prints every account)',
    });
    expect(st.warnings).toContain(`Fixed-asset register agrees with its control accounts: ${b.details}`);
    expect(st.blocking_issues.join('\n')).not.toContain('Fixed-asset register');
  });

  it('closing explain lists the account apart, and only that one', async () => {
    const e = await explainCloseCheck(sister.entityId, sister.periodos[1], 'asset-register-delta');
    expect(e.total).toBe(1);
    expect(e.renglones).toHaveLength(1);
    expect(e.renglones[0]).toMatchObject({
      account: '1290', role: 'accumulated', assets: 1, register: '2000.00', ledger: '74000.00', difference: '72000.00',
    });
    expect(e.remedio).toMatch(/^mnemosine asset reconcile --as-of/);
  });
});

describe('the register is read as the ledger held it at the date', () => {
  it('a January month reversed on 10 February still counts at 31 January, and from 10 February on neither side has it', async () => {
    await reverseJournalEntry(januaryEntry, f.userId, { reason: 'Synthetic: the month is run again', reversalDate: '2026-02-10' });
    const january = await reconcileAssetRegister(f.tenantId, f.entityId, '2026-01-31');
    expect(january.balanced).toBe(true);
    expect(row(january, '1290')).toMatchObject({ register: '74000.00', ledger: '74000.00' });
    const february = await reconcileAssetRegister(f.tenantId, f.entityId, '2026-02-10');
    expect(february.balanced).toBe(true);
    expect(row(february, '1290')).toMatchObject({ register: '72000.00', ledger: '72000.00' });
  });

  it('that reversal reversed on 20 February: the month is back from that day, and the two dates before say what they said (MNE-001-1433)', async () => {
    const { rows: [mirror] } = await query<{ id: string }>(
      'SELECT reversed_by_entry_id AS id FROM journal_entries WHERE id = $1 AND entity_id = $2', [januaryEntry, f.entityId]
    );
    await reverseJournalEntry(mirror.id, f.userId, { reason: 'Synthetic: the month was right', reversalDate: '2026-02-20' });
    for (const [date, held] of [['2026-01-31', '74000.00'], ['2026-02-10', '72000.00'], ['2026-02-20', '74000.00']]) {
      const tie = await reconcileAssetRegister(f.tenantId, f.entityId, date);
      expect([date, tie.balanced]).toEqual([date, true]);
      expect(row(tie, '1290')).toMatchObject({ register: held, ledger: held });
    }
  });

  it('another entity of the tenant reads only its own register and accounts', async () => {
    const mine = await reconcileAssetRegister(f.tenantId, f.entityId, '2026-01-31');
    const theirs = await reconcileAssetRegister(sister.tenantId, sister.entityId, '2026-01-31');
    expect(new Set(mine.rows.map((r) => r.account_id)).size).toBe(mine.rows.length);
    expect(mine.rows.some((r) => theirs.rows.some((t) => t.account_id === r.account_id))).toBe(false);
  });
});
