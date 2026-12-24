import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { registerPeriodCommand } from '../../src/cli/period-command.js';
import { archivarArtefacto } from '../../src/services/sat/anexo24/artefactos.js';
import { restorePeriodStatus } from '../../src/services/accounting/fiscal-calendar-service.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-951 (#1068), second half · `period reopen` NAMES WHAT LEFT THE SYSTEM
//
// The case of the acceptance: October, with its IVA recorded as filed and its
// trial balance generated, reopened with no notice at all. Now the leaf names,
// before it writes, each return recorded in filed_tax_returns (migration 337),
// each Anexo 24 file in sat_anexo24_artefactos and the month's closing pack,
// and says a complementary may be owed; --dry-run and --json list them. It
// warns and does not block: the reopen still happens, and nothing goes to the SAT.
// Returns, acknowledgements and seals are invented.
// ============================================================

let f: Fixture;
let a: Fixture;
let email: string;
const SEAL = 'ab'.repeat(32);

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

type Row = Record<string, unknown>;
const rowOf = (r: CliResult): Row => (JSON.parse(r.out) as { rows: Row[] }).rows[0];

const statusOf = async (periodId: string): Promise<string> =>
  (await query<{ status: string }>('SELECT status FROM fiscal_periods WHERE id = $1', [periodId])).rows[0].status;
const reopenRows = async (periodId: string): Promise<number> =>
  Number((await query<{ n: string }>(
    `SELECT count(*) AS n FROM audit_log WHERE entity_type = 'fiscal_period' AND entity_id = $1 AND action = 'reopen'`,
    [periodId]
  )).rows[0].n);

async function fileReturn(
  fx: Fixture,
  obligation: 'iva_monthly' | 'isr_provisional',
  period: string,
  filedOn: string,
  ack: string,
  payable: string
): Promise<void> {
  await query(
    `INSERT INTO filed_tax_returns (entity_id, obligation, period, return_type, filed_on,
       acknowledgement_number, amount_payable, recorded_by)
     VALUES ($1, $2, $3::date, 'original', $4::date, $5, $6, $7)`,
    [fx.entityId, obligation, `${period}-01`, filedOn, ack, payable, fx.userId]
  );
}

