import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { registerDeferredRevenueCommand } from '../../src/cli/deferred-revenue-command.js';
import { registerDepreciationCommand } from '../../src/cli/depreciation-command.js';
import { registerEntryCommand } from '../../src/cli/entry-command.js';
import { registerPrepaidCommand } from '../../src/cli/prepaid-command.js';
import { closeOverEarlierOpenPeriods, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { runMonthlyAmortization, runMonthlyDeferredRevenue } from '../../src/services/accruals/amortization-run.js';
import { anticiposActivos, deferredRevenueBacking } from '../../src/services/accruals/prepaid-service.js';
import { cancelSchedule } from '../../src/services/accruals/schedule-cancellation.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import { createFiscalYear, reopenClosedPeriod, restorePeriodStatus } from '../../src/services/accounting/fiscal-calendar-service.js';
import { listJournalEntries } from '../../src/services/accounting/journal-entry-service.js';
import { getPeriodCloseStatus, hardClosePeriod, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry, reverseWithinTransaction } from '../../src/services/accounting/posting.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { restoreDisposedAsset } from '../../src/services/assets/asset-restore.js';
import { retireAsset, undoAssetRetirement } from '../../src/services/assets/asset-retire.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { planDeDepreciacion } from '../../src/services/assets/depreciation-plan.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { textIn, type AppError } from '../../src/utils/errors.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import { JournalEntryType, type JournalEntry } from '../../src/types/index.js';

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
const MONTH_CLOSED = 'error.VALIDATION_ERROR.run_month_closed';
const BOXES = ['depreciation-posted', 'prepaid-amortized', 'deferred-revenue-recognized'] as const;
const YEAR_END = 'Year-end adjustments 2025';

interface Books {
  f: Fixture;
  periods: Map<number, string>;
  schedule: (kind: string, total: number, from: string, to: string, balance: string, result: string, name?: string) => Promise<unknown>;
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
  const schedule = (kind: string, total: number, from: string, to: string, balance: string, result: string, name = 'MNE-001-1433') => query(
    `INSERT INTO prepaid_expenses
       (entity_id, kind, description, total_amount, coverage_start_date, coverage_end_date,
        prepaid_account_id, expense_account_id, amortization_convention, origin, created_by)
     VALUES ($1, $2, $9, $8, $3, $4, $5, $6, 'meses_completos', 'manual', $7)`,
    [f.entityId, kind, from, to, balance, result, f.userId, total, name]
  );
  await schedule('prepaid_expense', 12000, seventh, nextHalf, f.roles.gasto_anticipado, f.cuentas['6120']);
  await schedule('deferred_revenue', 24000, start, nextEnd, f.roles.ingreso_cobrado_por_anticipado, f.roles.ingreso);
  return { f, periods: new Map(rows.rows.map((p) => [p.period_number, p.id])), schedule };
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

interface Said {
  out: string;
  err: string;
  codes: number[];
  refused: string[];
}

/** A command as a person types it, over the entity of `b`. `confirm` answers its question; without it nobody does. */
async function cli(b: Books, command: readonly string[], confirm?: (question: string) => Promise<boolean>): Promise<Said> {
  const plain = (s: string): string => s;
  const said: Said = { out: '', err: '', codes: [], refused: [] };
  const deps = {
    palette: { dim: plain, bold: plain, cyan: plain, red: plain, green: plain, yellow: plain },
    shutdown: (code: number) => { said.codes.push(code); },
    reportError: (e: unknown) => { said.refused.push((e as AppError).messageKey?.key ?? (e as Error).message); },
    confirm,
  };
  const program = new Command('mnemosine').exitOverride();
  registerDepreciationCommand(program, deps as never);
  registerPrepaidCommand(program, deps as never);
  registerDeferredRevenueCommand(program, deps);
  registerEntryCommand(program, deps as never);
  const { rows } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [b.f.userId]);
  const posts = ['depreciation post', 'prepaid run', 'deferred-revenue run'].includes(command.slice(0, 2).join(' '));
  const spies = [
    vi.spyOn(process.stdout, 'write').mockImplementation((x) => { said.out += String(x); return true; }),
    vi.spyOn(console, 'log').mockImplementation((...x: unknown[]) => { said.out += `${x.join(' ')}\n`; }),
    vi.spyOn(process.stderr, 'write').mockImplementation((x) => { said.err += String(x); return true; }),
  ];
  try {
    await program.parseAsync(
      [...command, '-t', b.f.tenantId, '-e', b.f.entityId, ...(posts ? ['-u', rows[0].email] : [])], { from: 'user' }
    );
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return said;
}

/** The entries and the schedule rows, of any book, posted or not, that the last month and period 13 hold: [month, period 13]. */
async function heldByTheYearEnd({ f, periods }: Books): Promise<{ entries: number[]; rows: number[] }> {
  const count = async (sql: string, period: number): Promise<number> =>
    Number((await query<{ n: string }>(sql, [periods.get(period), f.entityId])).rows[0].n);
  const entries = `SELECT COUNT(*) AS n FROM journal_entries WHERE fiscal_period_id = $1 AND entity_id = $2`;
  const rows = `SELECT (SELECT COUNT(*) FROM depreciation_schedules ds JOIN fixed_assets fa ON fa.id = ds.asset_id
                         WHERE ds.fiscal_period_id = $1 AND fa.entity_id = $2)
                     + (SELECT COUNT(*) FROM prepaid_amortization_schedules WHERE fiscal_period_id = $1 AND entity_id = $2) AS n`;
  return {
    entries: [await count(entries, 12), await count(entries, 13)],
    rows: [await count(rows, 12), await count(rows, 13)],
  };
}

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
    const said = await cli(b, [...command, '--period', YEAR_END]);
    expect(said.refused).toEqual([NOT_A_MONTH]);
    expect(said.codes).toEqual([4]);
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

describe('the last month closed with its instalments owed, and period 13 open on the same day', () => {
  const POSTING = [['depreciation', 'post'], ['prepaid', 'run'], ['deferred-revenue', 'run']] as const;
  const NOTHING = { entries: [0, 0], rows: [0, 0] };
  let b: Books;
  const stateOfDecember = (state: string) =>
    query('UPDATE fiscal_periods SET status = $2 WHERE id = $1', [b.periods.get(12), state]);
  beforeAll(async () => {
    b = await books('MX');
    for (let month = 1; month <= 11; month++) await runMonth(b, month);
  }, 240_000);

  describe.each(['hard_close', 'locked'])('December in %s', (state) => {
    beforeAll(async () => {
      enterTenant(b.f.tenantId);
      await stateOfDecember(state);
    });

    it.each(RUNS)('the %s run of December posts nothing, in December or in period 13, and says why', async (_name, run) => {
      enterTenant(b.f.tenantId);
      const result = await run(b.f.entityId, b.periods.get(12)!, b.f.userId);
      expect(result.processed).toBe(0);
      expect(result.errors.map((e) => textIn(e, 'en'))).toEqual([expect.stringContaining('December 2025 is ')]);
      expect(textIn(result.errors[0], 'en')).toContain(state === 'locked' ? 'is not reopened' : 'mnemosine period reopen "December 2025" --force');
      expect(textIn(result.errors[0], 'es')).toContain('no recibe pólizas');
      expect(await heldByTheYearEnd(b)).toEqual(NOTHING);
    });

    it.each([['depreciation', 'run'], ...POSTING.map((c) => [...c, '--dry-run'])])('`%s %s` says the same before it posts', async (...command) => {
      const said = await cli(b, [...command, '--period', 'December 2025']);
      expect([said.refused, said.codes]).toEqual([[MONTH_CLOSED], [4]]);
      expect(await heldByTheYearEnd(b)).toEqual(NOTHING);
    });
  });

  it.each(POSTING)('`%s %s` previewed with December open and confirmed after its close posts nothing', async (...command) => {
    enterTenant(b.f.tenantId);
    await stateOfDecember('open');
    const said = await cli(b, [...command, '--period', 'December 2025'], async () => {
      await stateOfDecember('hard_close');
      return true;
    });
    expect([said.refused, said.codes]).toEqual([[], [4]]);
    expect(said.err).toContain('mnemosine period reopen "December 2025" --force');
    expect(await heldByTheYearEnd(b)).toEqual(NOTHING);
  });

  it('a closed month that owes nothing is not refused', async () => {
    enterTenant(b.f.tenantId);
    const november = (state: string) => query('UPDATE fiscal_periods SET status = $2 WHERE id = $1', [b.periods.get(11), state]);
    await november('hard_close');
    for (const [, run] of RUNS) {
      expect(await run(b.f.entityId, b.periods.get(11)!, b.f.userId)).toMatchObject({ processed: 0, errors: [] });
    }
    for (const command of POSTING) {
      const said = await cli(b, [...command, '--period', 'November 2025', '--dry-run']);
      expect([said.refused, said.codes]).toEqual([[], [0]]);
    }
    await november('open');
  });

  it('reopened, each run leaves its entry and its row in December', async () => {
    enterTenant(b.f.tenantId);
    await stateOfDecember('open');
    for (const command of POSTING) {
      const said = await cli(b, [...command, '--period', 'December 2025', '--yes']);
      expect([said.refused, said.codes]).toEqual([[], [0]]);
    }
    // One entry per run; the machine has a second row, of the book that is not posted.
    expect(await heldByTheYearEnd(b)).toEqual({ entries: [3, 0], rows: [4, 0] });
    expect(await yearResult(b)).toMatchObject({ depreciation: '24000.00', insurance: '6000.00', revenue: '12000.00' });
  });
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

describe('the last instalment of a schedule, booked in period 13 by the earlier version and then reversed', () => {
  let b: Books;
  const policies = () => query('SELECT * FROM prepaid_expenses WHERE entity_id = $1 ORDER BY id', [b.f.entityId]);
  /** Reverses December's live entries of these schedules, each by its kind and its name. */
  const reverseDecember = async (...names: string[]): Promise<void> => {
    enterTenant(b.f.tenantId);
    const live = await query<{ id: string }>(
      `SELECT je.id FROM prepaid_amortization_schedules s JOIN prepaid_expenses pe ON pe.id = s.prepaid_expense_id
         JOIN journal_entries je ON je.id = s.journal_entry_id
        WHERE pe.entity_id = $1 AND pe.kind || ' ' || pe.description = ANY($2) AND s.amortization_date = '2025-12-31' AND je.reversed_by_entry_id IS NULL`,
      [b.f.entityId, names]
    );
    expect(live.rows).toHaveLength(names.length);
    for (const { id } of live.rows) await reverseJournalEntry(id, b.f.userId, { reason: 'x', reversalDate: '2025-12-31' });
  };
  const stateOf = async (name: string) =>
    (await query<{ status: string }>('SELECT status FROM prepaid_expenses WHERE entity_id = $1 AND description = $2', [b.f.entityId, name])).rows[0].status;

  beforeAll(async () => {
    b = await books('MX');
    const { f } = b;
    // 6,000.00 over the last six months, 1,000.00 each; the contract, 12,000.00 over the year.
    await b.schedule('prepaid_expense', 6000, '2025-07-01', '2025-12-31', f.roles.gasto_anticipado, f.cuentas['6120'], 'Half-year policy');
    await b.schedule('deferred_revenue', 12000, '2025-01-01', '2025-12-31', f.roles.ingreso_cobrado_por_anticipado, f.roles.ingreso, 'One-year contract');
    for (let month = 1; month <= 11; month++) await runMonth(b, month);
    await runPeriod13AsBefore(b);
    await reopenClosedPeriod(b.f.entityId, b.periods.get(12)!, b.f.userId, 'A late entry of December');
  }, 240_000);
  afterAll(async () => {
    enterTenant(b.f.tenantId);
    await restorePeriodStatus(b.f.entityId, b.periods.get(12)!, 'hard_close', b.f.userId, 'The cases of December are over');
  });

  it('alone: the rehearsal shows it and writes nothing, and the run posts it in December', async () => {
    await reverseDecember('prepaid_expense Half-year policy');
    expect(await stateOf('Half-year policy')).toBe('fully_amortized');
    const before = [(await policies()).rows, await heldByTheYearEnd(b)];
    const rehearsal = await cli(b, ['prepaid', 'run', '--period', 'December 2025', '--dry-run']);
    expect(rehearsal.codes).toEqual([0]);
    expect(rehearsal.out).toContain('Half-year policy');
    expect(rehearsal.err).toContain('1000.0000');
    const card = await cli(b, ['prepaid', 'show', 'Half-year policy']);
    expect([card.refused, card.codes]).toEqual([[], [0]]);
    expect(card.err).toContain('5000.00');
    expect([(await policies()).rows, await heldByTheYearEnd(b)]).toEqual(before);

    const said = await cli(b, ['prepaid', 'run', '--period', 'December 2025', '--yes']);
    expect([said.refused, said.codes]).toEqual([[], [0]]);
    expect(await stateOf('Half-year policy')).toBe('fully_amortized');
    const after = await heldByTheYearEnd(b);
    expect(after.rows).toEqual([(before[1] as typeof after).rows[0] + 1, (before[1] as typeof after).rows[1]]);
  });

  it('beside another schedule that owes: the two are shown, confirmed and posted', async () => {
    await reverseDecember('prepaid_expense Half-year policy', 'prepaid_expense MNE-001-1433');
    const questions: string[] = [];
    const said = await cli(b, ['prepaid', 'run', '--period', 'December 2025'], async (question) => {
      questions.push(question);
      return true;
    });
    expect(said.codes).toEqual([0]);
    expect(said.out).toContain('Half-year policy');
    expect(questions).toEqual([expect.stringContaining('2000.00')]);
    // What was confirmed is what was posted: the run reports no difference.
    expect(said.err).not.toContain('⚠');
    expect(said.err).toContain('2000.0000');
  });

  it('a deferred revenue too: rehearsed, then recognized', async () => {
    await reverseDecember('deferred_revenue One-year contract');
    const before = [(await policies()).rows, await heldByTheYearEnd(b)];
    const rehearsal = await cli(b, ['deferred-revenue', 'run', '--period', 'December 2025', '--dry-run']);
    expect(rehearsal.out).toContain('One-year contract');
    expect([(await policies()).rows, await heldByTheYearEnd(b)]).toEqual(before);
    const said = await cli(b, ['deferred-revenue', 'run', '--period', 'December 2025', '--yes']);
    expect([said.refused, said.codes]).toEqual([[], [0]]);
    expect(said.err).toContain('1000.0000');
  });
});

/** December booked again in period 13, as the earlier version did: it did not see December's row from there. */
async function bookSecondDecember(b: Books) {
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
  return second;
}

/** What December and period 13 leave in the expense of the machine: charges less their mirrors. */
async function netDepreciation(b: Books): Promise<string> {
  const net = await query<{ net: string }>(
    `SELECT SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::numeric(20,2)::text AS net
       FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id
      WHERE je.entity_id = $1 AND je.status = 'posted'
        AND l.account_id = (SELECT depreciation_expense_account_id FROM fixed_assets WHERE entity_id = $1)`, [b.f.entityId]
  );
  return net.rows[0].net;
}

interface Shown { entry_number: string; entry_date: string; description: string; status: string; source_id: string; total_debits: string; reversed_by: string }

/** What the manual searches for: the run and the period, as every description of the engine begins. */
const beginningOf = (run: string, period: string): string => `${run} ${period} -`;

/** The commands of the manual, as written there: a list by that beginning, then the detail of each entry. */
async function entriesOf(b: Books, source: string, text: string): Promise<Shown[]> {
  const list = await cli(b, ['entry', 'list', text, '--source', source, '--all', '--json']);
  const shown: Shown[] = [];
  for (const listed of (JSON.parse(list.out) as { rows: Shown[] }).rows) {
    expect(listed).toMatchObject({ status: 'posted' });
    expect(listed).not.toHaveProperty('reversed_by');
    const detail = await cli(b, ['entry', 'show', listed.entry_number, '--no-lines', '--json']);
    shown.push((JSON.parse(detail.out) as { rows: Shown[] }).rows[0]);
  }
  return shown;
}
async function bothEntries(b: Books): Promise<Shown[]> {
  const shown: Shown[] = [];
  for (const period of [YEAR_END, 'December 2025']) {
    const found = await entriesOf(b, 'depreciation', beginningOf('Monthly depreciation', period));
    expect(found).toHaveLength(1);
    shown.push(found[0]);
  }
  return shown;
}

/** The checks of the manual before anything is reversed: `a` of the first list, `c` of the second. */
const isTwice = (a: Shown, c: Shown, run = 'Monthly depreciation'): boolean =>
  a.entry_number !== c.entry_number && a.entry_date === '2025-12-31' && c.entry_date === '2025-12-31' &&
  a.description.startsWith(beginningOf(run, YEAR_END)) && c.description.startsWith(beginningOf(run, 'December 2025')) &&
  a.source_id !== '' && a.source_id === c.source_id && a.total_debits === c.total_debits && a.reversed_by === '' && c.reversed_by === '';

describe('the last month booked twice by the earlier version, corrected as the month-end manual says', () => {
  it('the entries of period 13 are found by their text, and their reversal leaves the month once', async () => {
    const b = await books('MX');
    for (let month = 1; month <= 12; month++) await runMonth(b, month);
    const once = await yearResult(b);
    expect(once).toMatchObject({ depreciation: '24000.00', insurance: '6000.00', revenue: '12000.00' });
    const second = await bookSecondDecember(b);
    expect(await yearResult(b)).toMatchObject({ depreciation: '26000.00' });
    const found = await listJournalEntries(b.f.entityId, { search: YEAR_END, sourceType: 'depreciation' });
    expect(found.rows.map((r) => [r.id, r.fiscal_period_id])).toEqual([[second.id, b.periods.get(13)]]);
    const [ofPeriod13, ofDecember] = await bothEntries(b);
    expect(ofPeriod13.source_id).toBe(second.source_id);
    expect(isTwice(ofPeriod13, ofDecember)).toBe(true);
    const mirror = await reverseJournalEntry(second.id, b.f.userId, { reason: 'December twice', reversalDate: new Date('2025-12-31T00:00:00') });
    expect(mirror.fiscal_period_id).toBe(b.periods.get(13));
    for (const number of [12, 13]) expect((await boxes(b, number)).found[0]).toMatchObject({ is_complete: true });
    expect(await netDepreciation(b)).toBe('24000.00');
  }, 120_000);
});

describe('a schedule whose name says December, run in November and, once, in period 13', () => {
  it('the search of the manual does not take November for December, and nothing is reversed', async () => {
    const b = await books('MX');
    const { f } = b;
    const run = 'Prepaid amortization';
    // 2,000.00 over November and December, 1,000.00 each; the second name even carries the whole text of the search.
    const names = ['Coverage through December 2025', `${run} December 2025 - fleet`];
    for (const name of names) await b.schedule('prepaid_expense', 2000, '2025-11-01', '2025-12-31', f.roles.gasto_anticipado, f.cuentas['6120'], name);
    for (let month = 1; month <= 11; month++) await runMonth(b, month);
    await runPeriod13AsBefore(b);
    enterTenant(f.tenantId);
    // The two words alone bring November's entries of both.
    const loose = (await entriesOf(b, 'prepaid_amortization', 'December 2025')).filter((e) => e.entry_date === '2025-11-30');
    expect(loose.map((e) => e.description).sort()).toEqual(names.map((n) => `${run} November 2025 - ${n}`).sort());

    const ofPeriod13 = await entriesOf(b, 'prepaid_amortization', beginningOf(run, YEAR_END));
    const ofDecember = await entriesOf(b, 'prepaid_amortization', beginningOf(run, 'December 2025'));
    expect(ofPeriod13).toHaveLength(3);
    // The name with the whole text still brings its two entries; the date, the number and the beginning tell them apart.
    expect(ofDecember.map((e) => e.entry_date).sort()).toEqual(['2025-11-30', '2025-12-31']);
    for (const a of ofPeriod13) for (const c of ofDecember) expect(isTwice(a, c, run)).toBe(false);
  }, 240_000);
});

describe('the last month in both lists of the manual, with December already reversed', () => {
  it('the detail shows the mirror the lists do not, and the entry of period 13 is the only charge left', async () => {
    const b = await books('MX');
    for (let month = 1; month <= 12; month++) await runMonth(b, month);
    const december = await listJournalEntries(b.f.entityId, { search: 'December 2025', sourceType: 'depreciation' });
    const mirror = await reverseJournalEntry(december.rows[0].id, b.f.userId, { reason: 'x', reversalDate: '2025-12-31' });
    await bookSecondDecember(b);
    const [ofPeriod13, ofDecember] = await bothEntries(b);
    // The same asset and the same amount, both posted: only `reversed_by` tells them apart.
    expect([ofDecember.source_id, ofDecember.total_debits]).toEqual([ofPeriod13.source_id, ofPeriod13.total_debits]);
    expect([ofPeriod13.reversed_by, ofDecember.reversed_by]).toEqual(['', mirror.entry_number]);
    expect(isTwice(ofPeriod13, ofDecember)).toBe(false);
    // The year is already right: reversing the entry of period 13 would leave eleven months.
    expect(await netDepreciation(b)).toBe('24000.00');
  }, 120_000);
});

describe('December run again once its entry of period 13 was reversed', () => {
  it('the book that is not posted keeps one instalment of the month, also when the run is repeated', async () => {
    const b = await books('MX');
    for (let month = 1; month <= 11; month++) await runMonth(b, month);
    await runPeriod13AsBefore(b);
    const rows = async () => (await query<{ period: number; is_posted: boolean; stands: boolean }>(
      `SELECT fp.period_number AS period, ds.is_posted, ds.is_posted AND je.reversed_by_entry_id IS NULL AS stands
         FROM depreciation_schedules ds JOIN fixed_assets fa ON fa.id = ds.asset_id
         JOIN fiscal_periods fp ON fp.id = ds.fiscal_period_id LEFT JOIN journal_entries je ON je.id = ds.journal_entry_id
        WHERE fa.entity_id = $1 AND fp.period_number >= 12 ORDER BY fp.period_number, ds.is_posted`, [b.f.entityId]
    )).rows.map((r) => [r.period, r.is_posted ? 'posted' : 'other book', r.stands]);
    expect(await rows()).toEqual([[13, 'other book', false], [13, 'posted', true]]);
    await reopenClosedPeriod(b.f.entityId, b.periods.get(12)!, b.f.userId, 'December goes to its month');
    enterTenant(b.f.tenantId);
    const [held] = (await listJournalEntries(b.f.entityId, { search: YEAR_END, sourceType: 'depreciation' })).rows;
    const entries = async () => (await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM journal_entries WHERE entity_id = $1 AND source_id = $2', [b.f.entityId, held.source_id])).rows[0].n;
    await reverseJournalEntry(held.id, b.f.userId, { reason: 'It belongs to December', reversalDate: '2025-12-31' });
    const before = Number(await entries());
    for (let again = 0; again < 2; again++) {
      expect((await runMonthlyDepreciation(b.f.entityId, b.periods.get(12)!, b.f.userId)).errors).toEqual([]);
      // The reversed charge of period 13 stays as history; the unposted row is December's alone.
      expect(await rows()).toEqual([[12, 'other book', false], [12, 'posted', true], [13, 'posted', false]]);
    }
    expect(Number(await entries())).toBe(before + 1);
    expect(await netDepreciation(b)).toBe('24000.00');
    await restorePeriodStatus(b.f.entityId, b.periods.get(12)!, 'hard_close', b.f.userId, 'The case is over');
  }, 240_000);

  it('held by both periods, the month still has one instalment of the book that is not posted', async () => {
    const b = await books('MX');
    for (let month = 1; month <= 12; month++) await runMonth(b, month);
    await bookSecondDecember(b);
    await runMonthlyDepreciation(b.f.entityId, b.periods.get(12)!, b.f.userId);
    const { rows } = await query<{ period: number }>(
      `SELECT fp.period_number AS period FROM depreciation_schedules ds JOIN fixed_assets fa ON fa.id = ds.asset_id
         JOIN fiscal_periods fp ON fp.id = ds.fiscal_period_id WHERE fa.entity_id = $1 AND NOT ds.is_posted AND fp.period_number >= 12`, [b.f.entityId]
    );
    expect(rows).toEqual([{ period: 12 }]);
  }, 120_000);
});

describe('a deferred revenue whose credit is of the last day of the year', () => {
  // The contract keeps 13,000.00 before December's instalment and 12,000.00 after it, in both columns. The service of
  // 1,000.00 is worked out by hand: [ledger, scheduled] at December and at period 13, where everything is in.
  it.each([
    ['December', 12, 'December', 12, ['12000.0000', '12000.0000']],
    ['December', 12, 'period 13', 13, ['14000.0000', '14000.0000']],
    // The recognition comes before its credit: December's ledger holds 1,000.00 of debit that no schedule backs.
    ['period 13', 13, 'December', 12, ['11000.0000', '12000.0000']],
    ['period 13', 13, 'period 13', 13, ['13000.0000', '13000.0000']],
  ] as const)('credited in %s (%i) and recognized whole in %s (%i): what each cut says', async (_c, credited, _r, recognized, december) => {
    const b = await books('MX');
    const { f } = b;
    enterTenant(f.tenantId);
    const [balance, result] = [f.roles.ingreso_cobrado_por_anticipado, f.roles.ingreso];
    for (let month = 1; month <= 11; month++) await runMonth(b, month);
    const origin = await createJournalEntry(f.entityId, '2025-12-31', JournalEntryType.STANDARD, 'Year-end service', [
      { account_id: f.roles.banco, debit_amount: '1000.0000', credit_amount: null, description: 'x' },
      { account_id: balance, debit_amount: null, credit_amount: '1000.0000', description: 'x' },
    ], f.userId, { autoPost: true, fiscalPeriodId: b.periods.get(credited)! });
    await b.schedule('deferred_revenue', 1000, '2025-12-01', '2025-12-31', balance, result, 'Year-end service');
    await query(`UPDATE prepaid_expenses SET source_journal_entry_id = $2 WHERE entity_id = $1 AND description = 'Year-end service'`, [f.entityId, origin.id]);
    if (recognized === 12) await runMonth(b, 12);
    else await runPeriod13AsBefore(b);
    enterTenant(f.tenantId);
    for (const [number, [ledger, scheduled]] of [[12, december], [13, ['12000.0000', '12000.0000']]] as const) {
      const backing = await deferredRevenueBacking(f.entityId, { id: b.periods.get(number)!, end: '2025-12-31' });
      expect(backing, `cut at ${number}`).toEqual([{ accountId: balance, ledger, scheduled }]);
      const ties = ledger === scheduled;
      const { status, found } = await boxes(b, number);
      expect(found[2], `box of ${number}`).toMatchObject({ is_complete: ties, ...(ties ? {} : { severity: 'warning' }) });
      expect(status.warnings.filter((w) => w.includes('(-1000.0000 apart)'))).toHaveLength(ties ? 0 : 1);
      const explained = await explainCloseCheck(f.entityId, b.periods.get(number)!, 'deferred-revenue-recognized');
      expect(explained.renglones).toEqual(ties ? [] : [{ account_id: balance, ledger, scheduled }]);
    }
  }, 240_000);
});

/** The mirror of an entry, booked in the period asked for: the last day of the year is of both. */
const mirrorIn = (b: Books, id: string, period: number): Promise<string> => withTransaction(async (client) => {
  const { rows: [entry] } = await client.query<JournalEntry>('SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE', [id]);
  return (await reverseWithinTransaction(client, entry, b.f.userId, 'x', '2025-12-31', b.periods.get(period)!)).id;
});

describe('a deferred revenue whose recognition or credit was reversed, at each cut', () => {
  // Services of 1,000.00, each in a liability of its own: [ledger, scheduled] at December and at period 13, by hand.
  // `mirrors` are the periods of the reversal, of the reversal of that one, and so on.
  const of = (ledger: number, scheduled: number): string[] => [ledger.toFixed(4), scheduled.toFixed(4)];
  const RECOGNITIONS = [
    { mirrors: [], december: of(0, 0), thirteen: of(0, 0) },
    { mirrors: [12], december: of(1000, 1000), thirteen: of(1000, 1000) },
    { mirrors: [13], december: of(0, 0), thirteen: of(1000, 1000) },
    { mirrors: [12, 12], december: of(0, 0), thirteen: of(0, 0) },
    { mirrors: [12, 13], december: of(1000, 1000), thirteen: of(0, 0) },
    { mirrors: [13, 13], december: of(0, 0), thirteen: of(0, 0) },
    // December holds the recognition twice, and its schedule explains it once.
    { mirrors: [13, 12], december: of(-1000, 0), thirteen: of(0, 0) },
    { mirrors: [13, 13, 13], december: of(0, 0), thirteen: of(1000, 1000) },
    { mirrors: [12, 13, 12], december: of(2000, 1000), thirteen: of(1000, 1000) },
  ];
  // The service is of January: nothing of it is recognized, and the schedule asks for its whole credit.
  const CREDITS = [
    { credit: 12, mirrors: [], december: of(1000, 1000), thirteen: of(1000, 1000) },
    // A schedule whose credit is gone for good has to be cancelled, and both cuts say it.
    { credit: 12, mirrors: [12], december: of(0, 1000), thirteen: of(0, 1000) },
    { credit: 12, mirrors: [13], december: of(1000, 1000), thirteen: of(0, 1000) },
    { credit: 12, mirrors: [12, 13], december: of(0, 0), thirteen: of(1000, 1000) },
    { credit: 12, mirrors: [13, 13], december: of(1000, 1000), thirteen: of(1000, 1000) },
    { credit: 13, mirrors: [], december: of(0, 0), thirteen: of(1000, 1000) },
    { credit: 13, mirrors: [13], december: of(0, 0), thirteen: of(0, 1000) },
    { credit: 13, mirrors: [13, 12], december: of(1000, 1000), thirteen: of(1000, 1000) },
  ];

  it.each([
    ['recognized in December', RECOGNITIONS.map((c) => ({ credit: 12, ...c })), '2025-12-01', '2025-12-31'],
    ['whose service is of January', CREDITS, '2026-01-01', '2026-01-31'],
  ] as const)('%s: its schedule is read at the cut of the ledger, and the box names what does not tie', async (which, cases, from, to) => {
    const b = await books('MX');
    const { f } = b;
    enterTenant(f.tenantId);
    for (let month = 1; month <= 11; month++) await runMonth(b, month);
    const kinds = (await query<{ id: string }>(
      `SELECT id FROM accounts WHERE entity_id = $1 AND code LIKE '2%' AND id <> $2
          AND NOT EXISTS (SELECT 1 FROM accounts c WHERE c.parent_id = accounts.id) ORDER BY code COLLATE "C"`,
      [f.entityId, f.roles.ingreso_cobrado_por_anticipado]
    )).rows.map((r) => r.id);
    expect(kinds.length).toBeGreaterThanOrEqual(cases.length);
    const chains: string[] = [];
    for (const [i, c] of cases.entries()) {
      const credit = await createJournalEntry(f.entityId, '2025-12-31', JournalEntryType.STANDARD, `Service ${i}`, [
        { account_id: f.roles.banco, debit_amount: '1000.0000', credit_amount: null, description: 'x' },
        { account_id: kinds[i], debit_amount: null, credit_amount: '1000.0000', description: 'x' },
      ], f.userId, { autoPost: true, fiscalPeriodId: b.periods.get(c.credit)! });
      await b.schedule('deferred_revenue', 1000, from, to, kinds[i], f.roles.ingreso, `Service ${i}`);
      await query('UPDATE prepaid_expenses SET source_journal_entry_id = $3 WHERE entity_id = $1 AND description = $2', [f.entityId, `Service ${i}`, credit.id]);
      chains.push(credit.id);
    }
    await runMonth(b, 12);
    enterTenant(f.tenantId);
    for (const [i, c] of cases.entries()) {
      let last = which === 'recognized in December'
        ? (await query<{ id: string }>(
            `SELECT s.journal_entry_id AS id FROM prepaid_amortization_schedules s JOIN prepaid_expenses pe ON pe.id = s.prepaid_expense_id
              WHERE pe.entity_id = $1 AND pe.description = $2`, [f.entityId, `Service ${i}`])).rows[0].id
        : chains[i];
      for (const period of c.mirrors) last = await mirrorIn(b, last, period);
    }
    for (const [number, cut] of [[12, 'december'], [13, 'thirteen']] as const) {
      const backing = await deferredRevenueBacking(f.entityId, { id: b.periods.get(number)!, end: '2025-12-31' });
      const said = cases.map((c, i) => {
        const { ledger, scheduled } = backing.find((x) => x.accountId === kinds[i])!;
        return { mirrors: c.mirrors, credit: c.credit, says: [ledger, scheduled] };
      });
      expect(said, `cut at ${number}`).toEqual(cases.map((c) => ({ mirrors: c.mirrors, credit: c.credit, says: c[cut] })));
      const apart = cases.flatMap((c, i) => (c[cut][0] === c[cut][1] ? [] : [kinds[i]]));
      const explained = await explainCloseCheck(f.entityId, b.periods.get(number)!, 'deferred-revenue-recognized');
      expect(explained.renglones.filter((r) => r.account_id).map((r) => r.account_id).sort()).toEqual([...apart].sort());
    }
  }, 240_000);
});

describe('a deferred revenue whose credit a later date put back, or any other history of its credit and its recognition', () => {
  // Where an act is booked: December, period 13 (the same day) or January 10. The first act is the entry, the rest its chain of reversals.
  type Place = 'D' | 'T' | 'J';
  const CUTS = { D: ['D'], T: ['D', 'T'], J: ['D', 'T', 'J'] } as const;
  type Cut = keyof typeof CUTS;
  const chains = (acts: number): string[] =>
    acts === 1 ? ['D', 'T'] : chains(acts - 1).flatMap((c) => (c.length === acts - 1 ? [c, `${c}D`, `${c}T`, `${c}J`] : [c]));
  const entries = (history: string): Array<{ at: Place; sign: number }> => [...history].map((at, i) => ({ at: at as Place, sign: i % 2 === 0 ? 1 : -1 }));
  const held = (history: string, cut: Cut): number =>
    entries(history).filter((e) => (CUTS[cut] as readonly string[]).includes(e.at)).reduce((sum, e) => sum + e.sign, 0);
  const of = (ledger: number, scheduled: number): string[] => [ledger.toFixed(4), scheduled.toFixed(4)];

  // [credit, recognition, at December, at period 13, at January], by hand. A service of 1,000.00.
  const BY_HAND = [
    // Reversed in December and put back on January 10. Recognized in December, its ledger holds 1,000.00 of DEBIT: the
    // recognition with no credit. It is a difference, and it is said, as when the recognition comes before its credit.
    ['DDJ', 'D', of(-1000, 0), of(-1000, 0), of(0, 0)],
    // Not recognized, December holds nothing and its schedule asks for nothing.
    ['DDJ', '', of(0, 0), of(0, 0), of(1000, 1000)],
    // Put back inside December, there is nothing to say.
    ['DDD', 'D', of(0, 0), of(0, 0), of(0, 0)],
    ['DDD', '', of(1000, 1000), of(1000, 1000), of(1000, 1000)],
    // Never put back, its schedule has to be cancelled, and every cut says it.
    ['DD', '', of(0, 1000), of(0, 1000), of(0, 1000)],
    ['DDJJ', '', of(0, 1000), of(0, 1000), of(0, 1000)],
  ] as const;

  it('each cut compares what its ledger holds with what its schedule still owes there, and only an unexplained balance is said', async () => {
    const b = await books('MX');
    const { f } = b;
    enterTenant(f.tenantId);
    // Every history of up to four acts of the credit, each with three of the recognition; the ones by hand first.
    const recognitions = ['', ...chains(4)];
    const cases: Array<readonly [string, string]> = [
      ...BY_HAND.map(([credit, recognition]) => [credit, recognition] as const),
      ...chains(4).flatMap((credit, i) => ['', 'D', recognitions[(i * 7 + 2) % recognitions.length]].map((r) => [credit, r] as const)),
    ];
    const book = { D: b.periods.get(12)!, T: b.periods.get(13)!, J: f.periodos[1] };
    // A liability for each one, so no history hides behind another.
    const accounts = (await query<{ id: string }>(
      `INSERT INTO accounts (code, name, account_type, fs_category, normal_balance, entity_id, created_by)
       SELECT '2999-' || lpad(n::text, 4, '0'), 'Service ' || n, 'liability', 'current_liabilities', 'credit', $1, $2 FROM generate_series(1, $3::int) n RETURNING id`,
      [f.entityId, f.userId, cases.length])).rows.map((r) => r.id);
    await withTransaction(async (client) => {
      const chain = async (history: string, debit: string, credit: string): Promise<string | null> => {
        let first: string | null = null;
        let last: string | null = null;
        for (const { at, sign } of entries(history)) {
          const [dr, cr] = sign === 1 ? [debit, credit] : [credit, debit];
          const entry = await createJournalEntry(f.entityId, at === 'J' ? '2026-01-10' : '2025-12-31', JournalEntryType.STANDARD, history, [
            { account_id: dr, debit_amount: '1000.0000', credit_amount: null, description: 'x' },
            { account_id: cr, debit_amount: null, credit_amount: '1000.0000', description: 'x' },
          ], f.userId, { autoPost: true, client, fiscalPeriodId: book[at], ...(last ? { isReversal: true, reversesEntryId: last } : {}) });
          if (last) await client.query('UPDATE journal_entries SET reversed_by_entry_id = $1 WHERE id = $2 AND entity_id = $3', [entry.id, last, f.entityId]);
          first ??= entry.id;
          last = entry.id;
        }
        return first;
      };
      for (const [i, [credit, recognition]] of cases.entries()) {
        const id = accounts[i];
        const origin = await chain(credit, f.roles.banco, id);
        const { rows: [{ id: schedule }] } = await client.query<{ id: string }>(
          `INSERT INTO prepaid_expenses (entity_id, kind, description, total_amount, coverage_start_date, coverage_end_date,
             prepaid_account_id, expense_account_id, amortization_convention, origin, created_by, source_journal_entry_id)
           VALUES ($1, 'deferred_revenue', $2, 1000, '2025-12-01', '2025-12-31', $3, $4, 'meses_completos', 'manual', $5, $6) RETURNING id`,
          [f.entityId, `Service ${i}`, id, f.roles.ingreso, f.userId, origin]);
        const recognized = await chain(recognition, id, f.roles.ingreso);
        if (recognized) {
          await client.query(
            `INSERT INTO prepaid_amortization_schedules (entity_id, prepaid_expense_id, fiscal_period_id, amortization_date, period_index, days_covered,
               amortization_amount, accumulated_amortization, remaining_balance, is_posted, journal_entry_id)
             VALUES ($1, $2, $3, '2025-12-31', 0, 31, 1000, 1000, 0, true, $4)`, [f.entityId, schedule, book[recognition[0] as Place], recognized]);
        }
      }
    });

    enterTenant(f.tenantId);
    for (const [cut, end] of [['D', '2025-12-31'], ['T', '2025-12-31'], ['J', '2026-01-31']] as const) {
      const backing = new Map((await deferredRevenueBacking(f.entityId, { id: book[cut], end })).map((x) => [x.accountId, [x.ledger, x.scheduled]]));
      for (const [i, row] of BY_HAND.entries()) expect(backing.get(accounts[i]), `${row[0]}/${row[1]} at ${cut}`).toEqual(row[cut === 'D' ? 2 : cut === 'T' ? 3 : 4]);
      for (const [i, [credit, recognition]] of cases.entries()) {
        const say = `credit ${credit}, recognition ${recognition || 'none'}, at ${cut}`;
        const [ledger, scheduled] = backing.get(accounts[i])!;
        const [c, r] = [held(credit, cut), held(recognition, cut)];
        expect(Number(ledger), say).toBe(1000 * (c - r));
        // The oracle: what a person says of those two figures, without the schedule. A credit that is there, or that is not
        // there yet, explains itself; so does one with its recognition. The recognition with no credit does not, nor a credit gone for good.
        const arrived = (CUTS[cut] as readonly string[]).includes(credit[0]);
        const goneForGood = arrived && c === 0 && credit.length % 2 === 0;
        if (c === 1 && (r === 0 || r === 1)) expect(scheduled, say).toBe(ledger);
        if (c === 0 && r === 0) expect(scheduled === ledger, say).toBe(!goneForGood);
        if (c === 0 && r === 1) expect(scheduled, say).not.toBe(ledger);
      }
    }
    const said = await explainCloseCheck(f.entityId, book.D, 'deferred-revenue-recognized', { limit: 10_000 });
    const apart = new Set(said.renglones.map((x) => x.account_id));
    expect(BY_HAND.map((_, i) => apart.has(accounts[i]))).toEqual([true, false, false, false, true, true]);
  }, 600_000);
});

describe('a deferred revenue cancelled while December is still open', () => {
  it('cancelled in January, December still holds its liability and its schedule; cancelled in December, neither', async () => {
    const b = await books('MX');
    const { f } = b;
    for (let month = 1; month <= 12; month++) await runMonth(b, month);
    enterTenant(f.tenantId);
    const other = f.roles.anticipo_clientes;
    expect(other).toBeTruthy();
    await createJournalEntry(f.entityId, '2025-12-31', JournalEntryType.STANDARD, 'Service of next year', [
      { account_id: f.roles.banco, debit_amount: '1000.0000', credit_amount: null, description: 'x' },
      { account_id: other, debit_amount: null, credit_amount: '1000.0000', description: 'x' },
    ], f.userId, { autoPost: true, fiscalPeriodId: b.periods.get(12)! });
    await b.schedule('deferred_revenue', 1000, '2026-01-01', '2026-01-31', other, f.roles.ingreso, 'Service of next year');
    const { rows: [{ email }] } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId]);
    const scope = {
      tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1433', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
    };
    for (const [description, day] of [['MNE-001-1433', '2026-01-10'], ['Service of next year', '2025-12-31']]) {
      const { rows: [s] } = await query<{ id: string }>(
        `SELECT id FROM prepaid_expenses WHERE entity_id = $1 AND kind = 'deferred_revenue' AND description = $2`, [f.entityId, description]
      );
      const { draft_id } = await cancelSchedule(f.entityId, 'deferred_revenue', s.id, day, 'The customer left', f.userId, { disposition: 'recognize' });
      await approveDraft(scope, draft_id, { userId: f.userId, email });
    }
    const contract = f.roles.ingreso_cobrado_por_anticipado;
    const at = async (id: string, end: string) =>
      (await deferredRevenueBacking(f.entityId, { id, end })).map((x) => [x.accountId, x.ledger, x.scheduled]);
    // The contract of 24,000.00 less its twelve months; both gone once January has the cancellation.
    for (const number of [12, 13]) {
      expect(await at(b.periods.get(number)!, '2025-12-31')).toEqual([[contract, '12000.0000', '12000.0000']]);
      expect((await boxes(b, number)).found[2]).toMatchObject({ is_complete: true });
    }
    expect(await at(f.periodos[1], '2026-01-31')).toEqual([[contract, '0.0000', '0.0000']]);
  }, 240_000);
});

describe('December booked in period 13 by the earlier version, reversed, and its reversals reversed in turn', () => {
  /** What the year took to result, net of every mirror, and what the machine's card carries. */
  const net = async ({ f }: Books) => (await query<Record<'depreciation' | 'insurance' | 'policy' | 'revenue' | 'card', string>>(
    `SELECT SUM(a) FILTER (WHERE id = (SELECT depreciation_expense_account_id FROM fixed_assets WHERE entity_id = $1))::numeric(20,2)::text AS depreciation,
            SUM(a) FILTER (WHERE id = $2)::numeric(20,2)::text AS insurance,
            COALESCE(SUM(a) FILTER (WHERE id = $3), 0)::numeric(20,2)::text AS policy,
            -SUM(a) FILTER (WHERE id = $4)::numeric(20,2) AS revenue,
            (SELECT accumulated_depreciation::numeric(20,2)::text FROM fixed_assets WHERE entity_id = $1) AS card
       FROM (SELECT l.account_id AS id, COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0) AS a
               FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id
              WHERE je.entity_id = $1 AND je.status = 'posted') x`,
    [f.entityId, f.cuentas['6120'], f.cuentas['6130'], f.roles.ingreso]
  )).rows[0];
  // By hand: twelve months of 2,000.00 and of 1,000.00, six of 1,000.00, and the policy of December, 1,000.00; and without December.
  const whole = { depreciation: '24000.00', insurance: '6000.00', policy: '1000.00', revenue: '12000.00', card: '24000.00' };
  const without = { depreciation: '22000.00', insurance: '5000.00', policy: '0.00', revenue: '11000.00', card: '22000.00' };

  const DECEMBER = { depreciation: 2000, insurance: 1000, policy: 1000, revenue: 1000 };
  /** Debits and credits apart, of each result account and of its balance-sheet side: [debit, credit]. */
  const gross = async ({ f }: Books) => {
    const { rows } = await query<{ id: string; debit: string; credit: string }>(
      `SELECT l.account_id AS id, COALESCE(SUM(l.debit_amount), 0)::numeric(20,2)::text AS debit, COALESCE(SUM(l.credit_amount), 0)::numeric(20,2)::text AS credit
         FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id
        WHERE je.entity_id = $1 AND je.status = 'posted' GROUP BY 1`, [f.entityId]);
    const { rows: [asset] } = await query<{ expense: string; accumulated: string }>(
      `SELECT depreciation_expense_account_id AS expense, accumulated_depreciation_account_id AS accumulated FROM fixed_assets WHERE entity_id = $1`, [f.entityId]);
    const of = (id: string) => { const r = rows.find((x) => x.id === id); return [Number(r?.debit ?? 0), Number(r?.credit ?? 0)]; };
    return {
      depreciation: of(asset.expense), accumulated: of(asset.accumulated), insurance: of(f.cuentas['6120']), policy: of(f.cuentas['6130']),
      prepaid: of(f.roles.gasto_anticipado), revenue: of(f.roles.ingreso), deferred: of(f.roles.ingreso_cobrado_por_anticipado),
    };
  };
  /** By hand: `on` times December was charged and `off` times it was taken back, over eleven months. */
  const grossAfter = (on: number, off: number) => {
    const { depreciation: d, insurance: i, policy: p, revenue: r } = DECEMBER;
    return {
      depreciation: [22000 + on * d, off * d], accumulated: [off * d, 22000 + on * d],
      insurance: [5000 + on * i, off * i], policy: [on * p, off * p], prepaid: [12000 + off * (i + p), 5000 + on * (i + p)],
      revenue: [off * r, 11000 + on * r], deferred: [11000 + on * r, 24000 + off * r],
    };
  };
  /** The schedules as `prepaid list` and `deferred-revenue list` read them: [run to date, left]. */
  const schedules = async ({ f }: Books) => Object.fromEntries(
    [...await anticiposActivos(f.entityId), ...await anticiposActivos(f.entityId, 'deferred_revenue')]
      .map((s) => [s.description === 'December policy' ? 'policy' : s.kind, [Number(s.amortized_to_date), Number(s.remaining_amount)]]));
  // A schedule run whole is no longer listed.
  const run = { prepaid_expense: [6000, 6000], deferred_revenue: [12000, 12000] };
  const owed = { policy: [0, 1000], prepaid_expense: [5000, 7000], deferred_revenue: [11000, 13000] };
  /** What the prepaid and the deferred accounts of the ledger hold at the cut of a period. */
  const heldAt = async ({ f, periods }: Books, number: number) => (await query<{ held: string }>(
    `SELECT SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::numeric(20,2)::text AS held
       FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND l.account_id = $2 AND ($3 OR je.fiscal_period_id <> $4)`,
    [f.entityId, f.roles.gasto_anticipado, number === 13, periods.get(13)]
  )).rows[0].held;

  it('with 0 and 2 reversals the month is there and nothing asks for it; with 1 and 3 it is owed, and the runs post it once', async () => {
    const b = await books('MX');
    const { f } = b;
    // One month and no more: posted in period 13, its card reads as exhausted.
    await b.schedule('prepaid_expense', 1000, '2025-12-01', '2025-12-31', f.roles.gasto_anticipado, f.cuentas['6130'], 'December policy');
    for (let month = 1; month <= 11; month++) await runMonth(b, month);
    await runPeriod13AsBefore(b);
    let last = (await query<{ id: string }>(
      `SELECT id FROM journal_entries WHERE entity_id = $1 AND fiscal_period_id = $2`, [f.entityId, b.periods.get(13)]
    )).rows.map((r) => r.id);
    expect(last).toHaveLength(4);
    for (const reversals of [0, 1, 2, 3]) {
      enterTenant(f.tenantId);
      if (reversals > 0) {
        const mirrors = [];
        for (const id of last) mirrors.push((await reverseJournalEntry(id, f.userId, { reason: 'x', reversalDate: '2025-12-31' })).id);
        last = mirrors;
      }
      const there = reversals % 2 === 0;
      const at = `after ${reversals} reversals`;
      expect(await net(b), at).toEqual(there ? whole : without);
      expect(await gross(b), at).toEqual(grossAfter(1 + Math.floor(reversals / 2), Math.ceil(reversals / 2)));
      expect(await schedules(b), at).toEqual(there ? run : owed);
      // 1160 took 12,000.00 and no credit of the policy's 1,000.00: December's cut never sees what period 13 holds.
      expect([await heldAt(b, 12), await heldAt(b, 13)], at).toEqual(['7000.00', there ? '5000.00' : '7000.00']);
      for (const number of [12, 13]) {
        const [liability] = await deferredRevenueBacking(f.entityId, { id: b.periods.get(number)!, end: '2025-12-31' });
        const left = number === 13 && there ? '12000.0000' : '13000.0000';
        expect([liability.ledger, liability.scheduled], `${at}, cut of ${number}`).toEqual([left, left]);
      }
      for (const number of [12, 13]) {
        expect((await boxes(b, number)).found.map((x) => x.is_complete), `${at}, checklist of ${number}`).toEqual([there, there, there]);
      }
      await reopenClosedPeriod(f.entityId, b.periods.get(12)!, f.userId, at);
      enterTenant(f.tenantId);
      const plan = await planDeDepreciacion(f.entityId, b.periods.get(12)!);
      expect([plan.renglones.length, plan.omitidos.map((o) => o.motivo)], at).toEqual(there ? [0, ['ya_corrido']] : [1, []]);
      const prepaid = await cli(b, ['prepaid', 'run', '--period', 'December 2025', '--dry-run']);
      expect([prepaid.codes, prepaid.out.includes('December policy')], at).toEqual([[0], !there]);
      const deferred = await cli(b, ['deferred-revenue', 'run', '--period', 'December 2025', '--dry-run']);
      expect([deferred.codes, /13,?000/.test(deferred.out)], at).toEqual([[0], !there]);
      expect((await cli(b, ['prepaid', 'list', '--as-of', '2025-12-31'])).out.includes('December policy'), at).toBe(!there);
      if (there || reversals === 3) {
        const held = await heldByTheYearEnd(b);
        await runMonth(b, 12);
        await runMonth(b, 12);
        expect(await net(b), `${at}, run`).toEqual(whole);
        if (there) expect(await heldByTheYearEnd(b), `${at}, run`).toEqual(held);
        else {
          expect(await gross(b), `${at}, run`).toEqual(grossAfter(3, 2));
          expect(await schedules(b), `${at}, run`).toEqual(run);
        }
      }
      await restorePeriodStatus(f.entityId, b.periods.get(12)!, 'hard_close', f.userId, 'The case is over');
    }
  }, 300_000);
});

describe('period 13 with every instalment run and a liability apart from its schedules', () => {
  it('the row of the liability names the month too, as the rows of the schedules do', async () => {
    const b = await books('MX');
    const { f } = b;
    for (let month = 1; month <= 12; month++) await runMonth(b, month);
    enterTenant(f.tenantId);
    const balance = f.roles.ingreso_cobrado_por_anticipado;
    // A credit of period 13 that no schedule recognizes.
    await createJournalEntry(f.entityId, '2025-12-31', JournalEntryType.STANDARD, 'Collected ahead', [
      { account_id: f.roles.banco, debit_amount: '500.0000', credit_amount: null, description: 'x' },
      { account_id: balance, debit_amount: null, credit_amount: '500.0000', description: 'x' },
    ], f.userId, { autoPost: true, fiscalPeriodId: b.periods.get(13)! });
    const explained = await explainCloseCheck(f.entityId, b.periods.get(13)!, 'deferred-revenue-recognized');
    expect([explained.total, explained.renglones]).toEqual([
      1, [{ month: 'December 2025', account_id: balance, ledger: '12500.0000', scheduled: '12000.0000' }],
    ]);
    expect((await explainCloseCheck(f.entityId, b.periods.get(12)!, 'deferred-revenue-recognized')).total).toBe(0);
  }, 120_000);
});

/** Another machine in the register of `b`, already on its books, of the class the press has. */
async function machine(b: Books, name: string, cost: string, more: { salvage_value?: string; useful_life_months: number; from?: string }) {
  const { from = '2025-12-01', ...rest } = more;
  const category = await query<{ id: string }>('SELECT category_id AS id FROM fixed_assets WHERE entity_id = $1 LIMIT 1', [b.f.entityId]);
  return crearActivo(b.f.entityId, {
    asset_name: name, category_id: category.rows[0].id, acquisition_date: from, acquisition_cost: cost, contabilizacion: 'ya_contabilizado', ...rest,
  }, b.f.userId);
}

/** What December and period 13 say of the depreciation: whether the box is complete, and the machines its explanation names. */
async function depreciationAsked(b: Books): Promise<Array<{ complete: boolean; named: unknown[] }>> {
  const said = [];
  for (const number of [12, 13]) {
    const { found } = await boxes(b, number);
    const explained = await explainCloseCheck(b.f.entityId, b.periods.get(number)!, 'depreciation-posted');
    expect(explained.total).toBe(explained.renglones.length);
    said.push({ complete: found[0].is_complete, named: explained.renglones.map((r) => r.asset_name) });
  }
  return said;
}
const asked = (...named: string[]) => [12, 13].map(() => ({ complete: named.length === 0, named }));

describe('a machine the run of December posts nothing for, under the answer that blocks', () => {
  // Straight line over 60 months: 0.20 to depreciate gives 0.00 in the first month and 0.60 gives 0.01.
  it.each([['119999.80', false], ['119999.40', true]] as const)('120,000.00 with a salvage value of %s: owed %s', async (salvage_value, owes) => {
    const b = await books('MX');
    for (let month = 1; month <= 12; month++) await runMonth(b, month);
    await resolvePolicy({ tenantId: b.f.tenantId, entityId: b.f.entityId }, 'depreciacion_faltante_al_cierre', 'bloquear', b.f.userId);
    await machine(b, 'Small one', '120000.0000', { salvage_value, useful_life_months: 60 });
    expect((await planDeDepreciacion(b.f.entityId, b.periods.get(12)!)).renglones.map((r) => r.depreciacion)).toEqual(owes ? ['0.0100'] : []);
    expect(await depreciationAsked(b)).toEqual(owes ? asked('Small one') : asked());
    expect(await runMonthlyDepreciation(b.f.entityId, b.periods.get(12)!, b.f.userId)).toMatchObject({ processed: owes ? 1 : 0, errors: [] });
    expect(await depreciationAsked(b)).toEqual(asked());
    await softClosePeriod(b.periods.get(12)!, b.f.entityId, b.f.userId);
    await hardClosePeriod(b.periods.get(12)!, b.f.entityId, b.f.userId);
    expect((await boxes(b, 13)).status.blocking_issues.join(' ')).not.toContain('depreciation');
  }, 240_000);

  it('nor for one whose life ended in November', async () => {
    const b = await books('MX');
    await machine(b, 'Eleven months', '1100.0000', { useful_life_months: 11, from: '2025-01-01' });
    for (let month = 1; month <= 11; month++) await runMonth(b, month);
    expect(await depreciationAsked(b)).toEqual(asked('Synthetic press'));
    await runMonth(b, 12);
    expect(await depreciationAsked(b)).toEqual(asked());
  }, 240_000);

  it('on the tax book the same machine owes 3,000.00, and one of 0.10 owes nothing', async () => {
    const b = await books('MX');
    for (let month = 1; month <= 12; month++) await runMonth(b, month);
    const scope = { tenantId: b.f.tenantId, entityId: b.f.entityId };
    await resolvePolicy(scope, 'base_depreciacion', 'tasa_lisr', b.f.userId);
    // LISR art. 34 fr. VII: 30 % a year on the original investment, with no salvage value: 36,000.00 / 12. And 0.03 / 12 is 0.0025.
    await machine(b, 'Small one', '120000.0000', { salvage_value: '119999.80', useful_life_months: 60 });
    await machine(b, 'Ten cents', '0.1000', { useful_life_months: 60 });
    expect((await planDeDepreciacion(b.f.entityId, b.periods.get(12)!)).renglones.map((r) => [r.asset_name, r.depreciacion])).toEqual([['Small one', '3000.0000']]);
    expect(await depreciationAsked(b)).toEqual(asked('Small one'));
    expect((await runMonthlyDepreciation(b.f.entityId, b.periods.get(12)!, b.f.userId)).errors).toEqual([]);
    expect(await depreciationAsked(b)).toEqual(asked());
  }, 240_000);

  it('what the run cannot do is still asked for: by units of production, and with its data incomplete', async () => {
    const b = await books('MX');
    for (let month = 1; month <= 12; month++) await runMonth(b, month);
    for (const [name, method] of [['By units', 'units_of_production'], ['No class', 'macrs']]) {
      const { id } = await machine(b, name, '6000.0000', { useful_life_months: 60 });
      await query('UPDATE fixed_assets SET depreciation_method = $2, book_depreciation_method = $2, macrs_class = NULL WHERE id = $1', [id, method]);
    }
    expect(await depreciationAsked(b)).toEqual(asked('By units', 'No class'));
  }, 240_000);

  it('it is disposed of, brought back and restored without asking for that month', async () => {
    const b = await books('MX');
    const { f } = b;
    for (let month = 1; month <= 12; month++) await runMonth(b, month);
    const scope = { tenantId: f.tenantId, entityId: f.entityId };
    await resolvePolicy(scope, 'asset_disposal_month_depreciation', 'through_disposal_month', f.userId);
    const { asset_number } = await machine(b, 'Small one', '120000.0000', { salvage_value: '119999.80', useful_life_months: 60 });
    const control = await machine(b, 'A cent a month', '120000.0000', { salvage_value: '119999.40', useful_life_months: 60 });
    const newYear = { now: new Date('2026-01-15T18:00:00Z') };
    const january = 'Periodo 1/2026';

    for (const [number, months] of [[asset_number, [january]], [control.asset_number, ['December 2025', january]]] as const) {
      await retireAsset(f.entityId, number, '2025-12-01', 'Stopped', f.userId, newYear);
      expect((await undoAssetRetirement(f.entityId, number, 'In use again', f.userId, newYear)).months).toEqual(months);
    }

    expect((await refusal(disposeAsset(f.entityId, control.asset_number, '2025-12-31', 'Scrapped', f.userId))).messageKey?.key)
      .toBe('error.VALIDATION_ERROR.asset.dispose_month_unposted');
    const disposal = await disposeAsset(f.entityId, asset_number, '2025-12-31', 'Scrapped', f.userId);
    expect(disposal).toMatchObject({ accumulated: '0.00', book_value: '120000.00', unposted: [] });
    const { rows } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId]);
    await approveDraft(
      { ...scope, entityName: 'MNE-001-1433', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' },
      disposal.draft_id, { userId: f.userId, email: rows[0].email }
    );
    await closeWithoutAsking(b);
    // December is closed and owes nothing: the reversal is January's, whose share is the first cent.
    const restored = await restoreDisposedAsset(f.entityId, asset_number, 'It was found', f.userId, { ...newYear, date: '2026-01-15' });
    expect(restored.owed).toEqual([january]);
  }, 240_000);
});

describe('a life shorter than the calendar of the book the panel posts', () => {
  // LISR art. 34 fr. VII: 120,000.00 at 30 % a year is 3,000.00 a month over 40 months, whatever the useful life.
  // January to November: 33,000.00 posted, 87,000.00 left; with December, 36,000.00 and 84,000.00.
  const elevenMonths = async (life: number, base?: 'tasa_lisr') => {
    const b = await books('MX');
    const scope = { tenantId: b.f.tenantId, entityId: b.f.entityId };
    await resolvePolicy(scope, 'base_depreciacion', base ?? 'vida_util_nif', b.f.userId);
    const { asset_number } = await machine(b, 'Short life', '120000.0000', { useful_life_months: life, from: '2025-01-01' });
    for (let month = 1; month <= 11; month++) await runMonth(b, month);
    return { b, scope, asset_number };
  };
  const newYear = { now: new Date('2026-01-15T18:00:00Z') };
  const january = 'Periodo 1/2026';

  it.each([11, 12])('on the tax book, over %i months, its December is asked for by the disposal, the return to use and the restoration', async (life) => {
    const { b, scope, asset_number } = await elevenMonths(life, 'tasa_lisr');
    const { f } = b;
    enterTenant(f.tenantId);
    expect((await planDeDepreciacion(f.entityId, b.periods.get(12)!)).renglones.map((r) => [r.asset_name, r.depreciacion]))
      .toContainEqual(['Short life', '3000.0000']);

    await retireAsset(f.entityId, asset_number, '2025-12-01', 'Stopped', f.userId, newYear);
    expect((await undoAssetRetirement(f.entityId, asset_number, 'In use again', f.userId, newYear)).months).toEqual(['December 2025', january]);

    // Without the depreciation of its own month, the default: 87,000.00, and December is named.
    const { rows } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId]);
    const before = await disposeAsset(f.entityId, asset_number, '2025-12-31', 'Scrapped', f.userId);
    expect(before).toMatchObject({ accumulated: '33000.00', book_value: '87000.00' });
    await approveDraft(
      { ...scope, entityName: 'MNE-001-1433', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' },
      before.draft_id, { userId: f.userId, email: rows[0].email }
    );
    const december = (state: string) => query('UPDATE fiscal_periods SET status = $2 WHERE id = $1', [b.periods.get(12), state]);
    await december('hard_close');
    const restore = () => restoreDisposedAsset(f.entityId, asset_number, 'It was found', f.userId, { ...newYear, date: '2026-01-15' });
    expect((await refusal(restore())).messageKey).toMatchObject({
      key: 'error.VALIDATION_ERROR.asset.restore_period_closed', params: { periods: 'December 2025 (hard_close)' },
    });
    await december('open');
    expect((await restore()).owed).toEqual(['December 2025', january]);

    // With it, the disposal waits for the 3,000.00 and leaves 84,000.00.
    await resolvePolicy(scope, 'asset_disposal_month_depreciation', 'through_disposal_month', f.userId);
    expect((await refusal(disposeAsset(f.entityId, asset_number, '2025-12-31', 'Scrapped', f.userId))).messageKey?.key)
      .toBe('error.VALIDATION_ERROR.asset.dispose_month_unposted');
    await runMonth(b, 12);
    expect(await disposeAsset(f.entityId, asset_number, '2025-12-31', 'Scrapped', f.userId))
      .toMatchObject({ accumulated: '36000.00', book_value: '84000.00', unposted: [] });
  }, 240_000);

  it('on the book of its useful life, eleven months end in November and December is not asked for', async () => {
    const { b, scope, asset_number } = await elevenMonths(11);
    enterTenant(b.f.tenantId);
    await resolvePolicy(scope, 'asset_disposal_month_depreciation', 'through_disposal_month', b.f.userId);
    await retireAsset(b.f.entityId, asset_number, '2025-12-01', 'Stopped', b.f.userId, newYear);
    expect((await undoAssetRetirement(b.f.entityId, asset_number, 'In use again', b.f.userId, newYear)).months).toEqual([]);
    expect(await disposeAsset(b.f.entityId, asset_number, '2025-12-31', 'Scrapped', b.f.userId))
      .toMatchObject({ accumulated: '120000.00', book_value: '0.00', unposted: [] });
  }, 240_000);
});

describe('December locked without its depreciation, under the answer that blocks', () => {
  /** The year ready for its close but for that one run. */
  const locked = async (): Promise<Books> => {
    const b = await books('MX');
    for (let month = 1; month <= 11; month++) await runMonth(b, month);
    for (const run of [runMonthlyAmortization, runMonthlyDeferredRevenue]) await run(b.f.entityId, b.periods.get(12)!, b.f.userId);
    // Closed while the panel only warned; the answer that blocks came after.
    for (let month = 1; month <= 12; month++) {
      await softClosePeriod(b.periods.get(month)!, b.f.entityId, b.f.userId);
      await hardClosePeriod(b.periods.get(month)!, b.f.entityId, b.f.userId);
    }
    const scope = { tenantId: b.f.tenantId, entityId: b.f.entityId };
    await resolvePolicy(scope, 'depreciacion_faltante_al_cierre', 'bloquear', b.f.userId);
    await resolvePolicy(scope, 'year_seal_attestations', 'warn', b.f.userId);
    await query(`UPDATE fiscal_periods SET status = 'locked' WHERE id = $1`, [b.periods.get(12)]);
    return b;
  };
  const chargeByHand = async (b: Books) => {
    const { rows } = await query<{ expense: string; accumulated: string }>(
      `SELECT depreciation_expense_account_id AS expense, accumulated_depreciation_account_id AS accumulated FROM fixed_assets WHERE entity_id = $1`, [b.f.entityId]
    );
    return createJournalEntry(b.f.entityId, '2025-12-31', JournalEntryType.ADJUSTING, 'Depreciation of December, by hand', [
      { account_id: rows[0].expense, debit_amount: '2000.0000', credit_amount: null, description: 'x' },
      { account_id: rows[0].accumulated, debit_amount: null, credit_amount: '2000.0000', description: 'x' },
    ], b.f.userId, { autoPost: true });
  };
  const close = async (b: Books): Promise<void> => {
    await softClosePeriod(b.periods.get(13)!, b.f.entityId, b.f.userId);
    await hardClosePeriod(b.periods.get(13)!, b.f.entityId, b.f.userId);
  };

  it('a charge typed by hand leaves period 13 blocked; with the answer that warns, it closes', async () => {
    const b = await locked();
    enterTenant(b.f.tenantId);
    const run = await runMonthlyDepreciation(b.f.entityId, b.periods.get(12)!, b.f.userId);
    for (const [lang, words] of [['en', 'does not close with that entry'], ['es', 'no cierra con esa póliza']] as const) {
      expect(textIn(run.errors[0], lang)).toContain(words);
      expect(textIn(run.errors[0], lang)).toContain('`depreciacion_faltante_al_cierre`');
    }
    expect(await chargeByHand(b)).toMatchObject({ fiscal_period_id: b.periods.get(13) });
    // The year has its 24,000.00 and the box still asks for December.
    expect((await yearResult(b)).depreciation).toBe('24000.00');
    expect(await depreciationAsked(b)).toEqual(asked('Synthetic press'));
    expect((await refusal(close(b))).message).toContain('1 assets without depreciation posted in December 2025');

    const scope = { tenantId: b.f.tenantId, entityId: b.f.entityId };
    await reopenPolicy(scope, 'depreciacion_faltante_al_cierre');
    await resolvePolicy(scope, 'depreciacion_faltante_al_cierre', 'avisar', b.f.userId);
    await close(b);
    expect((await yearResult(b)).depreciation).toBe('24000.00');
  }, 240_000);

  it('the run an earlier version booked in period 13, with its row, lets it close', async () => {
    const b = await locked();
    enterTenant(b.f.tenantId);
    const takeFor = (type: string) => query('UPDATE fiscal_periods SET period_type = $2 WHERE id = $1', [b.periods.get(13), type]);
    await takeFor('regular');
    expect((await runMonthlyDepreciation(b.f.entityId, b.periods.get(13)!, b.f.userId)).errors).toEqual([]);
    await takeFor('adjustment');
    expect(await depreciationAsked(b)).toEqual(asked());
    await close(b);
    expect((await yearResult(b)).depreciation).toBe('24000.00');
  }, 240_000);
});

describe('a schedule whose share of December is under a cent', () => {
  // 0.01 over December, January and February: 0.00, 0.00 and 0.01. The control, 0.03: a cent each.
  it.each([['0.01', false], ['0.03', true]] as const)('%s over three months from December: owed %s', async (total, owes) => {
    const b = await books('MX');
    const { f } = b;
    for (let month = 1; month <= 12; month++) await runMonth(b, month);
    for (const [kind, balance, result] of [
      ['prepaid_expense', f.roles.gasto_anticipado, f.cuentas['6120']], ['deferred_revenue', f.roles.ingreso_cobrado_por_anticipado, f.roles.ingreso],
    ] as const) await b.schedule(kind, Number(total), '2025-12-01', '2026-02-28', balance, result, 'Small one');
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'amortizacion_faltante_al_cierre', 'bloquear', f.userId);
    for (const number of [12, 13]) {
      const { found } = await boxes(b, number);
      expect(found[1].is_complete).toBe(!owes);
      expect(found[2].details ?? '').toEqual(owes ? expect.stringContaining('not recognized in December 2025') : expect.not.stringContaining('not recognized'));
    }
    await closeWithoutAsking(b);
    const before = await heldByTheYearEnd(b);
    for (const command of ['prepaid', 'deferred-revenue']) {
      for (const how of ['--dry-run', '--yes']) {
        expect((await cli(b, [command, 'run', '--period', 'December 2025', how])).codes, `${command} ${how}`).toEqual([owes ? 4 : 0]);
      }
    }
    expect(await heldByTheYearEnd(b)).toEqual(before);
  }, 240_000);
});

