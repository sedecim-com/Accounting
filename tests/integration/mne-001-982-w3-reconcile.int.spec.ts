import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { calculatePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { generateW2 } from '../../src/services/payroll/usa/forms/w2-generator.js';
import * as w3Module from '../../src/services/payroll/usa/forms/w3-generator.js';
import { generateForm941 } from '../../src/services/payroll/usa/forms/form-941-generator.js';
import { entityScope } from '../../src/database/scope.js';
import { encrypt } from '../../src/utils/encryption.js';
import { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-982 (#1084), part 2 · THE W-3 THAT NAMES THE MISSING WORKER, AND `w2 reconcile`
//
// General Instructions for Forms W-2 and W-3 (2026),
// https://www.irs.gov/pub/irs-pdf/iw2w3.pdf, read 2026-12-07: «Be sure that the
// amounts on Form W-3 are the total amounts from Forms W-2», and «Reconcile
// Form W-3 with your four quarterly Forms 941 … by comparing amounts reported
// for the following. 1. Income tax withholding (box 2). 2. Social security
// wages, Medicare wages and tips, and social security tips (boxes 3, 5, and
// 7). … 3. Social security and Medicare taxes (boxes 4 and 6).»
//
// Hand figures, written before the code (2026 law, no pre-tax lines, so box 1 =
// boxes 3 and 5 = the gross):
//  · A (US-982-RA) 6,000.00 paid 2026-02-27 and 6,000.00 paid 2026-08-31;
//    B (US-982-RB) 4,000.00 paid 2026-05-29; C (US-982-RC, Carla Missing)
//    3,000.00 paid 2026-11-30; D (US-982-RD) 2,000.00 in a run calculated and
//    never approved. A, B and C need a W-2; D does not.
//  · With A's and B's W-2 only, the W-3 refuses naming «Carla Missing
//    (US-982-RC)» and writes nothing; reconcile refuses the same way.
//  · With C's: 3 W-2s; boxes 1, 3 and 5 = 19,000.00; box 4 = 372.00 + 372.00 +
//    248.00 + 186.00 = 1,178.00; box 6 = 87.00 + 87.00 + 58.00 + 43.50 = 275.50.
//    Box 2 is the calculator's FIT, checked against the paycheck rows.
//  · The four 941s: line 2, 5a and 5c add to 19,000.00; withheld 1,453.50 = the
//    employee share of 5a to 5d plus line 7. Every difference 0.00: exit 0.
//  · Q4 not prepared yet: reconcile names Q4 missing and does not foot.
//  · 25.00 planted on Q2's line 3: box 2 less the 941s = −25.00, exit 4.
// Fake SSNs only.
// ============================================================

const SSN = '000-00-1983';

let f: Fixture;
let schedule: string;
const emp = { A: '', B: '', C: '', D: '' };
let fit = 0;
const seen = { out: '', err: '', exitCode: -1, errors: [] as string[] };
const scope = () => entityScope(f.tenantId, f.entityId);

async function usEmployee(number: string, first: string, last: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state, residence_state)
     VALUES ($1, $2, $3, $4, $5, $6, '2020-01-01', 'active', 'US', $7, $8,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, 'TX', 'TX')`,
    [id, f.tenantId, f.entityId, number, first, last, encrypt(SSN), schedule]
  );
  return id;
}

/** A monthly run paid `payDate`, calculated, and approved unless told not to. */
async function run(payDate: string, who: keyof typeof emp, amount: number, approve = true): Promise<void> {
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4::date - 27, $4::date, $4::date, 2026, 'draft')`,
    [periodId, f.tenantId, schedule, payDate]
  );
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'draft', 2026, $4)`,
    [runId, f.tenantId, periodId, f.userId]
  );
  await calculatePayRun(
    runId,
    {
      tenant_id: f.tenantId, pay_period_id: periodId, created_by: f.userId,
      employee_inputs: [{ employee_id: emp[who], earnings: [{ earning_type: 'salary', amount }] }],
    },
    scope()
  );
  if (approve) await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);
}

async function w3Rows(): Promise<number> {
  const r = await query(`SELECT 1 FROM tax_form_filings WHERE tenant_id = $1 AND form_type = 'w3'`, [f.tenantId]);
  return r.rows.length;
}

async function refusalOf(p: Promise<unknown>): Promise<{ status: number; key: string | undefined; message: string }> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(AppError);
  const e = err as AppError;
  return { status: e.statusCode, key: e.messageKey?.key, message: e.message };
}

async function leaf(args: string[]): Promise<void> {
  seen.out = ''; seen.err = ''; seen.exitCode = -1; seen.errors = [];
  const { registerW2ReconcileCommand } = await import('../../src/cli/w2-reconcile-command.js');
  const program = new Command('mnemosine').exitOverride();
  const id = (text: string) => text;
  registerW2ReconcileCommand(program, {
    palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id } as never,
    shutdown: (code: number) => { seen.exitCode = code; },
    reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
  });
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { seen.err += String(chunk); return true; });
  try {
    await program.parseAsync(['node', 'mnemosine', ...args, '--entity', f.entityId, '--tenant', f.tenantId]);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

type Line = { item: string; w3_box: string; form_941_line: string; w3: string; form_941: string; difference: string };
type Reconciliation = { tax_year: number; quarters: string[]; missing_quarters: string[]; lines: Line[]; foots: boolean };

const reconcile = (): Promise<Reconciliation> =>
  (w3Module as unknown as { reconcileW3: (t: string, e: string, y: number) => Promise<Reconciliation> }).reconcileW3(f.tenantId, f.entityId, 2026);
const differences = (r: Reconciliation): Record<string, string> =>
  Object.fromEntries(r.lines.map((l) => [l.item, l.difference]));

beforeAll(async () => {
  f = await crearInquilino('MNE-001-982 · W-3 and w2 reconcile', { pais: 'US' });
  schedule = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2026-01-01', true)`,
    [schedule, f.tenantId, f.entityId]
  );
  emp.A = await usEmployee('US-982-RA', 'Ana', 'Sample');
  emp.B = await usEmployee('US-982-RB', 'Beto', 'Sample');
  emp.C = await usEmployee('US-982-RC', 'Carla', 'Missing');
  emp.D = await usEmployee('US-982-RD', 'Dario', 'Draft');
  await run('2026-02-27', 'A', 6000);
  await run('2026-05-29', 'B', 4000);
  await run('2026-08-31', 'A', 6000);
  await run('2026-11-30', 'C', 3000);
  await run('2026-10-30', 'D', 2000, false);
  await generateW2(emp.A, 2026, scope());
  await generateW2(emp.B, 2026, scope());
  for (const q of [1, 2, 3] as const) await generateForm941(f.tenantId, f.entityId, 2026, q);
  const r = await query<{ fit: string }>(
    `SELECT COALESCE(SUM(p.fit_withheld), 0)::text AS fit
       FROM paychecks p JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.status = 'approved'
      WHERE p.tenant_id = $1`,
    [f.tenantId]
  );
  fit = Number(r.rows[0].fit);
}, 600_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the W-3 refuses while a paid worker has no W-2', () => {
  it('names the worker by name and employee number, never the SSN, and writes no W-3', async () => {
    const refused = await refusalOf(w3Module.generateW3(f.tenantId, f.entityId, 2026));
    expect(refused.status).toBe(422);
    expect(refused.key).toBe('payroll.w3.missing_w2');
    expect(refused.message).toContain('Carla Missing (US-982-RC)');
    expect(refused.message).not.toContain('US-982-RD');
    expect(refused.message).not.toContain('US-982-RA');
    expect(refused.message).not.toContain(SSN);
    expect(await w3Rows()).toBe(0);
  });

  it('w2 reconcile refuses the same way: there is no W-3 to reconcile yet', async () => {
    const refused = await refusalOf(reconcile());
    expect(refused.key).toBe('payroll.w3.missing_w2');
    expect(refused.message).toContain('Carla Missing (US-982-RC)');
  });
});

