import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recipientOf, resolveRecipient, sameRecipient } from '../../../src/ai/providers/recipient.js';
import type { ProviderProfile, TurnRecipient } from '../../../src/ai/providers/types.js';

/** MNE-001-392: who receives what a session sends, told apart by its address and with no credential kept. */

type Named = ProviderProfile & { name: string; apiKey?: string };
const LOCAL: Named = { name: 'local', type: 'openai-compatible', model: 'm', base_url: 'https://x.example/v1' };
const CLAUDE: Named = { name: 'claude', type: 'anthropic', model: 'm', apiKey: 'fake' };

let home: string;
/** The SDKs read the process's own environment, so the cases set it there. */
const inEnv = (env: Record<string, string>, profile: Named): Promise<TurnRecipient> => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return recipientOf(profile);
};
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'recipient-'));
  for (const name of ['OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_PROFILE', 'ANTHROPIC_WORKSPACE_ID', 'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID', 'ANTHROPIC_IDENTITY_TOKEN', 'XDG_CONFIG_HOME']) vi.stubEnv(name, '');
  vi.stubEnv('HOME', home);
  vi.stubEnv('ANTHROPIC_CONFIG_DIR', home);
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

describe('recipientOf', () => {
  it('says the name, the model and the host, and a digest of the address in place of its text', async () => {
    const r = await recipientOf({ ...LOCAL, base_url: 'https://x.example/accounts/7731/v1' });
    expect(r).toEqual({ provider: 'local', model: 'm', host: 'x.example', address: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(JSON.stringify(r)).not.toContain('7731');
  });

  it('a session goes where its client sends: the variable only when the profile names no address, and never `base_url` for anthropic', async () => {
    expect((await recipientOf({ ...LOCAL, base_url: undefined })).host).toBe('api.openai.com');
    expect((await recipientOf({ ...CLAUDE, base_url: 'https://x.example' })).host).toBe('api.anthropic.com');
    expect((await inEnv({ OPENAI_BASE_URL: 'https://y.example' }, LOCAL)).host).toBe('x.example');
    expect((await recipientOf({ ...LOCAL, base_url: undefined })).host).toBe('y.example');
    expect((await inEnv({ ANTHROPIC_BASE_URL: 'https://y.example' }, CLAUDE)).host).toBe('y.example');
  });

  it('with the login of `ant` the SDK takes the address of its file; what cannot be told has none', async () => {
    const own = { ...CLAUDE, apiKey: undefined };
    const file = path.join(home, 'configs', 'default.json');
    expect(await recipientOf(own)).toEqual({ provider: 'claude', model: 'm' });
    fs.mkdirSync(path.dirname(file), { mode: 0o700 });
    const signedIn = (text: string) => {
      fs.writeFileSync(file, text, { mode: 0o600 });
      return recipientOf(own);
    };
    expect((await signedIn('{"base_url":"https://eu.example"}')).host).toBe('eu.example');
    expect((await signedIn('{}')).host).toBe('api.anthropic.com');
    expect(await signedIn('not json')).toEqual({ provider: 'claude', model: 'm' });
    // The workspace goes in a header of that login.
    const inWorkspace = (id: string) => signedIn(JSON.stringify({ workspace_id: id, authentication: { type: 'user_oauth' } }));
    expect(sameRecipient(await inWorkspace('one'), await inWorkspace('one'))).toBe(true);
    expect(sameRecipient(await inWorkspace('one'), await inWorkspace('two'))).toBe(false);
  });

  it('a credential neither enters nor is what tells two apart; a header that chooses the server does', async () => {
    const headers = (h: Record<string, string>) => recipientOf({ ...LOCAL, headers: h });
    expect(sameRecipient(await headers({ 'x-api-key': 'one' }), await headers({ 'X-Api-Key': 'two' }))).toBe(true);
    expect(sameRecipient(await headers({ 'x-upstream': 'one' }), await headers({ 'x-upstream': 'two' }))).toBe(false);
    expect(sameRecipient(await recipientOf({ ...LOCAL, apiKey: 'one' }), await recipientOf({ ...LOCAL, apiKey: 'two' }))).toBe(true);
    expect(await recipientOf({ ...LOCAL, base_url: 'https://user:pass@x.example/v1' })).toEqual({ provider: 'local', model: 'm' });
    // Not the account's: it may choose the server, and its value is not kept.
    expect(await headers({ 'x-upstream-key': 'one' })).toEqual({ provider: 'local', model: 'm', host: 'x.example' });
  });

  it('what the process compares tells apart what is not kept, and shows none of it', async () => {
    const at = (base_url: string, headers?: Record<string, string>) => resolveRecipient({ ...LOCAL, base_url, headers });
    const pairs = [
      [await at('https://user:one@x.example/v1'), await at('https://user:two@x.example/v1')],
      [await at('https://user:one@x.example/v1'), await at('https://user:one@y.example/v1')],
      [await at('https://x.example/v1', { 'x-upstream-key': 'one' }), await at('https://x.example/v1', { 'x-upstream-key': 'two' })],
    ];
    for (const [a, b] of pairs) {
      expect(a.binding).toMatch(/^[0-9a-f]{64}$/);
      expect(a.binding).not.toBe(b.binding);
      expect(JSON.stringify([a, b])).not.toMatch(/"(user|one|two)|user:/);
    }
  });
});

describe('sameRecipient', () => {
  const same = async (over: Partial<Named>) => sameRecipient(await recipientOf(LOCAL), await recipientOf({ ...LOCAL, ...over }));

  it('the name, the model and the whole address', async () => {
    expect(await same({})).toBe(true);
    expect(await same({ base_url: 'https://X.example/v1/' })).toBe(true);
    for (const over of [{ name: 'other' }, { model: 'other' }, { base_url: 'https://y.example/v1' }, { base_url: 'http://x.example/v1' }, { base_url: 'https://x.example/v2' }, { base_url: 'https://x.example/v1?to=y' }, { base_url: 'https://x.example/v1//' }]) {
      expect(await same(over), JSON.stringify(over)).toBe(false);
    }
  });

  it('what is not known is not the same as anything, itself included', () => {
    const unknown = { provider: 'local', model: 'm' };
    expect(sameRecipient(unknown, unknown)).toBe(false);
    expect(sameRecipient(null, null)).toBe(false);
  });
});
