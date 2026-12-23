import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { inspect } from 'node:util';
import { SecretVaultError, zeroize } from './types.js';

// ============================================================
// VAULT KEY FILE — custody of the production vault key (D-06)
// MNE-001-969, part 1 of the plan in comment 7211504979 on #1080.
// The key lives in its own file, OUTSIDE the data directory, so a
// copied vault folder, database dump or backup opens nothing.
// This module only creates and reads that file; local-file.ts is the
// backend that encrypts with it.
//
// SECURITY: the refusals below are the whole point. It never
// creates a key by itself, never overwrites one, never reads one
// that group/others can read or another user owns, never accepts
// one whose folder equals, contains or is inside the data folder,
// and never puts the key in a string, an error or an inspect().
// ============================================================

/** AES-256 key length. */
export const VAULT_KEY_BYTES = 32;

// NOTE: binary on purpose — a 23-byte ASCII line naming the format, then
// the raw key. Raw bytes never pass through a JS string (strings cannot be
// wiped), and the header tells a key file from any other file pointed at
// by mistake. A file of any other length is refused, so a truncated or
// appended file never opens.
const MAGIC = Buffer.from('MNEMOSINE-VAULT-KEY-V1\n', 'ascii');
const FILE_BYTES = MAGIC.byteLength + VAULT_KEY_BYTES;
const KEY_ID_LABEL = Buffer.from('mnemosine-vault-key-id:v1\0', 'ascii');

export type VaultKeyRefusal =
  | 'unsupported-platform'
  | 'not-absolute'
  | 'missing'
  | 'unreadable'
  | 'not-a-file'
  | 'permissions'
  | 'owner'
  | 'malformed'
  | 'shares-data-dir'
  | 'exists';

/**
 * A refusal about the key file. `reason` is stable, for `doctor` and the
 * CLI to translate by key; the message names the path, never the content.
 */
export class VaultKeyError extends SecretVaultError {
  constructor(
    readonly reason: VaultKeyRefusal,
    message: string
  ) {
    // SECURITY: no `cause`. Nothing read from the file is ever attached.
    super(message);
    this.name = 'VaultKeyError';
  }
}

/**
 * The key in memory. It prints and serialises as its id only; the caller
 * takes `material` for one operation and calls `wipe()` in a `finally`.
 */
export class VaultKey {
  readonly keyId: string;
  #material: Buffer | null;

  constructor(material: Buffer) {
    if (material.byteLength !== VAULT_KEY_BYTES) {
      throw new VaultKeyError('malformed', `A vault key has ${VAULT_KEY_BYTES} bytes`);
    }
    this.#material = material;
    this.keyId = keyIdOf(material);
  }

