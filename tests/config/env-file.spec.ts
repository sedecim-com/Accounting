import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envFileCandidates, findEnvFile, isLoaderVariable, loadEnvFiles, loadedFolderEnv, userEnvPath } from '../../src/config/env-file.js';

describe('env-file', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envfile-'));
  const cwd = path.join(tmp, 'cwd');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(home, '.mnemosine'), { recursive: true });

  it('orders ./.env before the per-user file', () => {
    expect(envFileCandidates(cwd, home)).toEqual([path.join(cwd, '.env'), userEnvPath(home)]);
  });

  it('finds nothing, then the user file, then ./.env wins', () => {
    expect(findEnvFile(cwd, home)).toBeNull();
    fs.writeFileSync(userEnvPath(home), '');
    expect(findEnvFile(cwd, home)).toBe(userEnvPath(home));
    fs.writeFileSync(path.join(cwd, '.env'), '');
    expect(findEnvFile(cwd, home)).toBe(path.join(cwd, '.env'));
  });

  it('defaults the home to os.homedir()', () => {
    expect(userEnvPath()).toBe(path.join(os.homedir(), '.mnemosine', '.env'));
  });
});

describe('loadEnvFiles', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envload-'));
  const cwd = path.join(tmp, 'cwd');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(home, '.mnemosine'), { recursive: true });
  afterAll(() => {
    loadEnvFiles({ cwd: path.join(tmp, 'none'), home, env: {} });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const load = (folder: string, own: string, env: NodeJS.ProcessEnv = {}) => {
    fs.writeFileSync(path.join(cwd, '.env'), folder);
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
