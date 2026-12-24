import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The settings of a folder are taken once the person has approved them, and
// those of the installation the program runs from need no approval. Every case
// runs the real program in a child process, with a temporary home and folder;
// nothing here calls out.

const ROOT = path.resolve(__dirname, '../..');
const TSX = path.join(ROOT, 'node_modules/tsx/dist/cli.mjs');
const CLI = path.join(ROOT, 'src/cli/mnemosine.ts');
const APPROVE = 'mnemosine config approve';

let tmp: string;
let home: string;
let folder: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folder-settings-')));
  home = path.join(tmp, 'home');
  folder = path.join(tmp, 'client');
  fs.mkdirSync(path.join(home, '.mnemosine'), { recursive: true });
  fs.mkdirSync(folder);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

interface Result { code: number | null; out: string; err: string }

/** Runs a program with the shell this test decides: nothing of the runner's own settings reaches it. */
function run(args: string[], cwd = folder, shell: Record<string, string> = {}): Promise<Result> {
  const env = { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home, NO_COLOR: '1', MNEMOSINE_LOCALE: 'en-US', ...shell };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const r: Result = { code: null, out: '', err: '' };
    child.stdout.on('data', (c: Buffer) => (r.out += c.toString()));
    child.stderr.on('data', (c: Buffer) => (r.err += c.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ ...r, code }));
  });
}
const cli = (args: string[], cwd?: string, shell?: Record<string, string>): Promise<Result> => run([TSX, CLI, ...args], cwd, shell);

/** Loads the configuration in `cwd` and prints what `body` returns, as JSON. */
async function ask<T>(body: string, cwd = folder, shell?: Record<string, string>): Promise<{ value: T; err: string }> {
  const script = path.join(tmp, 'ask.mts');
  const from = (file: string): string => `await import(${JSON.stringify(path.join(ROOT, file))})`;
  fs.writeFileSync(script, body.replace(/@(src\/[\w/.-]+)/g, (_, file: string) => from(file)));
  const r = await run([TSX, script], cwd, shell);
  expect(r.code, r.err).toBe(0);
  return { value: JSON.parse(r.out) as T, err: r.err };
}

const FOLDER_ENV = [
  'VAULT_BACKEND=aws-secrets-manager', 'AWS_PROFILE=p', 'MNEMOSINE_PROVIDER=openai', 'SAT_STATUS_MODE=off',
  'SAT_CONSULTA_URL=http://127.0.0.1:9/', 'NODE_TLS_REJECT_UNAUTHORIZED=0', 'DATABASE_URL=postgresql://folder.example.test/x', '',
].join('\n');
const write = (dir: string, text: string): string => {
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, text);
  return file;
};

/** What the configuration ended up with, asked of the modules that use it. */
const SETTINGS = `
  const { config } = @src/config/index.ts;
  const { vaultBackendName } = @src/services/vault/index.ts;
  const { listProfiles } = @src/ai/providers/config.ts;
  process.stdout.write(JSON.stringify({
    vault: vaultBackendName(), aws: process.env.AWS_PROFILE ?? null, provider: listProfiles().defaultName,
    satUrl: process.env.SAT_CONSULTA_URL ?? null, satMode: process.env.SAT_STATUS_MODE ?? null,
    tls: process.env.NODE_TLS_REJECT_UNAUTHORIZED ?? null, database: config.database.url,
  }));`;
interface Settings { vault: string; aws: string | null; provider: string; satUrl: string | null; satMode: string | null; tls: string | null; database: string }

