import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ValidationError, type KeyedText } from '../../utils/errors.js';
import { syncDir, type VaultKey } from '../vault/key-file.js';

// ============================================================
// SEALED FILE, version 1 (MNE-001-653): a file only the operator's key opens.
//
// Layout; integers are big-endian:
//
//   header, 66 bytes
//     25  magic     "MNEMOSINE-SEALED-FILE-V1\n" (format and version)
//      1  content   what is inside, see CONTENT
//      8  key id    of the key that seals (VaultKey.keyId); public
//     32  salt      random, new for every file
//   blocks, one after another, each a ciphertext and its 16-byte tag
//     every block but the last holds exactly 1 MiB of content;
//     the last one holds what is left, 0 bytes only when there is no content
//
// Cipher: AES-256-GCM. The key of a file is not the operator's, but
//   HKDF-SHA256(key, salt, "mnemosine-sealed-file:v1\0"), 32 bytes.
// Nonce of a block: 7 zero bytes, its number (4 bytes, from 0) and 1 if it is
//   the last or 0 if not. Associated data of a block: the header, then the nonce.
//
// SECURITY: what each part is for.
// - A nonce is never used twice with a key: the salt gives each file a key of
//   its own, and inside a file the number of a block does not repeat. A file of
//   more than 2^32 blocks (4 PiB) is refused, the number never starts over.
// - The number and the header are authenticated with every block, so blocks that
//   are reordered, repeated or brought from another file do not open.
// - The last block says it is the last, so a file cut at the edge of a block, or
//   with something appended, does not open either.
// - `SealedFile.authenticate` reads the whole file before `read` gives a byte.
//
// Everything goes through in streams, one block in memory at a time. The key is
// the 32-byte file of `vault key create`; key-file.ts reads and checks it.
// ============================================================

const MAGIC_START = 'MNEMOSINE-SEALED-FILE-';
const MAGIC = Buffer.from(`${MAGIC_START}V1\n`, 'ascii');
const HKDF_INFO = Buffer.from('mnemosine-sealed-file:v1\0', 'ascii');
const CONTENT_AT = MAGIC.byteLength;
const KEY_ID_AT = CONTENT_AT + 1;
const SALT_AT = KEY_ID_AT + 8;
const SALT_BYTES = 32;
export const HEADER_BYTES = SALT_AT + SALT_BYTES;
export const BLOCK_BYTES = 1024 * 1024;
export const TAG_BYTES = 16;
const CIPHER = 'aes-256-gcm';

/** What a manifest calls this format. */
export const SEALED_FILE_ALGORITHM = 'AES-256-GCM (mnemosine-sealed-file:v1)';

/** The content byte of the header: one kind of file never passes for another. */
const CONTENT = { backup: 1, export: 2 } as const;
export type SealedContent = keyof typeof CONTENT;

export type SealedFileRefusal = 'other-key' | 'altered' | 'unknown-format';

/** A sealed file that is not opened, with its reason. Nothing of its content is attached. */
export class SealedFileError extends ValidationError {
  constructor(
    readonly reason: SealedFileRefusal,
    message: KeyedText
  ) {
    super(message);
    this.name = 'SealedFileError';
  }
}

function fileKeyOf(key: VaultKey, salt: Buffer): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', key.material, salt, HKDF_INFO, 32));
}

function nonceOf(index: number, last: boolean): Buffer {
  const nonce = Buffer.alloc(12);
  // It throws past 2^32 - 1, so a number is never used again.
  nonce.writeUInt32BE(index, 7);
  nonce[11] = last ? 1 : 0;
  return nonce;
}

function sealBlock(fileKey: Buffer, header: Buffer, index: number, last: boolean, content: Buffer): Buffer {
  const nonce = nonceOf(index, last);
  const cipher = crypto.createCipheriv(CIPHER, fileKey, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.concat([header, nonce]));
  return Buffer.concat([cipher.update(content), cipher.final(), cipher.getAuthTag()]);
}

/** The bytes of a sealed file. `complete` runs before the last block is sealed. */
async function* seal(
  source: AsyncIterable<Buffer>,
  header: Buffer,
  fileKey: Buffer,
  complete: () => Promise<void>
): AsyncGenerator<Buffer> {
  yield header;
  const pending = Buffer.alloc(BLOCK_BYTES);
  let filled = 0;
  let index = 0;
  for await (const chunk of source) {
    let at = 0;
    while (at < chunk.byteLength) {
      // A full block is only sealed once more content arrives: until then it may be the last.
      if (filled === BLOCK_BYTES) {
        yield sealBlock(fileKey, header, index++, false, pending);
        filled = 0;
      }
      const taken = chunk.copy(pending, filled, at);
      filled += taken;
      at += taken;
    }
  }
  await complete();
  yield sealBlock(fileKey, header, index, true, pending.subarray(0, filled));
}

export interface WriteSealedFileOptions {
  /** The file to create. One that exists is refused. */
  target: string;
  content: SealedContent;
  key: VaultKey;
  source: AsyncIterable<Buffer>;
  /**
   * Throws when the source ended without giving everything: the end of a pipe
   * looks the same when its writer failed.
   */
  complete?: () => Promise<void>;
}

/**
 * Seals `source` into `target`, mode 0600. The file has a temporary name until
 * it is whole and flushed to disk; any failure removes it, so `target` either
 * does not exist or is complete.
 */
