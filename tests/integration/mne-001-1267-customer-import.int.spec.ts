import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { Command } from 'commander';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { query, closeDatabase, withTenant } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { importRecords } from '../../src/services/record-import/engine.js';
import { customerImport } from '../../src/services/ar/customer-import.js';
import { createCustomer, updateCustomer } from '../../src/services/ar/customer-service.js';
import { registerCustomerCommand } from '../../src/cli/customer-command.js';

/**
 * MNE-001-1267 (#1327) · `customer import` against Postgres. The accountant's
 * case is the one of the task: forty customers and a malformed RFC in row 17.
 * All data is synthetic.
 */

const DIR = mkdtempSync(path.join(tmpdir(), 'mne1267-'));
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
let f: Fixture;
let answer: ((question: string) => Promise<boolean>) | undefined;

const rfc = (i: number) => `ABC8001${String((i % 28) + 1).padStart(2, '0')}${String(i).padStart(3, '0')}`;
/** Forty customers in rows 2 to 41; `patch` replaces the line of one row. */
const forty = (patch: Record<number, string> = {}): string =>
  `Razón Social,RFC,Correo,Teléfono,Condiciones,Moneda\n` +
  Array.from({ length: 40 }, (_, i) => patch[i + 2] ?? `Cliente ${i + 1} SA,${rfc(i)},c${i}@example.com,55000000${i},Net 30,`).join('\n') + '\n';

const ctx = () => ({ scope: entityScope(f.tenantId, f.entityId), country: 'MX', userId: f.userId });
const load = (csv: string) => withTenant(f.tenantId, () => importRecords(customerImport, Buffer.from(csv), ctx()));
const customers = async () =>
  (await query<{ id: string; customer_number: string; company_name: string; tax_id: string | null; currency_code: string }>(
    `SELECT id, customer_number, company_name, tax_id, currency_code FROM customers WHERE entity_id = $1 ORDER BY customer_number COLLATE "C"`,
    [f.entityId]
  )).rows;
const audits = async () =>
  (await query<{ entity_id: string; user_id: string; new_values: Record<string, unknown> }>(
    `SELECT entity_id, user_id, new_values FROM audit_log WHERE legal_entity_id = $1 AND entity_type = 'customers' AND action = 'create'`,
    [f.entityId]
  )).rows;

async function cli(csv: string, ...flags: string[]): Promise<{ code?: number; out: string; err: string }> {
  const file = path.join(DIR, 'clientes.csv');
  writeFileSync(file, csv);
  let code: number | undefined;
  const [out, err]: [string[], string[]] = [[], []];
  const [stdout, stderr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  process.stdout.write = ((c: string) => { out.push(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string) => { err.push(c); return true; }) as typeof process.stderr.write;
  try {
    const plain = (s: string) => s;
    const program = new Command('mnemosine');
    registerCustomerCommand(program, {
      palette: { dim: plain, bold: plain, cyan: plain, red: plain, green: plain, yellow: plain },
      shutdown: (c) => { code = c; },
      reportError: (e) => { err.push((e as Error).message); },
      confirm: answer,
    });
    await program.parseAsync(['customer', 'import', '--file', file, '--tenant', f.tenantId, '--entity', f.entityId, ...flags], { from: 'user' });
  } finally {
    [process.stdout.write, process.stderr.write] = [stdout, stderr];
  }
  return { code, out: out.join(''), err: err.join('') };
}

beforeEach(async () => {
  f = await crearInquilino('MNE-001-1267 customer import');
}, 120_000);
afterAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  await closeDatabase();
});

