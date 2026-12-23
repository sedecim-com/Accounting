import * as readline from 'node:readline/promises';
import type { Command } from 'commander';
import { t, type TranslationKey } from '../i18n/index.js';
import { vaultBackendName } from '../services/vault/index.js';
import { VaultKeyError, createKeyFile, readKeyFile, type VaultKey } from '../services/vault/key-file.js';
import { KEY_REFUSAL_KEYS } from '../services/vault/refusal-keys.js';
import {
  VaultRotationError,
  rotateVaultKey,
  type RotationRefusal,
  type RotationReport,
} from '../services/vault/rotate-key.js';
import type { Palette } from './palette.js';
import {
  CliError,
  ExitCode,
  abortedByUser,
  declareRisk,
  describeCommand,
  exitCodeFor,
  gateMutation,
  optionByKey,
  usageError,
} from './kernel/index.js';
import { confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';

// ============================================================
// mnemosine vault key create, rotate (the Spanish aliases are in the registration)
// MNE-001-969, part 3 of the plan in comment 7211504979 on #1080.
//
// Two thin leaves over src/services/vault. They touch files of this
// machine only, so mnemosine.ts opens no database for them
// (NO_DB_COMMAND_PATHS): the key is created before there is anything
// to connect to, and a rotation runs with everything stopped.
//
// SECURITY: what is printed is the id of a key, never the key. A
// refusal is rendered from its reason and its path; nothing read from
// a key or secret file reaches a message.
// ============================================================

export interface VaultCommandDeps {
  palette: Pick<Palette, 'dim' | 'bold' | 'green' | 'yellow'>;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  /** Tests answer the question here; the default asks on the terminal. */
  confirm?: (question: string) => Promise<boolean>;
}

interface RotateOpts {
  newKeyFile: string;
  yes?: boolean;
  dryRun?: boolean;
  idempotencyKey?: string;
}

const ROTATION_REFUSAL_KEYS: Readonly<Record<RotationRefusal, TranslationKey>> = {
  'same-key': 'vault.key.rotate.refused.same_key',
  'no-folder': 'vault.key.rotate.refused.no_folder',
  'not-a-vault-file': 'vault.key.rotate.refused.not_a_vault_file',
  'other-key': 'vault.key.rotate.refused.other_key',
  altered: 'vault.key.rotate.refused.altered',
  io: 'vault.key.rotate.refused.io',
  changed: 'vault.key.rotate.refused.changed',
};

/** Runs `fn` and turns a refusal of the key file into its sentence and exit code. */
function refusingKey<T>(file: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (!(err instanceof VaultKeyError)) throw err;
    const code =
      err.reason === 'not-absolute' ? ExitCode.USAGE : err.reason === 'missing' ? ExitCode.NOT_FOUND : ExitCode.BLOCKED;
    throw new CliError({ key: KEY_REFUSAL_KEYS[err.reason], params: { file } }, code);
  }
}

/** The same for a rotation that stopped. One stopped half-way also says how to go on. */
function refusingRotation(total: number, fn: () => RotationReport): RotationReport {
  try {
    return fn();
  } catch (err) {
    if (!(err instanceof VaultRotationError)) throw err;
    throw new CliError(
      {
        key: ROTATION_REFUSAL_KEYS[err.reason],
        params: { subject: err.subject, detail: err.message },
        lines:
          err.rotated > 0
            ? [{ prefix: '  → ', key: 'vault.key.rotate.half_way', params: { rotated: err.rotated, total } }]
            : [{ prefix: '  → ', key: 'vault.key.rotate.untouched' }],
      },
      ExitCode.BLOCKED
    );
  }
}

/** The folder and key file of the running configuration; a rotation makes sense for `local-file` only. */
function localVaultPaths(): { dir: string; keyFile: string } {
  const backend = vaultBackendName();
  if (backend !== 'local-file') {
    throw usageError({ key: 'vault.key.rotate.other_backend', params: { backend: backend || '-' } });
  }
  const { VAULT_DIR: dir, VAULT_KEY_FILE: keyFile } = process.env;
  if (!dir || !keyFile) {
    throw usageError({ key: 'vault.key.rotate.unset', params: { variable: dir ? 'VAULT_KEY_FILE' : 'VAULT_DIR' } });
  }
  return { dir, keyFile };
}

