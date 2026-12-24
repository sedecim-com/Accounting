import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { Command } from 'commander';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { query, closeDatabase, enterTenant, withTenant, withTransaction } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createJournalEntry, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { sealYearOfOpening } from '../../src/services/accounting/opening-prior-year.js';
import { ensureFiscalYear } from '../../src/services/accounting/fiscal-calendar-service.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { editAsset } from '../../src/services/assets/asset-edit.js';
import { reconcileAssetRegister } from '../../src/services/assets/asset-reconcile.js';
import { importRecords } from '../../src/services/record-import/engine.js';
import { assetImport } from '../../src/services/assets/asset-import.js';
import { ValidationError } from '../../src/utils/errors.js';
import { registerAssetCommand } from '../../src/cli/asset-command.js';

/**
 * MNE-001-1269 (#1301) · `asset import` against Postgres.
 *
 * THE CASE OF THE ACCEPTANCE. A machine of 120,000.00 at 120 months with no
 * salvage value, in use since January 2025: 24 months of 1,000.00 are
 * 24,000.00 at 31 December 2026, the day of the opening balance.
 *
 *   1260 Dr 120,000.00 · 1290 Cr 24,000.00 · 3100 Cr 96,000.00
 *   January 2027 posts 1,000.00 → 25,000.00 accumulated
 *
 * With 26,000.00 on 1290 the register explains 24,000.00: 2,000.00 apart.
 * All data is synthetic.
 */

const DIR = mkdtempSync(path.join(tmpdir(), 'mne1269-'));
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
let f: Fixture;
let openingId: string;

const HEADER = 'nombre,clase,fecha_de_adquisicion,costo,valor_de_desecho,vida_util_meses,depreciacion_acumulada';
const LATHE = 'Torno sintético,Maquinaria y Equipo,2025-01-01,"120,000.00",,120,"24,000.00"\n';
const GOOD = `${HEADER}\n${LATHE}`;

async function opening(accumulated: string, cost = '120000.00'): Promise<void> {
  const capital = (Number(cost) - Number(accumulated)).toFixed(2);
  openingId = await withTransaction(async (client) => {
    const e = await createJournalEntry(
      f.entityId, '2026-12-31', 'adjusting' as never, 'Synthetic opening balance',
      [
        { account_id: f.cuentas['1260'], debit_amount: cost, credit_amount: null, description: 'machinery' },
        { account_id: f.cuentas['1290'], debit_amount: null, credit_amount: accumulated, description: 'accumulated' },
        { account_id: f.cuentas['3100'], debit_amount: null, credit_amount: capital, description: 'capital' },
      ] as never,
      f.userId, { sourceType: 'opening_balance', autoPost: true, client }
    );
    await sealYearOfOpening(client, f.entityId, e.id, f.userId);
    return e.id;
  });
}

const ctx = () => ({ scope: entityScope(f.tenantId, f.entityId), country: 'MX', userId: f.userId });
const load = (csv: string, dryRun = false) =>
  withTenant(f.tenantId, async () => importRecords(await assetImport(ctx()), Buffer.from(csv), ctx(), { dryRun }));
const refusal = async (csv: string, dryRun = false): Promise<ValidationError> => {
  const err = await load(csv, dryRun).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ValidationError);
  return err as ValidationError;
};
const defects = async (csv: string) =>
  ((await refusal(csv)).details as { defects: { row: number; column: string }[] }).defects.map((d) => [d.row, d.column]);
const assets = async () =>
  (await query<Record<string, unknown>>(
    `SELECT id, asset_number, asset_name, serial_number, acquisition_date::text AS acquired, acquisition_cost::text AS cost,
            opening_accumulated_depreciation::text AS opening, accumulated_depreciation::text AS accumulated,
            current_book_value::text AS book, useful_life_months AS months, tags
       FROM fixed_assets WHERE entity_id = $1 ORDER BY asset_number COLLATE "C"`, [f.entityId]
  )).rows;
const count = async (table: 'journal_entries' | 'audit_log'): Promise<number> =>
  Number((await query<{ n: string }>(
    `SELECT count(*) AS n FROM ${table} WHERE ${table === 'audit_log' ? "entity_type = 'fixed_assets' AND legal_entity_id" : 'entity_id'} = $1`,
    [f.entityId]
  )).rows[0].n);
