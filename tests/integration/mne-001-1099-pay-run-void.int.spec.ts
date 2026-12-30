import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase, query, withTransaction } from '../../src/database/connection.js';
import { entityScope, type EntityScope } from '../../src/database/scope.js';
import { resolveEntity } from '../../src/ai/context.js';
import { approveDraft, resolveReviewer } from '../../src/ai/draft-service.js';
import { registerPayRunCommand } from '../../src/cli/pay-run-command.js';
import { drainAttestations, reverseJournalEntry, voidJournalEntryInTx } from '../../src/services/accounting/posting.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { approvePayRun, calculatePayRun, createPayRun, markPayRunPaid } from '../../src/services/payroll/common/pay-run-service.js';
import { draftPayRunEntry, postPayRunEntry } from '../../src/services/payroll/common/gl-posting-service.js';
import { paidOverProvisionsIn } from '../../src/services/payroll/common/benefit-payment.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { emptyReading, loadCensus } from '../../src/services/sat-census/census.js';
import { reconcileCensus } from '../../src/services/sat-census/reconcile.js';
import { voidPayRun, type VoidShown } from '../../src/services/payroll/common/pay-run-void.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { PAY_RUN_TYPES } from '../../src/database/enums.js';
import { LANGUAGES, resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { encrypt } from '../../src/utils/encryption.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { TYPED, whileBlocked } from './helpers/typed-ids.js';

// ============================================================
// MNE-001-1099 (#1416) · A PAY RUN NOT YET PAID IS VOIDED WHOLE
//
// Only `ptu void` wrote `voided`: any other run approved by mistake stayed in
// the ledger, in the employer's quotas of the month and in the yearly caps.
// `pay-run void` undoes it whole, and refuses, by key, what would leave
// something outside.
//
// The quotas of the two workers are not worked by hand here: what is held is
// that the month-end row equals the approved runs that stay, to the cent.
// Synthetic data.
// ============================================================

let f: Fixture;
let scope: EntityScope;
let email: string;
let schedule: string;
const worker: string[] = [];
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };

