import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase, enterTenant, query, withTransaction } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { createJournalEntry, reverseJournalEntry, reverseWithinTransaction } from '../../src/services/accounting/posting.js';
import { JournalEntryType, type JournalEntry } from '../../src/types/index.js';
import { getPeriodCloseStatus } from '../../src/services/accounting/period-close.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import {
  deferredRevenueBacking, registrarPagoAnticipado, revisionDeAmortizacionAlCierre, type PrepaidKind,
} from '../../src/services/accruals/prepaid-service.js';
import { runMonthlyAmortization, runMonthlyDeferredRevenue } from '../../src/services/accruals/amortization-run.js';
import { deferredRevenueGap, listDeferredRevenueSchedules } from '../../src/services/accruals/deferred-revenue-queries.js';
import { cancelSchedule } from '../../src/services/accruals/schedule-cancellation.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { planDeDepreciacion } from '../../src/services/assets/depreciation-plan.js';
import { reconcileAssetRegister } from '../../src/services/assets/asset-reconcile.js';

// ============================================================
// MNE-001-852 · THE SCHEDULES ARE READ AT THE CUT OF THE LEDGER
//
// A close compares a month with the ledger of that month's last day. The
// schedule rows were read as they stood TODAY, so a reversal dated in July
// changed June's verdict; and only the entry the row names was read, so a month
// reversed, run again, reversed again and put back by reversing the FIRST mirror
// was in the ledger with its row saying it was not.
//
// THE FIGURES, BY HAND. One month each: a contract and an insurance of June for
// 100.00, and an asset of 4,000.00 over 40 months, 100.00 a month from June.
// What the ledger holds of June's 100.00 after each entry of the chain:
//   recognized 100 · 1 reversal 0 · 2 reversals 100 · 3 reversals 0
// and at a cut only the entries dated by it count.
// ============================================================

interface Engine {
  name: string;
  box: 'deferred-revenue-recognized' | 'prepaid-amortized' | 'depreciation-posted';
  policy: 'amortizacion_faltante_al_cierre' | 'depreciacion_faltante_al_cierre';
  source: string;
  /** Registers what June owes and returns its id. */
  register(fx: Fixture, month?: number): Promise<string>;
  run(entityId: string, periodId: string, userId: string): Promise<{ processed: number; errors: unknown[] }>;
  /** The months run before the chain starts: the asset owes every month, a contract of June only June. */
  months: number[];
}

const at = (date: string): Date => new Date(`${date}T00:00:00`);
const LAST: Record<number, string> = { 6: '2026-06-30', 12: '2026-12-31' };

async function post(fx: Fixture, date: string, debit: string, credit: string, amount: string): Promise<string> {
  const je = await createJournalEntry(
    fx.entityId, at(date), JournalEntryType.STANDARD, 'MNE-001-852',
    [
      { account_id: debit, debit_amount: amount, credit_amount: null, description: 'x' },
      { account_id: credit, debit_amount: null, credit_amount: amount, description: 'x' },
    ],
    fx.userId, { autoPost: true }
  );
  return je.id;
}

const schedule = (kind: PrepaidKind) => async (fx: Fixture, month = 6): Promise<string> => {
  const first = `2026-${String(month).padStart(2, '0')}-01`;
  const balance = kind === 'deferred_revenue' ? fx.roles.ingreso_cobrado_por_anticipado : fx.roles.gasto_anticipado;
  const source = kind === 'deferred_revenue'
    ? await post(fx, first, fx.roles.banco, balance, '100.00')
    : await post(fx, first, balance, fx.roles.banco, '100.00');
  return (await registrarPagoAnticipado({
    entityId: fx.entityId, kind, descripcion: `Synthetic ${kind}`, importe: '100', inicio: first, fin: LAST[month],
    origen: 'saldo_preexistente', sourceJournalEntryId: source, createdBy: fx.userId,
  })).anticipo.id;
};

