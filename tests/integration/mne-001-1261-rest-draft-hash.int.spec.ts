import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { AgentContext } from '../../src/ai/context.js';
import aiRouter from '../../src/api/rest/routes/ai.js';
import { closeDatabase, query } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { contextOf, proposeDraft } from './helpers/draft-cli.js';

// ============================================================
// MNE-001-1261 (#1456) · the API gives the hash of each draft, and an
// approval that sends it back is refused when the draft changed.
// ============================================================

let f: Fixture;
let ctx: AgentContext;
let server: Servidor;

interface Listed { id: string; hash: string }

/** What a client reads of one draft in GET /v1/ai/drafts. */
async function read(id: string): Promise<Listed> {
  const r = await pedir(server, 'GET', '/v1/ai/drafts?status=pending_review');
  expect(r.status).toBe(200);
  return (r.body.data as Listed[]).find((d) => d.id === id)!;
}
const approve = (id: string, body?: unknown) => pedir(server, 'POST', `/v1/ai/drafts/${id}/approve`, body);

async function entries(): Promise<number> {
  return Number((await query<{ n: string }>('SELECT COUNT(*) AS n FROM journal_entries WHERE entity_id = $1', [f.entityId])).rows[0].n);
}
const statusOf = async (id: string): Promise<string> =>
  (await query<{ status: string }>('SELECT status FROM ai_drafts WHERE id = $1', [id])).rows[0].status;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1261 hash over REST');
  ctx = contextOf(f, 'MNE-001-1261 hash over REST');
  server = await levantar([['/v1/ai', aiRouter]], sesionDe(f));
}, 120_000);

afterAll(async () => {
  await server.cerrar();
  await drainAttestations(3000);
  await closeDatabase();
});

describe('POST /v1/ai/drafts/:id/approve with the hash of what was read', () => {
  it('posts once with the hash GET gave, and a second time answers a conflict', async () => {
    const id = await proposeDraft(ctx);
    const { hash } = await read(id);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const before = await entries();
    expect((await approve(id, { hash, notes: 'read' })).status).toBe(200);
    expect((await approve(id, { hash })).status).toBe(409);
    expect(await entries()).toBe(before + 1);
  });

  it('answers a conflict and posts nothing when the draft changed, or with the hash of another draft', async () => {
    const id = await proposeDraft(ctx);
    const other = await proposeDraft(ctx, { payload: { description: 'Another draft' } });
    const { hash } = await read(id);
    const before = await entries();
    expect((await approve(id, { hash: (await read(other)).hash })).status).toBe(409);
    await query(`UPDATE ai_drafts SET payload = jsonb_set(payload, '{description}', '"Changed"') WHERE id = $1`, [id]);
    const r = await approve(id, { hash });
    expect(r.status).toBe(409);
    // By key: this server mounts no language negotiation, so it reads the default one.
    expect(JSON.stringify(r.body)).toContain('cambió después de la revisión');
    expect(await entries()).toBe(before);
    expect(await statusOf(id)).toBe('pending_review');
  });

  it.each([['short', 'abc'], ['empty', ''], ['not a string', 7], ['null', null]])('a malformed hash (%s) is a validation error, never ignored', async (_name, hash) => {
    const id = await proposeDraft(ctx);
    const before = await entries();
    const r = await approve(id, { hash });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain('hash');
    expect(await entries()).toBe(before);
    expect(await statusOf(id)).toBe('pending_review');
  });

  it('without a hash it approves as before', async () => {
    const id = await proposeDraft(ctx);
    expect((await approve(id, {})).status).toBe(200);
    expect(await statusOf(id)).toBe('approved');
  });
});
