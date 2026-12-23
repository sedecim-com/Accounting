import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pg from 'pg';
import { closeDatabase, query } from '../../src/database/connection.js';
import {
  crearRespaldo,
  listarRespaldos,
  restaurarRespaldo,
  verificarRespaldo,
  type ResultadoRespaldo,
} from '../../src/services/backup/backup-service.js';
import { createKeyFile } from '../../src/services/vault/key-file.js';
import { contentOfSealed, useThrowawayBackupKey, type BackupKeyForTests } from '../helpers/backup-key.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

/**
 * A BACKUP FILE IS SEALED WITH THE OPERATOR'S KEY (MNE-001-653).
 *
 * With the real pg_dump and pg_restore: what the file holds, what opens it, what
 * does not, and that a refusal leaves neither a file nor a database behind. The
 * format itself is measured in tests/services/backup/sealed-file.spec.ts.
 */

const WITNESS = `witness-${randomUUID()}`;
let f: Fixture;
let root: string;
let backups: string;
let mine: BackupKeyForTests;
let backup: ResultadoRespaldo;

const databases = async (): Promise<string[]> =>
  (await query<{ datname: string }>('SELECT datname FROM pg_database ORDER BY 1')).rows.map((r) => r.datname);

const at = (database: string): string => {
  const u = new URL(process.env.DATABASE_URL as string);
  u.pathname = `/${database}`;
  return u.toString();
};

async function on<T extends pg.QueryResultRow>(database: string, sql: string, values: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: at(database) });
  await c.connect();
  try {
    return (await c.query<T>(sql, values)).rows;
  } finally {
    await c.end();
  }
}

/** Restores into a new database, looks for the witness in it, and deletes it. */
async function restoredWitness(file: string, options?: { allowUnsealed: boolean }): Promise<{ sealed: boolean; witness: string[] }> {
  const database = `mnem_653_${randomUUID().slice(0, 8)}`;
  try {
    const r = await restaurarRespaldo(file, database, options);
    const rows = await on<{ name: string }>(database, 'SELECT company_name AS name FROM customers WHERE company_name = $1', [WITNESS]);
    return { sealed: r.sealed, witness: rows.map((x) => x.name) };
  } finally {
    await on('postgres', `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  }
}

beforeAll(async () => {
  mine = useThrowawayBackupKey();
  f = await crearInquilino('Sealed backup');
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES (gen_random_uuid(), $1, 'C-653', $2, 'MXN', $3)`,
    [f.entityId, WITNESS, f.userId]
  );
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemosine-653-'));
  backups = path.join(root, 'backups');
  backup = await crearRespaldo({ destino: backups, nombre: 'sealed' });
}, 180_000);

afterAll(async () => {
  mine.restore();
  fs.rmSync(root, { recursive: true, force: true });
  await closeDatabase();
});

