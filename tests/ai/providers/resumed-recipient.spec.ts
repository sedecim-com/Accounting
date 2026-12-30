import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(), withTransaction: vi.fn(), enterTenant: vi.fn(), currentTenant: vi.fn(),
}));

import { query } from '../../../src/database/connection.js';
import { CooldownRegistry, createLlmSessionWithFailover } from '../../../src/ai/providers/index.js';
import { recipientOf } from '../../../src/ai/providers/recipient.js';
import type { AgentContext } from '../../../src/ai/context.js';
import type { SessionHistory } from '../../../src/ai/session-history.js';
import type { LlmSession, ProviderProfile, TurnRecipient, TurnRecord } from '../../../src/ai/providers/types.js';
import { fakeTransport, type Answer, type Sent } from './fake-transport.js';

/**
 * MNE-001-392: the earlier turns of a resumed chat go to the recipient that was
 * announced and to no other. Both SDKs are the real ones; each case reads the
 * requests that would have left (fake-transport.ts).
 */

const CTX: AgentContext = {
  entityId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', entityName: 'Sintetica SA', tenantId: 'tttttttt-tttt-tttt-tttt-tttttttttttt',
  currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'AME010101AAA',
};
const BILL = '19,720.00';
const HISTORY: SessionHistory = {
  lastActive: '2026-11-20 09:00 (America/Mexico_City)',
  messages: [{ role: 'user', text: 'The bill?' }, { role: 'assistant', text: `It is ${BILL}.` }],
};
const ROUTE = 'ANTHROPIC_CUSTOM_HEADERS';

type Profile = ProviderProfile & { failover?: string[] };
const compat = (base_url: string, over: Partial<Profile> = {}): Profile =>
  ({ type: 'openai-compatible', model: 'm', base_url, stream: false, ...over });
const claude = (over: Partial<Profile> = {}): Profile => ({ type: 'anthropic', model: 'm', api_key_env: 'KEY_OF_THIS_TEST', ...over });