interface CliResult { exitCode?: number; out: string; err: string; asked: string[] }
/** `answer`: what the person says, or what happens while they think and then what they say. */
async function cli(argv: string[], answer?: boolean | ((asked: string[]) => Promise<boolean>), entityId = f.entityId): Promise<CliResult> {
  const r: CliResult = { out: '', err: '', asked: [] };
  const out = vi.spyOn(process.stdout, 'write').mockImplementation((c) => { r.out += String(c); return true; });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation((c) => { r.err += String(c); return true; });
  try {
    const p = new Command('mnemosine');
    registerPayRunCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
      ...(answer !== undefined && { confirm: async (q: string) => { r.asked.push(q); return typeof answer === 'function' ? answer(r.asked) : answer; } }),
    });
    await p.parseAsync(['node', 'mnemosine', 'pay-run', ...argv, '-e', entityId, '-t', f.tenantId, '-u', email]);
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
  return r;
}
const rowOf = (r: CliResult): Record<string, unknown> => (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows[0];

async function period(start: string, end: string, paid = end, scheduleId = schedule): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
     VALUES ($1, $2, $3, $4, $5, $6, 2026, 'draft')`,
    [id, f.tenantId, scheduleId, start, end, paid]
  );
  return id;
}

type State = 'draft' | 'calculated' | 'approved';
async function runIn(periodId: string, state: State = 'approved', employees = worker, wage = 5000, runType: (typeof PAY_RUN_TYPES)[number] = 'regular'): Promise<string> {
  const input = {
    tenant_id: f.tenantId, pay_period_id: periodId, run_type: runType, created_by: f.userId,
    employee_inputs: employees.map((employee_id) => ({ employee_id, earnings: [{ earning_type: 'salary', amount: wage, cfdi_clave_sat: '001' }] })),
  };
  const id = await createPayRun(input, scope);
  if (state === 'draft') return id;
  await calculatePayRun(id, input, scope);
  if (state === 'approved') await approvePayRun(id, f.userId, scope);
  return id;
}
const fortnight = async (start: string, end: string, state: State = 'approved') => runIn(await period(start, end), state);

const statusOf = async (id: string) =>
  (await query<{ status: string }>('SELECT status FROM pay_runs WHERE id = $1 AND tenant_id = $2', [id, f.tenantId])).rows[0].status;
const undo = (id: string, extra: { dryRun?: boolean; shown?: VoidShown } = {}) => voidPayRun(scope, id, { userId: f.userId, reason: 'Wrong wages', ...extra });

/** The employer tax rows of a run, or the month-end rows of a month when `run` is null. */
const taxes = async (run: string | null, month = ''): Promise<string[]> =>
  (await query<{ row: string }>(
    `SELECT concat_ws(' ', tax_type, period_start::text, amount::text, status) AS row FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id IS NOT DISTINCT FROM $3 AND ($4 = '' OR period_start::text LIKE $4 || '%')
      ORDER BY tax_type COLLATE "C", period_start`,
    [f.tenantId, f.entityId, run, month]
  )).rows.map((r) => r.row);

/** Until `n` transactions of this database wait for a lock that is not a month's. */
const rowWaited = async (n = 1): Promise<void> => {
  for (let i = 0; i < 200; i++) {
    const { rows } = await query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (rows[0].n >= n) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`nobody waits (${n})`);
};

/** Every account of the entity with a posted balance different from zero. */
const balances = async (): Promise<string[]> =>
  (await query<{ row: string }>(
    `SELECT a.code || ' ' || SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::numeric(19,2)::text AS row
       FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
      WHERE j.entity_id = $1 AND j.status = 'posted'
      GROUP BY a.code HAVING SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)) <> 0 ORDER BY 1`,
    [f.entityId]
  )).rows.map((r) => r.row);

/**
 * What was posted to each account, debits and credits apart, in cents: of the
 * whole entity, or of the family of one entry (it, its mirror, that one's...).
 * A ledger that balances says nothing of which account is left wrong.
 */
const posted = async (entry: string | null = null): Promise<Record<string, [number, number]>> => {
  const { rows } = await query<{ code: string; debit: string; credit: string }>(
    `WITH RECURSIVE family AS (
       SELECT id FROM journal_entries WHERE entity_id = $1 AND (CASE WHEN $2::uuid IS NULL THEN NOT is_reversal ELSE id = $2 END)
       UNION ALL SELECT m.id FROM journal_entries m JOIN family ON m.reverses_entry_id = family.id)
     SELECT a.code, SUM(COALESCE(l.debit_amount, 0) * 100)::bigint::text AS debit, SUM(COALESCE(l.credit_amount, 0) * 100)::bigint::text AS credit
       FROM family JOIN journal_entries j ON j.id = family.id AND j.status = 'posted'
       JOIN journal_entry_lines l ON l.journal_entry_id = j.id JOIN accounts a ON a.id = l.account_id
      GROUP BY a.code ORDER BY a.code COLLATE "C"`, [f.entityId, entry]);
  return Object.fromEntries(rows.map((r) => [r.code, [Number(r.debit), Number(r.credit)]]));
};

const entriesOf = async (run: string) =>
  (await query<{ id: string; source_type: string; reversed: boolean }>(
    `SELECT id, source_type, reversed_by_entry_id IS NOT NULL AS reversed FROM journal_entries
      WHERE entity_id = $1 AND source_id = $2 AND status = 'posted' AND NOT is_reversal ORDER BY source_type COLLATE "C"`,
    [f.entityId, run]
  )).rows;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1099 · void a pay run');
  scope = entityScope(f.tenantId, f.entityId);
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await loadClassOneRiskPremium(f.tenantId, f.entityId);
  await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
  schedule = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Fortnightly', 'quincenal', 'MX', '2026-01-01', true)`,
    [schedule, f.tenantId, f.entityId]
  );
  for (const number of ['V-1', 'V-2']) {
    const id = uuidv4();
    worker.push(id);
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, status, country_code,
         rfc, curp, nss, sbc, riesgo_puesto, tipo_regimen_sat, pay_schedule_id, salary_type, currency_code)
       VALUES ($1, $2, $3, $4, 'Worker', $4, '2024-01-01', 'active', 'MX', 'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901',
         '500.0000', '01', '02', $5, 'salary', 'MXN')`,
      [id, f.tenantId, f.entityId, number, schedule]
    );
  }
}, 180_000);

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('pay-run void', () => {
  it('a draft and a calculated run are voided, and the period takes a new regular run', async () => {
    const january = await period('2026-01-01', '2026-01-15');
    for (const state of ['draft', 'calculated'] as const) {
      const id = await runIn(january, state);
      const done = await undo(id);
      expect(done).toMatchObject({ from: state, reversals: [], taxRows: 0, quotas: [], workers: state === 'draft' ? 0 : 2 });
      expect(await statusOf(id)).toBe('voided');
    }
    const next = await runIn(january);
    expect(await statusOf(next)).toBe('approved');
    await undo(next);
  });

  it('an approved run with its two entries posted leaves nothing behind: ledger, taxes, status, reason and audit', async () => {
    expect(await balances()).toEqual([]);
    const id = await fortnight('2026-01-16', '2026-01-31');
    await postPayRunEntry(id, f.userId, f.tenantId, f.entityId, 'check');
    expect((await entriesOf(id)).map((e) => e.source_type)).toEqual(['pay_run', 'pay_run_payment']);
    expect(await balances()).not.toEqual([]);
    const owed = await taxes(id);
    expect(owed.length).toBeGreaterThan(0);

    const rehearsal = await cli(['void', id, '--dry-run', '--json']);
    expect(rehearsal.exitCode, rehearsal.err).toBe(0);
    expect(rowOf(rehearsal)).toMatchObject({ id, outcome: 'dry_run', was: 'approved', employees: 2, entries_reversed: 2, reversals: [], tax_rows_removed: owed.length });
    expect(await statusOf(id)).toBe('approved');
    expect(await taxes(id)).toEqual(owed);

    expect((await cli(['void', id, '--yes'])).exitCode).toBe(2); // no --reason
    const no = await cli(['void', id, '--reason', 'Wrong wages'], false);
    expect(no.err).toContain('the run was not voided');
    expect(no.asked[0]).toContain('reverse 2 posted entries');
    expect(await statusOf(id)).toBe('approved');

    const done = await cli(['void', id, '--reason', 'Wrong wages', '--yes', '--json']);
    expect(done.exitCode, done.err).toBe(0);
    expect(rowOf(done).outcome).toBe('voided');
    expect(rowOf(done).reversals).toHaveLength(2);
    expect(await balances()).toEqual([]);
    expect(await taxes(id)).toEqual([]);
    const { rows: [run] } = await query(
      'SELECT status, void_reason, voided_at IS NOT NULL AS dated FROM pay_runs WHERE id = $1 AND tenant_id = $2', [id, f.tenantId]);
    expect(run).toEqual({ status: 'voided', void_reason: 'Wrong wages', dated: true });
    const { rows: audit } = await query(
      `SELECT old_values ->> 'status' AS was, new_values ->> 'status' AS now, reason FROM audit_log
        WHERE tenant_id = $1 AND entity_type = 'pay_runs' AND entity_id = $2 AND action = 'void'`, [f.tenantId, id]);
    expect(audit).toEqual([{ was: 'approved', now: 'voided', reason: 'Wrong wages' }]);

    // A second call reverses nothing.
    const again = await cli(['void', id, '--reason', 'again', '--yes']);
    expect(again.exitCode).toBe(5);
    expect(again.err).toContain('was already voided');
    expect(await balances()).toEqual([]);
  });

  it('two calls at once: one voids, the other is refused, and each entry has one mirror', async () => {
    const id = await fortnight('2026-02-01', '2026-02-15');
    await postPayRunEntry(id, f.userId, f.tenantId, f.entityId, 'check');
    const both = await Promise.allSettled([undo(id), undo(id)]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ messageKey: { key: 'payrun.void.already' } });
    expect(await balances()).toEqual([]);
  });

  // The SAT census read a voided run as booked: its entry stays posted beside its mirror.
  it('a receipt already cancelled does not stop it, and the census no longer says it is in the ledger', async () => {
    const id = await fortnight('2026-05-01', '2026-05-15');
    await postPayRunEntry(id, f.userId, f.tenantId, f.entityId, 'check');
    const uuid = uuidv4();
    await query(
      `UPDATE paychecks SET cfdi_status = 'cancelled', cfdi_uuid = $3 WHERE pay_run_id = $1 AND tenant_id = $2 AND employee_id = $4`,
      [id, f.tenantId, uuid, worker[0]]);
    await loadCensus(scope, { source: 'metadata', fileName: 'may.txt', sha256: '9'.repeat(64), loadedBy: null }, {
      ...emptyReading(),
      rows: [{
        uuid, direction: 'issued', cfdiType: 'N', issuerRfc: 'XAXX010101000', receiverRfc: 'XAXX010101000',
        issuedAt: '2026-05-15 10:00:00', amount: '5000.00', satStatus: 'cancelled', cancelledAt: '2026-05-16 10:00:00', source: 'metadata',
      }],
    });
    const census = async () => {
      const r = await reconcileCensus(scope, '2026-05-01', '2026-05-31', ['N']);
      return { cancelledBooked: r.cancelledBooked.length, cancelledUnbooked: r.cancelledUnbooked };
    };
    expect(await census()).toEqual({ cancelledBooked: 1, cancelledUnbooked: 0 });
    await undo(id);
    expect(await census()).toEqual({ cancelledBooked: 0, cancelledUnbooked: 1 });
  });

  it('an entry already reversed by hand is left alone, and the other one is reversed', async () => {
    const id = await fortnight('2026-02-16', '2026-02-28');
    await postPayRunEntry(id, f.userId, f.tenantId, f.entityId, 'check');
    const [entry] = await entriesOf(id);
    await reverseJournalEntry(entry.id, f.userId, { reason: 'By hand' });
    expect((await undo(id)).reversals).toHaveLength(1);
    expect((await entriesOf(id)).every((e) => e.reversed)).toBe(true);
    expect(await balances()).toEqual([]);
  });

  // Each reversal by hand posts the opposite of the last one: after an even number the entry stands again.
  it.each([
    ['2026-09-16', 0, 2], ['2026-09-17', 2, 1], ['2026-09-18', 3, 4], ['2026-09-19', 2, 2], ['2026-09-21', 1, 0], ['2026-09-22', 4, 3],
  ])('the run from %s, its entries reversed by hand %i and %i times: nothing of the run stays in the books', async (start, ...times) => {
    const id = await fortnight(start, '2026-09-30');
    const others = await posted();
    await postPayRunEntry(id, f.userId, f.tenantId, f.entityId, 'check');
    const inForce: string[] = [];
    const entries = await entriesOf(id);
    const single = await Promise.all(entries.map((e) => posted(e.id)));
    for (const [i, entry] of entries.entries()) {
      let last = entry.id;
      for (let n = 0; n < times[i]; n++) last = (await reverseJournalEntry(last, f.userId, { reason: 'By hand' })).id;
      if (times[i] % 2 === 0) inForce.push(last);
    }
    const { shown } = await undo(id, { dryRun: true });
    // Of each entry, only the last of its movements can still be in force, and it is the one reversed.
    expect(shown.entries).toEqual(inForce);
    expect((await undo(id, { shown })).reversals).toHaveLength(inForce.length);
    expect(await balances()).toEqual([]);
    // Account by account: the entry and its mirrors go in pairs, so each account took both sides of it once per pair.
    const expected = others;
    for (const [i, entry] of entries.entries()) {
      const pairs = Math.ceil((times[i] + 1) / 2);
      const both = Object.fromEntries(Object.entries(single[i]).map(([code, [debit, credit]]) => [code, [pairs * (debit + credit), pairs * (debit + credit)]]));
      expect(await posted(entry.id), entry.source_type).toEqual(both);
      for (const [code, [debit, credit]] of Object.entries(both)) {
        expected[code] = [(expected[code]?.[0] ?? 0) + debit, (expected[code]?.[1] ?? 0) + credit];
      }
    }
    expect(await posted()).toEqual(expected);
    // Its movements are done with: a second void posts nothing.
    await expect(undo(id)).rejects.toMatchObject({ messageKey: { key: 'payrun.void.already' } });
    expect(await posted()).toEqual(expected);
  }, 120_000);

  it('what is deleted is its pending tax and nothing else: every other record of the run keeps its row and its links', async () => {
    const id = await fortnight('2026-08-02', '2026-08-14');
    const drafted = await draftPayRunEntry(id, f.tenantId, f.entityId, 'check');
    const [ctx, reviewer] = [await resolveEntity(f.entityId), await resolveReviewer(f.tenantId, email)];
    for (const d of [drafted.draftId, drafted.paymentDraftId!]) await approveDraft(ctx, d, reviewer, 'test');
    const [cfdi, batch] = [uuidv4(), uuidv4()];
    await query(`UPDATE paychecks SET cfdi_status = 'cancelled', cfdi_uuid = $3 WHERE pay_run_id = $1 AND employee_id = $2`, [id, worker[0], cfdi]);
    // A file another one took the place of: the paychecks left it and its record stays.
    await query(
      `INSERT INTO direct_deposit_batches (id, tenant_id, pay_run_id, rail, status, total_amount, entry_count, effective_date)
       VALUES ($1, $2, $3, 'ach_nacha', 'rejected', 100, 2, '2026-08-14')`, [batch, f.tenantId, id]);
    const kept = async () => (await query<{ row: string }>(
      `WITH checks AS (SELECT * FROM paychecks WHERE pay_run_id = $1)
       SELECT 'period ' || pay_period_id || ' ' || run_type || ' ' || total_net_pay || ' ' || COALESCE(journal_entry_id::text, 'none') AS row FROM pay_runs WHERE id = $1
       UNION ALL SELECT 'paycheck ' || to_jsonb(c)::text FROM checks c
       UNION ALL SELECT 'earning ' || to_jsonb(x)::text FROM paycheck_earnings x WHERE paycheck_id IN (SELECT id FROM checks)
       UNION ALL SELECT 'deduction ' || to_jsonb(x)::text FROM paycheck_deductions x WHERE paycheck_id IN (SELECT id FROM checks)
       UNION ALL SELECT 'tax ' || to_jsonb(x)::text FROM paycheck_taxes x WHERE paycheck_id IN (SELECT id FROM checks)
       UNION ALL SELECT 'draft ' || to_jsonb(x)::text FROM ai_drafts x WHERE id = ANY($2::uuid[])
       UNION ALL SELECT 'file ' || to_jsonb(x)::text FROM direct_deposit_batches x WHERE pay_run_id = $1
       UNION ALL SELECT 'entry ' || j.id || ' ' || j.entry_number || ' ' || j.status || ' ' || to_jsonb(l)::text
                   FROM journal_entries j JOIN journal_entry_lines l ON l.journal_entry_id = j.id
                  WHERE j.id IN (SELECT journal_entry_id FROM ai_drafts WHERE id = ANY($2::uuid[]))
       ORDER BY 1`, [id, [drafted.draftId, drafted.paymentDraftId]])).rows.map((r) => r.row);
    const before = await kept();
    expect([...new Set(before.map((r) => r.split(' ')[0]))].sort()).toEqual(
      ['draft', 'earning', 'entry', 'file', 'paycheck', 'period', ...(before.some((r) => r.startsWith('deduction')) ? ['deduction'] : []),
        ...(before.some((r) => r.startsWith('tax ')) ? ['tax'] : [])].sort());
    expect(before.join()).toContain(cfdi);
    const done = await undo(id);
    expect(done.reversals).toHaveLength(2);
    expect(await kept()).toEqual(before);
    expect(await taxes(id)).toEqual([]);
    expect(await balances()).toEqual([]);
  });

  it('repeated with the same key, alone and from two sessions at once: one void, one mirror of each entry', async () => {
    const once = async (id: string, results: CliResult[]) => {
      expect(results.map((r) => r.exitCode).sort()).toEqual([0, 5]);
      expect(results.map((r) => r.err).join()).toContain('was already voided. Nothing was written');
      const { rows: [n] } = await query<{ mirrors: number; audits: number }>(
        `SELECT (SELECT COUNT(*)::int FROM journal_entries m JOIN journal_entries o ON o.id = m.reverses_entry_id
                  WHERE o.entity_id = $1 AND o.source_id = $2) AS mirrors,
                (SELECT COUNT(*)::int FROM audit_log WHERE entity_type = 'pay_runs' AND entity_id = $2 AND action = 'void') AS audits`, [f.entityId, id]);
      expect(n).toEqual({ mirrors: 2, audits: 1 });
      expect(await balances()).toEqual([]);
    };
    const [first, second] = [await fortnight('2026-08-03', '2026-08-13'), await fortnight('2026-08-04', '2026-08-12')];
    for (const id of [first, second]) await postPayRunEntry(id, f.userId, f.tenantId, f.entityId, 'check');
    const act = (id: string) => cli(['void', id, '--reason', 'Wrong wages', '--yes', '--idempotency-key', 'same-key']);
    const alone = [await act(first)];
    alone.push(await act(first));
    // The second session starts while the first one holds the run.
    let one: Promise<CliResult> | undefined;
    let two: Promise<CliResult> | undefined;
    await withTransaction(async (ledger) => {
      await ledger.query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
      one = act(second);
      await rowWaited(1);
      two = act(second);
      await rowWaited(2);
    });
    const both = [await one!, await two!];
    await once(first, alone);
    await once(second, both);
  }, 120_000);

  it.each(Object.keys(TYPED))('the tenant and the company typed %s are the same ones: the void waits for the month, and writes it once', async (how) => {
    const typed = TYPED[how];
    const id = await fortnight(`2026-08-0${5 + Object.keys(TYPED).indexOf(how)}`, '2026-08-11');
    await postPayRunEntry(id, f.userId, f.tenantId, f.entityId, 'check');
    let voiding: ReturnType<typeof undo> | undefined;
    await withTransaction(async (holder) => {
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [[f.tenantId, f.entityId, 'imss_employer', 'MX', '2026-08-01'].join('|')]);
      voiding = voidPayRun(entityScope(typed(f.tenantId), typed(f.entityId)), typed(id), { userId: f.userId, reason: 'Wrong wages' });
      expect(await whileBlocked(voiding)).toBe('waits');
    });
    expect((await voiding!).reversals).toHaveLength(2);
    expect([await statusOf(id), await taxes(id), await balances()]).toEqual(['voided', [], []]);
    const { rows } = await query(`SELECT tenant_id, legal_entity_id FROM audit_log WHERE entity_type = 'pay_runs' AND entity_id = $1 AND action = 'void'`, [id]);
    expect(rows).toEqual([{ tenant_id: f.tenantId, legal_entity_id: f.entityId }]);
  });

  it('a mirror reversed by hand while the void waits for it: the entry stands again and is reversed', async () => {
    const id = await fortnight('2026-09-20', '2026-09-30');
    await postPayRunEntry(id, f.userId, f.tenantId, f.entityId, 'check');
    const mirror = await reverseJournalEntry((await entriesOf(id))[0].id, f.userId, { reason: 'By hand' });
    let voiding!: ReturnType<typeof undo>;
    await withTransaction(async (client) => {
      await voidJournalEntryInTx(client, mirror.id, f.userId, 'By hand');
      voiding = undo(id);
      await rowWaited();
    });
    expect((await voiding).reversals).toHaveLength(2);
    expect(await balances()).toEqual([]);
  });

  it('a draft waiting for review is refused, and once approved there its entries are reversed too', async () => {
    const id = await fortnight('2026-03-01', '2026-03-15');
    const { draftId, paymentDraftId } = await draftPayRunEntry(id, f.tenantId, f.entityId, 'check');
    const waiting = await cli(['void', id, '--reason', 'test', '--yes']);
    expect(waiting.exitCode).toBe(5);
    for (const d of [draftId, paymentDraftId]) expect(waiting.err).toContain(d);
    const ctx = await resolveEntity(f.entityId);
    const reviewer = await resolveReviewer(f.tenantId, email);
    for (const d of [draftId, paymentDraftId!]) await approveDraft(ctx, d, reviewer, 'test');
    expect((await undo(id)).reversals).toHaveLength(2);
    expect(await balances()).toEqual([]);
  });

  // An id is taken in capitals, in braces or without hyphens, and an earlier version kept it so in the reference.
  it('a draft of the run is seen however its id was written: one stored in another case, and a run named in another', async () => {
    const id = await fortnight('2026-01-02', '2026-01-14');
    const written = { capitals: id.toUpperCase(), bare: id.replace(/-/g, ''), braces: `{${id}}` };
    const { draftId, paymentDraftId } = await draftPayRunEntry(written.capitals, f.tenantId, f.entityId, 'check');
    const drafts = [draftId, paymentDraftId!];
    const references = async () => (await query<{ r: string }>(
      `SELECT payload->>'reference' AS r FROM ai_drafts WHERE id = ANY($1::uuid[]) ORDER BY 1`, [drafts])).rows.map((x) => x.r).sort();
    const first = await cli(['void', id, '--reason', 'test', '--yes']);
    expect(first.exitCode, first.err).toBe(5);
    for (const d of drafts) expect(first.err).toContain(d);
    expect(await references()).toEqual([`pay-run-payment:${id}`, `pay-run:${id}`]);
    const before = [await statusOf(id), ...(await taxes(id))];
    const stored = (draft: string, reference: string) => query(
      `UPDATE ai_drafts SET payload = jsonb_set(payload::jsonb, '{reference}', to_jsonb($2::text)) WHERE id = $1`, [draft, reference]);
    for (const typed of [id, ...Object.values(written)]) {
      for (const kept of Object.values(written)) {
        await stored(drafts[0], `pay-run:${kept}`);
        await stored(drafts[1], `pay-run-payment:${kept}`);
        const refused = await cli(['void', typed, '--reason', 'test', '--yes']);
        expect(refused.exitCode, refused.err).toBe(5);
        for (const d of drafts) expect(refused.err).toContain(d);
        // The run is not booked a second time beside them either.
        await expect(postPayRunEntry(typed, f.userId, f.tenantId, f.entityId, 'check')).rejects.toThrow('awaiting `mnemosine review`');
      }
    }
    // Either one alone is enough.
    for (const only of drafts) {
      await query(`UPDATE ai_drafts SET status = CASE WHEN id = $2 THEN 'pending_review' ELSE 'rejected' END WHERE id = ANY($1::uuid[])`, [drafts, only]);
      await expect(undo(id)).rejects.toMatchObject({ messageKey: { key: 'payrun.void.draft_open', params: { drafts: only } } });
    }
    expect([await statusOf(id), ...(await taxes(id))]).toEqual(before);

    // Approved, their entries are found too, also when nothing but the reference ties them to the run.
    await query(`UPDATE ai_drafts SET status = 'pending_review' WHERE id = ANY($1::uuid[])`, [drafts]);
    const ctx = await resolveEntity(f.entityId);
    const reviewer = await resolveReviewer(f.tenantId, email);
    for (const d of drafts) await approveDraft(ctx, d, reviewer, 'test');
    expect((await undo(id)).reversals).toHaveLength(2);
    expect(await balances()).toEqual([]);

    // Another run's draft does not stop this one.
    const other = await fortnight('2026-01-17', '2026-01-30');
    const theirs = await draftPayRunEntry(other, f.tenantId, f.entityId, 'check');
    const free = await runIn((await query<{ p: string }>('SELECT pay_period_id AS p FROM pay_runs WHERE id = $1', [id])).rows[0].p);
    await undo(free);
    await query(`UPDATE ai_drafts SET status = 'rejected' WHERE id = ANY($1::uuid[])`, [[theirs.draftId, theirs.paymentDraftId]]);
    await undo(other);
  });

  it('the draft of a run that pays a benefit is seen by the accrual of the month in any case', async () => {
    const periodId = await period('2026-12-16', '2026-12-31');
    const input = {
      tenant_id: f.tenantId, pay_period_id: periodId, run_type: 'regular' as const, created_by: f.userId,
      employee_inputs: [{ employee_id: worker[0], earnings: [
        { earning_type: 'salary', amount: 5000, cfdi_clave_sat: '001' }, { earning_type: 'aguinaldo', amount: 1000, cfdi_clave_sat: '002' }] }],
    };
    const id = await createPayRun(input, scope);
    await calculatePayRun(id, input, scope);
    await approvePayRun(id, f.userId, scope);
    const { draftId, paymentDraftId } = await draftPayRunEntry(id, f.tenantId, f.entityId, 'check');
    await query(`UPDATE ai_drafts SET payload = jsonb_set(payload::jsonb, '{reference}', to_jsonb($2::text)) WHERE id = $1`, [draftId, `pay-run:${id.toUpperCase()}`]);
    expect((await paidOverProvisionsIn({ tenantId: f.tenantId, entityId: f.entityId }, '2026-12-01', '2026-12-31')).pendingRuns).toEqual([id]);
    await query(`UPDATE ai_drafts SET status = 'rejected' WHERE id = ANY($1::uuid[])`, [[draftId, paymentDraftId]]);
    await undo(id);
  });

  // What the person confirms is what is written: a change between the question and the answer writes nothing.
  describe('the run changes while the question waits', () => {
    const live = async (id: string) => (await entriesOf(id)).filter((e) => !e.reversed).length;

    it('it is posted meanwhile: its entries are not reversed, and the question is asked again with them', async () => {
      const id = await fortnight('2026-02-02', '2026-02-14');
      const owed = await taxes(id);
      const no = await cli(['void', id, '--reason', 'Wrong wages'], async (asked) => {
        if (asked.length > 1) return false;
        await postPayRunEntry(id, f.userId, f.tenantId, f.entityId, 'check');
        return true;
      });
      expect(no.asked).toHaveLength(2);
      expect(no.asked[0]).toContain('reverse no entry');
      expect(no.asked[1]).toContain('reverse 2 posted entries');
      expect(no.err).toContain('changed after it was shown');
      expect(no.err).toContain('the run was not voided');
      expect([await statusOf(id), await live(id), await taxes(id)]).toEqual(['approved', 2, owed]);

      // One of them is reversed by hand meanwhile; confirmed again, what was shown the second time is done.
      const yes = await cli(['void', id, '--reason', 'Wrong wages', '--json'], async (asked) => {
        if (asked.length === 1) await reverseJournalEntry((await entriesOf(id))[0].id, f.userId, { reason: 'By hand' });
        return true;
      });
      expect(yes.asked.map((q) => /reverse (\d) posted/.exec(q)?.[1])).toEqual(['2', '1']);
      expect(rowOf(yes)).toMatchObject({ outcome: 'voided', entries_reversed: 1 });
      expect(await balances()).toEqual([]);
    });

    it('its status, its net pay or its employees change meanwhile: nothing is written until it is confirmed again', async () => {
      const fortnightId = await period('2026-02-17', '2026-02-27');
      const id = await runIn(fortnightId, 'calculated');
      const again = (employees: string[], wage: number) => calculatePayRun(id, {
        tenant_id: f.tenantId, pay_period_id: fortnightId, run_type: 'regular', created_by: f.userId,
        employee_inputs: employees.map((employee_id) => ({ employee_id, earnings: [{ earning_type: 'salary', amount: wage, cfdi_clave_sat: '001' }] })),
      }, scope);
      // The last two change who is paid and not how many; the net of the run stays the same.
      for (const change of [
        () => again(worker, 6000), () => again([worker[0]], 6000), () => again([worker[1]], 6000),
        () => approvePayRun(id, f.userId, scope),
      ]) {
        const no = await cli(['void', id, '--reason', 'x'], async (asked) => { if (asked.length === 1) await change(); return asked.length === 1; });
        expect(no.asked, no.err).toHaveLength(2);
        expect(no.err).toContain('changed after it was shown');
        expect(await statusOf(id)).not.toBe('voided');
      }
      // Nothing changes: it is asked once.
      const yes = await cli(['void', id, '--reason', 'x'], true);
      expect(yes.asked).toHaveLength(1);
      expect(await statusOf(id)).toBe('voided');
    });

    it('it is paid meanwhile: refused as any paid run', async () => {
      const id = await fortnight('2026-05-02', '2026-05-14');
      const r = await cli(['void', id, '--reason', 'x'], async () => { await markPayRunPaid(id, scope); return true; });
      expect(r.exitCode).toBe(5);
      expect(r.err).toContain('is paid: the money already left');
      expect(await statusOf(id)).toBe('paid');
    });
  });

  // `paychecks` and `employees` can say two companies: a worker whose record moved to a sister company.
  it('what is named is of this company only, when a worker or a calendar belongs to a sister one today', async () => {
    const sister = await crearEntidadHermana(f, 'MNE-001-1099 · tied sister');
    const id = await fortnight('2026-04-02', '2026-04-14');
    const sistersSchedule = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, 'Theirs', 'quincenal', 'MX', '2026-01-01', true)`, [sistersSchedule, f.tenantId, f.entityId]);
    const later = await runIn(await period('2026-04-17', '2026-04-29'), 'calculated', [worker[1]]);
    const theirs = await runIn(await period('2026-04-17', '2026-04-29', '2026-04-29', sistersSchedule), 'calculated', [worker[0]], 5000, 'bonus');
    await query(
      `INSERT INTO tax_form_filings (tenant_id, entity_id, form_type, tax_year, period, status, data)
       VALUES ($1, $2, 'sua', 2026, '04', 'draft', '{}')`, [f.tenantId, f.entityId]);
    const named = async () => { const r = await undo(id, { dryRun: true }); return { runs: r.laterRuns.map((o) => o.id).sort(), sua: r.suaMonths }; };
    expect(await named()).toEqual({ runs: [later, theirs].sort(), sua: ['2026-04'] });
    await query('UPDATE pay_schedules SET entity_id = $2 WHERE id = $1', [sistersSchedule, sister.entityId]);
    expect(await named()).toEqual({ runs: [later], sua: ['2026-04'] });
    const move = (employees: string[], entityId: string) => query('UPDATE employees SET entity_id = $2 WHERE id = ANY($1::uuid[])', [employees, entityId]);
    await move([worker[1]], sister.entityId);
    expect(await named()).toEqual({ runs: [], sua: ['2026-04'] });
    // What the service answers, not only what the terminal prints: the worker of the sister is counted, never named.
    const answered = await undo(id, { dryRun: true });
    expect([answered.workers, answered.shown.employees, answered.shown.others]).toEqual([2, [expect.stringContaining(worker[0])], 1]);
    expect(JSON.stringify(answered)).not.toContain(worker[1]);
    // The guards of a stamp and of a deposit file still look at every paycheck.
    await query(`UPDATE paychecks SET cfdi_status = 'stamped' WHERE pay_run_id = $1 AND employee_id = $2`, [id, worker[1]]);
    await expect(undo(id)).rejects.toMatchObject({ messageKey: { key: 'payrun.void.stamped' } });
    await query(`UPDATE paychecks SET cfdi_status = NULL WHERE pay_run_id = $1 AND employee_id = $2`, [id, worker[1]]);
    await move(worker, sister.entityId);
    // The file of the company had them when it was generated, and nothing says whether they left before or after.
    expect(await named()).toEqual({ runs: [], sua: ['2026-04'] });
    const warned = await cli(['void', id, '--dry-run', '--format', 'table']);
    expect(warned.err).toContain('The SUA of 2026-04 of this company was already generated: its file may still have the days of this run.');
    for (const w of worker) expect(warned.err + warned.out).not.toContain(w);
    // A file of the other company, or of another month, is not this run's.
    await query(`UPDATE tax_form_filings SET entity_id = $2 WHERE tenant_id = $1 AND form_type = 'sua'`, [f.tenantId, sister.entityId]);
    expect((await named()).sua).toEqual([]);
    await query(`UPDATE tax_form_filings SET entity_id = $2, period = '05' WHERE tenant_id = $1 AND form_type = 'sua'`, [f.tenantId, f.entityId]);
    expect((await named()).sua).toEqual([]);
    // Whoever its workers are of today, the run is voided whole.
    const whole = await undo(id, { dryRun: true });
    expect([whole.workers, whole.shown.employees, whole.shown.others]).toEqual([2, [], 2]);
    await move(worker, f.entityId);
    await query('UPDATE pay_schedules SET entity_id = $2 WHERE id = $1', [sistersSchedule, f.entityId]);
    for (const run of [id, later, theirs]) await undo(run);
    await query(`DELETE FROM tax_form_filings WHERE tenant_id = $1 AND form_type = 'sua'`, [f.tenantId]);
  });

  it('refused, with nothing written: paid, stamped, in a deposit file, a tax no longer pending', async () => {
    const id = await fortnight('2026-03-16', '2026-03-31');
    const refused = async (words: string) => {
      const before = [await statusOf(id), ...(await taxes(id))];
      const r = await cli(['void', id, '--reason', 'test', '--yes']);
      expect(r.exitCode, r.err).toBe(5);
      expect(r.err).toContain(words);
      expect([await statusOf(id), ...(await taxes(id))]).toEqual(before);
    };
    await query(`UPDATE paychecks SET cfdi_status = 'stamped', cfdi_uuid = $3 WHERE pay_run_id = $1 AND tenant_id = $2 AND employee_id = $4`, [id, f.tenantId, uuidv4(), worker[0]]);
    await refused('1 of its paychecks has a payroll CFDI in force');
    await query(`UPDATE paychecks SET cfdi_status = 'cancelled' WHERE pay_run_id = $1 AND tenant_id = $2`, [id, f.tenantId]);

    const batch = uuidv4();
    await query(
      `INSERT INTO direct_deposit_batches (id, tenant_id, pay_run_id, rail, status, total_amount, entry_count, effective_date)
       VALUES ($1, $2, $3, 'ach_nacha', 'draft', 100, 2, '2026-03-31')`, [batch, f.tenantId, id]);
    await query(`UPDATE paychecks SET direct_deposit_batch_id = $3 WHERE pay_run_id = $1 AND tenant_id = $2`, [id, f.tenantId, batch]);
    await refused('2 of its paychecks are in a deposit file');
    await query(`UPDATE paychecks SET direct_deposit_batch_id = NULL WHERE pay_run_id = $1 AND tenant_id = $2`, [id, f.tenantId]);

    const setTax = (status: string) => query(
      `UPDATE employer_tax_liabilities SET status = $3 WHERE pay_run_id = $1 AND tenant_id = $2 AND tax_type = 'imss_employer'`, [id, f.tenantId, status]);
    await setTax('deposited');
    await refused('these taxes of it are no longer pending');
    await setTax('pending');

    await query(`UPDATE pay_runs SET status = 'calculating' WHERE id = $1 AND tenant_id = $2`, [id, f.tenantId]);
    await refused('was left half calculated');
    await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [id, f.tenantId]);

    await markPayRunPaid(id, scope);
    await refused('is paid: the money already left');
  });

  // A calculation and a deposit file take the run, then its paychecks; a stamp, its paycheck and then the run.
  it('the locks: no deadlock with a deposit file or a stamp under way, and a stamp that waited finds it voided', async () => {
    const id = await fortnight('2026-12-01', '2026-12-15');
    const first = (await query<{ id: string }>('SELECT id FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2 ORDER BY id', [id, f.tenantId])).rows[0].id;
    let voiding: Promise<unknown> | undefined;
    // A deposit file under way that ends up writing nothing on the paychecks.
    await withTransaction(async (file) => {
      await file.query('SELECT 1 FROM pay_runs WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [id, f.tenantId]);
      voiding = undo(id, { dryRun: true });
      await rowWaited();
      await file.query('UPDATE paychecks SET payment_method = payment_method WHERE pay_run_id = $1 AND tenant_id = $2', [id, f.tenantId]);
    });
    await expect(voiding).resolves.toMatchObject({ from: 'approved' });
    // A stamp under way: the void waits for it and reads its result.
    await withTransaction(async (stamp) => {
      await stamp.query('SELECT 1 FROM paychecks WHERE id = $1 AND tenant_id = $2 FOR NO KEY UPDATE', [first, f.tenantId]);
      voiding = undo(id);
      voiding.catch(() => undefined);
      await rowWaited();
      await stamp.query('SELECT 1 FROM pay_runs WHERE id = $1 AND tenant_id = $2 FOR KEY SHARE', [id, f.tenantId]);
      await stamp.query(`UPDATE paychecks SET cfdi_status = 'stamped', cfdi_uuid = $3 WHERE id = $1 AND tenant_id = $2`, [first, f.tenantId, uuidv4()]);
    });
    await expect(voiding).rejects.toMatchObject({ messageKey: { key: 'payrun.void.stamped' } });
    await query(`UPDATE paychecks SET cfdi_status = 'cancelled' WHERE id = $1 AND tenant_id = $2`, [first, f.tenantId]);
    // The real stamp, waiting for a void that holds the run and its paychecks: it is refused before the PAC.
    let stamping: Promise<unknown> | undefined;
    await withTransaction(async (ledger) => {
      await ledger.query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
      voiding = undo(id);
      await rowWaited();
      stamping = generateAndStampCfdiNomina(first, { tenantId: f.tenantId, userId: f.userId }, scope);
      stamping.catch(() => undefined);
      await rowWaited(2);
    });
    await voiding;
    await expect(stamping).rejects.toMatchObject({ messageKey: { key: 'payrun.cfdi.run_not_approved', params: { status: 'voided' } } });
  });

  it('a run of a sister company or of another firm is not found, and stays as it was', async () => {
    const id = await fortnight('2026-04-01', '2026-04-15');
    const sister = await crearEntidadHermana(f, 'MNE-001-1099 · sister');
    const other = await crearInquilino('MNE-001-1099 · another firm');
    for (const s of [entityScope(f.tenantId, sister.entityId), entityScope(other.tenantId, other.entityId)]) {
      await expect(voidPayRun(s, id, { userId: f.userId, reason: 'x' })).rejects.toMatchObject({ statusCode: 404 });
      // It answers without waiting for the paychecks somebody holds: it never locks them.
      await withTransaction(async (client) => {
        await client.query('SELECT 1 FROM paychecks WHERE pay_run_id = $1 FOR UPDATE', [id]);
        const answer = voidPayRun(s, id, { userId: f.userId, reason: 'x' }).catch((e: { statusCode: number }) => e.statusCode);
        expect(await Promise.race([answer, new Promise((r) => setTimeout(() => r('waits'), 5000))])).toBe(404);
      });
    }
    expect(await statusOf(id)).toBe('approved');
    expect((await taxes(id)).length).toBeGreaterThan(0);
    await undo(id);
  });

  it('names the runs of the same workers that may have counted it, and the month whose SUA was generated', async () => {
    const first = await fortnight('2026-04-16', '2026-04-30');
    // Another month, no yearly exemption used: it read nothing of the first one.
    const may = await fortnight('2026-05-16', '2026-05-31', 'calculated');
    const april = await runIn(await period('2026-04-20', '2026-04-20', '2026-04-30'), 'calculated', [worker[0]]);
    await query(
      `INSERT INTO tax_form_filings (tenant_id, entity_id, form_type, tax_year, period, status, data)
       VALUES ($1, $2, 'sua', 2026, '04', 'draft', '{}'), ($1, $2, 'sua', 2026, '05', 'draft', '{}')`, [f.tenantId, f.entityId]);
    const r = await cli(['void', first, '--dry-run', '--json']);
    expect(rowOf(r)).toMatchObject({ sua_months: ['2026-04'], later_runs: [`${april} calculated 2026-04-30`] });
    const said = await cli(['void', first, '--dry-run', '--format', 'table']);
    expect(said.err).toContain('The SUA of 2026-04 of this company was already generated');
    expect(said.err).toContain(`calculate them again: ${april}`);
    for (const id of [first, may, april]) await undo(id);
    await query(`DELETE FROM tax_form_filings WHERE tenant_id = $1 AND form_type = 'sua'`, [f.tenantId]);
  });
});

