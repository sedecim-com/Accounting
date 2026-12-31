import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope, type EntityScope } from '../../src/database/scope.js';
import { resolveEntity } from '../../src/ai/context.js';
import { approveDraft, resolveReviewer } from '../../src/ai/draft-service.js';
import { registerPtuCommand } from '../../src/cli/ptu-command.js';
import { proposePtuAtClose } from '../../src/services/accruals/ptu.js';
import { createJournalEntry, drainAttestations, postJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { approvePayRun, calculatePayRun, createPayRun, markPayRunPaid } from '../../src/services/payroll/common/pay-run-service.js';
import { setEmployeeFiscalData } from '../../src/services/payroll/common/employee-service.js';
import { draftPayRunEntry, postPayRunEntry, previewPayRunEntry } from '../../src/services/payroll/common/gl-posting-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import type { AppError } from '../../src/utils/errors.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { declarePayrollCfdiParties } from './helpers/payroll-cfdi-parties.js';

// ============================================================
// MNE-001-943 (#1419), part 2 · THE RUN THAT PAYS THE PTU OF 2025
//
// The sheet is the hand case of part 1, for 2025: 110,600.00 of PTU split into
// A 45,000.00 (its cap), B 33,000.00 (its cap) and C 12,007.06; D, the general
// manager, is out. `ptu close` provisions what the sheet distributes, 90,007.06.
// C left on 31 January 2026 and is paid all the same.
//
// THE ISR, BY HAND, May 2026, monthly tariff (Anexo 8, migration 073), 15 UMA of
// 117.31 = 1,759.65 exempt each. A and B were paid their salary of May in the
// ordinary run, so by the panel's default the PTU is taxed on top of it:
//   A  45,000.00 − 1,759.65 = 43,240.35; + 15,500.00 of salary = 58,740.35
//      10,457.09 + 30 % × (58,740.35 − 55,736.69) = 11,358.19
//      less 1,339.14 + 17.92 % × (15,500.00 − 14,644.65) = 1,492.42 → 9,865.77
//   B  33,000.00 − 1,759.65 = 31,240.35; + 9,300.00 of salary = 40,540.35
//      5,665.16 + 23.52 % × (40,540.35 − 35,362.84) = 6,882.91
//      less 420.95 + 10.88 % × (9,300.00 − 7,168.52) = 652.86 → 6,230.05
//   C  12,007.06 − 1,759.65 = 10,247.41, alone in the month
//      420.95 + 10.88 % × (10,247.41 − 7,168.52) = 755.93, and the month is under
//      the 11,492.66 cap of the employment subsidy: 535.65 credited, 220.28 withheld
// ============================================================

let f: Fixture;
let scope: EntityScope;
let email: string;
let schedule: string;
const worker: Record<string, string> = {};
const runs: Record<string, string> = {};
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };

interface CliResult { exitCode?: number; out: string; err: string }
async function cli(argv: string[], fx: Fixture = f): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const out = vi.spyOn(process.stdout, 'write').mockImplementation((c) => { r.out += String(c); return true; });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation((c) => { r.err += String(c); return true; });
  try {
    const p = new Command('mnemosine');
    registerPtuCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', fx.entityId, '-t', fx.tenantId, '-u', email]);
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
  return r;
}
const rowOf = (r: CliResult): Record<string, unknown> => (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows[0];
const ptuRun = (id: string, extra: string[] = [], roles = ['--excluded', 'D', '--eventual', 'C']): Promise<CliResult> =>
  cli(['ptu', 'run', id, '--year', '2025', ...roles, ...extra, '--json']);

const ymd = (y: number, m: number, d: number): string => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const lastDay = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();

async function employee(number: string, hired: string, left: string | null): Promise<void> {
  worker[number] = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, termination_date, status,
       country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat, salary_type, currency_code)
     VALUES ($1, $2, $3, $4, 'Worker', $4, $5, $6, $7, 'MX', 'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901',
       '500.0000', '01', '02', 'salary', 'MXN')`,
    [worker[number], f.tenantId, f.entityId, number, hired, left, left ? 'terminated' : 'active']
  );
}

async function period(start: string, end: string, paid: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $6, EXTRACT(YEAR FROM $6::date), 'draft')`,
    [id, f.tenantId, schedule, start, end, paid]
  );
  return id;
}

