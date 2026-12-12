import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { setAccountGovernance } from '../../src/services/accounting/account-service.js';
import { revalueForeignBalances } from '../../src/services/accounting/fx-revaluation.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { getCashFlowStatement } from '../../src/services/reporting/cash-flow-service.js';
import {
  conciliarFlujoDeEfectivo,
  movimientoRealDeEfectivo,
} from '../../src/services/reporting/cash-flow-reconcile.js';
import { registerCashFlowCommand } from '../../src/cli/cashflow-command.js';
import { palette } from '../../src/cli/palette.js';
import { JournalEntryType } from '../../src/types/index.js';

/**
 * MNE-001-873 (#1067) · the cash-flow statement puts short-term bank debt in
 * financing when the account says so, and the effect of exchange-rate changes
 * on cash in a line of its own, after the three activities.
 *
 * By hand:
 *   · July 15th: USD 10,000.00 of share capital into 1112, the dollar bank,
 *     at 18.50: 185,000.00. August opens with 185,000.00 of cash.
 *   · August 5th: a 90-day bank loan of 100,000.00 into 1111, on 2195, a
 *     current liability that `account set 2195 cash-flow-activity=financing`
 *     declares a financing account.
 *   · August closes at 19.00: 10,000 × 19.00 = 190,000.00 against 185,000.00,
 *     a gain of 5,000.00 on the dollar bank, reversed on September 1st.
 * August, before: operating 105,000.00 (5,000.00 of result + 100,000.00 of
 * working capital), financing 0.00.
 * August, after: operating 5,000.00 − 5,000.00 = 0.00, financing 100,000.00,
 * effect on cash 5,000.00; 185,000.00 + 100,000.00 + 5,000.00 = 290,000.00,
 * the ledger's closing cash; `cashflow reconcile` residue 0.00.
 * September: the mirror, result −5,000.00 and effect −5,000.00, operating 0.00.
 * August and September together: the revaluation and its mirror cancel, no
 * effect line.
 */

let f: Fixture;
const AUG = { startDate: '2026-08-01', endDate: '2026-08-31' };
const SEP = { startDate: '2026-09-01', endDate: '2026-09-30' };
const LOAN = '2195';

apartarCatalogos('exchange_rates');

