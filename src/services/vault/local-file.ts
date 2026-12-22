import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readKeyFile, syncDir, type VaultKey } from './key-file.js';
import {
  SecretContextMismatchError,
  SecretVaultError,
  zeroize,
  type SecretContext,
  type SecretVault,
  type StoredSecretRef,
} from './types.js';

// ============================================================
// LOCAL FILE VAULT — production vault on the firm's machine (D-06)
// MNE-001-969, part 2 of the plan in comment 7211504979 on #1080.
// One 0600 file per secret, AES-256-GCM, with the key in its own
// file outside this folder (key-file.ts). The database keeps the
// logical name and the version, never a path.
//
// SECURITY: a file opens only with its context, its key and the
// version the database names, all three authenticated: a renamed
// file or an older one put back does not open. The errors made here
// carry no `cause` and nothing read from a file but its key id.
//
// The functions below the class are shared with rotate-key.ts, which
// works from this folder alone: the name of a file carries its context
// and its header carries the key id and the version.
// ============================================================

const ALGO = 'aes-256-gcm';

// Layout: MAGIC | key id | version | iv | tag | ciphertext. The key id and
// the version are in clear so a rotation can re-encrypt without the database.
const MAGIC = Buffer.from('MNEMOSINE-VAULT-FILE-V1\n', 'ascii');
const KEY_ID_BYTES = 16;
const VERSION_BYTES = 36;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const VERSION_AT = MAGIC.byteLength + KEY_ID_BYTES;
const IV_AT = VERSION_AT + VERSION_BYTES;
const TAG_AT = IV_AT + IV_BYTES;
const DATA_AT = TAG_AT + TAG_BYTES;

const EXTENSION = '.enc';
const NAME_PART = /^[A-Za-z0-9_-]+$/;

export interface LocalFileVaultOptions {
  /** Absolute folder of the encrypted files (VAULT_DIR); created on first write. */
  dir: string;
  /** Absolute path of the key file (VAULT_KEY_FILE), outside `dir`. */
  keyFile: string;
}

export class LocalFileVault implements SecretVault {
  readonly backend = 'local-file';

  /** Refuses to start with an unsafe key; every later use checks it again. */
  constructor(private readonly opts: LocalFileVaultOptions) {
    this.readKey().wipe();
  }

  /** Logical name of a secret. Its parts hold no dot, so two contexts never share one. */
  secretName(ctx: SecretContext): string {
    const parts = [ctx.tenantId, ctx.entityId, ctx.kind];
    if (!parts.every((p) => NAME_PART.test(p))) {
      throw new SecretVaultError('The secret context cannot name a file: only letters, digits, "_" and "-"');
    }
    return parts.join('.');
  }

  async put(ctx: SecretContext, material: Buffer): Promise<StoredSecretRef> {
    if (material.byteLength === 0) throw new SecretVaultError('The secret material is empty');
    const name = this.secretName(ctx);
    const version = crypto.randomUUID();
    const key = this.readKey();
    let content: Buffer;
    try {
      content = sealSecret(ctx, key, version, material);
    } finally {
      key.wipe();
    }
    replaceSecretFile(this.opts.dir, name, content);
    return { ref: name, backend: this.backend, version };
  }

  async get(ctx: SecretContext, ref: StoredSecretRef): Promise<Buffer> {
    const name = this.assertRefMatchesContext(ctx, ref);
    if (!ref.version) throw new SecretVaultError(`The reference to the secret ${name} has no version`);
    const key = this.readKey();
    try {
      const file = readSecretFile(this.opts.dir, name);
      const { keyId, version } = readHeader(name, file);
      if (keyId !== key.keyId) {
        throw new SecretVaultError(`The secret ${name} needs key ${keyId}; the configured key is ${key.keyId}`);
      }
      if (version !== ref.version) {
        throw new SecretVaultError(
          `The file of the secret ${name} is not the version the database names: ` +
            'an older copy was put back, or a replacement was not registered'
        );
      }
      return openSecret(ctx, key, name, file);
    } finally {
      key.wipe();
    }
  }

  /** Needs neither the key's content nor a version: `revokeCredential` passes none. */
  async destroy(ctx: SecretContext, ref: StoredSecretRef): Promise<void> {
    const name = this.assertRefMatchesContext(ctx, ref);
    try {
      // A write interrupted by a crash leaves a temporary that also opens: it goes too.
      for (const f of fs.readdirSync(this.opts.dir)) {
        if (f === `${name}${EXTENSION}` || leftoverOf(f) === name) fs.rmSync(path.join(this.opts.dir, f), { force: true });
      }
    } catch (err) {
      if (code(err) === 'ENOENT') return; // no folder yet: nothing to delete
      throw new SecretVaultError(`The secret ${name} could not be deleted (${code(err)})`);
    }
    syncDir(this.opts.dir);
  }

  async healthCheck(): Promise<{ healthy: boolean; detail?: string }> {
    try {
      const key = this.readKey();
      key.wipe();
      if (fs.existsSync(this.opts.dir)) fs.accessSync(this.opts.dir, fs.constants.R_OK | fs.constants.W_OK);
      return { healthy: true, detail: `local vault at ${this.opts.dir}, key ${key.keyId}` };
    } catch (err) {
      return { healthy: false, detail: (err as Error).message };
    }
  }

  private readKey(): VaultKey {
    return readKeyFile({ keyFile: this.opts.keyFile, dataDir: this.opts.dir });
  }

  /** The reference must BE the logical name, so one with a path in it never matches. */
  private assertRefMatchesContext(ctx: SecretContext, ref: StoredSecretRef): string {
    if (ref.backend !== this.backend) throw new SecretContextMismatchError(this.backend, ref.backend);
    const name = this.secretName(ctx);
    if (ref.ref !== name) throw new SecretContextMismatchError(name, ref.ref);
    return name;
  }
}