/** December out of reach of any entry, whatever its boxes ask for. */
async function closeWithoutAsking(b: Books): Promise<void> {
  await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1`, [b.periods.get(12)]);
}

describe('the last month soft-closed under an answer that takes no entry', () => {
  it('the rehearsal and the run of that month are refused in the same words', async () => {
    const b = await books('MX');
    enterTenant(b.f.tenantId);
    await resolvePolicy({ tenantId: b.f.tenantId, entityId: b.f.entityId }, 'soft_close_posting', 'nothing', b.f.userId);
    await softClosePeriod(b.periods.get(12)!, b.f.entityId, b.f.userId);
    for (const command of [['depreciation', 'post'], ['prepaid', 'run'], ['deferred-revenue', 'run']]) {
      const said = await cli(b, [...command, '--period', 'December 2025', '--dry-run']);
      expect([said.refused, said.codes]).toEqual([['error.PERIOD_CLOSED.soft_close'], [4]]);
    }
    for (const [name, run] of RUNS) {
      const { errors } = await run(b.f.entityId, b.periods.get(12)!, b.f.userId);
      expect(errors.map((e) => textIn(e, 'en')), name).toEqual([expect.stringContaining('soft_close_posting')]);
    }
    expect(await heldByTheYearEnd(b)).toEqual({ entries: [0, 0], rows: [0, 0] });
  }, 120_000);

  it('under the default answer the soft-closed month takes its runs', async () => {
    const b = await books('MX');
    await softClosePeriod(b.periods.get(12)!, b.f.entityId, b.f.userId);
    await runMonth(b, 12);
    expect((await heldByTheYearEnd(b)).entries).toEqual([3, 0]);
  }, 120_000);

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

/** One month and no more, in June: a policy of 1,000.00, a service of 1,000.00 and the depreciation of the press, 2,000.00. */
async function juneOfOneMonth(): Promise<Books & { june: () => Promise<Record<string, string>> }> {
  const b = await books('MX');
  const { f } = b;
  for (const key of ['amortizacion_faltante_al_cierre', 'depreciacion_faltante_al_cierre']) {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, key, 'bloquear', f.userId);
  }
  await createJournalEntry(f.entityId, '2025-06-01', JournalEntryType.STANDARD, 'June', [
    { account_id: f.roles.gasto_anticipado, debit_amount: '1000.0000', credit_amount: null, description: 'x' },
    { account_id: f.roles.ingreso_cobrado_por_anticipado, debit_amount: null, credit_amount: '1000.0000', description: 'x' },
  ], f.userId, { autoPost: true });
  await b.schedule('prepaid_expense', 1000, '2025-06-01', '2025-06-30', f.roles.gasto_anticipado, f.cuentas['6130'], 'June policy');
  await b.schedule('deferred_revenue', 1000, '2025-06-01', '2025-06-30', f.roles.ingreso_cobrado_por_anticipado, f.roles.ingreso, 'June service');
  for (let month = 1; month <= 5; month++) await runMonth(b, month);
  /** What the ledger holds of each account, by the end of June. */
  const june = async () => (await query<Record<string, string>>(
    `SELECT COALESCE(SUM(a) FILTER (WHERE id = $2), 0)::numeric(20,2)::text AS policy, COALESCE(SUM(a) FILTER (WHERE id = $3), 0)::numeric(20,2)::text AS prepaid
       FROM (SELECT l.account_id AS id, COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0) AS a
               FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id
              WHERE je.entity_id = $1 AND je.status = 'posted') x`, [f.entityId, f.cuentas['6130'], f.roles.gasto_anticipado])).rows[0];
  return Object.assign(b, { june });
}
const SOURCES = { depreciation: 'depreciation', prepaid: 'prepaid_amortization', deferred: 'deferred_revenue_recognition' } as const;
/** The standing entries June's runs left: [depreciation, the policy, the service]. */
async function juneEntries({ f, periods }: Books): Promise<string[]> {
  const { rows } = await query<{ id: string }>(
    `SELECT je.id FROM journal_entries je LEFT JOIN prepaid_expenses pe ON pe.id = je.source_id
      WHERE je.entity_id = $1 AND je.fiscal_period_id = $2 AND je.reversed_by_entry_id IS NULL AND NOT je.is_reversal
        AND (je.source_type = $3 OR pe.description IN ('June policy', 'June service'))
      ORDER BY array_position(ARRAY[$3, $4, $5]::varchar[], je.source_type)`,
    [f.entityId, periods.get(6), SOURCES.depreciation, SOURCES.prepaid, SOURCES.deferred]
  );
  expect(rows).toHaveLength(3);
  return rows.map((r) => r.id);
}
const undo = async ({ f }: Books, id: string, day: string): Promise<string> =>
  (await reverseJournalEntry(id, f.userId, { reason: 'x', reversalDate: day })).id;

describe('a month reversed, run again, and its first entry put back', () => {
  it('the first entry is not put back once its place was taken; the later one is, and nothing is posted twice', async () => {
    const b = await juneOfOneMonth();
    await runMonth(b, 6);
    const first = await juneEntries(b);
    const mirrors: string[] = [];
    for (const id of first) mirrors.push(await undo(b, id, '2025-06-30'));
    await runMonth(b, 6);
    const again = await juneEntries(b);
    expect(again).not.toEqual(first);
    const refused = async () => {
      for (const id of mirrors) {
        expect(await refusal(undo(b, id, '2025-06-30'))).toMatchObject({ code: 'MONTH_NOT_PUT_BACK', messageKey: { key: 'error.MONTH_NOT_PUT_BACK.posted_again' } });
      }
    };
    // With the later entry standing it would be charged twice; with it reversed, nobody would remember it.
    await refused();
    const later: string[] = [];
    for (const id of again) later.push(await undo(b, id, '2025-06-30'));
    await refused();
    expect(await b.june()).toEqual({ policy: '0.00', prepaid: '13000.00' });
    for (const id of later) await undo(b, id, '2025-06-30');
    expect(await b.june()).toEqual({ policy: '1000.00', prepaid: '12000.00' });
    expect((await cli(b, ['prepaid', 'run', '--period', 'June 2025', '--dry-run'])).out).not.toContain('June policy');
    await runMonth(b, 6);
    expect(await b.june()).toEqual({ policy: '1000.00', prepaid: '12000.00' });
    expect((await boxes(b, 6)).found.map((x) => x.is_complete)).toEqual([true, true, true]);
  }, 240_000);

  it('nor is an instalment of a schedule cancelled in between', async () => {
    const b = await juneOfOneMonth();
    const { f } = b;
    await runMonth(b, 6);
    const [, policy] = await juneEntries(b);
    const mirror = await undo(b, policy, '2025-06-30');
    await cancel(b, 'June policy', '2025-06-30');
    expect(await refusal(undo(b, mirror, '2025-06-30'))).toMatchObject({ messageKey: { key: 'error.MONTH_NOT_PUT_BACK.cancelled' } });
    enterTenant(f.tenantId);
    expect(await b.june()).toMatchObject({ prepaid: '12000.00' });
  }, 240_000);

  it('a run and the reversal that would put the month back, at once: the month is posted once', async () => {
    for (const how of ['the reversal first', 'the run first', 'as they come']) {
      const b = await juneOfOneMonth();
      const { f } = b;
      await runMonth(b, 6);
      const mirrors: string[] = [];
      for (const id of await juneEntries(b)) mirrors.push(await undo(b, id, '2025-06-30'));
      enterTenant(f.tenantId);
      const runs = () => RUNS.map(([, run]) => run(f.entityId, b.periods.get(6)!, f.userId));
      const wait = () => new Promise((done) => { setTimeout(done, 1_500); });
      if (how === 'as they come') await Promise.allSettled([...mirrors.map((id) => undo(b, id, '2025-06-30')), ...runs()]);
      else if (how === 'the run first') {
        // Both have begun when the number of the next entry is let go, and the run asked for it before.
        const started: Array<Promise<unknown>> = [];
        await withTransaction(async (client) => {
          await client.query('SELECT 1 FROM entity_sequences WHERE entity_id = $1 FOR UPDATE', [f.entityId]);
          started.push(...runs());
          await wait();
          started.push(...mirrors.map((id) => undo(b, id, '2025-06-30')));
          await wait();
        });
        const outcomes = await Promise.allSettled(started);
        expect(outcomes.slice(3).map((o) => o.status), how).toEqual(['rejected', 'rejected', 'rejected']);
      } else {
        let started: Promise<unknown> = Promise.resolve();
        await withTransaction(async (client) => {
          for (const id of mirrors) {
            const { rows } = await client.query<JournalEntry>('SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE', [id]);
            await reverseWithinTransaction(client, rows[0], f.userId, 'x', '2025-06-30');
          }
          started = Promise.allSettled(runs());
          await wait();
        });
        await started;
      }
      enterTenant(f.tenantId);
      expect(await b.june(), how).toEqual({ policy: '1000.00', prepaid: '12000.00' });
      // By hand, net of the mirrors: the press six months of 2,000.00; revenue, six months of 1,000.00 and the service of June.
      const net = await query<{ d: string; r: string }>(
        `SELECT SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)) FILTER (WHERE l.account_id = (SELECT depreciation_expense_account_id FROM fixed_assets WHERE entity_id = $1))::numeric(20,2)::text AS d,
                SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)) FILTER (WHERE l.account_id = $2)::numeric(20,2)::text AS r
           FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id WHERE je.entity_id = $1 AND je.status = 'posted'`,
        [f.entityId, f.roles.ingreso]);
      expect(net.rows[0], how).toEqual({ d: '12000.00', r: '7000.00' });
    }
  }, 300_000);
});

/** The schedule of that name cancelled on that day, its draft approved. */
async function cancel({ f }: Books, description: string, day: string): Promise<void> {
  enterTenant(f.tenantId);
  const { rows: [s] } = await query<{ id: string; kind: 'prepaid_expense' | 'deferred_revenue' }>(
    'SELECT id, kind FROM prepaid_expenses WHERE entity_id = $1 AND description = $2', [f.entityId, description]);
  const { rows: [{ email }] } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId]);
  const { draft_id } = await cancelSchedule(
    f.entityId, s.kind, s.id, day, 'It ended', f.userId, s.kind === 'deferred_revenue' ? { disposition: 'recognize' } : {});
  await approveDraft({
    tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1433', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  }, draft_id, { userId: f.userId, email });
}

describe('a month settled by a later date, under the answer that blocks', () => {
  /** [complete, what blocks it, the rows that say when] of the three boxes of June. */
  const said = async (b: Books) => {
    const { status, found } = await boxes(b, 6);
    const rows = [];
    for (const code of BOXES) rows.push((await explainCloseCheck(b.f.entityId, b.periods.get(6)!, code)).renglones.map((r) => [r.after, r.entry_date]));
    return { complete: found.map((x) => x.is_complete), severity: found.map((x) => x.severity), details: found.map((x) => x.details ?? ''), rows, blocked: status.blocking_issues.filter((x) => x.includes('June 2025')).length };
  };
  const noRunAsked = (details: string[]) => { for (const d of details) expect(d).not.toMatch(/\((prepaid|deferred-revenue) run\)|assets without depreciation/); };

  it('put back in July, June does not have it and the box says so; put back in June, it has', async () => {
    for (const [day, there] of [['2025-07-15', false], ['2025-06-30', true]] as const) {
      const b = await juneOfOneMonth();
      await runMonth(b, 6);
      for (const id of await juneEntries(b)) await undo(b, await undo(b, id, '2025-06-30'), day);
      enterTenant(b.f.tenantId);
      const june = await said(b);
      expect(june.complete, day).toEqual([there, there, there]);
      expect(june.severity, day).toEqual(['blocking', 'blocking', 'blocking']);
      expect(june.rows, day).toEqual(there ? [[], [], []] : [[['put_back', day]], [['put_back', day]], [['put_back', day]]]);
      expect(june.blocked, day).toBe(there ? 0 : 3);
      noRunAsked(june.details);
      // The runs still see the month as posted.
      const held = await b.june();
      await runMonth(b, 6);
      expect(await b.june(), day).toEqual(held);
    }
  }, 300_000);

  it('cancelled in July without its June, June still lacks it; cancelled in June, it does not', async () => {
    for (const [day, there] of [['2025-07-15', false], ['2025-06-30', true]] as const) {
      const b = await juneOfOneMonth();
      await runMonthlyDepreciation(b.f.entityId, b.periods.get(6)!, b.f.userId);
      await cancel(b, 'June policy', day);
      await cancel(b, 'June service', day);
      enterTenant(b.f.tenantId);
      const rows = [];
      for (const code of ['prepaid-amortized', 'deferred-revenue-recognized'] as const) {
        rows.push((await explainCloseCheck(b.f.entityId, b.periods.get(6)!, code)).renglones.filter((r) => String(r.description).startsWith('June')).map((r) => [r.after, r.entry_date]));
      }
      expect(rows, day).toEqual(there ? [[], []] : [[['cancelled', day]], [['cancelled', day]]]);
    }
  }, 300_000);

  it('reversed in July, June still has it: the box says it and asks for no run', async () => {
    const b = await juneOfOneMonth();
    await runMonth(b, 6);
    for (const id of await juneEntries(b)) await undo(b, id, '2025-07-15');
    enterTenant(b.f.tenantId);
    const june = await said(b);
    expect(june.complete).toEqual([false, false, false]);
    expect(june.blocked).toBe(3);
    expect(june.rows).toEqual([[['reversed', '2025-07-15']], [['reversed', '2025-07-15']], [['reversed', '2025-07-15']]]);
    noRunAsked(june.details);
  }, 240_000);
});