  get material(): Buffer {
    if (!this.#material) throw new SecretVaultError(`Vault key ${this.keyId} was already wiped`);
    return this.#material;
  }

  wipe(): void {
    zeroize(this.#material);
    this.#material = null;
  }

  toJSON(): { keyId: string } {
    return { keyId: this.keyId };
  }

  toString(): string {
    return `VaultKey(${this.keyId})`;
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

/**
 * Public id of a key: the first 16 hex digits of a labelled SHA-256. It
 * names which key a vault or a backup needs without revealing the key.
 */
function keyIdOf(material: Buffer): string {
  return crypto.createHash('sha256').update(KEY_ID_LABEL).update(material).digest('hex').slice(0, 16);
}

/** Substitutes for the host checks; tests only, the factory never passes them. */
interface HostOverrides {
  platform?: NodeJS.Platform;
  ownerUid?: number;
}

export interface ReadKeyFileOptions extends HostOverrides {
  /** Absolute path of the key file (VAULT_KEY_FILE). */
  keyFile: string;
  /** Absolute path of the vault's data folder (VAULT_DIR); need not exist yet. */
  dataDir: string;
  /** What a refusal of a relative path calls `keyFile`; VAULT_KEY_FILE unless given. */
  name?: string;
}

export interface CreateKeyFileOptions extends HostOverrides {
  /** Absolute path of the file to create; its folder must exist. */
  out: string;
  /** When given, the key is refused inside, at or above this folder. */
  dataDir?: string;
}

/** Reads and checks the key file. Every failure is a VaultKeyError. */
export function readKeyFile(opts: ReadKeyFileOptions): VaultKey {
  assertSupportedPlatform(opts.platform);
  assertAbsolute(opts.name ?? 'VAULT_KEY_FILE', opts.keyFile);
  assertAbsolute('VAULT_DIR', opts.dataDir);

  let real: string;
  try {
    real = fs.realpathSync.native(opts.keyFile);
  } catch (err) {
    throw fsRefusal(err, `The vault key file ${opts.keyFile}`);
  }
  assertOutsideDataDir(path.dirname(real), opts.dataDir, opts.keyFile);

  let linkStat: fs.Stats;
  try {
    linkStat = fs.lstatSync(real);
  } catch (err) {
    throw fsRefusal(err, `The vault key file ${opts.keyFile}`);
  }
  // NOTE: checked before open() so a FIFO or a device never blocks the read.
  if (!linkStat.isFile()) {
    throw new VaultKeyError('not-a-file', `The vault key ${opts.keyFile} is not a regular file`);
  }

  let fd: number;
  try {
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    throw fsRefusal(err, `The vault key file ${opts.keyFile}`);
  }
  try {
    // SECURITY: every check runs on the open descriptor, so the file that is
    // checked is the file that is read, even if the path is swapped meanwhile.
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.ino !== linkStat.ino || st.dev !== linkStat.dev) {
      throw new VaultKeyError('not-a-file', `The vault key ${opts.keyFile} changed while it was being opened`);
    }
    if ((st.mode & 0o077) !== 0) {
      throw new VaultKeyError(
        'permissions',
        `The vault key ${opts.keyFile} can be read or written by other users ` +
          `(mode ${(st.mode & 0o777).toString(8)}); fix it with: chmod 600 ${opts.keyFile}`
      );
    }
    const uid = opts.ownerUid ?? process.getuid!();
    if (st.uid !== uid) {
      throw new VaultKeyError(
        'owner',
        `The vault key ${opts.keyFile} belongs to user ${st.uid}, not to the user running Mnemosine (${uid})`
      );
    }

    const buf = Buffer.alloc(FILE_BYTES + 1);
    try {
      let read = 0;
      for (;;) {
        const n = fs.readSync(fd, buf, read, buf.byteLength - read, null);
        if (n === 0 || (read += n) === buf.byteLength) break;
      }
      if (read !== FILE_BYTES || !buf.subarray(0, MAGIC.byteLength).equals(MAGIC)) {
        throw malformed(opts.keyFile);
      }
      // NOTE: Buffer.alloc, never Buffer.from/concat, for key bytes: those may
      // slice Node's shared pool, which wipe() could not reach as a whole.
      const material = Buffer.alloc(VAULT_KEY_BYTES);
      buf.copy(material, 0, MAGIC.byteLength, FILE_BYTES);
      return new VaultKey(material);
    } finally {
      zeroize(buf);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Creates a new random key file with mode 0600 and returns its id — never
 * the key. It never overwrites: a file, a directory or a symlink already at
 * `out` is refused, and of several concurrent creators exactly one wins.
 */
export function createKeyFile(opts: CreateKeyFileOptions): { keyId: string } {
  assertSupportedPlatform(opts.platform);
  assertAbsolute('--output', opts.out);
  if (opts.dataDir !== undefined) assertAbsolute('VAULT_DIR', opts.dataDir);

  let dir: string;
  try {
    dir = fs.realpathSync.native(path.dirname(opts.out));
  } catch (err) {
    throw fsRefusal(err, `The folder of ${opts.out}`);
  }
  if (opts.dataDir !== undefined) assertOutsideDataDir(dir, opts.dataDir, opts.out);
  const target = path.join(dir, path.basename(opts.out));

  const material = crypto.randomBytes(VAULT_KEY_BYTES);
  const content = Buffer.alloc(FILE_BYTES);
  MAGIC.copy(content);
  material.copy(content, MAGIC.byteLength);
  // NOTE: write a temporary in the same folder, flush it, then link() it to
  // the final name. link() is atomic and fails if the name exists, so a crash
  // never leaves a half-written key under the final name and a race never
  // overwrites. A crash before the unlink below can leave a 0600
  // `.<name>.<uuid>.tmp` beside it, which is never read and can be deleted.
  const tmp = path.join(dir, `.${path.basename(target)}.${crypto.randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(tmp, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw exists(opts.out);
      throw err;
    }
    syncDir(dir);
    return { keyId: keyIdOf(material) };
  } finally {
    fs.rmSync(tmp, { force: true });
    zeroize(material, content);
  }
}

function assertSupportedPlatform(platform: NodeJS.Platform = process.platform): void {
  // NOTE: owner question 2 of the plan — Windows cannot report owner-only
  // permissions through Node, so the 1.0 vault refuses there.
  if (platform === 'win32') {
    throw new VaultKeyError(
      'unsupported-platform',
      'The local vault key cannot be used on Windows: its file permissions cannot be checked'
    );
  }
}

function assertAbsolute(name: string, p: string): void {
  if (!p || !path.isAbsolute(p)) {
    throw new VaultKeyError('not-absolute', `${name} must be an absolute path (got "${p}")`);
  }
}

/**
 * Refuses when the key's folder equals, is inside or contains the data
 * folder. Both sides are resolved through symlinks; the data folder may not
 * exist yet, so its deepest existing ancestor is resolved instead.
 */
function assertOutsideDataDir(keyDir: string, dataDir: string, shown: string): void {
  const data = resolveExisting(dataDir);
  if (within(keyDir, data) || within(data, keyDir)) {
    throw new VaultKeyError(
      'shares-data-dir',
      `The vault key ${shown} must live outside the vault data folder ${dataDir}: ` +
        `its folder may not be, contain or be inside it`
    );
  }
}

function resolveExisting(p: string): string {
  const rest: string[] = [];
  let cur = path.resolve(p);
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest);
    } catch (err) {
      const parent = path.dirname(cur);
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || parent === cur) throw fsRefusal(err, `The folder ${p}`);
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function within(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Makes the new directory entry durable; best effort where unsupported. */
export function syncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch {
    // NOTE: some filesystems refuse fsync on a directory; the key file itself
    // is already flushed.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function fsRefusal(err: unknown, what: string): VaultKeyError {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return new VaultKeyError('missing', `${what} does not exist`);
  if (code === 'ELOOP') return new VaultKeyError('not-a-file', `${what} changed while it was being opened`);
  return new VaultKeyError('unreadable', `${what} cannot be read (${code ?? 'unknown error'})`);
}

function malformed(file: string): VaultKeyError {
  return new VaultKeyError('malformed', `The vault key ${file} is not a Mnemosine vault key (wrong header or length)`);
}

function exists(file: string): VaultKeyError {
  return new VaultKeyError('exists', `${file} already exists; a vault key is never overwritten`);
}
