import fs from 'node:fs';
import path from 'node:path';
import { syncDir, type VaultKey } from './key-file.js';
import {
  contextOf,
  leftoverOf,
  openSecret,
  readHeader,
  readSecretFile,
  replaceSecretFile,
  sealSecret,
  secretNameIn,
} from './local-file.js';
import { SecretVaultError, zeroize, type SecretContext } from './types.js';

// ============================================================
// KEY ROTATION OF THE LOCAL FILE VAULT
// MNE-001-969, part 3 of the plan in comment 7211504979 on #1080.
// It re-encrypts every file of the folder under a new key, with the
// API and the jobs stopped. The version in each header stays, so no
// database row changes.
//
// SECURITY: resumable by construction. A file is replaced by rename
// only after its re-encryption was read back and opened, so at any
// instant each one opens with the old key or with the new one, and
// the key id in its header says which. Every file is opened once
// BEFORE the first one is replaced: an altered file, or one under a
// third key, stops the rotation with nothing touched.
// ============================================================

export type RotationRefusal =
  | 'same-key'
  | 'no-folder'
  | 'not-a-vault-file'
  | 'other-key'
  | 'altered'
  | 'io'
  | 'changed';

/** A rotation that stopped. `reason` is stable, for the CLI to translate by key. */
export class VaultRotationError extends SecretVaultError {
  /** Files already under the new key when it stopped. */
  rotated = 0;

  constructor(
    readonly reason: RotationRefusal,
    message: string,
    /** The logical name of the secret it stopped at, or the folder. */
    readonly subject = ''
  ) {
    // SECURITY: no `cause`, as in VaultKeyError.
    super(message);
    this.name = 'VaultRotationError';
  }
}

export interface RotateVaultKeyOptions {
  /** The vault's folder (VAULT_DIR). */
  dir: string;
  /** The key the environment names today. The caller wipes both keys. */
  oldKey: VaultKey;
  newKey: VaultKey;
  /** Opens every file and says what would be done; writes nothing. */
  dryRun?: boolean;
}

export interface RotationReport {
  /** Secret files in the folder. */
  files: number;
  /** Those that were still under the old key when it started. */
  pending: number;
}

export function rotateVaultKey(opts: RotateVaultKeyOptions): RotationReport {
  const { dir, oldKey, newKey } = opts;
  if (oldKey.keyId === newKey.keyId) {
    throw new VaultRotationError('same-key', `The new vault key is the current one (${newKey.keyId})`);
  }

  const secrets = listSecrets(dir);
  const pending = secrets.filter(({ name, ctx }) => {
    const file = step('io', name, () => readSecretFile(dir, name));
    const { keyId } = step('not-a-vault-file', name, () => readHeader(name, file));
    const key = [oldKey, newKey].find((k) => k.keyId === keyId);
    if (!key) throw new VaultRotationError('other-key', `The secret ${name} needs a third key, ${keyId}`, name);
    zeroize(step('altered', name, () => openSecret(ctx, key, name, file)));
    return key === oldKey;
  });
  const report = { files: secrets.length, pending: pending.length };
  if (opts.dryRun) return report;

  let rotated = secrets.length - pending.length;
  try {
    for (const secret of pending) {
      rotateOne(opts, secret);
      rotated++;
    }
    // A process left running may have written with the old key meanwhile.
    for (const { name } of listSecrets(dir)) {
      if (step('io', name, () => readHeader(name, readSecretFile(dir, name))).keyId !== newKey.keyId) {
        throw changed(name);
      }
    }
    removeLeftovers(dir);
  } catch (err) {
    if (err instanceof VaultRotationError) err.rotated = rotated;
    throw err;
  }
  return report;
}

interface Secret {
  name: string;
  ctx: SecretContext;
}

function rotateOne({ dir, oldKey, newKey }: RotateVaultKeyOptions, { name, ctx }: Secret): void {
  const file = step('io', name, () => readSecretFile(dir, name));
  let plain: Buffer | undefined;
  let again: Buffer | undefined;
  try {
    plain = step('altered', name, () => openSecret(ctx, oldKey, name, file));
    const sealed = sealSecret(ctx, newKey, readHeader(name, file).version, plain);
    step('io', name, () =>
      replaceSecretFile(dir, name, sealed, (written) => {
        again = openSecret(ctx, newKey, name, written);
        if (!again.equals(plain!)) throw new SecretVaultError(`The secret ${name} was not written as it was read`);
        if (!readSecretFile(dir, name).equals(file)) throw changed(name);
      })
    );
  } finally {
    zeroize(plain, again);
  }
}

/** Every secret of the folder by name. A `.enc` file that is not one of ours stops the rotation. */
function listSecrets(dir: string): Secret[] {
  return entries(dir).flatMap((f) => {
    const name = secretNameIn(f);
    if (name === null) return [];
    const ctx = contextOf(name);
    if (!ctx) throw new VaultRotationError('not-a-vault-file', `${f} is not named like a vault file`, name);
    return [{ name, ctx }];
  });
}

/**
 * A write interrupted by a crash leaves a temporary that nothing reads, under
 * the old key: kept, it would outlive the rotation that retires that key.
 */
function removeLeftovers(dir: string): void {
  for (const f of entries(dir)) {
    const name = leftoverOf(f);
    if (name === null) continue;
    try {
      fs.rmSync(path.join(dir, f), { force: true });
    } catch (err) {
      throw new VaultRotationError('io', `The temporary ${f} could not be deleted (${code(err)})`, name);
    }
  }
  syncDir(dir);
}

// A folder that does not exist is a refusal, not zero files: with a mistyped
// VAULT_DIR, «nothing to rotate» would send the operator to the new key while
// the secrets stay under the old one.
function entries(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch (err) {
    throw new VaultRotationError('no-folder', `The vault folder ${dir} cannot be read (${code(err)})`, dir);
  }
}

function step<T>(reason: RotationRefusal, name: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof VaultRotationError || !(err instanceof SecretVaultError)) throw err;
    throw new VaultRotationError(reason, err.message, name);
  }
}

function changed(name: string): VaultRotationError {
  return new VaultRotationError('changed', `The secret ${name} was written by another process meanwhile`, name);
}

function code(err: unknown): string {
  return (err as NodeJS.ErrnoException).code ?? 'unknown error';
}