export function registerVaultCommand(program: Command, deps: VaultCommandDeps): void {
  const vault = describeCommand(program.command('vault').alias('boveda'), 'help.vault.description');
  const key = describeCommand(vault.command('key').alias('llave'), 'help.vault.key.description');
  const p = deps.palette;

  const run = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
      await deps.shutdown(ExitCode.OK);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  const confirmOrAbort = async (question: string): Promise<void> => {
    if (deps.confirm) {
      if (await deps.confirm(question)) return;
      throw abortedByUser();
    }
    if (!process.stdin.isTTY) throw abortedByUser({ key: 'vault.key.rotate.no_terminal' });
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
      const verdict = await confirmarConReintento((q) => rl.question(q).catch(() => null), yesNoPrompt(question));
      if (verdict.si) return;
      throw abortedByUser(
        verdict.incomprendida !== undefined
          ? { key: 'bank.confirm.taken_as_no', params: { reason: noEntendi(verdict.incomprendida) } }
          : undefined
      );
    } finally {
      rl.close();
    }
  };

  // ---- vault key create ----
  const create = describeCommand(key.command('create').alias('crear'), 'help.vault.key.create.description');
  optionByKey(create, '-o, --output <file>', 'help.vault.key.create.option.output', { mandatory: true });
  declareRisk(create, {
    risk: 'escritura',
    agent: false,
    remote: 'local-only',
    fileOutputs: ['output'],
    writes: 'a new key file on this machine, mode 0600; never over an existing one; no database row',
  });
  create.addHelpText('after', () => `\n${t('help.vault.key.create.footer')}\n`);
  create.action((opts: { output: string }) =>
    run(async () => {
      gateMutation(create, opts);
      const file = opts.output;
      const { keyId } = refusingKey(file, () => createKeyFile({ out: file, dataDir: process.env.VAULT_DIR || undefined }));
      process.stdout.write(`${p.green('✔')} ${t('vault.key.create.done', { file: p.bold(file), id: p.bold(keyId) })}\n`);
      process.stderr.write(
        p.yellow(`  ${t('vault.key.create.two_copies')}\n`) +
          p.yellow(`  ${t('vault.key.create.no_recovery')}\n`) +
          p.dim(`  ${t('vault.key.create.next', { file })}\n`)
      );
    })
  );

  // ---- vault key rotate ----
  const rotate = describeCommand(key.command('rotate').alias('rotar'), 'help.vault.key.rotate.description');
  optionByKey(rotate, '--new-key-file <file>', 'help.vault.key.rotate.option.new_key_file', { mandatory: true });
  declareRisk(rotate, {
    risk: 'irreversible',
    agent: false,
    remote: 'local-only',
    fileInputs: ['newKeyFile'],
    llave: { innecesaria: t('vault.key.rotate.key_unneeded') },
    writes: 'every secret file of VAULT_DIR, re-encrypted under the new key; no database row',
  });
  rotate.addHelpText('after', () => `\n${t('help.vault.key.rotate.footer')}\n`);
  rotate.action((opts: RotateOpts) =>
    run(async () => {
      const { dryRun } = gateMutation(rotate, opts as unknown as Record<string, unknown>);
      const { dir, keyFile } = localVaultPaths();
      const newKeyFile = opts.newKeyFile;
      let oldKey: VaultKey | undefined;
      let newKey: VaultKey | undefined;
      try {
        oldKey = refusingKey(keyFile, () => readKeyFile({ keyFile, dataDir: dir }));
        newKey = refusingKey(newKeyFile, () => readKeyFile({ keyFile: newKeyFile, dataDir: dir, name: '--new-key-file' }));
        const rotation = { dir, oldKey, newKey };
        // Every file is opened before the question, so what cannot be rotated is said first.
        const plan = refusingRotation(0, () => rotateVaultKey({ ...rotation, dryRun: true }));
        const params = { pending: plan.pending, files: plan.files, old: oldKey.keyId, new: newKey.keyId };
        if (dryRun) {
          process.stdout.write(`${t('vault.key.rotate.would', params)}\n`);
          process.stderr.write(p.dim(`  ${t('vault.key.rotate.nothing_written')}\n`));
          return;
        }
        if (!opts.yes) await confirmOrAbort(t('vault.key.rotate.confirm', params));
        const done = refusingRotation(plan.files, () => rotateVaultKey(rotation));
        process.stdout.write(
          `${p.green('✔')} ${t('vault.key.rotate.done', { ...params, pending: done.pending, files: done.files })}\n` +
            `  ${p.bold(t('vault.key.rotate.point_to', { file: newKeyFile }))}\n`
        );
        process.stderr.write(p.yellow(`  ${t('vault.key.rotate.old_key', { file: keyFile })}\n`));
      } finally {
        oldKey?.wipe();
        newKey?.wipe();
      }
    })
  );
}