/** A run of the past, written as it stands: the sheet reads its earnings. */
async function pastRun(start: string, end: string, pay: Array<[string, string, number]>): Promise<void> {
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'paid', 2025, $4)`,
    [runId, f.tenantId, await period(start, end, end), f.userId]
  );
  for (const [number, type, amount] of pay) {
    const paycheck = uuidv4();
    await query('INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, net_pay) VALUES ($1, $2, $3, $4, $5, $5)',
      [paycheck, f.tenantId, runId, worker[number], amount]);
    await query('INSERT INTO paycheck_earnings (paycheck_id, earning_type, amount) VALUES ($1, $2, $3)', [paycheck, type, amount]);
  }
}

let may: string;
const bonusRun = (periodId = may, type: 'bonus' | 'off_cycle' = 'bonus'): Promise<string> =>
  createPayRun({ tenant_id: f.tenantId, pay_period_id: periodId, run_type: type, employee_inputs: [], created_by: f.userId }, scope);

async function paychecks(runId: string): Promise<unknown[]> {
  const { rows } = await query<Record<string, string>>(
    `SELECT e.employee_number AS n, p.gross_earnings::text AS gross, pe.isr_exempt_amount::text AS exempt, p.isr_withheld::text AS isr,
            p.net_pay::text AS net, (p.imss_employee + p.imss_employer + p.infonavit_withheld + p.infonavit_employer)::text AS social,
            p.taxable_wages_imss::text AS sbc
       FROM paychecks p JOIN employees e ON e.id = p.employee_id JOIN paycheck_earnings pe ON pe.paycheck_id = p.id
      WHERE p.pay_run_id = $1 ORDER BY e.employee_number COLLATE "C"`,
    [runId]
  );
  return rows.map((r) => [r.n, r.gross, r.exempt, r.isr, r.net, r.social, r.sbc]);
}

/** What the PTU provision holds: its posted credits less its posted debits. */
async function provision(): Promise<string> {
  const { rows } = await query<{ held: string }>(
    `SELECT COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0)::numeric(19,2)::text AS held
       FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
      WHERE j.entity_id = $1 AND j.status = 'posted' AND l.account_id = $2`,
    [f.entityId, f.cuentas['2205']]
  );
  return rows[0].held;
}

/** Moves B's salary of December 2025, so every share of the sheet moves. */
const shift = (by: number) => query(
  `UPDATE paycheck_earnings SET amount = amount + $2 WHERE id = (
     SELECT pe.id FROM paycheck_earnings pe JOIN paychecks p ON p.id = pe.paycheck_id JOIN pay_runs r ON r.id = p.pay_run_id
       JOIN pay_periods pp ON pp.id = r.pay_period_id
      WHERE p.employee_id = $1 AND pe.earning_type = 'salary' AND pp.period_start = '2025-12-01')`,
  [worker.B, by]);

async function company(name: string): Promise<void> {
  f = await crearInquilino(name);
  scope = entityScope(f.tenantId, f.entityId);
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await loadClassOneRiskPremium(f.tenantId, f.entityId);
  await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
  const y2025 = uuidv4();
  await query(
    `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
     VALUES ($1, $2, 2025, '2025-01-01', '2025-12-31', true, 'open')`,
    [y2025, f.entityId]
  );
  await query(
    `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, period_type, status)
     VALUES ($1, $3, $4, 12, 'December 2025', '2025-12-01', '2025-12-31', 'regular', 'open'),
            ($2, $3, $4, 13, 'Year-end adjustments 2025', '2025-12-31', '2025-12-31', 'adjustment', 'open')`,
    [uuidv4(), uuidv4(), y2025, f.entityId]
  );
  schedule = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'MX', '2023-01-01', true)`,
    [schedule, f.tenantId, f.entityId]
  );
}

