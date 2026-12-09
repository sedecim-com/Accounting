import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { insertLegacyPostedEntry } from './helpers/legacy-entry.js';
import { drainAttestations, postJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { verificarBalanza } from '../../src/services/sat/anexo24/balanza-service.js';
import { censusSubcentBalances, censusSubcentWithParents, draftSubcentAdjustment } from '../../src/services/accounting/subcent-census.js';

/**
 * MNE-001-1026 (#1066) · THE PARENT ACCOUNTS OF THE ANEXO 24 TRIAL BALANCE
 * AFTER `ledger subcent correct`, MEASURED AGAINST POSTGRES.
 *
 * The file declares 6100 with 6110, 6120 and 6130 summed under it, and 6000
 * above it. Each case posts on 20 January, at four decimals as before
 * MNE-001-862, closes January and posts the adjusting draft on 28 February.
 *
 * Same side: 10.0040 to each subaccount, 30.0120 from 1111.
 *   6100 in January: 0 + 30.01 − 0 = 30.01 (30.0120). Squares.
 *   February: 6100 30.01 + 0 − 0.01 (0.0120) = 30.00. Squares.
 *
 * Both sides: 10.0040 to 6110 and 6120, 5.0040 from 6130, 15.0040 from 1111.
 *   Each subaccount squares: 10.00 = 10.00, −5.00 = −5.00.
 *   6100 in January: 0 + 20.01 (20.0080) − 5.00 (5.0040) = 15.01 against
 *   SaldoFin 15.00 (15.0040). February: the adjustment credits 0.0040 to 6110
 *   and 6120 and debits 0.0040 to 6130, so 6100 declares 15.00 + 0.00
 *   (0.0040) − 0.01 (0.0080) = 14.99 against SaldoFin 15.00.
 */

let same: Fixture;
let both: Fixture;

const legacy = (x: Fixture, lines: Array<[code: string, debit: string | null, credit: string | null]>) =>
  insertLegacyPostedEntry({
    entityId: x.entityId, date: '2026-01-20', entryType: JournalEntryType.STANDARD,
    description: 'Posted before MNE-001-862', userId: x.userId,
    lines: lines.map(([code, debit, credit]) => ({ account_id: x.cuentas[code], debit_amount: debit, credit_amount: credit, description: code })),
  });

const parentsNamed = async (x: Fixture): Promise<Array<[string, string[]]>> =>
  (await censusSubcentWithParents(x.entityId)).parents.map((p) => [p.account_code, p.unsquared_months]);

const refusal = async (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'not refused', (e: Error & { localized?: (l: 'en' | 'es') => string }) => e.localized?.('en') ?? e.message);

const roundingFindings = async (x: Fixture, month: number): Promise<string[]> =>
  (await verificarBalanza(x.entityId, { periodo: x.periodos[month], checks: ['redondeo'] })).hallazgos.map((h) => h.referencia).sort();

async function adjustAndPost(x: Fixture): Promise<void> {
  const { entry, date } = await draftSubcentAdjustment({ tenantId: x.tenantId, entityId: x.entityId }, x.userId);
  expect(date).toBe('2026-02-28');
  await postJournalEntry(entry.id, x.userId);
}

beforeAll(async () => {
  same = await crearInquilino('MNE-001-1026 fractions on one side');
  both = await crearInquilino('MNE-001-1026 fractions on both sides');
  for (const x of [same, both]) {
    enterTenant(x.tenantId);
    await seedPolicies({ tenantId: x.tenantId });
  }
});

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('MNE-001-1026 · three subaccounts of 6100 whose fractions add across a cent, all on one side', () => {
  it('January squares on every row of the file, parents included', async () => {
    enterTenant(same.tenantId);
    await legacy(same, [['6110', '10.0040', null], ['6120', '10.0040', null], ['6130', '10.0040', null], ['1111', null, '30.0120']]);
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1 AND entity_id = $2`, [same.periodos[1], same.entityId]);
    expect(await roundingFindings(same, 1)).toEqual([]);
    expect(await parentsNamed(same)).toEqual([]);
  });

  it('posted the adjustment, 6100 and 6000 square in February and March', async () => {
    enterTenant(same.tenantId);
    await adjustAndPost(same);
    expect(await censusSubcentWithParents(same.entityId)).toEqual({ accounts: [], parents: [] });
    expect(await roundingFindings(same, 2)).toEqual([]);
    expect(await roundingFindings(same, 3)).toEqual([]);
  });
});

describe('MNE-001-1026 · two subaccounts of 6100 on one side and one on the other', () => {
  it('January: every subaccount squares and 6100 and 6000 do not', async () => {
    enterTenant(both.tenantId);
    await legacy(both, [['6110', '10.0040', null], ['6120', '10.0040', null], ['6130', null, '5.0040'], ['1111', null, '15.0040']]);
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1 AND entity_id = $2`, [both.periodos[1], both.entityId]);
    expect(await roundingFindings(both, 1)).toEqual(['6000', '6100']);
    expect((await censusSubcentBalances(both.entityId)).map((x) => [x.account_code, x.fraction, x.unsquared_months])).toEqual([
      ['1111', '-0.0040', []], ['6110', '0.0040', []], ['6120', '0.0040', []], ['6130', '-0.0040', []],
    ]);
    // The census names what the file refuses: the parents and January, in the same statement.
    const census = await censusSubcentWithParents(both.entityId);
    expect(census.accounts).toEqual(await censusSubcentBalances(both.entityId));
    expect(census.parents.map((p) => [p.account_code, p.unsquared_months])).toEqual([['6000', ['2026-01']], ['6100', ['2026-01']]]);
  });

  it('posted the adjustment, February: every subaccount squares and 6100 and 6000 do not; March squares', async () => {
    enterTenant(both.tenantId);
    await adjustAndPost(both);
    expect(await censusSubcentBalances(both.entityId)).toEqual([]);
    expect(await roundingFindings(both, 2)).toEqual(['6000', '6100']);
    expect(await roundingFindings(both, 3)).toEqual([]);
    // Posted, no account holds a fraction and the census still names the parents and their months.
    expect(await parentsNamed(both)).toEqual([['6000', ['2026-01', '2026-02']], ['6100', ['2026-01', '2026-02']]]);
  });

  it('a parent is not something the adjustment posts on: with only parents named, there is nothing to adjust', async () => {
    enterTenant(both.tenantId);
    const before = await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM journal_entries WHERE entity_id = $1', [both.entityId]);
    expect(await refusal(draftSubcentAdjustment({ tenantId: both.tenantId, entityId: both.entityId }, both.userId))).toBe(
      'No account holds a fraction of a cent: there is nothing to adjust.'
    );
    const after = await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM journal_entries WHERE entity_id = $1', [both.entityId]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });
});
