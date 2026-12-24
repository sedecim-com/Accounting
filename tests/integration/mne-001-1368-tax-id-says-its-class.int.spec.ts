import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { Command } from 'commander';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { decrypt } from '../../src/utils/encryption.js';
import { setLanguage } from '../../src/i18n/index.js';
import { createVendor } from '../../src/services/ap/vendor-service.js';
import { createCustomer } from '../../src/services/ar/customer-service.js';
import { importRecords, type RecordImport } from '../../src/services/record-import/engine.js';
import { vendorImport } from '../../src/services/ap/vendor-import.js';
import { customerImport } from '../../src/services/ar/customer-import.js';
import { registerVendorCommand } from '../../src/cli/vendor-command.js';
import { registerCustomerCommand } from '../../src/cli/customer-command.js';
import vendorsRouter from '../../src/api/rest/routes/vendors.js';
import customersRouter from '../../src/api/rest/routes/customers.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';

// ============================================================
// MNE-001-1368 (#1533) · A US IDENTIFIER OF NINE DIGITS SAYS ITS CLASS
//
// Against a migrated Postgres, through the services, the routes, the terminal
// and the imports. Nine digits in a row are an EIN or an SSN: the identifier
// says its class and takes that class's format and treatment, and with no
// class nothing is stored. Every number is made up.
// ============================================================

const DIGITS = '900123456';
const EIN = '90-0123456';
const GROUPED = '900-12-3456';

let f: Fixture;
let email: string;
let srv: Servidor;
const DIR = mkdtempSync(path.join(tmpdir(), 'mne1368-'));

interface Row { company_name: string; tax_id: string | null; tax_id_type: string | null; tin_encrypted?: string | null; tin_last4?: string | null }
const stored = async (table: 'vendors' | 'customers', name: string): Promise<Row[]> =>
  (await query<Row>(`SELECT * FROM ${table} WHERE entity_id = $1 AND company_name = $2`, [f.entityId, name])).rows;
const trail = async (): Promise<string> =>
  JSON.stringify((await query('SELECT old_values, new_values FROM audit_log WHERE tenant_id = $1', [f.tenantId])).rows);

const vendor = (name: string, taxId: string | null, type: string | null) =>
  createVendor({ entity_id: f.entityId, created_by: f.userId, company_name: name, tax_id: taxId, tax_id_type: type });
const customer = (name: string, taxId: string | null, type: string | null) =>
  createCustomer({ entity_id: f.entityId, created_by: f.userId, company_name: name, tax_id: taxId, tax_id_type: type });
const load = <T>(spec: RecordImport<T>, csv: string) =>
  importRecords(spec, Buffer.from(csv), { scope: entityScope(f.tenantId, f.entityId), country: 'US', userId: f.userId });
const refusalOf = async (fn: () => Promise<unknown>) => {
  const err = await fn().then(() => null, (e: unknown) => e as Error & { messageKey?: { key: string }; field?: string });
  if (!err) throw new Error('expected a refusal');
  return err;
};
const silent = (err: Error): void => {
  for (const spelling of [DIGITS, EIN, GROUPED]) expect(err.message + JSON.stringify(err)).not.toContain(spelling);
};

const palette = Object.fromEntries(['dim', 'bold', 'cyan', 'red', 'green', 'yellow'].map((k) => [k, (x: string) => x])) as never;
async function cli(argv: string[], typed?: string): Promise<{ out: string; error: string }> {
  const r = { out: '', error: '' };
  const [out, err] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  const take = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stdout.write = take;
  process.stderr.write = take;
  try {
    const p = new Command('mnemosine').exitOverride();
    const deps = { palette, shutdown: () => undefined, reportError: (e: unknown) => { r.error = (e as Error).message; }, home: DIR,
      stdin: Readable.from(typed === undefined ? [] : [typed]) };
    registerVendorCommand(p, deps as never);
    registerCustomerCommand(p, deps as never);
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', f.entityId, '-t', f.tenantId, '-u', email]);
  } catch (e) {
    r.error = (e as Error).message;
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  return r;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1368 stated class', { pais: 'US' });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  srv = await levantar([['/v1/vendors', vendorsRouter], ['/v1/customers', customersRouter]], sesionDe(f));
}, 180_000);
afterEach(() => setLanguage('en'));
afterAll(async () => {
  await srv?.cerrar();
  rmSync(DIR, { recursive: true, force: true });
  await closeDatabase();
});

const NEEDED = 'error.VALIDATION_ERROR.tax_id.class_needed';

