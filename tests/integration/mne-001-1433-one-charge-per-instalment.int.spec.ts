import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import type pg from 'pg';
import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import { registerDeferredRevenueCommand } from '../../src/cli/deferred-revenue-command.js';
import { registerPrepaidCommand } from '../../src/cli/prepaid-command.js';
import { keepDailySalaryDivisor365 } from './helpers/daily-salary-divisor.js';
import { closeOverEarlierOpenPeriods, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { runMonthlyAmortization, runMonthlyDeferredRevenue } from '../../src/services/accruals/amortization-run.js';
import { planMonthlyProvisions, runMonthlyProvisions } from '../../src/services/accruals/provisions-run.js';
import { cancelSchedule } from '../../src/services/accruals/schedule-cancellation.js';
import { explainCloseCheck, type RenglonOfensor } from '../../src/services/accounting/close-explain.js';
import { createFiscalYear } from '../../src/services/accounting/fiscal-calendar-service.js';
import { getPeriodCloseStatus } from '../../src/services/accounting/period-close.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry, reverseWithinTransaction } from '../../src/services/accounting/posting.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { restoreDisposedAsset } from '../../src/services/assets/asset-restore.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { planDeDepreciacion } from '../../src/services/assets/depreciation-plan.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { textIn, type AppError, type KeyedText } from '../../src/utils/errors.js';
import { JournalEntryType, type JournalEntry, type JournalEntryLine } from '../../src/types/index.js';

// ============================================================
// MNE-001-1433 · ONE CHARGE PER INSTALMENT, WHATEVER HAPPENED TO ITS ENTRY
//
// Every subject is worth 1,000.00 a month from December 2025: a prepaid, a
// deferred revenue and a machine, of one month or of three. Its December is
// charged, reversed inside the month or after it, put back, replaced as the
// earlier version replaced it, held by December or by period 13.
//
// THE MODEL is read from the entries alone, never from the schedule rows: of
// the entries a run posted for the month, how many stand today, and how many
// the ledger holds on December 31. One and one is a right month; none and none
// is a month to post; anything else is a month no run may post.
// ============================================================

const KINDS = ['prepaid', 'deferred', 'machine'] as const;
type Kind = (typeof KINDS)[number];
const SOURCE: Record<Kind | 'roll', string> = { roll: 'benefit_provision', prepaid: 'prepaid_amortization', deferred: 'deferred_revenue_recognition', machine: 'depreciation' };
const TABLE: Record<Kind | 'roll', string> = { roll: 'benefit_provision_schedules', prepaid: 'prepaid_amortization_schedules', deferred: 'prepaid_amortization_schedules', machine: 'depreciation_schedules' };
const BOX = { prepaid: 'prepaid-amortized', deferred: 'deferred-revenue-recognized', machine: 'depreciation-posted' } as const;
const RUN = { prepaid: runMonthlyAmortization, deferred: runMonthlyDeferredRevenue, machine: runMonthlyDepreciation } as const;
const [IN, OUT] = ['2025-12-31', '2026-01-15'];

interface Subject { kind: Kind; id: string; name: string }
interface Books { f: Fixture; period: (month: string) => string; add: (kind: Kind, name: string, months?: number, total?: string) => Promise<Subject> }

async function books(): Promise<Books> {
  const f = await crearInquilino('MNE-001-1433 one charge', { pais: 'MX' });
  enterTenant(f.tenantId);
  const scope = { tenantId: f.tenantId, entityId: f.entityId };
  await seedPolicies(scope);
  await closeOverEarlierOpenPeriods(f);
  await createFiscalYear(f.entityId, 2025, new Date('2026-03-01T12:00:00Z'));
  for (const key of ['amortizacion_faltante_al_cierre', 'depreciacion_faltante_al_cierre']) await resolvePolicy(scope, key, 'bloquear', f.userId);
  const { rows } = await query<{ month: string; id: string }>(
    `SELECT CASE WHEN period_number = 13 THEN '13' ELSE to_char(start_date, 'YYYY-MM') END AS month, id FROM fiscal_periods WHERE entity_id = $1 AND end_date >= '2025-12-01' ORDER BY start_date DESC`,
    [f.entityId]);
  const periods = new Map(rows.map((r) => [r.month, r.id]));
  const category = await query<{ id: string }>(`SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Cómputo'`, [f.entityId]);
  const add = async (kind: Kind, name: string, months = 1, total = `${months * 1000}.0000`): Promise<Subject> => {
    if (kind === 'machine') {
      const { id } = (await crearActivo(f.entityId, {
        asset_name: name, category_id: category.rows[0].id, acquisition_date: '2025-12-01', acquisition_cost: total,
        useful_life_months: months, contabilizacion: 'ya_contabilizado',
      }, f.userId)) as unknown as { id: string };
      return { kind, id, name };
    }
    const [balance, result] = kind === 'prepaid' ? [f.roles.gasto_anticipado, f.cuentas['6120']] : [f.roles.ingreso_cobrado_por_anticipado, f.roles.ingreso];
    const { rows: [{ id }] } = await query<{ id: string }>(
      `INSERT INTO prepaid_expenses (entity_id, kind, description, total_amount, coverage_start_date, coverage_end_date,
         prepaid_account_id, expense_account_id, amortization_convention, origin, created_by)
       VALUES ($1, $2, $3, $4, '2025-12-01', $5, $6, $7, 'meses_completos', 'manual', $8) RETURNING id`,
      [f.entityId, kind === 'prepaid' ? 'prepaid_expense' : 'deferred_revenue', name, total, months === 1 ? '2025-12-31' : '2026-02-28', balance, result, f.userId]);
    return { kind, id, name };
  };
  return { f, period: (month) => periods.get(month)!, add };
}

interface Entry { id: string; number: string; date: string; period: string; root: string; sign: 1 | -1; amount: string; last: boolean }
/** Every entry a run posted for these subjects, with the mirrors that follow it, straight from the ledger. */
async function ledgerOf({ f }: Books): Promise<Map<string, Entry[]>> {
  const { rows } = await query<Entry & { subject: string }>(
    `WITH RECURSIVE chain AS (
       SELECT je.source_id AS subject, je.id AS root, je.fiscal_period_id AS period, je.id, je.entry_number AS number, je.entry_date, 1 AS sign, 0 AS depth, je.created_at AS born, je.total_debits::text AS amount
         FROM journal_entries je WHERE je.entity_id = $1 AND je.reverses_entry_id IS NULL AND je.source_type = ANY($2)
       UNION ALL
       SELECT chain.subject, chain.root, chain.period, m.id, m.entry_number, m.entry_date, -chain.sign, chain.depth + 1, chain.born, m.total_debits::text
         FROM chain JOIN journal_entries m ON m.reverses_entry_id = chain.id)
     SELECT subject, root, period, id, number, to_char(entry_date, 'YYYY-MM-DD') AS date, sign, amount,
            NOT EXISTS (SELECT 1 FROM journal_entries m WHERE m.reverses_entry_id = chain.id) AS last
       FROM chain ORDER BY born, root, depth`, [f.entityId, Object.values(SOURCE)]);
  const of = new Map<string, Entry[]>();
  for (const { subject, ...e } of rows) of.set(subject, [...(of.get(subject) ?? []), e]);
  return of;
}
/** The model, for the month whose periods are given: entries that stand, and entries held at its end. */
function model(entries: readonly Entry[] | undefined, periods: readonly string[], end: string) {
  const own = (entries ?? []).filter((e) => periods.includes(e.period));
  return {
    stand: own.filter((e) => e.last && e.sign === 1).length,
    held: own.filter((e) => e.date <= end).reduce((sum, e) => sum + e.sign, 0),
    lasts: own.filter((e) => e.last),
  };
}

const run = async (b: Books, month: string, kinds: readonly Kind[] = KINDS): Promise<string[]> => {
  enterTenant(b.f.tenantId);
  const said: string[] = [];
  for (const kind of kinds) for (const e of (await RUN[kind](b.f.entityId, b.period(month), b.f.userId)).errors) said.push(textIn(e, 'en'));
  return said;
};
/** The last entry of the first charge of the subject's month, or of its latest one. */
const lastOf = async (b: Books, s: Subject, which: 'first' | 'latest' = 'latest', month = '2025-12'): Promise<Entry> => {
  const periods = month === '2025-12' ? [b.period(month), b.period('13')] : [b.period(month)];
  const { lasts } = model((await ledgerOf(b)).get(s.id), periods, IN);
  return which === 'first' ? lasts[0] : lasts[lasts.length - 1];
};
const reverse = (b: Books, id: string, day: string) => reverseJournalEntry(id, b.f.userId, { reason: 'x', reversalDate: day });

/** A mirror with none of today's refusals: what the earlier version wrote. */
const mirrorAsBefore = (b: Books, id: string, day: string): Promise<string> => withTransaction(async (client) => {
  const { rows: [entry] } = await client.query<JournalEntry>('SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE', [id]);
  const { rows: lines } = await client.query<JournalEntryLine>('SELECT * FROM journal_entry_lines WHERE journal_entry_id = $1 ORDER BY line_number', [id]);
  const mirror = await createJournalEntry(b.f.entityId, day, 'reversing' as JournalEntryType, 'x', lines.map((l) => ({
    account_id: l.account_id, debit_amount: l.credit_amount, credit_amount: l.debit_amount, description: 'x',
  })), b.f.userId, { autoPost: true, client, reference: entry.entry_number, isReversal: true, reversesEntryId: id });
  await client.query('UPDATE journal_entries SET reversed_by_entry_id = $1 WHERE id = $2', [mirror.id, id]);
  return mirror.id;
});
/** The month run again as the earlier version did: a new entry, and the row of the reversed one names it from now on. */
const replaceAsBefore = (b: Books, s: { kind: Kind | 'roll'; id: string }, root: string): Promise<string> => withTransaction(async (client: pg.PoolClient) => {
  const { rows: [entry] } = await client.query<JournalEntry>('SELECT * FROM journal_entries WHERE id = $1', [root]);
  const { rows: lines } = await client.query<JournalEntryLine>('SELECT * FROM journal_entry_lines WHERE journal_entry_id = $1 ORDER BY line_number', [root]);
  const next = await createJournalEntry(b.f.entityId, IN, entry.entry_type, entry.description ?? 'x', lines.map((l) => ({
    account_id: l.account_id, debit_amount: l.debit_amount, credit_amount: l.credit_amount, description: 'x',
  })), b.f.userId, { autoPost: true, client, sourceType: SOURCE[s.kind], sourceId: s.id, fiscalPeriodId: b.period('2025-12') });
  const moved = await client.query(`UPDATE ${TABLE[s.kind]} SET journal_entry_id = $1, fiscal_period_id = $3 WHERE journal_entry_id = $2`, [next.id, root, b.period('2025-12')]);
  expect(moved.rowCount).toBe(s.kind === 'roll' ? 2 : 1);
  return next.id;
});
/** The month charged in period 13, as the version before its refusal charged it. */
async function chargeIn13(b: Books): Promise<void> {
  const [december, thirteen] = [b.period('2025-12'), b.period('13')];
  await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1`, [december]);
  await query(`UPDATE fiscal_periods SET period_type = 'regular' WHERE id = $1`, [thirteen]);
  expect(await run(b, '13')).toEqual([]);
  await query(`UPDATE fiscal_periods SET period_type = 'adjustment' WHERE id = $1`, [thirteen]);
  await query(`UPDATE fiscal_periods SET status = 'open' WHERE id = $1`, [december]);
}

async function cli(b: Books, command: readonly string[]) {
  const plain = (s: string): string => s;
  const said = { out: '', err: '', codes: [] as number[], refused: [] as string[] };
  const deps = {
    palette: { dim: plain, bold: plain, cyan: plain, red: plain, green: plain, yellow: plain },
    shutdown: (code: number) => { said.codes.push(code); },
    reportError: (e: unknown) => { said.refused.push((e as AppError).messageKey?.key ?? (e as Error).message); },
  };
  const program = new Command('mnemosine').exitOverride();
  registerPrepaidCommand(program, deps as never);
  registerDeferredRevenueCommand(program, deps);
  const { rows } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [b.f.userId]);
  const spies = [
    vi.spyOn(process.stdout, 'write').mockImplementation((x) => { said.out += String(x); return true; }),
    vi.spyOn(console, 'log').mockImplementation((...x: unknown[]) => { said.out += `${x.join(' ')}\n`; }),
    vi.spyOn(process.stderr, 'write').mockImplementation((x) => { said.err += String(x); return true; }),
  ];
  try {
    await program.parseAsync([...command, '-t', b.f.tenantId, '-e', b.f.entityId, '-u', rows[0].email], { from: 'user' });
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return said;
}

/** The names each preview offers for December, and those it says the run stops on. */
async function preview(b: Books): Promise<{ offered: Set<string>; stopped: Set<string> }> {
  enterTenant(b.f.tenantId);
  const plan = await planDeDepreciacion(b.f.entityId, b.period('2025-12'));
  const offered = plan.renglones.map((r) => r.asset_name);
  const stopped = plan.omitidos.filter((o) => (o.motivo as string) === 'unproven_charge').map((o) => o.asset_name);
  for (const command of ['prepaid', 'deferred-revenue']) {
    const said = await cli(b, [command, 'run', '--period', 'December 2025', '--dry-run']);
    expect(said.refused).toEqual([]);
    offered.push(...(said.out.match(/#\d+#/g) ?? []));
    const lines = said.err.split('\n').filter((l) => l.includes('cannot be proven'));
    stopped.push(...lines.flatMap((l) => l.match(/#\d+#/g) ?? []));
    expect(said.codes, `${command}: ${said.err}`).toEqual([lines.length > 0 ? 4 : 0]);
  }
  const name = (x: string): string => /#\d+#/.exec(x)?.[0] ?? x;
  return { offered: new Set(offered.map(name)), stopped: new Set(stopped.map(name)) };
}
/** What the boxes of the month say of each subject, by name. */
async function boxRows(b: Books, month = '2025-12'): Promise<Map<string, RenglonOfensor>> {
  enterTenant(b.f.tenantId);
  const rows = new Map<string, RenglonOfensor>();
  for (const kind of KINDS) {
    const explained = await explainCloseCheck(b.f.entityId, b.period(month), BOX[kind], { limit: 10_000 });
    for (const r of explained.renglones) if (r.description ?? r.asset_name) rows.set(String(r.description ?? r.asset_name), r);
  }
  return rows;
}

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a run that waited for a reversal decides again once it has the lock', () => {
  /** Charged in period 13, reversed inside December: every subject owes its December and two months more. */
  const owing = async () => {
    const b = await books();
    const subjects: Subject[] = [];
    for (const kind of KINDS) subjects.push(await b.add(kind, `Three months ${kind}`, 3));
    await chargeIn13(b);
    const mirrors: Record<string, string> = {};
    for (const s of subjects) mirrors[s.id] = (await reverse(b, (await lastOf(b, s)).id, IN)).id;
    return { b, subjects, mirrors };
  };
  const wait = () => new Promise((done) => { setTimeout(done, 1_500); });
  const decemberOnce = async (b: Books, subjects: Subject[], how: string) => {
    const ledger = await ledgerOf(b);
    for (const s of subjects) {
      expect(model(ledger.get(s.id), [b.period('2025-12'), b.period('13')], IN), `${s.kind}, ${how}`).toMatchObject({ stand: 1, held: 1 });
    }
  };

  it('the reversal first, the run first, or both as they come: December is charged once', async () => {
    // The reversal first: the instalment of period 13 is back, and December is not posted beside it.
    {
      const { b, subjects, mirrors } = await owing();
      let runs: Promise<unknown> = Promise.resolve();
      await withTransaction(async (client) => {
        for (const s of subjects) {
          const { rows: [m] } = await client.query<JournalEntry>('SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE', [mirrors[s.id]]);
          await reverseWithinTransaction(client, m, b.f.userId, 'x', IN);
        }
        runs = Promise.all(KINDS.map((kind) => run(b, '2025-12', [kind])));
        await wait();
      });
      expect(await runs).toEqual([[], [], []]);
      await decemberOnce(b, subjects, 'the reversal first');
      for (const month of ['2026-01', '2026-02']) expect(await run(b, month)).toEqual([]);
      for (const [, entries] of await ledgerOf(b)) expect(entries.reduce((sum, e) => sum + e.sign, 0)).toBe(3);
    }
    // The run first: the reversal is refused, and December stands alone.
    {
      const { b, subjects, mirrors } = await owing();
      const started: Array<Promise<unknown>> = [];
      await withTransaction(async (client) => {
        await client.query('SELECT 1 FROM entity_sequences WHERE entity_id = $1 FOR UPDATE', [b.f.entityId]);
        started.push(...KINDS.map((kind) => run(b, '2025-12', [kind])));
        await wait();
        started.push(...subjects.map((s) => reverse(b, mirrors[s.id], IN)));
        await wait();
      });
      expect((await Promise.allSettled(started)).map((o) => o.status)).toEqual([...KINDS.map(() => 'fulfilled'), ...KINDS.map(() => 'rejected')]);
      await decemberOnce(b, subjects, 'the run first');
    }
    // Two runs and a first reversal at once end, and leave one charge or none.
    {
      const { b, subjects } = await owing();
      expect(await run(b, '2025-12')).toEqual([]);
      const live = await Promise.all(subjects.map((s) => lastOf(b, s)));
      await Promise.allSettled([
        ...live.map((e) => reverse(b, e.id, IN)), ...KINDS.map((k) => run(b, '2025-12', [k])), ...KINDS.map((k) => run(b, '2026-01', [k])),
      ]);
      expect(await run(b, '2025-12')).toEqual([]);
      await decemberOnce(b, subjects, 'as they come');
    }
  }, 300_000);
});

describe('a charge returned after its month', () => {
  let b: Books;
  const subjects: Subject[] = [];
  beforeAll(async () => {
    b = await books();
    for (const [i, kind] of KINDS.entries()) for (const [j, months] of [1, 3].entries()) subjects.push(await b.add(kind, `#${2 * i + j}#`, months));
    expect(await run(b, '2025-12')).toEqual([]);
  }, 240_000);

  it('is not offered nor posted again, and the box names the return; corrected at its date, it is replaced once', async () => {
    for (const s of subjects) await reverse(b, (await lastOf(b, s)).id, OUT);
    expect(await preview(b)).toEqual({ offered: new Set(), stopped: new Set() });
    const before = await ledgerOf(b);
    expect(await run(b, '2025-12')).toEqual([]);
    expect(await ledgerOf(b)).toEqual(before);
    const rows = await boxRows(b);
    for (const s of subjects) expect(rows.get(s.name), s.name).toMatchObject({ after: 'reversed', entry_date: OUT, reverse_on: OUT });
    const { checklist } = await getPeriodCloseStatus(b.period('2025-12'), b.f.entityId);
    for (const kind of KINDS) expect(checklist.find((i) => i.codigo === BOX[kind])).toMatchObject({ is_complete: false, severity: 'blocking' });

    // Corrected at its date and reversed inside the month, it is replaced once.
    for (const s of subjects) await reverse(b, (await reverse(b, (await lastOf(b, s)).id, OUT)).id, IN);
    expect((await preview(b)).offered).toEqual(new Set(subjects.map((s) => s.name)));
    for (let again = 0; again < 2; again++) expect(await run(b, '2025-12')).toEqual([]);
    const ledger = await ledgerOf(b);
    for (const s of subjects) {
      expect(model(ledger.get(s.id), [b.period('2025-12')], IN)).toMatchObject({ stand: 1, held: 1 });
      expect(ledger.get(s.id)!.filter((e) => e.id === e.root)).toHaveLength(2);
    }
    expect(await boxRows(b)).toEqual(new Map());
  }, 240_000);
});

