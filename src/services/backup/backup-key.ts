import * as path from 'node:path';
import type { TranslationKey } from '../../i18n/index.js';
import { ValidationError } from '../../utils/errors.js';
import { vaultBackendName } from '../vault/index.js';
import { VaultKeyError, readKeyFile, type VaultKey, type VaultKeyRefusal } from '../vault/key-file.js';
import { KEY_REFUSAL_KEYS } from '../vault/refusal-keys.js';

// ============================================================
// THE KEY OF THE BACKUPS (MNE-001-653): BACKUP_KEY_FILE
//
// A key file of its own, apart from the vault's: neither opens what the other
// seals, and losing one does not lose both. `vault key create` makes it, and
// key-file.ts reads it with the same checks (owner, permissions, its folder
// apart from the backups), so a copied backup folder never carries its key.
//
// SECURITY: nothing here creates a key. A lost key has no replacement, so the
// operator makes it and copies it before the first backup.
// ============================================================

/** Sentences of our own where the vault's name its folder; the rest are shared. */
const REFUSAL_KEYS: Readonly<Record<VaultKeyRefusal, TranslationKey>> = {
  ...KEY_REFUSAL_KEYS,
  'unsupported-platform': 'backup.key.unsupported_platform',
  'not-absolute': 'backup.key.not_absolute',
  missing: 'backup.key.missing',
  'shares-data-dir': 'backup.key.beside_backups',
};

/**
 * Reads the key for the backups of `directory`. `unset` is the sentence when
 * BACKUP_KEY_FILE names nothing, which differs between writing and opening.
 * The caller wipes the key.
 */
export function readBackupKey(directory: string, unset: { key: TranslationKey; params?: Record<string, string> }): VaultKey {
  const keyFile = process.env.BACKUP_KEY_FILE;
  if (!keyFile) throw new ValidationError(unset);
  const dataDir = path.resolve(directory);
  try {
    return readKeyFile({ keyFile, dataDir, name: 'BACKUP_KEY_FILE' });
  } catch (err) {
    if (!(err instanceof VaultKeyError)) throw err;
    throw new ValidationError({ key: REFUSAL_KEYS[err.reason], params: { file: keyFile, directory: dataDir } });
  }
}

/**
 * The vault a restore needs to open the stored credentials, by name
 * (MNE-001-969): the one of the environment that took the backup.
 * SECURITY: the id of the key, which reveals nothing; never vault material.
 */
export interface VaultForRestore {
  /** VAULT_BACKEND in force; null when production names none. */
  backend: string | null;
  /** Id of the `local-file` key; null for any other backend, or when the key was refused. */
  keyId: string | null;
  /** Why the key file was refused. The books are backed up all the same. */
  keyRefused?: VaultKeyRefusal;
}

/** What opens the file: which key, by its public id, and with which algorithm. */
export interface ManifestEncryption {
  algorithm: string;
  /** SECURITY: the id of the key, which reveals nothing; never the key. */
  keyId: string;
}

function vaultForRestore(): VaultForRestore {
  const backend = vaultBackendName();
  if (backend !== 'local-file') return { backend: backend || null, keyId: null };
  try {
    // A variable that is not set reads as a path that is not absolute.
    const key = readKeyFile({ keyFile: process.env.VAULT_KEY_FILE ?? '', dataDir: process.env.VAULT_DIR ?? '' });
    key.wipe();
    return { backend, keyId: key.keyId };
  } catch (err) {
    if (!(err instanceof VaultKeyError)) throw err;
    return { backend, keyId: null, keyRefused: err.reason };
  }
}

/**
 * The key for a file about to be written in `directory`, with the vault its
 * manifest names. The vault's own key is refused. The caller wipes the key.
 */
export function readKeyToSeal(directory: string): { key: VaultKey; vault: VaultForRestore } {
  const key = readBackupKey(directory, { key: 'backup.key.unset' });
  try {
    const vault = vaultForRestore();
    if (vault.keyId === key.keyId) throw new ValidationError({ key: 'backup.key.same_as_vault' });
    return { key, vault };
  } catch (err) {
    key.wipe();
    throw err;
  }
}