const ENGINES: Engine[] = [
  {
    name: 'deferred revenue', box: 'deferred-revenue-recognized', policy: 'amortizacion_faltante_al_cierre',
    source: 'deferred_revenue_recognition', register: schedule('deferred_revenue'), run: runMonthlyDeferredRevenue, months: [6],
  },
  {
    name: 'prepaid expenses', box: 'prepaid-amortized', policy: 'amortizacion_faltante_al_cierre',
    source: 'prepaid_amortization', register: schedule('prepaid_expense'), run: runMonthlyAmortization, months: [6],
  },
  {
    name: 'depreciation', box: 'depreciation-posted', policy: 'depreciacion_faltante_al_cierre', source: 'depreciation',
    register: async (fx) => {
      const category = await query<{ id: string }>(`SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Cómputo'`, [fx.entityId]);
      return (await crearActivo(fx.entityId, {
        asset_name: 'Synthetic laptop', category_id: category.rows[0].id, acquisition_date: '2026-06-01', acquisition_cost: '4000.0000',
        contabilizacion: 'ya_contabilizado',
      }, fx.userId)).id;
    },
    run: runMonthlyDepreciation, months: [6, 7, 8],
  },
];

let root: Fixture;

beforeAll(async () => {
  root = await crearInquilino('MNE-001-852 at the cut');
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

/** A company of its own for one scenario, with its month run and the verbs of the chain. */
async function scenario(e: Engine, name: string, month = 6) {
  const fx = await crearEntidadHermana(root, `MNE-001-852 ${name}`);
  enterTenant(fx.tenantId);
  await seedPolicies({ tenantId: fx.tenantId, entityId: fx.entityId });
  await resolvePolicy({ tenantId: fx.tenantId, entityId: fx.entityId }, e.policy, 'bloquear', fx.userId);
  await resolvePolicy({ tenantId: fx.tenantId, entityId: fx.entityId }, 'umbral_anticipado_mxn', '1', fx.userId);
  const id = await e.register(fx, month);
  for (const m of month === 6 ? e.months : [month]) {
    expect(await e.run(fx.entityId, fx.periodos[m], fx.userId)).toMatchObject({ processed: 1, errors: [] });
  }
  /** The entries the runs posted for the month under test, oldest first. */
  const posted = async (): Promise<string[]> => (await query<{ id: string }>(
    `SELECT id FROM journal_entries WHERE entity_id = $1 AND source_type = $2 AND source_id = $3 AND entry_date = $4::date ORDER BY created_at`,
    [fx.entityId, e.source, id, LAST[month]]
  )).rows.map((r) => r.id);
  const reverse = async (entry: string, date: string): Promise<string> =>
    (await reverseJournalEntry(entry, fx.userId, { reason: 'MNE-001-852 test', reversalDate: at(date) })).id;
  const box = async (m: number, period = fx.periodos[m]) => {
    const status = await getPeriodCloseStatus(period, fx.entityId);
    const found = status.checklist.find((i) => i.codigo === e.box)!;
    const explained = await explainCloseCheck(fx.entityId, period, e.box);
    return { complete: found.is_complete, severity: found.severity, details: found.details, rows: explained.renglones, total: Number(explained.total) };
  };
  /** Runs the month again and says how many it posted. */
  const again = async () => {
    const r = await e.run(fx.entityId, fx.periodos[month], fx.userId);
    expect(r.errors).toEqual([]);
    return r.processed;
  };
  return { fx, id, entry: (await posted())[0], posted, reverse, box, again };
}

const DONE = { complete: true, rows: [] };
/** The period holds its month and a later date took it out: named, never blocking. */
const LEFT = { complete: false, severity: 'warning', total: 1, rows: [expect.objectContaining({ reversed_later: true })] };
const OWED = { complete: false, severity: 'blocking', total: 1 };

describe.each(ENGINES)('$name: a reversal weighs in the month of its date', (e) => {
  it('every reversal dated in the month: 0 to 3 of them, the box and the run agree', async () => {
    const s = await scenario(e, `${e.name} in June`);
    expect(await s.box(6)).toMatchObject(DONE);
    const first = await s.reverse(s.entry, '2026-06-30');
    expect(await s.box(6)).toMatchObject(OWED);
    const second = await s.reverse(first, '2026-06-30');
    expect(await s.box(6)).toMatchObject(DONE);
    expect(await s.again()).toBe(0);
    await s.reverse(second, '2026-06-30');
    expect(await s.box(6)).toMatchObject(OWED);
    expect(await s.box(7)).toMatchObject(DONE);
    expect(await s.again()).toBe(1);
    expect(await s.box(6)).toMatchObject(DONE);
  }, 240_000);

  it('reversed in June and put back on 1 July: June still lacks it and blocks, and the run does not post it twice', async () => {
    const s = await scenario(e, `${e.name} back in July`);
    const mirror = await s.reverse(s.entry, '2026-06-30');
    const back = await s.reverse(mirror, '2026-07-01');
    const june = await s.box(6);
    expect(june).toMatchObject(OWED);
    expect(june.rows[0]).toMatchObject({ back_later: true });
    expect(june.details).toContain('recorded again only by a reversal dated after');
    expect(await s.box(7)).toMatchObject(DONE);
    expect(await s.again()).toBe(0);
    expect(await s.posted()).toEqual([s.entry]);
    // Taken out again in July: June does not move, and now the run has a month to post.
    await s.reverse(back, '2026-07-15');
    const after = await s.box(6);
    expect(after).toMatchObject(OWED);
    expect(after.rows[0]).not.toHaveProperty('back_later');
    expect(await s.again()).toBe(1);
    expect(await s.box(6)).toMatchObject(DONE);
  }, 240_000);

  it('reversed in July: June holds its month and owes nothing, and both warn until it is put back', async () => {
    const s = await scenario(e, `${e.name} out in July`);
    const mirror = await s.reverse(s.entry, '2026-07-10');
    const june = await s.box(6);
    expect(june).toMatchObject(LEFT);
    expect(june.details).toContain('still holds it');
    const july = await s.box(7);
    expect(july).toMatchObject({ complete: false, severity: 'warning', total: 1 });
    expect(july.rows[0]).toMatchObject({ taken_back: true });
    const back = await s.reverse(mirror, '2026-07-20');
    expect(await s.box(6)).toMatchObject(DONE);
    expect(await s.box(7)).toMatchObject(DONE);
    await s.reverse(back, '2026-08-03');
    expect(await s.box(6)).toMatchObject(LEFT);
    expect(await s.box(7)).toMatchObject(DONE);
    expect(await s.box(8)).toMatchObject({ complete: false, severity: 'warning', total: 1 });
  }, 240_000);
});

describe.each(ENGINES)('$name: an entry put back after its month was run again', (e) => {
  it('A reversed, B run, B reversed, A put back: the month is in and no run posts it again', async () => {
    const s = await scenario(e, `${e.name} replaced`);
    const mirror = await s.reverse(s.entry, '2026-06-30');
    expect(await s.again()).toBe(1);
    const second = (await s.posted())[1];
    await s.reverse(second, '2026-06-30');
    expect(await s.box(6)).toMatchObject(OWED);
    const back = await s.reverse(mirror, '2026-06-30');
    expect(await s.box(6)).toMatchObject(DONE);
    expect(await s.again()).toBe(0);
    expect(await s.posted()).toEqual([s.entry, second]);
    // And out for good: the month is owed, and one run posts it.
    await s.reverse(back, '2026-06-30');
    expect(await s.box(6)).toMatchObject(OWED);
    expect(await s.again()).toBe(1);
    expect(await s.box(6)).toMatchObject(DONE);
  }, 240_000);

  it('A put back in July: June lacks it, July does not, and the run posts nothing', async () => {
    const s = await scenario(e, `${e.name} replaced, July`);
    const mirror = await s.reverse(s.entry, '2026-06-30');
    expect(await s.again()).toBe(1);
    await s.reverse((await s.posted())[1], '2026-06-30');
    await s.reverse(mirror, '2026-07-01');
    expect((await s.box(6)).rows[0]).toMatchObject({ back_later: true });
    expect(await s.box(7)).toMatchObject(DONE);
    expect(await s.again()).toBe(0);
  }, 240_000);
});

describe('the figures of the replaced month', () => {
  const [deferred, prepaid, depreciation] = ENGINES;
  const june = (fx: Fixture) => ({ id: fx.periodos[6], end: LAST[6] });

  it.each([['with the month run again in between', true], ['without it, the control', false]])(
    'the contract %s: 100.00 recognized, nothing left, no gap and the liability backed',
    async (_name, replaced) => {
      const s = await scenario(deferred, `figures ${replaced}`);
      const mirror = await s.reverse(s.entry, '2026-06-30');
      if (replaced) {
        expect(await s.again()).toBe(1);
        await s.reverse((await s.posted())[1], '2026-06-30');
      }
      await s.reverse(mirror, '2026-06-30');
      expect((await listDeferredRevenueSchedules(s.fx.entityId)).map((r) => [r.status, Number(r.recognized), Number(r.liability_left)]))
        .toEqual([['fully_amortized', 100, 0]]);
      expect(await deferredRevenueGap(s.fx.entityId)).toMatchObject({ gap: '0.0000', hasGap: false, entries: [] });
      expect((await deferredRevenueBacking(s.fx.entityId, june(s.fx))).map((b) => [Number(b.ledger), Number(b.scheduled)])).toEqual([[0, 0]]);
      // Nothing is left to cancel: the whole contract is recognized.
      await expect(cancelSchedule(s.fx.entityId, 'deferred_revenue', s.id, '2026-06-30', 'Ended', s.fx.userId, { disposition: 'recognize' }))
        .rejects.toThrow(/100\.00/);
      expect(await s.again()).toBe(0);
    }, 240_000
  );

  it('B standing and A put back: counted once, and the box says the ledger is 100.00 apart', async () => {
    const s = await scenario(deferred, 'both stand');
    const mirror = await s.reverse(s.entry, '2026-06-30');
    expect(await s.again()).toBe(1);
    await s.reverse(mirror, '2026-06-30');
    expect((await deferredRevenueBacking(s.fx.entityId, june(s.fx))).map((b) => [Number(b.ledger), Number(b.scheduled)])).toEqual([[-100, 0]]);
    expect((await s.box(6)).details).toContain('-100.0000 apart');
    expect(await s.again()).toBe(0);
  }, 240_000);

  it('recognized in June, reversed on 30 June, put back on 1 July: at 30 June the liability and the schedule both say 100.00', async () => {
    const s = await scenario(deferred, 'backing at the cut');
    await s.reverse(await s.reverse(s.entry, '2026-06-30'), '2026-07-01');
    const read = async (m: number, end: string) =>
      (await deferredRevenueBacking(s.fx.entityId, { id: s.fx.periodos[m], end })).map((b) => [Number(b.ledger), Number(b.scheduled)]);
    expect(await read(6, '2026-06-30')).toEqual([[100, 100]]);
    expect(await read(7, '2026-07-31')).toEqual([[0, 0]]);
  }, 240_000);

  it('a contract cancelled in July does not change June, which never recognized it', async () => {
    const s = await scenario(deferred, 'cancelled later');
    await s.reverse(s.entry, '2026-06-30');
    const { rows: [user] } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [s.fx.userId]);
    const draft = await cancelSchedule(s.fx.entityId, 'deferred_revenue', s.id, '2026-07-10', 'Ended', s.fx.userId, { disposition: 'recognize' });
    await approveDraft({
      tenantId: s.fx.tenantId, entityId: s.fx.entityId, entityName: 'MNE-001-852', currency: 'MXN', country: 'MX',
      accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
    }, draft.draft_id, { userId: s.fx.userId, email: user.email });
    const owed = await s.box(6);
    expect(owed).toMatchObject(OWED);
    expect(owed.rows[0]).toMatchObject({ cancelled_later: true });
    expect(owed.details).toContain('cancelled by an entry dated after');
    expect(await s.box(7)).toMatchObject(DONE);
  }, 240_000);

  /** A contract of July, credited on 1 June, and what its liability account says at the end of each month. */
  const ofJuly = async (name: string) => {
    const fx = await crearEntidadHermana(root, `MNE-001-852 ${name}`);
    enterTenant(fx.tenantId);
    await seedPolicies({ tenantId: fx.tenantId, entityId: fx.entityId });
    const credit = await post(fx, '2026-06-01', fx.roles.banco, fx.roles.ingreso_cobrado_por_anticipado, '100.00');
    const id = (await registrarPagoAnticipado({
      entityId: fx.entityId, kind: 'deferred_revenue', descripcion: 'Synthetic contract', importe: '100', inicio: '2026-07-01', fin: '2026-07-31',
      origen: 'saldo_preexistente', sourceJournalEntryId: credit, createdBy: fx.userId,
    })).anticipo.id;
    const reverse = async (entry: string, date: string) =>
      (await reverseJournalEntry(entry, fx.userId, { reason: 'MNE-001-852 test', reversalDate: at(date) })).id;
    /** The ledger and the schedules, at the end of June and at the end of July. */
    const read = async () => Promise.all([[6, '2026-06-30'], [7, '2026-07-31']].map(async ([m, end]) =>
      (await deferredRevenueBacking(fx.entityId, { id: fx.periodos[m as number], end: end as string })).map((b) => [Number(b.ledger), Number(b.scheduled)])));
    const box = async () => {
      const status = await getPeriodCloseStatus(fx.periodos[6], fx.entityId);
      return status.checklist.find((i) => i.codigo === 'deferred-revenue-recognized')!;
    };
    return { fx, id, credit, reverse, read, box };
  };

  it('a credit reversed on 30 June and put back on 1 July: June keeps its difference, and July has its liability', async () => {
    const s = await ofJuly('credit put back');
    expect(await s.read()).toEqual([[[100, 100]], [[100, 100]]]);
    const mirror = await s.reverse(s.credit, '2026-06-30');
    expect(await s.read()).toEqual([[[0, 100]], [[0, 100]]]);
    const said = await s.box();
    expect(said.details).toContain('apart');
    await s.reverse(mirror, '2026-07-01');
    expect(await s.read()).toEqual([[[0, 100]], [[100, 100]]]);
    expect(await s.box()).toEqual(said);
  }, 240_000);

  it('a cancellation undone on 30 June and put back on 1 July: June keeps its liability with no schedule, and July has neither', async () => {
    const s = await ofJuly('cancellation put back');
    const { rows: [user] } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [s.fx.userId]);
    const draft = await cancelSchedule(s.fx.entityId, 'deferred_revenue', s.id, '2026-06-20', 'Ended', s.fx.userId, { disposition: 'recognize' });
    await approveDraft({
      tenantId: s.fx.tenantId, entityId: s.fx.entityId, entityName: 'MNE-001-852', currency: 'MXN', country: 'MX',
      accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
    }, draft.draft_id, { userId: s.fx.userId, email: user.email });
    expect(await s.read()).toEqual([[[0, 0]], [[0, 0]]]);
    const { rows: [cancelled] } = await query<{ entry: string }>(
      'SELECT journal_entry_id AS entry FROM ai_drafts WHERE id = $1 AND entity_id = $2', [draft.draft_id, s.fx.entityId]);
    const mirror = await s.reverse(cancelled.entry, '2026-06-30');
    expect(await s.read()).toEqual([[[100, 0]], [[100, 0]]]);
    const said = await s.box();
    expect(said.details).toContain('apart');
    await s.reverse(mirror, '2026-07-01');
    expect(await s.read()).toEqual([[[100, 0]], [[0, 0]]]);
    expect(await s.box()).toEqual(said);
  }, 240_000);

  it('the detail of the owing assets, cut to one, names the first by its bytes, whatever the database sorts by', async () => {
    const fx = await crearEntidadHermana(root, 'MNE-001-852 order of assets');
    enterTenant(fx.tenantId);
    await seedPolicies({ tenantId: fx.tenantId, entityId: fx.entityId });
    for (const number of ['F05', 'F-20']) {
      const id = await ENGINES[2].register(fx);
      await query('UPDATE fixed_assets SET asset_number = $2 WHERE id = $1', [id, number]);
    }
    // This suite's database sorts as the one of CI does; in bytes the hyphen comes first.
    expect((await query<{ own: boolean }>(`SELECT 'F05' < 'F-20' AS own`)).rows[0].own).toBe(true);
    const cut = await explainCloseCheck(fx.entityId, fx.periodos[6], 'depreciation-posted', { limit: 1 } as never);
    expect(cut.renglones.map((r) => r.asset_number)).toEqual(['F-20']);
    expect(Number(cut.total)).toBe(2);
  }, 240_000);

  it('the run of a schedule asks what the ledger lacks today, the close what its month held', async () => {
    const s = await scenario(prepaid, 'two questions');
    await s.reverse(await s.reverse(s.entry, '2026-06-30'), '2026-07-01');
    const ask = async (asOf?: 'today') => (await revisionDeAmortizacionAlCierre(s.fx.entityId, s.fx.periodos[6], 'prepaid_expense', asOf)).pendientes;
    expect(await ask()).toEqual([expect.objectContaining({ id: s.id, remaining_amount: '100.0000', back_later: true })]);
    expect(await ask('today')).toEqual([]);
  }, 240_000);

  it('the card, the plan and the register tie follow the ledger when a mirror is reversed', async () => {
    const s = await scenario(depreciation, 'the card');
    const card = async () =>
      (await query<{ a: string }>('SELECT accumulated_depreciation::text AS a FROM fixed_assets WHERE id = $1 AND entity_id = $2', [s.id, s.fx.entityId])).rows[0].a;
    const owed = async () => (await planDeDepreciacion(s.fx.entityId, s.fx.periodos[6])).renglones.map((r) => r.asset_id);
    /** What the register holds of accumulated depreciation at a day, beside what the ledger does. */
    const heldAt = async (day: string) => (await reconcileAssetRegister(s.fx.tenantId, s.fx.entityId, day)).rows
      .filter((r) => r.role === 'accumulated').map((r) => [Number(r.register), Number(r.ledger)]);
    expect(await card()).toBe('300.0000');
    const mirror = await s.reverse(s.entry, '2026-06-30');
    expect([await card(), await owed()]).toEqual(['200.0000', [s.id]]);
    expect(await s.again()).toBe(1);
    await s.reverse((await s.posted())[1], '2026-06-30');
    expect(await card()).toBe('200.0000');
    await s.reverse(mirror, '2026-07-01');
    expect([await card(), await owed()]).toEqual(['300.0000', []]);
    expect(await heldAt('2026-06-30')).toEqual([[0, 0]]);
    expect(await heldAt('2026-07-01')).toEqual([[100, 100]]);
  }, 240_000);
});

