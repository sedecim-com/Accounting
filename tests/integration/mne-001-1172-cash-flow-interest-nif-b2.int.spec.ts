import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import Decimal from 'decimal.js';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { setAccountGovernance } from '../../src/services/accounting/account-service.js';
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
 * MNE-001-1172 (#1067) · an entity on NIF presents interest in the cash-flow
 * statement as NIF B-2 classifies it: received in investing, paid in
 * financing, once the income and expense accounts that hold it are marked.
 *
 * By hand, for each entity:
 *   · July 10th: 100,000.00 of share capital into 1111. August opens with
 *     100,000.00 of cash.
 *   · August 20th: the bank pays 1,200.00 of interest into 1111, on 4315
 *     (`account set 4315 cash-flow-interest=received`).
 *   · August 25th: 3,000.00 of interest on a loan is paid from 1111, on 6315
 *     (`account set 6315 cash-flow-interest=paid`).
 * August, net income 1,200.00 − 3,000.00 = −1,800.00.
 *   · Before (and for an entity on US GAAP): operating −1,800.00, investing
 *     and financing 0.00.
 *   · After, on NIF: net income −1,800.00 with the interest taken out of it
 *     (−1,200.00 + 3,000.00), operating 0.00; investing 1,200.00; financing
 *     −3,000.00.
 * Either way the net change is −1,800.00: 100,000.00 − 1,800.00 = 98,200.00,
 * the ledger's closing cash, and `cashflow reconcile` residue 0.00.
 */

const AUG = { startDate: '2026-08-01', endDate: '2026-08-31' };

async function books(name: string, standard: 'mx_nif' | 'us_gaap'): Promise<Fixture> {
  const f = await crearInquilino(name, { norma: standard });
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId });
  for (const [code, name, type, fs, balance] of [
    ['4315', 'Intereses ganados', 'revenue', 'other_income', 'credit'],
    ['6315', 'Intereses pagados', 'expense', 'other_expenses', 'debit'],
  ]) {
    f.cuentas[code] = uuidv4();
    await query(
      `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [f.cuentas[code], code, name, type, fs, f.entityId, balance, f.userId]
    );
  }
  const post = (date: string, description: string, debit: string, credit: string, amount: string) =>
    createJournalEntry(
      f.entityId,
      date,
      JournalEntryType.STANDARD,
      description,
      [
        { account_id: f.cuentas[debit], debit_amount: amount, credit_amount: null, description },
        { account_id: f.cuentas[credit], debit_amount: null, credit_amount: amount, description },
      ],
      f.userId,
      { autoPost: true }
    );
  await post('2026-07-10', 'capital', '1111', '3100', '100000.0000');
  await post('2026-08-20', 'interest collected', '1111', '4315', '1200.0000');
  await post('2026-08-25', 'interest paid', '6315', '1111', '3000.0000');
  return f;
}

let nif: Fixture;
let gaap: Fixture;

beforeAll(async () => {
  gaap = await books('MNE-001-1172 interest on US GAAP', 'us_gaap');
  nif = await books('MNE-001-1172 interest on NIF', 'mx_nif');
}, 120_000);

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

const sections = (cf: Awaited<ReturnType<typeof getCashFlowStatement>>) => [
  cf.operating_activities.total,
  cf.investing_activities.total,
  cf.financing_activities.total,
];

describe('MNE-001-1172 · account set marks the interest an income or expense account holds', () => {
  it('refuses a word outside the two, and a mark on the wrong type of account', async () => {
    enterTenant(nif.tenantId);
    const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as { messageKey?: { key: string } });
    expect(
      (await refusal(setAccountGovernance(nif.cuentas['4315'], { cash_flow_interest: 'earned' as never }, nif.userId)))?.messageKey?.key
    ).toBe('error.VALIDATION_ERROR.account_cash_flow_interest_unknown');
    for (const [code, mark] of [['6315', 'received'], ['4315', 'paid'], ['1111', 'paid']] as const) {
      expect(
        (await refusal(setAccountGovernance(nif.cuentas[code], { cash_flow_interest: mark }, nif.userId)))?.messageKey?.key
      ).toBe('error.VALIDATION_ERROR.account_cash_flow_interest_wrong_type');
    }
  });

  it('before the mark, the interest is in operating', async () => {
    enterTenant(nif.tenantId);
    const cf = await getCashFlowStatement(nif.entityId, AUG);
    expect(sections(cf)).toEqual(['-1800.0000', '0.0000', '0.0000']);
  });

  it('marks 4315 received and 6315 paid, with their audit rows, and the database holds the domain', async () => {
    for (const f of [nif, gaap]) {
      enterTenant(f.tenantId);
      expect(await setAccountGovernance(f.cuentas['4315'], { cash_flow_interest: 'received' }, f.userId, 'bank interest'))
        .toMatchObject({ cash_flow_interest: 'received' });
      expect(await setAccountGovernance(f.cuentas['6315'], { cash_flow_interest: 'paid' }, f.userId, 'loan interest'))
        .toMatchObject({ cash_flow_interest: 'paid' });
    }
    enterTenant(nif.tenantId);
    const audit = await query<{ new_values: Record<string, unknown> }>(
      `SELECT new_values FROM audit_log WHERE entity_type = 'account' AND entity_id = $1 ORDER BY timestamp DESC LIMIT 1`,
      [nif.cuentas['6315']]
    );
    expect(audit.rows[0].new_values).toEqual({ cash_flow_interest: 'paid' });
    await expect(
      query(`UPDATE accounts SET cash_flow_interest = 'earned' WHERE id = $1`, [nif.cuentas['4315']])
    ).rejects.toThrow(/accounts_cash_flow_interest_domain/);
  });
});

describe('MNE-001-1172 · August on NIF: received in investing, paid in financing', () => {
  it('operating 0.00, investing 1,200.00, financing −3,000.00, net −1,800.00', async () => {
    enterTenant(nif.tenantId);
    const cf = await getCashFlowStatement(nif.entityId, AUG);
    expect(cf.net_income).toBe('-1800.0000');
    expect(sections(cf)).toEqual(['0.0000', '1200.0000', '-3000.0000']);
    expect(cf.investing_activities.lines.map((l) => [l.code, l.amount, l.interest])).toEqual([['4315', '1200.0000', 'received']]);
    expect(cf.financing_activities.lines.map((l) => [l.code, l.amount, l.interest])).toEqual([['6315', '-3000.0000', 'paid']]);
    expect(cf.net_cash_flow).toBe('-1800.0000');
    expect(cf.fx_effect_on_cash.total).toBe('0.0000');
    expect(cf.net_change_in_cash).toBe('-1800.0000');
    expect(cf.self_check?.all_classified).toBe(true);
  });

  it('opening + flows + effect = closing, and reconcile ties with residue 0.00', async () => {
    enterTenant(nif.tenantId);
    const cf = await getCashFlowStatement(nif.entityId, AUG);
    const cash = await movimientoRealDeEfectivo(nif.entityId, AUG);
    expect([cash.saldo_inicial, cash.variacion, cash.saldo_final]).toEqual(['100000.0000', '-1800.0000', '98200.0000']);
    expect(new Decimal(cash.saldo_inicial).plus(cf.net_cash_flow).plus(cf.fx_effect_on_cash.total).toFixed(4)).toBe(cash.saldo_final);
    const tie = await conciliarFlujoDeEfectivo(nif.entityId, { ...AUG, derivado: cf });
    expect(tie.residuo).toMatchObject({ derivado: '-1800.0000', real: '-1800.0000', importe: '0.0000', cuadra: true });
  });
});

describe('MNE-001-1172 · an entity on another framework keeps interest in operating', () => {
  it('US GAAP, the same marks: operating −1,800.00, investing and financing 0.00', async () => {
    enterTenant(gaap.tenantId);
    const cf = await getCashFlowStatement(gaap.entityId, AUG);
    expect(sections(cf)).toEqual(['-1800.0000', '0.0000', '0.0000']);
    expect(cf.net_change_in_cash).toBe('-1800.0000');
  });
});

describe('MNE-001-1172 · through the binary: cashflow generate and cashflow reconcile', () => {
  async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    enterTenant(nif.tenantId);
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
        ['node', 'mnemosine', 'cashflow', ...argv, '--tenant', nif.tenantId, '--entity', nif.entityId, '--period', '2026-08', '--json'],
        { from: 'node' }
      );
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    return { code, out: out.join(''), err: err.join('') };
  }

  it('generate prints the interest in investing and financing, and the tie with residue 0.00', async () => {
    const r = await run(['generate']);
    expect(r.code).toBe(0);
    const rows = (JSON.parse(r.out) as { rows: Array<{ section: string; line: string; code: string; name: string; amount: string }> }).rows;
    const named = (name: string) => rows.find((x) => x.name === name)?.amount;
    expect(named('Net cash from operating activities')).toBe('0.0000');
    expect(named('Net cash from investing activities')).toBe('1200.0000');
    expect(named('Net cash from financing activities')).toBe('-3000.0000');
    expect(named('Net change in cash')).toBe('-1800.0000');
    expect(rows.filter((x) => x.code === '6315').map((x) => [x.section, x.amount])).toEqual([
      ['operating', '3000.0000'],
      ['financing', '-3000.0000'],
    ]);
    expect(named('Residue (statement net − ledger movement)')).toBe('0.0000');
  });

  it('reconcile --strict exits 0 with residue 0.00', async () => {
    const r = await run(['reconcile', '--strict']);
    expect(r.code).toBe(0);
    const rows = (JSON.parse(r.out) as { rows: Array<{ line: string; amount: string }> }).rows;
    expect(rows.find((x) => x.line === 'residuo')?.amount).toBe('0.0000');
    expect(rows.find((x) => x.line === 'derivado')?.amount).toBe('-1800.0000');
  });
});