// A period takes any number of runs of these types, and one regular run: without `--type` the advice asked for a regular one.
describe.each(PAY_RUN_TYPES)('the advice after voiding a run of type %s', (type) => {
  it('creates another of that type in its period, in both languages, also beside a regular one', async () => {
    const calendar = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, 'Of the advice', 'quincenal', 'MX', '2026-01-01', true)`, [calendar, f.tenantId, f.entityId]);
    const inPeriod = await period('2026-04-01', '2026-04-15', '2026-04-15', calendar);
    if (type !== 'regular') await runIn(inPeriod, 'draft');
    let run = await runIn(inPeriod, 'draft', worker, 5000, type);
    for (const language of LANGUAGES) {
      setLanguage(language);
      const done = await cli(['void', run, '--reason', 'Wrong wages', '--yes', '--format', 'table']);
      resetLanguage();
      const advice = /`mnemosine pay-run ([^`]+)`/.exec(done.err)?.[1];
      expect(advice, done.err).toBe(`create --period ${inPeriod} --type ${type}`);
      const made = await cli([...advice!.split(' '), '--json']);
      expect(made.exitCode, made.err).toBe(0);
      expect(rowOf(made)).toMatchObject({ type, status: 'draft' });
      run = String(rowOf(made).id);
    }
  });
});