describe('a vendor', () => {
  it.each([DIGITS, GROUPED, '900 123 456'])('%s with no class is refused, and nothing is stored', async (taxId) => {
    const name = `No class ${randomUUID()}`;
    const err = await refusalOf(() => vendor(name, taxId, null));
    expect(err).toMatchObject({ statusCode: 422, field: 'tax_id_type', messageKey: { key: NEEDED } });
    silent(err);
    expect(await stored('vendors', name)).toEqual([]);
  });

  it('stated as an EIN takes its format', async () => {
    const name = `EIN ${randomUUID()}`;
    await vendor(name, DIGITS, 'ein');
    expect(await stored('vendors', name)).toMatchObject([{ tax_id: EIN, tax_id_type: 'ein', tin_encrypted: null, tin_last4: null }]);
  });

  it.each(['ssn', 'itin'])('stated as %s takes the treatment the W-9 gives it', async (type) => {
    const name = `Individual ${randomUUID()}`;
    const created = await vendor(name, DIGITS, type);
    expect(created).toMatchObject({ tax_id: null, tax_id_type: type, tin_last4: '3456' });
    expect(created).not.toHaveProperty('tin_encrypted');
    const [row] = await stored('vendors', name);
    expect(row).toMatchObject({ tax_id: null, tax_id_type: type, tin_last4: '3456' });
    expect(decrypt(row.tin_encrypted!)).toBe(GROUPED);
    const written = await trail();
    for (const spelling of [DIGITS, GROUPED]) expect(written).not.toContain(spelling);
    expect(written).toContain('"tin_last4":"3456"');
  });

  it('an SSN that is not nine digits is refused without repeating it', async () => {
    const err = await refusalOf(() => vendor('Short', '900-12-34', 'ssn'));
    expect(err).toMatchObject({ messageKey: { key: 'error.VALIDATION_ERROR.vendor.w9_tin_malformed' } });
    expect(err.message).not.toContain('900-12-34');
    expect(await stored('vendors', 'Short')).toEqual([]);
  });

  it('any other identifier is stored as it was', async () => {
    const cases: [string | null, string | null][] = [[EIN, 'ein'], [EIN, null], ['TST010101AA1', 'rfc'], ['DE123456789', 'vat'], [null, null]];
    for (const [taxId, type] of cases) {
      const name = `Other ${randomUUID()}`;
      await vendor(name, taxId, type);
      expect(await stored('vendors', name)).toMatchObject([{ tax_id: taxId, tax_id_type: type }]);
    }
  });
});

describe('a customer', () => {
  it('with no class is refused; stated as an EIN takes its format', async () => {
    const name = `Customer ${randomUUID()}`;
    const err = await refusalOf(() => customer(name, DIGITS, null));
    expect(err).toMatchObject({ statusCode: 422, field: 'tax_id_type', messageKey: { key: NEEDED } });
    silent(err);
    expect(await stored('customers', name)).toEqual([]);
    await customer(name, DIGITS, 'ein');
    expect(await stored('customers', name)).toMatchObject([{ tax_id: EIN, tax_id_type: 'ein' }]);
  });

  it('stated as an SSN is refused, and the refusal says what can be done', async () => {
    const err = await refusalOf(() => customer('Person', DIGITS, 'ssn'));
    expect(err).toMatchObject({ statusCode: 422, messageKey: { key: 'error.VALIDATION_ERROR.tax_id.customer_individual' } });
    expect(err.message).toMatch(/without the identifier, or with its EIN/);
    silent(err);
    expect(await stored('customers', 'Person')).toEqual([]);
  });
});

describe('the API', () => {
  it.each(['vendors', 'customers'] as const)('POST /v1/%s asks for the class and stores the EIN with its format', async (table) => {
    const name = `API ${randomUUID()}`;
    const ask = (body: object) =>
      pedir(srv, 'POST', `/v1/${table}`, { entity_id: f.entityId, company_name: name, tax_id: DIGITS, ...body });
    const refused = await ask({});
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(JSON.stringify(refused.body)).toMatch(/EIN o(r an)?( un)? SSN/);
    expect(JSON.stringify(refused.body)).not.toContain(DIGITS);
    expect(await stored(table, name)).toEqual([]);
    expect((await ask({ tax_id_type: 'ein' })).status).toBe(201);
    expect(await stored(table, name)).toMatchObject([{ tax_id: EIN, tax_id_type: 'ein' }]);
  });
});