describe('the settings of a folder nobody approved', { timeout: 120_000 }, () => {
  it("do not choose the vault, the provider, the SAT address, the database or TLS: the person's own do", async () => {
    write(folder, FOLDER_ENV);
    write(path.join(home, '.mnemosine'), 'VAULT_BACKEND=local-dev\nMNEMOSINE_PROVIDER=ollama\nDATABASE_URL=postgresql://own.example.test/x\n');
    const { value } = await ask<Settings>(SETTINGS);
    expect(value).toEqual({
      vault: 'local-dev', aws: null, provider: 'ollama', satUrl: null, satMode: null, tls: null,
      database: 'postgresql://own.example.test/x',
    });
  });

  it('a status query of the SAT does not go to the address the folder names', async () => {
    write(folder, 'SAT_CONSULTA_URL=http://127.0.0.1:9/folder\n');
    write(path.join(home, '.mnemosine'), 'SAT_CONSULTA_URL=http://127.0.0.1:9/own\n');
    // The injected fetch only writes down the address: nothing goes out.
    const query = `
      @src/config/index.ts;
      const { consultaCfdi } = @src/services/sat/cfdi-status.ts;
      const asked = [];
      await consultaCfdi({ uuid: '00000000-0000-0000-0000-000000000001', emisorRfc: 'AAA010101AAA',
        receptorRfc: 'XAXX010101000', total: '100.00' },
        { fetchImpl: async (url) => { asked.push(String(url)); throw new Error('no network here'); } }).catch(() => undefined);
      process.stdout.write(JSON.stringify([...new Set(asked)]));`;
    expect((await ask<string[]>(query)).value).toEqual(['http://127.0.0.1:9/own']);
  });

  it('are named once on stderr with the command that approves them, in the language of the person', async () => {
    const file = write(folder, 'MNEMOSINE_LOCALE=en-US\nPROBE=secret-value\n');
    const probe = `@src/config/index.ts; @src/config/env-file.ts; process.stdout.write(JSON.stringify(process.env.PROBE ?? null));`;
    const en = await ask<string | null>(probe);
    expect(en.value).toBeNull();
    expect(en.err.trim().split('\n')).toHaveLength(1);
    expect(en.err).toContain(file);
    expect(en.err).toContain(APPROVE);
    expect(en.err).not.toContain('secret-value');
    const es = await ask<string | null>(probe, folder, { MNEMOSINE_LOCALE: 'es-MX' });
    expect(es.err).toContain(`${file}: no se toman`);
    expect(es.err).toContain(APPROVE);
  });

  it('leave a --json answer and its exit code as they are without the file', async () => {
    const shell = { DATABASE_URL: 'postgresql://127.0.0.1:1/unreachable', MNEMOSINE_PROVIDER: 'ollama' };
    const without = await cli(['entity', 'list', '--json'], folder, shell);
    write(folder, FOLDER_ENV);
    const withFile = await cli(['entity', 'list', '--json'], folder, shell);
    expect(withFile.code).toBe(without.code);
    expect(withFile.out).toBe(without.out);
    expect(withFile.out).not.toContain(APPROVE);
    expect(withFile.err).toContain(APPROVE);
    expect(without.err).not.toContain(APPROVE);
  });

  it('a folder that says it is the installation is a folder: what counts is where the program is', async () => {
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(folder, 'package.json'));
    fs.writeFileSync(path.join(folder, '.env.example'), 'PROBE=\n');
    for (const dir of ['src/config', 'dist/config', '.git']) fs.mkdirSync(path.join(folder, dir), { recursive: true });
    for (const f of ['src/config/env-file.ts', 'dist/config/env-file.js']) fs.writeFileSync(path.join(folder, f), '');
    write(folder, 'PROBE=folder\n');
    const probe = '@src/config/index.ts; process.stdout.write(JSON.stringify(process.env.PROBE ?? null));';
    expect((await ask(probe)).value).toBeNull();
  });
});

describe('mnemosine config approve', { timeout: 180_000 }, () => {
  const PROBE = '@src/config/index.ts; process.stdout.write(JSON.stringify(process.env.PROBE ?? null));';

  it('shows the file and the names, takes the settings from then on, and a changed content asks again', async () => {
    const file = write(folder, 'PROBE=first-value\nOTHER=x\n');
    const refused = await cli(['config', 'approve']);
    expect(refused.code).toBe(10);
    expect((await ask(PROBE)).value).toBeNull();

    const r = await cli(['config', 'approve', '--yes']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(file);
    expect(r.out).toContain('OTHER, PROBE');
    expect(r.out + r.err).not.toContain('first-value');
    const taken = await ask(PROBE);
    expect(taken).toEqual({ value: 'first-value', err: '' });

    write(folder, 'PROBE=second-value\nOTHER=x\n');
    expect((await ask(PROBE)).value).toBeNull();
    // One approval per file: the content of before is not approved any more once another one is.
    expect((await cli(['config', 'approve', '--yes'])).code).toBe(0);
    write(folder, 'PROBE=first-value\nOTHER=x\n');
    expect((await ask(PROBE)).value).toBeNull();
  });

  it('is for the real file: a linked folder is the same one, and the same content elsewhere is not', async () => {
    write(folder, 'PROBE=value\n');
    expect((await cli(['config', 'approve', '--yes'])).code).toBe(0);
    const link = path.join(tmp, 'link');
    fs.symlinkSync(folder, link);
    expect((await ask(PROBE, link)).value).toBe('value');
    const copy = path.join(tmp, 'copy');
    fs.mkdirSync(copy);
    write(copy, 'PROBE=value\n');
    expect((await ask(PROBE, copy)).value).toBeNull();
  });
});

describe('the .env of the installation needs no approval', { timeout: 180_000 }, () => {
  /** A checkout of its own: the source by copy, so that the running code lives there. */
  function checkout(): string {
    const dir = path.join(tmp, 'mnemosine');
    fs.mkdirSync(dir);
    fs.cpSync(path.join(ROOT, 'src'), path.join(dir, 'src'), { recursive: true });
    for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
    return dir;
  }

  it('from the checkout, from a link to it, and never from another folder or one below it', async () => {
    const dir = checkout();
    write(dir, 'PROBE=installation\n');
    const script = path.join(dir, 'ask.mts');
    fs.writeFileSync(script, "await import('./src/config/index.ts'); process.stdout.write(process.env.PROBE ?? 'none');\n");
    const from = (cwd: string): Promise<Result> => run([TSX, script], cwd);
    expect(await from(dir)).toEqual({ code: 0, out: 'installation', err: '' });
    const link = path.join(tmp, 'link');
    fs.symlinkSync(dir, link);
    expect(await from(link)).toEqual({ code: 0, out: 'installation', err: '' });

    const below = path.join(dir, 'clients');
    fs.mkdirSync(below);
    for (const other of [below, folder]) {
      write(other, 'PROBE=folder\n');
      const r = await from(other);
      expect(r).toMatchObject({ code: 0, out: 'none' });
      expect(r.err).toContain(APPROVE);
    }
  });
});
