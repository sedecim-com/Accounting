import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { approvePayRun } from '../../src/services/payroll/common/pay-run-service.js';
import { previewUsTaxDeposit, recordUsTaxDeposit } from '../../src/services/payroll/usa/us-tax-deposit.js';
import { generateForm941 } from '../../src/services/payroll/usa/forms/form-941-generator.js';
import { generateForm940 } from '../../src/services/payroll/usa/forms/form-940-generator.js';
import { entityScope } from '../../src/database/scope.js';
import { registerPayrollIsnCommands } from '../../src/cli/payroll-isn-command.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-979 (#1084), part 2 · A DEPOSIT IS RECORDED, POSTED, AND THE 941 READS IT
//
// The run is part 1's acceptance case, written by hand (paychecks and their
// `paycheck_taxes`, status 'calculated') and approved for real.
//
// Hand figures, written before the code:
//  · 941 tax of the run paid Friday 31 July 2026: FIT 1,082.00 + Social
//    Security 372.00 × 2 + Medicare 87.00 × 2 = 2,000.00. Deposited on
//    5 August 2026 with trace 270805-SYN-0001: Dr 2155 Federal Income Tax
//    Withheld 1,082.00, Dr 2151 FICA Payable 744 + 174 = 918.00, Cr 1115 the
//    payroll bank 2,000.00 — the payables the run's own entry credits
//    (payroll_account_mapping), not the income-tax payables 2131/2132.
//    Form 941, third quarter 2026, line 13: 2,000.00.
//  · FUTA 36.00 deposited on 5 August: Dr 2152 36.00 / Cr 1115 36.00; Form
//    940 of 2026, line 13: 36.00.
//  · California SUTA 204.00 deposited on 10 August: Dr 2153 / Cr 1115 204.00.
// ============================================================

type Line = [taxType: string, jurisdiction: string, side: 'EE' | 'ER', amount: string];

interface Scene {
  f: Fixture;
  scheduleId: string;
  employeeId: string;
}