const period = async (year: number, month: number): Promise<string> =>
  (await query<{ id: string }>(
    `SELECT id FROM fiscal_periods WHERE entity_id = $1 AND start_date = make_date($2, $3, 1)`, [f.entityId, year, month]
  )).rows[0].id;

beforeEach(async () => {
  f = await crearInquilino('MNE-001-1269 asset import');
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await ensureFiscalYear(f.entityId, 2027, new Date(), { actor: async () => f.userId });
}, 120_000);
afterAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  await closeDatabase();
});

describe('MNE-001-1269 · the register against the opening balance', () => {
  it('26,000.00 on 1290 against 24,000.00 in the file: names the account and the 2,000.00, and writes nothing', async () => {
    await opening('26000.00');
    for (const dryRun of [true, false]) {
      const err = await refusal(GOOD, dryRun);
      expect(err.message).toMatch(/2026-12-31/);
      expect(err.message).toMatch(/1290 \(accumulated depreciation\): register 24000\.00, ledger 26000\.00, difference 2000\.00/);
      expect(err.message).not.toMatch(/1260/);
      expect(err.details).toMatchObject({ as_of: '2026-12-31', accounts: [{ code: '1290', difference: '2000.00' }] });
    }
    expect(await assets()).toHaveLength(0);
    expect(await count('audit_log')).toBe(0);
  });

  it('an account the file says nothing of is compared too: the file carries the whole register', async () => {
    await opening('24000.00', '150000.00');
    expect((await refusal(GOOD)).message).toMatch(/1260 \(cost\): register 120000\.00, ledger 150000\.00, difference 30000\.00/);
  });

  it('with no opening balance posted, or with it reversed, there is nothing to compare: refused', async () => {
    expect((await refusal(GOOD)).message).toMatch(/no opening balance/);
    await opening('24000.00');
    await load(GOOD, true);
    await query(`UPDATE fiscal_periods SET status = 'open' WHERE entity_id = $1`, [f.entityId]);
    await reverseJournalEntry(openingId, f.userId, { reason: 'Synthetic: loaded wrong', reversalDate: '2026-12-31' });
    expect((await refusal(GOOD)).message).toMatch(/no opening balance/);
  });
});

