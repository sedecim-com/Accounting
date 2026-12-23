import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BLOCK_BYTES,
  HEADER_BYTES,
  SealedFile,
  SealedFileError,
  TAG_BYTES,
  isSealed,
  writeSealedFile,
} from '../../../src/services/backup/sealed-file.js';
import { VaultKey } from '../../../src/services/vault/key-file.js';

// ============================================================
// MNE-001-653 · the sealed file: its format, and what does not open
//
// The keys are random and live in memory. `openByTheDocument` opens a file with
// nothing but the layout written in the header of sealed-file.ts, so a change
// of format that forgets the document, or the version, turns this red.
// ============================================================

const FRAME = BLOCK_BYTES + TAG_BYTES;
let dir: string;
let raw: Buffer;
let key: VaultKey;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemosine-sealed-'));
  raw = crypto.randomBytes(32);
  key = new VaultKey(Buffer.from(raw));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

async function* inPieces(content: Buffer, piece = 300_000): AsyncGenerator<Buffer> {
  for (let at = 0; at < content.byteLength; at += piece) yield content.subarray(at, at + piece);
}

async function sealed(name: string, content: Buffer, piece?: number): Promise<string> {
  const target = path.join(dir, name);
  await writeSealedFile({ target, content: 'backup', key, source: inPieces(content, piece) });
  return target;
}

async function opened(file: string, withKey = key): Promise<Buffer> {
  const f = (await SealedFile.open(file))!;
  try {
    await f.authenticate(withKey);
    const parts: Buffer[] = [];
    for await (const part of f.read()) parts.push(part);
    return Buffer.concat(parts);
  } finally {
    await f.close();
  }
}

const refusalOf = async (work: Promise<unknown>): Promise<string> => {
  const err = await work.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(SealedFileError);
  return (err as SealedFileError).reason;
};

/** The same file with its bytes changed by `change`. */
async function changed(from: string, change: (bytes: Buffer) => Buffer): Promise<string> {
  const file = path.join(dir, `changed-${crypto.randomUUID()}`);
  fs.writeFileSync(file, change(Buffer.from(fs.readFileSync(from))));
  return file;
}

function openByTheDocument(bytes: Buffer): Buffer {
  expect(bytes.toString('ascii', 0, 25)).toBe('MNEMOSINE-SEALED-FILE-V1\n');
  expect(bytes[25]).toBe(1);
  expect(bytes.toString('hex', 26, 34)).toBe(key.keyId);
  const header = bytes.subarray(0, 66);
  const fileKey = Buffer.from(crypto.hkdfSync('sha256', raw, bytes.subarray(34, 66), 'mnemosine-sealed-file:v1\0', 32));
  const parts: Buffer[] = [];
  for (let at = 66, n = 0; at < bytes.byteLength; n++) {
    const end = Math.min(at + 1024 * 1024 + 16, bytes.byteLength);
    const nonce = Buffer.alloc(12);
    nonce.writeUInt32BE(n, 7);
    nonce[11] = end === bytes.byteLength ? 1 : 0;
    const d = crypto.createDecipheriv('aes-256-gcm', fileKey, nonce);
    d.setAAD(Buffer.concat([header, nonce]));
    d.setAuthTag(bytes.subarray(end - 16, end));
    parts.push(d.update(bytes.subarray(at, end - 16)), d.final());
    at = end;
  }
  return Buffer.concat(parts);
}