describe('a chain replaced by the earlier version, after the upgrade', () => {
  it('its entry in force without a row stops the run of any month, the cancellation and the disposal', async () => {
    const b = await books();
    const subjects: Subject[] = [];
    for (const [i, kind] of KINDS.entries()) for (const [j, months] of [1, 3].entries()) subjects.push(await b.add(kind, `#${2 * i + j}#`, months));
    expect(await run(b, '2025-12')).toEqual([]);
    const first = new Map<string, string>();
    for (const s of subjects) {
      // Posted, reversed, posted again, the second reversed, and the first put back.
      const a = (await lastOf(b, s)).id;
      const mirror = await mirrorAsBefore(b, a, IN);
      await mirrorAsBefore(b, await replaceAsBefore(b, s, a), IN);
      first.set(s.id, await mirrorAsBefore(b, mirror, IN));
    }
    const names = new Set(subjects.map((s) => s.name));
    expect(await preview(b)).toEqual({ offered: new Set(), stopped: names });
    const before = await ledgerOf(b);
    const number = (s: Subject): string => before.get(s.id)!.find((e) => e.id === first.get(s.id))!.number;
    const said = await run(b, '2025-12');
    expect(said).toHaveLength(subjects.length);
    for (const s of subjects) expect(said.filter((x) => x.includes(number(s)) && x.includes(`dated ${IN}`)), s.name).toHaveLength(1);
    const rows = await boxRows(b);
    for (const s of subjects) expect(rows.get(s.name), s.name).toMatchObject({ after: 'unproven', entry: number(s), reverse_on: IN });
    // The months after it wait too: a last month takes what is left, and what is left is not proven.
    expect(await run(b, '2026-01')).toHaveLength(3);
    expect(await ledgerOf(b)).toEqual(before);

    const refusal = (act: Promise<unknown>) => act.then(() => 'nothing', (e: AppError) => (e.messageKey as KeyedText).key);
    const [prepaid, deferred, machine] = [1, 3, 5].map((i) => subjects[i]);
    const { rows: [{ asset_number }] } = await query<{ asset_number: string }>('SELECT asset_number FROM fixed_assets WHERE id = $1', [machine.id]);
    expect([
      await refusal(cancelSchedule(b.f.entityId, 'prepaid_expense', prepaid.id, IN, 'x', b.f.userId)),
      await refusal(cancelSchedule(b.f.entityId, 'deferred_revenue', deferred.id, IN, 'x', b.f.userId, { disposition: 'recognize' })),
      await refusal(disposeAsset(b.f.entityId, asset_number, IN, 'x', b.f.userId)),
    ]).toEqual(Array(3).fill('error.VALIDATION_ERROR.instalment_unproven'));

    // The way out it names: that entry reversed on that day, and the month run.
    for (const s of subjects) await reverse(b, first.get(s.id)!, IN);
    for (const month of ['2025-12', '2026-01', '2026-02']) expect(await run(b, month)).toEqual([]);
    const after = await ledgerOf(b);
    for (const [i, s] of subjects.entries()) {
      expect(model(after.get(s.id), [b.period('2025-12')], IN)).toMatchObject({ stand: 1, held: 1 });
      expect(after.get(s.id)!.reduce((sum, e) => sum + e.sign, 0), s.name).toBe(i % 2 === 0 ? 1 : 3);
    }
    expect(await boxRows(b)).toEqual(new Map());
  }, 300_000);
});

