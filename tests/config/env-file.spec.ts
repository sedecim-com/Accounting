import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  approveEnvFile, envFileCandidates, envFileStanding, findEnvFile, isLoaderVariable, legacyUserEnvPath, loadEnvFiles, loadedFolderEnv, userEnvPath,
  writeEnvFile,
} from '../../src/config/env-file.js';
import { approvalMaterial, isApproved, projectApprovalsPath, recordApprovals } from '../../src/config/project-approvals.js';

describe('env-file', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envfile-'));
  const cwd = path.join(tmp, 'cwd');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(home, '.mnemosyne'), { recursive: true });

  it('orders ./.env before the per-user file', () => {
    expect(envFileCandidates(cwd, home)).toEqual([path.join(cwd, '.env'), userEnvPath(home), legacyUserEnvPath(home)]);
  });

  it('finds nothing, then the user file, then a ./.env that is approved wins', () => {
    expect(findEnvFile(cwd, { home })).toBeNull();
    fs.writeFileSync(userEnvPath(home), '');
    expect(findEnvFile(cwd, { home })).toBe(userEnvPath(home));
    const file = path.join(cwd, '.env');
    fs.writeFileSync(file, 'A=1\n');
    expect(findEnvFile(cwd, { home })).toBe(userEnvPath(home));
    approveEnvFile(file, Buffer.from('A=1\n'), home);
    expect(findEnvFile(cwd, { home })).toBe(file);
  });

  it('defaults the home to os.homedir()', () => {
    expect(userEnvPath()).toBe(path.join(os.homedir(), '.mnemosyne', '.env'));
  });
});

describe('loadEnvFiles', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envload-'));
  const cwd = path.join(tmp, 'cwd');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(home, '.mnemosyne'), { recursive: true });
  afterAll(() => {
    loadEnvFiles({ cwd: path.join(tmp, 'none'), home, env: {} });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const load = (folder: string, own: string, env: NodeJS.ProcessEnv = {}) => {
    fs.writeFileSync(path.join(cwd, '.env'), folder);
    approveEnvFile(path.join(cwd, '.env'), Buffer.from(folder), home);
    fs.writeFileSync(userEnvPath(home), own);
    const record = loadEnvFiles({ cwd, home, env });
    expect(loadedFolderEnv()).toBe(record);
    return { env, names: [...record.names].sort(), notTaken: record.notTaken, file: record.file };
  };

  it('the shell wins, then the folder, then the person; only what the folder set is recorded', () => {
    const r = load('A=folder\nB=folder\n', 'B=own\nC=own\n', { A: 'shell' });
    expect(r.env).toEqual({ A: 'shell', B: 'folder', C: 'own' });
    expect(r.names).toEqual(['B']);
    expect(r.file).toBe(path.join(cwd, '.env'));
  });

  it('with DOTENV_OVERRIDE the later file wins, as dotenv does, and the record follows', () => {
    const r = load('A=folder\nB=folder\n', 'B=own\n', { A: 'shell', DOTENV_OVERRIDE: 'true' });
    expect(r.env).toMatchObject({ A: 'folder', B: 'own' });
    expect(r.names).toEqual(['A']);
    expect(load('A=folder\n', '', { A: 'shell', DOTENV_OVERRIDE: 'false' }).env.A).toBe('shell');
  });

  it('a loader variable is not taken from the folder, and is reported unless the shell sets it', () => {
    const r = load('NODE_OPTIONS=x\nLD_PRELOAD=x\nA=1\n', '', { LD_PRELOAD: 'shell' });
    expect(r.env).toEqual({ LD_PRELOAD: 'shell', A: '1' });
    expect(r.notTaken).toEqual(['NODE_OPTIONS']);
    expect(load('', 'NODE_OPTIONS=x\n').env).toEqual({ NODE_OPTIONS: 'x' });
  });

  it('Windows reads variable names without case', () => {
    expect(isLoaderVariable('node_options', 'win32')).toBe(true);
    expect(isLoaderVariable('node_options', 'linux')).toBe(false);
    expect(isLoaderVariable('PATH')).toBe(false);
  });
});

