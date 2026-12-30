import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(), withTransaction: vi.fn(), enterTenant: vi.fn(), currentTenant: vi.fn(),
}));

/** Both SDKs doubled at the module: the sessions are built by the real factory and no provider is called. */
const sdk = vi.hoisted(() => ({ openai: vi.fn(), toolRunner: vi.fn(), anthropic: vi.fn() }));
vi.mock('openai', () => ({
  default: class { chat = { completions: { create: sdk.openai } }; },
}));
vi.mock('@anthropic-ai/sdk', () => ({
  default: class { beta = { messages: { toolRunner: sdk.toolRunner, create: sdk.anthropic } }; },
}));

import { query } from '../../../src/database/connection.js';
import { CooldownRegistry, createLlmSession, createLlmSessionWithFailover } from '../../../src/ai/providers/index.js';
import { historyFromTranscript, type SessionHistory } from '../../../src/ai/session-history.js';
import type { AgentContext } from '../../../src/ai/context.js';
import type { LlmSession, ResolvedProfile } from '../../../src/ai/providers/types.js';

/**
 * MNE-001-392: `chat --continue` gives the model its earlier turns. These cases
 * read the REQUEST each runner sends, not the runner's own state.
 */

const CTX: AgentContext = {
  entityId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', entityName: 'Sintetica SA', tenantId: 'tttttttt-tttt-tttt-tttt-tttttttttttt',
  currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'AME010101AAA',
};
const WHEN = '2026-11-20 09:00 (America/Mexico_City)';
const BILL = '19,720.00';
const FEE = '1,234.56';

/** Two earlier turns: one amount in an answer, the other only in what a tool returned. `filler` makes them long. */
const history = (filler = ''): SessionHistory => historyFromTranscript([
  { role: 'user', content: `The bill of Proveedora Sintetica? ${filler}`, tool_name: null, tool_calls: null },
  { role: 'assistant', content: `It is ${BILL}.`, tool_name: null, tool_calls: null },
  { role: 'user', content: `And the bank fee? ${filler}`, tool_name: null, tool_calls: null },
  { role: 'tool', content: `fee ${FEE}`, tool_name: 'get_ledger', tool_calls: { name: 'get_ledger', input: { account: '6110' } } },
  { role: 'assistant', content: 'It is in the bank fees account.', tool_name: null, tool_calls: null },
], WHEN)!;

/** Each request of a turn, copied when it is made: the messages, without the system one. */
let turns: Array<Array<{ role: string; text: string }>>;
let summaries: number;
/** Models that answer 503 to everything. */
let down: Set<string>;
let cwd: string;

beforeEach(() => {
  turns = [];
  summaries = 0;
  down = new Set();
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'resumed-history-'));
  vi.stubEnv('HOME', cwd);
  vi.stubEnv('MNEMOSINE_PROVIDER', '');
  (query as unknown as Mock).mockReset().mockResolvedValue({ rows: [], rowCount: 0 });

  const textOf = (content: unknown): string =>
    typeof content === 'string' ? content : (content as Array<{ text?: string }>).map((b) => b.text ?? '').join('');
  const seen = (messages: Array<{ role: string; content: unknown }>) =>
    messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, text: textOf(m.content) }));

  sdk.openai.mockReset().mockImplementation(async (body: { model: string; tools?: unknown; messages: Array<{ role: string; content: unknown }> }) => {
    if (body.tools) turns.push(seen(body.messages));
    else summaries++;
    if (down.has(body.model)) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
    return { choices: [{ message: { role: 'assistant', content: body.tools ? 'ok' : 'They spoke of a bill and a fee.' }, finish_reason: 'stop' }] };
  });
  sdk.anthropic.mockReset().mockImplementation(async () => {
    summaries++;
    return { content: [{ type: 'text', text: 'They spoke of a bill and a fee.' }], stop_reason: 'end_turn' };
  });
  const final = { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };
  sdk.toolRunner.mockReset().mockImplementation((params: { messages: Array<{ role: string; content: unknown }> }) => {
    turns.push(seen(params.messages));
    return {
      async *[Symbol.asyncIterator]() { yield { on: () => {}, finalMessage: async () => final }; },
      done: async () => final,
      params: { messages: [...params.messages, { role: 'assistant', content: final.content }] },
    };
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(cwd, { recursive: true, force: true });
});

const PROFILES: Array<{ runner: string; profile: ResolvedProfile }> = [
  { runner: 'Anthropic', profile: { name: 'claude', type: 'anthropic', model: 'm', apiKey: 'fake' } },
  { runner: 'OpenAI-compatible', profile: { name: 'local', type: 'openai-compatible', model: 'm', base_url: 'https://x.example/v1', stream: false, apiKey: 'fake' } },
];