async function anexo24(fx: Fixture, kind: 'balanza' | 'catalogo', year: number, month: number): Promise<void> {
  await archivarArtefacto({
    tenantId: fx.tenantId, entityId: fx.entityId, tipo: kind, version: '1.3', rfc: 'XAXX010101000',
    anio: year, mes: month, tipoEnvio: 'N', xml: `<synthetic kind="${kind}" year="${year}" month="${month}"/>`,
    politicaSellado: 'no_sellar', hallazgos: [], generadoPor: fx.userId,
  });
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-951 · reopen names what was filed');
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  a = await crearEntidadHermana(f, 'MNE-001-951 · October filed');

  // October, hard closed: its IVA (12,400.00 payable) and its ISR (3,100.00)
  // recorded as filed on 17 November, its trial balance and its chart
  // generated, and its closing pack issued.
  await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1 AND entity_id = $2`, [a.periodos[10], a.entityId]);
  await fileReturn(a, 'iva_monthly', '2026-10', '2026-11-17', 'OP-SYN-1001', '12400.00');
  await fileReturn(a, 'isr_provisional', '2026-10', '2026-11-17', 'OP-SYN-1002', '3100.00');
  await anexo24(a, 'balanza', 2026, 10);
  await anexo24(a, 'catalogo', 2026, 10);
  await query(
    `INSERT INTO closing_packs (entity_id, fiscal_period_id, seal, body, generated_by)
     VALUES ($1, $2, $3, '{}'::jsonb, $4)`,
    [a.entityId, a.periodos[10], SEAL, a.userId]
  );
  // What must NOT be named: September's return and balance, and the sister
  // entity's own October return.
  await fileReturn(a, 'iva_monthly', '2026-09', '2026-10-16', 'OP-SYN-0901', '9000.00');
  await anexo24(a, 'balanza', 2026, 9);
  await fileReturn(f, 'iva_monthly', '2026-10', '2026-11-17', 'OP-SYN-SISTER', '1.00');
  setLanguage('en');
}, 180_000);

afterAll(async () => {
  // The real reopens above leave their months open. `doctor` reads reopened
  // periods across the whole database (aud3-silencios checks it comes back
  // to «none left open»), so each month this file reopened goes back to a
  // close, with the audit row a close writes.
  const reopened = await query<{ id: string; entity_id: string }>(
    `SELECT fp.id, fp.entity_id FROM fiscal_periods fp
       JOIN legal_entities le ON le.id = fp.entity_id
      WHERE le.tenant_id = $1 AND fp.status = 'open'
        AND EXISTS (SELECT 1 FROM audit_log a
                     WHERE a.entity_type = 'fiscal_period' AND a.entity_id = fp.id AND a.action = 'reopen')`,
    [f.tenantId]
  );
  for (const p of reopened.rows) {
    await restorePeriodStatus(p.entity_id, p.id, 'soft_close', f.userId, 'MNE-001-951 test teardown');
  }
  resetLanguage();
  await closeDatabase();
});

describe('period reopen names the record of the month before it writes', () => {
  it('--dry-run --json lists the two returns, the two Anexo 24 files and the pack, and writes nothing', async () => {
    const r = await cli(['period', 'reopen', '2026-10', '--force', '--reason', 'look first', '--dry-run', '--json'], a);
    expect(r.exitCode, r.err).toBe(0);
    const row = rowOf(r);
    expect(row).toMatchObject({ period: 'Periodo 10/2026', previous_status: 'hard_close', dry_run: true, complementary_may_be_due: true });
    expect(row.filed_returns).toEqual([
      { obligation: 'isr_provisional', period: '2026-10', state: null, return_type: 'original', filed_on: '2026-11-17', acknowledgement: 'OP-SYN-1002' },
      { obligation: 'iva_monthly', period: '2026-10', state: null, return_type: 'original', filed_on: '2026-11-17', acknowledgement: 'OP-SYN-1001' },
    ]);
    expect((row.anexo24_files as Row[]).map((x) => [x.kind, x.year, x.month, x.submission, x.sealed])).toEqual([
      ['balanza', 2026, 10, 'N', false],
      ['catalogo', 2026, 10, 'N', false],
    ]);
    expect((row.closing_packs as Row[]).map((x) => x.seal)).toEqual([SEAL]);

    expect(await statusOf(a.periodos[10])).toBe('hard_close');
    expect(await reopenRows(a.periodos[10])).toBe(0);
  }, 60_000);

  it('--dry-run in text names each one and says a complementary may be owed', async () => {
    const r = await cli(['period', 'reopen', '2026-10', '--force', '--reason', 'look first', '--dry-run'], a);
    expect(r.exitCode, r.err).toBe(0);
    for (const named of ['OP-SYN-1001', 'OP-SYN-1002', 'trial balance 2026-10', 'chart of accounts 2026-10', SEAL.slice(0, 12)]) {
      expect(r.out, named).toContain(named);
    }
    expect(r.out).toMatch(/complementary return may be owed/);
    expect(r.out).not.toMatch(/OP-SYN-0901|OP-SYN-SISTER|2026-09/);
    expect(await statusOf(a.periodos[10])).toBe('hard_close');
  }, 60_000);

  it('the real reopen names them BEFORE it writes, then reopens: it warns, it does not block', async () => {
    const r = await cli(['period', 'reopen', '2026-10', '--force', '--reason', 'CFDI de CFE de octubre', '--yes'], a);
    expect(r.exitCode, r.err).toBe(0);
    const named = r.out.indexOf('OP-SYN-1001');
    const done = r.out.indexOf('is open again');
    expect(named).toBeGreaterThanOrEqual(0);
    expect(done).toBeGreaterThan(named);
    expect(r.out).toMatch(/complementary return may be owed/);
    expect(await statusOf(a.periodos[10])).toBe('open');
    expect(await reopenRows(a.periodos[10])).toBe(1);
  }, 60_000);

  it('a month with nothing filed reopens with empty lists and no notice', async () => {
    const b = await crearEntidadHermana(f, 'MNE-001-951 · nothing filed');
    await query(`UPDATE fiscal_periods SET status = 'soft_close' WHERE id = $1 AND entity_id = $2`, [b.periodos[6], b.entityId]);
    const text = await cli(['period', 'reopen', '2026-06', '--dry-run'], b);
    expect(text.exitCode, text.err).toBe(0);
    expect(text.out).toMatch(/Would reopen/);
    expect(text.out).not.toMatch(/complementary|left the system/);

    const r = await cli(['period', 'reopen', '2026-06', '--reason', 'x', '--yes', '--json'], b);
    expect(r.exitCode, r.err).toBe(0);
    expect(rowOf(r)).toMatchObject({
      previous_status: 'soft_close', dry_run: false, filed_returns: [], anexo24_files: [], closing_packs: [],
      complementary_may_be_due: false,
    });
    expect(await statusOf(b.periodos[6])).toBe('open');
  }, 60_000);

  it('period 13 names its Mes 13 balance and no monthly return; December keeps its own', async () => {
    const c = await crearEntidadHermana(f, 'MNE-001-951 · year end');
    const p13 = uuidv4();
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, period_type, start_date, end_date, status)
       VALUES ($1, $2, $3, 13, 'Year-end adjustments 2026', 'adjustment', '2026-12-31', '2026-12-31', 'hard_close')`,
      [p13, c.fiscalYearId, c.entityId]
    );
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1 AND entity_id = $2`, [c.periodos[12], c.entityId]);
    await fileReturn(c, 'iva_monthly', '2026-12', '2027-01-17', 'OP-SYN-1201', '500.00');
    await anexo24(c, 'balanza', 2026, 12);
    await anexo24(c, 'balanza', 2026, 13);

    const year = rowOf(await cli(['period', 'reopen', p13, '--force', '--reason', 'look first', '--dry-run', '--json'], c));
    expect(year.filed_returns).toEqual([]);
    expect((year.anexo24_files as Row[]).map((x) => [x.kind, x.month])).toEqual([['balanza', 13]]);

    const december = rowOf(await cli(['period', 'reopen', c.periodos[12], '--force', '--reason', 'look first', '--dry-run', '--json'], c));
    expect((december.filed_returns as Row[]).map((x) => x.acknowledgement)).toEqual(['OP-SYN-1201']);
    expect((december.anexo24_files as Row[]).map((x) => [x.kind, x.month])).toEqual([['balanza', 12]]);
  }, 60_000);
});