async function scene(name: string): Promise<Scene> {
  const f = await crearInquilino(name, { pais: 'US' });
  const scheduleId = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2026-01-01', true)`,
    [scheduleId, f.tenantId, f.entityId]
  );
  const employeeId = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type,
       currency_code, w4_data, work_state)
     VALUES ($1, $2, $3, 'US-979B', 'Worker', 'Synthetic', '2024-01-01', 'active', 'US', $4, $5,
       'salary', 'USD', '{"filing_status":"single"}'::jsonb, 'CA')`,
    [employeeId, f.tenantId, f.entityId, encrypt('000-00-0979'), scheduleId]
  );
  return { f, scheduleId, employeeId };
}

/** An approved run paid on `payDate`, with one paycheck carrying exactly `lines`. */
async function approvedRun(s: Scene, payDate: string, lines: Line[]): Promise<string> {
  const periodId = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4::date - 6, $4::date, $4::date, 2026, 'draft')`,
    [periodId, s.f.tenantId, s.scheduleId, payDate]
  );
  const runId = uuidv4();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
     VALUES ($1, $2, $3, 'regular', 'calculated', 2026, $4)`,
    [runId, s.f.tenantId, periodId, s.f.userId]
  );
  const paycheckId = uuidv4();
  await query(
    `INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, net_pay)
     VALUES ($1, $2, $3, $4, 6000, 4000)`,
    [paycheckId, s.f.tenantId, runId, s.employeeId]
  );
  for (const [taxType, jurisdiction, side, amount] of lines) {
    await query(
      `INSERT INTO paycheck_taxes (paycheck_id, tax_type, jurisdiction, employee_employer, taxable_wages, tax_amount)
       VALUES ($1, $2, $3, $4, 6000, $5)`,
      [paycheckId, taxType, jurisdiction, side, amount]
    );
  }
  await approvePayRun(runId, s.f.userId, entityScope(s.f.tenantId, s.f.entityId));
  return runId;
}

const FEDERAL_2000: Line[] = [
  ['fit', 'US-FEDERAL', 'EE', '1082.00'],
  ['fica_ss', 'US-FEDERAL', 'EE', '372.00'],
  ['fica_ss', 'US-FEDERAL', 'ER', '372.00'],
  ['fica_medicare', 'US-FEDERAL', 'EE', '87.00'],
  ['fica_medicare', 'US-FEDERAL', 'ER', '87.00'],
];

async function rowOf(runId: string, taxType: string): Promise<{ id: string; status: string; deposited_at: Date | null; deposit_reference: string | null }> {
  const r = await query<{ id: string; status: string; deposited_at: Date | null; deposit_reference: string | null }>(
    `SELECT id, status, deposited_at, deposit_reference FROM employer_tax_liabilities WHERE pay_run_id = $1 AND tax_type = $2`,
    [runId, taxType]
  );
  return r.rows[0];
}

/** The posted lines of the deposit entries of a row, by account code. */
async function postedLines(rowId: string): Promise<Array<{ entry_number: string; code: string; debit: string | null; credit: string | null }>> {
  const r = await query<{ entry_number: string; code: string; debit: string | null; credit: string | null }>(
    `SELECT je.entry_number, a.code, l.debit_amount::text AS debit, l.credit_amount::text AS credit
       FROM journal_entries je
       JOIN journal_entry_lines l ON l.journal_entry_id = je.id
       JOIN accounts a ON a.id = l.account_id
      WHERE je.source_type = 'tax_deposit' AND je.source_id = $1 AND je.status = 'posted'
      ORDER BY je.entry_number, l.line_number`,
    [rowId]
  );
  return r.rows;
}

const TODAY = '2026-12-02';

afterAll(async () => {
  await closeDatabase();
});

describe('the 2,000.00 of 941 tax paid 31 July 2026, deposited 5 August', () => {
  let s: Scene;
  let runId: string;

  beforeAll(async () => {
    s = await scene('MNE-001-979b · deposit');
    runId = await approvedRun(s, '2026-07-31', [
      ...FEDERAL_2000,
      ['futa', 'US-FEDERAL', 'ER', '36.00'],
      ['suta', 'US-CA', 'ER', '204.00'],
    ]);
  }, 120_000);

  it('a dry run shows the lines and writes nothing', async () => {
    const row = await rowOf(runId, '941_federal');
    const plan = await previewUsTaxDeposit({
      tenantId: s.f.tenantId, entityId: s.f.entityId, liabilityId: row.id,
      reference: '270805-SYN-0001', date: '2026-08-05', userId: s.f.userId, today: TODAY,
    });
    expect(plan.lines.map((l) => [l.accountCode, l.debit, l.credit])).toEqual([
      ['2155', '1082.00', null],
      ['2151', '918.00', null],
      ['1115', null, '2000.00'],
    ]);
    expect((await rowOf(runId, '941_federal')).status).toBe('pending');
    expect(await postedLines(row.id)).toEqual([]);
  });

  it('marks the row deposited and posts Dr the two federal payables 2,000.00, Cr the bank 2,000.00', async () => {
    const row = await rowOf(runId, '941_federal');
    const r = await recordUsTaxDeposit({
      tenantId: s.f.tenantId, entityId: s.f.entityId, liabilityId: row.id,
      reference: '270805-SYN-0001', date: '2026-08-05', userId: s.f.userId, today: TODAY,
    });
    const after = await rowOf(runId, '941_federal');
    expect(after.status).toBe('deposited');
    expect(after.deposit_reference).toBe('270805-SYN-0001');
    expect(after.deposited_at?.toISOString()).toBe('2026-08-05T00:00:00.000Z');
    const lines = await postedLines(row.id);
    expect(lines.map((l) => [l.code, l.debit, l.credit])).toEqual([
      ['2155', '1082.0000', null],
      ['2151', '918.0000', null],
      ['1115', null, '2000.0000'],
    ]);
    expect(lines[0].entry_number).toBe(r.entry.number);
    const entry = await query<{ entry_date: string; reference: string }>(
      `SELECT entry_date::text AS entry_date, reference FROM journal_entries WHERE id = $1`,
      [r.entry.id]
    );
    expect(entry.rows[0]).toEqual({ entry_date: '2026-08-05', reference: '270805-SYN-0001' });
    const audit = await query<{ action: string; new_values: Record<string, unknown> }>(
      `SELECT action, new_values FROM audit_log WHERE entity_type = 'employer_tax_liabilities' AND entity_id = $1`,
      [row.id]
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].action).toBe('update');
    expect(audit.rows[0].new_values).toMatchObject({ status: 'deposited', deposit_reference: '270805-SYN-0001', entry_number: r.entry.number });
  });

  it('then line 13 of the 941 of the third quarter reads 2,000.00', async () => {
    const form = await generateForm941(s.f.tenantId, s.f.entityId, 2026, 3);
    expect(form.line_13_total_deposits).toBe(2000);
  });

  it('a second record of the same row is refused by key and posts nothing more', async () => {
    const row = await rowOf(runId, '941_federal');
    await expect(
      recordUsTaxDeposit({
        tenantId: s.f.tenantId, entityId: s.f.entityId, liabilityId: row.id,
        reference: '270805-SYN-0002', date: '2026-08-06', userId: s.f.userId, today: TODAY,
      })
    ).rejects.toMatchObject({
      code: 'RESOURCE_ALREADY_EXISTS',
      messageKey: { key: 'error.RESOURCE_ALREADY_EXISTS.tax_deposit.already_deposited', params: { date: '2026-08-05', reference: '270805-SYN-0001' } },
    });
    expect(await postedLines(row.id)).toHaveLength(3);
    expect((await rowOf(runId, '941_federal')).deposit_reference).toBe('270805-SYN-0001');
  });

  it('FUTA 36.00: Dr 2152, Cr 1115, and line 13 of the 940 reads 36.00', async () => {
    const row = await rowOf(runId, 'futa');
    await recordUsTaxDeposit({
      tenantId: s.f.tenantId, entityId: s.f.entityId, liabilityId: row.id,
      reference: '270805-SYN-0003', date: '2026-08-05', userId: s.f.userId, today: TODAY,
    });
    expect((await postedLines(row.id)).map((l) => [l.code, l.debit, l.credit])).toEqual([
      ['2152', '36.0000', null],
      ['1115', null, '36.0000'],
    ]);
    const form = await generateForm940(s.f.tenantId, s.f.entityId, 2026);
    expect(form.line_13_deposits).toBe(36);
  });

  it('California SUTA 204.00 through the leaf itself: it asks, then posts Dr 2153, Cr 1115', async () => {
    const row = await rowOf(runId, 'suta');
    const program = new Command('mnemosine').exitOverride();
    const seen = { out: '', exitCode: -1, errors: [] as string[], asked: [] as string[] };
    const id = (text: string) => text;
    registerPayrollIsnCommands(program, {
      palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id } as never,
      shutdown: (code: number) => { seen.exitCode = code; },
      reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
      confirm: (question: string) => { seen.asked.push(question); return Promise.resolve(true); },
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await program.parseAsync([
        'node', 'mnemosine', 'entero', 'registrar', row.id, '--reference', 'CA-EDD-SYN-0810', '--date', '2026-08-10',
        '--json', '--entity', s.f.entityId, '--tenant', s.f.tenantId,
      ]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    expect(seen.errors).toEqual([]);
    expect(seen.exitCode).toBe(0);
    expect(seen.asked).toEqual(['Record the deposit of 204.00 of suta US-CA on 2026-08-10 and post its entry?']);
    const printed = JSON.parse(seen.out) as { rows: Array<{ entry: string; account: string; debit: string | null; credit: string | null }> };
    expect(printed.rows.map((l) => [l.account, l.debit, l.credit])).toEqual([['2153', '204.00', null], ['1115', null, '204.00']]);
    expect(printed.rows[0].entry).toMatch(/^JE-/);
    expect((await postedLines(row.id)).map((l) => [l.code, l.debit, l.credit])).toEqual([
      ['2153', '204.0000', null],
      ['1115', null, '204.0000'],
    ]);
    expect((await rowOf(runId, 'suta')).status).toBe('deposited');
  });
});

describe('what is refused, by key, leaving the row pending and no entry', () => {
  let s: Scene;
  let runId: string;
  let rowId: string;

  beforeAll(async () => {
    s = await scene('MNE-001-979b · refusals');
    runId = await approvedRun(s, '2026-07-31', FEDERAL_2000);
    rowId = (await rowOf(runId, '941_federal')).id;
  }, 120_000);

  const attempt = (over: Partial<{ date: string; liabilityId: string; tenantId: string; entityId: string }>) =>
    recordUsTaxDeposit({
      tenantId: s.f.tenantId, entityId: s.f.entityId, liabilityId: rowId,
      reference: 'SYN-REFUSED', date: '2026-08-05', userId: s.f.userId, today: TODAY, ...over,
    });

  async function untouched(): Promise<void> {
    expect((await rowOf(runId, '941_federal')).status).toBe('pending');
    expect(await postedLines(rowId)).toEqual([]);
  }

  it('a deposit dated before the pay date', async () => {
    await expect(attempt({ date: '2026-07-30' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      messageKey: { key: 'error.VALIDATION_ERROR.tax_deposit.before_pay_date', params: { date: '2026-07-30', payDate: '2026-07-31' } },
    });
    await untouched();
  });

  it('a deposit dated after today', async () => {
    await expect(attempt({ date: '2026-12-03' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      messageKey: { key: 'error.VALIDATION_ERROR.tax_deposit.in_future', params: { date: '2026-12-03', today: TODAY } },
    });
    await untouched();
  });

  it('a waived row: nothing is owed on it', async () => {
    await query(`UPDATE employer_tax_liabilities SET status = 'waived' WHERE id = $1`, [rowId]);
    await expect(attempt({})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      messageKey: { key: 'error.VALIDATION_ERROR.tax_deposit.waived', params: { taxType: '941_federal', jurisdiction: 'US-FEDERAL' } },
    });
    await query(`UPDATE employer_tax_liabilities SET status = 'pending' WHERE id = $1`, [rowId]);
    await untouched();
  });

  it('a row id this entity does not have', async () => {
    await expect(attempt({ liabilityId: uuidv4() })).rejects.toMatchObject({
      code: 'RESOURCE_NOT_FOUND',
      messageKey: { key: 'error.RESOURCE_NOT_FOUND.tax_deposit.liability' },
    });
  });

  it('a deposit into a closed period: the engine refuses, nothing is marked', async () => {
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1`, [s.f.periodos[8]]);
    await expect(attempt({})).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    await untouched();
    await query(`UPDATE fiscal_periods SET status = 'open' WHERE id = $1`, [s.f.periodos[8]]);
  });

  it('a payable the mapping does not resolve', async () => {
    await query(
      `DELETE FROM payroll_account_mapping WHERE tenant_id = $1 AND entity_id = $2 AND bucket = 'fica_payable'`,
      [s.f.tenantId, s.f.entityId]
    );
    await expect(attempt({})).rejects.toMatchObject({
      code: 'PAYROLL_ACCOUNT_MAPPING_MISSING',
      messageKey: { key: 'error.PAYROLL_ACCOUNT_MAPPING_MISSING.tax_deposit', params: { bucket: 'fica_payable', taxType: '941_federal' } },
    });
    await untouched();
  });

  it("another tenant's row is not found from here, and stays pending", async () => {
    const other = await crearInquilino('MNE-001-979b · other tenant', { pais: 'US' });
    await expect(
      attempt({ tenantId: other.tenantId, entityId: other.entityId })
    ).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    enterTenant(s.f.tenantId);
    await untouched();
  }, 120_000);
});

describe('a row that is not of the United States', () => {
  it('is refused by key: a Mexican liability is not deposited here', async () => {
    const f = await crearInquilino('MNE-001-979b · MX');
    const id = uuidv4();
    await query(
      `INSERT INTO employer_tax_liabilities (id, tenant_id, entity_id, tax_type, jurisdiction, period_start, period_end, amount, due_date, status)
       VALUES ($1, $2, $3, 'imss', 'MX', '2026-07-01', '2026-07-31', 1500.00, '2026-08-17', 'pending')`,
      [id, f.tenantId, f.entityId]
    );
    await expect(
      recordUsTaxDeposit({
        tenantId: f.tenantId, entityId: f.entityId, liabilityId: id,
        reference: 'SIPARE-SYN', date: '2026-08-10', userId: f.userId, today: TODAY,
      })
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      messageKey: { key: 'error.VALIDATION_ERROR.tax_deposit.not_us', params: { taxType: 'imss', jurisdiction: 'MX' } },
    });
    const r = await query<{ status: string }>(`SELECT status FROM employer_tax_liabilities WHERE id = $1`, [id]);
    expect(r.rows[0].status).toBe('pending');
  }, 120_000);
});
