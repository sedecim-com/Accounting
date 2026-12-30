import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readBackupKey } from '../../../src/services/backup/backup-key.js';
import { PgArchive, dumpSealed, type Ended } from '../../../src/services/backup/pg-archive.js';
import { VaultKey, createKeyFile } from '../../../src/services/vault/key-file.js';
import { useThrowawayBackupKey, type BackupKeyForTests } from '../../helpers/backup-key.js';

// ============================================================
// MNE-001-653 · pg_dump and pg_restore behind pipes, and the key they need
//
// Both programs are doubles, small scripts first in PATH: what is measured is
// what this side does when they fail, stop early or never start. The real ones
// run in tests/integration/s3-sealed-backup.int.spec.ts.
// ============================================================

let root: string;
let backups: string;
let received: string;
let env: NodeJS.ProcessEnv;
let mine: BackupKeyForTests;

function program(name: 'pg_dump' | 'pg_restore', script: string): void {
  fs.writeFileSync(path.join(root, 'bin', name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemosine-archive-'));
  backups = path.join(root, 'backups');
  received = path.join(root, 'received');
  fs.mkdirSync(path.join(root, 'bin'));
  fs.mkdirSync(backups);
  env = { ...process.env, PATH: `${path.join(root, 'bin')}:${process.env.PATH}` };
  mine = useThrowawayBackupKey();
});
afterEach(() => {
  mine.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

const target = (): string => path.join(backups, 'x.dump');
const refusal = (e: Ended): Error => new Error(`pg_dump: ${e.code}/${e.signal} ${e.stderr.trim()}`);
async function dump(over: NodeJS.ProcessEnv = env): Promise<unknown> {
  const key = readBackupKey(backups, { key: 'backup.key.unset' });
  return dumpSealed([], over, { target: target(), key, refusal }).finally(() => key.wipe());
}
async function restore(): Promise<Ended> {
  const archive = await PgArchive.open(target(), false);
  try {
    return await archive.restore([], env);
  } finally {
    await archive.close();
  }
}

describe('a pg_dump that does not end well leaves no file', () => {
  it.each([
    ['fails after writing megabytes', 'head -c 3000000 /dev/zero; echo "connection lost" >&2; exit 1', /^pg_dump: 1\/null connection lost$/],
    ['is killed after writing megabytes', 'head -c 3000000 /dev/zero; kill -9 $$', /^pg_dump: null\/SIGKILL/],
    ['fails without writing', 'echo "no such database" >&2; exit 1', /no such database/],
  ])('when it %s', async (_name, script, message) => {
    program('pg_dump', script);
    await expect(dump()).rejects.toThrow(message);
    expect(fs.readdirSync(backups)).toEqual([]);
  });

  it('when it is not installed', async () => {
    await expect(dump({ ...env, PATH: path.join(root, 'nowhere') })).rejects.toThrow('pg_dump: ENOENT/null');
    expect(fs.readdirSync(backups)).toEqual([]);
  });

  it('and one that cannot be written stops pg_dump instead of waiting for it', async () => {
    program('pg_dump', 'while :; do head -c 1000000 /dev/zero || exit 1; done');
    fs.rmSync(backups, { recursive: true });
    await expect(dump()).rejects.toThrow(/ENOENT/);
  });
});

describe('pg_restore reads what pg_dump wrote', () => {
  const content = crypto.randomBytes(2_500_000);
  beforeEach(() => {
    fs.writeFileSync(path.join(root, 'content'), content);
    program('pg_dump', `cat '${path.join(root, 'content')}'`);
    program('pg_restore', `cat > '${received}'; echo listed; echo noted >&2; exit 3`);
  });

  it('whole and through its input, with what it said and how it ended', async () => {
    await dump();
    expect(fs.readFileSync(target()).includes(content.subarray(1000, 1064))).toBe(false);
    expect(await restore()).toEqual({ code: 3, signal: null, stdout: 'listed\n', stderr: 'noted\n' });
    expect(fs.readFileSync(received).equals(content)).toBe(true);
  });

  it('one that stops reading early is not an error of the backup', async () => {
    await dump();
    program('pg_restore', 'head -c 10; exit 0');
    expect(await restore()).toMatchObject({ code: 0, signal: null });
  });

  it('is not started for a file that was changed, cut, or made with another key', async () => {
    await dump();
    const good = fs.readFileSync(target());
    // One bit turned: a fixed byte in its place is the same byte once in 256 dumps, and then nothing was changed.
    const changed = Buffer.from(good);
    changed[2_000_000] ^= 1;
    for (const bad of [good.subarray(0, good.byteLength - 1), changed]) {
      fs.writeFileSync(target(), bad);
      await expect(restore()).rejects.toMatchObject({ reason: 'altered' });
    }
    fs.writeFileSync(target(), good);
    const other = useThrowawayBackupKey();
    await expect(restore()).rejects.toMatchObject({ reason: 'other-key' });
    other.restore();
    expect(fs.existsSync(received)).toBe(false);
  });

  it('is stopped, with an error, when the file changes while it reads', async () => {
    await dump();
    const ended = path.join(root, 'ended');
    program('pg_restore', `cat > /dev/null; touch '${ended}'`);
    const archive = await PgArchive.open(target(), false);
    const fd = fs.openSync(target(), 'r+');
    fs.writeSync(fd, Buffer.from('changed'), 0, 7, 1_500_000);
    fs.closeSync(fd);
    await expect(archive.restore([], env)).rejects.toMatchObject({ reason: 'altered' });
    expect(fs.existsSync(ended), 'it never took the cut for the end of the backup').toBe(false);
    await archive.close();
  });

  it('a dump that is not sealed goes to it by name; if its manifest says it is sealed, it is refused', async () => {
    fs.writeFileSync(target(), content);
    program('pg_restore', `cp "$1" '${received}'`);
    const archive = await PgArchive.open(target(), false);
    expect(archive.sealed).toBe(false);
    expect((await archive.restore([], env)).code).toBe(0);
    expect(fs.readFileSync(received).equals(content)).toBe(true);
    await expect(PgArchive.open(target(), true)).rejects.toThrow(/says it is sealed, and it is not/);
  });

  it('without BACKUP_KEY_FILE it says which key opens the file', async () => {
    await dump();
    delete process.env.BACKUP_KEY_FILE;
    await expect(restore()).rejects.toThrow(`opens only with the key ${mine.keyId}`);
  });
});

describe('the key of the backups', () => {
  const read = (dir = backups): VaultKey => readBackupKey(dir, { key: 'backup.key.unset' });

  it('is the one BACKUP_KEY_FILE names; without it, the message says how to create it and what losing it means', () => {
    expect(read().keyId).toBe(mine.keyId);
    delete process.env.BACKUP_KEY_FILE;
    expect(() => read()).toThrow(/mnemosine vault key create --output .*backup\.key[\s\S]*If you lose it, you lose every backup/);
    process.env.BACKUP_KEY_FILE = '';
    expect(() => read()).toThrow(/nothing was written/);
  });

  it('is refused inside the folder of the backups, around it, or named by a relative path', () => {
    const inside = path.join(backups, 'k.key');
    createKeyFile({ out: inside });
    process.env.BACKUP_KEY_FILE = inside;
    expect(() => read()).toThrow(/must live apart from the backups/);
    createKeyFile({ out: path.join(root, 'k.key') });
    process.env.BACKUP_KEY_FILE = path.join(root, 'k.key');
    expect(() => read()).toThrow(/must live apart from the backups/);
    // The folder does not exist yet, and is given as the default one is: relative.
    expect(() => read(path.relative(process.cwd(), path.join(root, 'later')))).toThrow(/must live apart/);
    process.env.BACKUP_KEY_FILE = 'backup.key';
    expect(() => read()).toThrow(/must be an absolute path/);
  });

  it('is refused when it is missing, open to others or not a key, and never quoted', () => {
    process.env.BACKUP_KEY_FILE = path.join(root, 'elsewhere', 'gone.key');
    expect(() => read()).toThrow(/does not exist[\s\S]*a new key does not open the earlier backups/);
    process.env.BACKUP_KEY_FILE = mine.file;
    fs.chmodSync(mine.file, 0o640);
    expect(() => read()).toThrow(/chmod 600/);
    fs.chmodSync(mine.file, 0o600);
    fs.writeFileSync(mine.file, 'SOMETHING-ELSE');
    let message = '';
    try { read(); } catch (err) { message = (err as Error).message; }
    expect(message).toMatch(/not a Mnemosine vault key/);
    expect(message).not.toContain('SOMETHING-ELSE');
  });
});
