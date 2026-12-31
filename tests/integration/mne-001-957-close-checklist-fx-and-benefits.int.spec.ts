import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { crearInquilino, closeOverEarlierOpenPeriods, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { getPeriodCloseStatus, hardClosePeriod, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import { revalueForeignBalances } from '../../src/services/accounting/fx-revaluation.js';
import { runMonthlyProvisions } from '../../src/services/accruals/provisions-run.js';
import { conductClose } from '../../src/services/accounting/closing-conductor.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import type { AgentContext } from '../../src/ai/context.js';
import type { ClosablePeriod } from '../../src/ai/close-service.js';

// ============================================================
// MNE-001-957 (#1068) · THE CLOSE CHECKLIST ASKS FOR THE REVALUATION AND THE
// BENEFIT ACCRUAL, FOR WHOEVER CLOSES WITHOUT `closing run`.
//
// Hand figures. USD 10,000.00 into the bank on 10 October 2026 at 17.5000:
// book 175,000.00. October closes at 18.2000: revalued 182,000.00, a gain of
// 7,000.00 (NIF B-15). Until `closing fx revalue` runs, the box fx-revalued
// is red, and under the default (block) neither `close` nor `close --hard`
// seals October. A worker hired in 2024 at 365,000.00 a year still has
// October to accrue (NIF D-3) until `payroll accrue` posts it.
// ============================================================

const OCTOBER = 10;
const RATE = (day: string, rate: string, by: string) =>
  fijarTipo({ par: exigirPar('USD/MXN'), fecha: day, tasa: rate, fuente: 'dof', creadoPor: by });

/** The error a close throws, to read its code and the boxes its message names. */
async function refusal(act: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await act;
  } catch (err) {
    return err as { code?: string; message: string };
  }
  throw new Error('expected the close to be refused');
}

const box = async (f: Fixture, code: string) =>
  (await getPeriodCloseStatus(f.periodos[OCTOBER], f.entityId)).checklist.find((c) => c.codigo === code);

async function dollarsInTheBank(f: Fixture, day: string, usd: string, rate: string, mxn: string): Promise<void> {
  await createJournalEntry(
    f.entityId, day, JournalEntryType.STANDARD, `USD ${usd} deposited`,
    [
      { account_id: f.roles.banco, debit_amount: mxn, credit_amount: null, description: `USD ${usd}`,
        currency_code: 'USD', foreign_debit: usd, exchange_rate: rate },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: mxn, description: 'export sale' },
    ],
    f.userId, { autoPost: true }
  );
}

