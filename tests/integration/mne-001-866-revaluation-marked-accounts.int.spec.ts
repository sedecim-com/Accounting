import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { setAccountGovernance } from '../../src/services/accounting/account-service.js';
import { revalueForeignBalances } from '../../src/services/accounting/fx-revaluation.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';

/**
 * MNE-001-866 (#1066) · the closing revaluation reaches every monetary account
 * the firm marks, and names the foreign balance nobody marked (NIF B-15).
 *
 * By hand. On August 10th at 18.50:
 *   · a USD 10,000.00 loan into the bank: 10,000.00 × 18.50 = 185,000.00 on 2510;
 *   · USD 2,000.00 more owed on 2520, nobody marked it: 37,000.00;
 *   · a USD 500.00 advance paid from the bank on 1180: 9,250.00.
 * August closes at 19.00:
 *   · 2510 (marked): −10,000.00 × 19.00 = −190,000.00 against −185,000.00, a loss of 5,000.00;
 *   · the bank: 10,000 + 2,000 − 500 = USD 11,500.00, 218,500.00 against 212,750.00, a gain of 5,750.00;
 *   · 2520 and 1180 are listed apart, not revalued: before the mark 2510 would have stayed at 185,000.00.
 */

let f: Fixture;
const DAY = '2026-08-10';
const code = { loan: '2510', other: '2520', advance: '1180' };
const ctx = () => ({ tenantId: f.tenantId, entityId: f.entityId });
const usd = (side: 'debit' | 'credit', foreign: string, functional: string) => ({
  debit_amount: side === 'debit' ? functional : null,
  credit_amount: side === 'credit' ? functional : null,
  currency_code: 'USD',
  foreign_debit: side === 'debit' ? foreign : null,
  foreign_credit: side === 'credit' ? foreign : null,
  exchange_rate: '18.5000000000',
});
const post = (description: string, lines: Parameters<typeof createJournalEntry>[4]) =>
  createJournalEntry(f.entityId, DAY, JournalEntryType.STANDARD, description, lines, f.userId, { autoPost: true });
const account = async (key: keyof typeof code, type: string, category: string, normal: string): Promise<void> => {
  f.cuentas[code[key]] = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [f.cuentas[code[key]], code[key], `USD ${key}`, type, category, f.entityId, normal, f.userId]
  );
};
const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as { code: string; messageKey?: { key: string } });

apartarCatalogos('exchange_rates');

beforeAll(async () => {
  f = await crearInquilino('MNE-001-866 marked monetary accounts');
  await seedPolicies({ tenantId: f.tenantId });
  for (const [day, rate] of [[DAY, '18.5000'], ['2026-08-31', '19.0000']]) {
    await fijarTipo({ par: exigirPar('USD/MXN'), fecha: day, tasa: rate, fuente: 'dof', creadoPor: f.userId });
  }
  await account('loan', 'liability', 'long_term_liabilities', 'credit');
  await account('other', 'liability', 'current_liabilities', 'credit');
  await account('advance', 'asset', 'current_assets', 'debit');
}, 120_000);

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('MNE-001-866 · account set marks an account as monetary in its currency', () => {
  it('refuses the mark without a currency, in the functional currency, or on an account outside the balance sheet', async () => {
    expect((await refusal(setAccountGovernance(f.cuentas['2510'], { fx_monetary: true }, f.userId)))?.messageKey?.key)
      .toBe('error.VALIDATION_ERROR.account_monetary_needs_currency');
    expect((await refusal(setAccountGovernance(f.cuentas['2510'], { currency_code: 'MXN', fx_monetary: true }, f.userId)))?.messageKey?.key)
      .toBe('error.VALIDATION_ERROR.account_monetary_in_functional_currency');
    expect((await refusal(setAccountGovernance(f.cuentas['4100'], { currency_code: 'USD', fx_monetary: true }, f.userId)))?.messageKey?.key)
      .toBe('error.VALIDATION_ERROR.account_monetary_not_balance_sheet');
    const still = await query<{ fx_monetary: boolean | null }>('SELECT fx_monetary FROM accounts WHERE id = $1', [f.cuentas['2510']]);
    expect(still.rows[0].fx_monetary).toBeNull();
  });

  it('marks the loan in USD, and leaves it in the audit trail', async () => {
    const marked = await setAccountGovernance(f.cuentas['2510'], { currency_code: 'USD', fx_monetary: true }, f.userId, 'USD bank loan');
    expect(marked).toMatchObject({ currency_code: 'USD', fx_monetary: true });
    const audit = await query<{ new_values: Record<string, unknown> }>(
      `SELECT new_values FROM audit_log WHERE entity_type = 'account' AND entity_id = $1 ORDER BY timestamp DESC LIMIT 1`,
      [f.cuentas['2510']]
    );
    expect(audit.rows[0].new_values).toEqual({ currency_code: 'USD', fx_monetary: true });
  });

  it('the database itself refuses a mark without a currency', async () => {
    await expect(query('UPDATE accounts SET currency_code = NULL WHERE id = $1', [f.cuentas['2510']])).rejects.toThrow(
      /accounts_fx_monetary_needs_currency/
    );
  });
});

