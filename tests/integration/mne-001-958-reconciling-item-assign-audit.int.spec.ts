import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import {
  auditRowsOf, cli, emailOf, rowsOf, sessionWithOneItem, type AuditListRow,
} from './helpers/reconciling-item-audit.js';

// ============================================================
// MNE-001-958 (#97) · `bank reconciling-item assign` LEAVES ITS AUDIT ROW.
//
// The owner and the expected date are what `close` checks before it signs,
// and the escalation is a person's word that the item was chased. Each
// change is one `update` row on `reconciling_items` with the columns it
// touched, before and after: only those, so a second assignment that moves
// the date alone does not restate the owner. A refused assignment (an item
// that is not in the session) writes none.
// ============================================================

let f: Fixture;
let sessionId: string;
let itemId: string;
let email: string;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-958 assign');
  email = await emailOf(f);
  ({ sessionId, itemId } = await sessionWithOneItem(f, '958a'));
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('MNE-001-958 · bank reconciling-item assign records who assigned the item', () => {
  it('an item that is not in the session is refused and writes no audit row', async () => {
    const stranger = uuidv4();
    const r = await cli(f, ['bank', 'reconciling-item', 'assign', sessionId, stranger, '--owner', 'Tesoreria',
      '--user', email]);
    expect(r.code).not.toBe(0);
    expect(await auditRowsOf(f, stranger)).toEqual([]);
  });

  it('each assignment writes one update row with the columns it moved, before and after, and the reason', async () => {
    const first = await cli(f, ['bank', 'reconciling-item', 'assign', sessionId, itemId, '--owner', 'Tesoreria',
      '--expected', '2026-04-15', '--reason', 'The bank promised the refund by mid April', '--user', email, '--json']);
    expect(first.code, first.err).toBe(0);
    expect(rowsOf<{ owner: string; expected: string }>(first.out)[0]).toMatchObject({
      owner: 'Tesoreria', expected: '2026-04-15',
    });

    const second = await cli(f, ['bank', 'reconciling-item', 'assign', sessionId, itemId, '--clear-expected',
      '--escalation', 'avisado', '--user', email]);
    expect(second.code, second.err).toBe(0);

    expect(await auditRowsOf(f, itemId)).toEqual([
      {
        user_id: f.userId,
        legal_entity_id: f.entityId,
        action: 'update',
        old_values: { responsable: null, fecha_esperada: null },
        new_values: { responsable: 'Tesoreria', fecha_esperada: '2026-04-15' },
        reason: 'The bank promised the refund by mid April',
      },
      {
        user_id: f.userId,
        legal_entity_id: f.entityId,
        action: 'update',
        old_values: { fecha_esperada: '2026-04-15', escalamiento: 'ninguno' },
        new_values: { fecha_esperada: null, escalamiento: 'avisado' },
        reason: null,
      },
    ]);
  });

  it('audit list --entity-type reconciling_items shows both rows', async () => {
    const r = await cli(f, ['audit', 'list', '--entity-type', 'reconciling_items', '--json']);
    expect(r.code, r.err).toBe(0);
    const rows = rowsOf<AuditListRow>(r.out);
    expect(rows.map((x) => [x.actor, x.action, x.object, x.object_id, x.fields, x.reason])).toEqual([
      [email, 'update', 'reconciling_items', itemId, 'escalamiento, fecha_esperada', ''],
      [email, 'update', 'reconciling_items', itemId, 'fecha_esperada, responsable', 'The bank promised the refund by mid April'],
    ]);
  });
});
