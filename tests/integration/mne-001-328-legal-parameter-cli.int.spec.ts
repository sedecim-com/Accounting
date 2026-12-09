import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { query, closeDatabase } from '../../src/database/connection.js';
import { registerLegalParameterCommand } from '../../src/cli/legal-parameter-command.js';
import { checkLegalParametersInForce } from '../../src/ai/doctor-service.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';

// ============================================================
// MNE-001-328 (#123) · THE LAW FROM THE TERMINAL, AGAINST POSTGRES
//
// `legal-parameter import` loads synthetic rows (`test.m328.*`, a prefix no
// reader uses) with their source and who loaded them; `list` shows each
// validity with the day it ends; an overlap and a missing --source write
// nothing; and `doctor` fails on a key with a reader once its row is gone.
// `legal_parameters` is global: the whole table is set aside and given back.
// ============================================================

apartarCatalogos('legal_parameters');

const KEY = 'test.m328.rate';
const SOURCE = 'https://www.dof.gob.mx/nota_detalle.php?codigo=m328';
let f: Fixture;
let email: string;
let dir: string;

const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };
interface CliResult { exitCode?: number; out: string; err: string }

async function cli(argv: string[]): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerLegalParameterCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', f.entityId, '-t', f.tenantId, '-u', email]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

/** Writes rows to a JSON file of this run and returns its path. */
function file(name: string, rows: unknown): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, JSON.stringify(rows));
  return p;
}
const row = (effective_from: string, value: string | null) => ({ jurisdiction: 'MX', key: KEY, effective_from, value, unit: 'rate' });
const rowsOf = (r: CliResult) => (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows;

interface Stored { effective_from: string; value: string | null; source_url: string; created_by: string | null }
const stored = async (): Promise<Stored[]> =>
  (await query<Stored>(
    `SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, value, source_url, created_by::text AS created_by
       FROM legal_parameters WHERE jurisdiction = 'MX' AND key = $1 ORDER BY effective_from`,
    [KEY]
  )).rows;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-328 · legal-parameter');
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm328-int-'));
}, 180_000);

afterAll(async () => {
  fs.rmSync(dir, { recursive: true, force: true });
  await query('DELETE FROM legal_parameters WHERE key LIKE $1', ['test.m328.%']);
  await closeDatabase();
});

describe('legal-parameter import and list', () => {
  it('loads two validities with their source and who loaded them, and list shows where each ends', async () => {
    const r = await cli(['legal-parameter', 'import', file('two.json', [row('2024-01-01', '0.1000'), row('2026-01-01', '0.1600')]), '--source', SOURCE, '--json']);
    expect(r.exitCode, r.err).toBe(0);
    expect(rowsOf(r).map((x) => [x.effective_from, x.status])).toEqual([['2024-01-01', 'inserted'], ['2026-01-01', 'inserted']]);
    expect(await stored()).toEqual([
      { effective_from: '2024-01-01', value: '0.1000', source_url: SOURCE, created_by: f.userId },
      { effective_from: '2026-01-01', value: '0.1600', source_url: SOURCE, created_by: f.userId },
    ]);

    const all = await cli(['legal-parameter', 'list', '--key', 'test.m328', '--json']);
    expect(all.exitCode, all.err).toBe(0);
    expect(rowsOf(all)).toEqual([
      { jurisdiction: 'MX', key: KEY, value: '0.1000', unit: 'rate', effective_from: '2024-01-01', effective_until: '2025-12-31', source_url: SOURCE, source_note: null },
      { jurisdiction: 'MX', key: KEY, value: '0.1600', unit: 'rate', effective_from: '2026-01-01', effective_until: null, source_url: SOURCE, source_note: null },
    ]);

    const onDay = await cli(['legal-parameter', 'list', '--key', KEY, '--as-of', '2025-12-31', '--json']);
    expect(rowsOf(onDay).map((x) => x.value)).toEqual(['0.1000']);
    const next = await cli(['legal-parameter', 'list', '--key', KEY, '--as-of', '2026-01-01', '--jurisdiction', 'mx', '--json']);
    expect(rowsOf(next).map((x) => x.value)).toEqual(['0.1600']);
    expect(rowsOf(await cli(['legal-parameter', 'list', '--key', KEY, '--jurisdiction', 'US', '--json']))).toEqual([]);
  });

  it('runs twice without writing twice, and a dry run judges without writing', async () => {
    const again = await cli(['legal-parameter', 'import', file('again.json', [row('2024-01-01', '0.1'), row('2026-01-01', '0.16')]), '--source', SOURCE, '--json']);
    expect(again.exitCode, again.err).toBe(0);
    expect(rowsOf(again).map((x) => x.status)).toEqual(['already_loaded', 'already_loaded']);

    const dry = await cli(['legal-parameter', 'import', file('dry.json', [row('2027-01-01', '0.1700')]), '--source', SOURCE, '--dry-run', '--json']);
    expect(dry.exitCode, dry.err).toBe(0);
    expect(rowsOf(dry).map((x) => x.status)).toEqual(['would_insert']);
    expect((await stored()).map((s) => s.effective_from)).toEqual(['2024-01-01', '2026-01-01']);
  });

  it('refuses an overlap, a second figure on a date, and a missing source, writing nothing', async () => {
    const inside = await cli(['legal-parameter', 'import', file('inside.json', [row('2027-01-01', '0.1700'), row('2025-01-01', '0.1300')]), '--source', SOURCE]);
    expect(inside.exitCode).toBe(6);
    expect(inside.err).toContain('Row 2 overlaps the law');
    expect(inside.err).toContain('2024-01-01');

    const sameDay = await cli(['legal-parameter', 'import', file('same.json', [row('2026-01-01', '0.1700')]), '--source', SOURCE]);
    expect(sameDay.exitCode).toBe(6);
    expect(sameDay.err).toContain('0.1600 rate');

    const noSource = await cli(['legal-parameter', 'import', file('nosource.json', [row('2027-01-01', '0.1700')])]);
    expect(noSource.exitCode).toBe(2);
    expect(noSource.err).toContain('Missing --source');

    const notUrl = await cli(['legal-parameter', 'import', file('noturl.json', [row('2027-01-01', '0.1700')]), '--source', 'DOF']);
    expect(notUrl.exitCode).toBe(4);

    expect((await stored()).map((s) => s.effective_from)).toEqual(['2024-01-01', '2026-01-01']);
  });
});

describe('doctor and the law in force today', () => {
  it('fails naming a key with a reader once its row is gone, and the synthetic key is not one', async () => {
    const before = await checkLegalParametersInForce('2026-12-01');
    // A base that ran only the migrations has every key with a reader in force (migration 357
    // loads the separation cap, which the law seed alone used to carry).
    expect(before.level, before.detail).toBe('ok');
    expect(before.detail).not.toContain('aguinaldo.minimum_days');
    expect(before.detail).not.toContain(KEY);

    // The first key of the list, so it is among the three the detail names. Given back by apartarCatalogos.
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'MX' AND key = 'aguinaldo.minimum_days'`);
    const after = await checkLegalParametersInForce('2026-12-01');
    expect(after.level).toBe('fail');
    expect(after.detail).toContain('MX aguinaldo.minimum_days (never loaded)');
    expect(after.fix).toContain('mnemosine legal-parameter import');
  });
});
