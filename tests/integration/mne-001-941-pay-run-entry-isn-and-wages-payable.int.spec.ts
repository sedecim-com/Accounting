import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { writeFileSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import { query, getClient, closeDatabase } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { approveDraft, resolveReviewer } from '../../src/ai/draft-service.js';
import { resolveEntity } from '../../src/ai/context.js';
import { registerPayRunCommand } from '../../src/cli/pay-run-command.js';
import { registerTaxDepositCommand } from '../../src/cli/payroll-isn-command.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';

// ============================================================
// MNE-001-941 (#1330) · THE RUN'S ENTRY CARRIES THE ISN, AND THE NET IS
// OWED FROM THE PERIOD END
//
// NIF D-3, as the corpus reads it (src/ai/docs/nif-registro.md, «D-3»):
// «Nómina devengada: Cargo Sueldos y salarios (+ carga social: IMSS
// patronal, Infonavit, SAR, impuesto sobre nómina) · Abono Sueldos por
// pagar». On develop the ISN of an approved run sat only in
// employer_tax_liabilities, and the entry credited the net straight to the
// bank on the pay date.
//
// THE FIGURES ARE WORKED BY HAND. One fortnight, 1 to 15 July 2026, paid on
// the 17th: a worker in Jalisco earns 60,000.00 and one in Nuevo León
// 40,000.00. With synthetic rates of 3 % (JA) and 2 % (NL) on the gross
// (isn-calculator.ts: the base is `gross_earnings`), the ISN is 1,800.00
// for JA and 800.00 for NL: 2,600.00 of expense and of liability that the
// ledger of develop never saw.
// ============================================================

// State payroll tax rates are a GLOBAL catalog; this file seeds two.
apartarCatalogos('mx_isn_tasas_estatales');

let f: Fixture;
let email: string;
let scheduleId: string;
let inputsFile: string;
let fortnights = 0;

const plain = {
  dim: (x: string) => x, bold: (x: string) => x, cyan: (x: string) => x,
  red: (x: string) => x, green: (x: string) => x, yellow: (x: string) => x,
};

interface CliResult { exitCode?: number; out: string; errs: unknown[] }

async function cli(argv: string[]): Promise<CliResult> {
  let exitCode: number | undefined;
  const out: string[] = [];
  const errs: unknown[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    const deps = {
      palette: plain,
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { errs.push(e); },
      confirm: async () => true,
    };
    registerPayRunCommand(p, deps);
    registerTaxDepositCommand(p, deps);
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', f.entityId, '-t', f.tenantId, '-u', email]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return { exitCode, out: out.join(''), errs };
}

const rowsOf = (r: CliResult): Array<Record<string, unknown>> =>
  (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows;

interface Line { account: string; debit: string | null; credit: string | null; description: string }

async function employee(state: string, number: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat,
       work_state, pay_schedule_id, salary_type, currency_code)
     VALUES ($1, $2, $3, $4, 'Trabajador', $4, '2024-01-01', 'active', 'MX', 'XAXX010101000',
       'XAXX010101HDFXXX01', '12345678901', '2000.0000', '01', '02', $5, $6, 'salary', 'MXN')`,
    [id, f.tenantId, f.entityId, number, state, scheduleId]
  );
  return id;
}

/** A run of 1–15 of the next month from July 2026, paid on the 17th, created, calculated and approved by the CLI. */
async function approvedRun(): Promise<string> {
  const month = String(7 + fortnights).padStart(2, '0');
  fortnights += 1;
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $6, 2026, 'draft')`,
    [periodId, f.tenantId, scheduleId, `2026-${month}-01`, `2026-${month}-15`, `2026-${month}-17`]
  );
  const created = await cli(['pay-run', 'create', '--period', periodId, '--json']);
  expect(created.exitCode, String(created.errs[0])).toBe(0);
  const id = String(rowsOf(created)[0].id);
  const calc = await cli(['pay-run', 'calculate', id, '--file', inputsFile, '--json']);
  expect(calc.exitCode, String(calc.errs[0])).toBe(0);
  const ok = await cli(['pay-run', 'approve', id, '--yes', '--json']);
  expect(ok.exitCode, String(ok.errs[0])).toBe(0);
  return id;
}

async function dryRun(runId: string): Promise<Record<string, unknown>> {
  const r = await cli(['pay-run', 'post', runId, '--method', 'direct_deposit', '--dry-run', '--json']);
  expect(r.exitCode, String(r.errs[0])).toBe(0);
  return rowsOf(r)[0];
}

/** What `tax-deposit list` shows of the run's ISN: state → amount. */
async function isnListed(runId: string): Promise<Record<string, string>> {
  const r = await cli(['tax-deposit', 'list', '--all', '--json']);
  expect(r.exitCode, String(r.errs[0])).toBe(0);
  return Object.fromEntries(
    rowsOf(r)
      .filter((x) => x.corrida === runId && x.impuesto === 'isn')
      .map((x) => [String(x.jurisdiccion), new Decimal(String(x.importe)).toFixed(2)])
  );
}

const isnLines = (lines: Line[], side: 'debit' | 'credit', account: string): Record<string, string> =>
  Object.fromEntries(
    lines
      .filter((l) => l.account === account && l[side] !== null && l.description.startsWith('ISN'))
      .map((l) => [l.description.replace(/^ISN /, ''), new Decimal(String(l[side])).toFixed(2)])
  );

/** Balance (debits − credits) of one account code over the entity's posted entries. */
async function balanceOf(code: string): Promise<string> {
  const { rows } = await query<{ balance: string }>(
    `SELECT COALESCE(SUM(l.debit_amount), 0) - COALESCE(SUM(l.credit_amount), 0) AS balance
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status = 'posted'
       JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND a.code = $2`,
    [f.entityId, code]
  );
  return new Decimal(rows[0].balance).toFixed(2);
}

const entriesOf = async (runId: string) =>
  (await query<{ id: string; source_type: string; entry_date: string; reference: string }>(
    `SELECT id, source_type, entry_date::text AS entry_date, reference
       FROM journal_entries WHERE entity_id = $1 AND source_id = $2 AND status = 'posted'
      ORDER BY entry_date, source_type`,
    [f.entityId, runId]
  )).rows;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-941 · ISN and wages payable in the run entry');
  await loadClassOneRiskPremium(f.tenantId, f.entityId);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await query(
    `INSERT INTO mx_isn_tasas_estatales (estado, vigencia_desde, vigencia_hasta, tasa, regimen, exencion_mensual, fundamento)
     VALUES ('JA', '2026-01-01', NULL, 0.03, 'tasa_plana', NULL, 'Synthetic rate for a test'),
            ('NL', '2026-01-01', NULL, 0.02, 'tasa_plana', NULL, 'Synthetic rate for a test')`
  );
  scheduleId = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
    [scheduleId, f.tenantId, f.entityId]
  );
  const [ja, nl] = [await employee('JA', 'ISN-JA'), await employee('NL', 'ISN-NL')];
  inputsFile = join(mkdtempSync(join(tmpdir(), 'mne941-')), 'inputs.json');
  writeFileSync(
    inputsFile,
    JSON.stringify([
      { employee_id: ja, earnings: [{ earning_type: 'salary', amount: 60000, cfdi_clave_sat: '001' }] },
      { employee_id: nl, earnings: [{ earning_type: 'salary', amount: 40000, cfdi_clave_sat: '001' }] },
    ])
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('by default (payroll_wages_recognition = accrue_at_period_end)', () => {
  let runId: string;
  let net: string;

  it('ACCEPTANCE: --dry-run debits the ISN expense and credits its liability by state, as tax-deposit list shows', async () => {
    runId = await approvedRun();
    const row = await dryRun(runId);
    const lines = row.lines as Line[];
    // develop: no line of the entry says ISN, and 2,600.00 stays out of the ledger.
    expect(isnLines(lines, 'debit', '6119')).toEqual({ 'MX-JA': '1800.00', 'MX-NL': '800.00' });
    expect(isnLines(lines, 'credit', '2137')).toEqual({ 'MX-JA': '1800.00', 'MX-NL': '800.00' });
    expect(isnLines(lines, 'credit', '2137')).toEqual(await isnListed(runId));
    expect(row.total_debits).toBe(row.total_credits);
  });

  it('ACCEPTANCE: the net is credited to wages payable on the period end, and the payment on the pay date cancels it', async () => {
    const row = await dryRun(runId);
    expect(row.entry_date).toBe('2026-07-15');
    const lines = row.lines as Line[];
    const owed = lines.filter((l) => l.account === '2160');
    expect(owed).toHaveLength(1);
    expect(owed[0].debit).toBeNull();
    expect(lines.filter((l) => l.account === '1111')).toEqual([]);
    net = String(owed[0].credit);
    const { rows } = await query<{ net: string }>('SELECT total_net_pay::text AS net FROM pay_runs WHERE id = $1', [runId]);
    expect(new Decimal(net).equals(rows[0].net)).toBe(true);

    const payment = row.payment as { entry_date: string; lines: Line[] };
    expect(payment.entry_date).toBe('2026-07-17');
    expect(payment.lines.map((l) => [l.account, l.debit, l.credit])).toEqual([
      ['2160', net, null],
      ['1111', null, net],
    ]);
  });

  it('--post books both entries: the run entry linked, the payment its own, and wages payable back at zero', async () => {
    const r = await cli(['pay-run', 'post', runId, '--method', 'direct_deposit', '--post', '--yes', '--json']);
    expect(r.exitCode, String(r.errs[0])).toBe(0);
    const entries = await entriesOf(runId);
    expect(entries.map((e) => [e.source_type, e.entry_date, e.reference])).toEqual([
      ['pay_run', '2026-07-15', `pay-run:${runId}`],
      ['pay_run_payment', '2026-07-17', `pay-run-payment:${runId}`],
    ]);
    const { rows } = await query<{ link: string }>('SELECT journal_entry_id AS link FROM pay_runs WHERE id = $1', [runId]);
    expect(rows[0].link).toBe(entries[0].id);
    expect(await balanceOf('2160')).toBe('0.00');
    expect(await balanceOf('2137')).toBe('-2600.00');
    expect(await balanceOf('6119')).toBe('2600.00');
  });

  it('the review road leaves two drafts, and approving both books what --post books', async () => {
    const otherRun = await approvedRun();
    const r = await cli(['pay-run', 'post', otherRun, '--method', 'direct_deposit', '--json']);
    expect(r.exitCode, String(r.errs[0])).toBe(0);
    const { rows: drafts } = await query<{ id: string; reference: string }>(
      `SELECT id, payload->>'reference' AS reference FROM ai_drafts
        WHERE entity_id = $1 AND payload->>'reference' LIKE '%' || $2
        ORDER BY payload->>'reference' COLLATE "C"`,
      [f.entityId, otherRun]
    );
    expect(drafts.map((d) => d.reference)).toEqual([`pay-run-payment:${otherRun}`, `pay-run:${otherRun}`]);
    // While either waits, the run cannot be booked again.
    expect((await cli(['pay-run', 'post', otherRun, '--method', 'direct_deposit', '--post', '--yes', '--json'])).exitCode).toBe(5);
    const ctx = await resolveEntity(f.entityId);
    const reviewer = await resolveReviewer(f.tenantId, email);
    for (const d of [...drafts].reverse()) await approveDraft(ctx, d.id, reviewer, 'MNE-001-941 test');
    const entries = await entriesOf(otherRun);
    expect(entries.map((e) => [e.source_type, e.entry_date])).toEqual([
      ['pay_run', '2026-08-15'],
      ['pay_run_payment', '2026-08-17'],
    ]);
    expect(await balanceOf('2160')).toBe('0.00');
  });
});

describe('payroll_wages_recognition = on_payment_date', () => {
  it('ACCEPTANCE: the entry is as before, dated on the pay date with the net to the bank, and it still carries the ISN', async () => {
    await resolvePolicy(
      { tenantId: f.tenantId, entityId: f.entityId }, 'payroll_wages_recognition', 'on_payment_date', f.userId, 'test'
    );
    const runId = await approvedRun();
    const row = await dryRun(runId);
    expect(row.entry_date).toBe('2026-09-17');
    expect(row.payment).toBeNull();
    const lines = row.lines as Line[];
    expect(lines.filter((l) => l.account === '2160')).toEqual([]);
    expect(lines.filter((l) => l.account === '1111' && l.credit !== null)).toHaveLength(1);
    expect(isnLines(lines, 'credit', '2137')).toEqual(await isnListed(runId));
    expect(row.total_debits).toBe(row.total_credits);
  });
});

const LOOP_HEADER = 'FOR t IN SELECT id FROM tenants LOOP';
const ENTITY_FILTER = 'WHERE EXISTS (SELECT 1 FROM payroll_account_mapping m WHERE m.entity_id = le.id)';

/**
 * The migration's text bounded to this fixture, as serie-y-refresco-r3 does
 * for 043 (#846, #848). As shipped it walks every tenant of the database, and
 * the suite's role bypasses RLS, so each tenant's pass also visits every
 * entity: the work grows with the whole suite, and its inserts can wait on
 * rows another spec holds in an open transaction. Under CI's load it outgrew
 * the 60 s budget. Two textual edits bound it: the loop visits only this
 * tenant and the entity loop only this entity. If the text stops matching,
 * the split counts fail loudly instead of walking the whole database again.
 */
function scopedToFixture(sql: string): string {
  expect(sql.split(LOOP_HEADER)).toHaveLength(2);
  expect(sql.split(ENTITY_FILTER)).toHaveLength(2);
  return sql
    .replace(LOOP_HEADER, `FOR t IN SELECT id FROM tenants WHERE id = '${f.tenantId}' LOOP`)
    .replace(ENTITY_FILTER, `${ENTITY_FILTER} AND le.id = '${f.entityId}'`);
}

describe('the migration maps the three buckets of an entity seeded before them', () => {
  it('maps wages_payable, isn_expense and isn_payable, and not to an account of another name', async () => {
    const dir = 'src/database/migrations';
    const file = readdirSync(dir).find((n) => n.endsWith('_the_pay_run_entry_maps_wages_payable_and_the_isn.sql'));
    const sql = scopedToFixture(readFileSync(join(dir, String(file)), 'utf-8'));
    const client = await getClient();
    const mapped = async (): Promise<Record<string, string>> =>
      Object.fromEntries(
        (await client.query<{ bucket: string; code: string }>(
          `SELECT m.bucket, a.code FROM payroll_account_mapping m JOIN accounts a ON a.id = m.account_id
            WHERE m.entity_id = $1 AND m.bucket IN ('wages_payable', 'isn_expense', 'isn_payable')`,
          [f.entityId]
        )).rows.map((r) => [r.bucket, r.code])
      );
    try {
      await client.query('BEGIN');
      await client.query(
        `DELETE FROM payroll_account_mapping WHERE entity_id = $1 AND bucket IN ('wages_payable', 'isn_expense', 'isn_payable')`,
        [f.entityId]
      );
      await client.query(`UPDATE accounts SET name = 'Something else' WHERE entity_id = $1 AND code = '2137'`, [f.entityId]);
      await client.query(sql);
      expect(await mapped()).toEqual({ wages_payable: '2160', isn_expense: '6119' });
      await client.query(`UPDATE accounts SET name = 'Impuesto estatal sobre nómina por pagar' WHERE entity_id = $1 AND code = '2137'`, [f.entityId]);
      await client.query(sql);
      expect(await mapped()).toEqual({ wages_payable: '2160', isn_expense: '6119', isn_payable: '2137' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }, 60_000);
});
