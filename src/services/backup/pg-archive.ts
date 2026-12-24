import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ValidationError } from '../../utils/errors.js';
import { readBackupKey } from './backup-key.js';
import { SealedFile, writeSealedFile } from './sealed-file.js';
import type { VaultKey } from '../vault/key-file.js';

// ============================================================
// pg_dump and pg_restore through pipes (MNE-001-653)
//
// The content of a sealed backup only exists inside these pipes: pg_dump writes
// into the one that seals, and pg_restore reads from the one that opens. There
// is no temporary file with it.
//
// CONTRACT: a pipe says less than a file, and both sides are watched for it.
// The end of a pipe looks the same when pg_dump failed half-way, so its exit
// code is read before the last block is sealed. And pg_restore is only started
// once the whole file has been authenticated.
// ============================================================

/** How a child process ended. `code` is ENOENT when the program is not installed. */
export interface Ended {
  code: number | string | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

function ending(child: ChildProcess, options: { keepStdout: boolean }): Promise<Ended> {
  let stdout = '';
  let stderr = '';
  if (options.keepStdout) child.stdout?.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
  child.stderr?.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
  return new Promise((resolve) => {
    child.on('error', (err: NodeJS.ErrnoException) => resolve({ code: err.code ?? null, signal: null, stdout, stderr }));
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

/**
 * Dumps into `target`, sealed with `key`. `refusal` turns a pg_dump that did
 * not end well into the error to throw; nothing is left on disk then.
 */
export async function dumpSealed(
  args: string[],
  env: NodeJS.ProcessEnv,
  opts: { target: string; key: VaultKey; refusal: (e: Ended) => Error }
): Promise<{ bytes: number; sha256: string }> {
  const child = spawn('pg_dump', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const ended = ending(child, { keepStdout: false });
  try {
    return await writeSealedFile({
      target: opts.target,
      content: 'backup',
      key: opts.key,
      source: child.stdout,
      complete: async () => {
        const e = await ended;
        if (e.code !== 0) throw opts.refusal(e);
      },
    });
  } catch (err) {
    child.kill();
    const e = await ended;
    // A program that never started also breaks the pipe: its cause is the useful one.
    throw e.code === 'ENOENT' ? opts.refusal(e) : err;
  }
}

/**
 * A backup ready for pg_restore: a sealed one already authenticated, or a dump
 * made before backups were sealed, which pg_restore reads by itself.
 */
export class PgArchive {
  private constructor(
    readonly file: string,
    private readonly sealedFile: SealedFile | null
  ) {}

  /** `mustBeSealed`: its manifest says that it is, so a plain file in its place is refused. */
  static async open(file: string, mustBeSealed: boolean): Promise<PgArchive> {
    const sealed = await SealedFile.open(file);
    if (!sealed) {
      if (mustBeSealed) throw new ValidationError({ key: 'backup.sealed.expected', params: { file } });
      return new PgArchive(file, null);
    }
    try {
      if (sealed.content !== 'backup') throw new ValidationError({ key: 'backup.sealed.not_a_backup', params: { file } });
      const key = readBackupKey(path.dirname(file), { key: 'backup.key.needed', params: { id: sealed.keyId } });
      try {
        await sealed.authenticate(key);
      } finally {
        key.wipe();
      }
      return new PgArchive(file, sealed);
    } catch (err) {
      await sealed.close();
      throw err;
    }
  }

  get sealed(): boolean {
    return this.sealedFile !== null;
  }

  async close(): Promise<void> {
    await this.sealedFile?.close();
  }

  /**
   * Runs pg_restore over this backup and says how it ended; that is for the
   * caller to judge. It throws only when the backup itself stops being readable.
   */
  async restore(args: string[], environment: NodeJS.ProcessEnv): Promise<Ended> {
    // In English whatever the machine speaks: restore-outcome.ts reads its words.
    const env = { ...environment, LC_ALL: 'C' };
    if (!this.sealedFile) {
      return ending(spawn('pg_restore', [...args, this.file], { env, stdio: ['ignore', 'pipe', 'pipe'] }), { keepStdout: true });
    }
    const child = spawn('pg_restore', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const ended = ending(child, { keepStdout: true });
    const unreadable: unknown[] = [];
    const content = this.sealedFile.read();
    const watched = async function* (): AsyncGenerator<Buffer> {
      try {
        yield* content;
      } catch (err) {
        // Before the pipe closes, so that pg_restore does not take it for the end.
        unreadable.push(err);
        child.kill('SIGKILL');
        throw err;
      }
    };
    // A pipe that pg_restore closes early is normal: with --file it stops at the
    // table of contents, and one that fails says why when it ends.
    await pipeline(watched(), child.stdin).catch(() => undefined);
    const e = await ended;
    if (unreadable.length > 0) throw unreadable[0];
    return e;
  }
}
