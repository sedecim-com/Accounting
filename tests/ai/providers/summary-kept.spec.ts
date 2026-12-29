import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));

import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { MnemosineAgent } from '../../../src/ai/agent.js';
import type { AgentContext } from '../../../src/ai/context.js';
import { UnusableSummaryError } from '../../../src/ai/compaction.js';
import { classifyProviderError } from '../../../src/ai/providers/failover.js';
import { OpenAiCompatSession } from '../../../src/ai/providers/openai-compat.js';
import type { LlmSession, SessionCallbacks } from '../../../src/ai/providers/types.js';

/**
 * MNE-001-1439: a summary that came back empty, cut or declined never takes the
 * place of the turns it was to shorten. The conversation stays whole and the
 * person is told, in both runners. No provider is called.
 */

const UUID = '6f1c1a34-9d7e-4b6a-8f1e-1234567890ab';
const CTX: AgentContext = {
  entityId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', entityName: 'Sintetica SA', tenantId: 'tttttttt-tttt-tttt-tttt-tttttttttttt',
  currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'AME010101AAA',
};

let empty: string;
beforeEach(() => {
  empty = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-kept-'));
  vi.stubEnv('HOME', empty);
  vi.spyOn(process, 'cwd').mockReturnValue(empty);
});
afterEach(() => {
  vi.mocked(process.cwd).mockRestore();
  vi.unstubAllEnvs();
  fs.rmSync(empty, { recursive: true, force: true });
});

interface Rig {
  session: LlmSession;
  /** What the model answers to the summary request, from now on. */
  summary: (text: string, stop: string, refusal?: string) => void;
  /** The texts of the last request of a real turn. */
  lastTurn: () => string[];
  /** The summary requests made so far. */
  summaries: () => Array<Record<string, unknown>>;
}
type Options = { keepRecentTokens: number; thresholdTokens?: number };

function openAi(callbacks: SessionCallbacks, compaction: Options): Rig {
  let answer: { text: string | null; stop: string; refusal?: string } = { text: 'A good summary.', stop: 'stop' };
  const create = vi.fn(async (body: { tools?: unknown }) => {
    const { text, stop, refusal = null } = body.tools ? { text: 'ok', stop: 'stop' } : answer;
    return { choices: [{ message: { role: 'assistant', content: text, refusal }, finish_reason: stop }] };
  });
  // The runner keeps one array: each request is copied when it is made.
  const turns: string[][] = [];
  const spy = vi.fn(async (body: { tools?: unknown; messages: Array<{ content: unknown }> }) => {
    if (body.tools) turns.push(body.messages.map((m) => String(m.content)));
    return create(body);
  });
  const client = { chat: { completions: { create: spy } } } as unknown as OpenAI;
  const profile = { name: 'hermes', type: 'openai-compatible' as const, model: 'm', base_url: 'https://x.example/v1', stream: false, apiKey: 'sk-test' };
  return {
    session: new OpenAiCompatSession(client, profile, CTX, 'system', callbacks, { compaction, grounding: { enabled: false } }),
    summary: (text, stop, refusal) => { answer = { text: refusal && !text ? null : text, stop, refusal }; },
    lastTurn: () => turns[turns.length - 1].slice(1), // without the system message
    summaries: () => create.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((b) => b.tools === undefined),
  };
}

function anthropic(callbacks: SessionCallbacks, compaction: Options): Rig {
  let answer = { text: 'A good summary.', stop: 'end_turn' };
  const create = vi.fn(async (_body: Record<string, unknown>) => ({
    content: answer.text ? [{ type: 'text', text: answer.text }] : [],
    stop_reason: answer.stop,
  }));
  const turns: string[][] = [];
  const final = { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };
  const toolRunner = (params: { messages: Array<{ content: unknown }> }) => {
    turns.push(params.messages.map((m) => JSON.stringify(m.content)));
    return {
      async *[Symbol.asyncIterator]() {
        yield { on: () => {}, finalMessage: async () => final };
      },
      done: async () => final,
      params: { messages: [...params.messages, { role: 'assistant', content: final.content }] },
    };
  };
  const client = { beta: { messages: { create, toolRunner } } } as unknown as Anthropic;
  return {
    session: new MnemosineAgent(client, CTX, [], callbacks, 'm', 'anthropic', { compaction, grounding: { enabled: false } }),
    summary: (text, stop) => { answer = { text, stop }; },
    lastTurn: () => turns[turns.length - 1],
    summaries: () => create.mock.calls.map((c) => c[0]),
  };
}

const RUNNERS = [
  { name: 'Anthropic', rig: anthropic, cut: 'max_tokens', declined: 'refusal', normal: 'end_turn' },
  { name: 'OpenAI-compatible', rig: openAi, cut: 'length', declined: 'content_filter', normal: 'stop' },
];

