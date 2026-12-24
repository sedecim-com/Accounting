import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JournalEntryType } from '../../src/types/index.js';
import { closeDatabase, query } from '../../src/database/connection.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { getAccountBalanceByPeriod } from '../../src/services/accounting/account-service.js';
import { getAuxiliaryView, getTrialBalance } from '../../src/services/reporting/report-service.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

/**
 * MNE-001-1302 (#1782). The Código de Comercio art. 35 asks the ledger for the
 * balance at the end of the period just before. The auxiliary and the balance
 * by period read it from the carry, which only the hard close of that period
 * writes: with July open, August opened at 0.00.
 */
let f: Fixture;

const post = (date: string, debit: string, credit: string, amount: string) =>
  createJournalEntry(f.entityId, new Date(`${date}T00:00:00Z`), JournalEntryType.STANDARD, 'MNE-001-1302', [
    { account_id: debit, debit_amount: amount, credit_amount: null, description: 'x' },
    { account_id: credit, debit_amount: null, credit_amount: amount, description: 'x' },
  ], f.userId, { autoPost: true });

const byPeriod = async (code: string, period: string) => {
  const rows = await getAccountBalanceByPeriod(f.entityId, f.cuentas[code], { period });
  expect(rows).toHaveLength(1);
  return rows[0];
};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1302 opening balance');
  await post('2026-07-10', f.cuentas['1111'], f.cuentas['4100'], '10000.00');
  await post('2026-08-12', f.cuentas['1111'], f.roles['cxc'], '2500.00');
}, 180_000);

afterAll(() => closeDatabase());

describe('the opening balance is the one of the ledger, with the month before still open', () => {
  it('ACCEPTANCE: 10,000.00 at 31 July and 2,500.00 of August debits open at 10,000.00 and end at 12,500.00, as in the trial balance', async () => {
    const auxiliary = await getAuxiliaryView(f.entityId, '1111', '2026-08');
    expect(auxiliary).toMatchObject({
      inicial: '10000.0000', cargos: '2500.0000', abonos: '0.0000', final: '12500.0000', final_calculado: '12500.0000',
      inicial_confiable: false, arrastre_distinto: null,
    });
    expect(await byPeriod('1111', '2026-08')).toMatchObject({
      beginning_balance: '10000.0000', debit_total: '2500.0000', credit_total: '0.0000', ending_balance: '12500.0000',
    });
    const trial = await getTrialBalance(f.entityId, { fiscalPeriodId: f.periodos[8] });
    expect(trial.rows.find((r) => r.account_code === '1111')).toMatchObject({
      beginning_balance: '10000.0000', final_balance: '12500.0000',
    });
  });

  it('a month without movement still says what the account holds', async () => {
    expect(await byPeriod('1111', '2026-09')).toMatchObject({
      beginning_balance: '12500.0000', debit_total: '0.0000', credit_total: '0.0000', ending_balance: '12500.0000',
    });
  });

  it('an income account opens January at 0.00 and carries its balance within the year', async () => {
    expect((await getAuxiliaryView(f.entityId, '4100', '2026-01')).inicial).toBe('0.0000');
    expect(await byPeriod('4100', '2026-08')).toMatchObject({ beginning_balance: '-10000.0000', ending_balance: '-10000.0000' });
  });

  it('when the carry of a closed month differs, the ledger wins and the difference is named', async () => {
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1`, [f.periodos[7]]);
    await query(
      `UPDATE account_balances SET beginning_balance = 9990, ending_balance = 12490 WHERE account_id = $1 AND fiscal_period_id = $2`,
      [f.cuentas['1111'], f.periodos[8]]
    );
    try {
      const different = { carried: '9990.0000', difference: '10.0000' };
      expect(await getAuxiliaryView(f.entityId, '1111', '2026-08')).toMatchObject({
        inicial: '10000.0000', final: '12500.0000', inicial_confiable: true, arrastre_distinto: different,
      });
      expect(await byPeriod('1111', '2026-08')).toMatchObject({ beginning_balance: '10000.0000', carry_differs: different });
      // An income account is not carried at the close: its seed is no claim.
      expect((await getAuxiliaryView(f.entityId, '4100', '2026-08')).arrastre_distinto).toBeNull();
    } finally {
      await query(`UPDATE fiscal_periods SET status = 'open' WHERE id = $1`, [f.periodos[7]]);
    }
  });
});