describe('MNE-001-866 · the engine refuses a line without its origin on a marked account', () => {
  it('a peso line on 2510 is refused, naming the line, and nothing is written', async () => {
    const before = await query('SELECT 1 FROM journal_entries WHERE entity_id = $1', [f.entityId]);
    const e = await refusal(
      post('Peso line on a dollar loan', [
        { account_id: f.roles.banco, debit_amount: '100.00', credit_amount: null, description: 'bank' },
        { account_id: f.cuentas['2510'], debit_amount: null, credit_amount: '100.00', description: 'loan in pesos' },
      ])
    );
    expect(e?.code).toBe('LINE_WITHOUT_ORIGIN_ON_MONETARY_ACCOUNT');
    const after = await query('SELECT 1 FROM journal_entries WHERE entity_id = $1', [f.entityId]);
    expect(after.rowCount).toBe(before.rowCount);
  });

  it('the loan with its origin is posted', async () => {
    await post('USD loan', [
      { account_id: f.roles.banco, description: 'USD loan received', ...usd('debit', '10000.0000', '185000.0000') },
      { account_id: f.cuentas['2510'], description: 'USD loan', ...usd('credit', '10000.0000', '185000.0000') },
    ]);
    await post('USD owed, unmarked', [
      { account_id: f.roles.banco, description: 'USD received', ...usd('debit', '2000.0000', '37000.0000') },
      { account_id: f.cuentas['2520'], description: 'USD owed', ...usd('credit', '2000.0000', '37000.0000') },
    ]);
    await post('USD advance', [
      { account_id: f.cuentas['1180'], description: 'USD advance', ...usd('debit', '500.0000', '9250.0000') },
      { account_id: f.roles.banco, description: 'USD paid', ...usd('credit', '500.0000', '9250.0000') },
    ]);
  });
});

describe('MNE-001-866 · closing fx revalue reaches the marked loan and lists the rest apart', () => {
  it('the dry run revalues the loan to 190,000.00 (a loss of 5,000.00) and lists 1180 and 2520, unrevalued', async () => {
    const run = await revalueForeignBalances(ctx(), f.periodos[8], f.userId, { dryRun: true });
    expect(run.lines.map((l) => [l.accountCode, l.foreignBalance, l.bookBalance, l.revaluedBalance, l.difference])).toEqual(
      expect.arrayContaining([
        ['2510', '-10000.0000', '-185000.0000', '-190000.0000', '-5000.0000'],
        [expect.any(String), '11500.0000', '212750.0000', '218500.0000', '5750.0000'],
      ])
    );
    expect(run.lines).toHaveLength(2);
    expect([run.gain, run.loss]).toEqual(['5750.0000', '5000.0000']);
    expect(run.unmarked.map((u) => [u.accountCode, u.currency, u.foreignBalance, u.bookBalance])).toEqual([
      ['1180', 'USD', '500.0000', '9250.0000'],
      ['2520', 'USD', '-2000.0000', '-37000.0000'],
    ]);
  });

  it('the advance declared non-monetary leaves the list; under block the run is refused naming 2520', async () => {
    await setAccountGovernance(f.cuentas['1180'], { fx_monetary: false }, f.userId, 'an advance is not a monetary item');
    await resolvePolicy({ tenantId: f.tenantId }, 'fx_revaluation_unmarked_account', 'block', f.userId);
    const e = await refusal(revalueForeignBalances(ctx(), f.periodos[8], f.userId, { dryRun: true }));
    expect(e).toMatchObject({ code: 'FX_REVALUATION_UNMARKED_ACCOUNT' });
    expect(String((e as unknown as Error).message)).toMatch(/2520 USD -2000\.0000/);
    expect(String((e as unknown as Error).message)).not.toMatch(/1180/);
    expect((await query('SELECT 1 FROM fx_revaluation_runs WHERE entity_id = $1', [f.entityId])).rowCount).toBe(0);
  });

  it('back on warn, the run posts the loss of 5,000.00 on the loan and reverses it on September 1st', async () => {
    await reopenPolicy({ tenantId: f.tenantId }, 'fx_revaluation_unmarked_account', 'it@example.test');
    await resolvePolicy({ tenantId: f.tenantId }, 'fx_revaluation_unmarked_account', 'warn', f.userId);
    const run = await revalueForeignBalances(ctx(), f.periodos[8], f.userId);
    expect(run.entry).not.toBeNull();
    expect(run.unmarked.map((u) => u.accountCode)).toEqual(['2520']);
    const lines = await query<{ account_id: string; debit: string | null; credit: string | null }>(
      `SELECT account_id, debit_amount::text AS debit, credit_amount::text AS credit
         FROM journal_entry_lines WHERE journal_entry_id = $1 ORDER BY line_number`,
      [run.entry?.id]
    );
    const at = (id: string) => lines.rows.find((l) => l.account_id === id);
    expect(at(f.cuentas['2510'])).toMatchObject({ debit: null, credit: '5000.0000' });
    expect(at(f.roles.perdida_cambiaria)).toMatchObject({ debit: '5000.0000', credit: null });
    expect(at(f.cuentas['2520'])).toBeUndefined();
    const mirror = await query<{ d: string }>(
      `SELECT to_char(entry_date, 'YYYY-MM-DD') AS d FROM journal_entries WHERE id = $1`,
      [run.reversal?.id]
    );
    expect(mirror.rows[0].d).toBe('2026-09-01');
  });
});