describe('a cancellation or a disposal proposed before an entry of its subject was put back or taken out', () => {
  const LEAVES = '2026-01-20';
  const keyOf = (act: Promise<unknown>): Promise<string> => act.then(() => 'approved', (e: AppError) => e.messageKey?.key ?? e.message);
  const wait = () => new Promise((done) => { setTimeout(done, 1_500); });
  const GONE = { prepaid: 'cancelled', deferred: 'cancelled', machine: 'disposed' } as const;
  const STALE = {
    prepaid: 'error.RESOURCE_ALREADY_EXISTS.accrual_schedule.cancel_draft_stale', deferred: 'error.RESOURCE_ALREADY_EXISTS.accrual_schedule.cancel_draft_stale',
    machine: 'error.RESOURCE_ALREADY_EXISTS.asset.dispose_draft_stale',
  } as const;

  const propose = async (b: Books, s: Subject): Promise<string> => {
    enterTenant(b.f.tenantId);
    if (s.kind !== 'machine') {
      const [kind, options] = s.kind === 'prepaid' ? ['prepaid_expense', {}] as const : ['deferred_revenue', { disposition: 'recognize' }] as const;
      return (await cancelSchedule(b.f.entityId, kind, s.id, LEAVES, 'It ended', b.f.userId, options)).draft_id;
    }
    const { rows: [{ asset_number }] } = await query<{ asset_number: string }>('SELECT asset_number FROM fixed_assets WHERE id = $1', [s.id]);
    return (await disposeAsset(b.f.entityId, asset_number, LEAVES, 'It ended', b.f.userId)).draft_id;
  };
  const approve = async (b: Books, draft: string) => {
    enterTenant(b.f.tenantId);
    const { rows: [{ email }] } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [b.f.userId]);
    return approveDraft({
      tenantId: b.f.tenantId, entityId: b.f.entityId, entityName: 'MNE-001-1433', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
    }, draft, { userId: b.f.userId, email });
  };
  /** What a refusal must leave as it was: the draft, the subject, and every entry of the entity. */
  const state = async (b: Books, s: Subject, draft: string) => (await query<{ draft: string; subject: string; entries: string }>(
    `SELECT (SELECT status FROM ai_drafts WHERE id = $1) AS draft, (SELECT count(*) FROM journal_entries WHERE entity_id = $3)::text AS entries,
            COALESCE((SELECT status FROM prepaid_expenses WHERE id = $2), (SELECT status FROM fixed_assets WHERE id = $2)) AS subject`, [draft, s.id, b.f.entityId])).rows[0];
  /** What left the account the subject is carried on, or came to it, from its charges and its end: its whole worth and no more. */
  const moved = async (b: Books, s: Subject, draft: string): Promise<number> => Number((await query<{ out: string }>(
    `WITH RECURSIVE own AS (
       SELECT id FROM journal_entries WHERE entity_id = $1 AND (source_id = $2 OR id = (SELECT journal_entry_id FROM ai_drafts WHERE id = $3))
       UNION ALL SELECT m.id FROM own JOIN journal_entries m ON m.reverses_entry_id = own.id)
     SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::text AS out
       FROM own JOIN journal_entry_lines l ON l.journal_entry_id = own.id
      WHERE l.account_id IN (SELECT prepaid_account_id FROM prepaid_expenses WHERE id = $2 UNION ALL SELECT asset_account_id FROM fixed_assets WHERE id = $2
        UNION ALL SELECT accumulated_depreciation_account_id FROM fixed_assets WHERE id = $2)`, [b.f.entityId, s.id, draft])).rows[0].out);
  const WHOLE = { prepaid: -1, deferred: 1, machine: -1 } as const;
  const subjectsOf = async (b: Books, months: number): Promise<Subject[]> => {
    const subjects: Subject[] = [];
    for (const kind of KINDS) subjects.push(await b.add(kind, `The ${kind}`, months));
    expect(await run(b, '2025-12')).toEqual([]);
    return subjects;
  };
  /** Charged, returned in January, charged again as the earlier version did, and that one returned in December: nothing stands. The mirror to undo. */
  const replaced = async (b: Books, s: Subject): Promise<string> => {
    const first = (await lastOf(b, s)).id;
    const mirror = await mirrorAsBefore(b, first, OUT);
    await mirrorAsBefore(b, await replaceAsBefore(b, s, first), IN);
    return mirror;
  };

  it('put back in between, the approval is refused with the amount unchanged and names the entry; reversed, it is approved', async () => {
    const b = await books();
    for (const s of await subjectsOf(b, 1)) {
      const mirror = await replaced(b, s);
      const draft = await propose(b, s);
      const back = await reverse(b, mirror, OUT);
      const before = await state(b, s, draft);
      const said: AppError = await approve(b, draft).then(() => { throw new Error(`${s.kind} was approved`); }, (e: AppError) => e);
      expect(said.messageKey, s.kind).toMatchObject({ key: 'error.VALIDATION_ERROR.instalment_unproven', params: { entry: back.entry_number } });
      expect(await state(b, s, draft), s.kind).toEqual(before);
      expect(before).toMatchObject({ draft: 'pending_review' });
      await reverse(b, back.id, String(said.messageKey?.params?.date));
      expect(await keyOf(approve(b, draft)), s.kind).toBe('approved');
      expect(await state(b, s, draft)).toMatchObject({ draft: 'approved', subject: GONE[s.kind] });
      expect(await moved(b, s, draft), s.kind).toBe(1000 * WHOLE[s.kind]);
    }
  }, 300_000);

  it('with nothing put back, the same draft is approved', async () => {
    const b = await books();
    for (const s of await subjectsOf(b, 1)) {
      await replaced(b, s);
      const draft = await propose(b, s);
      expect(await keyOf(approve(b, draft)), s.kind).toBe('approved');
      expect(await moved(b, s, draft), s.kind).toBe(1000 * WHOLE[s.kind]);
    }
  }, 300_000);

  it.each(['put back', 'taken out'] as const)('%s while the approval waits for it, the approval reads it and is refused', async (how) => {
    const b = await books();
    for (const s of await subjectsOf(b, how === 'put back' ? 1 : 3)) {
      const entry = how === 'put back' ? await replaced(b, s) : (await lastOf(b, s)).id;
      const draft = await propose(b, s);
      let approval: Promise<string> = Promise.resolve('');
      await withTransaction(async (client) => {
        // The reversal has the subject, and not yet the number of its entry, when the approval begins.
        const table = s.kind === 'machine' ? 'fixed_assets' : 'prepaid_expenses';
        await client.query(`SELECT id FROM ${table} WHERE id = $1 AND entity_id = $2 FOR UPDATE`, [s.id, b.f.entityId]);
        approval = keyOf(approve(b, draft));
        await wait();
        const { rows: [e] } = await client.query<JournalEntry>('SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE', [entry]);
        await reverseWithinTransaction(client, e, b.f.userId, 'x', how === 'put back' ? OUT : IN);
      });
      expect(await approval, s.kind).toBe(how === 'put back' ? 'error.VALIDATION_ERROR.instalment_unproven' : STALE[s.kind]);
      expect(await state(b, s, draft), s.kind).toMatchObject({ draft: 'pending_review' });
    }
  }, 300_000);

  it('approved first, the entry is not put back: not after it, nor when it waited for the approval', async () => {
    const b = await books();
    const [atOnce, after] = [await subjectsOf(b, 1), [] as Subject[]];
    for (const kind of KINDS) after.push(await b.add(kind, `Another ${kind}`));
    expect(await run(b, '2025-12')).toEqual([]);
    for (const s of [...atOnce, ...after]) {
      const mirror = after.includes(s) ? (await reverse(b, (await lastOf(b, s)).id, IN)).id : await replaced(b, s);
      const draft = await propose(b, s);
      const started: Array<Promise<string>> = [];
      if (after.includes(s)) started.push(Promise.resolve(await keyOf(approve(b, draft))), keyOf(reverse(b, mirror, OUT)));
      else {
        await withTransaction(async (client) => {
          await client.query('SELECT 1 FROM entity_sequences WHERE entity_id = $1 FOR UPDATE', [b.f.entityId]);
          started.push(keyOf(approve(b, draft)));
          await wait();
          started.push(keyOf(reverse(b, mirror, OUT)));
          await wait();
        });
      }
      expect(await Promise.all(started), s.name).toEqual(['approved', `error.MONTH_NOT_PUT_BACK.${GONE[s.kind]}`]);
      expect(await moved(b, s, draft), s.name).toBe(1000 * WHOLE[s.kind]);
      // An asset brought back takes its instalment back too.
      if (s.kind !== 'machine') continue;
      const { rows: [{ asset_number }] } = await query<{ asset_number: string }>('SELECT asset_number FROM fixed_assets WHERE id = $1', [s.id]);
      await restoreDisposedAsset(b.f.entityId, asset_number, 'Back in use', b.f.userId);
      expect(await keyOf(reverse(b, mirror, OUT)), s.name).toBe('approved');
    }
  }, 300_000);
});

