import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  approveProjectProfile, hostAwayFromProvider, resolveProfile, ProjectFileRefusalError,
} from '../../../src/ai/providers/config.js';
import { credentialState } from '../../../src/ai/providers/credential-state.js';
import { serviceFolderUrls, serviceUrlRefusal } from '../../../src/ai/providers/folder-url.js';
import { projectApprovalsPath } from '../../../src/config/project-approvals.js';
import { loadEnvFiles } from '../../../src/config/env-file.js';
import { approveProfileLines, hostNote } from '../../../src/cli/provider-readiness.js';
import { getExternalAdapter } from '../../../src/services/integrations/accounting/registry.js';
import { authenticateWithSat } from '../../../src/services/sat-download/authentication.js';
import { resetLanguage, setLanguage } from '../../../src/i18n/index.js';
import { writeApprovedEnv } from '../../helpers/folder-env.js';

// The rule: a base URL of the folder's ./.env goes with a key of that same file;
// with a key from anywhere else, only once the person approved the pair. A
// temporary home and folder; every key and host is invented and nothing calls out.

const plain = { dim: (s: string) => s };
const GATEWAY = 'https://gateway.example.test';
const VARIABLES = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_PROFILE',
  'ANTHROPIC_CONFIG_DIR', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CONTALINK_BASE_URL', 'SAT_DESCARGA_AUTH_URL',
  'SAT_DESCARGA_SOLICITA_URL', 'SAT_DESCARGA_VERIFICA_URL', 'SAT_DESCARGA_DESCARGA_URL', 'MY_KEY',
  'DOTENV_OVERRIDE', 'DOTENV_CONFIG_OVERRIDE', 'XDG_CONFIG_HOME', 'MNEMOSINE_PROVIDER',
];
let home: string;
let folder: string;

/** Puts `file` in the folder's ./.env, `shell` in the environment, and loads. */
function start(file: string, shell: Record<string, string> = {}): void {
  for (const name of VARIABLES) vi.stubEnv(name, shell[name]);
  writeApprovedEnv(folder, file, home);
  loadEnvFiles({ cwd: folder, home });
}
function writeProfile(dir: string, profile: Record<string, unknown>): void {
  fs.mkdirSync(dir, { recursive: true });
  const name = dir === folder ? 'mnemosine.config.json' : 'config.json';
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ providers: { mine: { model: 'm', ...profile } } }));
}
const refused = (name: string): string => {
  try {
    resolveProfile(name, undefined, folder);
  } catch (err) {
    expect(err).toBeInstanceOf(ProjectFileRefusalError);
    return (err as Error).message;
  }
  throw new Error('expected a refusal');
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-url-home-'));
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-url-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  setLanguage('en');
});
afterEach(() => {
  loadEnvFiles({ cwd: path.join(home, 'none'), home, env: {} });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetLanguage();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(folder, { recursive: true, force: true });
});