describe('MNE-001-1269 · the load', () => {
  it('the rehearsal compares and writes nothing; the load creates the asset, posts nothing, and leaves its trail', async () => {
    await opening('24000.00');
    const entries = await count('journal_entries');
    const rehearsed = await load(GOOD, true);
    expect(rehearsed).toMatchObject({ dry_run: true, created: 1, register_tie: { as_of: '2026-12-31', balanced: true } });
    expect(rehearsed.register_tie!.rows.find((r) => r.code === '1290')).toMatchObject({ register: '24000.00', ledger: '24000.00' });
    expect(await assets()).toHaveLength(0);

    expect(await load(GOOD)).toMatchObject({ created: 1, already_there: 0 });
    const [lathe] = await assets();
    expect(lathe).toMatchObject({
      asset_name: 'Torno sintético', acquired: '2025-01-01', cost: '120000.0000', months: 120,
      opening: '24000.0000', accumulated: '24000.0000', book: '96000.0000',
      tags: { contabilizacion: { estado: 'ya_contabilizado', asiento_de_origen_id: openingId } },
    });
    expect(await count('journal_entries')).toBe(entries);
    const trail = await query<{ v: Record<string, unknown> }>(
      `SELECT new_values AS v FROM audit_log WHERE legal_entity_id = $1 AND entity_type = 'fixed_assets' AND action = 'create'`, [f.entityId]
    );
    expect(trail.rows.map((r) => r.v)).toEqual([expect.objectContaining({ source_sha256: sha256(GOOD), source_row: 2 })]);
  });

  it('January 2027 posts 1,000.00 and leaves 25,000.00; December 2026, already in the opening, is not posted again', async () => {
    await opening('24000.00');
    await load(GOOD);
    const december = await runMonthlyDepreciation(f.entityId, await period(2026, 12), f.userId);
    expect(december.processed).toBe(0);
    expect((await assets())[0]).toMatchObject({ accumulated: '24000.0000' });

    const january = await runMonthlyDepreciation(f.entityId, await period(2027, 1), f.userId);
    expect(january).toMatchObject({ processed: 1, errors: [] });
    const rows = await query(
      `SELECT ds.depreciation_expense::text AS expense, ds.accumulated_depreciation::text AS accumulated
         FROM depreciation_schedules ds JOIN fixed_assets fa ON fa.id = ds.asset_id AND fa.entity_id = $1 WHERE ds.is_posted`, [f.entityId]
    );
    expect(rows.rows).toEqual([{ expense: '1000.0000', accumulated: '25000.0000' }]);
    expect((await assets())[0]).toMatchObject({ accumulated: '25000.0000', book: '95000.0000' });
    expect((await reconcileAssetRegister(f.tenantId, f.entityId, '2027-01-31')).balanced).toBe(true);
    // The comparison is at the opening, so a month run since does not move it.
    expect(await load(GOOD)).toMatchObject({ created: 0, already_there: 1, register_tie: { balanced: true } });
  });

  it('a machine with its whole life in the opening is loaded, and no month is charged for it', async () => {
    await opening('144000.00', '240000.00');
    const old = LATHE.replace('Torno', 'Fresa').replace('2025-01-01', '2016-01-01').replace('24,000.00', '120,000.00');
    expect(await load(GOOD + old)).toMatchObject({ created: 2, register_tie: { balanced: true } });
    expect(await runMonthlyDepreciation(f.entityId, await period(2027, 1), f.userId)).toMatchObject({ processed: 1, errors: [] });
    expect((await assets()).find((a) => a.asset_name === 'Fresa sintético')).toMatchObject({ accumulated: '120000.0000', book: '0.0000' });
  });

  it('loading it again adds none: the same bytes, another file with the same asset, and after a correction', async () => {
    await opening('24000.00');
    await load(GOOD);
    expect(await load(GOOD)).toMatchObject({ created: 0, already_there: 1 });
    expect(await load(GOOD.replace('Torno', 'TORNO').replace('"120,000.00"', '120000'))).toMatchObject({ created: 0, already_there: 1 });
    const number = String((await assets())[0].asset_number);
    await editAsset(f.entityId, number, { acquisition_cost: '130000.00' }, 'Synthetic correction', f.userId);
    // The same bytes add none even so, and what no longer agrees is told, not refused: nothing would be created.
    expect(await load(GOOD)).toMatchObject({ created: 0, already_there: 1, register_tie: { balanced: false } });
    expect(await assets()).toHaveLength(1);
  });

  it('two loads at once leave the asset once', async () => {
    await opening('24000.00');
    const results = await Promise.all([load(GOOD), load(GOOD.replace('"120,000.00"', '120000.00'))]);
    expect(results.map((r) => r.created).sort()).toEqual([0, 1]);
    expect(await assets()).toHaveLength(1);
  });
});

describe('MNE-001-1269 · which rows are the same asset', () => {
  const TWO = `${HEADER},numero,serie\n`;
  const half = (number: string, serial: string) =>
    `Prensa sintética,Maquinaria y Equipo,2025-01-01,60000.00,,120,12000.00,${number},${serial}\n`;

  it('two alike with no number and no serial are refused; a number or a serial tells them apart', async () => {
    await opening('24000.00');
    const err = await refusal(TWO + half('', '') + half('', ''));
    expect(err.message).toMatch(/Row 3, column nombre: .*row 2.*number or its serial/);
    expect(await load(TWO + half('', 'S-1') + half('', 'S-2'), true)).toMatchObject({ created: 2 });
    expect(await load(TWO + half('INV-1', '') + half('INV-2', ''))).toMatchObject({ created: 2 });
    expect((await assets()).map((a) => a.asset_number)).toEqual(['INV-1', 'INV-2']);
    expect(await defects(TWO + half('INV-1', 'S-1') + half('inv-1', 'S-2'))).toEqual([[3, 'numero']]);
    // Known by its number, whatever else the new file says of it.
    expect(await load(TWO + half('INV-1', 'S-9') + half('INV-2', 'S-8'))).toMatchObject({ created: 0, already_there: 2 });
  });

  it('the same assets under other numbers double the register, and the comparison stops them', async () => {
    await opening('24000.00');
    await load(TWO + half('INV-1', '') + half('INV-2', ''));
    expect((await refusal(TWO + half('X-1', '') + half('X-2', ''))).message).toMatch(/1260 \(cost\): register 240000\.00, ledger 120000\.00/);
    expect(await assets()).toHaveLength(2);
  });
});

