import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recipientOf, sameRecipient } from '../../../src/ai/providers/recipient.js';
import type { ProviderProfile } from '../../../src/ai/providers/types.js';

/** MNE-001-392: who receives what a session sends, told apart by its address and with no credential kept. */

type Named = ProviderProfile & { name: string; apiKey?: string };
const LOCAL: Named = { name: 'local', type: 'openai-compatible', model: 'm', base_url: 'https://x.example/v1' };
const CLAUDE: Named = { name: 'claude', type: 'anthropic', model: 'm', apiKey: 'fake' };

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'recipient-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe('recipientOf', () => {
  it('says the name, the model and the host, and a digest of the address in place of its text', () => {
    const r = recipientOf({ ...LOCAL, base_url: 'https://x.example/accounts/7731/v1' }, {});
    expect(r).toEqual({ provider: 'local', model: 'm', host: 'x.example', address: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(JSON.stringify(r)).not.toContain('7731');
  });

  it('a session goes where its client sends: the variable only when the profile names no address, and never `base_url` for anthropic', () => {
    expect(recipientOf(LOCAL, { OPENAI_BASE_URL: 'https://y.example' }).host).toBe('x.example');
    expect(recipientOf({ ...LOCAL, base_url: undefined }, { OPENAI_BASE_URL: 'https://y.example' }).host).toBe('y.example');
    expect(recipientOf({ ...LOCAL, base_url: undefined }, {}).host).toBe('api.openai.com');
    expect(recipientOf({ ...CLAUDE, base_url: 'https://x.example' }, {}).host).toBe('api.anthropic.com');
    expect(recipientOf(CLAUDE, { ANTHROPIC_BASE_URL: 'https://y.example' }).host).toBe('y.example');
  });

  it('with the login of `ant` the SDK takes the address of its file; what cannot be told has none', () => {
    const file = path.join(home, 'configs', 'default.json');
    fs.mkdirSync(path.dirname(file), { mode: 0o700 });
    const signedIn = (text: string) => {
      fs.writeFileSync(file, text, { mode: 0o600 });
      return recipientOf({ ...CLAUDE, apiKey: undefined }, { ANTHROPIC_CONFIG_DIR: home, HOME: home });
    };
    expect(signedIn('{"base_url":"https://eu.example"}').host).toBe('eu.example');
    expect(signedIn('{}').host).toBe('api.anthropic.com');
    expect(signedIn('not json')).toEqual({ provider: 'claude', model: 'm' });
    expect(recipientOf({ ...CLAUDE, apiKey: undefined }, { ANTHROPIC_CONFIG_DIR: path.join(home, 'none'), HOME: home })).toEqual({ provider: 'claude', model: 'm' });
  });

  it('a credential neither enters nor is what tells two apart; a header that chooses the server does', () => {
    const headers = (h: Record<string, string>) => recipientOf({ ...LOCAL, headers: h }, {});
    expect(sameRecipient(headers({ 'x-api-key': 'one' }), headers({ 'X-Api-Key': 'two' }))).toBe(true);
    expect(sameRecipient(headers({ 'x-upstream': 'one' }), headers({ 'x-upstream': 'two' }))).toBe(false);
    expect(sameRecipient(recipientOf({ ...LOCAL, apiKey: 'one' }, {}), recipientOf({ ...LOCAL, apiKey: 'two' }, {}))).toBe(true);
    expect(recipientOf({ ...LOCAL, base_url: 'https://user:pass@x.example/v1' }, {})).toEqual({ provider: 'local', model: 'm' });
  });
});

describe('sameRecipient', () => {
  const same = (over: Partial<Named>) => sameRecipient(recipientOf(LOCAL, {}), recipientOf({ ...LOCAL, ...over }, {}));

  it('the name, the model and the whole address', () => {
    expect(same({})).toBe(true);
    expect(same({ base_url: 'https://X.example/v1/' })).toBe(true);
    for (const over of [{ name: 'other' }, { model: 'other' }, { base_url: 'https://y.example/v1' }, { base_url: 'http://x.example/v1' }, { base_url: 'https://x.example/v2' }, { base_url: 'https://x.example/v1?to=y' }]) {
      expect(same(over), JSON.stringify(over)).toBe(false);
    }
  });

  it('what is not known is not the same as anything, itself included', () => {
    const unknown = { provider: 'local', model: 'm' };
    expect(sameRecipient(unknown, unknown)).toBe(false);
    expect(sameRecipient(null, null)).toBe(false);
  });
});
