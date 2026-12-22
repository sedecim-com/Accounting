import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));

import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { MnemosineAgent } from '../../../src/ai/agent.js';
import type { AgentContext } from '../../../src/ai/context.js';
import { OpenAiCompatSession } from '../../../src/ai/providers/openai-compat.js';

/**
 * MNE-001-156 (#153): a compaction asks for its summary in the language of the
 * session, in both runners: the person's choice or, with nothing chosen, the
 * entity's. HOME and the working directory are empty, so the developer's own
 * configuration decides nothing.
 */

const MX: AgentContext = {
  entityId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', entityName: 'Sintetica SA', tenantId: 'tttttttt-tttt-tttt-tttt-tttttttttttt',
  currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'AME010101AAA',
};
const US: AgentContext = { ...MX, entityName: 'Synthetic US LLC', country: 'US', accountingStandard: 'us_gaap', currency: 'USD' };

let empty: string;
beforeEach(() => {
  empty = fs.mkdtempSync(path.join(os.tmpdir(), 'compaction-lang-'));
  vi.stubEnv('HOME', empty);
  vi.stubEnv('MNEMOSINE_LANG', '');
  vi.spyOn(process, 'cwd').mockReturnValue(empty);
});
afterEach(() => {
  vi.mocked(process.cwd).mockRestore();
  vi.unstubAllEnvs();
  fs.rmSync(empty, { recursive: true, force: true });
});

const OPTIONS = { compaction: { keepRecentTokens: 1 }, grounding: { enabled: false } };

async function openAiInstruction(ctx: AgentContext): Promise<string> {
  const create = vi.fn().mockResolvedValue({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
  const client = { chat: { completions: { create } } } as unknown as OpenAI;
  const profile = { name: 'hermes', type: 'openai-compatible' as const, model: 'm', base_url: 'https://x.example/v1', stream: false, apiKey: 'sk-test' };
  const session = new OpenAiCompatSession(client, profile, ctx, 'system', {}, OPTIONS);
  await session.runTurn('one');
  await session.runTurn('two');
  expect(await session.compact()).not.toBeNull();
  const bodies = create.mock.calls.map((c) => c[0] as { tools?: unknown; messages: Array<{ content: string }> });
  return bodies.filter((b) => b.tools === undefined)[0].messages[0].content;
}

async function anthropicInstruction(ctx: AgentContext): Promise<string> {
  const final = { content: [{ type: 'text', text: 'ok' }], usage: undefined };
  const create = vi.fn().mockResolvedValue(final);
  const toolRunner = (params: { messages: unknown[] }) => ({
    async *[Symbol.asyncIterator]() {
      yield { on: () => {}, finalMessage: async () => final };
    },
    done: async () => final,
    params: { messages: [...params.messages, { role: 'assistant', content: final.content }] },
  });
  const client = { beta: { messages: { create, toolRunner } } } as unknown as Anthropic;
  const agent = new MnemosineAgent(client, ctx, [], {}, 'm', 'anthropic', OPTIONS);
  await agent.runTurn('one');
  await agent.runTurn('two');
  expect(await agent.compact()).not.toBeNull();
  return (create.mock.calls[0][0] as { system: string }).system;
}

describe('the compaction summary is asked for in the language of the session', () => {
  it.each([
    { locale: 'es-MX', ctx: US, expected: 'Always respond in Spanish.' },
    { locale: 'en-US', ctx: MX, expected: 'Always respond in English.' },
    { locale: '', ctx: MX, expected: 'Always respond in Spanish.' },
    { locale: '', ctx: US, expected: 'Always respond in English.' },
  ])('MNEMOSINE_LOCALE «$locale», entity $ctx.entityName: $expected', async ({ locale, ctx, expected }) => {
    vi.stubEnv('MNEMOSINE_LOCALE', locale);
    expect(await openAiInstruction(ctx)).toContain(expected);
    expect(await anthropicInstruction(ctx)).toContain(expected);
  });
});