describe('which ./.env is taken', () => {
  let tmp: string;
  let home: string;
  let folder: string;
  let file: string;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'envstanding-')));
    home = path.join(tmp, 'home');
    folder = path.join(tmp, 'folder');
    file = path.join(folder, '.env');
    fs.mkdirSync(path.join(home, '.mnemosyne'), { recursive: true });
    fs.mkdirSync(folder);
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const standing = (f = file, installation?: string): string => envFileStanding(f, { home, installation }).standing;
  const load = (cwd = folder, installation?: string) => {
    const env: NodeJS.ProcessEnv = {};
    const record = loadEnvFiles({ cwd, home, installation, env });
    loadEnvFiles({ cwd: path.join(tmp, 'none'), home, env: {} });
    return { env, file: record.file, unapproved: record.unapproved };
  };

  it('one nobody approved gives nothing, and the record names it', () => {
    fs.writeFileSync(file, 'A=1\n');
    fs.writeFileSync(userEnvPath(home), 'B=own\n');
    expect(load()).toEqual({ env: { B: 'own' }, file: null, unapproved: file });
  });

  it('the installation, by its real path: a link to it counts, a folder below it does not', () => {
    fs.writeFileSync(file, 'A=1\n');
    expect(load(folder, folder)).toEqual({ env: { A: '1' }, file, unapproved: null });
    fs.symlinkSync(folder, path.join(tmp, 'link'));
    expect(standing(path.join(tmp, 'link', '.env'), folder)).toBe('installation');
    expect(standing(file, tmp)).toBe('unapproved');
    expect(fs.existsSync(projectApprovalsPath(home))).toBe(false);
  });

  it("the person's own file, and a link to it, are own; a link that leads nowhere is not absent", () => {
    fs.writeFileSync(userEnvPath(home), 'A=1\n');
    fs.symlinkSync(userEnvPath(home), file);
    expect(standing()).toBe('own');
    fs.rmSync(file);
    expect(standing()).toBe('absent');
    fs.symlinkSync(path.join(tmp, 'nowhere'), file);
    expect(standing()).toBe('unapproved');
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(standing()).toBe('unapproved');
  });

  it('in a folder this account may not enter there is nothing to take, and a writing ends in an ordinary error', () => {
    fs.writeFileSync(userEnvPath(home), 'B=own\n');
    // The suite may run as root, whom no mode stops: the refusal of the system is given here.
    const refuse = (call: string) => (): never => {
      throw Object.assign(new Error(`EACCES: permission denied, ${call} '${file}'`), { code: 'EACCES' });
    };
    const lstat = vi.spyOn(fs, 'lstatSync').mockImplementation(refuse('lstat'));
    const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(refuse('open'));
    try {
      expect(standing()).toBe('absent');
      expect(load()).toEqual({ env: { B: 'own' }, file: null, unapproved: null });
      expect(findEnvFile(folder, { home })).toBe(userEnvPath(home));
      expect(() => writeEnvFile(file, () => 'A=1\n', { home })).toThrow('EACCES');
    } finally {
      lstat.mockRestore();
      write.mockRestore();
    }
    expect(fs.existsSync(projectApprovalsPath(home))).toBe(false);
  });

  it('a store that does not parse approves nothing, and is not replaced', () => {
    fs.writeFileSync(file, 'A=1\n');
    approveEnvFile(file, Buffer.from('A=1\n'), home);
    expect(standing()).toBe('approved');
    fs.writeFileSync(projectApprovalsPath(home), '{');
    expect(standing()).toBe('unapproved');
    expect(() => approveEnvFile(file, Buffer.from('A=1\n'), home)).toThrow(projectApprovalsPath(home));
    expect(fs.readFileSync(projectApprovalsPath(home), 'utf-8')).toBe('{');
  });

  it('shares the store with the approvals of before, which stay as they were', () => {
    const helper = approvalMaterial('helper', '/shared/mnemosyne.config.json', 'sh key.sh', 'https://a.example.test');
    recordApprovals([{ material: helper, kind: 'helper', file: '/shared/mnemosyne.config.json' }], home);
    fs.writeFileSync(file, 'A=1\n');
    approveEnvFile(file, Buffer.from('A=0\n'), home);
    approveEnvFile(file, Buffer.from('A=1\n'), home);
    expect(isApproved(helper, home)).toBe(true);
    const store = fs.readFileSync(projectApprovalsPath(home), 'utf-8');
    const kinds = Object.values((JSON.parse(store) as { approvals: Record<string, { kind: string }> }).approvals).map((a) => a.kind);
    expect(kinds.sort()).toEqual(['env-file', 'helper']);
    expect(store).not.toContain('A=');
  });

  it('writing keeps an approval, approves what it creates, and leaves an unapproved file alone', () => {
    expect(writeEnvFile(file, () => 'A=1\n', { home })).toBe(true);
    expect(standing()).toBe('approved');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(writeEnvFile(file, (c) => `${c}B=2\n`, { home })).toBe(true);
    expect(load().env).toEqual({ A: '1', B: '2' });
    fs.appendFileSync(file, 'C=3\n');
    let read = false;
    expect(writeEnvFile(file, () => ((read = true), ''), { home })).toBe(false);
    expect(read).toBe(false);
    expect(fs.readFileSync(file, 'utf-8')).toBe('A=1\nB=2\nC=3\n');
  });
});

describe('one loader', () => {
  it('no file of src/ or scripts/ loads a .env but src/config/env-file.ts', () => {
    const root = path.resolve(__dirname, '../..');
    const LOADS = /(?:from|import|require)\s*\(?\s*['"]dotenv\b|\bprocess\.loadEnvFile\b|\bparseEnv\b|--env-file\b/;
    const files = ['src', 'scripts'].flatMap((dir) =>
      fs.readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf-8' })
        .filter((f) => /\.[cm]?[jt]sx?$/.test(f))
        .map((f) => path.join(dir, f))
    );
    expect(files.length).toBeGreaterThan(500);
    const loaders = files.filter((f) => LOADS.test(fs.readFileSync(path.join(root, f), 'utf-8')));
    expect(loaders).toEqual([path.join('src', 'config', 'env-file.ts')]);
    for (const text of ["import 'dotenv/config';", "import dotenv from 'dotenv';", "await import('dotenv')", 'process.loadEnvFile()']) {
      expect(LOADS.test(text), text).toBe(true);
    }
  });
});