describe('a sealed file and its key', () => {
  it.each([
    ['nothing', 0, 1],
    ['one byte', 1, 1],
    ['a block less one byte', BLOCK_BYTES - 1, 1],
    ['exactly one block', BLOCK_BYTES, 1],
    ['a block and one byte', BLOCK_BYTES + 1, 2],
    ['exactly two blocks', 2 * BLOCK_BYTES, 2],
    ['three blocks and a half', 3.5 * BLOCK_BYTES, 4],
  ])('gives back %s, and is what the format document says', async (_name, size, blocks) => {
    const content = crypto.randomBytes(size);
    const file = await sealed('x.dump', content);
    const bytes = fs.readFileSync(file);
    expect(bytes.byteLength).toBe(HEADER_BYTES + size + blocks * TAG_BYTES);
    expect((await opened(file)).equals(content)).toBe(true);
    expect(openByTheDocument(bytes).equals(content)).toBe(true);
  });

  it('does not depend on how the content arrives', async () => {
    const content = crypto.randomBytes(2 * BLOCK_BYTES + 77);
    for (const piece of [BLOCK_BYTES, 3 * BLOCK_BYTES, 65_537]) {
      expect((await opened(await sealed(`p${piece}`, content, piece))).equals(content)).toBe(true);
    }
  });

  it('reports its size and hash, belongs to one user, and holds none of the text', async () => {
    const target = path.join(dir, 'x.dump');
    const written = await writeSealedFile({
      target, content: 'backup', key, source: inPieces(Buffer.from('a line of the ledger\n'.repeat(5000))),
    });
    const bytes = fs.readFileSync(target);
    expect(written).toEqual({ bytes: bytes.byteLength, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(bytes.includes('ledger')).toBe(false);
    expect(bytes.includes(raw)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['x.dump']);
  });

  it('the same content twice gives two files with nothing in common: each has its own salt and key', async () => {
    const content = crypto.randomBytes(1000);
    const [a, b] = [fs.readFileSync(await sealed('a', content)), fs.readFileSync(await sealed('b', content))];
    expect(a.subarray(34, 66).equals(b.subarray(34, 66))).toBe(false);
    expect(a.subarray(HEADER_BYTES).equals(b.subarray(HEADER_BYTES))).toBe(false);
  });

  it('a file that is not sealed is told apart, whatever it holds', async () => {
    for (const content of ['', 'M', 'PGDMP and the rest', '{"mnemosine":"exportacion-logica"}']) {
      const file = path.join(dir, 'plain');
      fs.writeFileSync(file, content);
      expect(await SealedFile.open(file)).toBeNull();
      expect(await isSealed(file)).toBe(false);
    }
    expect(await isSealed(await sealed('x', Buffer.from('x')))).toBe(true);
  });
});

describe('what does not open', () => {
  let file: string;
  beforeEach(async () => { file = await sealed('x.dump', crypto.randomBytes(2 * BLOCK_BYTES + 5000)); });

  it('another key, naming both by their ids', async () => {
    const other = new VaultKey(crypto.randomBytes(32));
    const err = await opened(file, other).catch((e: SealedFileError) => e);
    expect(err).toMatchObject({ reason: 'other-key' });
    expect((err as SealedFileError).message).toContain(key.keyId);
    expect((err as SealedFileError).message).toContain(other.keyId);
  });

  it('another key, also when the header is rewritten to name it', async () => {
    const other = new VaultKey(crypto.randomBytes(32));
    const forged = await changed(file, (b) => { b.write(other.keyId, 26, 'hex'); return b; });
    expect(await refusalOf(opened(forged, other))).toBe('altered');
  });

  it.each([
    ['its salt', () => 34],
    ['the first byte of content', () => HEADER_BYTES],
    ['the tag of a block', () => HEADER_BYTES + BLOCK_BYTES + 3],
    ['a block in the middle', () => HEADER_BYTES + FRAME + 70_000],
    ['the last byte', (size: number) => size - 1],
  ])('one bit changed in %s', async (_name, place) => {
    const bad = await changed(file, (b) => { b[place(b.byteLength)] ^= 1; return b; });
    expect(await refusalOf(opened(bad))).toBe('altered');
  });

  it.each([
    ['at the edge of a block', HEADER_BYTES + 2 * FRAME],
    ['at the edge of the first block', HEADER_BYTES + FRAME],
    ['inside a block', HEADER_BYTES + FRAME + 9000],
    ['a few bytes into a block', HEADER_BYTES + FRAME + 5],
    ['right after the header', HEADER_BYTES],
    ['inside the header', 40],
  ])('cut %s', async (_name, at) => {
    expect(await refusalOf(opened(await changed(file, (b) => b.subarray(0, at))))).toBe('altered');
  });

  it('with something after its end', async () => {
    for (const extra of [Buffer.from('x'), crypto.randomBytes(FRAME)]) {
      expect(await refusalOf(opened(await changed(file, (b) => Buffer.concat([b, extra]))))).toBe('altered');
    }
  });

  it('with its blocks in another order, or one repeated, or one of another file of the same key', async () => {
    const block = (b: Buffer, n: number): Buffer => b.subarray(HEADER_BYTES + n * FRAME, HEADER_BYTES + (n + 1) * FRAME);
    const other = fs.readFileSync(await sealed('y.dump', crypto.randomBytes(2 * BLOCK_BYTES + 5000)));
    for (const blocks of [
      (b: Buffer) => [block(b, 1), block(b, 0), block(b, 2)],
      (b: Buffer) => [block(b, 0), block(b, 0), block(b, 1), block(b, 2)],
      (b: Buffer) => [block(b, 0), block(other, 1), block(b, 2)],
    ]) {
      const bad = await changed(file, (b) => Buffer.concat([b.subarray(0, HEADER_BYTES), ...blocks(b)]));
      expect(await refusalOf(opened(bad))).toBe('altered');
    }
  });

  it('of a version or a content this program does not know', async () => {
    const version = await changed(file, (b) => { b.write('V2', 22); return b; });
    const content = await changed(file, (b) => { b[25] = 250; return b; });
    expect(await refusalOf(opened(version))).toBe('unknown-format');
    expect(await refusalOf(opened(content))).toBe('unknown-format');
    expect(await isSealed(version)).toBe(true);
  });

  it('and nothing of it is given before the whole file is checked', async () => {
    const bad = await changed(file, (b) => { b[b.byteLength - 1] ^= 1; return b; });
    const f = (await SealedFile.open(bad))!;
    await expect(f.authenticate(key)).rejects.toBeInstanceOf(SealedFileError);
    expect(() => f.read()).toThrow(/before authenticate/);
    await f.close();
  });

  it('a file changed after it was checked stops with an error, not with other content', async () => {
    const f = (await SealedFile.open(file))!;
    await f.authenticate(key);
    const fd = fs.openSync(file, 'r+');
    fs.writeSync(fd, Buffer.from([1, 2, 3, 4]), 0, 4, HEADER_BYTES + FRAME + 10);
    fs.closeSync(fd);
    const given: Buffer[] = [];
    expect(await refusalOf((async () => { for await (const part of f.read()) given.push(part); })())).toBe('altered');
    expect(given).toHaveLength(1);
    await f.close();
  });
});

describe('a write that does not end leaves nothing', () => {
  const target = (): string => path.join(dir, 'x.dump');
  const write = (source: AsyncIterable<Buffer>, complete?: () => Promise<void>) =>
    writeSealedFile({ target: target(), content: 'backup', key, source, complete });

  it('when the source breaks half-way', async () => {
    let seen: string[] = [];
    async function* breaking(): AsyncGenerator<Buffer> {
      yield crypto.randomBytes(3 * BLOCK_BYTES);
      seen = fs.readdirSync(dir);
      throw new Error('the source broke');
    }
    await expect(write(breaking())).rejects.toThrow('the source broke');
    // While it was being written it had another name, and nobody else could read it.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^\.x\.dump\..*\.tmp$/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('when the source ends without giving everything', async () => {
    let onDisk = Buffer.alloc(0);
    await expect(
      write(inPieces(crypto.randomBytes(BLOCK_BYTES + 10)), async () => {
        onDisk = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]));
        throw new Error('it was not everything');
      })
    ).rejects.toThrow('it was not everything');
    // It was asked before the last block, so what was on disk could not pass for a whole file.
    expect(onDisk.byteLength).toBe(HEADER_BYTES + FRAME);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('and never writes over a file that exists', async () => {
    fs.writeFileSync(target(), 'the earlier one');
    let asked = false;
    async function* source(): AsyncGenerator<Buffer> { asked = true; yield Buffer.from('new'); }
    await expect(write(source())).rejects.toThrow(/already exists/);
    expect(asked, 'it is refused before anything is read').toBe(false);
    expect(fs.readFileSync(target(), 'utf8')).toBe('the earlier one');
    expect(fs.readdirSync(dir)).toEqual(['x.dump']);
  });
});

it('the memory it takes does not grow with the file', async () => {
  const size = 512;
  const piece = crypto.randomBytes(BLOCK_BYTES);
  const start = process.memoryUsage().arrayBuffers;
  let peak = 0;
  const look = (): void => { peak = Math.max(peak, process.memoryUsage().arrayBuffers - start); };
  async function* long(): AsyncGenerator<Buffer> {
    for (let i = 0; i < size; i++) { look(); yield piece; }
  }
  const target = path.join(dir, 'long.dump');
  await writeSealedFile({ target, content: 'backup', key, source: long() });
  const f = (await SealedFile.open(target))!;
  await f.authenticate(key);
  let read = 0;
  for await (const part of f.read()) { read += part.byteLength; look(); }
  await f.close();
  expect(read).toBe(size * BLOCK_BYTES);
  // Freed blocks wait for the collector, so the limit is a fraction of the file, not one block.
  expect(peak).toBeLessThan((size / 2) * BLOCK_BYTES);
}, 60_000);