describe.each(RUNNERS)('$name: the summary that shortens a chat', ({ rig, cut, declined, normal }) => {
  it.each([
    { what: 'is empty', text: '', stop: normal, reason: 'empty' },
    { what: 'is only blanks', text: ' \n ', stop: normal, reason: 'empty' },
    { what: 'was cut at the limit', text: 'Half a summ', stop: cut, reason: 'cut' },
    { what: 'spent the whole limit without text', text: '', stop: cut, reason: 'cut' },
    { what: 'was declined', text: '', stop: declined, reason: 'declined' },
  ])('$what: /compact says so and the conversation stays whole', async ({ text, stop, reason }) => {
    const r = rig({}, { keepRecentTokens: 1 });
    await r.session.runTurn(`one, with the CFDI ${UUID}`);
    await r.session.runTurn('two');
    r.summary(text, stop);

    const error = await r.session.compact!().then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(UnusableSummaryError);
    expect((error as UnusableSummaryError).reason).toBe(reason);
    // Not one of the provider's failures: nobody is sent to another provider or to its credentials.
    expect(classifyProviderError(error)).toBe('unknown');

    await r.session.runTurn('three');
    const sent = r.lastTurn().join('\n');
    expect(sent).toContain(`one, with the CFDI ${UUID}`);
    expect(sent).toContain('two');
    expect(sent).not.toContain('[COMPACTION SUMMARY]');
  });

  it('on its own before a turn: the turn goes on, with everything, and the person is told once', async () => {
    const onSummaryUnusable = vi.fn();
    const r = rig({ onSummaryUnusable }, { keepRecentTokens: 1, thresholdTokens: 1 });
    await r.session.runTurn('one');
    await r.session.runTurn('two');
    r.summary('', cut);
    await expect(r.session.runTurn('three')).resolves.toBe('ok');

    expect(onSummaryUnusable).toHaveBeenCalledTimes(1);
    expect(onSummaryUnusable.mock.calls[0][0]).toBeInstanceOf(UnusableSummaryError);
    const sent = r.lastTurn().join('\n');
    expect(sent).toContain('one');
    expect(sent).not.toContain('[COMPACTION SUMMARY]');
  });

  it('a good one takes the place of the old turns, as before', async () => {
    const onSummaryUnusable = vi.fn();
    const r = rig({ onSummaryUnusable }, { keepRecentTokens: 1 });
    await r.session.runTurn('one, long ago');
    await r.session.runTurn('two');
    expect(await r.session.compact!()).not.toBeNull();
    await r.session.runTurn('three');
    const sent = r.lastTurn().join('\n');
    expect(sent).toContain('A good summary.');
    expect(sent).not.toContain('one, long ago');
    expect(onSummaryUnusable).not.toHaveBeenCalled();
  });
});

it('the Anthropic summary has the room of a turn: what the model thinks counts toward it', async () => {
  const r = anthropic({}, { keepRecentTokens: 1 });
  await r.session.runTurn('one');
  await r.session.runTurn('two');
  await r.session.compact!();
  expect(r.summaries()[0].max_tokens).toBe(16000);
});

// Chat Completions can refuse with an ordinary stop: `message.refusal`, with or without `content` beside it.
describe('OpenAI-compatible: a refusal that ends as any answer does', () => {
  it.each([
    { what: 'no text', text: '' },
    { what: 'text beside it', text: 'I cannot summarize this.' },
  ])('with $what: declined, told once on its own, and nothing takes the place of the turns', async ({ text }) => {
    const byHand = openAi({}, { keepRecentTokens: 1 });
    await byHand.session.runTurn('one');
    await byHand.session.runTurn('two');
    byHand.summary(text, 'stop', 'I cannot help with that.');
    await expect(byHand.session.compact!()).rejects.toMatchObject({ reason: 'declined' });

    const onSummaryUnusable = vi.fn();
    const alone = openAi({ onSummaryUnusable }, { keepRecentTokens: 1, thresholdTokens: 1 });
    await alone.session.runTurn('one');
    await alone.session.runTurn('two');
    alone.summary(text, 'stop', 'I cannot help with that.');
    await expect(alone.session.runTurn('three')).resolves.toBe('ok');
    expect(onSummaryUnusable).toHaveBeenCalledTimes(1);
    expect(onSummaryUnusable.mock.calls[0][0]).toMatchObject({ reason: 'declined' });
    const sent = alone.lastTurn().join('\n');
    expect(sent).toContain('one');
    expect(sent).not.toContain('[COMPACTION SUMMARY]');
  });
});
