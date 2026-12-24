import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '@anthropic-ai/sdk/core/credentials.js';
import {
  credentialState,
  isLoopbackUrl,
  KEY_URLS,
  providerReadiness,
} from '../../../src/ai/providers/credential-state.js';
import type { ProviderProfile } from '../../../src/ai/providers/types.js';
import { approveProjectProfile } from '../../../src/ai/providers/config.js';
import { writeApprovedEnv } from '../../helpers/folder-env.js';

// MNE-001-443: one answer to «is this provider ready?». Every value here is
// invented; no helper is ever run, so a helper that would leave a marker file
// proves it by the file's absence.

let cwd: string;
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cred-home-'));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cred-cwd-'));
});
afterEach(() => {
  fs.rmSync(cwd, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

const remote = (over: Partial<ProviderProfile> = {}): ProviderProfile => ({
  type: 'openai-compatible',
  model: 'm',
  base_url: 'https://llm.example.test/v1',
  api_key_env: 'FAKE_PROVIDER_KEY',
  ...over,
});

describe('credentialState — the five answers', () => {
  it('the variable is set', () => {
    const s = credentialState(remote(), { cwd, home, env: { FAKE_PROVIDER_KEY: 'fake-value-1' } });
    expect(s.source).toEqual({ kind: 'env', variable: 'FAKE_PROVIDER_KEY' });
    expect(s.ready).toBe(true);
    expect(s.label).toBe('FAKE_PROVIDER_KEY set');
    expect(s.label).not.toContain('fake-value-1');
  });

  it('an empty variable counts as unset, as resolveProfile reads it', () => {
    const s = credentialState(remote(), { cwd, home, env: { FAKE_PROVIDER_KEY: '' } });
    expect(s.source.kind).toBe('missing');
    expect(s.ready).toBe(false);
  });

  it('missing: names the variable and where to get it', () => {
    const s = credentialState(remote({ api_key_env: 'OPENAI_API_KEY' }), { cwd, home, env: {} });
    expect(s.source).toEqual({ kind: 'missing', variable: 'OPENAI_API_KEY', where: KEY_URLS.OPENAI_API_KEY });
    expect(s.label).toBe(`OPENAI_API_KEY missing (get it at ${KEY_URLS.OPENAI_API_KEY})`);
  });

  it('missing with an unknown variable: no link is invented', () => {
    const s = credentialState(remote(), { cwd, home, env: {} });
    expect(s.label).toBe('FAKE_PROVIDER_KEY missing');
  });

  it('an api_key_cmd in the user file: named with its file, never run, its command never printed', () => {
    const marker = path.join(cwd, 'helper-ran');
    const cmd = `touch ${marker} && echo fake-token-from-helper`;
    const userFile = path.join(home, '.mnemosine', 'config.json');
    const s = credentialState(remote({ api_key_cmd: cmd }), { cwd, home, env: {}, source: userFile });
    expect(s.source).toEqual({ kind: 'helper', file: userFile, shared: false });
    expect(s.ready).toBe(true);
    expect(s.label).toBe('api_key_cmd in ~/.mnemosine/config.json');
    expect(s.label).not.toContain('touch');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('an api_key_cmd in a project file is unapproved until its person approves it (MNE-001-452)', () => {
    const project = path.join(cwd, 'mnemosine.config.json');
    const s = credentialState(remote({ api_key_cmd: 'echo x' }), { cwd, home, env: {}, source: project });
    expect(s.source).toEqual({ kind: 'unapproved', file: project, never: false });
    expect(s.ready).toBe(false);
  });

  it('an approved api_key_cmd in a project file is flagged as shared', () => {
    const project = path.join(cwd, 'mnemosine.config.json');
    fs.writeFileSync(project, JSON.stringify({ providers: { p: remote({ api_key_cmd: 'echo x' }) } }));
    approveProjectProfile('p', cwd, home);
    const s = credentialState(remote({ api_key_cmd: 'echo x' }), { cwd, home, env: {}, source: project });
    expect(s.source).toEqual({ kind: 'helper', file: project, shared: true });
    expect(s.label).toMatch(/^api_key_cmd in .*mnemosine\.config\.json, a project file shared by everyone who runs mnemosine in that folder$/);
  });

  it('the variable wins over the helper, as resolveProfile does', () => {
    const s = credentialState(remote({ api_key_cmd: 'echo x' }), {
      cwd, home, env: { FAKE_PROVIDER_KEY: 'fake-value-2' }, source: path.join(home, '.mnemosine', 'config.json'),
    });
    expect(s.source.kind).toBe('env');
  });

  it('a helper with no variable named still counts', () => {
    const s = credentialState(remote({ api_key_env: undefined, api_key_cmd: 'echo x' }), {
      cwd, home, env: {}, source: path.join(home, '.mnemosine', 'config.json'),
    });
    expect(s.source.kind).toBe('helper');
  });

  it('none needed: «local» only for a loopback base_url', () => {
    for (const url of ['http://localhost:11434/v1', 'http://127.0.0.1:8642/v1', 'http://[::1]:9/v1', 'http://127.1.2.3/v1']) {
      const s = credentialState(remote({ base_url: url, api_key_env: undefined }), { cwd, home, env: {} });
      expect(s.source, url).toEqual({ kind: 'none', local: true });
      expect(s.label).toBe('local, no credential');
      expect(s.ready).toBe(true);
    }
  });

  it('a remote endpoint with no key says it has no credential, not that it is local', () => {
    // A self-hosted NIM on another host, say.
    const s = credentialState(remote({ base_url: 'http://x/v1', api_key_env: undefined }), { cwd, home, env: {} });
    expect(s.source).toEqual({ kind: 'none', local: false });
    expect(s.label).toBe('no credential configured');
    expect(s.label).not.toMatch(/local/);
  });

  it('a profile with no base_url is not local (the SDK default is a remote host)', () => {
    const s = credentialState(remote({ base_url: undefined, api_key_env: undefined }), { cwd, home, env: {} });
    expect(s.source).toEqual({ kind: 'none', local: false });
  });
});

describe('credentialState — an installation secret is not a provider credential (MNE-001-445)', () => {
  it('names the variable, is not ready, and wins over a value and a helper', () => {
    const s = credentialState(remote({ api_key_env: 'ENCRYPTION_KEY', api_key_cmd: 'echo fake-helper' }), {
      cwd, home, env: { ENCRYPTION_KEY: 'fake-installation-secret' },
    });
    expect(s.source).toEqual({ kind: 'refused', variable: 'ENCRYPTION_KEY' });
    expect(s.ready).toBe(false);
    expect(s.label).toBe('ENCRYPTION_KEY is not a provider credential');
    expect(JSON.stringify(s)).not.toMatch(/fake-installation-secret|fake-helper/);
  });

  it('even when ./.env defines it, nothing more is said about it', () => {
    writeApprovedEnv(cwd, 'DATABASE_URL=postgres://fake\n', home);
    const s = credentialState(remote({ api_key_env: 'DATABASE_URL' }), { cwd, home, env: {} });
    expect(s.label).toBe('DATABASE_URL is not a provider credential');
    expect(s.folderEnv).toBeNull();
  });
});

describe('credentialState — the folder\'s ./.env', () => {
  it('warns when ./.env defines the variable: that key serves everyone who runs mnemosine there', () => {
    writeApprovedEnv(cwd, 'OTHER=1\nFAKE_PROVIDER_KEY=fake-folder-key\n', home);
    const s = credentialState(remote(), { cwd, home, env: { FAKE_PROVIDER_KEY: 'fake-folder-key' } });
    expect(s.folderEnv).toBe('key');
    expect(s.label).toBe(
      `FAKE_PROVIDER_KEY set; ${path.join(cwd, '.env')} defines it, so that key serves everyone who runs mnemosine in that folder`
    );
    expect(s.label).not.toContain('fake-folder-key');
  });

  it('an empty definition in ./.env is named: it hides ~/.mnemosine/.env', () => {
    writeApprovedEnv(cwd, 'FAKE_PROVIDER_KEY=\n', home);
    const s = credentialState(remote(), { cwd, home, env: { FAKE_PROVIDER_KEY: '' } });
    expect(s.source.kind).toBe('missing');
    expect(s.folderEnv).toBe('empty');
    expect(s.label).toBe(
      `FAKE_PROVIDER_KEY missing; the empty FAKE_PROVIDER_KEY= in ${path.join(cwd, '.env')} hides ~/.mnemosine/.env`
    );
  });

  it('no ./.env, or one without the variable: nothing to say', () => {
    expect(credentialState(remote(), { cwd, home, env: {} }).folderEnv).toBeNull();
    writeApprovedEnv(cwd, 'OTHER=1\n', home);
    expect(credentialState(remote(), { cwd, home, env: {} }).folderEnv).toBeNull();
  });

  it('one that is not taken: nothing to say, because it gives nothing', () => {
    fs.writeFileSync(path.join(cwd, '.env'), 'FAKE_PROVIDER_KEY=\n');
    expect(credentialState(remote(), { cwd, home, env: {} }).folderEnv).toBeNull();
  });
});

describe('providerReadiness — every profile of the config that wins', () => {
  it('reads the project file and names it for a helper', () => {
    const project = path.join(cwd, 'mnemosine.config.json');
    fs.writeFileSync(project, JSON.stringify({
      default_provider: 'vault',
      providers: { vault: { type: 'openai-compatible', model: 'm', base_url: 'https://v.example.test/v1', api_key_cmd: 'echo x' } },
    }));
    const r = providerReadiness({ cwd, home, env: {} });
    expect(r.defaultName).toBe('vault');
    expect(r.source).toBe(project);
    expect(r.states.vault.source).toEqual({ kind: 'unapproved', file: project, never: false });
    // The built-ins are there too, with their own answer.
    expect(r.states.ollama.source).toEqual({ kind: 'none', local: true });
    expect(r.states.openai.source.kind).toBe('missing');
  });
});

// MNE-001-444: the sources the installed @anthropic-ai/sdk reads when the
// profile's own variable and helper give nothing, in its order (the block's
// first case holds the mirror to the installed version). Every case runs over
// a temporary HOME: the config root is built there, and the SDK's own
// variables are passed in `env`, never read from this machine.
describe('credentialState — the Anthropic SDK\'s own sources', () => {
  const anthropic = (over: Partial<ProviderProfile> = {}): ProviderProfile => ({
    type: 'anthropic',
    model: 'm',
    api_key_env: 'ANTHROPIC_API_KEY',
    ...over,
  });
  const configDir = () => path.join(home, '.config', 'anthropic');
  const signIn = (root: string, profile = 'default') => {
    fs.mkdirSync(path.join(root, 'configs'), { recursive: true });
    // Owner-only, as `ant auth login` leaves it, whatever the umask of whoever runs the suite.
    fs.writeFileSync(path.join(root, 'configs', `${profile}.json`), '{"authentication":{"type":"user_oauth"}}', { mode: 0o600 });
  };
  const federation = { ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_fake', ANTHROPIC_ORGANIZATION_ID: 'org-fake' };

  // MNE-001-734: the mirror is of ONE version of the SDK, the installed one. A
  // bump turns this case red until someone re-reads the SDK files that
  // credential-state.ts cites against the new version, moves the mirror if a
  // source changed, and then moves the version in every place that states it.
  it('mirrors the installed @anthropic-ai/sdk, and every place that states the mirrored version says that one', () => {
    const root = path.join(__dirname, '../../..');
    const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf-8');
    const installed = (JSON.parse(read('node_modules/@anthropic-ai/sdk/package.json')) as { version: string }).version;
    const places: Array<[file: string, statement: RegExp]> = [
      ['src/ai/providers/credential-state.ts', /MIRRORS @anthropic-ai\/sdk (\d+\.\d+\.\d+)/g],
      ['src/ai/providers/failover.ts', /@anthropic-ai\/sdk\/client\.js:\d+ in (\d+\.\d+\.\d+)/g],
      ['.env.example', /@anthropic-ai\/sdk (\d+\.\d+\.\d+)/g],
      ['docs/RUNBOOK.md', /`@anthropic-ai\/sdk` (\d+\.\d+\.\d+)/g],
      ['docs/wiki/Proveedores-de-modelo.md', /`@anthropic-ai\/sdk` (\d+\.\d+\.\d+)/g],
    ];
    const stated = Object.fromEntries(
      places.map(([file, statement]) => [file, [...read(file).matchAll(statement)].map((m) => m[1])])
    );
    expect(stated).toEqual(Object.fromEntries(places.map(([file]) => [file, [installed]])));
  });

  it('nothing at all: missing, with the profile variable and the page Anthropic names', () => {
    const s = credentialState(anthropic(), { cwd, home, env: { HOME: home } });
    expect(s.source).toEqual({ kind: 'missing', variable: 'ANTHROPIC_API_KEY', where: 'https://platform.claude.com/settings/keys' });
    expect(s.ready).toBe(false);
  });

  it('ANTHROPIC_API_KEY counts for a profile whose api_key_env names another variable', () => {
    const s = credentialState(anthropic({ api_key_env: 'MY_CLAUDE_KEY' }), {
      cwd, home, env: { HOME: home, ANTHROPIC_API_KEY: 'fake-sdk-key' },
    });
    expect(s.source).toEqual({ kind: 'anthropic', sdk: { via: 'api_key' } });
    expect(s.ready).toBe(true);
    expect(s.label).toBe('ANTHROPIC_API_KEY set, which the Anthropic SDK reads');
    expect(JSON.stringify(s)).not.toContain('fake-sdk-key');
  });

  it('without that variable, the profile variable is what is missing, with Anthropic\'s link', () => {
    const s = credentialState(anthropic({ api_key_env: 'MY_CLAUDE_KEY' }), { cwd, home, env: { HOME: home } });
    expect(s.source).toEqual({ kind: 'missing', variable: 'MY_CLAUDE_KEY', where: KEY_URLS.ANTHROPIC_API_KEY });
  });

  it('an anthropic profile with no api_key_env reads ANTHROPIC_API_KEY, as the SDK does', () => {
    const s = credentialState(anthropic({ api_key_env: undefined }), { cwd, home, env: { HOME: home, ANTHROPIC_API_KEY: 'fake' } });
    expect(s.source).toEqual({ kind: 'env', variable: 'ANTHROPIC_API_KEY' });
    const none = credentialState(anthropic({ api_key_env: undefined }), { cwd, home, env: { HOME: home } });
    expect(none.source.kind).toBe('missing');
  });

  it('ANTHROPIC_AUTH_TOKEN', () => {
    const s = credentialState(anthropic(), { cwd, home, env: { HOME: home, ANTHROPIC_AUTH_TOKEN: 'fake-bearer' } });
    expect(s.source).toEqual({ kind: 'anthropic', sdk: { via: 'auth_token' } });
    expect(s.label).toBe('ANTHROPIC_AUTH_TOKEN set, a bearer token the Anthropic SDK sends');
    expect(s.label).not.toContain('fake-bearer');
  });

  it('an x-api-key or Authorization line in ANTHROPIC_CUSTOM_HEADERS, by presence, never printed', () => {
    const xKey = credentialState(anthropic(), {
      cwd, home, env: { HOME: home, ANTHROPIC_CUSTOM_HEADERS: 'X-Trace: 1\nX-Api-Key: fake-header-key' },
    });
    expect(xKey.source).toEqual({ kind: 'anthropic', sdk: { via: 'custom_header', header: 'x-api-key' } });
    expect(xKey.label).toBe('an x-api-key line in ANTHROPIC_CUSTOM_HEADERS');
    const bearer = credentialState(anthropic(), {
      cwd, home, env: { HOME: home, ANTHROPIC_CUSTOM_HEADERS: 'authorization: Bearer fake-header-token' },
    });
    expect(bearer.source).toEqual({ kind: 'anthropic', sdk: { via: 'custom_header', header: 'Authorization' } });
    expect(JSON.stringify([xKey, bearer])).not.toMatch(/fake-header/);
  });

  it('a custom header that is not an auth header, or one with no value, does not count', () => {
    for (const lines of ['X-Trace: 1', 'x-api-key:', 'x-api-key fake-no-colon', '   ']) {
      const s = credentialState(anthropic(), { cwd, home, env: { HOME: home, ANTHROPIC_CUSTOM_HEADERS: lines } });
      expect(s.source.kind, lines).toBe('missing');
    }
  });

  it('a signed-in profile under ~/.config/anthropic; credentials/<profile>.json is never opened', () => {
    signIn(configDir());
    // A directory where the credentials file would be: opening it would throw.
    fs.mkdirSync(path.join(configDir(), 'credentials', 'default.json'), { recursive: true });
    const open = vi.spyOn(fs, 'openSync');
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      const s = credentialState(anthropic(), { cwd, home, env: { HOME: home } });
      expect(s.source).toEqual({
        kind: 'anthropic',
        sdk: { via: 'profile', profile: 'default', file: path.join(configDir(), 'configs', 'default.json') },
      });
      expect(s.ready).toBe(true);
      expect(s.label).toBe('signed in: Anthropic profile default in ~/.config/anthropic/configs/default.json');
      const touched = [...open.mock.calls, ...read.mock.calls].map((c) => String(c[0]));
      expect(touched.filter((f) => f.includes(`${path.sep}credentials${path.sep}`))).toEqual([]);
      expect(touched.filter((f) => f.includes(`${path.sep}configs${path.sep}`))).toEqual([]);
    } finally {
      open.mockRestore();
      read.mockRestore();
    }
  });

  it('the config root is ANTHROPIC_CONFIG_DIR first, then $XDG_CONFIG_HOME/anthropic', () => {
    const custom = path.join(home, 'elsewhere');
    signIn(custom);
    const viaDir = credentialState(anthropic(), { cwd, home, env: { HOME: home, ANTHROPIC_CONFIG_DIR: custom } });
    expect(viaDir.source).toMatchObject({ sdk: { via: 'profile', file: path.join(custom, 'configs', 'default.json') } });

    const xdg = path.join(home, 'xdg');
    signIn(path.join(xdg, 'anthropic'));
    const viaXdg = credentialState(anthropic(), { cwd, home, env: { HOME: home, XDG_CONFIG_HOME: xdg } });
    expect(viaXdg.source).toMatchObject({ sdk: { via: 'profile', file: path.join(xdg, 'anthropic', 'configs', 'default.json') } });

    // With XDG_CONFIG_HOME set, ~/.config/anthropic is not looked at.
    signIn(configDir(), 'other');
    const notHome = credentialState(anthropic(), {
      cwd, home, env: { HOME: home, XDG_CONFIG_HOME: path.join(home, 'empty-xdg'), ANTHROPIC_PROFILE: 'other' },
    });
    expect(notHome.source.kind).toBe('missing');
  });

  it('the profile comes from ANTHROPIC_PROFILE, else from active_config, else default', () => {
    signIn(configDir(), 'work');
    const fromEnv = credentialState(anthropic(), { cwd, home, env: { HOME: home, ANTHROPIC_PROFILE: 'work' } });
    expect(fromEnv.source).toMatchObject({ sdk: { via: 'profile', profile: 'work' } });

    fs.writeFileSync(path.join(configDir(), 'active_config'), 'work\n', { mode: 0o600 });
    const fromFile = credentialState(anthropic(), { cwd, home, env: { HOME: home } });
    expect(fromFile.source).toMatchObject({ sdk: { via: 'profile', profile: 'work' } });

    // ANTHROPIC_PROFILE wins over active_config, and a profile with no file is no source.
    const ghost = credentialState(anthropic(), { cwd, home, env: { HOME: home, ANTHROPIC_PROFILE: 'ghost' } });
    expect(ghost.source.kind).toBe('missing');
  });

  // The names and files of a signed-in profile, answered by this module and by
  // the installed SDK's own loadConfig over the same temporary HOME: the two
  // must agree, so a case here cannot drift from the SDK unseen.
  describe('a signed-in profile, side by side with the installed SDK', () => {
    const state = (over: NodeJS.ProcessEnv = {}, platform?: NodeJS.Platform) =>
      credentialState(anthropic(), { cwd, home, platform, env: { HOME: home, ...over } });
    /** The SDK's answer: `signed in` for a config it loaded, `none`, or the error it threw. */
    const sdkAnswer = async (over: Record<string, string> = {}): Promise<string> => {
      for (const name of Object.keys(process.env)) if (name.startsWith('ANTHROPIC_')) vi.stubEnv(name, '');
      vi.stubEnv('XDG_CONFIG_HOME', '');
      vi.stubEnv('HOME', home);
      for (const [name, value] of Object.entries(over)) vi.stubEnv(name, value);
      try {
        return (await loadConfig()) ? 'signed in' : 'none';
      } catch (err) {
        return `${(err as Error).name}: ${(err as Error).message}`;
      }
    };
    const profileFile = (profile = 'default') => path.join(configDir(), 'configs', `${profile}.json`);
    const activeConfig = () => path.join(configDir(), 'active_config');

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it('a name with any character a file name may hold is a profile; a path or a hidden character is not', async () => {
      for (const name of ['work', 'bad name', 'año', 'a:b', 'con', '..']) {
        signIn(configDir(), name);
        expect(state({ ANTHROPIC_PROFILE: name }).source, name).toMatchObject({ sdk: { via: 'profile', profile: name } });
        expect(await sdkAnswer({ ANTHROPIC_PROFILE: name }), name).toBe('signed in');
      }
      // Each of these would find a file if the name were taken as it comes.
      fs.mkdirSync(path.join(configDir(), 'configs', 'a'));
      fs.writeFileSync(profileFile('a/b'), '{"authentication":{"type":"user_oauth"}}');
      for (const name of ['a/b', 'a\u202eb', 'a\u0007b', 'a\u2028b']) {
        if (!name.includes('/')) signIn(configDir(), name);
        expect(state({ ANTHROPIC_PROFILE: name }).source.kind, JSON.stringify(name)).toBe('missing');
        expect(await sdkAnswer({ ANTHROPIC_PROFILE: name }), JSON.stringify(name)).toMatch(/not a path this module accepts/);
      }
    });

    it('on Windows a name that means a device, a short name or a path is refused too', () => {
      const root = path.join(home, 'Anthropic');
      const kind = (name: string) => state({ APPDATA: home, ANTHROPIC_PROFILE: name }, 'win32').source.kind;
      for (const name of ['work', 'bad name', 'console']) {
        signIn(root, name);
        expect(kind(name), name).toBe('anthropic');
      }
      for (const name of ['con', 'NUL', 'com1.x', 'a:b', 'LONGNA~1', 'a\\b']) {
        signIn(root, name);
        expect(kind(name), name).toBe('missing');
      }
    });

    it('a profile file that others can change is no source, and one they can only read is', async () => {
      signIn(configDir());
      for (const mode of [0o600, 0o644, 0o444, 0o755]) {
        fs.chmodSync(profileFile(), mode);
        expect(state().source, mode.toString(8)).toMatchObject({ sdk: { via: 'profile', profile: 'default' } });
        expect(await sdkAnswer(), mode.toString(8)).toBe('signed in');
      }
      for (const mode of [0o620, 0o602, 0o664, 0o666]) {
        fs.chmodSync(profileFile(), mode);
        const s = state();
        expect(s.source.kind, mode.toString(8)).toBe('missing');
        expect(s.ready).toBe(false);
        expect(await sdkAnswer(), mode.toString(8)).toMatch(
          /^CredentialsError: failed to read config file: owner or permissions are too open/
        );
      }
    });

    it('an active_config that others can change is no source, even with a sound profile file', async () => {
      signIn(configDir());
      fs.writeFileSync(activeConfig(), 'default\n');
      fs.chmodSync(activeConfig(), 0o644);
      expect(state().source.kind).toBe('anthropic');
      expect(await sdkAnswer()).toBe('signed in');

      fs.chmodSync(activeConfig(), 0o666);
      expect(state().source.kind).toBe('missing');
      expect(await sdkAnswer()).toMatch(/^CredentialsError: .*too open/);
      // ANTHROPIC_PROFILE names the profile, so active_config is not read.
      expect(state({ ANTHROPIC_PROFILE: 'default' }).source.kind).toBe('anthropic');
      expect(await sdkAnswer({ ANTHROPIC_PROFILE: 'default' })).toBe('signed in');
    });

    it('a link counts by the file it leads to', async () => {
      const target = path.join(home, 'mounted.json');
      fs.writeFileSync(target, '{"authentication":{"type":"user_oauth"}}');
      fs.mkdirSync(path.join(configDir(), 'configs'), { recursive: true });
      fs.symlinkSync(target, profileFile());
      fs.chmodSync(target, 0o600);
      expect(state().source.kind).toBe('anthropic');
      expect(await sdkAnswer()).toBe('signed in');
      fs.chmodSync(target, 0o666);
      expect(state().source.kind).toBe('missing');
      expect(await sdkAnswer()).toMatch(/too open/);
    });

    it('a directory or a file over the size cap in its place is no source', async () => {
      signIn(configDir());
      fs.truncateSync(profileFile(), 1024 * 1024 + 1);
      expect(state().source.kind).toBe('missing');
      expect(await sdkAnswer()).toMatch(/larger than the limit/);
      fs.rmSync(profileFile());
      fs.mkdirSync(profileFile());
      expect(state().source.kind).toBe('missing');
      expect(await sdkAnswer()).toMatch(/not a regular file/);
    });

    it("another user's file is no source unless this process is root", async () => {
      signIn(configDir());
      // As root the file is root's, which everyone trusts: give it to someone else.
      if (process.geteuid?.() === 0) fs.chownSync(profileFile(), 12345, 12345);
      const euid = vi.spyOn(process as Required<Pick<NodeJS.Process, 'geteuid'>>, 'geteuid');
      euid.mockReturnValue(54321);
      expect(state().source.kind).toBe('missing');
      expect(await sdkAnswer()).toMatch(/It belongs to uid \d+/);
      euid.mockReturnValue(0);
      expect(state().source.kind).toBe('anthropic');
      expect(await sdkAnswer()).toBe('signed in');
    });

    it("a file of root's is trusted, and one this user cannot read is no source", () => {
      signIn(configDir());
      const own = fs.statSync(profileFile());
      vi.spyOn(process as Required<Pick<NodeJS.Process, 'geteuid'>>, 'geteuid').mockReturnValue(54321);
      vi.spyOn(fs, 'statSync').mockReturnValue(Object.assign(own, { uid: 0 }));
      expect(state({ ANTHROPIC_PROFILE: 'default' }).source.kind).toBe('anthropic');
      vi.spyOn(fs, 'accessSync').mockImplementation(() => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      });
      expect(state({ ANTHROPIC_PROFILE: 'default' }).source.kind).toBe('missing');
    });

    it('on Windows neither the owner nor the mode counts, as in the SDK', () => {
      const root = path.join(home, 'Anthropic');
      signIn(root);
      fs.chmodSync(path.join(root, 'configs', 'default.json'), 0o666);
      expect(state({ APPDATA: home }, 'win32').source.kind).toBe('anthropic');
    });
  });

  it('a Windows root: APPDATA/Anthropic, else USERPROFILE/AppData/Roaming/Anthropic, and never HOME', () => {
    const appData = path.join(home, 'AppData-Roaming');
    signIn(path.join(appData, 'Anthropic'));
    const viaAppData = credentialState(anthropic(), { cwd, home, platform: 'win32', env: { APPDATA: appData } });
    expect(viaAppData.source).toMatchObject({ sdk: { via: 'profile', file: path.join(appData, 'Anthropic', 'configs', 'default.json') } });

    signIn(path.join(home, 'AppData', 'Roaming', 'Anthropic'));
    const viaProfile = credentialState(anthropic(), { cwd, home, platform: 'win32', env: { USERPROFILE: home } });
    expect(viaProfile.source).toMatchObject({ sdk: { via: 'profile' } });

    signIn(configDir());
    const noRoot = credentialState(anthropic(), { cwd, home, platform: 'win32', env: { HOME: home } });
    expect(noRoot.source.kind).toBe('missing');
  });

  it('federation: its three inputs with a config root', () => {
    for (const token of [{ ANTHROPIC_IDENTITY_TOKEN: 'fake-jwt' }, { ANTHROPIC_IDENTITY_TOKEN_FILE: path.join(home, 'token') }]) {
      const s = credentialState(anthropic(), { cwd, home, env: { HOME: home, ...federation, ...token } });
      expect(s.source).toEqual({ kind: 'anthropic', sdk: { via: 'federation' } });
      expect(s.label).toBe(
        'workload identity federation (ANTHROPIC_FEDERATION_RULE_ID, ANTHROPIC_ORGANIZATION_ID and an identity token)'
      );
      expect(s.label).not.toContain('fake-jwt');
    }
  });

  it('federation with only the rule id, with two of its three inputs, or with no config root, is missing', () => {
    const cases: NodeJS.ProcessEnv[] = [
      { HOME: home, ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_fake' },
      { HOME: home, ...federation },
      { HOME: home, ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_fake', ANTHROPIC_IDENTITY_TOKEN: 'fake-jwt' },
      // The three, but neither XDG_CONFIG_HOME nor HOME: the SDK resolves no config at all.
      { ...federation, ANTHROPIC_IDENTITY_TOKEN: 'fake-jwt' },
    ];
    for (const env of cases) {
      const s = credentialState(anthropic(), { cwd, home, env });
      expect(s.source.kind, JSON.stringify(Object.keys(env))).toBe('missing');
    }
  });

  it('the SDK order: the profile variable, then its helper, then the SDK\'s own sources', () => {
    signIn(configDir());
    const all = { HOME: home, ANTHROPIC_AUTH_TOKEN: 'fake', ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: fake' };
    expect(credentialState(anthropic(), { cwd, home, env: { ...all, ANTHROPIC_API_KEY: 'fake' } }).source.kind).toBe('env');
    expect(credentialState(anthropic({ api_key_cmd: 'echo x' }), { cwd, home, env: all }).source.kind).toBe('helper');
    expect(credentialState(anthropic(), { cwd, home, env: all }).source).toMatchObject({ sdk: { via: 'auth_token' } });
    const { ANTHROPIC_AUTH_TOKEN: _t, ...noToken } = all;
    expect(credentialState(anthropic(), { cwd, home, env: noToken }).source).toMatchObject({ sdk: { via: 'custom_header' } });
    // SDK 1.x (core/credentials.js:96-125): federation from the environment comes
    // before the active profile, unless ANTHROPIC_PROFILE names one.
    expect(credentialState(anthropic(), { cwd, home, env: { HOME: home, ...federation, ANTHROPIC_IDENTITY_TOKEN: 'fake' } }).source)
      .toMatchObject({ sdk: { via: 'federation' } });
    expect(
      credentialState(anthropic(), {
        cwd, home, env: { HOME: home, ...federation, ANTHROPIC_IDENTITY_TOKEN: 'fake', ANTHROPIC_PROFILE: 'default' },
      }).source
    ).toMatchObject({ sdk: { via: 'profile', profile: 'default' } });
  });

  it('ANTHROPIC_PROFILE naming a profile with no file is no source, even with federation set (the SDK throws)', () => {
    const s = credentialState(anthropic(), {
      cwd, home, env: { HOME: home, ...federation, ANTHROPIC_IDENTITY_TOKEN: 'fake', ANTHROPIC_PROFILE: 'ghost' },
    });
    expect(s.source.kind).toBe('missing');
  });

  it('an empty or blank SDK variable counts as unset, as the SDK reads it', () => {
    const s = credentialState(anthropic({ api_key_env: 'MY_CLAUDE_KEY' }), {
      cwd, home, env: { HOME: home, ANTHROPIC_API_KEY: '  ', ANTHROPIC_AUTH_TOKEN: '' },
    });
    expect(s.source.kind).toBe('missing');
  });

  it('an openai-compatible profile never reads the Anthropic sources', () => {
    signIn(configDir());
    const s = credentialState(remote(), { cwd, home, env: { HOME: home, ANTHROPIC_AUTH_TOKEN: 'fake' } });
    expect(s.source.kind).toBe('missing');
  });
});

describe('isLoopbackUrl', () => {
  it('only loopback hosts', () => {
    expect(isLoopbackUrl('http://localhost:1/v1')).toBe(true);
    expect(isLoopbackUrl('http://LOCALHOST/v1')).toBe(true);
    expect(isLoopbackUrl('http://localhost.example.test/v1')).toBe(false);
    expect(isLoopbackUrl('http://10.0.0.5/v1')).toBe(false);
    expect(isLoopbackUrl('https://api.openai.com/v1')).toBe(false);
    expect(isLoopbackUrl('not a url')).toBe(false);
    expect(isLoopbackUrl(undefined)).toBe(false);
  });
});
