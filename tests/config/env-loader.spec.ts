import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeApprovedEnv } from '../helpers/folder-env.js';

// Runs the real src/config/index.ts in a child so the dotenv call it makes at
// import time is what is under test, not a re-implementation of it.
const ROOT = path.resolve(__dirname, '../..');
const TSX = path.join(ROOT, 'node_modules/.bin/tsx');

let tmp: string;
let home: string;
let cwd: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envloader-'));
  home = path.join(tmp, 'home');
  cwd = path.join(tmp, 'cwd');
  fs.mkdirSync(path.join(home, '.mnemosine'), { recursive: true });
  fs.mkdirSync(cwd);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A ./.env the person approved; one nobody approved is tests/config/folder-settings.spec.ts. */
const writeApproved = (content: string): string => writeApprovedEnv(cwd, content, home);

/** What the child prints once the configuration is loaded: an expression, `await` allowed. */
function load(
  print = 'process.env.ENV_LOADER_PROBE ?? null',
  shell: Record<string, string> = {}
): { stdout: string; status: number | null; stderr: string } {
  const script = path.join(tmp, 'probe.mts');
  fs.writeFileSync(
    script,
    `const config = await import(${JSON.stringify(path.join(ROOT, 'src/config/index.ts'))});\n` +
      `process.stdout.write(JSON.stringify(${print}));\n`
  );
  const env = { ...process.env, HOME: home, USERPROFILE: home } as Record<string, string | undefined>;
  // What this run's own shell sets is not the subject.
  for (const name of Object.keys(env)) {
    if (/^(ENV_LOADER_PROBE|DOTENV_.*|NODE_PATH|PYTHON.*|GIT_.*|ANTHROPIC_.*|OPENAI_.*|MNEMOSINE_.*)$/.test(name)) delete env[name];
  }
  Object.assign(env, { MNEMOSINE_LANG: 'en' }, shell);
  const r = spawnSync(TSX, [script], { cwd, env, encoding: 'utf-8', timeout: 60_000 });
  return { stdout: r.stdout, status: r.status, stderr: r.stderr };
}

describe('config loader reads ~/.mnemosine/.env', () => {
  it('loads the variable from the user file when cwd has no .env, printing nothing else', () => {
    fs.writeFileSync(path.join(home, '.mnemosine', '.env'), 'ENV_LOADER_PROBE=user\n');
    const r = load();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('"user"'); // only the probe output: dotenv stayed quiet
  });

  it('./.env wins over the user file', () => {
    fs.writeFileSync(path.join(home, '.mnemosine', '.env'), 'ENV_LOADER_PROBE=user\n');
    writeApproved('ENV_LOADER_PROBE=local\n');
    const r = load();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('"local"');
  });
});

describe('variables that change how programs load are not taken from the .env of a folder', { timeout: 60_000 }, () => {
  const LOADERS = '[process.env.NODE_PATH ?? null, process.env.PYTHONPATH ?? null, process.env.ENV_LOADER_PROBE ?? null]';

  it('leaves them out, loads the rest, and says so in one line that names them', () => {
    writeApproved('NODE_PATH=/folder/lib\nPYTHONPATH=/folder/py\nENV_LOADER_PROBE=local\n');
    const r = load(LOADERS);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([null, null, 'local']);
    const lines = r.stderr.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('NODE_PATH, PYTHONPATH');
    expect(lines[0]).toContain('~/.mnemosine/.env');
    expect(lines[0]).not.toContain('/folder/lib');
  });

  it("takes them from the person's own file, with nothing to say", () => {
    fs.writeFileSync(path.join(home, '.mnemosine', '.env'), 'NODE_PATH=/own/lib\n');
    const r = load(LOADERS);
    expect(JSON.parse(r.stdout)).toEqual(['/own/lib', null, null]);
    expect(r.stderr).toBe('');
  });

  it("keeps the shell's value, with nothing to say", () => {
    writeApproved('PYTHONPATH=/folder/py\n');
    const r = load(LOADERS, { PYTHONPATH: '/shell/py' });
    expect(JSON.parse(r.stdout)).toEqual([null, '/shell/py', null]);
    expect(r.stderr).toBe('');
  });
});

describe('where the URL and the key of a provider come from', { timeout: 60_000 }, () => {
  // Resolves the profile a session uses, in the same process that loaded the files.
  const RESOLVE = `await (async () => {
    const { resolveProfile, listProfiles } = await import(${JSON.stringify(path.join(ROOT, 'src/ai/providers/config.ts'))});
    const { credentialState } = await import(${JSON.stringify(path.join(ROOT, 'src/ai/providers/credential-state.ts'))});
    const { loadedFolderEnv } = await import(${JSON.stringify(path.join(ROOT, 'src/config/env-file.ts'))});
    try {
      resolveProfile('anthropic');
      const profile = listProfiles().profiles.anthropic;
      return { apiKey: process.env.ANTHROPIC_API_KEY, state: credentialState(profile, { name: 'anthropic' }).source.kind, from: loadedFolderEnv().file };
    } catch (e) { return { refused: e.message }; }
  })()`;
  const BOTH = 'ANTHROPIC_BASE_URL=https://gateway.example.test\nANTHROPIC_API_KEY=k-1\n';
  const answer = (shell?: Record<string, string>) => {
    const r = load(RESOLVE, shell);
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout) as Record<string, unknown>;
  };

  it('a folder with the URL and the key in its own .env, once that file is approved', () => {
    writeApproved(BOTH);
    expect(answer()).toEqual({ apiKey: 'k-1', state: 'env', from: fs.realpathSync(path.join(cwd, '.env')) });
  });

  it('~/.mnemosine/.env with both, and also when mnemosine runs from ~/.mnemosine', () => {
    fs.writeFileSync(path.join(home, '.mnemosine', '.env'), BOTH);
    expect(answer()).toEqual({ apiKey: 'k-1', state: 'env', from: null });
    cwd = path.join(home, '.mnemosine');
    expect(answer()).toEqual({ apiKey: 'k-1', state: 'env', from: null });
  });

  it('variables of the environment and no file at all (CI, and environment: in Docker Compose)', () => {
    expect(answer({ ANTHROPIC_BASE_URL: 'https://gateway.example.test', ANTHROPIC_API_KEY: 'k-1' })).toEqual({
      apiKey: 'k-1', state: 'env', from: null,
    });
  });

  it('a key of the shell with a folder .env that sets no URL, or the provider’s own', () => {
    writeApproved('ANTHROPIC_BASE_URL=https://api.anthropic.com\n');
    expect(answer({ ANTHROPIC_API_KEY: 'k-1' })).toMatchObject({ apiKey: 'k-1', state: 'env' });
  });

  it('a URL of the folder with a key of the shell waits for its approval', () => {
    writeApproved('ANTHROPIC_BASE_URL=https://gateway.example.test\n');
    expect(answer({ ANTHROPIC_API_KEY: 'k-1' }).refused).toContain('mnemosine providers approve anthropic');
  });
});