beforeAll(async () => {
  await company('MNE-001-943 · ptu run');
  await employee('A', '2020-01-01', null);
  await employee('B', '2020-01-01', null);
  await employee('C', '2025-09-03', '2026-01-31');
  await employee('D', '2018-01-01', null);
  for (let m = 1; m <= 12; m++) {
    const days = lastDay(2025, m);
    await pastRun(ymd(2025, m, 1), ymd(2025, m, days), [
      ['A', 'salary', 500 * days], ['B', 'salary', 300 * days], ['D', 'salary', 2000 * days],
      ...(m >= 9 ? [['C', 'salary', 200 * (m === 9 ? 28 : days)] as [string, string, number]] : []),
    ]);
  }
  for (const [y, amount] of [[2023, 30000], [2024, 33000], [2025, 36000]]) await pastRun(ymd(y, 5, 2), ymd(y, 5, 2), [['B', 'ptu', amount]]);

  may = await period('2026-05-01', '2026-05-31', '2026-05-31');
  runs.ordinary = await createPayRun({ tenant_id: f.tenantId, pay_period_id: may, employee_inputs: [], created_by: f.userId }, scope);
  await calculatePayRun(runs.ordinary, {
    tenant_id: f.tenantId, pay_period_id: may, created_by: f.userId,
    employee_inputs: [['A', 15500], ['B', 9300]].map(([n, amount]) => ({
      employee_id: worker[n as string], earnings: [{ earning_type: 'salary', amount: amount as number }],
    })),
  }, scope);
}, 180_000);

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('ptu run, the PTU of 2025 paid from its sheet', () => {
  it('without the `ptu close` of the year there is no sheet to pay from; with it, a typed `ptu` line is refused', async () => {
    runs.first = await bonusRun();
    const early = await ptuRun(runs.first);
    expect(early.exitCode).not.toBe(0);
    expect(early.err).toContain('The PTU of 2025 has no live entry');
    // Without the close a `ptu` line can be typed, as before; see the last case.
    const typed = async (periodId: string, type: 'bonus' | 'off_cycle', amount: number): Promise<string> => {
      const id = await bonusRun(periodId, type);
      await calculatePayRun(id, {
        tenant_id: f.tenantId, pay_period_id: periodId, created_by: f.userId,
        employee_inputs: [{ employee_id: worker.D, earnings: [{ earning_type: 'ptu', amount }] }],
      }, scope);
      return id;
    };
    runs.typedCalculated = await typed(may, 'off_cycle', 5);
    runs.typedApproved = await typed(may, 'off_cycle', 7);
    await approvePayRun(runs.typedApproved, f.userId, scope);

    const closed = await proposePtuAtClose(scope, {
      year: 2025, userId: f.userId, cap: { amount: '90007.06', source: 'ptu allocate 2025' },
      figures: { accumulableIncome: '5000000', authorizedDeductions: '3800000', nonDeductibleExemptPay: '94000', source: 'Annual computation 2025' },
    });
    const { rows: [entry] } = await query<{ id: string }>(
      'SELECT id FROM journal_entries WHERE entity_id = $1 AND entry_number = $2', [f.entityId, closed.entry?.number]);
    await postJournalEntry(entry.id, f.userId);
    expect(await provision()).toBe('90007.06');

    await expect(calculatePayRun(runs.first, {
      tenant_id: f.tenantId, pay_period_id: may, created_by: f.userId,
      employee_inputs: [{ employee_id: worker.A, earnings: [{ earning_type: 'ptu', amount: 45001 }] }],
    }, scope)).rejects.toThrow('its amounts come from the distribution sheet and are not typed');
    expect(await paychecks(runs.first)).toEqual([]);
  });

  it('pays each share with its exempt part and its ISR to the cent, and no IMSS or INFONAVIT', async () => {
    const r = await ptuRun(runs.first, ['--unclaimed', 'C']);
    expect(r.err).toBe('');
    expect(rowOf(r)).toMatchObject({ status: 'calculated', type: 'bonus', employees: 2, gross: '78000.00', employer_taxes: '0.00', ptu_year: 2025 });
    expect(await paychecks(runs.first)).toEqual([
      ['A', '45000.00', '1759.65', '9865.77', '35134.23', '0.00', '0.00'],
      ['B', '33000.00', '1759.65', '6230.05', '26769.95', '0.00', '0.00'],
    ]);
  });

  it('refuses to approve and to post a run that no longer ties to its sheet', async () => {
    const moved = /no longer ties to the PTU sheet of 2025 \(paid ≠ sheet\): B 33000\.00 ≠ \d{5}\.\d{2}/;
    await shift(100000);
    await expect(approvePayRun(runs.first, f.userId, scope)).rejects.toThrow(moved);
    await shift(-100000);
    await approvePayRun(runs.first, f.userId, scope);
    await shift(100000);
    await expect(previewPayRunEntry(runs.first, f.tenantId, f.entityId)).rejects.toThrow(moved);
    await shift(-100000);
  });

  it('the entry debits the provision for the whole PTU, and nothing to expense', async () => {
    const { entry } = await postPayRunEntry(runs.first, f.userId, f.tenantId, f.entityId, 'direct_deposit');
    const debits = entry.lines.filter((l) => l.debit_amount !== null).map((l) => [l.account_code, l.debit_amount]);
    expect(debits).toEqual([['2205', '78000.00']]);
    expect(entry.lines.filter((l) => l.credit_amount !== null).map((l) => l.credit_amount)).toEqual(['61904.18', '16095.82']);
    expect(await provision()).toBe('12007.06');
  });

  it('its CFDI de nómina states the PTU with the SAT key 003, in an extraordinary payroll', async () => {
    await declarePayrollCfdiParties(f.tenantId, f.entityId);
    const { rows: [a] } = await query<{ id: string }>('SELECT id FROM paychecks WHERE pay_run_id = $1 AND employee_id = $2', [runs.first, worker.A]);
    const spy = vi.spyOn(pacRouter, 'stamp').mockResolvedValue({
      uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(), no_certificado_sat: '0000', sello_sat: '',
      provider_used: 'prueba', simulado: false,
    });
    try {
      const { xml } = await generateAndStampCfdiNomina(a.id, { tenantId: f.tenantId, userId: f.userId }, scope);
      expect(xml).toMatch(/TipoPercepcion="003"[^>]*ImporteGravado="43240\.35" ImporteExento="1759\.65"/);
      expect(xml).toContain('TipoNomina="E"');
    } finally {
      spy.mockRestore();
    }
    const refused = await cli(['ptu', 'void', runs.first, '--reason', 'test', '--yes']);
    expect(refused.exitCode).toBe(5);
    expect(refused.err).toContain('has a paycheck with a live payroll CFDI');
  });

  it('a later run pays only the former worker who had not collected, and then nobody is left', async () => {
    runs.second = await bonusRun(await period('2026-06-01', '2026-06-30', '2026-06-30'));
    const otherSheet = await ptuRun(runs.second, [], ['--excluded', 'D']);
    expect(otherSheet.exitCode).toBe(5);
    expect(otherSheet.err).toContain('from a sheet with other workers');

    // Two runs at once for the same worker: one pays, the other finds nobody left.
    const both = [runs.second, await bonusRun()];
    const pay = (id: string) => calculatePayRun(
      id, { tenant_id: f.tenantId, pay_period_id: may, employee_inputs: [], created_by: f.userId }, scope,
      { scope, year: 2025, roles: new Map([['D', 'excluded'], ['C', 'eventual']]), unclaimed: [] });
    const done = await Promise.allSettled(both.map(pay));
    expect(done.map((d) => d.status).sort()).toEqual(['fulfilled', 'rejected']);
    if (done[0].status === 'rejected') {
      await query(`UPDATE pay_runs SET status = 'voided' WHERE id = $1 AND tenant_id = $2`, [both[1], f.tenantId]);
    }
    expect(rowOf(await ptuRun(runs.second))).toMatchObject({ employees: 1, gross: '12007.06' });
    expect((await paychecks(runs.second))[0]).toEqual(['C', '12007.06', '1759.65', '755.93', '11786.78', '0.00', '0.00']);
    const none = await ptuRun(await bonusRun());
    expect(none.exitCode).toBe(5);
    expect(none.err).toContain('No worker is left to pay in the PTU of 2025');
    await approvePayRun(runs.second, f.userId, scope);
    await postPayRunEntry(runs.second, f.userId, f.tenantId, f.entityId, 'direct_deposit');
    expect(await provision()).toBe('0.00');
  });

  it('voiding the run gives the provision back and lets the worker be paid again', async () => {
    await query(
      `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, pay_run_id, tax_type, jurisdiction, period_start, period_end, amount, due_date)
       VALUES ($1, $2, $3, 'isn', 'JAL', '2026-06-01', '2026-06-30', 360.21, '2026-07-17')`,
      [f.tenantId, f.entityId, runs.second]);
    const rehearsal = await cli(['ptu', 'void', runs.second, '--dry-run', '--json']);
    expect(rowOf(rehearsal)).toMatchObject({ outcome: 'dry_run', employees: 1, ptu: '12007.06' });
    expect(await provision()).toBe('0.00');

    const done = await cli(['ptu', 'void', runs.second, '--reason', 'Paid from the wrong account', '--yes', '--json']);
    expect(done.err).toBe('');
    expect((rowOf(done).reversals as string[]).length).toBe(2);
    expect(await provision()).toBe('12007.06');
    const { rows: [state] } = await query(
      `SELECT status, void_reason, voided_at IS NOT NULL AS dated,
              (SELECT COUNT(*)::int FROM employer_tax_liabilities l WHERE l.pay_run_id = r.id) AS owed FROM pay_runs r WHERE id = $1`,
      [runs.second]);
    expect(state).toEqual({ status: 'voided', void_reason: 'Paid from the wrong account', dated: true, owed: 0 });
    expect((await cli(['ptu', 'void', runs.second, '--reason', 'again', '--yes'])).err).toContain('is voided: only a calculated or approved');

    runs.third = await bonusRun(await period('2026-07-01', '2026-07-31', '2026-07-31'));
    expect(rowOf(await ptuRun(runs.third))).toMatchObject({ employees: 1, gross: '12007.06' });
    await approvePayRun(runs.third, f.userId, scope);
  });

  it('refuses to void while its draft waits for review, once it is paid, a run of another kind and a run of another entity', async () => {
    const { draftId, paymentDraftId } = await draftPayRunEntry(runs.third, f.tenantId, f.entityId, 'direct_deposit');
    const waiting = await cli(['ptu', 'void', runs.third, '--reason', 'test', '--yes']);
    expect(waiting.err).toContain('waits for review in');
    for (const id of [draftId, paymentDraftId]) expect(waiting.err).toContain(id);
    // The review road reads the sheet again too.
    const ctx = await resolveEntity(f.entityId);
    const reviewer = await resolveReviewer(f.tenantId, email);
    await shift(100000);
    await expect(approveDraft(ctx, draftId, reviewer, 'test')).rejects.toThrow('no longer ties to the PTU sheet of 2025');
    await shift(-100000);
    await query(`UPDATE ai_drafts SET status = 'rejected' WHERE tenant_id = $1 AND status = 'pending_review'`, [f.tenantId]);
    expect((await cli(['ptu', 'void', runs.ordinary, '--reason', 'test', '--yes'])).err).toContain('was not calculated by `ptu run`');
    const sister = await crearEntidadHermana(f, 'MNE-001-943 · sister');
    const foreign = await cli(['ptu', 'void', runs.third, '--reason', 'test', '--yes'], sister);
    expect(foreign.err).toContain('not found');
  });

  it('refuses the entry when the provision does not cover the PTU: the difference is never expense', async () => {
    await createJournalEntry(f.entityId, '2025-12-31', JournalEntryType.ADJUSTING, 'Part of the provision cancelled by hand', [
      { account_id: f.cuentas['2205'], debit_amount: '7.0600', credit_amount: null, description: 'PTU' },
      { account_id: f.cuentas['6117'], debit_amount: null, credit_amount: '7.0600', description: 'PTU' },
    ], f.userId, { autoPost: true });
    await expect(postPayRunEntry(runs.third, f.userId, f.tenantId, f.entityId, 'direct_deposit'))
      .rejects.toThrow('pays 12007.06 of PTU of 2025 and the provision 2205 holds 12000.00');
    await markPayRunPaid(runs.third, scope);
    expect((await cli(['ptu', 'void', runs.third, '--reason', 'test', '--yes'])).err).toContain('is paid: only a calculated or approved');
  });

  it('a `ptu` line typed before the close never reaches expense: not approved after it, or charged to the provision', async () => {
    await expect(approvePayRun(runs.typedCalculated, f.userId, scope)).rejects.toThrow('come from the distribution sheet and are not typed');
    // The provision owes 12,007.06 to the run above first; 14.06 more puts back what was cancelled and covers these 7.00.
    await expect(postPayRunEntry(runs.typedApproved, f.userId, f.tenantId, f.entityId, 'direct_deposit')).rejects.toThrow('the provision 2205 holds 0.00');
    await createJournalEntry(f.entityId, '2025-12-31', JournalEntryType.ADJUSTING, 'Provision restored', [
      { account_id: f.cuentas['6117'], debit_amount: '14.0600', credit_amount: null, description: 'PTU' },
      { account_id: f.cuentas['2205'], debit_amount: null, credit_amount: '14.0600', description: 'PTU' },
    ], f.userId, { autoPost: true });
    const { entry } = await postPayRunEntry(runs.typedApproved, f.userId, f.tenantId, f.entityId, 'direct_deposit');
    expect(entry.lines.filter((l) => l.debit_amount !== null).map((l) => [l.account_code, l.debit_amount])).toEqual([['2205', '7.00']]);
  });

  it('refuses a run that is not of type bonus, and one paid within the year', async () => {
    const offCycle = await ptuRun(await bonusRun(may, 'off_cycle'));
    expect(offCycle.err).toContain('is of type off_cycle');
    const within = await ptuRun(await bonusRun(await period('2025-12-15', '2025-12-20', '2025-12-20')));
    expect(within.err).toContain('is paid after 31 December 2025');
  });
});

