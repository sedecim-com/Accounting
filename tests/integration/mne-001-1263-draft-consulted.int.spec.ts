import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { MnemosineAgent } from '../../src/ai/agent.js';
import type { AgentContext } from '../../src/ai/context.js';
import { approveDraft, canonicalDraftHash, createDraft, getDraft, type Reviewer } from '../../src/ai/draft-service.js';
import { OpenAiCompatSession } from '../../src/ai/providers/openai-compat.js';
import type { LlmSession } from '../../src/ai/providers/types.js';
import { recordAnsweredQuestion } from '../../src/ai/question-service.js';
import { closeDatabase, query, withTransaction } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { contextOf, draftCli, entryCli, proposeDraft, type CliResult } from './helpers/draft-cli.js';

// ============================================================
// MNE-001-1263 (#1366) · a draft keeps which precedents and which panel keys
// the tools returned in the turn that proposed it, and `draft explain` names
// them. The two sessions run whole, with their own SDK and their own loop: only
// the HTTP answer is scripted, so the turn, the order of the calls and the rows
// are the real ones. The model of the script never says what it read.
// ============================================================

let f: Fixture;
let sibling: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;

interface Call { name: string; args: unknown }
/** One answer of the model: its tool calls, or the end of the turn. */
type Step = Call[];
const END: Step = [];

const search = (text: string): Call => ({ name: 'search_precedents', args: { search: text } });
const panel = (...keys: string[]): Call => ({ name: 'get_accounting_policies', args: keys.length ? { keys } : {} });
const draft = (description: string): Call => ({
  name: 'draft_journal_entry',
  args: {
    entry_date: '2026-08-20', description, confidence: 0.9,
    reasoning: 'I read every precedent of the firm, e.g. 99999999-9999-4999-8999-999999999999',
    lines: [{ account_code: '6100', debit: 100 }, { account_code: '1110', credit: 100 }],
  },
});

const sse = (event: Record<string, unknown>): string => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;

