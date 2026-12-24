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
import { vendorImport } from '../../src/services/ap/vendor-import.js';
import { ValidationError } from '../../src/utils/errors.js';
import { registerVendorCommand } from '../../src/cli/vendor-command.js';

/**
 * MNE-001-1268 (#1337) · `vendor import` against Postgres, on the engine of
 * `customer import`: the DIOT data and the account of each vendor go through
 * the checks of `vendor create`, and a file with bank data is refused whole.
 * All data is synthetic.
 */

const DIR = mkdtempSync(path.join(tmpdir(), 'mne1268-'));
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
let f: Fixture;

const HEADER = 'nombre,rfc,condiciones,moneda,cuenta_de_gasto,tipo_de_tercero,tipo_de_operacion,id_fiscal_extranjero,pais,surte_mercancia';
const GOOD =
  `${HEADER}\n` +
  'Papelería Sintética SA,PSI180412TF4,30 días,,6120,04,85,,,\n' +
  'Northwind Synthetic LLC,,Net 45,usd,,05,03,12-3456789,usa,\n' +
  'Abarrotes Sintéticos,,,,,,,,,sí\n';

const ctx = () => ({ scope: entityScope(f.tenantId, f.entityId), country: 'MX', userId: f.userId });
const load = (csv: string) => withTenant(f.tenantId, () => importRecords(vendorImport, Buffer.from(csv), ctx()));
const refusal = async (csv: string): Promise<ValidationError> => {
  const err = await load(csv).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ValidationError);
  return err as ValidationError;
};
const defects = async (csv: string) =>
  ((await refusal(csv)).details as { defects: { row: number; column: string }[] }).defects.map((d) => [d.row, d.column]);
const vendors = async () =>
  (await query<Record<string, unknown>>(
    `SELECT * FROM vendors WHERE entity_id = $1 ORDER BY vendor_number COLLATE "C"`, [f.entityId]
  )).rows;
const audits = async () =>
  (await query<{ entity_id: string; new_values: Record<string, unknown> }>(
    `SELECT entity_id, new_values FROM audit_log WHERE legal_entity_id = $1 AND entity_type = 'vendor' AND action = 'create'`,
    [f.entityId]
  )).rows;

beforeEach(async () => {
  f = await crearInquilino('MNE-001-1268 vendor import');
}, 120_000);
afterAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  await closeDatabase();
});