describe('the file', () => {
  it('holds no text of a table nor a name of the schema, and pg_restore does not read it by itself', () => {
    const bytes = fs.readFileSync(backup.archivo);
    for (const text of [WITNESS, 'customers', 'CREATE TABLE', 'PGDMP']) expect(bytes.includes(text), text).toBe(false);
    expect(spawnSync('pg_restore', ['--list', backup.archivo], { encoding: 'utf8' }).status).not.toBe(0);
  });

  it('holds, for whoever has the key, the whole dump', async () => {
    const plain = path.join(root, 'opened');
    fs.writeFileSync(plain, await contentOfSealed(backup.archivo, mine.file));
    const text = execFileSync('pg_restore', ['--file=-', plain], { encoding: 'utf8', maxBuffer: 1024 ** 3 });
    fs.rmSync(plain);
    expect(text).toContain(WITNESS);
  });

  it('and its manifest belong to one user, and nothing else is left in the folder', () => {
    expect(fs.readdirSync(backups).sort()).toEqual([path.basename(backup.archivo), path.basename(backup.manifiestoEn)]);
    for (const file of [backup.archivo, backup.manifiestoEn]) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('the manifest names the key by its id and never carries it', () => {
    const manifest = fs.readFileSync(backup.manifiestoEn, 'utf8');
    const material = fs.readFileSync(mine.file).subarray(-32);
    expect(JSON.parse(manifest)).toMatchObject({ formato: 2, encryption: { keyId: mine.keyId } });
    for (const form of ['hex', 'base64', 'latin1'] as const) expect(manifest).not.toContain(material.toString(form));
  });
});

describe('with its key', () => {
  it('verify restores it and runs the ledger checks', async () => {
    const r = await verificarRespaldo(backup.archivo);
    expect(r).toMatchObject({ restauro: true, integro: true, sealed: true });
    expect(r.entidadesRevisadas).toBeGreaterThan(0);
  }, 180_000);

  it('what pg_restore says of a row reaches the operator and not the manifest, which says it did not restore', async () => {
    const bin = path.join(root, 'noted');
    fs.mkdirSync(bin);
    const real = execFileSync('sh', ['-c', 'command -v pg_restore'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(bin, 'pg_restore'), `#!/bin/sh\n'${real}' "$@" 2>/dev/null\necho 'DETAIL: Key (tax_id)=(XAXX010101000)' >&2\nexit 1\n`, { mode: 0o755 });
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      expect((await verificarRespaldo(backup.archivo)).detalle).toContain('XAXX010101000');
    } finally {
      process.env.PATH = saved;
    }
    expect(JSON.parse(fs.readFileSync(backup.manifiestoEn, 'utf8'))).toMatchObject({ verificacion: { restauro: false } });
    expect(fs.readFileSync(backup.manifiestoEn, 'utf8')).not.toContain('XAXX010101000');
  }, 180_000);

  it('restore brings back what was written', async () => {
    expect(await restoredWitness(backup.archivo)).toEqual({ sealed: true, witness: [WITNESS] });
  }, 180_000);

  it('it also restores when its manifest is lost: the file says what it is', async () => {
    const alone = path.join(root, 'alone.dump');
    fs.copyFileSync(backup.archivo, alone);
    expect(await restoredWitness(alone)).toEqual({ sealed: true, witness: [WITNESS] });
  }, 180_000);
});

describe('what is refused leaves neither a file nor a database', () => {
  it('another key, no key, or a file that was changed or cut', async () => {
    const before = await databases();
    const refused = async (file: string, message: RegExp): Promise<void> => {
      await expect(verificarRespaldo(file)).rejects.toThrow(message);
      await expect(restaurarRespaldo(file, 'mnem_653_never')).rejects.toThrow(message);
    };
    const other = useThrowawayBackupKey();
    await refused(backup.archivo, new RegExp(`opens with the key ${mine.keyId}.*is the key ${other.keyId}`));
    other.restore();

    delete process.env.BACKUP_KEY_FILE;
    await refused(backup.archivo, new RegExp(`opens only with the key ${mine.keyId}`));
    process.env.BACKUP_KEY_FILE = mine.file;

    const bytes = fs.readFileSync(backup.archivo);
    const bad = path.join(root, 'bad.dump');
    fs.writeFileSync(bad, bytes.subarray(0, bytes.byteLength - 1000));
    await refused(bad, /incomplete or was changed/);
    bytes[Math.floor(bytes.byteLength / 2)] ^= 1;
    fs.writeFileSync(bad, bytes);
    await refused(bad, /incomplete or was changed/);
    expect(await databases()).toEqual(before);
  }, 120_000);

  it('without a key no backup is made, and the folder is not even created', async () => {
    delete process.env.BACKUP_KEY_FILE;
    const folder = path.join(root, 'none');
    try {
      await expect(crearRespaldo({ destino: folder })).rejects.toThrow(/nothing was written: BACKUP_KEY_FILE is not set/);
    } finally {
      process.env.BACKUP_KEY_FILE = mine.file;
    }
    expect(fs.existsSync(folder)).toBe(false);
  });

  it('nor with the key of the vault, which is another one', async () => {
    const saved = { b: process.env.VAULT_BACKEND, d: process.env.VAULT_DIR, k: process.env.VAULT_KEY_FILE };
    fs.mkdirSync(path.join(root, 'keys'));
    const vaultKey = path.join(root, 'keys', 'vault.key');
    createKeyFile({ out: vaultKey });
    Object.assign(process.env, {
      VAULT_BACKEND: 'local-file', VAULT_DIR: path.join(root, 'vault'), VAULT_KEY_FILE: vaultKey, BACKUP_KEY_FILE: vaultKey,
    });
    try {
      await expect(crearRespaldo({ destino: path.join(root, 'none') })).rejects.toThrow(/is the key of the vault/);
    } finally {
      for (const [name, value] of [['VAULT_BACKEND', saved.b], ['VAULT_DIR', saved.d], ['VAULT_KEY_FILE', saved.k]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      process.env.BACKUP_KEY_FILE = mine.file;
    }
  });

  it('a pg_dump that fails in the middle of the real dump leaves the folder as it was', async () => {
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const real = execFileSync('sh', ['-c', 'command -v pg_dump'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(bin, 'pg_dump'), `#!/bin/sh\n'${real}' "$@" | head -c 200000\necho 'server closed the connection' >&2\nexit 1\n`, { mode: 0o755 });
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      await expect(crearRespaldo({ destino: backups, nombre: 'half' })).rejects.toThrow(/server closed the connection/);
    } finally {
      process.env.PATH = saved;
    }
    expect(fs.readdirSync(backups)).toHaveLength(2);
  }, 60_000);
});

describe('a dump made before backups were sealed', () => {
  let earlier: string;
  beforeAll(() => {
    earlier = path.join(root, 'earlier', 'earlier.dump');
    fs.mkdirSync(path.dirname(earlier));
    execFileSync('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--file', earlier, '--dbname', process.env.DATABASE_URL as string]);
  });

  it('still verifies and restores when the person allows it, with no key at all, and the result says it is not sealed', async () => {
    delete process.env.BACKUP_KEY_FILE;
    try {
      expect(await verificarRespaldo(earlier, { allowUnsealed: true })).toMatchObject({ restauro: true, sealed: false });
      expect(await restoredWitness(earlier, { allowUnsealed: true })).toEqual({ sealed: false, witness: [WITNESS] });
    } finally {
      process.env.BACKUP_KEY_FILE = mine.file;
    }
    expect((await listarRespaldos(path.dirname(earlier)))[0].sealed).toBe(false);
    expect((await listarRespaldos(backups))[0].sealed).toBe(true);
  }, 240_000);

  it('is refused without that word: the error names the file and the option, and pg_restore never starts', async () => {
    const bin = path.join(root, 'watched');
    const started = path.join(root, 'started');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'pg_restore'), `#!/bin/sh\necho x >> '${started}'\nexit 1\n`, { mode: 0o755 });
    const saved = process.env.PATH;
    const before = await databases();
    process.env.PATH = `${bin}:${saved}`;
    try {
      for (const act of [() => verificarRespaldo(earlier), () => restaurarRespaldo(earlier, 'mnem_653_never')]) {
        await expect(act()).rejects.toThrow(/earlier\.dump has no seal.*--allow-unsealed/);
      }
    } finally {
      process.env.PATH = saved;
    }
    expect(fs.existsSync(started)).toBe(false);
    expect(await databases()).toEqual(before);
  });

  it('is refused in the place of a sealed one, also with that word', async () => {
    const swapped = path.join(root, 'earlier', path.basename(backup.archivo));
    fs.copyFileSync(earlier, swapped);
    fs.copyFileSync(backup.manifiestoEn, path.join(root, 'earlier', path.basename(backup.manifiestoEn)));
    await expect(restaurarRespaldo(swapped, 'mnem_653_never', { allowUnsealed: true })).rejects.toThrow(/says it is sealed, and it is not/);
    await expect(verificarRespaldo(swapped, { allowUnsealed: true })).rejects.toThrow(/says it is sealed, and it is not/);
  });
});