describe('every order of charge, return and replacement, against the entries', () => {
  // `i` is a reversal dated inside December, `o` one dated after it. The first charge takes `a`; when that
  // leaves it out, the earlier version may have replaced it: the second takes `second`, and the first one more, `then`.
  const WORDS = ['', 'i', 'o', 'ii', 'io', 'oi', 'oo', 'iii', 'ooi', 'oii'];
  const CASES = WORDS.flatMap((a) => [
    { a, replaced: false, second: '', then: '' },
    ...(a.length === 1 ? ['', 'i', 'o'].flatMap((second) => ['', 'i', 'o'].map((then) => ({ a, replaced: true, second, then }))) : []),
  ]);

  it.each(['2025-12', '13'] as const)('charged in %s: one charge at most, the preview is the run, and what each box says leads out', async (place) => {
    const b = await books();
    const subjects: Array<Subject & { says: string }> = [];
    for (const [i, c] of CASES.entries()) {
      for (const [k, kind] of KINDS.entries()) {
        subjects.push({ ...await b.add(kind, `#${KINDS.length * i + k}#`, i % 2 === 0 ? 1 : 3), says: JSON.stringify([kind, c]) });
      }
    }
    if (place === '13') await chargeIn13(b);
    else expect(await run(b, place)).toEqual([]);
    const charged = await ledgerOf(b);
    const days = { i: IN, o: OUT } as Record<string, string>;
    for (const [n, s] of subjects.entries()) {
      const c = CASES[Math.floor(n / KINDS.length)];
      const root = charged.get(s.id)![0].id;
      let last = root;
      for (const day of c.a) last = await mirrorAsBefore(b, last, days[day]);
      if (!c.replaced) continue;
      let second = await replaceAsBefore(b, s, root);
      for (const day of c.second) second = await mirrorAsBefore(b, second, days[day]);
      for (const day of c.then) last = await mirrorAsBefore(b, last, days[day]);
    }

    const december = [b.period('2025-12'), b.period('13')];
    /** One round: the preview, the box and the run of December, each against the model. */
    const round = async (at: string): Promise<Map<string, RenglonOfensor>> => {
      const [before, { offered, stopped }] = [await ledgerOf(b), await preview(b)];
      await run(b, '2025-12');
      const after = await ledgerOf(b);
      const rows = await boxRows(b);
      for (const s of subjects) {
        const say = `${at}: ${s.says}`;
        const [was, is] = [before, after].map((l) => model(l.get(s.id), december, IN));
        const posted = after.get(s.id)!.length - before.get(s.id)!.length;
        const owed = was.stand === 0 && was.held === 0;
        expect([posted, offered.has(s.name)], say).toEqual(owed && !stopped.has(s.name) ? [1, true] : [0, false]);
        // Nothing owed is stopped but for an anomaly of another entry of the subject; here all are of December.
        if (was.stand + Math.abs(was.held) > 0) expect(is, say).toEqual(was);
        // The box is silent on a right month, and only there.
        const right = is.stand === 1 && is.held === 1;
        const row = rows.get(s.name);
        if (row === undefined) expect(right, say).toBe(true);
        else if (right) expect(row.after, say).toBe('unproven');
        else expect(row.after, say).toMatch(/^(put_back|reversed|unproven)$/);
      }
      return rows;
    };

    // What the box names is done, by the doors of today, until nothing is named.
    let rows = await round('after the upgrade');
    for (let step = 1; rows.size > 0; step++) {
      expect(step, JSON.stringify([...rows])).toBeLessThan(9);
      const byNumber = new Map([...(await ledgerOf(b)).values()].flat().map((e) => [e.number, e]));
      for (const row of rows.values()) {
        const named = byNumber.get(String(row.entry))!;
        // A later date is corrected at that date; the rest, on the day it says.
        await reverse(b, named.id, String(row.reverse_on ?? row.entry_date));
      }
      rows = await round(`step ${step}`);
    }
    for (const month of ['2026-01', '2026-02']) expect(await run(b, month)).toEqual([]);
    const total = await ledgerOf(b);
    for (const [n, s] of subjects.entries()) {
      expect(total.get(s.id)!.reduce((sum, e) => sum + e.sign, 0), s.says).toBe(Math.floor(n / KINDS.length) % 2 === 0 ? 1 : 3);
    }
  }, 600_000);

  it.each([77])('sequence %s: what an earlier version could leave in December and January leads out, to the cent', async (start) => {
    const b = await books();
    let seed = start;
    const next = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const subjects: Array<Subject & { total: string; done: string[] }> = [];
    for (let i = 0; i < 48; i++) {
      const [months, total] = i % 2 === 0 ? [1, '1000.0000'] : [3, '3000.0100'];
      subjects.push({ ...await b.add(KINDS[i % 3], `#${i}#`, months, total), total, done: [] });
    }
    if (start % 2 === 1) await chargeIn13(b);
    else expect(await run(b, '2025-12')).toEqual([]);
    expect(await run(b, '2026-01')).toEqual([]);
    const MONTHS = {
      '2025-12': { periods: [b.period('2025-12'), b.period('13')], end: IN, days: [IN, OUT, '2026-02-10'] },
      '2026-01': { periods: [b.period('2026-01')], end: '2026-01-31', days: ['2026-01-31', '2026-02-10', IN] },
    } as const;
    for (const [i, s] of subjects.entries()) {
      for (let n = next(6); n > 0; n--) {
        const month = i % 2 === 1 && next(3) === 0 ? '2026-01' : '2025-12';
        const { lasts } = model((await ledgerOf(b)).get(s.id), MONTHS[month].periods, MONTHS[month].end);
        const pick = lasts[next(lasts.length)];
        const day = MONTHS[month].days[next(3)];
        const { rowCount } = await query(`SELECT 1 FROM ${TABLE[s.kind]} WHERE journal_entry_id = $1`, [pick.root]);
        const again = pick.sign === -1 && rowCount === 1 && month === '2025-12' && next(2) === 0;
        s.done.push(again ? 'replaced' : `${month} ${pick.number} on ${day}`);
        await (again ? replaceAsBefore(b, s, pick.root) : mirrorAsBefore(b, pick.id, day));
      }
    }
    for (let step = 0, named = 1; named > 0; step++) {
      expect(step).toBeLessThan(14);
      named = 0;
      for (const month of ['2025-12', '2026-01'] as const) {
        const [before, seen] = [await ledgerOf(b), month === '2025-12' ? await preview(b) : null];
        await run(b, month);
        const after = await ledgerOf(b);
        for (const s of subjects) {
          const was = model(before.get(s.id), MONTHS[month].periods, MONTHS[month].end);
          const say = `step ${step}, ${month}, ${s.kind} ${s.name}: ${JSON.stringify(s.done)}`;
          const posted = (after.get(s.id)?.length ?? 0) - (before.get(s.id)?.length ?? 0);
          expect(posted, say).toBeLessThanOrEqual(was.stand > 0 || was.held !== 0 ? 0 : 1);
          if (seen) expect(seen.offered.has(s.name), say).toBe(posted === 1);
        }
        const numbers = new Map([...after.values()].flat().map((e) => [e.number, e]));
        for (const row of (await boxRows(b, month)).values()) {
          if (!row.entry) continue;
          named++;
          // The door takes what the box names, whatever it is.
          await reverse(b, numbers.get(String(row.entry))!.id, String(row.reverse_on));
        }
      }
    }
    expect(await run(b, '2026-02')).toEqual([]);
    const ledger = await ledgerOf(b);
    for (const s of subjects) {
      const charged = ledger.get(s.id)!.reduce((sum, e) => sum + e.sign * Math.round(Number(e.amount) * 100), 0);
      expect(charged, `${s.kind} ${JSON.stringify(s.done)}`).toBe(Math.round(Number(s.total) * 100));
    }
  }, 900_000);

  it('any reversal the door takes, in any order, with the run in between', async () => {
    const b = await books();
    const subjects: Subject[] = [];
    for (let i = 0; i < 36; i++) subjects.push(await b.add(KINDS[i % 3], `#${i}#`, i % 2 === 0 ? 1 : 3));
    const december = [b.period('2025-12'), b.period('13')];
    await chargeIn13(b);
    // A fixed sequence, so a failure is found again.
    let seed = 1433;
    const next = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    for (let step = 0; step < 14; step++) {
      for (const s of subjects) {
        if (next(3) === 0) continue;
        const { lasts } = model((await ledgerOf(b)).get(s.id), december, IN);
        // The door may refuse; what it takes must leave the month told apart.
        await reverse(b, lasts[next(lasts.length)].id, next(2) === 0 ? IN : OUT).catch((e: AppError) => expect(e.code).toBe('MONTH_NOT_PUT_BACK'));
      }
      const [before, { offered }] = [await ledgerOf(b), await preview(b)];
      await run(b, '2025-12');
      const [after, rows] = [await ledgerOf(b), await boxRows(b)];
      for (const s of subjects) {
        const [was, is] = [before, after].map((l) => model(l.get(s.id), december, IN));
        const say = `step ${step}, ${s.name} ${s.kind}: ${JSON.stringify([was, is])}`;
        const owed = was.stand === 0 && was.held === 0;
        expect([after.get(s.id)!.length - before.get(s.id)!.length, offered.has(s.name)], say).toEqual(owed ? [1, true] : [0, false]);
        expect(is.stand, say).toBeLessThanOrEqual(1);
        expect(rows.has(s.name), say).toBe(!(is.stand === 1 && is.held === 1));
      }
    }
  }, 600_000);
});

