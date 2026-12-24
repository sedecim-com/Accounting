import * as readline from 'node:readline/promises';
import path from 'node:path';
import type { Command } from 'commander';
import { approveEnvFile, envFileStanding, envVariables, isLoaderVariable } from '../config/env-file.js';
import { t } from '../i18n/index.js';
import { terminalText } from '../utils/printable-text.js';
import type { Palette } from './palette.js';
import {
  CliError, ExitCode, abortedByUser, declareRisk, describeCommand, exitCodeFor, gateMutation, notFound,
} from './kernel/index.js';
import { confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';

// ============================================================
// mnemosine config approve (the Spanish aliases are in the registration)
//
// The settings of a folder's ./.env are taken once the person has approved
// them, as `direnv allow` does with an .envrc: the file by its real path and
// with its content, so a changed one asks again. It opens no database
// (NO_DB_COMMAND_PATHS in mnemosine.ts), because DATABASE_URL may be in there.
//
// SECURITY: it prints the names of the variables, never a value; and what is
// recorded is the content that was shown, not a second reading of the file.
// ============================================================

export interface ConfigCommandDeps {
  palette: Pick<Palette, 'dim' | 'bold' | 'green'>;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  /** Tests answer the question here; the default asks on the terminal. */
  confirm?: (question: string) => Promise<boolean>;
  /** Default process.cwd() and os.homedir(). */
  cwd?: string;
  home?: string;
}

async function askOnTerminal(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) throw abortedByUser({ key: 'config.approve.no_terminal' });
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const verdict = await confirmarConReintento((q) => rl.question(q).catch(() => null), yesNoPrompt(question));
    if (verdict.incomprendida !== undefined) {
      throw abortedByUser({ key: 'bank.confirm.taken_as_no', params: { reason: noEntendi(verdict.incomprendida) } });
    }
    return verdict.si;
  } finally {
    rl.close();
  }
}

export function registerConfigCommand(program: Command, deps: ConfigCommandDeps): void {
  const config = describeCommand(program.command('config').alias('configuracion'), 'help.config.description');
  const p = deps.palette;

  const approve = describeCommand(config.command('approve').alias('aprobar'), 'help.config.approve.description');
  declareRisk(approve, {
    risk: 'escritura',
    agent: false,
    remote: 'local-only',
    writes: "~/.mnemosine/project-approvals.json, the person's own (never the folder's .env); no database row",
  });
  approve.addHelpText('after', () => `\n${t('help.config.approve.footer')}\n`);
  approve.action(async (opts: { yes?: boolean }) => {
    try {
      gateMutation(approve, opts);
      const file = path.join(deps.cwd ?? process.cwd(), '.env');
      const shown = terminalText(file);
      const say = (text: string): void => void process.stdout.write(`${text}\n`);
      const { standing, content } = envFileStanding(file, { home: deps.home });
      if (standing === 'absent') throw notFound({ key: 'config.approve.absent', params: { file: shown } });
      if (standing !== 'unapproved') {
        say(t(`config.approve.already_${standing}`, { file: shown }));
      } else {
        if (!content) throw new CliError({ key: 'config.approve.unreadable', params: { file: shown } }, ExitCode.BLOCKED);
        const names = Object.keys(envVariables(content)).sort();
        const loaders = names.filter((name) => isLoaderVariable(name));
        say(p.bold(shown));
        say(`  ${names.length > 0 ? t('config.approve.names', { names: names.join(', ') }) : t('config.approve.no_names')}`);
        if (loaders.length > 0) say(`  ${t('config.approve.never_taken', { names: loaders.join(', ') })}`);
        say(p.dim(`  ${t('config.approve.scope')}`));
        if (!opts.yes && !(await (deps.confirm ?? askOnTerminal)(t('config.approve.confirm')))) throw abortedByUser();
        approveEnvFile(file, content, deps.home);
        say(`${p.green('✔')} ${t('config.approve.done', { file: shown })}`);
      }
      await deps.shutdown(ExitCode.OK);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