describe.each(ENGINES)('$name: December and period 13 share a day', (e) => {
  it('a reversal booked in period 13 leaves December with its month, and period 13 without the month', async () => {
    const s = await scenario(e, `${e.name} December`, 12);
    const thirteen = uuidv4();
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, status, period_type)
       VALUES ($1, $2, $3, 13, 'Period 13/2026', '2026-12-31', '2026-12-31', 'open', 'adjustment')`,
      [thirteen, s.fx.fiscalYearId, s.fx.entityId]
    );
    const into13 = (entry: string) => withTransaction(async (client) => {
      const { rows } = await client.query<JournalEntry>('SELECT * FROM journal_entries WHERE id = $1 AND entity_id = $2', [entry, s.fx.entityId]);
      return (await reverseWithinTransaction(client, rows[0], s.fx.userId, 'MNE-001-852 test', at('2026-12-31'), thirteen)).id;
    });
    expect(await s.box(12)).toMatchObject(DONE);
    const mirror = await into13(s.entry);
    expect(await s.box(12)).toMatchObject(LEFT);
    expect(await s.box(13, thirteen)).toMatchObject({ complete: false, total: 1 });
    // The other way round: out in December, back in period 13.
    await into13(mirror);
    expect(await s.box(12)).toMatchObject(DONE);
  }, 240_000);
});
