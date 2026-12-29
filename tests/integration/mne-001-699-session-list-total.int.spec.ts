import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentContext } from '../../src/ai/context.js';
import { appendMessage, createSession, listSessions } from '../../src/ai/session-store.js';
import { closeDatabase, query, withTenant } from '../../src/database/connection.js';
import { contextOf } from './helpers/draft-cli.js';
import { crearEntidadHermana, crearInquilino } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-699 (#1398) · the total of `sessions` on Postgres: every session of
// the entity, counted before the limit. The join with the messages must not
// count a session once per message, and neither another entity of the tenant
// nor another tenant may add to it.
// ============================================================

let a: AgentContext;
let b: AgentContext;
let elsewhere: AgentContext;
const inTenant = <T>(ctx: AgentContext, fn: () => Promise<T>): Promise<T> => withTenant(ctx.tenantId, fn);
const open = (ctx: AgentContext) => inTenant(ctx, () => createSession(ctx, { provider: 'anthropic', model: 'm1', terminalKey: 'pane-1' }));

beforeAll(async () => {
  const f = await crearInquilino('MNE-001-699 A');
  const other = await crearInquilino('MNE-001-699 other tenant');
  a = contextOf(f, 'MNE-001-699 A');
  const sister = await inTenant(a, () => crearEntidadHermana(f, 'MNE-001-699 B'));
  b = contextOf(sister, 'MNE-001-699 B');
  elsewhere = contextOf(other, 'MNE-001-699 other tenant');

  const spoken = await open(a);
  await inTenant(a, async () => {
    await appendMessage(spoken, { role: 'user', content: 'hello' });
    await appendMessage(spoken, { role: 'assistant', content: 'good morning' });
    await query(`UPDATE ai_sessions SET last_active_at = '2026-12-31T23:30:00Z' WHERE id = $1 AND entity_id = $2`, [spoken, a.entityId]);
  });
  for (const ctx of [a, a, b, b, elsewhere]) await open(ctx);
}, 180_000);

afterAll(async () => { await closeDatabase(); });

describe('listSessions', () => {
  it('counts the sessions of the entity, not its messages nor those of anyone else', async () => {
    const all = await inTenant(a, () => listSessions(a));
    expect(all.map((s) => s.total)).toEqual([3, 3, 3]);
    expect(all.map((s) => s.message_count).sort()).toEqual([0, 0, 2]);
    expect(all.find((s) => s.message_count === 2)?.last_active_at.toISOString()).toBe('2026-12-31T23:30:00.000Z');
    expect((await inTenant(b, () => listSessions(b))).map((s) => s.total)).toEqual([2, 2]);
    expect((await inTenant(elsewhere, () => listSessions(elsewhere))).map((s) => s.total)).toEqual([1]);
  });

  it('the limit does not lower it', async () => {
    expect((await inTenant(a, () => listSessions(a, 2))).map((s) => s.total)).toEqual([3, 3]);
  });

  it('with 101 sessions the 100 it gives at most say 101', async () => {
    await inTenant(b, () => query(
      `INSERT INTO ai_sessions (tenant_id, entity_id, provider, model)
       SELECT $1, $2, 'anthropic', 'm1' FROM generate_series(1, 99)`,
      [b.tenantId, b.entityId]
    ));
    const rows = await inTenant(b, () => listSessions(b, 500));
    expect(rows).toHaveLength(100);
    expect(rows[0].total).toBe(101);
  });
});
