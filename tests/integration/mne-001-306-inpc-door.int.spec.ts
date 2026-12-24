import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { recordIncomeTaxInput } from '../../src/services/fiscal/provisional-income-tax-inputs.js';
import { buildProvisionalIncomeTaxWorkpaper } from '../../src/services/fiscal/provisional-income-tax.js';
import { registerInpcCommand } from '../../src/cli/inpc-command.js';

// ============================================================
// MNE-001-306 (#308) · THE INPC DOOR: import, list and check over table 065
//
// An entity with pending losses cannot settle its provisional ISR without the
// INPC (LISR art. 57): the losses of the 2025 return, updated through December
// 2025, must reach June 2026 for the August payment. Before this task the
// binary had no way to load the series, so the paper refused with
// ISR-WP-LOSSES-NOT-UPDATED unless a person captured the losses already
// updated. This spec loads a SYNTHETIC series with its base through the three
// commands and shows that paper stop refusing.
//
// HAND FIGURES: losses 30 000.00 through 2025-12; INPC 140 (2025-12) and
// 142.8 (2026-06), base «MNE-001-306 sintética» → factor 1.0200 → 30 600.00.
// ============================================================

apartarCatalogos('inpc_serie');

const BASE = 'MNE-001-306 sintética';
const plain = {
  dim: (x: string) => x, bold: (x: string) => x, cyan: (x: string) => x,
  red: (x: string) => x, green: (x: string) => x, yellow: (x: string) => x,
};

let f: Fixture;
let email: string;
let dir: string;

interface CliResult { exitCode?: number; out: string; err: string; errs: unknown[] }

async function cli(argv: string[]): Promise<CliResult> {
  let exitCode: number | undefined;
  const out: string[] = [];
  const err: string[] = [];
  const errs: unknown[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerInpcCommand(p, {
      palette: plain,
      shutdown: (c: number) => { exitCode ??= c; },
      reportError: (e: unknown) => { errs.push(e); },
    });
    await p.parseAsync(['node', 'mnemosine', 'inpc', ...argv, '-e', f.entityId, '-t', f.tenantId, '-u', email]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return { exitCode, out: out.join(''), err: err.join(''), errs };
}

const json = <T>(r: CliResult): T => JSON.parse(r.out) as T;

function file(name: string, text: string): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, text);
  return p;
}

const august = () =>
  buildProvisionalIncomeTaxWorkpaper({
    tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 8,
    ptuPaidInYear: '0', priorProvisionalPayments: '0', priorProvisionalReason: 'no payment made this year',
  });

const loaded = async () =>
  Number((await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM inpc_serie')).rows[0].n);

/** Seven months, 2025-12 to 2026-06, with the base in a column. */
const SERIES =
  'anio,mes,valor,base\n' +
  `2025,12,140,${BASE}\n2026,1,140.5,${BASE}\n2026,2,141,${BASE}\n2026,3,141.3,${BASE}\n` +
  `2026,4,141.9,${BASE}\n2026,5,142.4,${BASE}\n2026,6,142.8,${BASE}\n`;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-001-306-'));
  f = await crearInquilino('MNE-001-306 INPC door', { taxRegime: '601' });
  await seedPolicies({ tenantId: f.tenantId });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await createJournalEntry(
    f.entityId, new Date(Date.UTC(2026, 1, 10)), JournalEntryType.STANDARD, 'MNE-001-306',
    [
      { account_id: f.roles['cxc'], debit_amount: '1000000.00', credit_amount: null, description: 'x' },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '1000000.00', description: 'x' },
    ],
    f.userId, { autoPost: true }
  );
  const scope = entityScope(f.tenantId, f.entityId);
  const source = { sourceFiscalYear: 2025, sourceFiledOn: '2026-03-20', sourceDocument: 'Declaración anual 2025, operación 000306' };
  await recordIncomeTaxInput(scope, { kind: 'profit_coefficient', value: '0.0875', ...source });
  await recordIncomeTaxInput(scope, { kind: 'pending_tax_losses', value: '30000.00', updatedThrough: '2025-12', ...source });
}, 180_000);

afterAll(async () => {
  fs.rmSync(dir, { recursive: true, force: true });
  await closeDatabase();
});

