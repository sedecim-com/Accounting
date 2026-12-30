import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDatabase, query, withTransaction } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import type { AgentContext } from '../../src/ai/context.js';
import type { TurnRecipient } from '../../src/ai/providers/types.js';
import { createLlmSession, recipientOf, type LlmSession, type ResolvedProfile } from '../../src/ai/providers/index.js';
import { historyFromTranscript, recipientsOfTranscript } from '../../src/ai/session-history.js';
import { createSession, getSessionMessages, latestSession, recordTurn, updateSessionProvider } from '../../src/ai/session-store.js';
import { searchSessions } from '../../src/ai/session-search.js';
import { UNTRUSTED_OPEN } from '../../src/ai/untrusted.js';
import { fakeTransport, type Answer, type Sent } from '../ai/providers/fake-transport.js';

/**
 * MNE-001-392 against Postgres: a chat with a real tool call is recorded, and
 * the next day's session sends back what the store kept of it. The SDK, the
 * sessions, the tools and the store are the real ones; no provider is called.
 */

const PROFILE: ResolvedProfile = {
  name: 'local', type: 'openai-compatible', model: 'm', base_url: 'https://x.example/v1', stream: false, apiKey: 'fake',
};
const TERMINAL = 'mne-001-392';
let f: Fixture;
let ctx: AgentContext;
let requests: Sent[] = [];
let answers: Answer[] = [];
beforeEach(() => { answers = []; requests = fakeTransport(() => answers.shift() ?? {}); });
afterEach(() => { vi.unstubAllGlobals(); });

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
    answers = [{ tool: { name: 'search_accounts', input: { query: 'banco' } } }, { text: 'The bill is 19,720.00 and the fee 1,234.56.' }];
    await before.runTurn('How much is the bill of Proveedora Sintetica?');
    await Promise.all(recorded);

    const stored = await latestSession(ctx, TERMINAL);
    expect(stored?.id).toBe(id);
    const rows = await getSessionMessages(id);
    expect(rows.map((r) => r.role)).toEqual(['user', 'tool', 'assistant']);
    const own = await recipientOf(PROFILE);
    // Who answered is kept with the turn, and the rows of its tools and its answer stay as they were.
    expect(rows.map((r) => r.tool_calls)).toEqual([{ answered_by: own }, { name: 'search_accounts', input: { query: 'banco' } }, null]);
    expect(recipientsOfTranscript(rows)).toEqual([own]);
    expect(recipientsOfTranscript([{ ...rows[0], tool_calls: null }, ...rows])).toEqual([null, own]);

    requests.length = 0;
    const after = await createLlmSession(PROFILE, ctx, {}, {
      historial: historyFromTranscript(rows, '2026-11-20 09:00 (America/Mexico_City)'),
      grounding: { enabled: false },
    });
    await after.runTurn('And how much was it?');

    expect(requests).toHaveLength(1);
    const [asked, answered, now] = requests[0].messages;
    expect(requests[0].messages).toHaveLength(3);
    expect(asked.text).toContain('How much is the bill of Proveedora Sintetica?');
    // What the tool answered, as the store kept it, inside the fence.
    expect(asked.text).toContain(`${UNTRUSTED_OPEN}search_accounts {"query":"banco"} -> ${rows[1].content.slice(0, 40)}`);
    expect(answered).toMatchObject({ role: 'assistant', text: 'The bill is 19,720.00 and the fee 1,234.56.' });
    expect(now).toMatchObject({ role: 'user', text: 'And how much was it?' });
  });
  it('a provider that does not receive those turns does not find them either; another one does', async () => {
    const id = await createSession(ctx, { provider: 'local', model: 'm' });
    await recordTurn(id, { userInput: 'The deposit of Arrendadora Sintetica?', assistantText: 'It is 88,431.17.', toolUses: [] });
    const search = (withheld?: string) => searchSessions(ctx, { query: '88,431.17', exceptSession: withheld });
    expect(await search()).toMatchObject({ matchCount: 1, hits: [{ sessionId: id }] });
    expect(await search(id)).toEqual({ matchCount: 0, hits: [] });
  });
});