describe('with every W-2 the W-3 adds them up', () => {
  it('3 W-2s; boxes 1, 3 and 5 19,000.00; 4 1,178.00; 6 275.50; 2 the FIT withheld', async () => {
    await generateW2(emp.C, 2026, scope());
    const w3 = await w3Module.generateW3(f.tenantId, f.entityId, 2026);
    expect(w3.total_w2_count).toBe(3);
    expect([w3.box_1_wages, w3.box_3_ss_wages, w3.box_5_medicare_wages, w3.box_4_ss_withheld, w3.box_6_medicare_withheld]
      .map((x) => x.toFixed(2))).toEqual(['19000.00', '19000.00', '19000.00', '1178.00', '275.50']);
    expect(fit).toBeGreaterThan(0);
    expect(w3.box_2_fit_withheld.toFixed(2)).toBe(fit.toFixed(2));
    expect(await w3Rows()).toBe(1);
  });
});

describe('w2 reconcile: the W-3 against the four 941s', () => {
  it('names a quarter whose 941 is not prepared, and does not foot', async () => {
    const r = await reconcile();
    expect(r.quarters).toEqual(['Q1', 'Q2', 'Q3']);
    expect(r.missing_quarters).toEqual(['Q4']);
    expect(r.foots).toBe(false);
    expect(differences(r).wages).toBe('3000.00');
  });

  it('foots line by line on consistent data, and writes nothing', async () => {
    await generateForm941(f.tenantId, f.entityId, 2026, 4);
    const before = await w3Rows();
    const r = await reconcile();
    expect(r.missing_quarters).toEqual([]);
    expect(r.lines.map((l) => `${l.w3_box} | ${l.form_941_line} | ${l.w3} | ${l.form_941}`)).toEqual([
      '1 | 2 | 19000.00 | 19000.00',
      `2 | 3 | ${fit.toFixed(2)} | ${fit.toFixed(2)}`,
      '3 | 5a | 19000.00 | 19000.00',
      '5 | 5c | 19000.00 | 19000.00',
      '7 | 5b | 0.00 | 0.00',
      '4 + 6 | 5a–5d employee share + 7 | 1453.50 | 1453.50',
    ]);
    expect(Object.values(differences(r))).toEqual(['0.00', '0.00', '0.00', '0.00', '0.00', '0.00']);
    expect(r.foots).toBe(true);
    expect(await w3Rows()).toBe(before);
  });

  it('the leaf exits 0 when it foots', async () => {
    await leaf(['w2', 'reconcile', '--year', '2026']);
    expect(seen.errors).toEqual([]);
    expect(seen.exitCode).toBe(0);
    expect(seen.out).toContain('19000.00');
  });

  it('flags 25.00 planted on Q2\'s line 3: box 2 less the 941s is −25.00, and the leaf exits 4', async () => {
    await query(
      `UPDATE tax_form_filings
          SET data = jsonb_set(data, '{line_3_fit_withheld}', to_jsonb((data->>'line_3_fit_withheld')::numeric + 25))
        WHERE tenant_id = $1 AND entity_id = $2 AND form_type = '941' AND tax_year = 2026 AND period = 'Q2'`,
      [f.tenantId, f.entityId]
    );
    const r = await reconcile();
    expect(r.foots).toBe(false);
    expect(differences(r)).toEqual({
      wages: '0.00', fit: '-25.00', ss_wages: '0.00', medicare_wages: '0.00', ss_tips: '0.00', withheld: '0.00',
    });

    await leaf(['w2', 'conciliar', '--year', '2026', '--json']);
    expect(seen.errors).toEqual([]);
    expect(seen.exitCode).toBe(4);
    const printed = JSON.parse(seen.out) as Reconciliation;
    expect(printed.foots).toBe(false);
    expect(printed.lines.find((l) => l.item === 'fit')?.difference).toBe('-25.00');
  });
});
