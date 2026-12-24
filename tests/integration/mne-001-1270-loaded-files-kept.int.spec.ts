import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { Command } from 'commander';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { query, closeDatabase, enterTenant, withTenant, withTransaction } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { APP_ROLE, poolAsTheApp } from './helpers/as-the-app.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { sealYearOfOpening } from '../../src/services/accounting/opening-prior-year.js';
import { importRecords, auditedSource, type ImportContext, type RecordImportResult } from '../../src/services/record-import/engine.js';
import { customerImport } from '../../src/services/ar/customer-import.js';
import { createCustomer } from '../../src/services/ar/customer-service.js';
import { vendorImport } from '../../src/services/ap/vendor-import.js';
import { assetImport } from '../../src/services/assets/asset-import.js';
import { exportarInquilino } from '../../src/services/backup/exportacion-inquilino.js';
import { contentOfSealed, useThrowawayBackupKey } from '../helpers/backup-key.js';
import { registerCustomerCommand } from '../../src/cli/customer-command.js';

/**
 * MNE-001-1270 (#1327) · the file of `customer import`, `vendor import` and
 * `asset import` is kept by its bytes, against Postgres. What the table refuses to
 * everyone and how it isolates a tenant do not depend on the kind:
 * mne-001-954 covers them. The migration has a spec of its own.
 * All data is synthetic.
 */

const DIR = mkdtempSync(path.join(tmpdir(), 'mne1270-'));
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
let f: Fixture;

interface Kept { tenant_id: string; kind: string; content: Buffer; content_sha256: string; size_bytes: number; archived_by: string }
const kept = async (): Promise<Kept[]> =>
  (await query<Kept>(
    `SELECT tenant_id, kind, content, content_sha256, size_bytes, archived_by
       FROM migration_source_files WHERE entity_id = $1 ORDER BY archived_at, kind`, [f.entityId]
  )).rows;
const file = (kind: string, bytes: Buffer): Kept => ({
  tenant_id: f.tenantId, kind, content: bytes, content_sha256: sha256(bytes), size_bytes: bytes.length, archived_by: f.userId,
});
const audited = async (entityType: string): Promise<string[]> =>
  (await query<{ sha: string }>(
    `SELECT DISTINCT new_values->>'source_sha256' AS sha FROM audit_log
      WHERE legal_entity_id = $1 AND entity_type = $2 AND action = 'create'`, [f.entityId, entityType]
  )).rows.map((r) => r.sha);
const customers = async (): Promise<number> =>
  Number((await query<{ n: string }>('SELECT count(*) AS n FROM customers WHERE entity_id = $1', [f.entityId])).rows[0].n);

type Load = (bytes: Buffer, dryRun?: boolean) => Promise<RecordImportResult>;
const ctx = (): ImportContext => ({ scope: entityScope(f.tenantId, f.entityId), country: 'MX', userId: f.userId });
const loadCustomers: Load = (bytes, dryRun = false) =>
  withTenant(f.tenantId, () => importRecords(customerImport, bytes, ctx(), { dryRun }));
const loadVendors: Load = (bytes, dryRun = false) =>
  withTenant(f.tenantId, () => importRecords(vendorImport, bytes, ctx(), { dryRun }));
const loadAssets: Load = (bytes, dryRun = false) =>
  withTenant(f.tenantId, async () => importRecords(await assetImport(ctx()), bytes, ctx(), { dryRun }));

/** As Excel saves it: a mark at the start and CRLF, which the reader drops and the file kept must not. */
const excel = (lines: string[]): Buffer => Buffer.from(`\ufeff${lines.join('\r\n')}\r\n`, 'utf8');
const CUSTOMERS = excel(['nombre;rfc;telefono', '"Peña y\nHijos SA";PHI800101AB1;5550000001', 'Cliente Dos SA;CDO800101AB2;']);
const VENDORS = excel(['nombre,rfc', 'Papelería Sintética SA,PSI180412TF4']);
const ASSETS = excel([
  'nombre,clase,fecha_de_adquisicion,costo,vida_util_meses,depreciacion_acumulada',
  'Torno sintético,Maquinaria y Equipo,2025-01-01,"120,000.00",120,"24,000.00"',
]);

