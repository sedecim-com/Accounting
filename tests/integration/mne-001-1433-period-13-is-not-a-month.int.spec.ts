import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { registerDeferredRevenueCommand } from '../../src/cli/deferred-revenue-command.js';
import { registerDepreciationCommand } from '../../src/cli/depreciation-command.js';
import { registerPrepaidCommand } from '../../src/cli/prepaid-command.js';
import { closeOverEarlierOpenPeriods, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { runMonthlyAmortization, runMonthlyDeferredRevenue } from '../../src/services/accruals/amortization-run.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import { createFiscalYear, reopenClosedPeriod, restorePeriodStatus } from '../../src/services/accounting/fiscal-calendar-service.js';
import { listJournalEntries } from '../../src/services/accounting/journal-entry-service.js';
import { getPeriodCloseStatus, hardClosePeriod, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { planDeDepreciacion } from '../../src/services/assets/depreciation-plan.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { textIn, type AppError } from '../../src/utils/errors.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-1433 (#329) · THE RUNS OF A MONTH AND THE ADJUSTMENT PERIOD
//
// Period 13 is the last day of the year's last month. The three runs that
// post a month refuse it, and its checklist asks about that month.
//
// THE FIGURES, BY HAND (a year of twelve months, every month run once):
//
//   machine 120,000.00 over 60 months            2,000.00 a month
//     the year 12 x 2,000.00 = 24,000.00; with the run of period 13, 26,000.00
//   insurance 12,000.00 a year, from the 7th month of the fiscal year
//     1,000.00 a month; 6 months = 6,000.00; with period 13, 7,000.00
//   support contract 24,000.00 collected on the year's first day, 24 months
//     1,000.00 a month; the year 12,000.00; with period 13, 13,000.00
//
// Two entities: a Mexican one, whose year ends in December, and one of the
// United States whose year starts in July, so its period 13 is on June 30.
// ============================================================

const NOT_A_MONTH = 'error.VALIDATION_ERROR.run_period_not_a_month';
const BOXES = ['depreciation-posted', 'prepaid-amortized', 'deferred-revenue-recognized'] as const;
const YEAR_END = 'Year-end adjustments 2025';

interface Books {
  f: Fixture;
  periods: Map<number, string>;
}

/** The fiscal year 2025 of an entity with a machine, an insurance and a support contract; nothing run yet. */
async function books(country: 'MX' | 'US'): Promise<Books> {
  const f = await crearInquilino(`MNE-001-1433 ${country}`, { pais: country });
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await closeOverEarlierOpenPeriods(f);
  const [start, seventh, nextHalf, nextEnd] = country === 'MX'
    ? ['2025-01-01', '2025-07-01', '2026-06-30', '2026-12-31']
    : ['2024-07-01', '2025-01-01', '2025-12-31', '2026-06-30'];
  if (country === 'US') await query('UPDATE legal_entities SET fiscal_year_start_month = 7 WHERE id = $1', [f.entityId]);
  await createFiscalYear(f.entityId, 2025, new Date('2026-03-01T12:00:00Z'));
  const rows = await query<{ period_number: number; id: string }>(
    `SELECT fp.period_number, fp.id FROM fiscal_periods fp JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id
      WHERE fp.entity_id = $1 AND fy.year_number = 2025`,
    [f.entityId]
  );
  const post = (debit: string, credit: string, amount: string) =>
    createJournalEntry(f.entityId, start, JournalEntryType.STANDARD, 'MNE-001-1433', [
      { account_id: debit, debit_amount: amount, credit_amount: null, description: 'x' },
      { account_id: credit, debit_amount: null, credit_amount: amount, description: 'x' },
    ], f.userId, { autoPost: true });
  await post(f.cuentas['1220'], f.roles.banco, '120000.0000');
  await post(f.roles.gasto_anticipado, f.roles.banco, '12000.0000');
  await post(f.roles.banco, f.roles.ingreso_cobrado_por_anticipado, '24000.0000');
  const category = await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 ORDER BY (name = 'Equipo de Cómputo') DESC, name LIMIT 1`, [f.entityId]
  );
  await crearActivo(f.entityId, {
    asset_name: 'Synthetic press', category_id: category.rows[0].id, acquisition_date: start,
    acquisition_cost: '120000.0000', useful_life_months: 60, contabilizacion: 'ya_contabilizado',
  }, f.userId);
  const schedule = (kind: string, total: number, from: string, to: string, balance: string, result: string) => query(
    `INSERT INTO prepaid_expenses
       (entity_id, kind, description, total_amount, coverage_start_date, coverage_end_date,
        prepaid_account_id, expense_account_id, amortization_convention, origin, created_by)
     VALUES ($1, $2, 'MNE-001-1433', $8, $3, $4, $5, $6, 'meses_completos', 'manual', $7)`,
    [f.entityId, kind, from, to, balance, result, f.userId, total]
  );
  await schedule('prepaid_expense', 12000, seventh, nextHalf, f.roles.gasto_anticipado, f.cuentas['6120']);
  await schedule('deferred_revenue', 24000, start, nextEnd, f.roles.ingreso_cobrado_por_anticipado, f.roles.ingreso);
  return { f, periods: new Map(rows.rows.map((p) => [p.period_number, p.id])) };
}

const RUNS = [
  ['depreciation', runMonthlyDepreciation, 'depreciation post'],
  ['prepaid amortization', runMonthlyAmortization, 'prepaid run'],
  ['deferred revenue', runMonthlyDeferredRevenue, 'deferred-revenue run'],
] as const;

async function runMonth({ f, periods }: Books, number: number): Promise<void> {
  enterTenant(f.tenantId);
  for (const [name, run] of RUNS) {
    expect((await run(f.entityId, periods.get(number)!, f.userId)).errors, `${name}, month ${number}`).toEqual([]);
  }
}

/** What the year took to result, from the ledger: depreciation, insurance and revenue. */
async function yearResult({ f }: Books): Promise<{ depreciation: string; insurance: string; revenue: string; entries: string }> {
  const r = await query<{ depreciation: string; insurance: string; revenue: string; entries: string }>(
    `SELECT COALESCE(SUM(l.debit_amount) FILTER (WHERE l.account_id =
              (SELECT depreciation_expense_account_id FROM fixed_assets WHERE entity_id = $1)), 0)::numeric(20,2)::text AS depreciation,
            COALESCE(SUM(l.debit_amount) FILTER (WHERE l.account_id = $2), 0)::numeric(20,2)::text AS insurance,
            COALESCE(SUM(l.credit_amount) FILTER (WHERE l.account_id = $3), 0)::numeric(20,2)::text AS revenue,
            COUNT(DISTINCT je.id)::text AS entries
       FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id
      WHERE je.entity_id = $1 AND je.status = 'posted'`,
    [f.entityId, f.cuentas['6120'], f.roles.ingreso]
  );
  return r.rows[0];
}

async function boxes({ f, periods }: Books, number: number) {
  enterTenant(f.tenantId);
  const status = await getPeriodCloseStatus(periods.get(number)!, f.entityId);
  return { status, found: BOXES.map((code) => status.checklist.find((i) => i.codigo === code)!) };
}

const refusal = async (act: Promise<unknown>): Promise<AppError> =>
  act.then(() => { throw new Error('it was not refused'); }, (e: unknown) => e as AppError);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe.each([
  ['MX', 'December 2025'],
  ['US', 'June 2025'],
] as const)('%s, whose fiscal year ends in %s, with every month run', (country, lastMonth) => {
  let b: Books;
  beforeAll(async () => {
    b = await books(country);
    for (let month = 1; month <= 12; month++) await runMonth(b, month);
  }, 240_000);

  it('the checklist of period 13 finds the month posted, and so does its explanation', async () => {
    expect((await boxes(b, 13)).found.map((x) => [x.codigo, x.is_complete])).toEqual(BOXES.map((code) => [code, true]));
    const explained = await explainCloseCheck(b.f.entityId, b.periods.get(13)!, 'depreciation-posted');
    expect(JSON.stringify(explained)).not.toContain('Synthetic press');
  });

  it.each(RUNS)('the %s run refuses period 13, names the month and posts nothing', async (_name, run, command) => {
    enterTenant(b.f.tenantId);
    const before = await yearResult(b);
    const error = await refusal(run(b.f.entityId, b.periods.get(13)!, b.f.userId));
    expect(error.messageKey?.key, error.message).toBe(NOT_A_MONTH);
    expect(error.message).toContain(`"${YEAR_END}" is not a month`);
    expect(error.message).toContain(`mnemosine ${command} --period "${lastMonth}"`);
    expect(textIn(error.messageKey!, 'es')).toContain(`Su mes es ${lastMonth}`);
    expect(await yearResult(b)).toEqual(before);
  });

  it('the plan that `depreciation run` prints refuses it too', async () => {
    enterTenant(b.f.tenantId);
    expect((await refusal(planDeDepreciacion(b.f.entityId, b.periods.get(13)!))).messageKey?.key).toBe(NOT_A_MONTH);
  });

  it('the year carries each month once', async () => {
    expect(await yearResult(b)).toMatchObject({ depreciation: '24000.00', insurance: '6000.00', revenue: '12000.00' });
  });
});

describe('the last month closed without its runs, under the answer that blocks', () => {
  let b: Books;
  beforeAll(async () => {
    b = await books('MX');
    for (let month = 1; month <= 11; month++) await runMonth(b, month);
    await softClosePeriod(b.periods.get(12)!, b.f.entityId, b.f.userId);
    await hardClosePeriod(b.periods.get(12)!, b.f.entityId, b.f.userId);
    const scope = { tenantId: b.f.tenantId, entityId: b.f.entityId };
    await resolvePolicy(scope, 'depreciacion_faltante_al_cierre', 'bloquear', b.f.userId);
    await resolvePolicy(scope, 'amortizacion_faltante_al_cierre', 'bloquear', b.f.userId);
  }, 240_000);

  it('period 13 is blocked, and each box names December', async () => {
    const { status, found } = await boxes(b, 13);
    expect(found.map((x) => [x.is_complete, x.severity])).toEqual(BOXES.map(() => [false, 'blocking']));
    for (const box of found) expect(box.details).toContain('December 2025');
    expect(status.blocking_issues).toContain('1 assets without depreciation posted in December 2025');
    const explained = await explainCloseCheck(b.f.entityId, b.periods.get(13)!, 'depreciation-posted');
    expect(explained.renglones).toMatchObject([{ month: 'December 2025', asset_name: 'Synthetic press' }]);
    for (const code of ['prepaid-amortized', 'deferred-revenue-recognized'] as const) {
      expect((await explainCloseCheck(b.f.entityId, b.periods.get(13)!, code)).renglones[0]).toMatchObject({ month: 'December 2025' });
    }
  });

  it.each(RUNS)('the %s run refuses period 13 and names the reopening', async (_name, run) => {
    enterTenant(b.f.tenantId);
    const error = await refusal(run(b.f.entityId, b.periods.get(13)!, b.f.userId));
    expect(error.message).toContain('mnemosine period reopen "December 2025" --force --reason');
    expect(textIn(error.messageKey!, 'es')).toContain('reábrelo (mnemosine period reopen "December 2025" --force --reason');
  });

  it.each([
    ['depreciation', 'run'], ['depreciation', 'post', '--dry-run'], ['prepaid', 'run', '--dry-run'], ['deferred-revenue', 'run', '--dry-run'],
  ])('`%s %s` of period 13 ends with exit code 4, in the dry run too', async (...command) => {
    const plain = (s: string): string => s;
    const reported: AppError[] = [];
    const codes: number[] = [];
    const deps = {
      palette: { dim: plain, bold: plain, cyan: plain, red: plain, green: plain, yellow: plain },
      shutdown: (code: number) => { codes.push(code); },
      reportError: (e: unknown) => { reported.push(e as AppError); },
    };
    const program = new Command('mnemosine').exitOverride();
    registerDepreciationCommand(program, deps as never);
    registerPrepaidCommand(program, deps as never);
    registerDeferredRevenueCommand(program, deps);
    const email = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [b.f.userId]);
    const user = command[1] === 'run' && command[0] === 'depreciation' ? [] : ['-u', email.rows[0].email];
    await program.parseAsync([...command, '--period', YEAR_END, '-t', b.f.tenantId, '-e', b.f.entityId, ...user], { from: 'user' });
    expect(reported.map((e) => e.messageKey?.key ?? e.message)).toEqual([NOT_A_MONTH]);
    expect(codes).toEqual([4]);
  });

  it('with December reopened, run and closed, period 13 is not blocked and the year is right', async () => {
    enterTenant(b.f.tenantId);
    const december = b.periods.get(12)!;
    await reopenClosedPeriod(b.f.entityId, december, b.f.userId, 'December had no runs');
    await runMonth(b, 12);
    await softClosePeriod(december, b.f.entityId, b.f.userId);
    await hardClosePeriod(december, b.f.entityId, b.f.userId);
    expect((await boxes(b, 13)).found.map((x) => x.is_complete)).toEqual([true, true, true]);
    expect(await yearResult(b)).toMatchObject({ depreciation: '24000.00', insurance: '6000.00', revenue: '12000.00' });
  }, 60_000);
});

/** Period 13 run as the version before the refusal ran it: December hard-closed, and the period taken for a month. */
async function runPeriod13AsBefore(b: Books): Promise<void> {
  await softClosePeriod(b.periods.get(12)!, b.f.entityId, b.f.userId);
  await hardClosePeriod(b.periods.get(12)!, b.f.entityId, b.f.userId);
  const takeFor = (type: string) => query('UPDATE fiscal_periods SET period_type = $2 WHERE id = $1', [b.periods.get(13), type]);
  await takeFor('regular');
  await runMonth(b, 13);
  await takeFor('adjustment');
}

describe('the last month booked in period 13 by the earlier version', () => {
  let b: Books;
  const rowsIn = async (period: number) => (await query<{ n: string }>(
    'SELECT COUNT(*)::text AS n FROM depreciation_schedules WHERE fiscal_period_id = $1', [b.periods.get(period)]
  )).rows[0].n;
  beforeAll(async () => {
    b = await books('MX');
    for (let month = 1; month <= 11; month++) await runMonth(b, month);
    await runPeriod13AsBefore(b);
    await reopenClosedPeriod(b.f.entityId, b.periods.get(12)!, b.f.userId, 'A late entry of December');
  }, 240_000);
  // The suite shares one database, and `doctor` names every period somebody left reopened, of any firm.
  afterAll(async () => {
    enterTenant(b.f.tenantId);
    await restorePeriodStatus(b.f.entityId, b.periods.get(12)!, 'hard_close', b.f.userId, 'The cases of December are over');
  });

  it.each([[12, 'December'], [13, 'period 13']] as const)('the checklist of period %i (%s) does not ask for it again', async (number, _name) => {
    expect((await boxes(b, number)).found.map((x) => [x.codigo, x.is_complete])).toEqual(BOXES.map((code) => [code, true]));
  });

  it('the plan of December leaves the machine out, as already run', async () => {
    enterTenant(b.f.tenantId);
    const plan = await planDeDepreciacion(b.f.entityId, b.periods.get(12)!);
    expect(plan.renglones).toEqual([]);
    expect(plan.omitidos.map((o) => o.motivo)).toEqual(['ya_corrido']);
  });

  it.each(RUNS)('the %s run of December posts nothing', async (_name, run) => {
    enterTenant(b.f.tenantId);
    const before = await yearResult(b);
    expect(await run(b.f.entityId, b.periods.get(12)!, b.f.userId)).toMatchObject({ processed: 0, errors: [] });
    expect(await yearResult(b)).toEqual(before);
    expect(before).toMatchObject({ depreciation: '24000.00', insurance: '6000.00', revenue: '12000.00' });
  });

  it('nor does that run write the other book of the month a second time', async () => {
    expect([await rowsIn(12), await rowsIn(13)]).toEqual(['0', '2']);
  });

  it('a machine bought in January is not owed by December nor by period 13', async () => {
    enterTenant(b.f.tenantId);
    const category = await query<{ id: string }>(
      'SELECT category_id AS id FROM fixed_assets WHERE entity_id = $1 LIMIT 1', [b.f.entityId]
    );
    await crearActivo(b.f.entityId, {
      asset_name: 'Next year press', category_id: category.rows[0].id, acquisition_date: '2026-01-10',
      acquisition_cost: '6000.0000', useful_life_months: 60, contabilizacion: 'ya_contabilizado',
    }, b.f.userId);
    for (const number of [12, 13]) {
      expect((await boxes(b, number)).found[0]).toMatchObject({ is_complete: true });
      const explained = await explainCloseCheck(b.f.entityId, b.periods.get(number)!, 'depreciation-posted');
      expect(JSON.stringify(explained)).not.toContain('Next year press');
    }
    const january = await getPeriodCloseStatus(b.f.periodos[1], b.f.entityId);
    expect(january.checklist.find((i) => i.codigo === 'depreciation-posted')!.details).toBe('2 assets without depreciation');
  });

  it('the machine can be disposed of on December 31: its last month counts as run', async () => {
    enterTenant(b.f.tenantId);
    await resolvePolicy({ tenantId: b.f.tenantId, entityId: b.f.entityId }, 'asset_disposal_month_depreciation', 'through_disposal_month', b.f.userId);
    const machine = await query<{ asset_number: string }>(
      `SELECT asset_number FROM fixed_assets WHERE entity_id = $1 AND asset_name = 'Synthetic press'`, [b.f.entityId]
    );
    const disposal = await disposeAsset(b.f.entityId, machine.rows[0].asset_number, '2025-12-31', 'Scrapped', b.f.userId);
    // 120,000.00 less the twelve months of 2,000.00, each counted once.
    expect(JSON.stringify(disposal)).toContain('96000');
  });
});

describe('the last month booked twice by the earlier version, corrected as the month-end manual says', () => {
  it('the entries of period 13 are found by their text, and their reversal leaves the month once', async () => {
    const b = await books('MX');
    for (let month = 1; month <= 12; month++) await runMonth(b, month);
    const once = await yearResult(b);
    expect(once).toMatchObject({ depreciation: '24000.00', insurance: '6000.00', revenue: '12000.00' });
    // Before the refusal the earlier version did not see December's row from period 13.
    await softClosePeriod(b.periods.get(12)!, b.f.entityId, b.f.userId);
    await hardClosePeriod(b.periods.get(12)!, b.f.entityId, b.f.userId);
    const machine = await query<{ id: string; expense: string; accumulated: string }>(
      `SELECT id, depreciation_expense_account_id AS expense, accumulated_depreciation_account_id AS accumulated
         FROM fixed_assets WHERE entity_id = $1`, [b.f.entityId]
    );
    const { id, expense, accumulated } = machine.rows[0];
    const second = await createJournalEntry(b.f.entityId, '2025-12-31', JournalEntryType.AUTO_DEPRECIATION, `Monthly depreciation ${YEAR_END} - Synthetic press`, [
      { account_id: expense, debit_amount: '2000.0000', credit_amount: null, description: 'x' },
      { account_id: accumulated, debit_amount: null, credit_amount: '2000.0000', description: 'x' },
    ], b.f.userId, { sourceType: 'depreciation', sourceId: id, autoPost: true });
    await query(
      `INSERT INTO depreciation_schedules (id, asset_id, fiscal_period_id, depreciation_date, depreciation_expense,
         accumulated_depreciation, book_value, schedule_type, is_posted, journal_entry_id)
       SELECT gen_random_uuid(), asset_id, $2, depreciation_date, depreciation_expense, accumulated_depreciation, book_value, schedule_type, true, $3
         FROM depreciation_schedules WHERE asset_id = $1 AND fiscal_period_id = $4 AND is_posted`,
      [id, b.periods.get(13), second.id, b.periods.get(12)]
    );
    expect(await yearResult(b)).toMatchObject({ depreciation: '26000.00' });
    const found = await listJournalEntries(b.f.entityId, { search: YEAR_END, sourceType: 'depreciation' });
    expect(found.rows.map((r) => [r.id, r.fiscal_period_id])).toEqual([[second.id, b.periods.get(13)]]);
    const mirror = await reverseJournalEntry(second.id, b.f.userId, { reason: 'December twice', reversalDate: new Date('2025-12-31T00:00:00') });
    expect(mirror.fiscal_period_id).toBe(b.periods.get(13));
    for (const number of [12, 13]) expect((await boxes(b, number)).found[0]).toMatchObject({ is_complete: true });
    const net = await query<{ net: string }>(
      `SELECT SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::numeric(20,2)::text AS net
         FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id
        WHERE je.entity_id = $1 AND je.status = 'posted' AND l.account_id = $2`, [b.f.entityId, expense]
    );
    expect(net.rows[0].net).toBe('24000.00');
  }, 120_000);
});

describe('the last month soft-closed under an answer that takes no entry', () => {
  it('the refusal names the reopening, without the force a hard close asks for', async () => {
    const b = await books('MX');
    await resolvePolicy({ tenantId: b.f.tenantId, entityId: b.f.entityId }, 'soft_close_posting', 'nothing', b.f.userId);
    await softClosePeriod(b.periods.get(12)!, b.f.entityId, b.f.userId);
    for (const [, run, command] of RUNS) {
      const error = await refusal(run(b.f.entityId, b.periods.get(13)!, b.f.userId));
      expect(error.message).toContain('first reopen it (mnemosine period reopen "December 2025" --reason ...)');
      expect(error.message).toContain(`mnemosine ${command} --period "December 2025"`);
      expect(textIn(error.messageKey!, 'es')).toContain('antes reábrelo (mnemosine period reopen "December 2025" --reason ...)');
    }
  }, 120_000);
});

describe('an adjustment period with no month of its year', () => {
  it('the refusal asks for a month of the year and names none', async () => {
    const f = await crearInquilino('MNE-001-1433 lone', { pais: 'MX' });
    enterTenant(f.tenantId);
    const lone = await query<{ id: string }>(
      `WITH y AS (
         INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
         VALUES (gen_random_uuid(), $1, 2019, '2019-01-01', '2019-12-31', true, 'open') RETURNING id)
       INSERT INTO fiscal_periods (id, entity_id, fiscal_year_id, period_number, period_name, period_type, start_date, end_date, status)
       SELECT gen_random_uuid(), $1, y.id, 13, 'Year-end adjustments 2019', 'adjustment', '2019-12-31', '2019-12-31', 'open' FROM y
       RETURNING id`,
      [f.entityId]
    );
    for (const [, run] of RUNS) {
      const error = await refusal(run(f.entityId, lone.rows[0].id, f.userId));
      expect(error.messageKey).toMatchObject({ key: NOT_A_MONTH, params: { month: '', state: 'none' } });
      expect(error.message).toMatch(/Nothing was posted\. Name a month of the fiscal year\.$/);
      expect(textIn(error.messageKey!, 'es')).not.toContain('{');
    }
  }, 120_000);
});