// `provision_cuotas_patronales` = mensual_al_cierre: the employer's quotas are
// one row of the month, with no run, that adds every approved run of it.
describe('the employer quotas booked once a month', () => {
  const amount = (rows: string[], tax: string) => Number(rows.find((r) => r.startsWith(tax))?.split(' ')[2] ?? '0');

  beforeAll(async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'provision_cuotas_patronales', 'mensual_al_cierre', f.userId, 'test');
  });

  it('void one of two and the row equals the other; void both and there is no row', async () => {
    const first = await fortnight('2026-06-01', '2026-06-15');
    const alone = await taxes(null, '2026-06');
    expect(alone).toHaveLength(2);
    const second = await fortnight('2026-06-16', '2026-06-30');
    const both = await taxes(null, '2026-06');
    expect(amount(both, 'imss_employer')).toBeGreaterThan(amount(alone, 'imss_employer'));

    const r = await cli(['void', second, '--reason', 'Wrong wages', '--yes', '--json']);
    expect((rowOf(r).month_quotas as string[]).length).toBe(2);
    expect((rowOf(r).month_quotas as string[])[0]).toMatch(/^imss_employer 2026-06: \d+\.\d\d -> \d+\.\d\d$/);
    expect(await taxes(null, '2026-06')).toEqual(alone);
    await undo(first);
    expect(await taxes(null, '2026-06')).toEqual([]);
  });

  it('a period across two months is taken out of both', async () => {
    const stays = await fortnight('2026-07-01', '2026-07-15');
    const july = await taxes(null, '2026-07');
    const straddle = await fortnight('2026-07-20', '2026-08-05');
    expect(await taxes(null, '2026-08')).toHaveLength(2);
    expect(await taxes(null, '2026-07')).not.toEqual(july);
    await undo(straddle);
    expect(await taxes(null, '2026-07')).toEqual(july);
    expect(await taxes(null, '2026-08')).toEqual([]);
    await undo(stays);
  });

  it('a run that was never approved does not touch the row', async () => {
    const stays = await fortnight('2026-08-01', '2026-08-15');
    const august = await taxes(null, '2026-08');
    const id = await fortnight('2026-08-16', '2026-08-31', 'calculated');
    expect((await undo(id)).quotas).toEqual([]);
    expect(await taxes(null, '2026-08')).toEqual(august);
    await undo(stays);
  });

  it('refused while the row that has the run in it is no longer pending', async () => {
    const id = await fortnight('2026-09-01', '2026-09-15');
    await query(
      `UPDATE employer_tax_liabilities SET status = 'deposited' WHERE entity_id = $1 AND pay_run_id IS NULL AND period_start = '2026-09-01' AND tax_type = 'imss_employer'`,
      [f.entityId]);
    const before = await taxes(null, '2026-09');
    const r = await cli(['void', id, '--reason', 'test', '--yes']);
    expect(r.exitCode).toBe(5);
    expect(r.err).toContain('imss_employer MX 2026-09');
    expect(await statusOf(id)).toBe('approved');
    expect(await taxes(null, '2026-09')).toEqual(before);
  });

  it.each([
    ['as it is', 1, (id: string) => id],
    ['in capitals', 2, (id: string) => id.toUpperCase()],
    ['with no hyphens', 3, (id: string) => id.replaceAll('-', '')],
    ['in braces', 4, (id: string) => `{${id}}`],
  ])('the run typed %s is the same run: refused once its quota is deposited, and pending it leaves no row', async (_how, day, typed) => {
    const id = await fortnight(`2026-10-0${day + 1}`, '2026-10-15');
    const { rows: [own] } = await query<{ status: string }>(
      `SELECT status FROM employer_tax_liabilities WHERE entity_id = $1 AND pay_run_id IS NULL AND period_start = '2026-10-01' AND tax_type = 'infonavit_employer'`, [f.entityId]);
    expect(own.status).toBe('pending');
    const settle = (status: string) => query(
      `UPDATE employer_tax_liabilities SET status = $2 WHERE entity_id = $1 AND pay_run_id IS NULL AND period_start = '2026-10-01' AND tax_type = 'infonavit_employer'`, [f.entityId, status]);
    await settle('deposited');
    const before = [await statusOf(id), await taxes(null, '2026-10'), await balances()];
    await expect(undo(typed(id))).rejects.toMatchObject({ messageKey: { key: 'payrun.void.month_not_pending' } });
    expect([await statusOf(id), await taxes(null, '2026-10'), await balances()]).toEqual(before);
    await settle('pending');
    expect((await undo(typed(id))).quotas.map((q) => q.now)).toEqual([null, null]);
    expect([await statusOf(id), await taxes(null, '2026-10')]).toEqual(['voided', []]);
  });

  // The row keeps an amount and a status, not its runs: of two runs with the same quota, either one adds up.
  it('a second run approved after the deposit of the first: neither is voided, and a run with no quota is', async () => {
    const book = async () => ({ rows: await taxes(null, '2026-12'), balances: await balances() });
    // Two runs of the same days, so the quota is the same to the cent; each pays one worker.
    const otherSchedule = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, 'Second', 'quincenal', 'MX', '2026-01-01', true)`, [otherSchedule, f.tenantId, f.entityId]);
    const december = await period('2026-12-02', '2026-12-14');
    const first = await runIn(december, 'approved', [worker[0]]);
    await postPayRunEntry(first, f.userId, f.tenantId, f.entityId, 'check');
    const paid = await taxes(null, '2026-12');
    await query(
      `UPDATE employer_tax_liabilities SET status = 'deposited' WHERE entity_id = $1 AND pay_run_id IS NULL AND period_start = '2026-12-01'`, [f.entityId]);
    const second = await runIn(await period('2026-12-02', '2026-12-14', '2026-12-14', otherSchedule), 'approved', [worker[1]]);
    const before = await book();
    expect(before.rows).toEqual(paid.map((r) => r.replace('pending', 'deposited')));
    const { rows: quotas } = await query<{ q: string }>(
      `SELECT DISTINCT imss_employer::text || ' ' || infonavit_employer::text AS q FROM paychecks WHERE pay_run_id = ANY($1::uuid[])`, [[first, second]]);
    expect(quotas).toHaveLength(1);
    for (const id of [first, second]) {
      const r = await cli(['void', id, '--reason', 'test', '--yes']);
      expect(r.exitCode, r.err).toBe(5);
      expect(r.err).toContain('does not say which runs it paid');
      expect(r.err).toContain('imss_employer MX 2026-12');
      expect(r.err).toContain('infonavit_employer MX 2026-12');
      expect(await statusOf(id)).toBe('approved');
      expect(await book()).toEqual(before);
    }
    // One of the two taxes no longer pending is enough, whatever its status is called.
    for (const [tax, status] of [['imss_employer', 'late'], ['infonavit_employer', 'waived']]) {
      await query(
        `UPDATE employer_tax_liabilities SET status = CASE WHEN tax_type = $2 THEN $3 ELSE 'pending' END
          WHERE entity_id = $1 AND pay_run_id IS NULL AND period_start = '2026-12-01'`, [f.entityId, tax, status]);
      await expect(undo(first)).rejects.toMatchObject({ messageKey: { key: 'payrun.void.month_not_pending' } });
    }
    // A run with no quota of the month was not in what was paid.
    const bonus = await runIn(december, 'approved', [worker[0]], 1000, 'bonus');
    expect((await undo(bonus)).quotas).toEqual([]);
    expect(await statusOf(bonus)).toBe('voided');
    await query(`UPDATE employer_tax_liabilities SET status = 'pending' WHERE entity_id = $1 AND period_start = '2026-12-01'`, [f.entityId]);
    // Pending again by hand, with the quota of one of the two: nothing says of which. Once it has both, each goes.
    for (const id of [second, first]) {
      await expect(undo(id)).rejects.toMatchObject({ messageKey: { key: 'payrun.void.month_undetermined' } });
      expect((await book()).rows).toEqual(paid);
    }
    await query(`UPDATE employer_tax_liabilities SET amount = amount * 2 WHERE entity_id = $1 AND pay_run_id IS NULL AND period_start = '2026-12-01'`, [f.entityId]);
    await undo(second);
    expect(await taxes(null, '2026-12')).toEqual(paid);
    await undo(first);
    expect(await taxes(null, '2026-12')).toEqual([]);
  });

  describe('a worker is of another company since the approval', () => {
    let sister: string;
    /** Each case has its own calendar: the same days serve them all. */
    let calendar: string;
    const of = async (start: string, end: string, employees = worker) => runIn(await period(start, end, end, calendar), 'approved', employees);
    const move = (employees: string[], to: string) => query('UPDATE employees SET entity_id = $2 WHERE id = ANY($1::uuid[])', [employees, to]);
    const everything = async (id: string) => [await statusOf(id), await taxes(null, '2026-11'), await balances()];
    const status = (to: string) => query(
      `UPDATE employer_tax_liabilities SET status = $2 WHERE entity_id = $1 AND pay_run_id IS NULL AND period_start = '2026-11-01'`, [f.entityId, to]);
    /** A run whose worker went to the sister between the calculation and the approval: the row does not count them. */
    const leftBeforeApproval = async (start: string, end: string, employees: string[], left: string): Promise<string> => {
      const id = await runIn(await period(start, end, end, calendar), 'calculated', employees);
      await move([left], sister);
      await approvePayRun(id, f.userId, scope);
      return id;
    };
    /** An approved run of 2 to 14 November in a second calendar: the days of another run of the case, with other workers. */
    const fromAnotherCalendar = async (employees: string[]): Promise<string> => {
      const other = uuidv4();
      await query(
        `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
         VALUES ($1, $2, $3, 'Beside it', 'quincenal', 'MX', '2026-01-01', true)`, [other, f.tenantId, f.entityId]);
      return runIn(await period('2026-11-02', '2026-11-14', '2026-11-14', other), 'approved', employees);
    };
    beforeAll(async () => { sister = (await crearEntidadHermana(f, 'MNE-001-1099 · where they went')).entityId; });
    beforeEach(async () => {
      calendar = uuidv4();
      await query(
        `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
         VALUES ($1, $2, $3, 'Of the case', 'quincenal', 'MX', '2026-01-01', true)`, [calendar, f.tenantId, f.entityId]);
    });
    afterEach(() => move(worker, f.entityId));

    it('the only run of the month: refused once deposited, and pending it leaves nothing', async () => {
      const id = await of('2026-11-01', '2026-11-15');
      expect(await taxes(null, '2026-11')).toHaveLength(2);
      await move(worker, sister);
      await status('deposited');
      const before = await everything(id);
      await expect(undo(id)).rejects.toMatchObject({ messageKey: { key: 'payrun.void.month_not_pending' } });
      expect(await everything(id)).toEqual(before);
      await status('pending');
      expect((await undo(id)).quotas.map((q) => q.now)).toEqual([null, null]);
      expect(await everything(id)).toEqual(['voided', [], before[2]]);
    });

    it('beside another run: what stays is what that one owes, with the worker who left', async () => {
      const stays = await of('2026-11-01', '2026-11-12');
      const alone = await taxes(null, '2026-11');
      const id = await of('2026-11-16', '2026-11-30');
      await move([worker[1]], sister);
      await undo(id);
      expect(await taxes(null, '2026-11')).toEqual(alone);
      await undo(stays);
      expect(await taxes(null, '2026-11')).toEqual([]);
    });

    it('one was already of the other company at the approval and one left later: the only run of the month leaves nothing', async () => {
      const id = await leftBeforeApproval('2026-11-01', '2026-11-15', worker, worker[1]);
      expect((await undo(id, { dryRun: true })).quotas.map((q) => q.now)).toEqual([null, null]);
      await move([worker[0]], sister);
      expect((await undo(id)).quotas.map((q) => q.now)).toEqual([null, null]);
      expect(await taxes(null, '2026-11')).toEqual([]);
    });

    it('beside another run, one gone before the approval and one after: the only choice of workers that adds up is written', async () => {
      const stays = await leftBeforeApproval('2026-11-01', '2026-11-12', worker, worker[1]);
      const alone = await taxes(null, '2026-11');
      const id = await of('2026-11-16', '2026-11-30', [worker[0]]);
      await move([worker[0]], sister);
      await undo(id);
      expect(await taxes(null, '2026-11')).toEqual(alone);
      await undo(stays);
      expect(await taxes(null, '2026-11')).toEqual([]);
    });

    // Two runs of the same days, each with one worker: the quota is the same to the cent, so the row holds one of them and cannot say which.
    it('two runs with the same quota and their workers exchanged since the approval: neither is voided', async () => {
      const [a, b] = [
        await leftBeforeApproval('2026-11-02', '2026-11-14', [worker[0]], worker[0]),
        await fromAnotherCalendar([worker[1]]),
      ];
      const row = await taxes(null, '2026-11');
      expect(row).toHaveLength(2);
      await move([worker[0]], f.entityId);
      await move([worker[1]], sister);
      for (const id of [a, b]) {
        const before = await everything(id);
        const r = await cli(['void', id, '--reason', 'test', '--yes']);
        expect([r.exitCode, r.err]).toEqual([5, expect.stringContaining('does not say what it holds of each run')]);
        expect(r.err).toContain('infonavit_employer MX 2026-11');
        expect(await everything(id)).toEqual(before);
      }
      // All of them here again: who is here today still says nothing of the day of each approval.
      await move([worker[1]], f.entityId);
      for (const id of [a, b]) {
        const before = await everything(id);
        await expect(undo(id)).rejects.toMatchObject({ messageKey: { key: 'payrun.void.month_undetermined' } });
        expect(await everything(id)).toEqual(before);
      }
      // Put right by hand, with the quota of the two: each one is voided and the other stays.
      await query(`UPDATE employer_tax_liabilities SET amount = amount * 2 WHERE entity_id = $1 AND pay_run_id IS NULL AND period_start = '2026-11-01'`, [f.entityId]);
      await undo(a);
      expect(await taxes(null, '2026-11')).toEqual(row);
      await undo(b);
      expect(await taxes(null, '2026-11')).toEqual([]);
    });

    it('the same two runs with nobody moved: each is voided and the other stays', async () => {
      const a = await of('2026-11-02', '2026-11-14', [worker[0]]);
      const alone = await taxes(null, '2026-11');
      const b = await fromAnotherCalendar([worker[1]]);
      expect(await taxes(null, '2026-11')).not.toEqual(alone);
      await undo(a);
      expect(await taxes(null, '2026-11')).toEqual(alone);
      await undo(b);
      expect(await taxes(null, '2026-11')).toEqual([]);
    });

    it('nothing adds up to the row: refused, with nothing written', async () => {
      const stays = await of('2026-11-01', '2026-11-12', [worker[0]]);
      const id = await of('2026-11-16', '2026-11-30', [worker[1]]);
      await move([worker[1]], sister);
      await query(`UPDATE employer_tax_liabilities SET amount = amount + 0.01 WHERE entity_id = $1 AND pay_run_id IS NULL AND period_start = '2026-11-01'`, [f.entityId]);
      const before = await everything(id);
      await expect(undo(id)).rejects.toMatchObject({ messageKey: { key: 'payrun.void.month_undetermined' } });
      expect(await everything(id)).toEqual(before);
      await query(`UPDATE employer_tax_liabilities SET amount = amount - 0.01 WHERE entity_id = $1 AND pay_run_id IS NULL AND period_start = '2026-11-01'`, [f.entityId]);
      for (const run of [id, stays]) await undo(run);
      expect(await taxes(null, '2026-11')).toEqual([]);
    });

    // The run asked about holds its own rows. An earlier version added it to the month as well; this one does not.
    describe('beside a run with rows of its own', () => {
      const answer = (value: string) => query(
        `UPDATE policy_decisions SET resolved_value = $2 WHERE tenant_id = $1 AND key = 'provision_cuotas_patronales'`, [f.tenantId, value]);
      const withOwnRows = async (start: string, end: string, employees: string[]): Promise<string> => {
        await answer('por_corrida');
        const id = await of(start, end, employees);
        await answer('mensual_al_cierre');
        return id;
      };
      const history = {
        /** This version: the month counted B, whose worker left later. */
        'counted only the other run': async (_a: string, b: () => Promise<string>) => {
          const id = await b();
          await move([worker[1]], sister);
          return id;
        },
        /** An earlier version: the month counted A beside A's own rows, and not B, whose worker had already left. */
        'counted only this run': async (a: string, b: () => Promise<string>) => {
          const id = await b();
          await move([worker[1]], sister);
          await query('DELETE FROM employer_tax_liabilities WHERE entity_id = $1 AND pay_run_id IS NULL AND period_start = $2', [f.entityId, '2026-11-01']);
          await query(
            `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, pay_run_id, tax_type, jurisdiction, period_start, period_end, amount, due_date, deposit_frequency, status)
             SELECT tenant_id, entity_id, NULL, tax_type, jurisdiction, '2026-11-01', '2026-11-30', amount, due_date, deposit_frequency, 'pending'
               FROM employer_tax_liabilities WHERE pay_run_id = $1 AND tax_type IN ('imss_employer', 'infonavit_employer')`, [a]);
          return id;
        },
      };
      const quotas = async (id: string) => (await taxes(id)).map((r) => r.split(' ')[2]);

      it.each(Object.entries(history))('the same quota, and the month %s: the two cannot be told apart, so it is refused', async (_which, make) => {
        const a = await withOwnRows('2026-11-02', '2026-11-14', [worker[0]]);
        const b = await make(a, () => fromAnotherCalendar([worker[1]]));
        expect((await taxes(null, '2026-11')).map((r) => r.split(' ')[2])).toEqual(await quotas(a));
        const before = [await everything(a), await taxes(a)];
        await expect(undo(a)).rejects.toMatchObject({ messageKey: { key: 'payrun.void.month_undetermined' } });
        expect([await everything(a), await taxes(a)]).toEqual(before);
        // Seen from B, whose quota is the row in one reading and is not in it in the other: nothing of the month stays in either.
        await move([worker[1]], f.entityId);
        await undo(b);
        expect(await taxes(null, '2026-11')).toEqual([]);
        await undo(a);
        expect(await taxes(a)).toEqual([]);
      });

      it.each(Object.entries(history))('different quotas, and the month %s: the amount says which, and it is voided', async (which, make) => {
        const a = await withOwnRows('2026-11-02', '2026-11-14', [worker[0]]);
        const b = await make(a, () => of('2026-11-16', '2026-11-20', [worker[1]]));
        const row = await taxes(null, '2026-11');
        await undo(a);
        expect(await taxes(null, '2026-11')).toEqual(which === 'counted only this run' ? [] : row);
        await undo(b);
        expect(await taxes(null, '2026-11')).toEqual([]);
      });
    });

    it('one who came back after the approval was not in the row, and the amount says so: the month is left owing nothing', async () => {
      const stays = await leftBeforeApproval('2026-11-01', '2026-11-15', [worker[1]], worker[1]);
      const id = await of('2026-11-16', '2026-11-20', [worker[0]]);
      const row = await taxes(null, '2026-11');
      await move([worker[1]], f.entityId);
      const mine = async (paycheckOf: string) => (await query<{ q: string }>(
        'SELECT imss_employer::text AS q FROM paychecks WHERE pay_run_id = $1', [paycheckOf])).rows[0].q;
      expect([amount(row, 'imss_employer'), amount(row, 'imss_employer') < Number(await mine(stays))]).toEqual([Number(await mine(id)), true]);
      // Never what the other run would owe today: that would be more than the month had.
      expect((await undo(id)).quotas.map((q) => [q.was, q.now])).toEqual(row.map((r) => [r.split(' ')[2], null]));
      expect(await taxes(null, '2026-11')).toEqual([]);
      expect((await undo(stays)).quotas).toEqual([]);
      expect(await taxes(null, '2026-11')).toEqual([]);
    });
  });

  it('a run with rows of its own is not added to the month as well, by an approval or by a void', async () => {
    const answer = (value: string) => query(
      `UPDATE policy_decisions SET resolved_value = $2 WHERE tenant_id = $1 AND key = 'provision_cuotas_patronales'`, [f.tenantId, value]);
    await answer('por_corrida');
    const own = await fortnight('2026-10-01', '2026-10-15');
    const ownRows = await taxes(own);
    await answer('mensual_al_cierre');
    const second = await fortnight('2026-10-16', '2026-10-31');
    // What the month owes is the two runs, once each: the days are 15 and 16.
    const month = await taxes(null, '2026-10');
    expect(amount(month, 'imss_employer')).toBeLessThan(amount(ownRows, 'imss_employer') * 1.5);
    await undo(second);
    expect(await taxes(null, '2026-10')).toEqual([]);
    expect(await taxes(own)).toEqual(ownRows);
    expect((await undo(own)).quotas).toEqual([]);
    expect(await taxes(own)).toEqual([]);
  });

  it('a run voided while another of the month is being approved: the month ends with the one that stays', async () => {
    const a = await fortnight('2026-11-01', '2026-11-15');
    const b = await fortnight('2026-11-16', '2026-11-30', 'calculated');
    const waiting = async (n: number) => {
      for (let i = 0; i < 200; i++) {
        const { rows } = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
        if (rows[0].n >= n) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`nobody waits for the month (${n})`);
    };
    let voiding: Promise<unknown> | undefined;
    let approving: Promise<unknown> | undefined;
    // The month is held by a third transaction, so the void queues first and the approval after it.
    await withTransaction(async (holder) => {
      const key = [f.tenantId, f.entityId, 'imss_employer', 'MX', '2026-11-01'].join('|');
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [key]);
      voiding = undo(a);
      await waiting(1);
      approving = approvePayRun(b, f.userId, scope);
      await waiting(2);
    });
    await Promise.all([voiding, approving]);
    const together = await taxes(null, '2026-11');
    // The month with `b` alone, recomputed with nobody beside it.
    await undo(b);
    expect(await taxes(null, '2026-11')).toEqual([]);
    const again = await runIn((await query<{ p: string }>('SELECT pay_period_id AS p FROM pay_runs WHERE id = $1', [b])).rows[0].p);
    expect(together).toEqual(await taxes(null, '2026-11'));
    await undo(again);
  });
});

// A US run: the yearly caps, whoever eats them. FUTA stops at 7,000.00 of the
// year: with 6,000.00 in a run nobody approves, the next 2,000.00 had 1,000.00
// of room, 6.00 at 0.6 %. Voided, the whole 2,000.00 is taxed: 12.00.
describe('a calculated run nobody approves eats the caps of the year until it is voided', () => {
  it('after the void the next run, calculated again, has the whole room', async () => {
    const us = await crearInquilino('MNE-001-1099 · US caps', { pais: 'US' });
    const usScope = entityScope(us.tenantId, us.entityId);
    const [usSchedule, employee] = [uuidv4(), uuidv4()];
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2026-01-01', true)`, [usSchedule, us.tenantId, us.entityId]);
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, status, country_code,
         ssn_encrypted, pay_schedule_id, salary_type, currency_code, w4_data, work_state)
       VALUES ($1, $2, $3, 'US-1', 'Worker', 'One', '2024-01-01', 'active', 'US', $4, $5, 'salary', 'USD', '{"filing_status":"single"}'::jsonb, 'TX')`,
      [employee, us.tenantId, us.entityId, encrypt('000-00-1099'), usSchedule]);
    const month = async (m: string, end: string, amount: number, id?: string): Promise<{ id: string; futa: string }> => {
      let periodId = '';
      if (!id) {
        periodId = uuidv4();
        await query(
          `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
           VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`, [periodId, us.tenantId, usSchedule, `2026-${m}-01`, `2026-${m}-${end}`]);
      }
      const input = {
        tenant_id: us.tenantId, pay_period_id: periodId, created_by: us.userId,
        employee_inputs: [{ employee_id: employee, earnings: [{ earning_type: 'salary', amount }] }],
      };
      const runId = id ?? await createPayRun(input, usScope);
      await calculatePayRun(runId, input, usScope);
      const { rows } = await query<{ futa: string }>(`SELECT futa::numeric(14,2)::text AS futa FROM paychecks WHERE pay_run_id = $1`, [runId]);
      return { id: runId, futa: rows[0].futa };
    };
    const june = await month('06', '30', 6000);
    const july = await month('07', '31', 2000);
    expect(july.futa).toBe('6.00');
    const done = await voidPayRun(usScope, june.id, { userId: us.userId, reason: 'Nobody approves it' });
    expect(done.laterRuns).toEqual([{ id: july.id, status: 'calculated', pay_date: '2026-07-31' }]);
    expect((await month('07', '31', 2000, july.id)).futa).toBe('12.00');

    // Approved, its own federal and state rows go with it.
    await approvePayRun(july.id, us.userId, usScope);
    const owed = async () => (await query('SELECT 1 FROM employer_tax_liabilities WHERE tenant_id = $1 AND pay_run_id = $2', [us.tenantId, july.id])).rowCount;
    expect(await owed()).toBeGreaterThan(0);
    expect((await voidPayRun(usScope, july.id, { userId: us.userId, reason: 'x' })).federalDatesKept).toBe(false);
    expect(await owed()).toBe(0);
  });
});
