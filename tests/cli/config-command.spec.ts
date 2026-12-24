import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { registerConfigCommand } from '../../src/cli/config-command.js';
import { skipsDatabase } from '../../src/cli/mnemosine.js';
import { envFileStanding, userEnvPath } from '../../src/config/env-file.js';
import { projectApprovalsPath } from '../../src/config/project-approvals.js';
import { auditProgram } from '../../src/cli/kernel/audit.js';
import { CliError } from '../../src/cli/kernel/cli-error.js';
import { ExitCode } from '../../src/cli/kernel/exit.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { describedIn, expectEveryKeyInFormat, expectSpanishHelp, node, unkeyedInFamilies } from './helpers/help-by-key.js';

// `mnemosine config approve`: a person takes the settings of the .env of a
// folder. Whether they are then loaded is tests/config/folder-settings.spec.ts.

const plain = { dim: (s: string) => s, bold: (s: string) => s, green: (s: string) => s };

let tmp: string;
let home: string;
let folder: string;
let file: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'config-cli-')));
  home = path.join(tmp, 'home');
  folder = path.join(tmp, 'client');
  file = path.join(folder, '.env');
  fs.mkdirSync(path.join(home, '.mnemosine'), { recursive: true });
  fs.mkdirSync(folder);
});
afterEach(() => {
  resetLanguage();
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Run { code: number; out: string; error?: CliError; asked: string[] }

/** Runs the leaf and captures what it prints, what it asks and how it ends. */
async function run(args: string[] = [], confirm?: () => boolean, words = ['config', 'approve']): Promise<Run> {
  const r: Run = { code: -1, out: '', asked: [] };
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => ((r.out += String(c)), true));
  const program = new Command('mnemosine').exitOverride();
  registerConfigCommand(program, {
    palette: plain,
    shutdown: (code) => void (r.code = code),
    reportError: (e) => void (r.error = e as CliError),
    confirm: confirm && (async (q) => (r.asked.push(q), confirm())),
    cwd: folder,
    home,
  });
  try {
    await program.parseAsync([...words, ...args], { from: 'user' });
  } finally {
    spy.mockRestore();
  }
  return r;
}
const standing = (): string => envFileStanding(file, { home }).standing;

describe('the surface', () => {
  it('meets the rulebook, is not for the agent, stays on this machine and opens no database', () => {
    const program = new Command('mnemosine');
    registerConfigCommand(program, { palette: plain, shutdown: () => undefined, reportError: () => undefined });
    expect(auditProgram(program)).toEqual([]);
    expect(riskOf(node('config approve'))).toMatchObject({ risk: 'escritura', agentAllowed: false, remote: 'local-only' });
    expect(skipsDatabase(node('config approve'))).toBe(true);
  });

  it('speaks by key, in both languages', () => {
    expect(unkeyedInFamilies(['config'])).toEqual([]);
    expectEveryKeyInFormat(describedIn(node('config')), 'config');
    expectSpanishHelp('config approve', 'help.config.approve.description');
  });
});

describe('config approve', () => {
  it('shows the path and the names, never a value, and approves when the person says yes', async () => {
    fs.writeFileSync(file, 'ZED=secret-1\nVAULT_BACKEND=secret-2\n');
    const r = await run([], () => true);
    expect(r).toMatchObject({ code: ExitCode.OK });
    expect(r.asked).toEqual(['Take the settings of this file from now on?']);
    expect(r.out).toContain(file);
    expect(r.out).toContain('It sets: VAULT_BACKEND, ZED');
    expect(r.out).not.toMatch(/secret-|Not taken/);
    expect(standing()).toBe('approved');
    expect(fs.readFileSync(projectApprovalsPath(home), 'utf-8')).not.toContain('secret-');
  });

  it('records nothing when the person says no, or when there is no terminal and no --yes', async () => {
    fs.writeFileSync(file, 'A=1\n');
    for (const r of [await run([], () => false), await run()]) {
      expect(r.code).toBe(ExitCode.ABORTED);
      expect(standing()).toBe('unapproved');
      expect(fs.existsSync(projectApprovalsPath(home))).toBe(false);
    }
  });

  it('records the content it showed: one that changes while it asks is not approved', async () => {
    fs.writeFileSync(file, 'A=1\n');
    await run([], () => (fs.writeFileSync(file, 'A=2\n'), true));
    expect(standing()).toBe('unapproved');
    fs.writeFileSync(file, 'A=1\n');
    expect(standing()).toBe('approved');
  });

  it('names what is not taken even when approved, and says when there is no variable', async () => {
    fs.writeFileSync(file, 'A=1\nNODE_PATH=/x\n');
    expect((await run(['--yes'])).out).toContain('Not taken even when approved: NODE_PATH.');
    fs.writeFileSync(file, '# only a comment\n');
    expect((await run(['--yes'])).out).toContain('It sets no variable.');
  });

  it('prints a path with control characters without them', async () => {
    const odd = path.join(tmp, 'client\u001b[2Jx');
    fs.mkdirSync(odd);
    folder = odd;
    fs.writeFileSync(path.join(odd, '.env'), 'A=1\n');
    expect((await run(['--yes'])).out).not.toContain('\u001b');
  });

  it('with nothing to approve it asks nothing: approved already, or the person’s own', async () => {
    fs.writeFileSync(file, 'A=1\n');
    await run(['--yes']);
    const again = await run([], () => true);
    expect(again).toMatchObject({ code: ExitCode.OK, asked: [] });
    expect(again.out).toBe(`${file} is already approved with this content.\n`);
    fs.writeFileSync(userEnvPath(home), 'A=1\n');
    fs.rmSync(file);
    fs.symlinkSync(userEnvPath(home), file);
    expect((await run()).out).toBe(`${file} is your own: there is nothing to approve.\n`);
  });

  it('a folder without one is not found, and one that is not a file is refused', async () => {
    const absent = await run(['--yes']);
    expect(absent.code).toBe(ExitCode.NOT_FOUND);
    expect(absent.error?.localized()).toContain(file);
    fs.mkdirSync(file);
    expect((await run(['--yes'])).code).toBe(ExitCode.BLOCKED);
  });

  it('answers to its Spanish names, in Spanish', async () => {
    setLanguage('es');
    fs.writeFileSync(file, 'A=1\n');
    const r = await run(['--yes'], undefined, ['configuracion', 'aprobar']);
    expect(r.out).toContain('Define: A');
    expect(standing()).toBe('approved');
  });
});