async function hire(f: Fixture): Promise<void> {
  const scheduleId = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
    [scheduleId, f.tenantId, f.entityId]
  );
  const employeeId = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, rfc, curp, nss, sbc, annual_salary, riesgo_puesto,
       tipo_regimen_sat, pay_schedule_id, salary_type, currency_code)
     VALUES ($1, $2, $3, 'E-957', 'Trabajador', 'De Prueba', '2024-01-01', 'active', 'MX',
       'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901', '1049.3200', '365000.00', '01',
       '02', $4, 'salary', 'MXN')`,
    [employeeId, f.tenantId, f.entityId, scheduleId]
  );
}

const contextOf = (x: Fixture): AgentContext => ({
  entityId: x.entityId,
  entityName: 'MNE-001-957',
  tenantId: x.tenantId,
  currency: 'MXN',
  country: 'MX',
  accountingStandard: 'mx_nif',
  taxId: 'XAXX010101000',
});

async function periodOf(x: Fixture, month: number): Promise<ClosablePeriod> {
  const r = await query<ClosablePeriod>(
    `SELECT fp.id, fp.period_name, fp.period_number, fp.start_date::text, fp.end_date::text, fp.status,
            fy.year_number, false AS overdue
       FROM fiscal_periods fp JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id
      WHERE fp.id = $1`,
    [x.periodos[month]]
  );
  return r.rows[0];
}

apartarCatalogos('exchange_rates');

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('MNE-001-957 · fx-revalued: USD 10,000.00 in the bank and no revaluation', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await crearInquilino('MNE-001-957 dollars in the bank');
    // It closes a later month with the ones before it open: the order of the
    // closes is not what this spec tests (MNE-001-950).
    await closeOverEarlierOpenPeriods(f);
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await dollarsInTheBank(f, '2026-10-10', '10000.0000', '17.5000', '175000.0000');
  });

  it('with no closing rate published yet, the box is red and says so', async () => {
    const fx = await box(f, 'fx-revalued');
    expect(fx).toMatchObject({ is_complete: false, severity: 'blocking' });
    expect(fx?.details).toMatch(/USD 10000\.0000 \(book 175000\.0000, no closing rate\)/);
  });

  it('with the rate at 18.2000 the box names the balance and its rate, and close refuses October by default', async () => {
    await RATE('2026-10-31', '18.2000', f.userId);
    const fx = await box(f, 'fx-revalued');
    expect(fx).toMatchObject({ is_complete: false, severity: 'blocking' });
    expect(fx?.details).toMatch(/^1 foreign-currency balance\(s\) at 2026-10-31 with no revaluation run: \d+ USD 10000\.0000 \(book 175000\.0000, rate 18\.2000000000\) \(closing fx revalue\)$/);
    const refused = await refusal(softClosePeriod(f.periodos[OCTOBER], f.entityId, f.userId));
    expect(refused.code).toBe('CANNOT_CLOSE_PERIOD');
    expect(refused.message).toMatch(/Foreign-currency balances revalued at the closing rate/);
    const status = await query<{ status: string }>(`SELECT status FROM fiscal_periods WHERE id = $1`, [f.periodos[OCTOBER]]);
    expect(status.rows[0].status).toBe('open');
  });

  it('closing explain fx-revalued lists the same balance', async () => {
    const e = await explainCloseCheck(f.entityId, f.periodos[OCTOBER], 'fx-revalued');
    expect(e.total).toBe(1);
    expect(e.renglones[0]).toMatchObject({
      currency: 'USD', foreign_balance: '10000.0000', book_balance: '175000.0000', closing_rate: '18.2000000000',
    });
    expect(e.remedio).toMatch(/^mnemosine closing fx revalue <period>/);
  });

  it('with the key at warn, close soft-closes October and the box only warns', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'fx_revaluation_missing_at_close', 'warn', f.userId);
    expect(await box(f, 'fx-revalued')).toMatchObject({ is_complete: false, severity: 'warning' });
    const closed = await softClosePeriod(f.periodos[OCTOBER], f.entityId, f.userId);
    expect(closed.status).toBe('soft_close');
  });

  it('reopened to its default (block), close --hard refuses to seal October unrevalued', async () => {
    await reopenPolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'fx_revaluation_missing_at_close');
    const refused = await refusal(hardClosePeriod(f.periodos[OCTOBER], f.entityId, f.userId));
    expect(refused.code).toBe('CANNOT_CLOSE_PERIOD');
    expect(refused.message).toMatch(/Foreign-currency balances revalued at the closing rate/);
  });

  it('once closing fx revalue posts the 7,000.00 gain the box is green and October seals', async () => {
    const run = await revalueForeignBalances({ tenantId: f.tenantId, entityId: f.entityId }, f.periodos[OCTOBER], f.userId);
    expect(run.gain).toBe('7000.0000');
    expect(await box(f, 'fx-revalued')).toMatchObject({ is_complete: true, severity: 'blocking' });
    const sealed = await hardClosePeriod(f.periodos[OCTOBER], f.entityId, f.userId);
    expect(sealed.status).toBe('hard_close');
  });
});

describe('MNE-001-957 · fx-revalued: a balance already at the closing rate owes nothing', () => {
  it('USD 1,000.00 booked at 18.2000 on the last day leaves the box green with no run', async () => {
    const g = await crearInquilino('MNE-001-957 already at the closing rate');
    await closeOverEarlierOpenPeriods(g);
    await seedPolicies({ tenantId: g.tenantId, entityId: g.entityId });
    await RATE('2026-10-31', '18.2000', g.userId);
    await dollarsInTheBank(g, '2026-10-31', '1000.0000', '18.2000', '18200.0000');
    expect(await box(g, 'fx-revalued')).toMatchObject({ is_complete: true, details: undefined });
  });
});

describe('MNE-001-957 · benefits-accrued: a worker with October still to accrue', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await crearInquilino('MNE-001-957 a worker');
    await closeOverEarlierOpenPeriods(f);
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await hire(f);
  });

  it('the box is red under the default, names the worker in explain, and close refuses October', async () => {
    const b = await box(f, 'benefits-accrued');
    expect(b).toMatchObject({ is_complete: false, severity: 'blocking' });
    // 365,000.00 a year ÷ 360 (`daily_salary_divisor`, decision review #1509) = 1,013.8889 a day:
    // aguinaldo 15 × 31 / 365 days of it, 1,291.67; vacations, 16 days in the third year of service
    // (LFT art. 76 as the engine carries it), 1,377.78; their premium at 25 %, 344.45.
    expect(b?.details).toBe('1 employee(s) still to accrue in Periodo 10/2026, 3013.9000 in all (payroll accrue)');
    const e = await explainCloseCheck(f.entityId, f.periodos[OCTOBER], 'benefits-accrued');
    expect(e.total).toBe(1);
    expect(e.renglones[0]).toMatchObject({
      employee_number: 'E-957', aguinaldo: '1291.6700', vacaciones: '1377.7800', prima_vacacional: '344.4500', total: '3013.9000',
    });
    const refused = await refusal(softClosePeriod(f.periodos[OCTOBER], f.entityId, f.userId));
    expect(refused.code).toBe('CANNOT_CLOSE_PERIOD');
    expect(refused.message).toMatch(/Employee benefits accrued for the period/);
  });

  it('a firm that expenses these benefits when paid sees the box green and says why', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'benefit_payment_against_provision', 'expense_on_payment', f.userId);
    const b = await box(f, 'benefits-accrued');
    expect(b?.is_complete).toBe(true);
    expect(b?.details).toMatch(/expense_on_payment/);
    await reopenPolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'benefit_payment_against_provision');
  });

  it('once payroll accrue posts October the box is green and close soft-closes it', async () => {
    const r = await runMonthlyProvisions(f.entityId, f.periodos[OCTOBER], f.userId);
    expect(r.processed).toBe(1);
    expect(await box(f, 'benefits-accrued')).toMatchObject({ is_complete: true, details: undefined });
    expect((await softClosePeriod(f.periodos[OCTOBER], f.entityId, f.userId)).status).toBe('soft_close');
  });
});

describe('MNE-001-957 · closing run takes both steps before its checklist, and is not stopped by the boxes', () => {
  it('dollars and a worker: the run gets past verify-checklist under the default', async () => {
    const h = await crearInquilino('MNE-001-957 closing run');
    await closeOverEarlierOpenPeriods(h);
    await seedPolicies({ tenantId: h.tenantId, entityId: h.entityId });
    await RATE('2026-10-31', '18.2000', h.userId);
    await dollarsInTheBank(h, '2026-10-10', '10000.0000', '17.5000', '175000.0000');
    await hire(h);
    const out = await conductClose(contextOf(h), await periodOf(h, OCTOBER), { userId: h.userId, stopAt: 'soft-close' });
    expect(out.steps.find((s) => s.step === 'verify-checklist')).toMatchObject({ status: 'done' });
    expect(out.status).toBe('stopped');
  });
});

describe('MNE-001-957 · an entity with neither sees both boxes green', () => {
  it('no foreign currency and no worker: both boxes are there, and complete', async () => {
    const p = await crearInquilino('MNE-001-957 pesos and no workers');
    await closeOverEarlierOpenPeriods(p);
    await seedPolicies({ tenantId: p.tenantId, entityId: p.entityId });
    expect(await box(p, 'benefits-accrued')).toMatchObject({ is_complete: true, details: undefined });
    expect(await box(p, 'fx-revalued')).toMatchObject({ is_complete: true, details: undefined });
  });
});

describe('MNE-001-1433 · benefits-accrued reads October at its end', () => {
  const undo = async (f: Fixture, id: string, day: string) =>
    (await reverseJournalEntry(id, f.userId, { reason: 'x', reversalDate: day })).id;
  const accrue = async (f: Fixture) => (await runMonthlyProvisions(f.entityId, f.periodos[OCTOBER], f.userId)).journalEntryId;
  const books = async (name: string): Promise<Fixture> => {
    const f = await crearInquilino(name);
    await closeOverEarlierOpenPeriods(f);
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await hire(f);
    return f;
  };
  /** What the ledger owes of October, over the three provisions. */
  const owed = async (f: Fixture) => (await query<{ owed: string }>(
    `SELECT COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0)::numeric(20,4)::text AS owed
       FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND a.account_type = 'liability'`, [f.entityId])).rows[0].owed;

  it('an accrual whose month was run again is not put back; the later one is, and October is accrued once', async () => {
    const f = await books('MNE-001-1433 accrued again');
    const first = await accrue(f) as string;
    const once = await owed(f);
    const mirror = await undo(f, first, '2026-10-31');
    const second = await accrue(f) as string;
    expect(await refusal(undo(f, mirror, '2026-10-31'))).toMatchObject({ code: 'MONTH_NOT_PUT_BACK' });
    const mirrorOfSecond = await undo(f, second, '2026-10-31');
    expect(await refusal(undo(f, mirror, '2026-10-31'))).toMatchObject({ code: 'MONTH_NOT_PUT_BACK' });
    await undo(f, mirrorOfSecond, '2026-10-31');
    expect(await accrue(f)).toBeNull();
    expect(await owed(f)).toBe(once);
    expect(await box(f, 'benefits-accrued')).toMatchObject({ is_complete: true });
  });

  it('put back in November, October does not have it; reversed in November, it does: neither asks for a run', async () => {
    const f = await books('MNE-001-1433 settled later');
    const mirror = await undo(f, await accrue(f) as string, '2026-10-31');
    const back = await undo(f, mirror, '2026-11-15');
    const lacks = await box(f, 'benefits-accrued');
    expect(lacks).toMatchObject({ is_complete: false, severity: 'blocking' });
    expect(lacks?.details).toContain('running the month again would count it twice');
    expect(lacks?.details).not.toContain('payroll accrue');
    expect((await explainCloseCheck(f.entityId, f.periodos[OCTOBER], 'benefits-accrued')).renglones)
      .toMatchObject([{ employee_number: 'E-957', after: 'put_back', entry_date: '2026-11-15' }]);
    expect((await refusal(softClosePeriod(f.periodos[OCTOBER], f.entityId, f.userId))).code).toBe('CANNOT_CLOSE_PERIOD');
    await undo(f, back, '2026-11-16');

    const g = await books('MNE-001-1433 reversed later');
    await undo(g, await accrue(g) as string, '2026-11-15');
    const has = await box(g, 'benefits-accrued');
    expect(has?.is_complete).toBe(false);
    expect(has?.details).toContain('which still holds it');
    expect(has?.details).not.toContain('payroll accrue');
    expect((await explainCloseCheck(g.entityId, g.periodos[OCTOBER], 'benefits-accrued')).renglones)
      .toMatchObject([{ employee_number: 'E-957', after: 'reversed', entry_date: '2026-11-15' }]);
  });
});
