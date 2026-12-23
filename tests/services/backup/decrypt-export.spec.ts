import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readBackupKey } from '../../../src/services/backup/backup-key.js';
import { decryptExport } from '../../../src/services/backup/decrypt-export.js';
import { PgArchive } from '../../../src/services/backup/pg-archive.js';
import { SealedFile, writeSealedFile, type SealedContent } from '../../../src/services/backup/sealed-file.js';
import { useThrowawayBackupKey, type BackupKeyForTests } from '../../helpers/backup-key.js';

// ============================================================
// MNE-001-654 · `backup decrypt`: an export becomes a file again, or nothing
//
// CONTRACT: a refusal leaves no output, and an output that was already there
// stays as it was.
// ============================================================

let root: string;
let exports: string;
let output: string;
let mine: BackupKeyForTests;
const content = crypto.randomBytes(2_500_000);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemosine-decrypt-'));
  exports = path.join(root, 'exports');
  fs.mkdirSync(exports);
  output = path.join(root, 'out.ndjson');
  mine = useThrowawayBackupKey();
});
afterEach(() => {
  mine.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

async function sealed(kind: SealedContent = 'export'): Promise<string> {
  const target = path.join(exports, `x.${kind}`);
  const key = readBackupKey(exports, { key: 'backup.key.unset' });
  async function* source(): AsyncGenerator<Buffer> { yield content; }
  await writeSealedFile({ target, content: kind, key, source: source() }).finally(() => key.wipe());
  return target;
}

it('writes what went in, 0600, and says which key opened it', async () => {
  const file = await sealed();
  expect(await decryptExport(file, output)).toEqual({ file, output, bytes: content.byteLength, keyId: mine.keyId });
  expect(fs.readFileSync(output).equals(content)).toBe(true);
  expect(fs.statSync(output).mode & 0o777).toBe(0o600);
  expect(fs.readdirSync(root).sort()).toEqual(['exports', 'out.ndjson']);
});

describe('what is refused, with no output', () => {
  const refused = async (file: string, message: RegExp): Promise<void> => {
    await expect(decryptExport(file, output)).rejects.toThrow(message);
    expect(fs.existsSync(output)).toBe(false);
  };

  it('a backup, which is restored', async () => {
    await refused(await sealed('backup'), /is a backup of the whole installation.*mnemosine backup restore/);
  });

  it('a file with one byte changed in its last block', async () => {
    const file = await sealed();
    const bytes = fs.readFileSync(file);
    bytes[bytes.byteLength - 20] ^= 1;
    fs.writeFileSync(file, bytes);
    await refused(file, /incomplete or was changed/);
  });

  it('one made with another key, and one with no key set', async () => {
    const file = await sealed();
    const other = useThrowawayBackupKey();
    await refused(file, new RegExp(`opens with the key ${mine.keyId}, and BACKUP_KEY_FILE is the key ${other.keyId}`));
    other.restore();
    delete process.env.BACKUP_KEY_FILE;
    await refused(file, new RegExp(`opens only with the key ${mine.keyId}, and BACKUP_KEY_FILE is not set`));
  });

  it('one that is not sealed, and one that is not there', async () => {
    fs.writeFileSync(path.join(exports, 'plain'), '{"mnemosine":"exportacion-logica"}\n');
    await refused(path.join(exports, 'plain'), /is not encrypted: you can read it as it is/);
    await refused(path.join(exports, 'missing'), /There is no export/);
  });

  it('an output in a folder that does not exist', async () => {
    await expect(decryptExport(await sealed(), path.join(root, 'no', 'out'))).rejects.toThrow(/folder .*no does not exist/);
  });
});

it('an output that is already there is not touched', async () => {
  const file = await sealed();
  fs.writeFileSync(output, 'mine');
  await expect(decryptExport(file, output)).rejects.toThrow(/already exists/);
  expect(fs.readFileSync(output, 'utf8')).toBe('mine');
  // It is said first, before the key is asked for or the export is read.
  delete process.env.BACKUP_KEY_FILE;
  await expect(decryptExport(file, output)).rejects.toThrow(/already exists/);
});

it('a failure half-way takes the output away', async () => {
  const file = await sealed();
  const read = vi.spyOn(SealedFile.prototype, 'read').mockImplementation(async function* () {
    yield Buffer.from('the first part');
    throw new Error('disk gone');
  });
  await expect(decryptExport(file, output)).rejects.toThrow('disk gone');
  read.mockRestore();
  expect(fs.existsSync(output)).toBe(false);
});

it('an output that is a link to nowhere is not followed', async () => {
  const elsewhere = path.join(root, 'elsewhere');
  fs.symlinkSync(elsewhere, output);
  await expect(decryptExport(await sealed(), output)).rejects.toThrow(/already exists/);
  expect(fs.existsSync(elsewhere)).toBe(false);
  expect(fs.lstatSync(output).isSymbolicLink()).toBe(true);
});

it('an export is not taken for a backup by restore and verify --restore', async () => {
  await expect(PgArchive.open(await sealed(), false)).rejects.toThrow(/is an export of one firm, not a backup.*mnemosine backup decrypt/);
});