/** The context a logical name carries, or null when it is not one. The inverse of `secretName`. */
export function contextOf(name: string): SecretContext | null {
  const parts = name.split('.');
  if (parts.length !== 3 || !parts.every((p) => NAME_PART.test(p))) return null;
  return { tenantId: parts[0], entityId: parts[1], kind: parts[2] };
}

/** The logical name in the file name of a secret, valid or not; null for any other file. */
export function secretNameIn(file: string): string | null {
  return file.endsWith(EXTENSION) && !file.startsWith('.') ? file.slice(0, -EXTENSION.length) : null;
}

/** The logical name in the temporary an interrupted write left behind, or null for any other file. */
export function leftoverOf(file: string): string | null {
  const name = /^\.(.+)\.enc\.[0-9a-f-]{36}\.tmp$/.exec(file)?.[1];
  return name !== undefined && contextOf(name) ? name : null;
}

/** Key id and version of a secret file, which are in clear. Decrypts nothing. */
export function readHeader(name: string, file: Buffer): { keyId: string; version: string } {
  const keyId = file.toString('ascii', MAGIC.byteLength, VERSION_AT);
  if (
    file.byteLength <= DATA_AT ||
    !file.subarray(0, MAGIC.byteLength).equals(MAGIC) ||
    !/^[0-9a-f]{16}$/.test(keyId)
  ) {
    throw new SecretVaultError(`The file of the secret ${name} is not a Mnemosine vault file, or it is truncated`);
  }
  return { keyId, version: file.toString('ascii', VERSION_AT, IV_AT) };
}

/** The bytes of a secret file: header and ciphertext, under a fresh iv. */
export function sealSecret(ctx: SecretContext, key: VaultKey, version: string, material: Buffer): Buffer {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGO, key.material, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(ctx, key.keyId, version));
  const enc = Buffer.concat([cipher.update(material), cipher.final()]);
  return Buffer.concat([MAGIC, Buffer.from(key.keyId + version, 'ascii'), iv, cipher.getAuthTag(), enc]);
}

/**
 * Decrypts a secret file with the version its own header names; whoever holds
 * a database reference compares that version first. The caller zeroizes.
 */
export function openSecret(ctx: SecretContext, key: VaultKey, name: string, file: Buffer): Buffer {
  let plain: Buffer | undefined;
  try {
    const iv = file.subarray(IV_AT, TAG_AT);
    const decipher = crypto.createDecipheriv(ALGO, key.material, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(ctx, key.keyId, readHeader(name, file).version));
    decipher.setAuthTag(file.subarray(TAG_AT, DATA_AT));
    plain = decipher.update(file.subarray(DATA_AT));
    decipher.final(); // GCM adds no bytes here; it throws when the tag does not match
    return plain;
  } catch {
    zeroize(plain); // unauthenticated plaintext never leaves
    throw new SecretVaultError(`The secret ${name} did not open: its file was altered, renamed or replaced`);
  }
}

export function readSecretFile(dir: string, name: string): Buffer {
  let fd: number | undefined;
  try {
    // NOTE: O_NONBLOCK so a FIFO in the file's place is refused, not waited on.
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    fd = fs.openSync(path.join(dir, `${name}${EXTENSION}`), flags);
    if (!fs.fstatSync(fd).isFile()) throw new SecretVaultError(`The secret ${name} is not a regular file`);
    return fs.readFileSync(fd);
  } catch (err) {
    if (err instanceof SecretVaultError) throw err;
    if (code(err) === 'ENOENT') throw new SecretVaultError(`The secret ${name} does not exist in the local vault`);
    throw new SecretVaultError(`The secret ${name} could not be read (${code(err)})`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Temporary in the same folder, fsync, rename: the old file or the new one,
 * never half of one. `check` sees the temporary as it was read back from the
 * disk and refuses it by throwing, with the old file still in place.
 */
export function replaceSecretFile(dir: string, name: string, content: Buffer, check?: (written: Buffer) => void): void {
  const target = path.join(dir, `${name}${EXTENSION}`);
  const tmp = path.join(dir, `.${name}${EXTENSION}.${crypto.randomUUID()}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, content);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      check?.(fs.readFileSync(tmp));
      fs.renameSync(tmp, target);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  } catch (err) {
    if (err instanceof SecretVaultError) throw err;
    throw new SecretVaultError(`The secret ${name} could not be written (${code(err)})`);
  }
  syncDir(dir);
}

export type SecretLocation = 'found' | 'missing' | 'unreadable' | 'other-key' | 'other-version';

/** Whether the file a database reference names is there and is the one it names. Decrypts nothing. */
export function locateSecret(dir: string, ref: StoredSecretRef, keyId: string): SecretLocation {
  if (!contextOf(ref.ref) || !fs.existsSync(path.join(dir, `${ref.ref}${EXTENSION}`))) return 'missing';
  try {
    const header = readHeader(ref.ref, readSecretFile(dir, ref.ref));
    if (header.keyId !== keyId) return 'other-key';
    return header.version === ref.version ? 'found' : 'other-version';
  } catch {
    return 'unreadable';
  }
}

/** What the tag authenticates besides the ciphertext: format, key, version and owner. */
function aad(ctx: SecretContext, keyId: string, version: string): Buffer {
  return Buffer.from(JSON.stringify([MAGIC.toString('ascii'), keyId, version, ctx.tenantId, ctx.entityId, ctx.kind]));
}

function code(err: unknown): string {
  return (err as NodeJS.ErrnoException).code ?? 'unknown error';
}