describe('MNE-001-1267 · customer import', () => {
  it('names row 17 and its column, and writes nothing, in the rehearsal and in the load', async () => {
    const bad = forty({ 17: 'Cliente 16 SA,ABC80,c@example.com,55,Net 30,' });
    for (const flag of ['--dry-run', '--yes']) {
      const said = await cli(bad, flag);
      expect(said.code).toBe(4);
      expect(said.err).toMatch(/Row 17, column RFC: /);
      expect(said.err).not.toMatch(/Row (?!17)\d/);
    }
    expect(await customers()).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
  });

  it('creates the forty with their audit rows, and the second load adds none', async () => {
    const csv = forty();
    const rehearsal = await cli(csv, '--dry-run', '--json');
    expect(rehearsal.code).toBe(0);
    expect(await customers()).toHaveLength(0);

    expect((await cli(csv, '--yes')).code).toBe(0);
    const created = await customers();
    expect(created).toHaveLength(40);
    expect(created[0]).toMatchObject({ company_name: 'Cliente 1 SA', tax_id: rfc(0), currency_code: 'MXN' });

    const trail = await audits();
    expect(new Set(trail.map((a) => a.entity_id))).toEqual(new Set(created.map((c) => c.id)));
    expect(new Set(trail.map((a) => a.new_values.source_sha256))).toEqual(new Set([sha256(csv)]));
    expect(trail.map((a) => a.new_values.source_row).sort((x, y) => Number(x) - Number(y))).toEqual(Array.from({ length: 40 }, (_, i) => i + 2));
    expect(trail.every((a) => a.user_id === f.userId)).toBe(true);

    const again = await cli(csv, '--yes', '--json');
    expect(again.code).toBe(0);
    expect(again.out).toContain('already_there');
    // The same customers in a file whose bytes are others: the tax id finds them.
    expect(await load(csv.replace(/Net 30/g, 'Net 45'))).toMatchObject({ created: 0, already_there: 40 });
    expect(await customers()).toHaveLength(40);
    expect(await audits()).toHaveLength(40);
  });

  it('two loads at once leave the forty once', async () => {
    const results = await Promise.all([load(forty()), load(forty().replace(/Net 30/g, 'Net 60'))]);
    expect(results.map((r) => r.created).sort((x, y) => x - y)).toEqual([0, 40]);
    expect(await customers()).toHaveLength(40);
  });

  it('a row the database refuses takes the whole file back', async () => {
    // The number the second row would draw is taken, so its INSERT is refused after the first went in.
    await createCustomer({ entity_id: f.entityId, created_by: f.userId, company_name: 'Una' });
    const [one] = await customers();
    await query(`UPDATE customers SET customer_number = $2 WHERE id = $1`, [one.id, one.customer_number.replace(/1$/, '3')]);
    await expect(load('name\nUno\nDos\n')).rejects.toThrow(/already exists/);
    expect(await customers()).toHaveLength(1);
    expect(await audits()).toHaveLength(0);
  });

  it('a generic RFC is told apart by the name, and a customer edited since is still the one of its file', async () => {
    const csv = 'name,tax_id\nPúblico Uno,XAXX010101000\nPúblico Dos,XAXX010101000\nSin RFC,\n';
    expect(await load(csv)).toMatchObject({ created: 3 });
    expect(await load(csv)).toMatchObject({ created: 0, already_there: 3 });
    const third = (await customers()).find((c) => c.company_name === 'Sin RFC');
    await updateCustomer(third!.id, entityScope(f.tenantId, f.entityId), { company_name: 'Con otro nombre' }, {
      audit: { userId: f.userId, tenantId: f.tenantId },
    });
    expect(await load(csv)).toMatchObject({ created: 0, already_there: 3 });
    // The same name with a real RFC is another customer until a person says otherwise.
    const other = await load('name,tax_id\npúblico uno,ABC800101AB1\n');
    expect(other).toMatchObject({ created: 1 });
    expect(other.records[0].same_name_as).not.toBe('');
  });

  it('a customer of another entity of the tenant does not count as already there', async () => {
    const other = await crearInquilino('MNE-001-1267 neighbour');
    await createCustomer({ entity_id: other.entityId, created_by: other.userId, company_name: 'Cliente 1 SA', tax_id: rfc(0) });
    expect(await load(forty())).toMatchObject({ created: 40, already_there: 0 });
  });

  it('without a terminal and without --yes it writes nothing and says so', async () => {
    const said = await cli(forty());
    expect(said.code).not.toBe(0);
    expect(said.err).toMatch(/40 would be created/);
    expect(await customers()).toHaveLength(0);
  });

  it('asks before it writes, and warns of a name that is already there', async () => {
    await createCustomer({ entity_id: f.entityId, created_by: f.userId, company_name: 'Cliente 1 SA' });
    const asked: string[] = [];
    try {
      answer = async (question) => { asked.push(question); return false; };
      expect((await cli(forty())).code).not.toBe(0);
      expect(await customers()).toHaveLength(1);
      answer = async () => true;
      const said = await cli(forty());
      expect(said.code).toBe(0);
      expect(said.err).toMatch(/Row 2: \S+ already has the name "Cliente 1 SA"/);
      expect(said.out).toMatch(/created/);
    } finally {
      answer = undefined;
    }
    expect(asked).toEqual([expect.stringMatching(/Create 40 records in /)]);
    expect(await customers()).toHaveLength(41);
  });
});