describe('MNE-001-1268 · vendor import', () => {
  it('creates the vendors as vendor create does, one audit row each, and the second load adds none', async () => {
    expect(await load(GOOD)).toMatchObject({ created: 3, already_there: 0 });
    const [paper, foreign, grocer] = await vendors();
    expect(paper).toMatchObject({
      tax_id: 'PSI180412TF4', tax_id_type: 'rfc', payment_terms: 'Net 30', currency_code: 'MXN',
      default_expense_account_id: f.cuentas['6120'], tipo_tercero: '04', tipo_operacion: '85',
    });
    expect(foreign).toMatchObject({
      tax_id: null, tipo_tercero: '05', id_fiscal_extranjero: '12-3456789', pais_residencia: 'USA', currency_code: 'USD',
    });
    expect(grocer).toMatchObject({ payment_terms: 'Net 30', supplies_merchandise: true, tipo_tercero: null });

    const trail = await audits();
    expect(trail).toHaveLength(3);
    expect(new Set(trail.map((a) => a.new_values.source_sha256))).toEqual(new Set([sha256(GOOD)]));
    expect(trail.map((a) => a.new_values.source_row).sort()).toEqual([2, 3, 4]);

    expect(await load(GOOD)).toMatchObject({ created: 0, already_there: 3 });
    // Other bytes: the foreign vendor is known by its foreign tax id, under another name too.
    expect(await load(GOOD.replace('Northwind Synthetic LLC', 'Northwind Inc').replace('Net 45', 'Net 60'))).toMatchObject({
      created: 0, already_there: 3,
    });
    expect(await vendors()).toHaveLength(3);
  });

  it('two loads at once leave each vendor once', async () => {
    const results = await Promise.all([load(GOOD), load(GOOD.replace('Net 45', 'Net 60'))]);
    expect(results.map((r) => r.created).sort()).toEqual([0, 3]);
    expect(await vendors()).toHaveLength(3);
  });

  it('names the row and the column of what vendor create would refuse, and writes nothing', async () => {
    const csv =
      `${HEADER}\n` +
      'Bien SA,PSI180412TF4,,,,,,,,\n' +
      'Tercero equivocado,,,,,07,,,,\n' + // 3: no such party type
      'Operación equivocada,,,,,04,07,,,\n' + // 4: a pair the layout does not have
      'Extranjero sin id,,,,,05,03,,USA,\n' + // 5: a foreign party needs its tax id
      'Sin país,,,,,05,03,998877,,\n' + // 6: and its country
      'Términos,,cuando se pueda,,,,,,,\n' + // 7
      'Cuenta,,,,9999-X,,,,,\n' + // 8: no such account
      'Mercancía,,,,,,,,,tal vez\n' + // 9
      'Otro,PSI180412TF4,,,,,,,,\n' + // 10: the RFC of row 2
      'Ext uno,,,,,05,03,A-1,USA,\n' +
      'Ext dos,,,,,05,03,a1,usa,\n'; // 12: the foreign tax id of row 11
    expect(await defects(csv)).toEqual([
      [3, 'tipo_de_tercero'], [4, 'tipo_de_operacion'], [5, 'id_fiscal_extranjero'], [6, 'pais'], [7, 'condiciones'],
      [8, 'cuenta_de_gasto'], [9, 'surte_mercancia'], [10, 'rfc'], [12, 'id_fiscal_extranjero'],
    ]);
    expect(await vendors()).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
  });

  it('refuses whole a file with a bank, account or CLABE column, empty or not, and says why', async () => {
    const headers = [
      'CLABE', 'Clabe interbancaria', 'CLABEINTERBANCARIA', 'Banco', 'Datos bancarios', 'Cuenta', 'No. de cuenta', 'Número de Cuenta',
      'Bank', 'bank_name', 'Bank Account Number', 'Account', 'Acct No', 'IBAN', 'SWIFT', 'BIC/SWIFT', 'Routing number', 'ABA', 'Tarjeta',
      'Beneficiario',
    ];
    for (const header of headers) {
      const err = await refusal(`nombre,${header}\nPapelería Sintética SA,\n`);
      expect(err.message, header).toContain(`"${header}"`);
      expect(err.message, header).toMatch(/where its money goes/);
    }
    expect(await vendors()).toHaveLength(0);
    // A column that is only unknown is refused for being unknown.
    expect((await refusal('nombre,notas\nUna,\n')).message).not.toMatch(/where its money goes/);
  });

  it('the command refuses it too, and loads a clean file', async () => {
    const run = async (csv: string): Promise<{ code?: number; err: string }> => {
      const file = path.join(DIR, 'proveedores.csv');
      writeFileSync(file, csv);
      let code: number | undefined;
      const err: string[] = [];
      const [stdout, stderr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
      process.stdout.write = (() => true) as typeof process.stdout.write;
      process.stderr.write = ((c: string) => { err.push(c); return true; }) as typeof process.stderr.write;
      try {
        const plain = (s: string) => s;
        const program = new Command('mnemosine');
        registerVendorCommand(program, {
          palette: { dim: plain, bold: plain, cyan: plain, red: plain, green: plain, yellow: plain },
          shutdown: (c) => { code = c; },
          reportError: (e) => { err.push((e as Error).message); },
        });
        await program.parseAsync(['vendor', 'import', '--file', file, '--tenant', f.tenantId, '--entity', f.entityId, '--yes'], { from: 'user' });
      } finally {
        [process.stdout.write, process.stderr.write] = [stdout, stderr];
      }
      return { code, err: err.join('') };
    };
    expect((await run('nombre,clabe\nUna,032180000118359719\n')).code).toBe(4);
    expect(await vendors()).toHaveLength(0);
    const said = await run(GOOD);
    expect(said).toMatchObject({ code: 0, err: expect.stringContaining('3 created') });
    expect(await vendors()).toHaveLength(3);
  });
});