/** 1260 Dr 120,000.00 · 1290 Cr `accumulated` · 3100 Cr the rest, on 31 December 2026. */
async function opening(accumulated: string): Promise<void> {
  await withTransaction(async (client) => {
    const e = await createJournalEntry(
      f.entityId, '2026-12-31', 'adjusting' as never, 'Synthetic opening balance',
      [
        { account_id: f.cuentas['1260'], debit_amount: '120000.00', credit_amount: null, description: 'machinery' },
        { account_id: f.cuentas['1290'], debit_amount: null, credit_amount: accumulated, description: 'accumulated' },
        { account_id: f.cuentas['3100'], debit_amount: null, credit_amount: (120000 - Number(accumulated)).toFixed(2), description: 'capital' },
      ] as never,
      f.userId, { sourceType: 'opening_balance', autoPost: true, client }
    );
    await sealYearOfOpening(client, f.entityId, e.id, f.userId);
  });
}

beforeEach(async () => {
  f = await crearInquilino('MNE-001-1270 loaded files');
  enterTenant(f.tenantId);
}, 120_000);
afterAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  await closeDatabase();
});

describe('MNE-001-1270 · the file of a load is kept', () => {
  it.each([
    ['customers', 'customers', loadCustomers, CUSTOMERS],
    ['vendors', 'vendor', loadVendors, VENDORS],
    ['fixed_assets', 'fixed_assets', loadAssets, ASSETS],
  ] as const)('%s: byte for byte, under the SHA-256 of its audit rows, and once', async (kind, entityType, load, bytes) => {
    if (kind === 'fixed_assets') await opening('24000.00');
    expect((await load(bytes, true)).created).toBeGreaterThan(0);
    expect(await kept(), 'a rehearsal keeps nothing').toEqual([]);

    const loaded = await load(bytes);
    expect(await kept()).toEqual([file(kind, bytes)]);
    expect(await audited(entityType)).toEqual([sha256(bytes)]);
    expect(loaded.source_sha256).toBe(sha256(bytes));

    expect(await load(bytes)).toMatchObject({ created: 0 });
    expect(await kept(), 'the second load of the same file').toEqual([file(kind, bytes)]);
  });

  it('by the command: the rehearsal keeps nothing, and the load keeps the file that is on disk, once', async () => {
    const at = path.join(DIR, 'clientes.csv');
    writeFileSync(at, CUSTOMERS);
    const run = async (flag: string): Promise<number | undefined> => {
      let code: number | undefined;
      const [stdout, stderr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
      process.stdout.write = (() => true) as typeof process.stdout.write;
      process.stderr.write = (() => true) as typeof process.stderr.write;
      try {
        const plain = (s: string) => s;
        const program = new Command('mnemosine');
        registerCustomerCommand(program, {
          palette: { dim: plain, bold: plain, cyan: plain, red: plain, green: plain, yellow: plain },
          shutdown: (c) => { code = c; },
          reportError: () => undefined,
        });
        await program.parseAsync(['customer', 'import', '--file', at, '--tenant', f.tenantId, '--entity', f.entityId, flag], { from: 'user' });
      } finally {
        [process.stdout.write, process.stderr.write] = [stdout, stderr];
      }
      return code;
    };
    expect(await run('--dry-run')).toBe(0);
    expect(await kept()).toEqual([]);
    for (let i = 0; i < 2; i++) {
      expect(await run('--yes')).toBe(0);
      expect(await kept()).toEqual([file('customers', readFileSync(at))]);
    }
  });

  it('two loads of one file at once keep it once', async () => {
    const results = await Promise.all([loadCustomers(CUSTOMERS), loadCustomers(CUSTOMERS)]);
    expect(results.map((r) => r.created).sort()).toEqual([0, 2]);
    expect(await kept()).toEqual([file('customers', CUSTOMERS)]);
  });

  it('the role of the application writes it, and may neither change it nor delete it', async () => {
    const back = await poolAsTheApp();
    try {
      enterTenant(f.tenantId);
      expect((await query<{ who: string }>('SELECT current_user AS who')).rows[0].who).toBe(APP_ROLE);
      await loadCustomers(CUSTOMERS);
      for (const sql of [`UPDATE migration_source_files SET kind = 'vendors'`, 'DELETE FROM migration_source_files']) {
        await expect(query(sql)).rejects.toMatchObject({ code: '42501' });
      }
      expect(await kept()).toEqual([file('customers', CUSTOMERS)]);
    } finally {
      await back();
    }
  });

  it('the export of the entity carries it whole, whatever its kind', async () => {
    await loadCustomers(CUSTOMERS);
    await loadVendors(VENDORS);
    const key = useThrowawayBackupKey();
    try {
      const r = await exportarInquilino({ tenantId: f.tenantId, entityId: f.entityId, destino: DIR, nombre: 'kept', rolLector: APP_ROLE });
      const rows = (await contentOfSealed(r.archivo, key.file)).toString('utf8').split('\n').filter((l) => l !== '')
        .map((l) => JSON.parse(l) as { t: string; r: { kind: string; content: string } })
        .filter((l) => l.t === 'migration_source_files');
      expect(rows.map(({ r: row }) => [row.kind, Buffer.from(row.content.replace(/^\\x/, ''), 'hex')])).toEqual(
        expect.arrayContaining([['customers', CUSTOMERS], ['vendors', VENDORS]])
      );
      expect(rows).toHaveLength(2);
    } finally {
      key.restore();
    }
  });
});

describe('MNE-001-1270 · what keeps nothing', () => {
  it('a refused load: a defect of a row, a register that does not agree, a file with a bank column', async () => {
    await expect(loadCustomers(Buffer.from('nombre,rfc\nUna,XX\n'))).rejects.toThrow(/Row 2, column rfc/);
    await expect(loadVendors(Buffer.from('nombre,clabe\nUna,032180000118359719\n'))).rejects.toThrow(/where its money goes/);
    await opening('26000.00');
    await expect(loadAssets(ASSETS)).rejects.toThrow(/difference 2000\.00/);
    expect(await kept()).toEqual([]);
  });

  it('a file that adds none: no audit row would name it', async () => {
    await loadCustomers(CUSTOMERS);
    const other = Buffer.from(CUSTOMERS.toString('utf8').replace('5550000001', '5550000009'), 'utf8');
    expect(await loadCustomers(other)).toMatchObject({ created: 0, already_there: 2, source_sha256: sha256(other) });
    expect(await kept()).toEqual([file('customers', CUSTOMERS)]);
  });

  it('a load made before this change: its audit rows keep the hash, and loading the file again does not make up the rest', async () => {
    // What the import wrote until then: the customer and its audit row.
    const bytes = Buffer.from('nombre\nCliente de antes\n');
    await createCustomer(
      { entity_id: f.entityId, created_by: f.userId, company_name: 'Cliente de antes' },
      { auditedSource: auditedSource({ sha256: sha256(bytes), row: 2 }) }
    );
    expect(await loadCustomers(bytes)).toMatchObject({ created: 0, already_there: 1 });
    expect(await audited('customers')).toEqual([sha256(bytes)]);
    expect(await kept()).toEqual([]);
  });

  it('a file that cannot be kept takes the records back with it', async () => {
    const other = await crearInquilino('MNE-001-1270 neighbour');
    // The row of the file must be of the entity's own tenant (371): this one is refused after the customers went in.
    const wrong = { ...ctx(), scope: entityScope(other.tenantId, f.entityId) };
    await expect(importRecords(customerImport, CUSTOMERS, wrong)).rejects.toThrow(/fk_migration_source_files_entity/);
    expect(await customers()).toBe(0);
    expect(await kept()).toEqual([]);
  });

  it('the file of the employees has no kind, so the table refuses it', async () => {
    const bytes = Buffer.from('synthetic');
    for (const kind of ['employees', 'payroll', 'customer']) {
      await expect(query(
        `INSERT INTO migration_source_files (tenant_id, entity_id, kind, content, content_sha256, size_bytes, archived_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [f.tenantId, f.entityId, kind, bytes, sha256(bytes), bytes.length, f.userId]
      ), kind).rejects.toThrow(/migration_source_files_kind_check/);
    }
  });
});