export async function writeSealedFile(opts: WriteSealedFileOptions): Promise<{ bytes: number; sha256: string }> {
  const { target } = opts;
  const refuseExisting = (): void => {
    if (fs.existsSync(target)) throw new ValidationError({ key: 'backup.sealed.exists', params: { file: target } });
  };
  refuseExisting();
  const salt = crypto.randomBytes(SALT_BYTES);
  const header = Buffer.concat([MAGIC, Buffer.from([CONTENT[opts.content]]), Buffer.from(opts.key.keyId, 'hex'), salt]);
  const fileKey = fileKeyOf(opts.key, salt);
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomUUID()}.tmp`);
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  try {
    const handle = await fs.promises.open(temporary, 'wx', 0o600);
    try {
      for await (const part of seal(opts.source, header, fileKey, opts.complete ?? (async () => undefined))) {
        hash.update(part);
        bytes += part.byteLength;
        await handle.appendFile(part);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    refuseExisting();
    fs.renameSync(temporary, target);
  } catch (err) {
    fs.rmSync(temporary, { force: true });
    throw err;
  } finally {
    fileKey.fill(0);
  }
  syncDir(path.dirname(target));
  return { bytes, sha256: hash.digest('hex') };
}

/**
 * A sealed file open for reading. The same descriptor serves `authenticate` and
 * `read`, and `read` checks each block again before giving it: a file replaced
 * or changed in between gives an error, not other content.
 */
export class SealedFile {
  #fileKey: Buffer | null = null;

  private constructor(
    private readonly file: string,
    private readonly handle: fs.promises.FileHandle,
    private readonly size: number,
    private readonly header: Buffer
  ) {}

  /** Opens `file`, or gives null when it is not a sealed file. The caller closes it. */
  static async open(file: string): Promise<SealedFile | null> {
    const handle = await fs.promises.open(file, 'r');
    let opened: SealedFile | null = null;
    try {
      const header = Buffer.alloc(HEADER_BYTES);
      const read = await readFully(handle, header, 0);
      if (header.toString('latin1', 0, MAGIC_START.length) !== MAGIC_START) return null;
      const known = header.subarray(0, MAGIC.byteLength).equals(MAGIC);
      if (known && read < HEADER_BYTES) throw altered(file);
      if (!known || !Object.values<number>(CONTENT).includes(header[CONTENT_AT])) {
        throw new SealedFileError('unknown-format', { key: 'backup.sealed.unknown_format', params: { file } });
      }
      opened = new SealedFile(file, handle, (await handle.stat()).size, header);
      return opened;
    } finally {
      if (!opened) await handle.close();
    }
  }

  /** Id of the key that opens it. */
  get keyId(): string {
    return this.header.toString('hex', KEY_ID_AT, SALT_AT);
  }

  get content(): SealedContent {
    return (Object.keys(CONTENT) as SealedContent[]).find((c) => CONTENT[c] === this.header[CONTENT_AT])!;
  }

  /** Checks the whole file with `key`, giving nothing of its content. `read` needs it first. */
  async authenticate(key: VaultKey): Promise<void> {
    if (key.keyId !== this.keyId) {
      throw new SealedFileError('other-key', {
        key: 'backup.sealed.other_key',
        params: { file: this.file, needed: this.keyId, given: key.keyId },
      });
    }
    const fileKey = fileKeyOf(key, this.header.subarray(SALT_AT));
    for await (const _ of this.blocks(fileKey));
    this.#fileKey = fileKey;
  }

  /** The content, block by block. */
  read(): AsyncGenerator<Buffer> {
    if (!this.#fileKey) throw new Error('SealedFile.read() before authenticate()');
    return this.blocks(this.#fileKey);
  }

  async close(): Promise<void> {
    this.#fileKey?.fill(0);
    this.#fileKey = null;
    await this.handle.close();
  }

  private async *blocks(fileKey: Buffer): AsyncGenerator<Buffer> {
    let at = HEADER_BYTES;
    for (let index = 0, last = false; !last; index++) {
      const left = this.size - at;
      last = left <= BLOCK_BYTES + TAG_BYTES;
      if (left < TAG_BYTES) throw altered(this.file);
      const block = Buffer.alloc(last ? left : BLOCK_BYTES + TAG_BYTES);
      if ((await readFully(this.handle, block, at)) < block.byteLength) throw altered(this.file);
      at += block.byteLength;
      const nonce = nonceOf(index, last);
      const decipher = crypto.createDecipheriv(CIPHER, fileKey, nonce, { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.concat([this.header, nonce]));
      decipher.setAuthTag(block.subarray(block.byteLength - TAG_BYTES));
      const content = decipher.update(block.subarray(0, block.byteLength - TAG_BYTES));
      try {
        decipher.final();
      } catch {
        // SECURITY: `content` is dropped here; only an authenticated block is given.
        throw altered(this.file);
      }
      yield content;
    }
  }
}

/** Whether `file` is sealed. No key is needed, and a sealed file of an unknown version is one too. */
export async function isSealed(file: string): Promise<boolean | null> {
  try {
    const sealed = await SealedFile.open(file);
    await sealed?.close();
    return sealed !== null;
  } catch (err) {
    return err instanceof SealedFileError ? true : null;
  }
}

/** Why a file with no seal is not restored unless the person asks for it (MNE-001-975). */
export function unsealedRefusal(file: string): ValidationError {
  return new ValidationError({ key: 'backup.sealed.missing', params: { file } });
}

function altered(file: string): SealedFileError {
  return new SealedFileError('altered', { key: 'backup.sealed.altered', params: { file } });
}

/** Fills `into` from `position`; fewer bytes only when the file ends. */
async function readFully(handle: fs.promises.FileHandle, into: Buffer, position: number): Promise<number> {
  let read = 0;
  while (read < into.byteLength) {
    const { bytesRead } = await handle.read(into, read, into.byteLength - read, position + read);
    if (bytesRead === 0) break;
    read += bytesRead;
  }
  return read;
}