beforeAll(async () => {
  f = await crearInquilino('MNE-001-873 debt and FX effect');
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId });
  for (const [day, rate] of [['2026-07-15', '18.5000'], ['2026-08-31', '19.0000']]) {
    await fijarTipo({ par: exigirPar('USD/MXN'), fecha: day, tasa: rate, fuente: 'dof', creadoPor: f.userId });
  }
  f.cuentas[LOAN] = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1, $2, 'Prestamo bancario a 90 dias', 'liability', 'current_liabilities', $3, 'credit', $4)`,
    [f.cuentas[LOAN], LOAN, f.entityId, f.userId]
  );
  // 1112 is the dollar bank of the base catalogue, under 1110: cash by the
  // role tree, and revalued at the close once it is marked monetary (866).
  await setAccountGovernance(f.cuentas['1112'], { currency_code: 'USD', fx_monetary: true }, f.userId);
  await createJournalEntry(
    f.entityId,
    '2026-07-15',
    JournalEntryType.STANDARD,
    'USD capital contribution',
    [
      {
        account_id: f.cuentas['1112'],
        debit_amount: '185000.0000',
        credit_amount: null,
        currency_code: 'USD',
        foreign_debit: '10000.0000',
        foreign_credit: null,
        exchange_rate: '18.5000000000',
        description: 'USD 10,000.00 at 18.50',
      },
      { account_id: f.cuentas['3100'], debit_amount: null, credit_amount: '185000.0000', description: 'capital' },
    ],
    f.userId,
    { autoPost: true }
  );
  await createJournalEntry(
    f.entityId,
    '2026-08-05',
    JournalEntryType.STANDARD,
    '90-day bank loan',
    [
      { account_id: f.cuentas['1111'], debit_amount: '100000.0000', credit_amount: null, description: 'loan in' },
      { account_id: f.cuentas[LOAN], debit_amount: null, credit_amount: '100000.0000', description: 'loan' },
    ],
    f.userId,
    { autoPost: true }
  );
  const run = await revalueForeignBalances({ tenantId: f.tenantId, entityId: f.entityId }, f.periodos[8], f.userId);
  expect([run.gain, run.loss]).toEqual(['5000.0000', '0.0000']);
}, 120_000);

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('MNE-001-873 · account set declares the cash-flow activity of an account', () => {
  it('refuses an activity outside the three, and one on an account outside the balance sheet', async () => {
    const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as { messageKey?: { key: string } });
    expect(
      (await refusal(setAccountGovernance(f.cuentas[LOAN], { cash_flow_activity: 'lending' as never }, f.userId)))?.messageKey?.key
    ).toBe('error.VALIDATION_ERROR.account_cash_flow_activity_unknown');
    expect(
      (await refusal(setAccountGovernance(f.cuentas['4100'], { cash_flow_activity: 'financing' }, f.userId)))?.messageKey?.key
    ).toBe('error.VALIDATION_ERROR.account_cash_flow_activity_not_balance_sheet');
  });

  it('marks 2195 as financing, with its audit row, and the database holds the domain', async () => {
    const marked = await setAccountGovernance(f.cuentas[LOAN], { cash_flow_activity: 'financing' }, f.userId, '90-day bank loan');
    expect(marked).toMatchObject({ cash_flow_activity: 'financing' });
    const audit = await query<{ new_values: Record<string, unknown> }>(
      `SELECT new_values FROM audit_log WHERE entity_type = 'account' AND entity_id = $1 ORDER BY timestamp DESC LIMIT 1`,
      [f.cuentas[LOAN]]
    );
    expect(audit.rows[0].new_values).toEqual({ cash_flow_activity: 'financing' });
    await expect(
      query(`UPDATE accounts SET cash_flow_activity = 'lending' WHERE id = $1`, [f.cuentas[LOAN]])
    ).rejects.toThrow(/accounts_cash_flow_activity_domain/);
  });
});

describe('MNE-001-873 · August: the loan in financing, the revaluation in its own line', () => {
  it('operating 0.00, financing 100,000.00, effect 5,000.00, net change 105,000.00', async () => {
    const cf = await getCashFlowStatement(f.entityId, AUG);
    expect(cf.net_income).toBe('5000.0000');
    expect([cf.operating_activities.total, cf.investing_activities.total, cf.financing_activities.total]).toEqual([
      '0.0000',
      '0.0000',
      '100000.0000',
    ]);
    expect(cf.operating_activities.fx_effect_adjustment).toBe('-5000.0000');
    expect(cf.operating_activities.working_capital.total).toBe('0.0000');
    expect(cf.financing_activities.lines.map((l) => [l.code, l.amount])).toEqual([[LOAN, '100000.0000']]);
    expect(cf.net_cash_flow).toBe('100000.0000');
    expect(cf.fx_effect_on_cash.total).toBe('5000.0000');
    expect(cf.fx_effect_on_cash.lines.map((l) => [l.code, l.amount])).toEqual([['1112', '5000.0000']]);
    expect(cf.net_change_in_cash).toBe('105000.0000');
    expect(cf.self_check?.all_classified).toBe(true);
  });

  it('opening + flows + effect = closing, and reconcile ties with residue 0.00', async () => {
    const cf = await getCashFlowStatement(f.entityId, AUG);
    const cash = await movimientoRealDeEfectivo(f.entityId, AUG);
    expect([cash.saldo_inicial, cash.variacion, cash.saldo_final]).toEqual(['185000.0000', '105000.0000', '290000.0000']);
    const tie = await conciliarFlujoDeEfectivo(f.entityId, { ...AUG, derivado: cf });
    expect(tie.residuo).toMatchObject({ derivado: '105000.0000', real: '105000.0000', importe: '0.0000', cuadra: true });
  });
});

describe('MNE-001-873 · September: the day-1 mirror is an effect too', () => {
  it('result −5,000.00, operating 0.00, effect −5,000.00', async () => {
    const cf = await getCashFlowStatement(f.entityId, SEP);
    expect(cf.net_income).toBe('-5000.0000');
    expect(cf.operating_activities.total).toBe('0.0000');
    expect(cf.fx_effect_on_cash.total).toBe('-5000.0000');
    expect(cf.net_change_in_cash).toBe('-5000.0000');
    const tie = await conciliarFlujoDeEfectivo(f.entityId, { ...SEP, derivado: cf });
    expect(tie.residuo.importe).toBe('0.0000');
  });

  it('August and September together: the revaluation and its mirror cancel, no effect line', async () => {
    const cf = await getCashFlowStatement(f.entityId, { startDate: AUG.startDate, endDate: SEP.endDate });
    expect(cf.fx_effect_on_cash).toEqual({ total: '0.0000', lines: [] });
    expect(cf.operating_activities.total).toBe('0.0000');
    expect(cf.financing_activities.total).toBe('100000.0000');
  });
});

describe('MNE-001-873 · through the binary: cashflow generate and cashflow reconcile', () => {
  async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const program = new Command('mnemosine');
    let code = -1;
    const out: string[] = [];
    const err: string[] = [];
    const into = (sink: string[]) =>
      ((chunk: unknown) => {
        sink.push(String(chunk));
        return true;
      }) as unknown as typeof process.stdout.write;
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(into(out));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(into(err));
    try {
      registerCashFlowCommand(program, {
        palette: palette(process.stdout),
        shutdown: (c: number) => {
          code = c;
        },
        reportError: (e: unknown) => {
          err.push(`${(e as Error).message}\n`);
        },
      });
      await program.parseAsync(
        ['node', 'mnemosine', 'cashflow', ...argv, '--tenant', f.tenantId, '--entity', f.entityId, '--period', '2026-08', '--json'],
        { from: 'node' }
      );
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    return { code, out: out.join(''), err: err.join('') };
  }

  it('generate prints the effect after the three activities, and the tie with residue 0.00', async () => {
    const r = await run(['generate']);
    expect(r.code).toBe(0);
    const rows = (JSON.parse(r.out) as { rows: Array<{ section: string; line: string; code: string; name: string; amount: string }> }).rows;
    const named = (name: string) => rows.find((x) => x.name === name)?.amount;
    expect(named('Net cash from operating activities')).toBe('0.0000');
    expect(named('Net cash from financing activities')).toBe('100000.0000');
    expect(named('Effect of exchange-rate changes on cash')).toBe('5000.0000');
    expect(named('Net change in cash')).toBe('105000.0000');
    const order = rows.map((x) => x.name);
    expect(order.indexOf('Effect of exchange-rate changes on cash')).toBeGreaterThan(order.indexOf('Net cash from financing activities'));
    expect(named('Residue (statement net − ledger movement)')).toBe('0.0000');
  });

  it('reconcile --strict exits 0 with residue 0.00', async () => {
    const r = await run(['reconcile', '--strict']);
    expect(r.code).toBe(0);
    const rows = (JSON.parse(r.out) as { rows: Array<{ line: string; amount: string }> }).rows;
    expect(rows.find((x) => x.line === 'residuo')?.amount).toBe('0.0000');
    expect(rows.find((x) => x.line === 'derivado')?.amount).toBe('105000.0000');
  });
});
