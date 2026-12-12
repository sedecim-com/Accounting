import { describe, it, expect, vi } from 'vitest';
import type pg from 'pg';
import {
  archiveSourceFile,
  sourceFileOf,
  sourceText,
} from '../../src/services/accounting/source-file-archive.js';

// MNE-001-954 (#1078): the fingerprint is the file's, and the archive writes
// inside the caller's transaction, once per file.

/** sha256("abc"), FIPS 180-2 appendix B.1. */
const SHA_ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

describe('sourceFileOf', () => {
  it('fingerprints the bytes as sha256sum does', () => {
    expect(sourceFileOf(Buffer.from('abc'))).toEqual({ bytes: Buffer.from('abc'), sha256: SHA_ABC });
  });

  it('takes a string as its UTF-8 bytes', () => {
    const f = sourceFileOf('Bajío');
    expect(f.bytes).toEqual(Buffer.from([0x42, 0x61, 0x6a, 0xc3, 0xad, 0x6f]));
    expect(f.sha256).toBe(sourceFileOf(Buffer.from('Bajío', 'utf8')).sha256);
  });

  it('keeps bytes that are not UTF-8 as they came: the fingerprint is the file on disk', () => {
    // «í» in ISO-8859-1. Decoding it and encoding it back would change it.
    const latin1 = Buffer.from([0x42, 0x61, 0x6a, 0xed, 0x6f]);
    const f = sourceFileOf(latin1);
    expect(f.bytes).toBe(latin1);
    expect(f.sha256).not.toBe(sourceFileOf(sourceText(latin1)).sha256);
  });
});

describe('sourceText', () => {
  it('decodes a Buffer as UTF-8 and leaves a string alone', () => {
    expect(sourceText(Buffer.from('<x a="Bajío"/>', 'utf8'))).toBe('<x a="Bajío"/>');
    expect(sourceText('<x/>')).toBe('<x/>');
  });
});

describe('archiveSourceFile', () => {
  const scope = { tenantId: 'tenant-1', entityId: 'ent-1' };

  it('inserts tenant, entity, kind, bytes, fingerprint, size and user in the given transaction', async () => {
    const client = { query: vi.fn(async () => ({ rowCount: 1, rows: [] })) };
    const file = sourceFileOf('abc');
    const r = await archiveSourceFile(client as unknown as pg.PoolClient, scope, 'trial_balance', file, 'user-1');
    expect(r).toEqual({ archived: true });
    expect(client.query).toHaveBeenCalledTimes(1);
    const [sql, params] = client.query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('INSERT INTO migration_source_files');
    expect(sql).toContain('ON CONFLICT ON CONSTRAINT uq_migration_source_files DO NOTHING');
    expect(params).toEqual(['tenant-1', 'ent-1', 'trial_balance', file.bytes, SHA_ABC, 3, 'user-1']);
  });

  it('says so when the entity already kept that file', async () => {
    const client = { query: vi.fn(async () => ({ rowCount: 0, rows: [] })) };
    const r = await archiveSourceFile(
      client as unknown as pg.PoolClient, scope, 'chart_of_accounts', sourceFileOf('abc'), 'user-1'
    );
    expect(r).toEqual({ archived: false });
  });
});
