import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/** The provider, doubled at the SDK: none is called. The sessions, the tools and the store are the real ones. */
const create = vi.hoisted(() => vi.fn());
vi.mock('openai', () => ({ default: class { chat = { completions: { create } }; } }));

import { closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import type { AgentContext } from '../../src/ai/context.js';
import { createLlmSession, recipientOf, type LlmSession, type ResolvedProfile } from '../../src/ai/providers/index.js';
import { historyFromTranscript, recipientsOfTranscript } from '../../src/ai/session-history.js';
import { createSession, getSessionMessages, latestSession, recordTurn } from '../../src/ai/session-store.js';
import { searchSessions } from '../../src/ai/session-search.js';
import { UNTRUSTED_OPEN } from '../../src/ai/untrusted.js';

/**
 * MNE-001-392 against Postgres: a chat with a real tool call is recorded, and
 * the next day's session sends back what the store kept of it.
 */

const PROFILE: ResolvedProfile = {
  name: 'local', type: 'openai-compatible', model: 'm', base_url: 'https://x.example/v1', stream: false, apiKey: 'fake',
};
const TERMINAL = 'mne-001-392';
type Message = { role: string; content: string | null };
let f: Fixture;
let ctx: AgentContext;
/** The messages of each request, copied when it is made. */
let requests: Message[][] = [];

const answer = (message: Record<string, unknown>) => async (body: { messages: Message[] }) => {
  requests.push(structuredClone(body.messages.filter((m) => m.role !== 'system')));
  return { choices: [{ message: { role: 'assistant', content: null, ...message }, finish_reason: 'stop' }] };
};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-392 resumed chat');
  ctx = {
    entityId: f.entityId, entityName: 'Resumed chat', tenantId: f.tenantId,
    currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
});
afterAll(async () => { await closeDatabase(); });

describe('a chat recorded one day and resumed another', () => {
  it('the first request of the new session carries the turns the store kept', async () => {
    const id = await createSession(ctx, { provider: 'local', model: 'm', terminalKey: TERMINAL });
    const recorded: Array<Promise<void>> = [];
    const before: LlmSession = await createLlmSession(PROFILE, ctx, { onTurnComplete: (r) => recorded.push(recordTurn(id, r)) });
    create
      .mockImplementationOnce(answer({ tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_accounts', arguments: '{"query":"banco"}' } }] }))
      .mockImplementationOnce(answer({ content: 'The bill is 19,720.00 and the fee 1,234.56.' }));
    await before.runTurn('How much is the bill of Proveedora Sintetica?');
    await Promise.all(recorded);

    const stored = await latestSession(ctx, TERMINAL);
    expect(stored?.id).toBe(id);
    const rows = await getSessionMessages(id);
    expect(rows.map((r) => r.role)).toEqual(['user', 'tool', 'assistant']);
    // Who answered is kept with the turn, and the rows of its tools and its answer stay as they were.
    expect(rows.map((r) => r.tool_calls)).toEqual([{ answered_by: recipientOf(PROFILE) }, { name: 'search_accounts', input: { query: 'banco' } }, null]);
    expect(recipientsOfTranscript(rows)).toEqual([recipientOf(PROFILE)]);
    expect(recipientsOfTranscript([{ ...rows[0], tool_calls: null }, ...rows])).toEqual([null, recipientOf(PROFILE)]);

    requests = [];
    create.mockImplementationOnce(answer({ content: 'ok' }));
    const after = await createLlmSession(PROFILE, ctx, {}, {
      historial: historyFromTranscript(rows, '2026-11-20 09:00 (America/Mexico_City)'),
      grounding: { enabled: false },
    });
    await after.runTurn('And how much was it?');

    expect(requests).toHaveLength(1);
    const [asked, answered, now] = requests[0];
    expect(requests[0]).toHaveLength(3);
    expect(asked.content).toContain('How much is the bill of Proveedora Sintetica?');
    // What the tool answered, as the store kept it, inside the fence.
    expect(asked.content).toContain(`${UNTRUSTED_OPEN}search_accounts {"query":"banco"} -> ${rows[1].content.slice(0, 40)}`);
    expect(answered).toMatchObject({ role: 'assistant', content: 'The bill is 19,720.00 and the fee 1,234.56.' });
    expect(now).toMatchObject({ role: 'user', content: 'And how much was it?' });
  });
  it('a provider that does not receive those turns does not find them either; another one does', async () => {
    const id = await createSession(ctx, { provider: 'local', model: 'm' });
    await recordTurn(id, { userInput: 'The deposit of Arrendadora Sintetica?', assistantText: 'It is 88,431.17.', toolUses: [] });
    const search = (withheld?: string) => searchSessions(ctx, { query: '88,431.17', exceptSession: withheld });
    expect(await search()).toMatchObject({ matchCount: 1, hits: [{ sessionId: id }] });
    expect(await search(id)).toEqual({ matchCount: 0, hits: [] });
  });
});
