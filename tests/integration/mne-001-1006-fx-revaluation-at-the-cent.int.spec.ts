import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { insertLegacyPostedEntry } from './helpers/legacy-entry.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { revalueForeignBalances, type RevaluationRun } from '../../src/services/accounting/fx-revaluation.js';
import { JournalEntryType } from '../../src/types/index.js';

// MNE-001-1006 (part 2) · THE CLOSING REVALUATION OVER A BOOK POSTED AT FOUR
// DECIMALS. USD 33.35 entered at 17.1141 before the cent rule booked
// 570.7552. At 17.20 it is worth 573.62: a difference of 2.8648, which the
// ledger refuses since MNE-001-862 part 2g, while the dry run planned it as
// if it would post. The difference posts at the cent, half up (2.86), and
// the 0.0048 left on the account is the census's (`ledger subcent correct`,
// MNE-001-863); the dry run reaches the live run's verdict.

let f: Fixture;
const ctx = () => ({ tenantId: f.tenantId, entityId: f.entityId });
apartarCatalogos('exchange_rates');

/** What a run plans or posts, line by line, without its ids. */
function planOf(run: RevaluationRun): unknown {
  return {
    gain: run.gain,
    loss: run.loss,
    lines: run.lines.map((l) => [l.accountCode, l.currency, l.bookBalance, l.revaluedBalance, l.alreadyPosted, l.difference]),
  };
}

async function linesOf(entryId: string): Promise<Array<{ code: string; debit: string | null; credit: string | null }>> {
  return (await query<{ code: string; debit: string | null; credit: string | null }>(
    `SELECT a.code, l.debit_amount AS debit, l.credit_amount AS credit
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 ORDER BY l.line_number`,
    [entryId]
  )).rows;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1006 · FX revaluation at the cent');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2026-08-31', tasa: '17.2000', fuente: 'dof', creadoPor: f.userId });
  await insertLegacyPostedEntry({
    entityId: f.entityId, date: '2026-08-20', entryType: JournalEntryType.STANDARD, userId: f.userId,
    description: 'USD 33.35 at 17.1141, before the cent rule',
    lines: [
      { account_id: f.roles.banco, debit_amount: '570.7552', credit_amount: null, description: 'USD 33.35',
        currency_code: 'USD', foreign_debit: '33.3500', exchange_rate: '17.1141000000' },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '570.7552', description: 'Revenue' },
    ],
  });
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('MNE-001-1006 · a foreign balance booked at four decimals before the cent rule', () => {
  let planned: RevaluationRun;

  it('R1 · the dry run plans the difference at the cent: 573.62 − 570.7552 = 2.8648 is 2.86', async () => {
    planned = await revalueForeignBalances(ctx(), f.periodos[8], f.userId, { dryRun: true });
    expect(planOf(planned)).toEqual({
      gain: '2.8600',
      loss: '0.0000',
      lines: [['1111', 'USD', '570.7552', '573.6200', '0.0000', '2.8600']],
    });
  });

  it('R2 · the live run posts exactly what the dry run planned, and mirrors it on day 1 of September', async () => {
    const run = await revalueForeignBalances(ctx(), f.periodos[8], f.userId, {
      expect: { gain: planned.gain, loss: planned.loss },
    });
    expect(planOf(run)).toEqual(planOf(planned));
    expect(await linesOf(run.entry!.id)).toEqual([
      { code: '1111', debit: '2.8600', credit: null },
      { code: expect.any(String) as unknown as string, debit: null, credit: '2.8600' },
    ]);
    expect((await linesOf(run.reversal!.id)).map((l) => [l.debit, l.credit])).toEqual([
      [null, '2.8600'],
      ['2.8600', null],
    ]);
    expect(run.reversalDate).toBe('2026-09-01');
  });

  it('R3 · a second run finds nothing moved: the 0.0048 left is no supplement, it is the census\'s', async () => {
    const again = await revalueForeignBalances(ctx(), f.periodos[8], f.userId, { dryRun: true });
    expect(again.alreadyRun).not.toBeNull();
    expect(again.lines.map((l) => [l.alreadyPosted, l.difference])).toEqual([['2.8600', '0.0000']]);
    const live = await revalueForeignBalances(ctx(), f.periodos[8], f.userId);
    expect(live.entry).toBeNull();
    expect(live.alreadyRun?.sequence).toBe(1);
  });
});

describe('MNE-001-1006 · the dry run says what the live run will', () => {
  it('P1 · with the gain account unmapped, the dry run refuses as the live run does, naming the role', async () => {
    await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2026-09-30', tasa: '17.5000', fuente: 'dof', creadoPor: f.userId });
    await query(`DELETE FROM account_roles WHERE entity_id = $1 AND role = 'utilidad_cambiaria'`, [f.entityId]);
    const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as { code?: string; messageKey?: unknown });
    const live = await refusal(revalueForeignBalances(ctx(), f.periodos[9], f.userId));
    const dry = await refusal(revalueForeignBalances(ctx(), f.periodos[9], f.userId, { dryRun: true }));
    expect(live?.code).toBe('MISSING_ROLE_ACCOUNT');
    expect(dry).toEqual(live);
    expect(dry?.messageKey).toEqual({ key: 'error.MISSING_ROLE_ACCOUNT.fx_revaluation', params: { role: 'utilidad_cambiaria' } });
  });
});
