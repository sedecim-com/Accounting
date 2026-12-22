import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SealedFile } from '../../src/services/backup/sealed-file.js';
import { createKeyFile, readKeyFile } from '../../src/services/vault/key-file.js';

export interface BackupKeyForTests {
  file: string;
  keyId: string;
  /** Puts back the previous BACKUP_KEY_FILE and deletes the key. */
  restore: () => void;
}

/** A random key in a folder of its own, set as BACKUP_KEY_FILE. It lives as long as the spec. */
export function useThrowawayBackupKey(): BackupKeyForTests {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemosine-backup-key-'));
  const file = path.join(dir, 'backup.key');
  const { keyId } = createKeyFile({ out: file });
  const previous = process.env.BACKUP_KEY_FILE;
  process.env.BACKUP_KEY_FILE = file;
  return {
    file,
    keyId,
    restore: () => {
      if (previous === undefined) delete process.env.BACKUP_KEY_FILE;
      else process.env.BACKUP_KEY_FILE = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** What a sealed file holds, for a spec that looks inside. Throws when it is not sealed or not with that key. */
export async function contentOfSealed(file: string, keyFile: string): Promise<Buffer> {
  const sealed = (await SealedFile.open(file))!;
  const key = readKeyFile({ keyFile, dataDir: path.dirname(path.resolve(file)) });
  try {
    await sealed.authenticate(key);
    const parts: Buffer[] = [];
    for await (const part of sealed.read()) parts.push(part);
    return Buffer.concat(parts);
  } finally {
    key.wipe();
    await sealed.close();
  }
}