let home: string;
let cwd: string;
let requests: Sent[];
let answer: (sent: Sent) => Answer;
const withheld = vi.fn();
const done = vi.fn<(record: TurnRecord) => void>();

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'resumed-recipient-'));
  cwd = path.join(home, 'work');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(home, '.mnemosine'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('KEY_OF_THIS_TEST', 'fake-key-of-this-test');
  for (const name of ['MNEMOSINE_PROVIDER', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CONFIG_DIR', 'XDG_CONFIG_HOME', ROUTE, 'OPENAI_BASE_URL']) vi.stubEnv(name, '');
  // The store holds the resumed session alone, and answers unless it is left out.
  (query as unknown as Mock).mockReset().mockImplementation(async (sql: string, params: unknown[] = []) =>
    sql.includes('ai_messages') && !params.includes('resumed')
      ? { rows: [{ session_id: 'resumed', seq: 1, role: 'assistant', snippet: `It is ${BILL}.`, created_at: new Date(0), session_title: 'bill', match_count: '1' }], rowCount: 1 }
      : { rows: [], rowCount: 0 });
  withheld.mockReset();
  done.mockReset();
  answer = () => ({});
  requests = fakeTransport((sent) => answer(sent));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(home, { recursive: true, force: true });
});

/** In the person's own file: a shared one may not name a variable or a header with a credential. */
const configure = (providers: Record<string, Profile>): void =>
  fs.writeFileSync(path.join(home, '.mnemosine', 'config.json'), JSON.stringify({ providers }), { mode: 0o600 });
const resume = (heldBy: TurnRecipient | null = null): Promise<LlmSession> =>
  createLlmSessionWithFailover('head', CTX, { onTurnComplete: done }, {
    cwd, historial: HISTORY, historyHeldBy: heldBy, historySession: 'resumed', onHistoryWithheld: withheld,
    cooldowns: new CooldownRegistry(), grounding: { enabled: false },
  });
const by = async (name: string, profile: Profile): Promise<TurnRecipient> => recipientOf({ ...profile, name });
/** The requests that carried what was said, wherever in the body. */
const carried = (): Sent[] => requests.filter((r) => r.raw.includes(BILL));
/** The model asks for the past sessions once, and then answers. */
const searchesOnce = (): void => {
  let asked = false;
  answer = () => {
    if (asked) return {};
    asked = true;
    return { tool: { name: 'session_search', input: { query: 'bill' } } };
  };
};

const BACKUP = compat('https://backup.example/v1', { model: 'b' });

describe('the requested provider changes between the notice and the question', () => {
  const HEADS: Array<[string, Profile, Profile]> = [
    ['its address', compat('https://a.example/v1'), compat('https://b.example/v1')],
    ['its path', compat('https://a.example/v1'), compat('https://a.example/v2')],
    ['its model', compat('https://a.example/v1'), compat('https://a.example/v1', { model: 'other' })],
    ['a header that routes', compat('https://a.example/v1', { headers: { 'x-upstream': 'one' } }), compat('https://a.example/v1', { headers: { 'x-upstream': 'two' } })],
    ['its kind', compat('https://a.example/v1'), claude()],
    ['the model of the other SDK', claude(), claude({ model: 'other' })],
  ];

  it.each(HEADS)('%s, with a fallback: nothing goes there until it is announced', async (_what, before, after) => {
    configure({ head: { ...before, failover: ['backup'] }, backup: BACKUP });
    const s = await resume();
    const announced = structuredClone(s.recipient);
    configure({ head: { ...after, failover: ['backup'] }, backup: BACKUP });

    await expect(s.runTurn('How much was it?')).rejects.toMatchObject({ name: 'RecipientChangedError', to: await by('head', after) });
    expect(requests).toEqual([]);
    expect(announced).toEqual(await by('head', before));
    expect(s.recipient).toEqual(await by('head', after));

    // The person reads the notice and goes on.
    expect(await s.runTurn('How much was it?')).toBe('ok');
    expect(carried()).toHaveLength(1);
    expect(done.mock.lastCall?.[0].answeredBy).toEqual(await by('head', after));
  });

  it('and the person desists: /new, and those turns neither go nor are found', async () => {
    configure({ head: { ...compat('https://a.example/v1'), failover: ['backup'] }, backup: BACKUP });
    const s = await resume();
    configure({ head: { ...compat('https://b.example/v1'), failover: ['backup'] }, backup: BACKUP });
    await expect(s.runTurn('How much was it?')).rejects.toMatchObject({ name: 'RecipientChangedError' });
    s.reset();
    searchesOnce();
    expect(await s.runTurn('hello')).toBe('ok');
    expect(requests).toHaveLength(2);
    expect(carried()).toEqual([]);
  });

  it('also when it changes between a first attempt that failed and the next one', async () => {
    configure({ head: { ...compat('https://a.example/v1'), failover: ['backup'] }, backup: BACKUP });
    const s = await resume();
    answer = () => ({ status: 400 });
    await expect(s.runTurn('How much was it?')).rejects.toMatchObject({ status: 400 });
    expect(carried().map((r) => new URL(r.url).host)).toEqual(['a.example']);
    configure({ head: { ...compat('https://b.example/v1'), failover: ['backup'] }, backup: BACKUP });
    answer = () => ({});
    await expect(s.runTurn('How much was it?')).rejects.toMatchObject({ name: 'RecipientChangedError' });
    expect(requests).toHaveLength(1);
  });

  it.each([['OpenAI-compatible', compat('https://a.example/v1')], ['Anthropic', claude()]])(
    'the SDK tries again by itself (%s): every attempt goes to the one announced', async (_sdk, profile) => {
      configure({ head: { ...profile, failover: ['backup'] }, backup: BACKUP });
      const s = await resume();
      let left = 2;
      answer = () => (left-- > 0 ? { status: 503, retry: true } : {});
      expect(await s.runTurn('How much was it?')).toBe('ok');
      expect(carried()).toHaveLength(3);
      expect(new Set(requests.map((r) => r.url)).size).toBe(1);
      expect(withheld).not.toHaveBeenCalled();
    });

  // The sentence of that error quotes a host, and the walk reads the text of an error to tell its kind.
  it('it is no failure of the provider: no fallback is asked and nothing cools down', async () => {
    const failed = vi.fn();
    const cooldowns = new CooldownRegistry();
    configure({ head: { ...compat('https://a.example/v1'), failover: ['backup'] }, backup: BACKUP });
    const s = await createLlmSessionWithFailover('head', CTX, {}, { cwd, historial: HISTORY, historySession: 'resumed', onFailover: failed, cooldowns });
    configure({ head: { ...compat('https://billing.example/v1'), failover: ['backup'] }, backup: BACKUP });
    await expect(s.runTurn('How much was it?')).rejects.toMatchObject({ name: 'RecipientChangedError' });
    expect(failed).not.toHaveBeenCalled();
    expect(cooldowns.isCooling('head')).toBe(false);
  });

  it('nor does what a long one sends before the question: the turn that saves to memory and the summary', async () => {
    const long = { ...HISTORY, messages: [...HISTORY.messages, { role: 'user' as const, text: 'z'.repeat(8000) }, { role: 'assistant' as const, text: 'noted' }] };
    configure({ head: { ...compat('https://a.example/v1'), failover: ['backup'] }, backup: BACKUP });
    const s = await createLlmSessionWithFailover('head', CTX, {}, {
      cwd, historial: long, historySession: 'resumed', cooldowns: new CooldownRegistry(), compaction: { thresholdTokens: 1900, keepRecentTokens: 1900 },
    });
    configure({ head: { ...compat('https://b.example/v1'), failover: ['backup'] }, backup: BACKUP });
    await expect(s.runTurn('How much was it?')).rejects.toMatchObject({ name: 'RecipientChangedError' });
    expect(requests).toEqual([]);
    await s.runTurn('How much was it?');
    expect(requests.map((q) => q.isTurn)).toEqual([true, false, true]);
    expect(new Set(requests.map((q) => new URL(q.url).host))).toEqual(new Set(['b.example']));
  });

  it('without a fallback, the client that was announced is the one that sends', async () => {
    configure({ head: compat('https://a.example/v1') });
    const s = await resume();
    configure({ head: compat('https://b.example/v1') });
    await s.runTurn('How much was it?');
    expect(requests.map((r) => new URL(r.url).host)).toEqual(['a.example']);
    expect(done.mock.lastCall?.[0].answeredBy).toEqual(await by('head', compat('https://a.example/v1')));
  });
});

describe('who is the same recipient is what the client sends', () => {
  /** A fallback held every turn while its route was `before`; it is `after` now, and the requested one is down. */
  async function fallbackAfter(before: () => Profile, after: () => Profile): Promise<void> {
    configure({ backup: before() });
    const heldBy = await by('backup', before());
    const now = after();
    configure({ head: { ...compat('https://head.example/v1'), failover: ['backup'] }, backup: now });
    answer = (sent) => (sent.url.includes('head.example') ? { status: 503 } : {});
    expect(await (await resume(heldBy)).runTurn('How much was it?')).toBe('ok');
  }
  const toBackup = (): Sent[] => requests.filter((r) => !r.url.includes('head.example'));
  const env = (name: string, value: string, profile: Profile) => (): Profile => { vi.stubEnv(name, value); return profile; };
  const at = (base_url: string, headers?: Record<string, string>) => (): Profile => compat(base_url, headers ? { headers } : {});

  it.each<[string, () => Profile, () => Profile]>([
    ['a header of the environment, Anthropic', env(ROUTE, 'x-upstream: one', claude()), env(ROUTE, 'x-upstream: two', claude())],
    ['the same header, from none', env(ROUTE, '', claude()), env(ROUTE, 'x-upstream: two', claude())],
    ['a header the SDK also writes', env(ROUTE, 'User-Agent: one', claude()), env(ROUTE, 'User-Agent: two', claude())],
    ['the address of the environment, Anthropic', env('ANTHROPIC_BASE_URL', 'https://one.example', claude()), env('ANTHROPIC_BASE_URL', 'https://two.example', claude())],
    ['two slashes at the end, Anthropic', env('ANTHROPIC_BASE_URL', 'https://one.example/a/', claude()), env('ANTHROPIC_BASE_URL', 'https://one.example/a//', claude())],
    ['two slashes at the end', at('https://x.example/v1/'), at('https://x.example/v1//')],
    ['three', at('https://x.example/v1//'), at('https://x.example/v1///')],
    ['the query', at('https://x.example/v1?to=a'), at('https://x.example/v1?to=b')],
    ['the case of the path', at('https://x.example/v1'), at('https://x.example/V1')],
    ['a header of the profile', at('https://x.example/v1', { 'x-upstream': 'one' }), at('https://x.example/v1', { 'x-upstream': 'two' })],
    // Its value may choose the server, and it is not kept: nothing vouches for it.
    ['a header with a credential that is not the account\'s', at('https://x.example/v1', { 'x-upstream-key': 'one' }), at('https://x.example/v1', { 'x-upstream-key': 'two' })],
    ['a header of OpenAI on its own host', env('OPENAI_PROJECT_ID', 'one', compat('https://api.openai.com/v1')), env('OPENAI_PROJECT_ID', 'two', compat('https://api.openai.com/v1'))],
  ])('%s: another route, and it answers without the turns', async (_what, before, after) => {
    await fallbackAfter(before, after);
    expect(toBackup()).toHaveLength(1);
    expect(toBackup()[0].raw).not.toContain(BILL);
    expect(withheld.mock.calls).toEqual([['backup']]);
  });

  it.each<[string, () => Profile, () => Profile]>([
    ['nothing changed, Anthropic', env(ROUTE, 'x-upstream: one', claude()), env(ROUTE, 'X-Upstream:one', claude())],
    ['one slash at the end, which the SDK does not repeat', at('https://x.example/v1'), at('https://X.example/v1/')],
    ['the key of the account', env('KEY_OF_THIS_TEST', 'fake-one', claude()), env('KEY_OF_THIS_TEST', 'fake-two', claude())],
    ['a header of OpenAI, which goes to no other host', env('OPENAI_PROJECT_ID', 'one', compat('https://x.example/v1')), env('OPENAI_PROJECT_ID', 'two', compat('https://x.example/v1'))],
  ])('%s: the same route, and it receives them', async (_what, before, after) => {
    await fallbackAfter(before, after);
    expect(toBackup()[0].raw).toContain(BILL);
    expect(withheld).not.toHaveBeenCalled();
  });

  // The profile's answer and the wire's are two readings: they must be one.
  it('what is said of a profile before it sends is what its requests then show, on every one of these routes', async () => {
    const urls = ['https://x.example/v1', 'https://x.example/v1/', 'https://x.example/v1//', 'https://x.example//v1', 'https://x.example/v1?to=a', 'https://x.example:8443/v1'];
    const lines = ['', 'x-upstream: one', 'x-upstream: two', 'anthropic-beta: own'];
    const seen = new Map<string, string>();
    for (const url of urls) for (const line of lines) for (const profile of [compat(url, line ? { headers: Object.fromEntries([line.split(': ')]) as Record<string, string> } : {}), claude()]) {
      vi.stubEnv('ANTHROPIC_BASE_URL', url.replace(/\?.*/, ''));
      vi.stubEnv(ROUTE, line);
      configure({ head: profile });
      requests.length = 0;
      const s = await resume();
      const announced = structuredClone(s.recipient!);
      await s.runTurn('How much was it?');
      expect(done.mock.lastCall?.[0].answeredBy).toEqual(announced);
      // The oracle knows nothing of recipient.ts: the URL that left and the one header that varies.
      const [sent] = requests;
      const wire = JSON.stringify([sent.url, sent.headers.get('x-upstream'), line.startsWith('anthropic-beta')]);
      expect(seen.get(announced.address!) ?? wire).toBe(wire);
      seen.set(announced.address!, wire);
    }
    expect(new Set(seen.values()).size).toBe(seen.size);
  });

  it('no credential is in what a turn keeps, nor in the change that is told', async () => {
    vi.stubEnv(ROUTE, 'x-upstream-key: fake-value-of-the-header');
    configure({ head: { ...claude(), failover: ['backup'] }, backup: BACKUP });
    const s = await resume();
    vi.stubEnv(ROUTE, 'x-upstream-key: fake-value-of-another');
    const changed: unknown = await s.runTurn('How much was it?').catch((err: unknown) => err);
    expect(changed).toMatchObject({ name: 'RecipientChangedError' });
    await s.runTurn('How much was it?');
    const kept = JSON.stringify([changed, String(changed), done.mock.calls, s.recipient]);
    expect(kept).not.toMatch(/fake-/);
    expect(done.mock.lastCall?.[0].answeredBy).toEqual({ provider: 'head', model: 'm', host: 'api.anthropic.com' });
  });
});

describe('the login of `ant`, whose file names the address', () => {
  const signIn = (file: Record<string, unknown>): void => {
    const root = path.join(home, 'ant');
    for (const dir of ['configs', 'credentials']) fs.mkdirSync(path.join(root, dir), { recursive: true, mode: 0o700 });
    vi.stubEnv('ANTHROPIC_CONFIG_DIR', root);
    vi.stubEnv('KEY_OF_THIS_TEST', '');
    fs.writeFileSync(path.join(root, 'configs', 'default.json'), JSON.stringify({ authentication: { type: 'user_oauth', client_id: 'c' }, ...file }), { mode: 0o600 });
    fs.writeFileSync(path.join(root, 'credentials', 'default.json'),
      JSON.stringify({ version: '1.0', type: 'oauth_token', access_token: 'fake-token', expires_at: Math.floor(Date.now() / 1000) + 86_400 }), { mode: 0o600 });
  };

  it('is announced as its first request shows it, the workspace included', async () => {
    signIn({ base_url: 'https://eu.example/', workspace_id: 'w1' });
    configure({ head: claude() });
    const s = await resume();
    const announced = structuredClone(s.recipient);
    expect(announced).toMatchObject({ host: 'eu.example', address: expect.any(String) as string });
    expect(await s.runTurn('How much was it?')).toBe('ok');
    expect(requests.map((q) => [q.url, q.headers.get('anthropic-workspace-id')])).toEqual([['https://eu.example/v1/messages', 'w1']]);
    expect(done.mock.lastCall?.[0].answeredBy).toEqual(announced);
  });

  it('and the file changes before the first question: with no fallback either does it go there unannounced', async () => {
    signIn({ base_url: 'https://eu.example' });
    configure({ head: claude() });
    const s = await resume();
    signIn({ base_url: 'https://us.example' });
    const said = await s.runTurn('How much was it?').catch((err: unknown) => err);
    // Whichever the SDK read, the turns went to the one announced or to nobody.
    if (said === 'ok') expect(requests.map((q) => new URL(q.url).host)).toEqual(['eu.example']);
    else expect(requests).toEqual([]);
  });
});

describe('a fallback that turns out to be another once it is asked', () => {
  it('answers without the turns, and it is said', async () => {
    vi.stubEnv(ROUTE, 'x-upstream: one');
    const heldBy = await by('backup', claude());
    configure({ head: { ...compat('https://head.example/v1'), failover: ['backup'] }, backup: claude() });
    answer = (sent) => {
      if (!sent.url.includes('head.example')) return {};
      // While the fallback's session is being opened, after it was compared.
      const store = (query as unknown as Mock).getMockImplementation()!;
      (query as unknown as Mock).mockImplementation(async (...args: unknown[]) => { vi.stubEnv(ROUTE, 'x-upstream: two'); return store(...args) as unknown; });
      return { status: 503 };
    };
    expect(await (await resume(heldBy)).runTurn('How much was it?')).toBe('ok');
    const toBackup = requests.filter((q) => !q.url.includes('head.example'));
    expect(toBackup.map((q) => q.headers.get('x-upstream'))).toEqual(['two']);
    expect(toBackup[0].raw).not.toContain(BILL);
    expect(withheld.mock.calls).toEqual([['backup']]);
    expect(done.mock.lastCall?.[0].answeredBy).toEqual(await by('backup', claude()));
  });
});

/**
 * Random histories against an oracle of three facts: who was announced last,
 * who held every turn, and whether the person started over. It reads hosts off
 * the wire and nothing of the code under test.
 */
describe('random histories', () => {
  const HOSTS = ['a.example', 'b.example', 'c.example'];
  it('the turns only ever go to the host announced last or to the one that held them all, and never after /new', async () => {
    let seed = 20_261_230;
    const pick = <T>(list: readonly T[]): T => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return list[Math.floor((seed / 2_147_483_648) * list.length)];
    };
    const reached = { sent: 0, told: 0, withheld: 0, startedOver: 0 };
    for (let run = 0; run < 400; run++) {
      const world = { head: pick(HOSTS), backup: pick(HOSTS), fallback: pick([true, false]) };
      const write = (): void => configure({
        head: { ...compat(`https://${world.head}/v1`), ...(world.fallback ? { failover: ['backup'] } : {}) },
        backup: compat(`https://${world.backup}/v1`, { model: 'b' }),
      });
      write();
      const held = pick([...HOSTS, null]);
      let announced = world.head;
      let startedOver = false;
      let down: string[] = [];
      let asks = false;
      answer = (sent) => {
        if (down.includes(sent.model)) return { status: 503 };
        if (!asks) return {};
        asks = false;
        return { tool: { name: 'session_search', input: { query: 'bill' } } };
      };
      const s = await resume(held ? await by('backup', compat(`https://${held}/v1`, { model: 'b' })) : null);
      const steps: string[] = [`head ${world.head}, backup ${world.backup}, held ${held}, fallback ${world.fallback}`];
      for (let i = 0; i < 6; i++) {
        const step = pick(['move head', 'move head', 'move backup', 'ask', 'ask', 'ask and search', 'new'] as const);
        steps.push(step);
        if (step === 'move head') { world.head = pick(HOSTS); write(); continue; }
        if (step === 'move backup') { world.backup = pick(HOSTS); write(); continue; }
        if (step === 'new') { s.reset(); startedOver = true; continue; }
        down = pick([[], ['m'], ['m', 'b']]);
        asks = step === 'ask and search';
        requests.length = 0;
        const said: unknown = await s.runTurn('How much was it?').catch((err: unknown) => err);
        steps.push(`down ${down.join()}`);
        for (const q of carried()) {
          const host = new URL(q.url).host;
          const allowed = !startedOver && (q.model === 'm' ? host === announced : host === held);
          expect(allowed, `${steps.join('; ')}; went to ${host} (${q.model})`).toBe(true);
          reached.sent++;
        }
        if (requests.length > 0 && carried().length === 0) reached[startedOver ? 'startedOver' : 'withheld']++;
        if ((said as Error).name === 'RecipientChangedError') {
          expect(requests, steps.join('; ')).toEqual([]);
          announced = (said as { to: TurnRecipient }).to.host!;
          expect(announced).toBe(world.head);
          reached.told++;
        }
      }
    }
    // Every branch of it was walked, or the oracle would have seen nothing.
    for (const [branch, times] of Object.entries(reached)) expect(times, branch).toBeGreaterThan(20);
  }, 60_000);
});