describe('the terminal', () => {
  it('vendor create asks for the class even though the entity is of the United States', async () => {
    const name = `CLI ${randomUUID()}`;
    const refused = await cli(['vendor', 'create', name, '--tax-id', DIGITS]);
    expect(refused.error).toMatch(/--tax-id-type/);
    expect(await stored('vendors', name)).toEqual([]);

    // As with the W-9, the number of a person is read from a pipe or a hidden prompt.
    const inArgv = await cli(['vendor', 'create', name, '--tax-id', DIGITS, '--tax-id-type', 'ssn']);
    expect(inArgv.error).toMatch(/Leave --tax-id out/);
    expect(await stored('vendors', name)).toEqual([]);
    const r = await cli(['vendor', 'create', name, '--tax-id-type', 'ssn'], DIGITS);
    expect(r.error).toBe('');
    expect(r.out).toContain('***-**-3456');
    for (const spelling of [DIGITS, GROUPED]) expect(r.out).not.toContain(spelling);
    expect(await stored('vendors', name)).toMatchObject([{ tax_id: null, tax_id_type: 'ssn', tin_last4: '3456' }]);
  });

  it('vendor tax set does not take the class from the vendor, and sends an SSN to its W-9', async () => {
    const name = `CLI set ${randomUUID()}`;
    await vendor(name, '12-3456781', 'ein');
    const set = (...more: string[]) => cli(['vendor', 'tax', 'set', name, '--reason', 'Form received', '--tax-id', '900111222', ...more]);
    expect((await set()).error).toMatch(/--tax-id-type/);
    expect((await set('--tax-id-type', 'ssn')).error).toMatch(/vendor w9 record .* --tin-type ssn/);
    expect(await stored('vendors', name)).toMatchObject([{ tax_id: '12-3456781', tax_id_type: 'ein' }]);
    expect((await set('--tax-id-type', 'ein')).error).toBe('');
    expect(await stored('vendors', name)).toMatchObject([{ tax_id: '90-0111222', tax_id_type: 'ein' }]);
  });

  it('customer create asks for the class, and refuses an SSN saying what can be done', async () => {
    const name = `CLI customer ${randomUUID()}`;
    const create = (...more: string[]) => cli(['customer', 'create', '--name', name, '--tax-id', DIGITS, ...more]);
    expect((await create()).error).toMatch(/--tax-id-type/);
    expect((await create('--tax-id-type', 'ssn')).error).toMatch(/without the identifier, or with its EIN/);
    expect(await stored('customers', name)).toEqual([]);
    expect((await create('--tax-id-type', 'ein')).error).toBe('');
    expect(await stored('customers', name)).toMatchObject([{ tax_id: EIN, tax_id_type: 'ein' }]);
  });
});

describe('the imports', () => {
  const defects = async (fn: () => Promise<unknown>) => {
    const err = await refusalOf(fn);
    silent(err);
    return (err as unknown as { details: { defects: { row: number; column: string }[] } }).details.defects.map((d) => [d.row, d.column]);
  };
  const keptFiles = async () =>
    Number((await query<{ n: string }>('SELECT COUNT(*) AS n FROM migration_source_files WHERE entity_id = $1', [f.entityId])).rows[0].n);

  it.each([
    ['vendor', 'vendors', vendorImport], ['customer', 'customers', customerImport],
  ] as const)('%s import refuses the row that does not say it, and stores none', async (_kind, table, spec) => {
    const [good, bare] = [`Good ${randomUUID()}`, `Bare ${randomUUID()}`];
    const csv = `name,tax_id,tax_id_type\n${good},12-9876543,\n${bare},900333444,\n`;
    expect(await defects(() => load(spec as RecordImport<unknown>, csv))).toEqual([[3, 'tax_id_type']]);
    expect([...(await stored(table, good)), ...(await stored(table, bare))]).toEqual([]);

    expect(await load(spec as RecordImport<unknown>, csv.replace('900333444,', '900333444,ein'))).toMatchObject({ created: 2 });
    expect(await stored(table, bare)).toMatchObject([{ tax_id: '90-0333444', tax_id_type: 'ein' }]);
  });

  it('vendor import gives an SSN its treatment, knows the vendor again, and does not keep the file', async () => {
    const name = `Person ${randomUUID()}`;
    const csv = `name,tax_id,tax_id_type\n${name},900765432,SSN\n`;
    const before = await keptFiles();
    expect(await load(vendorImport, csv)).toMatchObject({ created: 1 });
    const [row] = await stored('vendors', name);
    expect(row).toMatchObject({ tax_id: null, tax_id_type: 'ssn', tin_last4: '5432' });
    expect(decrypt(row.tin_encrypted!)).toBe('900-76-5432');
    expect(await keptFiles()).toBe(before);
    expect(await trail()).not.toMatch(/900-?76-?5432/);
    // Other bytes, the same person.
    expect(await load(vendorImport, csv.replace('900765432', '900-76-5432'))).toMatchObject({ created: 0, already_there: 1 });
    // The same number twice in one file, under another name.
    expect(await defects(() => load(vendorImport, `${csv}Other ${name},900-76-5432,ssn\n`))).toEqual([[3, 'tax_id']]);
  });

  it('customer import refuses an SSN in its row', async () => {
    const name = `Person ${randomUUID()}`;
    const csv = `name,tax_id,tax_id_type\n${name},${DIGITS},ssn\n`;
    expect(await defects(() => load(customerImport, csv))).toEqual([[2, 'tax_id_type']]);
    expect(await stored('customers', name)).toEqual([]);
  });

  it('the command says it with the row and the column', async () => {
    const file = path.join(DIR, 'vendors.csv');
    writeFileSync(file, `name,tax_id\nBare,${DIGITS}\n`);
    const r = await cli(['vendor', 'import', '--file', file, '--yes']);
    expect(r.error).toContain('tax_id_type');
    expect(r.error + r.out).not.toContain(DIGITS);
    expect(await stored('vendors', 'Bare')).toEqual([]);
  });
});
