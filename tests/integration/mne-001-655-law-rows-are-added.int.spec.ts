import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import pg from 'pg';
import { query, closeDatabase } from '../../src/database/connection.js';
import { registerLegalParameterCommand } from '../../src/cli/legal-parameter-command.js';
import { registerInpcCommand } from '../../src/cli/inpc-command.js';
import { registerPayrollIsnCommands } from '../../src/cli/payroll-isn-command.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { APP_ROLE, asTheApp, poolAsTheApp } from './helpers/as-the-app.js';

// ============================================================
// MNE-001-655 (#599) · THE APPLICATION ADDS LAW ROWS AND DOES NOT REWRITE THEM
//
// Every firm of an installation reads the same law tables. As mnemosine_app,
// against Postgres: UPDATE and DELETE are refused on the five, INSERT too on
// the two no command writes, and the three commands that add law still add it.
// The schema's owner, which is who runs a migration, can still correct a row.
// And a tax bracket is stored once (migration 417).
// ============================================================

apartarCatalogos('legal_parameters', 'inpc_serie', 'mx_isn_tasas_estatales');

const ROOT = path.join(__dirname, '..', '..');
const MIGRATIONS = path.join(ROOT, 'src', 'database', 'migrations');

/** Table → a column to write back onto itself, and how the application may write the table. */
const LAW: Record<string, { column: string; adds: boolean }> = {
  legal_parameters: { column: 'value', adds: true },
  inpc_serie: { column: 'valor', adds: true },
  mx_isn_tasas_estatales: { column: 'tasa', adds: true },
  tax_tables: { column: 'rate', adds: false },
  tax_parameters: { column: 'params', adds: false },
};
const TABLES = Object.keys(LAW);

let admin: pg.Client;
let f: Fixture;
let email: string;
let dir: string;

const same = (x: string): string => x;
const palette = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };
interface CliResult { exitCode?: number; out: string; err: string }

async function cli(argv: string[]): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const [write, writeErr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    const deps = {
      palette,
      shutdown: (c: number) => { r.exitCode ??= c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    };
    registerLegalParameterCommand(p, deps);
    registerInpcCommand(p, deps);
    registerPayrollIsnCommands(p, deps);
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', f.entityId, '-t', f.tenantId, '-u', email]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

function file(name: string, text: string): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, text);
  return p;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-655');
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-001-655-'));
  admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
}, 180_000);

afterAll(async () => {
  fs.rmSync(dir, { recursive: true, force: true });
  await admin?.end();
  await closeDatabase();
});

describe('the law tables, as the application', () => {
  it.each(TABLES)('%s is read, and neither changed nor deleted', async (table) => {
    await expect(asTheApp(admin, f.tenantId, `SELECT count(*) FROM ${table}`)).resolves.toBeDefined();
    const { column } = LAW[table];
    for (const sql of [`UPDATE ${table} SET ${column} = ${column}`, `DELETE FROM ${table}`, `TRUNCATE ${table}`]) {
      await expect(asTheApp(admin, f.tenantId, sql), sql).rejects.toMatchObject({ code: '42501' });
    }
  });

  it.each(TABLES)('%s takes a new row only where a command adds one', async (table) => {
    const { rows } = await admin.query<{ allowed: boolean }>(
      `SELECT has_table_privilege('${APP_ROLE}', $1, 'INSERT') AS allowed`, [table]
    );
    expect(rows[0].allowed).toBe(LAW[table].adds);
  });

  it('an INSERT that would overwrite on conflict is refused too', async () => {
    await expect(asTheApp(admin, f.tenantId,
      `INSERT INTO inpc_serie (anio, mes, valor, base, fuente) VALUES (1990, 1, 1, 'MNE-001-655', 'manual')
       ON CONFLICT (anio, mes, base) DO UPDATE SET valor = EXCLUDED.valor`
    )).rejects.toMatchObject({ code: '42501' });
  });
});