describe('the INPC door of the provisional ISR', () => {
  it('without the series, the paper refuses and names the command that loads it', async () => {
    const paper = await august();
    expect(paper.blockedBy).toEqual(['ISR-WP-LOSSES-NOT-UPDATED']);
    const finding = paper.findings.find((h) => h.codigo === 'ISR-WP-LOSSES-NOT-UPDATED');
    expect(finding?.mensaje).toContain('`mnemosine inpc import --file');

    const check = await cli(['check', '--since', '2025-12', '--until', '2026-06', '--json']);
    expect(check.exitCode, check.err).toBe(4);
    expect(json<{ rows: Array<{ check: string; level: string }> }>(check).rows).toEqual([
      expect.objectContaining({ check: 'inpc-series-loaded', level: 'fail' }),
    ]);
  }, 120_000);

  it('import refuses, writing nothing, a file without a base, an unknown source or a missing file', async () => {
    const noBase = await cli(['import', '--file', file('no-base.csv', 'anio,mes,valor\n2025,12,140\n'), '--source', 'manual']);
    expect(noBase.exitCode).toBe(4);
    expect(String(noBase.errs[0])).toContain('base');
    const badSource = await cli(['import', '--file', file('ok.csv', SERIES), '--source', 'banxico']);
    expect(badSource.exitCode).toBe(2);
    const missing = await cli(['import', '--file', path.join(dir, 'nope.csv'), '--source', 'manual']);
    expect(missing.exitCode).toBe(2);
    expect(await loaded()).toBe(0);
  }, 120_000);

  it('import loads the series idempotently by month and base, and a dry run writes nothing', async () => {
    const series = file('series.csv', SERIES);
    const dry = await cli(['import', '--file', series, '--source', 'manual', '--dry-run', '--json']);
    expect(dry.exitCode, dry.err).toBe(0);
    expect(json<{ rows: unknown[] }>(dry).rows).toEqual([
      expect.objectContaining({ first: '2025-12', last: '2026-06', offered: 7, inserted: 7, already_loaded: 0, dry_run: true }),
    ]);
    expect(await loaded()).toBe(0);

    const first = await cli(['import', '--file', series, '--source', 'manual', '--json']);
    expect(first.exitCode, first.err).toBe(0);
    expect(json<{ rows: unknown[] }>(first).rows).toEqual([
      expect.objectContaining({ bases: BASE, offered: 7, inserted: 7, already_loaded: 0, dry_run: false }),
    ]);
    const again = await cli(['import', '--file', series, '--source', 'manual', '--json']);
    expect(again.exitCode, again.err).toBe(0);
    expect(json<{ rows: unknown[] }>(again).rows).toEqual([
      expect.objectContaining({ offered: 7, inserted: 0, already_loaded: 7 }),
    ]);
    expect(await loaded()).toBe(7);

    // A published index does not change: a file that says otherwise is refused whole.
    const other = file('other.csv', `anio,mes,valor,base\n2026,6,150,${BASE}\n2026,7,143,${BASE}\n`);
    const contradicted = await cli(['import', '--file', other, '--source', 'manual']);
    expect(contradicted.exitCode).toBe(6);
    expect(await loaded()).toBe(7);
    const by = await query<{ loaded_by: string; source: string }>(
      'SELECT DISTINCT capturado_por::text AS loaded_by, fuente AS source FROM inpc_serie'
    );
    expect(by.rows).toEqual([{ loaded_by: f.userId, source: 'manual' }]);
  }, 120_000);

  it('list shows what is loaded with its base and source, within --since and --until', async () => {
    const r = await cli(['list', '--since', '2026-05', '--until', '2026-06', '--json']);
    expect(r.exitCode, r.err).toBe(0);
    expect(json<{ rows: unknown[] }>(r).rows).toEqual([
      expect.objectContaining({ period: '2026-05', value: '142.400000', base: BASE, source: 'manual' }),
      expect.objectContaining({ period: '2026-06', value: '142.800000', base: BASE, source: 'manual' }),
    ]);
  }, 120_000);

  it('check finds no gap up to June and names July and August when asked up to August', async () => {
    const june = await cli(['check', '--until', '2026-06', '--json']);
    expect(june.exitCode, june.err).toBe(0);
    expect(json<{ rows: Array<{ check: string; level: string }> }>(june).rows.map((c) => `${c.check}:${c.level}`)).toEqual([
      'inpc-series-loaded:ok', 'inpc-months-missing:ok', 'inpc-base-ambiguity:ok',
    ]);

    const augustCheck = await cli(['check', '--until', '2026-08', '--check', 'inpc-months-missing', '--json']);
    expect(augustCheck.exitCode).toBe(4);
    const rows = json<{ rows: Array<{ check: string; level: string; detail: string }> }>(augustCheck).rows;
    expect(rows.map((c) => c.check)).toEqual(['inpc-months-missing']);
    expect(rows[0]).toMatchObject({ level: 'fail' });
    expect(rows[0].detail).toContain('2026-07, 2026-08');
  }, 120_000);

  it('ACCEPTANCE: with the series loaded, the paper stops refusing and updates the losses by 1.0200', async () => {
    const paper = await august();
    expect(paper.blockedBy).toEqual([]);
    expect(paper.losses).toMatchObject({ updatedThrough: '2025-12', updatedTo: '2026-06', factor: '1.0200' });
    expect(paper.figures.pendingLosses).toBe('30600.0000');
  }, 120_000);
});
