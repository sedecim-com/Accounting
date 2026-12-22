import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import {
  auditRowsOf, cli, emailOf, rowsOf, sessionWithOneItem, type AuditListRow,
} from './helpers/reconciling-item-audit.js';

// ============================================================
// MNE-001-958 (#97) · `bank reconciling-item correct` LEAVES ITS AUDIT ROW.
//
// The case of the acceptance: between opening and approving a session, an
// item goes from what the sign proposed to what it really was. The signed
// snapshot keeps how it ended; the audit row says who changed it, when,
// from what, to what and why. One `update` row on `reconciling_items`, in
// the same transaction as the change: a refused correction leaves none.
//
// The item: a −50.00 `cargo-del-banco` (books side). It becomes an
// `error-del-banco` (bank side) of +50.00: the bank charged what it should
// not have, so the bank's balance is the one corrected, upwards.
// ============================================================

let f: Fixture;
let sessionId: string;
let itemId: string;
let email: string;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-958 correct');
  email = await emailOf(f);
  ({ sessionId, itemId } = await sessionWithOneItem(f, '958c'));
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('MNE-001-958 · bank reconciling-item correct records who corrected the item', () => {
  it('a refused correction (side change without its amount) writes no audit row', async () => {
    const r = await cli(f, ['bank', 'reconciling-item', 'correct', sessionId, itemId, '--type', 'error-del-banco',
      '--user', email]);
    expect(r.code).not.toBe(0);
    expect(await auditRowsOf(f, itemId)).toEqual([]);
  });

  it('the correction writes one update row: the user, the type and amount before and after, and the reason', async () => {
    const r = await cli(f, ['bank', 'reconciling-item', 'correct', sessionId, itemId, '--type', 'error-del-banco',
      '--amount', '50.00', '--reason', 'The bank charged a fee it had waived', '--user', email, '--json']);
    expect(r.code, r.err).toBe(0);
    expect(rowsOf<{ type: string; amount: string }>(r.out)[0]).toMatchObject({ type: 'error-del-banco', amount: '50.00' });

    expect(await auditRowsOf(f, itemId)).toEqual([
      {
        user_id: f.userId,
        legal_entity_id: f.entityId,
        action: 'update',
        old_values: { tipo: 'cargo-del-banco', importe: '-50.00' },
        new_values: { tipo: 'error-del-banco', importe: '50.00' },
        reason: 'The bank charged a fee it had waived',
      },
    ]);
  });

  it('audit list --entity-type reconciling_items shows the row', async () => {
    const r = await cli(f, ['audit', 'list', '--entity-type', 'reconciling_items', '--json']);
    expect(r.code, r.err).toBe(0);
    expect(rowsOf<AuditListRow>(r.out)).toEqual([
      expect.objectContaining({
        actor: email,
        action: 'update',
        object: 'reconciling_items',
        object_id: itemId,
        fields: 'importe, tipo',
        reason: 'The bank charged a fee it had waived',
      }),
    ]);
  });
});