describe('the three commands that add law, as the application', () => {
  it('legal-parameter import, inpc import and isn rate set store their row', async () => {
    const restore = await poolAsTheApp();
    try {
      expect((await query<{ who: string }>('SELECT current_user AS who')).rows[0].who).toBe(APP_ROLE);

      const law = await cli(['legal-parameter', 'import',
        file('law.json', JSON.stringify([{ jurisdiction: 'MX', key: 'test.m655.rate', effective_from: '2026-01-01', value: '0.1600', unit: 'rate' }])),
        '--source', 'https://www.dof.gob.mx/nota_detalle.php?codigo=m655', '--json']);
      expect(law.exitCode, law.err).toBe(0);

      const inpc = await cli(['inpc', 'import',
        '--file', file('inpc.csv', 'anio,mes,valor,base\n1990,1,101.5,MNE-001-655 sintética\n'), '--source', 'manual', '--json']);
      expect(inpc.exitCode, inpc.err).toBe(0);

      const isn = await cli(['isn', 'rate', 'set', 'NAY', '0.03', '--effective-from', '1990-01-01', '--superseded-on', '1991-01-01',
        '--legal-basis', 'Synthetic basis of MNE-001-655', '--yes', '--json']);
      expect(isn.exitCode, isn.err).toBe(0);
    } finally {
      await restore();
    }
    const { rows } = await query<{ law: string; inpc: string; isn: string }>(
      `SELECT (SELECT value FROM legal_parameters WHERE key = 'test.m655.rate') AS law,
              (SELECT valor::text FROM inpc_serie WHERE base = 'MNE-001-655 sintética') AS inpc,
              (SELECT tasa::text FROM mx_isn_tasas_estatales WHERE estado = 'NAY' AND vigencia_desde = '1990-01-01') AS isn`
    );
    expect(rows[0]).toEqual({ law: '0.1600', inpc: '101.500000', isn: '0.030000' });
  });
});

describe('who runs the migrations', () => {
  it('can still correct a row: the lists withdraw a grant, they do not seal the table', async () => {
    // The five tables carry no trigger of their own that refuses the owner.
    const { rows } = await admin.query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = ANY ($1::regclass[]) AND NOT tgisinternal`, [TABLES]
    );
    expect(rows.map((r) => r.tgname)).toEqual(['trg_isn_sin_solape']);
    await admin.query('BEGIN');
    try {
      const r = await admin.query(`UPDATE tax_tables SET rate = rate WHERE jurisdiction = 'MX'`);
      expect(r.rowCount).toBeGreaterThan(0);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});

describe('a tax bracket is stored once (417)', () => {
  const FILE = fs.readdirSync(MIGRATIONS).find((x) => x.endsWith('_a_tax_bracket_is_stored_once.sql'));
  /** Mexico leaves the filing status empty: the copy is caught only if two empty columns match. */
  const COPY = `INSERT INTO tax_tables (jurisdiction, tax_type, tax_year, filing_status, pay_frequency, bracket_order, bracket_low, rate, effective_from)
    SELECT jurisdiction, tax_type, tax_year, filing_status, pay_frequency, bracket_order, bracket_low, rate, effective_from
      FROM tax_tables WHERE jurisdiction = 'MX' AND tax_type = 'isr' AND filing_status IS NULL
     ORDER BY tax_year, pay_frequency, effective_from, bracket_order LIMIT 1
    RETURNING concat_ws(' ', jurisdiction, tax_type, tax_year::text, pay_frequency, 'from', effective_from::text, 'bracket', bracket_order::text) AS label`;

  it('the same bracket is refused, and the same place in a table of another date is not', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT s');
      await expect(admin.query(COPY)).rejects.toMatchObject({ code: '23505', constraint: 'tax_tables_bracket_key' });
      await admin.query('ROLLBACK TO SAVEPOINT s');
      const other = await admin.query(COPY.replace('rate, effective_from\n', "rate, DATE '1990-01-01'\n"));
      expect(other.rowCount).toBe(1);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('an installation that already holds one twice stops with its name, and both rows stay', async () => {
    expect(FILE).toBeDefined();
    const sql = fs.readFileSync(path.join(MIGRATIONS, FILE!), 'utf-8');
    await admin.query('BEGIN');
    try {
      await admin.query('DROP INDEX tax_tables_bracket_key');
      const { label } = (await admin.query<{ label: string }>(COPY)).rows[0];
      const count = async (): Promise<string> => (await admin.query<{ n: string }>('SELECT count(*) AS n FROM tax_tables')).rows[0].n;
      const before = await count();
      await admin.query('SAVEPOINT s');
      const failure = await admin.query(sql).then(() => null, (e: Error) => e.message);
      await admin.query('ROLLBACK TO SAVEPOINT s');
      expect(failure).toContain('tax_tables holds 1 bracket(s) more than once');
      expect(failure).toContain(`${label} (2 rows)`);
      // safe-error-log.ts drops what a server error quotes with ": the name must survive it.
      expect(failure).not.toContain('"');
      expect(await count()).toBe(before);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