describe('the benefit accrual, one entry for the whole roll', () => {
  const roll = async () => {
    const b = await books();
    await keepDailySalaryDivisor365(b.f);
    for (const n of [1, 2]) {
      await query(
        `INSERT INTO employees (tenant_id, entity_id, employee_number, first_name, last_name, hire_date, country_code, rfc, annual_salary, salary_type, currency_code, status)
         VALUES ($1, $2, $3, 'Prueba', 'Devengo', '2021-03-10', 'MX', 'XAXX010101000', '365000.00', 'salary', 'MXN', 'active')`,
        [b.f.tenantId, b.f.entityId, `E-${n}`]);
    }
    const december = b.period('2025-12');
    return {
      b, december,
      accrue: () => runMonthlyProvisions(b.f.entityId, december, b.f.userId),
      plan: () => planMonthlyProvisions(b.f.entityId, december),
      month: async () => model((await ledgerOf(b)).get(december), [december], IN),
      explained: async () => (await explainCloseCheck(b.f.entityId, december, 'benefits-accrued')).renglones,
    };
  };

  it('returned after its month it is not accrued again; reversed inside it, it is, once', async () => {
    const { b, accrue, plan, month, explained } = await roll();
    const { journalEntryId } = await accrue();
    const later = await reverse(b, journalEntryId!, OUT);
    expect(await plan()).toMatchObject({ rows: [], errors: [], skipped: [{ reason: 'returned-later' }, { reason: 'returned-later' }] });
    expect(await accrue()).toMatchObject({ processed: 0, journalEntryId: null, errors: [] });
    expect(await explained()).toMatchObject(Array(2).fill({ after: 'reversed', entry_date: OUT, reverse_on: OUT }));
    await reverse(b, (await reverse(b, later.id, OUT)).id, IN);
    expect((await plan()).rows).toHaveLength(2);
    expect(await accrue()).toMatchObject({ processed: 2 });
    expect(await accrue()).toMatchObject({ processed: 0 });
    expect(await month()).toMatchObject({ stand: 1, held: 1 });
  }, 240_000);

  it('put back while the run waits, nothing is posted beside it', async () => {
    const { b, accrue, month } = await roll();
    const mirror = await reverse(b, (await accrue()).journalEntryId!, IN);
    let waiting: Promise<string> = Promise.resolve('');
    await withTransaction(async (client) => {
      const { rows: [m] } = await client.query<JournalEntry>('SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE', [mirror.id]);
      await reverseWithinTransaction(client, m, b.f.userId, 'x', IN);
      waiting = accrue().then(() => 'posted', (e: AppError) => (e.messageKey as KeyedText).key);
      await new Promise((done) => { setTimeout(done, 1_500); });
    });
    expect(await waiting).toBe('error.VALIDATION_ERROR.provisions.month_changed');
    expect(await accrue()).toMatchObject({ processed: 0, errors: [] });
    expect(await month()).toMatchObject({ stand: 1, held: 1 });
  }, 240_000);

  it('replaced by the earlier version and put back, the month stops and names the entry', async () => {
    const { b, december, accrue, plan, month, explained } = await roll();
    const first = (await accrue()).journalEntryId!;
    const mirror = await mirrorAsBefore(b, first, IN);
    await mirrorAsBefore(b, await replaceAsBefore(b, { kind: 'roll', id: december }, first), IN);
    const back = await mirrorAsBefore(b, mirror, IN);
    const { rows: [{ entry_number }] } = await query<{ entry_number: string }>('SELECT entry_number FROM journal_entries WHERE id = $1', [back]);
    const { rows, errors } = await plan();
    expect([rows, errors.map((e) => textIn(e, 'en').includes(`Reverse ${entry_number} dated ${IN}`))]).toEqual([[], [true]]);
    expect(await accrue()).toMatchObject({ processed: 0, journalEntryId: null });
    expect(JSON.stringify(await explained())).toContain(entry_number);
    expect(await month()).toMatchObject({ stand: 1, held: 1 });
    await reverse(b, back, IN);
    expect(await accrue()).toMatchObject({ processed: 2, errors: [] });
    expect(await month()).toMatchObject({ stand: 1, held: 1 });
  }, 240_000);
});