describe('MNE-001-1269 · the rows that cannot be loaded', () => {
  it('a row with no acquisition date is refused, and says it is the INPC factor that would be lost', async () => {
    await opening('24000.00');
    const err = await refusal(GOOD.replace('2025-01-01', ''));
    expect(err.message).toMatch(/Row 2, column fecha_de_adquisicion: .*INPC/);
    expect(await assets()).toHaveLength(0);
  });

  it('names the row and the column of every datum, in one refusal', async () => {
    await opening('24000.00');
    const csv =
      `${HEADER},metodo,cuenta_de_activo\n` +
      ',Maquinaria y Equipo,2025-01-01,1,,120,,,\n' + // 2: no name
      'Tres,No hay tal clase,2025-01-01,1,,120,,,\n' + // 3
      'Cuatro,Maquinaria y Equipo,31/01/2025,1,,120,,,\n' + // 4: another date format
      'Cinco,Maquinaria y Equipo,2025-02-31,1,,120,,,\n' + // 5: no such day
      'Seis,Maquinaria y Equipo,2025-01-01,"1.234,56",,120,,,\n' + // 6: the decimal comma
      'Siete,Maquinaria y Equipo,2025-01-01,120.000,,120,,,\n' + // 7: thousands or decimals
      'Ocho,Maquinaria y Equipo,2025-01-01,,,120,,,\n' + // 8: no cost
      'Nueve,Maquinaria y Equipo,2025-01-01,100,,diez,,,\n' + // 9
      'Diez,Maquinaria y Equipo,2025-01-01,100,,120,,lineal,\n' + // 10
      'Once,Maquinaria y Equipo,2025-01-01,100,,120,,,9999-X\n' + // 11
      'Doce,Maquinaria y Equipo,2027-01-15,100,,120,,,\n'; // 12: bought after the opening
    expect(await defects(csv)).toEqual([
      [2, 'nombre'], [3, 'clase'], [4, 'fecha_de_adquisicion'], [5, 'fecha_de_adquisicion'], [6, 'costo'], [7, 'costo'],
      [8, 'costo'], [9, 'vida_util_meses'], [10, 'metodo'], [11, 'cuenta_de_activo'], [12, 'fecha_de_adquisicion'],
    ]);
    // What only the registration can judge also comes out together.
    expect(await defects(
      `${HEADER}\n` +
      'Uno,Maquinaria y Equipo,2025-01-01,100.00,100.00,120,\n' + // salvage reaches the cost
      LATHE +
      'Tres,Maquinaria y Equipo,2025-01-01,100.00,,120,100.01\n' // more than it can depreciate
    )).toEqual([[2, 'valor_de_desecho'], [4, 'depreciacion_acumulada']]);
    expect(await assets()).toHaveLength(0);
  });
});

describe('MNE-001-1269 · the command', () => {
  const run = async (csv: string, ...flags: string[]): Promise<{ code?: number; err: string }> => {
    const file = path.join(DIR, 'activos.csv');
    writeFileSync(file, csv);
    let code: number | undefined;
    const err: string[] = [];
    const [stdout, stderr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = ((c: string) => { err.push(c); return true; }) as typeof process.stderr.write;
    try {
      const plain = (s: string) => s;
      const program = new Command('mnemosine');
      registerAssetCommand(program, {
        palette: { dim: plain, bold: plain, cyan: plain, red: plain, green: plain, yellow: plain },
        shutdown: (c) => { code = c; },
        reportError: (e) => { err.push((e as Error).message); },
      });
      await program.parseAsync(['asset', 'import', '--file', file, '--tenant', f.tenantId, '--entity', f.entityId, ...flags], { from: 'user' });
    } finally {
      [process.stdout.write, process.stderr.write] = [stdout, stderr];
    }
    return { code, err: err.join('') };
  };

  it('--dry-run says the accounts agree, or exits 4 with the difference; --yes loads', async () => {
    await opening('24000.00');
    const rehearsed = await run(GOOD, '--dry-run');
    expect(rehearsed).toMatchObject({ code: 0, err: expect.stringContaining('As of 2026-12-31 the register agrees') });
    expect(await assets()).toHaveLength(0);
    const apart = await run(GOOD.replace('24,000.00', '22,000.00'), '--dry-run');
    expect(apart).toMatchObject({ code: 4, err: expect.stringContaining('difference 2000.00') });
    expect(await run(GOOD, '--yes')).toMatchObject({ code: 0, err: expect.stringContaining('1 created') });
    expect(await assets()).toHaveLength(1);
  });
});
