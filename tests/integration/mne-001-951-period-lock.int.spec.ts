import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { query, closeDatabase } from '../../src/database/connection.js';
import { registerPeriodCommand } from '../../src/cli/period-command.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-951 (#1068), first half · `period lock` WRITES 'locked'
//
// The state existed (001_core_schema.sql) and posting already refused it,
// but nothing wrote it. Through the leaf, against a migrated Postgres:
// October in hard_close goes to locked with its audit row; every other
// state is refused and nothing is written; a locked month is never reopened.
// A case that writes uses its own sibling entity.
// ============================================================

let f: Fixture;
let email: string;

const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };

interface CliResult { exitCode?: number; out: string; err: string }

async function cli(argv: string[], fx: Fixture): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerPeriodCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => {
        const x = e as { localized?: () => string; message: string };
        r.err += `${x.localized ? x.localized() : x.message}\n`;
      },
    });
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', fx.entityId, '-t', fx.tenantId, '-u', email]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

const statusOf = async (periodId: string): Promise<string> =>
  (await query<{ status: string }>('SELECT status FROM fiscal_periods WHERE id = $1', [periodId])).rows[0].status;

const auditOf = async (periodId: string) =>
  (await query<{ action: string; old_values: unknown; new_values: unknown; reason: string | null; user_id: string }>(
    `SELECT action, old_values, new_values, reason, user_id FROM audit_log
      WHERE entity_type = 'fiscal_period' AND entity_id = $1 ORDER BY timestamp`,
    [periodId]
  )).rows;

const setStatus = (fx: Fixture, month: number, status: string) =>
  query('UPDATE fiscal_periods SET status = $3 WHERE id = $1 AND entity_id = $2', [fx.periodos[month], fx.entityId, status]);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-951 · period lock');
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  setLanguage('en');
}, 180_000);

afterAll(async () => {
  resetLanguage();
  await closeDatabase();
});

describe('period lock', () => {
  it('moves a hard-closed October to locked, with one audit row carrying the reason', async () => {
    const a = await crearEntidadHermana(f, 'MNE-001-951 · lock October');
    await setStatus(a, 10, 'hard_close');

    const r = await cli(['period', 'lock', '2026-10', '--reason', 'IVA de octubre presentado', '--yes', '--json'], a);
    expect(r.exitCode, r.err).toBe(0);
    const row = (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows[0];
    expect(row).toMatchObject({ previous_status: 'hard_close', status: 'locked', dry_run: false, locked_by: email });

    expect(await statusOf(a.periodos[10])).toBe('locked');
    const audit = await auditOf(a.periodos[10]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      // The CHECK of migration 001 admits eight actions; 'close' is the one every
      // closing transition of a period writes, and new_values says which.
      action: 'close',
      old_values: { status: 'hard_close' },
      new_values: { status: 'locked' },
      reason: 'IVA de octubre presentado',
      user_id: f.userId, // the person named by -u
    });
    // The neighbours are not touched.
    expect(await statusOf(a.periodos[9])).toBe('open');
    expect(await statusOf(a.periodos[11])).toBe('open');
  }, 60_000);

  it('--dry-run says what it would do and writes nothing, with no reason needed', async () => {
    const a = await crearEntidadHermana(f, 'MNE-001-951 · lock dry run');
    await setStatus(a, 10, 'hard_close');

    const r = await cli(['period', 'lock', '2026-10', '--dry-run'], a);
    expect(r.exitCode, r.err).toBe(0);
    expect(r.out).toMatch(/Would lock Periodo 10\/2026 \(hard_close → locked/);
    expect(await statusOf(a.periodos[10])).toBe('hard_close');
    expect(await auditOf(a.periodos[10])).toEqual([]);
  }, 60_000);

  it('refuses without --reason, and writes nothing', async () => {
    await setStatus(f, 10, 'hard_close');
    const r = await cli(['period', 'lock', '2026-10', '--yes'], f);
    expect(r.exitCode).toBe(2);
    expect(r.err).toMatch(/--reason/);
    expect(await statusOf(f.periodos[10])).toBe('hard_close');
    expect(await auditOf(f.periodos[10])).toEqual([]);
    await setStatus(f, 10, 'open');
  }, 60_000);

  it('refuses a period that is open or soft closed: only a hard close is locked', async () => {
    await setStatus(f, 3, 'soft_close');
    for (const [month, status] of [[3, 'soft_close'], [4, 'open']] as const) {
      const r = await cli(['period', 'lock', `2026-${String(month).padStart(2, '0')}`, '--reason', 'x', '--yes'], f);
      expect(r.exitCode, `${status}: ${r.out}`).toBe(5);
      expect(r.err).toMatch(new RegExp(`'${status}'.*hard close`));
      expect(await statusOf(f.periodos[month])).toBe(status);
      expect(await auditOf(f.periodos[month])).toEqual([]);
    }
    await setStatus(f, 3, 'open');
  }, 60_000);

  it('refuses a period already locked, and a locked period is never reopened', async () => {
    const a = await crearEntidadHermana(f, 'MNE-001-951 · already locked');
    await setStatus(a, 10, 'hard_close');
    expect((await cli(['period', 'lock', '2026-10', '--reason', 'first', '--yes'], a)).exitCode).toBe(0);

    const again = await cli(['period', 'lock', '2026-10', '--reason', 'second', '--yes'], a);
    expect(again.exitCode).toBe(5);
    expect(again.err).toMatch(/already locked/);

    const reopen = await cli(['period', 'reopen', '2026-10', '--force', '--reason', 'try', '--yes'], a);
    expect(reopen.exitCode).not.toBe(0);
    expect(reopen.err).toMatch(/'locked'/);

    expect(await statusOf(a.periodos[10])).toBe('locked');
    expect((await auditOf(a.periodos[10])).map((x) => x.reason)).toEqual(['first']);
  }, 60_000);

  it("does not reach a sibling entity's period by its id", async () => {
    const a = await crearEntidadHermana(f, 'MNE-001-951 · sibling');
    await setStatus(a, 10, 'hard_close');
    const r = await cli(['period', 'lock', a.periodos[10], '--reason', 'x', '--yes'], f);
    expect(r.exitCode).not.toBe(0);
    expect(await statusOf(a.periodos[10])).toBe('hard_close');
    expect(await auditOf(a.periodos[10])).toEqual([]);
  }, 60_000);
});