describe('a server that sends the request on to another one', () => {
  it.each([['OpenAI-compatible', compat('https://a.example/v1')], ['Anthropic', claude()]])('%s: the turns do not follow', async (_sdk, profile) => {
    configure({ head: profile });
    const s = await resume();
    answer = () => ({ status: 307, headers: { location: 'https://b.example/v1' } });
    await expect(s.runTurn('How much was it?')).rejects.toMatchObject({ status: 307 });
    expect(requests.map((r) => r.redirect)).toEqual(['manual']);
    // With nothing of that session to keep, the request is the usual one.
    s.reset();
    answer = () => ({});
    await s.runTurn('hello');
    expect(requests.at(-1)?.redirect).toBeUndefined();
  });
});

describe('after /new the earlier session is not searched', () => {
  it.each([['alone', false], ['with a fallback', true]])('by nobody, whoever held it, before the first message or after: %s', async (_case, fallback) => {
    const head = { ...compat('https://a.example/v1'), ...(fallback ? { failover: ['backup'] } : {}) };
    configure({ head, backup: BACKUP });
    for (const heldBy of [null, await by('head', head)]) for (const first of [false, true]) {
      requests.length = 0;
      answer = () => ({});
      const s = await resume(heldBy);
      if (first) await s.runTurn('How much was it?');
      s.reset();
      searchesOnce();
      requests.length = 0;
      await s.runTurn('How much was it?');
      expect(requests).toHaveLength(2);
      expect(carried()).toEqual([]);
      expect(requests[1].raw).toContain('NOT searched');
    }
  });
});