describe.each(PROFILES)('$runner: a chat that goes on from another day', ({ profile }) => {
  const open = (opts: Parameters<typeof createLlmSession>[3]): Promise<LlmSession> =>
    createLlmSession(profile, CTX, {}, { cwd, ...opts });

  it('the first request carries what was said, in order, before the new question', async () => {
    const s = await open({ historial: history() });
    await s.runTurn('How much was it?');
    expect(turns[0].map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(turns[0][0].text).toContain(WHEN);
    expect(turns[0][1].text).toContain(BILL);
    expect(turns[0][2].text).toContain(FEE);
    expect(turns[0][4].text).toBe('How much was it?');
    expect(summaries).toBe(0);
  });

  it('both amounts survive the compaction the first turn runs', async () => {
    // A third long turn is the tail that stays; the two with the amounts are summarised.
    const long = history('x'.repeat(2000));
    const historial = {
      ...long,
      messages: [...long.messages, { role: 'user' as const, text: 'z'.repeat(1200) }, { role: 'assistant' as const, text: 'noted' }],
    };
    const s = await open({ historial, compaction: { thresholdTokens: 1250, keepRecentTokens: 300 } });
    await s.runTurn('How much was it?');
    expect(turns[0].map((m) => m.text).join('\n')).not.toContain('left out'); // all of it had entered
    expect(summaries).toBe(1);
    const sent = turns.at(-1)!.map((m) => m.text).join('\n');
    expect(sent).toContain('[COMPACTION SUMMARY]');
    expect(sent).not.toContain('xxxx');
    expect(sent).toContain('zzzz');
    expect(sent).toContain(BILL);
    expect(sent).toContain(FEE);
  });

  // The summariser of this spec never writes any of this: what the model reads of it comes from the runner.
  it.each([
    ['with no turn left out', { thresholdTokens: 1250, keepRecentTokens: 300 }, null],
    ['with one left out', { thresholdTokens: 850, keepRecentTokens: 300 }, '1 older turn was left out'],
    ['after the turn that saves to memory', { thresholdTokens: 1250, keepRecentTokens: 300, memoryFlush: true }, null],
  ] as const)('a compaction keeps when it was, that a figure is read again and how many turns are missing: %s', async (_case, compaction, leftOut) => {
    const long = history('x'.repeat(2000));
    const historial = {
      ...long,
      messages: [...long.messages, { role: 'user' as const, text: 'z'.repeat(1200) }, { role: 'assistant' as const, text: 'noted' }],
    };
    const s = await open({ historial, compaction });
    await s.runTurn('How much was it?');
    expect(summaries).toBeGreaterThan(0);
    const [first] = turns.at(-1)!;
    expect(first.text).toContain('[COMPACTION SUMMARY]');
    expect(first.text.indexOf('[RESUMED SESSION]')).toBe(0);
    expect(first.text).toContain(WHEN);
    expect(first.text).toContain('read a figure again before you use it');
    if (leftOut) expect(first.text).toContain(leftOut);
    else expect(first.text).not.toContain('left out');

    // A new conversation is not that one, also when it is long enough to be summarised.
    s.reset();
    await s.runTurn('y'.repeat(4000));
    await s.runTurn('w'.repeat(4000));
    await s.runTurn('and now?');
    expect(turns.at(-1)!.map((m) => m.text).join('\n')).not.toContain('[RESUMED SESSION]');
  });

  it('what does not fit stays out whole, and the model is told how many turns', async () => {
    const s = await open({ historial: history('x'.repeat(2000)), compaction: { thresholdTokens: 500, keepRecentTokens: 200 } });
    await s.runTurn('How much was it?');
    expect(turns[0][0].text).toContain('1 older turn was left out');
    const sent = turns[0].map((m) => m.text).join('\n');
    expect(sent).not.toContain(BILL);
    expect(sent).toContain(FEE);
  });

  it('/new before the first turn: nothing of it is sent', async () => {
    const s = await open({ historial: history() });
    s.reset();
    await s.runTurn('hello');
    expect(turns[0]).toEqual([{ role: 'user', text: 'hello' }]);
  });

  it('with no history it starts as always', async () => {
    const s = await open({});
    await s.runTurn('hello');
    expect(turns[0]).toEqual([{ role: 'user', text: 'hello' }]);
  });
});

describe('a failover chain with a history', () => {
  const link = (model: string) => ({ type: 'openai-compatible', model, base_url: 'https://x.example/v1', stream: false });
  const withheld = vi.fn();
  const done = vi.fn();
  beforeEach(() => { withheld.mockClear(); done.mockClear(); });
  async function chain(historial: SessionHistory | undefined, historyHeldBy: string | null = null, cooldowns = new CooldownRegistry()): Promise<LlmSession> {
    fs.writeFileSync(path.join(cwd, 'mnemosine.config.json'), JSON.stringify({
      providers: { head: { ...link('head-model'), failover: ['backup'] }, backup: link('backup-model') },
    }));
    return createLlmSessionWithFailover('head', CTX, { onTurnComplete: done }, { cwd, historial, historyHeldBy, onHistoryWithheld: withheld, cooldowns });
  }

  // SECURITY: an error chooses the fallback once the question is typed, so nobody can be asked first.
  it.each([[null], ['head'], ['another']])('a fallback that did not hold those turns (%s) gets the question alone, and it is said before', async (heldBy) => {
    down.add('head-model');
    withheld.mockImplementationOnce(() => { expect(turns).toHaveLength(1); });
    const s = await chain(history(), heldBy);
    expect(await s.runTurn('How much was it?')).toBe('ok');
    expect(turns).toHaveLength(2);
    expect(turns[0].map((m) => m.text).join('\n')).toContain(BILL);
    expect(turns[1]).toEqual([{ role: 'user', text: 'How much was it?' }]);
    expect(withheld.mock.calls).toEqual([['backup']]);
    expect(done.mock.calls.map(([record]) => record.answeredBy)).toEqual([{ provider: 'backup', model: 'backup-model' }]);
  });

  it('nor when the requested one is cooling down, or has no credential, and is not asked at all', async () => {
    const cooldowns = new CooldownRegistry();
    down.add('head-model');
    await (await chain(undefined, null, cooldowns)).runTurn('warm up');
    expect(withheld).not.toHaveBeenCalled();
    turns = [];
    await (await chain(history(), null, cooldowns)).runTurn('How much was it?');
    expect(turns).toEqual([[{ role: 'user', text: 'How much was it?' }]]);
    expect(withheld.mock.calls).toEqual([['backup']]);

    fs.writeFileSync(path.join(cwd, 'mnemosine.config.json'), JSON.stringify({
      providers: { head: { ...link('head-model'), api_key_env: 'NO_KEY_FOR_THIS_TEST', failover: ['backup'] }, backup: link('backup-model') },
    }));
    turns = [];
    const s = await createLlmSessionWithFailover('head', CTX, {}, { cwd, historial: history(), onHistoryWithheld: withheld, cooldowns: new CooldownRegistry() });
    await s.runTurn('How much was it?');
    expect(turns).toEqual([[{ role: 'user', text: 'How much was it?' }]]);
    expect(withheld).toHaveBeenCalledTimes(2);
  });

  it('/new and then the fallback: nothing was withheld, for there was nothing to send', async () => {
    down.add('head-model');
    const s = await chain(history());
    s.reset();
    await s.runTurn('hello');
    expect(turns.at(-1)).toEqual([{ role: 'user', text: 'hello' }]);
    expect(withheld).not.toHaveBeenCalled();
  });

  it('a fallback that answered every one of those turns receives the same history, and the question once', async () => {
    down.add('head-model');
    const s = await chain(history(), 'backup');
    expect(await s.runTurn('How much was it?')).toBe('ok');
    expect(turns).toHaveLength(2);
    expect(turns[1]).toEqual(turns[0]);
    expect(turns[1].map((m) => m.text).join('\n')).toContain(BILL);
    expect(turns[1].filter((m) => m.text === 'How much was it?')).toHaveLength(1);
    expect(withheld).not.toHaveBeenCalled();
  });

  it('a candidate that changes the list it was given does not change the next one\'s', async () => {
    const given: number[] = [];
    fs.writeFileSync(path.join(cwd, 'mnemosine.config.json'), JSON.stringify({
      providers: { head: { ...link('head-model'), failover: ['backup'] }, backup: link('backup-model') },
    }));
    const s = await createLlmSessionWithFailover('head', CTX, {}, {
      cwd, historial: history(), historyHeldBy: 'backup', cooldowns: new CooldownRegistry(),
      sessionFactory: async (p, _ctx, _callbacks, opts) => {
        given.push(opts.historial!.messages.length);
        (opts.historial!.messages as unknown[]).length = 0;
        return {
          label: p.name, reset: () => {},
          runTurn: async () => {
            if (p.name === 'head') throw Object.assign(new Error('Service Unavailable'), { status: 503 });
            return 'ok';
          },
        };
      },
    });
    await s.runTurn('hello');
    expect(given).toEqual([4, 4]);
  });

  it('/new before the first turn empties the history that was waiting', async () => {
    const s = await chain(history());
    s.reset();
    await s.runTurn('hello');
    expect(turns[0]).toEqual([{ role: 'user', text: 'hello' }]);
  });
});
