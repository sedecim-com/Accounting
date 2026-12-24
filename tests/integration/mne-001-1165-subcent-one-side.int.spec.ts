import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { insertLegacyPostedEntry } from './helpers/legacy-entry.js';
import { drainAttestations, postJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { verificarBalanza } from '../../src/services/sat/anexo24/balanza-service.js';
import { censusSubcentWithParents, draftSubcentAdjustment } from '../../src/services/accounting/subcent-census.js';

/**
 * MNE-001-1165 (#1297) · THE SUB-CENT ADJUSTMENT ON ONE SIDE, UNDER THE PANEL
 * KEY `subcent_adjustment_side`, MEASURED AGAINST POSTGRES.
 *
 * The case of MNE-001-1026: on 20 January 10.0040 to 6110 and 6120, 5.0040
 * from 6130 and 15.0040 from 1111; January closed, the draft dated 28 February.
 *
 *   nearest_cent: 6100 declares 15.00 + 0.00 (0.0040) − 0.01 (0.0080) = 14.99
 *   against SaldoFin 15.00.
 *   one_side: 6130 is credited 0.0060 instead of debited 0.0040, so 6100
 *   declares 15.00 − 0.01 (0.0140) = 14.99 against SaldoFin 14.99. The entry
 *   needs a cent more to the debit: the exchange loss account, as
 *   fx_conversion_cent_difference says by default.
 */

let byDefault: Fixture;
let oneSide: Fixture;
let open: Fixture;
let unknown: Fixture;

const scope = (x: Fixture) => ({ tenantId: x.tenantId, entityId: x.entityId });

const parentsNamed = async (x: Fixture): Promise<Array<[string, string[]]>> =>
  (await censusSubcentWithParents(x.entityId)).parents.map((p) => [p.account_code, p.unsquared_months]);

const roundingFindings = async (x: Fixture, month: number): Promise<string[]> =>
  (await verificarBalanza(x.entityId, { periodo: x.periodos[month], checks: ['redondeo'] })).hallazgos.map((h) => h.referencia).sort();

/** The draft's lines by account code: debit, credit. */
async function draftedLines(x: Fixture): Promise<{ id: string; date: string; lines: Array<[string, string | null, string | null]> }> {
  const { entry, date } = await draftSubcentAdjustment(scope(x), x.userId);
  const r = await query<{ code: string; debit: string | null; credit: string | null }>(
    `SELECT a.code, l.debit_amount::text AS debit, l.credit_amount::text AS credit
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id WHERE l.journal_entry_id = $1 ORDER BY l.line_number`,
    [entry.id]
  );
  return { id: entry.id, date, lines: r.rows.map((l) => [l.code, l.debit, l.credit]) };
}

beforeAll(async () => {
  byDefault = await crearInquilino('MNE-001-1165 nearest cent');
  oneSide = await crearInquilino('MNE-001-1165 one side');
  open = await crearInquilino('MNE-001-1165 January open');
  unknown = await crearInquilino('MNE-001-1165 unknown answer');
  for (const x of [byDefault, oneSide, open, unknown]) {
    enterTenant(x.tenantId);
    await seedPolicies(scope(x));
    await insertLegacyPostedEntry({
      entityId: x.entityId, date: '2026-01-20', entryType: JournalEntryType.STANDARD, description: 'Posted before MNE-001-862', userId: x.userId,
      lines: ([['6110', '10.0040', null], ['6120', '10.0040', null], ['6130', null, '5.0040'], ['1111', null, '15.0040']] as const)
        .map(([code, debit, credit]) => ({ account_id: x.cuentas[code], debit_amount: debit, credit_amount: credit, description: code })),
    });
    if (x !== open) await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1 AND entity_id = $2`, [x.periodos[1], x.entityId]);
    if (x !== byDefault) await resolvePolicy(scope(x), 'subcent_adjustment_side', 'one_side', 'tester@test');
  }
});

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('MNE-001-1165 · the sub-cent adjustment of a parent with fractions on both sides', () => {
  it('by default nothing changes: each account to its nearest cent, and the census names February of 6100 and 6000', async () => {
    enterTenant(byDefault.tenantId);
    const draft = await draftedLines(byDefault);
    expect(draft.lines).toEqual([
      ['1111', '0.0040', null], ['6110', null, '0.0040'], ['6120', null, '0.0040'], ['6130', '0.0040', null],
    ]);
    await postJournalEntry(draft.id, byDefault.userId);
    expect(await roundingFindings(byDefault, 2)).toEqual(['6000', '6100']);
    expect(await parentsNamed(byDefault)).toEqual([['6000', ['2026-01', '2026-02']], ['6100', ['2026-01', '2026-02']]]);
  });

  it('on one side, February squares on every row; only January, closed before the draft, stays named', async () => {
    enterTenant(oneSide.tenantId);
    const draft = await draftedLines(oneSide);
    expect(draft.date).toBe('2026-02-28');
    const loss = await query<{ code: string }>(
      `SELECT a.code FROM account_roles r JOIN accounts a ON a.id = r.account_id
        WHERE r.entity_id = $1 AND r.role = 'perdida_cambiaria' AND r.qualifier IS NULL`, [oneSide.entityId]
    );
    expect(draft.lines).toEqual([
      ['1111', '0.0040', null], ['6110', null, '0.0040'], ['6120', null, '0.0040'], ['6130', null, '0.0060'],
      [loss.rows[0].code, '0.0100', null],
    ]);
    await postJournalEntry(draft.id, oneSide.userId);
    expect(await roundingFindings(oneSide, 2)).toEqual([]);
    expect(await roundingFindings(oneSide, 3)).toEqual([]);
    expect(await censusSubcentWithParents(oneSide.entityId)).toMatchObject({
      accounts: [],
      parents: [{ account_code: '6000', unsquared_months: ['2026-01'] }, { account_code: '6100', unsquared_months: ['2026-01'] }],
    });
  });

  it('with January still open the draft goes there, squares it, and the census names nothing', async () => {
    enterTenant(open.tenantId);
    const draft = await draftedLines(open);
    expect(draft.date).toBe('2026-01-31');
    // 6100 in January: 20.01 (20.0120) − 5.01 (5.0120) = 15.00: the nearest cents square it, so nothing moves further.
    expect(draft.lines).toContainEqual(['6130', '0.0040', null]);
    await postJournalEntry(draft.id, open.userId);
    expect(await roundingFindings(open, 1)).toEqual([]);
    expect(await censusSubcentWithParents(open.entityId)).toEqual({ accounts: [], parents: [] });
  });

  it('an answer the reader does not know is refused by key, and no draft is left', async () => {
    enterTenant(unknown.tenantId);
    await query(`UPDATE policy_decisions SET resolved_value = 'both_sides' WHERE tenant_id = $1 AND key = 'subcent_adjustment_side'`, [unknown.tenantId]);
    await expect(draftSubcentAdjustment(scope(unknown), unknown.userId)).rejects.toThrow(/subcent_adjustment_side.*both_sides.*nearest_cent, one_side/);
    const drafts = await query(`SELECT 1 FROM journal_entries WHERE entity_id = $1 AND status = 'draft'`, [unknown.entityId]);
    expect(drafts.rows).toHaveLength(0);
  });
});