// MNE-001-1352 (#1778) · LFT art. 127 fr. VIII for less than three years of
// service. N, hired on 1 January 2025 at 500 a day, is the only worker of the
// year: the PTU, 10 % of 600,000.00, is their share, 60,000.00. Three months of
// salary are 45,000.00; their position's average is 55,000.00.
describe('ptu run, a worker with less than three years of service', () => {
  let runId: string;
  const run = (...extra: string[]) => ptuRun(runId, extra, []);
  const sheet = async (...extra: string[]) => {
    const r = await cli(['ptu', 'allocate', '--year', '2025', ...extra, '--json']);
    return { ...r, row: r.out ? rowOf(r) : {} };
  };

  beforeAll(async () => {
    await company('MNE-001-1352 · ptu run');
    await employee('N', '2025-01-01', null);
    await employee('S', '2020-01-01', null);
    for (let m = 1; m <= 12; m++) {
      await pastRun(ymd(2025, m, 1), ymd(2025, m, lastDay(2025, m)), [['N', 'salary', 500 * lastDay(2025, m)]]);
    }
    const closed = await proposePtuAtClose(scope, {
      year: 2025, userId: f.userId,
      figures: { accumulableIncome: '600000', authorizedDeductions: '0', nonDeductibleExemptPay: '0', source: 'Annual computation 2025' },
    });
    const { rows: [entry] } = await query<{ id: string }>(
      'SELECT id FROM journal_entries WHERE entity_id = $1 AND entry_number = $2', [f.entityId, closed.entry?.number]);
    await postJournalEntry(entry.id, f.userId);
    may = await period('2026-05-01', '2026-05-31', '2026-05-31');
    runId = await bonusRun();
  }, 180_000);

  it('ACCEPTANCE: without the average of the position, the sheet names the worker and the run pays nobody', async () => {
    const seen = await sheet();
    expect(seen.row).toMatchObject({ share: '60000.00', position_average: null, cap: '45000.00' });
    const words = (await cli(['ptu', 'allocate', '--year', '2025'])).err;
    expect(words).toContain('N Worker N (60000.00 > 45000.00)');
    expect(words).toContain('--position-average');
    const refused = await run();
    expect(refused.exitCode).not.toBe(0);
    expect(refused.err).toContain('N Worker N (60000.00 > 45000.00)');
    expect(await paychecks(runId)).toEqual([]);
  });

  it('refuses the average of who has three years of service, and of a number it does not find', async () => {
    await pastRun('2025-12-15', '2025-12-31', [['S', 'salary', 1]]);
    expect((await sheet('--position-average', 'S=1')).err).toContain('names S, who already had three years of service in 2025');
    await query(`UPDATE pay_runs SET status = 'voided' WHERE tenant_id = $1 AND id IN (SELECT pay_run_id FROM paychecks WHERE employee_id = $2)`,
      [f.tenantId, worker.S]);
    expect((await sheet('--position-average', 'Z9=1')).err).toContain('Z9: no worker with that number');
  });

  it('ACCEPTANCE: with the average it pays 55,000.00, keeps the figure and ties to the sheet when it is approved', async () => {
    const paid = await run('--position-average', 'N=55000');
    expect(paid.err).toBe('');
    expect(rowOf(paid)).toMatchObject({ employees: 1, gross: '55000.00' });
    const { rows: [kept] } = await query<{ averages: unknown }>(
      `SELECT calculation_details #> '{ptu_distribution,position_averages}' AS averages FROM paychecks WHERE pay_run_id = $1`, [runId]);
    expect(kept.averages).toEqual({ N: '55000.00' });
    await approvePayRun(runId, f.userId, scope);
    expect((await cli(['ptu', 'void', runId, '--reason', 'Paid again from the ledger', '--yes'])).err).toContain('Run voided');
  });

  it('a ledger that covers the three years gives the average of the same position; what the caller states wins', async () => {
    await query(`UPDATE employees SET puesto = CASE employee_number WHEN 'N' THEN 'Cajera ' ELSE 'cajera' END WHERE entity_id = $1`, [f.entityId]);
    await pastRun('2023-01-01', '2023-01-01', [['S', 'salary', 1]]);
    for (const [y, amount] of [[2023, 50000], [2024, 55000], [2025, 60000]]) await pastRun(ymd(y, 5, 2), ymd(y, 5, 2), [['S', 'ptu', amount]]);
    expect((await sheet()).row).toMatchObject({ position_average: '55000.00', prior_average: '0.00', cap: '55000.00', paid: '55000.00' });
    expect((await sheet('--position-average', 'N=58000')).row).toMatchObject({ position_average: '58000.00', paid: '58000.00' });
    runId = await bonusRun(await period('2026-06-01', '2026-06-30', '2026-06-30'));
    expect(rowOf(await run())).toMatchObject({ employees: 1, gross: '55000.00' });
  });

  it('an average that would leave out who was paid PTU with no position on file is refused, naming them, until it is recorded', async () => {
    // STPS guide of 25 March 2022: «el promedio del PTU pagado por la empresa a los trabajadores según su categoría».
    // M was a cashier too, which nobody recorded, and was paid 90,000.00 on 3 May of the three years.
    await employee('M', '2020-01-01', null);
    for (const y of [2023, 2024, 2025]) await pastRun(ymd(y, 5, 3), ymd(y, 5, 3), [['M', 'ptu', 90000]]);
    const refused = await run();
    expect(refused.exitCode).not.toBe(0);
    expect(refused.err).toContain('N Worker N (60000.00 > 45000.00), whose position on 2026-06-30 is "Cajera"');
    expect(refused.err).toContain(
      'Paid PTU in those years with no position on file on the pay date: M Worker M. ' +
      'An average would leave them out, so the ledger gives none until their position is recorded.');
    // Stated, it pays; and once M's is recorded, by mistake as a guard, the cashiers' average is S's again, 55,000.00.
    expect(rowOf(await run('--position-average', 'N=58000'))).toMatchObject({ employees: 1, gross: '58000.00' });
    await setEmployeeFiscalData('M', { position: 'Vigilante', position_from: '2020-01-01' }, scope, { userId: f.userId });
    expect(rowOf(await run())).toMatchObject({ employees: 1, gross: '55000.00' });
  });

  it('the position that counts is the one held on the pay date of the run', async () => {
    // MNE-001-1375. STPS guide of 25 March 2022: «que ocupan en ese momento». N, a cashier by the employee file,
    // is a supervisor from 15 June 2026, and the run of June pays on the 30th.
    await setEmployeeFiscalData('N', { position: 'Supervisora', position_from: '2026-06-15' }, scope, { userId: f.userId });
    // Calculated before anyone recorded it, the run pays the cashier's 55,000.00. On its pay date N is no cashier:
    // without the average of a supervisor the cap is three months of salary, 45,000.00, and the run no longer ties.
    await expect(approvePayRun(runId, f.userId, scope)).rejects.toThrow(
      /no longer ties to the PTU sheet of 2025 \(paid ≠ sheet\): N 55000\.00 ≠ 45000\.00/);
    const refused = await run();
    expect(refused.exitCode).not.toBe(0);
    expect(refused.err).toContain('N Worker N (60000.00 > 45000.00), whose position on 2026-06-30 is "Supervisora"');
    expect(refused.err).toContain('Positions with PTU on file from 2023 to 2025: "cajera", "Vigilante".');
    // That nobody was paid PTU as a supervisor is the employer's to state: with 0 the run pays three months of salary.
    expect(rowOf(await run('--position-average', 'N=0'))).toMatchObject({ employees: 1, gross: '45000.00' });
    // A run paid on 31 May 2026, when N was still a cashier, pays the cashier's average and ties when it is approved.
    await query(`UPDATE pay_runs SET status = 'voided' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);
    runId = await bonusRun();
    expect(rowOf(await run())).toMatchObject({ employees: 1, gross: '55000.00' });
    await approvePayRun(runId, f.userId, scope);
  });

  it('the entry of a run already paid records what it paid, whatever a position recorded afterwards makes of the sheet', async () => {
    // M was a cashier, not a guard: the cashiers' average is 72,500.00 and the sheet of the run now gives N 60,000.00.
    await setEmployeeFiscalData('M', { position: 'Cajera', position_from: '2020-01-01' }, scope, { userId: f.userId });
    // Approved, the run is refused: it can be voided and calculated again, or marked as paid when its money has left.
    const refused = await previewPayRunEntry(runId, f.tenantId, f.entityId).then(() => null, (e: unknown) => e as AppError);
    expect(refused?.localized('en')).toBe(
      `Pay run ${runId} no longer ties to the PTU sheet of 2025 (paid ≠ sheet): N 55000.00 ≠ 60000.00. ` +
      'If it is not approved, calculate it again with `mnemosine ptu run`. ' +
      `If it is approved and its money has not left, void it first (\`mnemosine ptu void ${runId}\`). ` +
      `If its money has already left, mark it as paid (\`POST /v1/payroll/pay-runs/${runId}/mark-paid\`): its entry then records what was paid. ` +
      'Nothing was written.');
    expect(refused?.localized('es')).toBe(
      `La corrida ${runId} ya no cuadra con la hoja de PTU de 2025 (pagado ≠ hoja): N 55000.00 ≠ 60000.00. ` +
      'Si no está aprobada, vuelve a calcularla con `mnemosine ptu run`. ' +
      `Si está aprobada y su dinero no ha salido, anúlala primero (\`mnemosine ptu void ${runId}\`). ` +
      `Si su dinero ya salió, márcala como pagada (\`POST /v1/payroll/pay-runs/${runId}/mark-paid\`): su póliza registra entonces lo pagado. ` +
      'No se escribió nada.');
    await markPayRunPaid(runId, scope);
    // Paid, it can be neither, and RCFF art. 33 B fr. I wants the operation in the books within five days.
    expect((await cli(['ptu', 'void', runId, '--reason', 'test', '--yes'])).err).toContain('is paid: only a calculated or approved');
    const { entry } = await postPayRunEntry(runId, f.userId, f.tenantId, f.entityId, 'direct_deposit');
    expect(entry.lines.filter((l) => l.debit_amount !== null).map((l) => [l.account_code, l.debit_amount])).toEqual([['2205', '55000.00']]);
    expect(await provision()).toBe('5000.00');
  });
});

// The average of N's position, 10,000.00, is under three months of salary, 45,000.00: the run pays the same with the
// average and without it. What changes when the position is recorded again is whether the law's figure is there.
describe('ptu run, a position average that is lost while the amount stays', () => {
  let june: string;
  const run = (id: string, ...extra: string[]) => ptuRun(id, extra, []);
  const position = (text: string, from: string) =>
    setEmployeeFiscalData('N', { position: text, position_from: from }, scope, { userId: f.userId });

  beforeAll(async () => {
    await company('MNE-001-1375 · average lost');
    await employee('N', '2025-01-01', null);
    await employee('A', '2020-01-01', null);
    await pastRun('2023-01-01', '2023-01-01', [['A', 'salary', 1]]);
    for (const y of [2023, 2024, 2025]) await pastRun(ymd(y, 5, 2), ymd(y, 5, 2), [['A', 'ptu', 10000]]);
    await setEmployeeFiscalData('A', { position: 'Ayudante', position_from: '2020-01-01' }, scope, { userId: f.userId });
    await position('Ayudante', '2025-01-01');
    for (let m = 1; m <= 12; m++) {
      await pastRun(ymd(2025, m, 1), ymd(2025, m, lastDay(2025, m)), [['N', 'salary', 500 * lastDay(2025, m)]]);
    }
    const closed = await proposePtuAtClose(scope, {
      year: 2025, userId: f.userId,
      figures: { accumulableIncome: '600000', authorizedDeductions: '0', nonDeductibleExemptPay: '0', source: 'Annual computation 2025' },
    });
    const { rows: [entry] } = await query<{ id: string }>(
      'SELECT id FROM journal_entries WHERE entity_id = $1 AND entry_number = $2', [f.entityId, closed.entry?.number]);
    await postJournalEntry(entry.id, f.userId);
    june = await period('2026-06-01', '2026-06-30', '2026-06-30');
  }, 180_000);

  it('is refused at the approval, and pays when the average is declared', async () => {
    const id = await bonusRun(june);
    expect(rowOf(await run(id))).toMatchObject({ employees: 1, gross: '45000.00' });
    await position('Supervisora', '2026-06-10');
    const refused = await approvePayRun(id, f.userId, scope).then(() => null, (e: unknown) => e as AppError);
    expect(refused?.localized('en')).toContain(`Pay run ${id} pays the PTU of 2025 cut by a cap that is now short of a figure the law counts: N Worker N (60000.00 > 45000.00), whose position on 2026-06-30 is "Supervisora"`);
    expect(refused?.localized('es')).toContain(`La corrida ${id} paga la PTU de 2025 recortada por un tope al que ahora le falta una cifra`);
    // Calculating it again is refused for the same reason; with the average declared, it is approved at the same amount.
    expect((await run(id)).exitCode).not.toBe(0);
    expect(rowOf(await run(id, '--position-average', 'N=0'))).toMatchObject({ employees: 1, gross: '45000.00' });
    await approvePayRun(id, f.userId, scope);
    await previewPayRunEntry(id, f.tenantId, f.entityId);
    expect((await cli(['ptu', 'void', id, '--reason', 'test', '--yes'])).err).toContain('Run voided');
  });

  it('is refused at the posting of a run approved before; marked as paid, its entry records what it paid', async () => {
    await position('Ayudante', '2026-06-20');
    const id = await bonusRun(june);
    expect(rowOf(await run(id))).toMatchObject({ employees: 1, gross: '45000.00' });
    await approvePayRun(id, f.userId, scope);
    await position('Supervisora', '2026-06-25');
    await expect(postPayRunEntry(id, f.userId, f.tenantId, f.entityId, 'direct_deposit')).rejects.toThrow(/now short of a figure the law counts/);
    await markPayRunPaid(id, scope);
    const { entry } = await postPayRunEntry(id, f.userId, f.tenantId, f.entityId, 'direct_deposit');
    expect(entry.lines.filter((l) => l.debit_amount !== null).map((l) => [l.account_code, l.debit_amount])).toEqual([['2205', '45000.00']]);
  });
});