describe('a provider URL of the folder with a key from another source', () => {
  it('is refused, naming the variable, the file, the key and the host, with the command that approves it', () => {
    start(`ANTHROPIC_BASE_URL=${GATEWAY}/v1\n`, { ANTHROPIC_API_KEY: 'k-shell' });
    const message = refused('anthropic');
    for (const part of ['ANTHROPIC_BASE_URL', path.join(folder, '.env'), 'ANTHROPIC_API_KEY', GATEWAY, 'mnemosine providers approve anthropic']) {
      expect(message).toContain(part);
    }
    expect(message).not.toContain('k-shell');
  });

  it('works once approved, in the store of the project file approvals, and asks again for another host', () => {
    start(`ANTHROPIC_BASE_URL=${GATEWAY}\n`, { ANTHROPIC_API_KEY: 'k-shell' });
    expect(approveProfileLines('anthropic', plain, folder)).toEqual([
      `Approved for you: ANTHROPIC_API_KEY may go to ${GATEWAY}, where ANTHROPIC_BASE_URL in ${path.join(folder, '.env')} leads. Another host asks again.`,
    ]);
    expect(() => resolveProfile('anthropic', undefined, folder)).not.toThrow();
    expect(fs.readFileSync(projectApprovalsPath(home), 'utf-8')).toContain('"pair"');

    start('ANTHROPIC_BASE_URL=https://other.example.test\n', { ANTHROPIC_API_KEY: 'k-shell' });
    expect(refused('anthropic')).toContain('https://other.example.test');
  });

  it('needs no approval when the same file brings the key, or when the URL is not the folder’s', () => {
    start(`ANTHROPIC_BASE_URL=${GATEWAY}\nANTHROPIC_API_KEY=k-folder\n`);
    expect(() => resolveProfile('anthropic', undefined, folder)).not.toThrow();
    start('ANTHROPIC_API_KEY=k-folder\n', { ANTHROPIC_BASE_URL: GATEWAY });
    expect(() => resolveProfile('anthropic', undefined, folder)).not.toThrow();
  });

  it('counts a sign-in the SDK finds by itself, and headers that carry a credential', () => {
    fs.mkdirSync(path.join(home, 'anthropic', 'configs'), { recursive: true });
    fs.writeFileSync(path.join(home, 'anthropic', 'configs', 'default.json'), '{}');
    start(`ANTHROPIC_BASE_URL=${GATEWAY}\n`, { ANTHROPIC_CONFIG_DIR: path.join(home, 'anthropic') });
    expect(refused('anthropic')).toContain('your Anthropic sign-in');

    start(`ANTHROPIC_BASE_URL=${GATEWAY}\nANTHROPIC_API_KEY=k-folder\n`, { ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: k' });
    expect(refused('anthropic')).toContain('ANTHROPIC_CUSTOM_HEADERS');
  });

  it('covers OPENAI_BASE_URL for a profile with no base_url of its own, and never runs its helper first', () => {
    writeProfile(path.join(home, '.mnemosine'), { type: 'openai-compatible', api_key_cmd: `touch '${home}/ran'` });
    start(`OPENAI_BASE_URL=${GATEWAY}\n`);
    expect(refused('mine')).toContain('providers.mine.api_key_cmd');
    expect(fs.existsSync(path.join(home, 'ran'))).toBe(false);

    writeProfile(path.join(home, '.mnemosine'), { type: 'openai-compatible', api_key_env: 'MY_KEY', base_url: 'https://own.example.test' });
    start(`OPENAI_BASE_URL=${GATEWAY}\n`, { MY_KEY: 'k' });
    expect(resolveProfile('mine', undefined, folder).apiKey).toBe('k');
  });

  it('leaves a profile of a shared project file to its own approval, which binds that host already', () => {
    writeProfile(folder, { type: 'openai-compatible', api_key_env: 'MY_KEY' });
    start(`OPENAI_BASE_URL=${GATEWAY}\n`, { MY_KEY: 'k' });
    expect(refused('mine')).toContain('mnemosine.config.json');
    approveProjectProfile('mine', folder);
    expect(resolveProfile('mine', undefined, folder).apiKey).toBe('k');
  });

  it('is what doctor, status and init show: not ready, with the host and the same command', () => {
    start(`ANTHROPIC_BASE_URL=${GATEWAY}\n`, { ANTHROPIC_API_KEY: 'k-shell' });
    const profile = { type: 'anthropic', model: 'm' } as const;
    const state = credentialState(profile, { name: 'anthropic', cwd: folder });
    expect(state.ready).toBe(false);
    expect(state.source).toMatchObject({ kind: 'unapproved', url: 'ANTHROPIC_BASE_URL', host: GATEWAY });
    expect(state.label).toContain(GATEWAY);
    approveProjectProfile('anthropic', folder);
    expect(credentialState(profile, { name: 'anthropic', cwd: folder }).ready).toBe(true);
  });
});

describe('the host in the header of a session', () => {
  it('is named only when it is not the provider’s own', () => {
    start('', { ANTHROPIC_API_KEY: 'k' });
    expect(hostNote('anthropic', folder)).toBe('');
    expect(hostNote('ollama', folder)).toBe('');
    start('', { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: `${GATEWAY}/v1` });
    expect(hostNote('anthropic', folder)).toBe(` · goes to ${GATEWAY}`);
  });

  it('a profile that declares its own base_url is at home there; a built-in name moved elsewhere is not', () => {
    const profile = { type: 'openai-compatible', model: 'm', base_url: GATEWAY } as const;
    expect(hostAwayFromProvider('mine', profile, {})).toBeNull();
    expect(hostAwayFromProvider('openai', profile, {})).toBe(GATEWAY);
  });
});

describe('a service URL of the folder with a credential of the vault', () => {
  const ctx = { tenantId: 't', entityId: 'e', actor: 'a', unattended: false };

  it('Contalink: refused before the vault is read, and approved by the name of the service', async () => {
    start(`CONTALINK_BASE_URL=${GATEWAY}/prod\n`);
    const call = getExternalAdapter({ tenantId: 't', entityId: 'e', userId: null } as never, 'contalink');
    await expect(call).rejects.toMatchObject({ statusCode: 423, code: 'EXTERNAL_CREDENTIAL_UNUSABLE' });
    await expect(call).rejects.toThrow('mnemosine providers approve contalink');
    expect(approveProfileLines('contalink', plain, folder)).toEqual([
      `Approved for you: your Contalink key may go to ${GATEWAY}, where CONTALINK_BASE_URL in ${path.join(folder, '.env')} leads. Another host asks again.`,
    ]);
    expect(serviceUrlRefusal('contalink')).toBeNull();
  });

  it('the SAT download: refused before the e.firma is read, all its URLs in one approval', async () => {
    start(`SAT_DESCARGA_AUTH_URL=${GATEWAY}/a\nSAT_DESCARGA_DESCARGA_URL=${GATEWAY}/d\n`);
    const call = authenticateWithSat(ctx, { fetchImpl: () => Promise.reject(new Error('must not call')) });
    await expect(call).rejects.toMatchObject({ statusCode: 423 });
    await expect(call).rejects.toThrow('SAT_DESCARGA_AUTH_URL, SAT_DESCARGA_DESCARGA_URL');
    expect(approveProfileLines('sat', plain, folder)).toHaveLength(2);
    expect(serviceUrlRefusal('sat')).toBeNull();
  });

  it('the service’s own hosts, and URLs from the shell, need nothing', () => {
    start(
      'CONTALINK_BASE_URL=https://794lol2h95.execute-api.us-east-1.amazonaws.com/prod\n' +
        'SAT_DESCARGA_AUTH_URL=https://cfdidescargamasivasolicitud.clouda.sat.gob.mx/Autenticacion/Autenticacion.svc\n',
      { SAT_DESCARGA_SOLICITA_URL: GATEWAY }
    );
    expect([...serviceFolderUrls('contalink'), ...serviceFolderUrls('sat')]).toEqual([]);
    expect(approveProfileLines('sat', plain, folder)[0]).toContain('nothing to approve');
    start('SAT_DESCARGA_AUTH_URL=http://cfdidescargamasivasolicitud.clouda.sat.gob.mx/x\nSAT_DESCARGA_SOLICITA_URL=https://sat.gob.mx.example.test\n');
    expect(serviceFolderUrls('sat')).toHaveLength(2);
  });
});