/** The two readings of who has held a session: its row, and its last turn. */
describe('two terminals on one session: the row names who answered its last turn', () => {
  const by = (provider: string): Promise<TurnRecipient> => recipientOf({ ...PROFILE, name: provider, model: `${provider}-m`, base_url: `https://${provider}.example/v1` });
  const says = async (provider: string, text = 'ok') => ({ userInput: `to ${provider}`, assistantText: text, toolUses: [{ name: 'a_tool', input: {}, resultPreview: 'r' }], answeredBy: await by(provider) });
  const open = (): Promise<string> => createSession(ctx, { provider: 'p', model: 'p-m' });
  const row = async (id: string) => (await query<{ provider: string; model: string; last_active_at: Date }>('SELECT provider, model, last_active_at FROM ai_sessions WHERE id = $1', [id])).rows[0];
  /** Who answered each turn, in order, as its own row says it. */
  const turnsOf = async (id: string) => (await getSessionMessages(id)).filter((m) => m.role === 'user')
    .map((m) => (m.tool_calls as { answered_by: TurnRecipient }).answered_by);
  async function agrees(id: string, provider: string): Promise<void> {
    expect(await row(id)).toMatchObject({ provider, model: `${provider}-m` });
    expect((await turnsOf(id)).at(-1)).toEqual(await by(provider));
  }

  it('the second one to write read the row before the first: P, then B, then P again', async () => {
    const id = await open();
    await recordTurn(id, await says('p'));
    await recordTurn(id, await says('b'));
    await agrees(id, 'b');
    await recordTurn(id, await says('p'));
    await agrees(id, 'p');
  });

  it('at the same time, many times over: no turn is lost, none is mixed with another, and both readings agree', async () => {
    const id = await open();
    const providers = Array.from({ length: 24 }, (_, i) => (i % 3 ? 'p' : 'b'));
    await Promise.all(providers.map(async (p) => recordTurn(id, await says(p))));
    const rows = await getSessionMessages(id);
    expect(rows).toHaveLength(providers.length * 3);
    for (let i = 0; i < rows.length; i += 3) expect(rows.slice(i, i + 3).map((r) => r.role)).toEqual(['user', 'tool', 'assistant']);
    const all = (await turnsOf(id)).map((r) => r.provider);
    expect([...all].sort()).toEqual([...providers].sort());
    await agrees(id, all.at(-1)!);
  });

  it('one waits for the other, which then gives up: the row is of the one that stayed', async () => {
    const id = await open();
    await recordTurn(id, await says('p'));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const first = withTransaction(async (client) => {
      await updateSessionProvider(id, 'b', 'b-m', client);
      locked();
      await held;
      throw new Error('the first one gives up');
    }).catch((err: Error) => err.message);
    await isLocked;
    let done = false;
    const second = recordTurn(id, await says('p', 'second')).then(() => { done = true; });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const waited = !done;
    release();
    expect(waited).toBe(true);
    expect(await first).toBe('the first one gives up');
    await second;
    await agrees(id, 'p');
    expect(await getSessionMessages(id)).toHaveLength(6);
  });

  it('a turn that cannot be written leaves the row as it was, and the next one goes on from there', async () => {
    const id = await open();
    await recordTurn(id, await says('p'));
    const before = await row(id);
    // Postgres takes no NUL in a text: the last statement but one of the turn fails.
    await expect(recordTurn(id, await says('b', 'half\u0000way'))).rejects.toThrow();
    expect(await row(id)).toEqual(before);
    expect(await getSessionMessages(id)).toHaveLength(3);
    await agrees(id, 'p');
    await recordTurn(id, await says('b'));
    await agrees(id, 'b');
  });

  it('a session that is not there takes neither the turn nor its row', async () => {
    const id = '00000000-0000-4000-8000-000000000392';
    await expect(recordTurn(id, await says('b'))).rejects.toThrow(/does not exist in this tenant/);
    expect(await getSessionMessages(id)).toEqual([]);
  });
});