/** The Messages API as its stream sends one scripted answer. */
function anthropicAnswer(step: Step, n: number): Response {
  const blocks = step.length === 0
    ? [sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
       sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } }),
       sse({ type: 'content_block_stop', index: 0 })]
    : step.flatMap((call, i) => [
        sse({ type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: `tu_${n}_${i}`, name: call.name, input: {} } }),
        sse({ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.args) } }),
        sse({ type: 'content_block_stop', index: i }),
      ]);
  const body = [
    sse({ type: 'message_start', message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: 'synthetic-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }),
    ...blocks,
    sse({ type: 'message_delta', delta: { stop_reason: step.length ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
    sse({ type: 'message_stop' }),
  ].join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function openAiAnswer(step: Step, n: number): Response {
  const tool_calls = step.map((call, i) => ({ id: `tc_${n}_${i}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }));
  return Response.json({
    id: `c_${n}`, object: 'chat.completion', created: 0, model: 'synthetic-model',
    choices: [{ index: 0, finish_reason: step.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content: step.length ? null : 'Done.', ...(step.length ? { tool_calls } : {}) } }],
  });
}

type Provider = 'anthropic' | 'openai-compatible';

/** A session whose model answers the given steps, in order, whatever it is asked. */
function sessionOf(provider: Provider, context: AgentContext, steps: Step[]): { session: LlmSession; drafts: string[] } {
  let n = 0;
  const drafts: string[] = [];
  const callbacks = { onDraftCreated: ({ draftId }: { draftId: string }) => { drafts.push(draftId); } };
  const answer = (make: typeof openAiAnswer) => async (): Promise<Response> => {
    const step = steps[n++];
    if (!step) throw new Error('the script has no more answers');
    return make(step, n);
  };
  const session = provider === 'anthropic'
    ? new MnemosineAgent(new Anthropic({ apiKey: 'synthetic', maxRetries: 0, fetch: answer(anthropicAnswer) }), context, [{ type: 'text', text: 'system' }], callbacks, 'synthetic-model')
    : new OpenAiCompatSession(
        new OpenAI({ apiKey: 'synthetic', maxRetries: 0, fetch: answer(openAiAnswer) }),
        { name: 'synthetic', type: 'openai-compatible', model: 'synthetic-model', stream: false }, context, 'system', callbacks
      );
  return { session, drafts };
}

const precedent = (context: AgentContext, topic: string): Promise<string> => recordAnsweredQuestion(context, {
  question: `Which account for ${topic}?`, topic, answer: `6100, SECRET-${topic}`, answeredBy: 'ana@example.test', model: 'synthetic-model',
});

type Json = Record<string, unknown>;
function rowOf(r: CliResult): Json & { consulted: Json; draft?: Json } {
  expect(r.code, r.err).toBe(0);
  return (JSON.parse(r.out) as { rows: Array<Json & { consulted: Json }> }).rows[0];
}
const consultedOf = async (id: string, of: Fixture = f): Promise<Json> => rowOf(await draftCli(of, ['explain', id, '--json'])).consulted;
const NOTHING = { kept: true, precedents: [], policy_keys: [], policy_keys_listed: [] };

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1263 consulted');
  sibling = await crearEntidadHermana(f, 'MNE-001-1263 sibling');
  ctx = contextOf(f, 'MNE-001-1263 consulted');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  const { email } = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0];
  reviewer = { userId: f.userId, email };
}, 120_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe.each<[Provider]>([['anthropic'], ['openai-compatible']])('a session of %s', (provider) => {
  const tag = provider.slice(0, 4);

  it('two turns with one precedent each: every draft names its own, and the keys of its own turn', async () => {
    const [rent, fuel] = [await precedent(ctx, `${tag}-rent`), await precedent(ctx, `${tag}-fuel`)];
    const { session, drafts } = sessionOf(provider, ctx, [
      [search(`${tag}-rent`)], [panel('umbral_capitalizacion_mxn', 'no_such_key')], [draft('Rent')], END,
      [search(`${tag}-fuel`)], [draft('Fuel')], END,
    ]);
    await session.runTurn('book the rent');
    await session.runTurn('book the fuel');
    expect(drafts).toHaveLength(2);
    expect(await consultedOf(drafts[0])).toEqual({ kept: true, precedents: [rent], policy_keys: ['umbral_capitalizacion_mxn'], policy_keys_listed: [] });
    expect(await consultedOf(drafts[1])).toEqual({ ...NOTHING, precedents: [fuel] });

    // Nothing of what the precedent says is stored, only its id.
    const stored = (await query<{ consulted: unknown }>('SELECT consulted FROM ai_drafts WHERE id = ANY($1::uuid[])', [drafts])).rows;
    expect(JSON.stringify(stored)).not.toMatch(/SECRET|Which account|99999999/);

    const text = (await draftCli(f, ['explain', drafts[0]])).out;
    expect(text).toContain(`precedents its tools returned: ${rent}`);
    expect(text).toContain('panel keys it read in full: umbral_capitalizacion_mxn');
  });

  it('a turn that read none of the two says «nothing», which is not «it was not kept»', async () => {
    const { session, drafts } = sessionOf(provider, ctx, [[search(`${tag}-unheard-of`)], [draft('Nothing read')], END]);
    await session.runTurn('book it');
    expect(await consultedOf(drafts[0])).toEqual(NOTHING);
    const text = (await draftCli(f, ['explain', drafts[0]])).out;
    expect(text).toContain('what it consulted: nothing');
    expect(text).not.toContain('it was not kept');
  });

  it('what comes back with the draft, or after it, had not reached the model when it proposed', async () => {
    const [first, late] = [await precedent(ctx, `${tag}-first`), await precedent(ctx, `${tag}-late`)];
    const { session, drafts } = sessionOf(provider, ctx, [
      [search(`${tag}-first`)], [search(`${tag}-late`), draft('Beside a search')], [draft('After it')], END,
    ]);
    await session.runTurn('book it');
    expect(await consultedOf(drafts[0])).toEqual({ ...NOTHING, precedents: [first] });
    expect(await consultedOf(drafts[1])).toEqual({ ...NOTHING, precedents: [first, late] });
  });

  it('two sessions at once, of two entities, do not mix what each one read', async () => {
    const other = contextOf(sibling, 'MNE-001-1263 sibling');
    const topic = `${tag}-shared`;
    const [here, there] = [await precedent(ctx, topic), await precedent(other, topic)];
    const steps: Step[] = [[search(topic)], [draft('At once')], END];
    const [a, b, silent] = [sessionOf(provider, ctx, steps), sessionOf(provider, other, steps), sessionOf(provider, ctx, [[draft('Read nothing')], END])];
    await Promise.all([a.session.runTurn('go'), b.session.runTurn('go'), silent.session.runTurn('go')]);
    expect(await consultedOf(a.drafts[0])).toMatchObject({ precedents: [here] });
    expect(await consultedOf(b.drafts[0], sibling)).toMatchObject({ precedents: [there] });
    expect(await consultedOf(silent.drafts[0])).toEqual(NOTHING);
  });
});

describe('the list of the panel', () => {
  it('names every key it carried, apart from the ones read in full', async () => {
    const { session, drafts } = sessionOf('anthropic', ctx, [[panel()], [panel('lleva_inventarios')], [draft('With the list')], END]);
    await session.runTurn('book it');
    const { policy_keys: full, policy_keys_listed: listed } = await consultedOf(drafts[0]) as { policy_keys: string[]; policy_keys_listed: string[] };
    expect(full).toEqual(['lleva_inventarios']);
    expect(listed).toContain('umbral_capitalizacion_mxn');
    expect(listed).not.toContain('lleva_inventarios');
    expect((await draftCli(f, ['explain', drafts[0]])).out).toContain(`panel keys it saw only in the list: ${listed.length} (with --json`);
  });
});

describe('the record', () => {
  const record = { precedents: ['11111111-1111-4111-8111-111111111111'], policy_keys: ['lleva_inventarios'], policy_keys_listed: [] };
  const payload = { entry_date: '2026-08-20', description: 'By hand', lines: [{ account_code: '6100', debit: 10 }, { account_code: '1110', credit: 10 }] };
  const withRecord = async () => (await createDraft(ctx, { payload, confidence: 0.9, reasoning: 'x', model: 'synthetic-model', consulted: record })).id;

  it('is not part of what is approved, survives the approval, and `entry explain` gives it too', async () => {
    const id = await withRecord();
    const { payload: stored, origin } = (await getDraft(ctx, id))!;
    const hash = canonicalDraftHash(stored, origin);
    expect(hash).toBe(canonicalDraftHash(payload));
    const { entryNumber } = await approveDraft(ctx, id, reviewer, undefined, hash);
    const row = rowOf(await entryCli(f, ['explain', entryNumber, '--json']));
    expect(row.draft).toMatchObject({ id, consulted: { kept: true, ...record } });
  });

  it('cannot be rewritten, removed, nor added to an older draft; the rest of the row can change', async () => {
    const [kept, older] = [await withRecord(), await proposeDraft(ctx)];
    const set = (value: string, id: string) => query(`UPDATE ai_drafts SET consulted = ${value} WHERE id = $1`, [id]);
    await expect(set(`jsonb_set(consulted, '{precedents}', '[]')`, kept)).rejects.toThrow(/written once/);
    await expect(set('NULL', kept)).rejects.toThrow(/written once/);
    await expect(set(`'{"precedents":[],"policy_keys":[],"policy_keys_listed":[]}'`, older)).rejects.toThrow(/written once/);
    expect((await query('UPDATE ai_drafts SET review_notes = $2, consulted = consulted WHERE id = $1', [kept, 'seen'])).rowCount).toBe(1);
    expect(await consultedOf(kept)).toEqual({ kept: true, ...record });
  });

  it('takes no other shape', async () => {
    await expect(createDraft(ctx, { payload, confidence: 0.9, reasoning: 'x', model: 'm', consulted: { precedents: [] } as never })).rejects.toThrow(/ck_ai_drafts_consulted_shape/);
  });

  it('its migration writes no stored row', async () => {
    await proposeDraft(ctx);
    const dir = path.join(__dirname, '../../src/database/migrations');
    const file = fs.readdirSync(dir).find((name) => name.endsWith('_a_draft_keeps_what_the_agent_read.sql'))!;
    const undone = new Error('rolled back');
    await expect(withTransaction(async (client) => {
      await client.query(`DROP TRIGGER ai_drafts_consulted_is_written_once ON ai_drafts;
        DROP FUNCTION ai_drafts_consulted_is_written_once(); ALTER TABLE ai_drafts DROP COLUMN consulted;`);
      // xmin and ctid are the version and the place of each row: a rewrite moves them.
      const rows = async () => (await client.query<Json>("SELECT xmin::text, ctid::text, to_jsonb(d) - 'consulted' AS row FROM ai_drafts d ORDER BY id")).rows;
      const before = await rows();
      await client.query(fs.readFileSync(path.join(dir, file), 'utf8'));
      expect(before.length).toBeGreaterThan(0);
      expect(await rows()).toEqual(before);
      expect((await client.query('SELECT 1 FROM ai_drafts WHERE consulted IS NOT NULL')).rowCount).toBe(0);
      throw undone;
    })).rejects.toBe(undone);
  });

  it('a draft without one says it was not kept, and one of an engine that it does not apply', async () => {
    const older = await proposeDraft(ctx);
    expect(await consultedOf(older)).toEqual({ kept: false, reason: 'not_kept' });
    expect((await draftCli(f, ['explain', older])).out).toContain('what it consulted: it was not kept');
    const engine = await proposeDraft(ctx, { model: 'mnemosine/payroll' });
    expect(await consultedOf(engine)).toEqual({ kept: false, reason: 'engine' });
    expect((await draftCli(f, ['explain', engine])).out).toContain('what it consulted: it does not apply');
  });
});
