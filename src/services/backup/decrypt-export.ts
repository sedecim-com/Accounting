import * as fs from 'node:fs';
import * as path from 'node:path';
import { ValidationError } from '../../utils/errors.js';
import { readBackupKey } from './backup-key.js';
import { SealedFile } from './sealed-file.js';

// ============================================================
// OPENING AN EXPORT (MNE-001-654)
//
// Nothing restores an export, so its recipient needs the file itself. This is
// the only door that gives the content of a sealed file, and only of an export:
// a backup goes to pg_restore through a pipe and never becomes a file.
//
// CONTRACT: the whole file is authenticated before `output` exists. `output` is
// written under its own name, 0600 and never over another file: it is the one
// copy that is not sealed, so it is where the person asked and nowhere else,
// and a failure takes it away.
// ============================================================

export interface DecryptedExport {
  file: string;
  output: string;
  bytes: number;
  /** Id of the key that opened it. */
  keyId: string;
}

export async function decryptExport(file: string, output: string): Promise<DecryptedExport> {
  if (!fs.existsSync(file)) throw new ValidationError({ key: 'backup.decrypt.missing', params: { file } });
  const exists = (): ValidationError => new ValidationError({ key: 'backup.sealed.exists', params: { file: output } });
  if (fs.existsSync(output)) throw exists();
  const folder = path.dirname(path.resolve(output));
  if (!fs.existsSync(folder)) throw new ValidationError({ key: 'backup.decrypt.no_folder', params: { folder } });

  const sealed = await SealedFile.open(file);
  if (!sealed) throw new ValidationError({ key: 'backup.decrypt.not_sealed', params: { file } });
  try {
    if (sealed.content !== 'export') throw new ValidationError({ key: 'backup.decrypt.is_backup', params: { file } });
    const key = readBackupKey(path.dirname(file), { key: 'backup.key.needed', params: { id: sealed.keyId } });
    try {
      await sealed.authenticate(key);
    } finally {
      key.wipe();
    }
    return { file, output, bytes: await writeOut(sealed, output, exists), keyId: sealed.keyId };
  } finally {
    await sealed.close();
  }
}

async function writeOut(sealed: SealedFile, output: string, exists: () => Error): Promise<number> {
  const handle = await fs.promises.open(output, 'wx', 0o600).catch((err: NodeJS.ErrnoException) => {
    throw err.code === 'EEXIST' ? exists() : err;
  });
  let bytes = 0;
  try {
    try {
      for await (const part of sealed.read()) {
        await handle.appendFile(part);
        bytes += part.byteLength;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (err) {
    fs.rmSync(output, { force: true });
    throw err;
  }
  return bytes;
}
