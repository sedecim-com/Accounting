import { isDeepStrictEqual } from 'node:util';
import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../../database/connection.js';
import type { EntityScope } from '../../../database/scope.js';
import type { TranslationKey } from '../../../i18n/index.js';
import { ConflictError, NotFoundError, ValidationError } from '../../../utils/errors.js';
import { payRunStateTransitions } from '../../../api/rest/middleware/metrics.js';
import { attestEntryAsync, voidJournalEntryInTx } from '../../accounting/posting.js';
import { registrarAuditoria } from '../../audit/audit-log.js';
import { FREE_TO_STAMP } from '../../integrations/mexico/pac/stamp-once.js';
import { lockPtuYear, ptuOfRun } from '../mx/ptu-run.js';
import { alcanceDeCorrida } from './alcance-nomina.js';
import { SUBORDINATE_CONTRACTS, WAGES_REGIME } from './employee-service.js';
import { finDeMes, inicioDeMes, takeOutOfMonthlyQuotas, type OwnQuotaRow, type QuotaOfMonth } from './employer-liability-service.js';
import {
  PAYROLL_DRAFT_PRODUCER, PAY_RUN_PAYMENT_SOURCE, payRunPaymentReference, payRunReference, referenceKey, referenceKeySql,
} from './pay-run-entry-link.js';
import type { PayRunStatus } from './pay-run-release.js';
import type { PAY_RUN_TYPES } from '../../../database/enums.js';

// ============================================================
// A PAY RUN NOT YET PAID IS VOIDED WHOLE — MNE-001-1099 (#1416)
//
// `pay-run void` and `ptu void` (MNE-001-943) are this one act. In one
// transaction: the mirror of the run's entry and of its payment entry, the
// run's pending rows of employer tax out, the run `voided` with its reason,
// the month-end quotas of the employer recomputed without it, and the audit
// row. Every reader of payroll already leaves a voided run out, and its period
// takes a new regular run (MNE-001-659).
//
// CONTRACT: `voided` is reached from draft, calculated or approved, and never
// from paid; nothing leaves `voided`.
//
// Refused, by key, when voiding would leave something outside: a run already
// paid, a paycheck with a CFDI in force or in a deposit file, a draft in
// `mnemosine review`, a tax row no longer pending. A second call finds the run
// voided and is refused, so nothing is reversed twice.
//
// WHAT A PERSON CONFIRMS IS WHAT IS WRITTEN. The rehearsal returns what the
// question shows (`shown`); the act reads it again under the lock of the run and
// is refused, with nothing written, when any of it changed.
//
// What it names or lists is of the scope's company and firm, never of another
// company a record is tied to: a paycheck of a worker of another one is only
// counted. A FIGURE OF THE ACT IS OF THE WHOLE RUN: its net pay, its PTU, its
// count of employees and its entries, which are what is undone. The PTU was
// once added over the workers of this company, and a person confirmed 100.00
// of a run whose entry of 300.00 was reversed. The guards (a CFDI in force, a
// deposit file) look at every paycheck of the run too. A run out of the scope
// is not found before any of its paychecks is locked.
// ============================================================

type PayRunType = (typeof PAY_RUN_TYPES)[number];

/** The states a run is voided from. A paid one is not: the money left. */
const VOIDABLE: readonly string[] = ['draft', 'calculated', 'approved'] satisfies PayRunStatus[];
/** A PTU run is born calculated by `ptu run`; it is a draft only before that. */
const VOIDABLE_PTU: readonly string[] = ['calculated', 'approved'] satisfies PayRunStatus[];

/** A live run of the same workers that may have counted the voided one. */
export interface LaterRun { id: string; status: 'calculated' | 'approved' | 'paid'; pay_date: string }

/** What the question of a void shows, by identity: a count alone would not see one entry replaced by another. */
export interface VoidShown {
  status: string;
  net: string;
  /** Employee and net pay of each paycheck of a worker of this company. */
  employees: string[];
  /** How many paychecks are of workers of another company; their pay is in `net`. */
  others: number;
  /** The ids of the entries it reverses. */
  entries: string[];
  ptu: { year: number; amount: string } | null;
}

/** The refusal of an act whose run is no longer what was shown. */
export const VOID_CHANGED = 'payrun.void.changed' satisfies TranslationKey;

export interface PayRunVoided {
  from: string;
  /** Its type and its period: what a run in its place is created with. */
  type: PayRunType;
  period: string;
  shown: VoidShown;
  workers: number;
  /** The PTU year and the PTU of the whole run, when `ptu run` calculated it. */
  ptu: { year: number; amount: string } | null;
  /** The number of each mirror posted. Empty when the run had not reached the ledger. */
  reversals: string[];
  /** Rows of employer tax of the run that were taken out. */
  taxRows: number;
  /** Month-end rows of the employer's quotas recomputed without the run. */
  quotas: QuotaOfMonth[];
  /** The months ('YYYY-MM') of the run whose SUA was already generated for the company: its file may still have these days. */
  suaMonths: string[];
  laterRuns: LaterRun[];
  /** Other runs hold pending federal deposits, whose date this one may have brought forward. */
  federalDatesKept: boolean;
}

/** Which door asks: `ptu void` keeps its own words and takes only a PTU run. */
type Door = 'run' | 'ptu';

/** Rolls the rehearsal back, carrying what it would have done. */
class Rehearsal extends Error {
  constructor(readonly result: PayRunVoided) {
    super('rehearsal');
  }
}

export async function voidPayRun(
  scope: EntityScope,
  payRunId: string,
  act: { userId: string; reason: string; dryRun?: boolean; door?: Door; shown?: VoidShown }
): Promise<PayRunVoided> {
  let done: Awaited<ReturnType<typeof voidOn>>;
  try {
    done = await withTransaction(async (client) => {
      const outcome = await voidOn(client, scope, payRunId, act);
      if (act.dryRun) throw new Rehearsal(outcome.result);
      return outcome;
    });
  } catch (error) {
    if (error instanceof Rehearsal) return error.result;
    throw error;
  }
  for (const id of done.mirrors) attestEntryAsync(scope.tenantId, scope.entityId, id);
  payRunStateTransitions.inc({ from: done.result.from, to: 'voided', country: done.result.ptu ? 'MX' : 'unknown' });
  return done.result;
}

async function voidOn(
  client: pg.PoolClient,
  scope: EntityScope,
  typedId: string,
  { userId, reason, door = 'run', shown }: { userId: string; reason: string; door?: Door; shown?: VoidShown }
): Promise<{ mirrors: string[]; result: PayRunVoided }> {
  const { tenantId, entityId } = scope;
  const inScope = alcanceDeCorrida(scope, 'pay_runs.pay_period_id', 2);

  // Two orders meet here. A calculation and a deposit file take the run and then
  // its paychecks; a stamp takes its paycheck and then the run, FOR KEY SHARE,
  // which FOR NO KEY UPDATE lets by. So: the run that way, its paychecks (a stamp
  // under way ends first), and only then the run FOR UPDATE, which is what makes
  // a stamp that waited read `voided` and not the version it first saw.
  const held = await client.query<{ id: string }>(
    `SELECT id::text AS id FROM pay_runs WHERE id = $1 AND ${inScope.sql} FOR NO KEY UPDATE`, [typedId, ...inScope.valores]
  );
  if (held.rowCount === 0) throw new NotFoundError('Pay run', typedId);
  // From here on the id is the row's: a person may type it in capitals, in braces or with no hyphens.
  const payRunId = held.rows[0].id;
  await client.query('SELECT 1 FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2 ORDER BY id FOR UPDATE', [payRunId, tenantId]);
  const { rows: [run] } = await client.query<{
    status: PayRunStatus; type: PayRunType; net: string; journal_entry_id: string | null; pay_period_id: string; period_start: string; period_end: string;
  }>(
    `SELECT status, run_type AS type, total_net_pay::text AS net, journal_entry_id, pay_period_id,
            (SELECT period_start::text FROM pay_periods WHERE id = pay_runs.pay_period_id) AS period_start,
            (SELECT period_end::text FROM pay_periods WHERE id = pay_runs.pay_period_id) AS period_end
       FROM pay_runs WHERE id = $1 AND ${inScope.sql} FOR UPDATE`,
    [payRunId, ...inScope.valores]
  );
  if (!run) throw new NotFoundError('Pay run', payRunId);
  const ptu = await ptuOfRun(client, tenantId, payRunId);
  if (door === 'ptu' && !ptu) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.ptu.void.not_a_ptu_run', params: { run: payRunId } });
  }
  // A PTU run is counted by the sheet of its year, whichever door voids it.
  if (ptu) await lockPtuYear(client, entityId, ptu.year);

  if (!(door === 'ptu' ? VOIDABLE_PTU : VOIDABLE).includes(run.status)) {
    const short = door === 'run' && run.status === 'paid' ? await subsidyOutsideRegime(client, scope, payRunId) : null;
    throw short ?? statusRefusal(door, payRunId, run.status, run.pay_period_id);
  }

  const { rows: [paychecks] } = await client.query<{ workers: number; pay: string[]; others: number; stamped: number; in_file: number }>(
    `SELECT COUNT(*)::int AS workers,
            COALESCE(array_agg(p.employee_id::text || ' ' || p.net_pay::text ORDER BY p.employee_id, p.id) FILTER (WHERE e.id IS NOT NULL), '{}') AS pay,
            COUNT(*) FILTER (WHERE e.id IS NULL)::int AS others,
            COUNT(*) FILTER (WHERE NOT (p.cfdi_status IS NULL OR p.cfdi_status = ANY($3::text[])))::int AS stamped,
            COUNT(*) FILTER (WHERE p.direct_deposit_batch_id IS NOT NULL)::int AS in_file
       FROM paychecks p
       LEFT JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id AND e.entity_id = $4
      WHERE p.pay_run_id = $1 AND p.tenant_id = $2`,
    [payRunId, tenantId, FREE_TO_STAMP, entityId]
  );
  if (door === 'ptu' && paychecks.stamped + paychecks.in_file > 0) {
    throw new ConflictError({ key: 'error.VALIDATION_ERROR.ptu.void.paycheck_out', params: { run: payRunId } });
  }
  if (paychecks.stamped > 0) {
    throw new ConflictError({ key: 'payrun.void.stamped', params: { run: payRunId, count: paychecks.stamped } });
  }
  if (paychecks.in_file > 0) {
    throw new ConflictError({ key: 'payrun.void.in_deposit_file', params: { run: payRunId, count: paychecks.in_file } });
  }

  const references = [payRunReference(payRunId), payRunPaymentReference(payRunId)].map(referenceKey);
  const { rows: drafts } = await client.query<{ id: string }>(
    `SELECT id FROM ai_drafts
      WHERE tenant_id = $1 AND entity_id = $2 AND ${referenceKeySql("payload->>'reference'")} = ANY($3::text[])
        AND ai_model = $4 AND status = 'pending_review'
      ORDER BY created_at, id`,
    [tenantId, entityId, references, PAYROLL_DRAFT_PRODUCER]
  );
  if (drafts.length > 0) {
    throw new ConflictError({
      key: door === 'ptu' ? 'error.VALIDATION_ERROR.ptu.void.draft_open' : 'payrun.void.draft_open',
      params: { run: payRunId, drafts: drafts.map((d) => d.id).join(', ') },
    });
  }

  // By its source, by the link of the run, and by the draft a person approved
  // before that link existed (MNE-001-069).
  const { rows: booked } = await client.query<{ id: string }>(
    `SELECT id FROM journal_entries
      WHERE entity_id = $1 AND status = 'posted' AND NOT is_reversal
        AND ((source_type = ANY($2) AND source_id = $3)
             OR id = $4
             OR id IN (SELECT d.journal_entry_id FROM ai_drafts d
                        WHERE d.tenant_id = $5 AND d.entity_id = $1 AND ${referenceKeySql("d.payload->>'reference'")} = ANY($6::text[])
                          AND d.ai_model = $7 AND d.status = 'approved'))
      ORDER BY source_type COLLATE "C", id`,
    [entityId, ['pay_run', PAY_RUN_PAYMENT_SOURCE], payRunId, run.journal_entry_id, tenantId, references, PAYROLL_DRAFT_PRODUCER]
  );
  const entries = await entriesInForce(client, entityId, booked.map((e) => e.id));

  const now: VoidShown = {
    status: run.status, net: run.net, employees: paychecks.pay, others: paychecks.others, entries, ptu,
  };
  if (shown && !isDeepStrictEqual(shown, now)) {
    throw new ConflictError({ key: VOID_CHANGED, params: { run: payRunId } });
  }

  const { rows: removed } = await client.query<OwnQuotaRow & { jurisdiction: string }>(
    `DELETE FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id = $3 AND status = 'pending'
      RETURNING jurisdiction, tax_type, amount::text AS amount, period_start::text AS period_start, period_end::text AS period_end`,
    [tenantId, entityId, payRunId]
  );
  const { rows: settled } = await client.query<{ tax: string }>(
    `SELECT concat_ws(' ', tax_type, jurisdiction, period_start::text, amount::text) AS tax
       FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id = $3
      ORDER BY 1`,
    [tenantId, entityId, payRunId]
  );
  if (settled.length > 0) throw taxRefusal(door, payRunId, settled.map((r) => r.tax));

  const mirrors: Array<{ id: string; number: string }> = [];
  for (const entry of entries) {
    const { reversal, followUps } = await voidJournalEntryInTx(client, entry, userId, reason);
    for (const m of [reversal, ...followUps]) if (m) mirrors.push({ id: m.id, number: m.entry_number });
  }

  const voided = await client.query(
    `UPDATE pay_runs SET status = 'voided', voided_at = NOW(), void_reason = $${inScope.valores.length + 2}
      WHERE id = $1 AND ${inScope.sql} AND status = $${inScope.valores.length + 3}`,
    [payRunId, ...inScope.valores, reason, run.status]
  );
  if (voided.rowCount !== 1) throw statusRefusal(door, payRunId, run.status, run.pay_period_id);

  // AFTER `voided`, never before: the month-end quotas are added again from the
  // approved runs that stay. Only an approved run was ever in them.
  const quotas = run.status === 'approved'
    ? await takeOutOfMonthlyQuotas(client, scope, payRunId, removed)
    : { changed: [], settled: [], undetermined: [] };
  for (const [key, rows] of [
    ['payrun.void.month_not_pending', quotas.settled], ['payrun.void.month_undetermined', quotas.undetermined],
  ] as const) {
    if (rows.length === 0) continue;
    throw new ConflictError({ key, params: { run: payRunId, rows: rows.map((q) => `${q.taxType} MX ${q.month} ${q.amount}`).join('; ') } });
  }

  const reversals = mirrors.map((m) => m.number);
  await registrarAuditoria(client, {
    tenantId, legalEntityId: entityId, userId, action: 'void', entityType: 'pay_runs', entityId: payRunId,
    oldValues: { status: run.status },
    newValues: { status: 'voided', ...(ptu ? { ptu_year: ptu.year, ptu: ptu.amount } : {}), reversals },
    reason,
  });
  return {
    mirrors: mirrors.map((m) => m.id),
    result: {
      from: run.status,
      type: run.type,
      period: run.pay_period_id,
      shown: now,
      workers: paychecks.workers,
      ptu,
      reversals,
      taxRows: removed.length,
      quotas: quotas.changed,
      suaMonths: run.status === 'approved' ? await suaMonthsOf(client, scope, payRunId, run) : [],
      laterRuns: await laterRunsOf(client, scope, payRunId, run.status === 'approved'),
      federalDatesKept: removed.some((r) => r.jurisdiction === 'US-FEDERAL') && (await hasFederalDeposits(client, scope)),
    },
  };
}

/**
 * What of each entry is still in the books (MNE-001-1099). A person may reverse
 * an entry by hand, and then its mirror, and so on: each act posts the opposite
 * of the last one. After an even number of them the entry stands again, by its
 * last mirror, which is the one to reverse; after an odd number nothing of it is
 * left. Each link is locked before its next one is read, so that a reversal
 * under way ends first and none starts until the void ends.
 */
async function entriesInForce(client: pg.PoolClient, entityId: string, booked: string[]): Promise<string[]> {
  const inForce: string[] = [];
  for (const entry of booked) {
    let stands = true;
    for (let id = entry; ; stands = !stands) {
      const { rows: [link] } = await client.query<{ next: string | null }>(
        'SELECT reversed_by_entry_id AS next FROM journal_entries WHERE id = $1 AND entity_id = $2 FOR UPDATE', [id, entityId]
      );
      if (link?.next) {
        id = link.next;
        continue;
      }
      if (stands) inForce.push(id);
      break;
    }
  }
  return inForce;
}

/** Why a run in this state is not voided, and what is done with it instead. */
function statusRefusal(door: Door, run: string, status: PayRunStatus, period: string): ConflictError {
  if (door === 'ptu') return new ConflictError({ key: 'error.VALIDATION_ERROR.ptu.void.status', params: { run, status } });
  const key: TranslationKey =
    status === 'paid' ? 'payrun.void.paid' : status === 'voided' ? 'payrun.void.already' : 'payrun.void.calculating';
  return new ConflictError({ key, params: { run, period } });
}

/**
 * A PAID run that gave the employment subsidy to someone who is not a wage
 * earner (MNE-001-1245): before MNE-001-1230 the calculation gave it to the
 * regimes 03 and 04. The money left, so the way out is not a void: it is
 * knowing what the employer still owes the SAT, and of whom. Null when no
 * paycheck of the run is so.
 *
 * CONTRACT (MNE-001-1245): the refusal of a paid run lists each of them, by
 * employee number, with the ISR its subsidy left without withholding plus the
 * subsidy handed over in cash. The run does not keep the regime and the
 * contract it was calculated with, so they are the employee's of today, read
 * as the calculation reads them; the text says so. A paycheck with the subsidy
 * whose worker is of another company today is counted beside the list, so that
 * the list is not taken for the whole run.
 */
async function subsidyOutsideRegime(client: pg.PoolClient, scope: EntityScope, payRunId: string): Promise<ConflictError | null> {
  const { rows } = await client.query<{
    here: boolean; worker: string; regime: string | null; contract: string | null; not_withheld: string; in_cash: string;
  }>(
    `SELECT e.id IS NOT NULL AS here, e.employee_number AS worker, e.tipo_regimen_sat AS regime, e.tipo_contrato_sat AS contract,
            LEAST(p.subsidio_empleo, p.isr_withheld)::text AS not_withheld,
            COALESCE(p.subsidio_entregado_efectivo, 0)::text AS in_cash
       FROM paychecks p
       LEFT JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id AND e.entity_id = $3
      WHERE p.pay_run_id = $1 AND p.tenant_id = $2 AND p.subsidio_empleo > 0
      ORDER BY e.employee_number COLLATE "C"`,
    [payRunId, scope.tenantId, scope.entityId]
  );
  const theirs = rows.filter((r) => r.here).filter((r) =>
    (r.regime?.trim() || WAGES_REGIME) !== WAGES_REGIME || !SUBORDINATE_CONTRACTS.test(r.contract?.trim() || '01')
  ).filter((r) => new Decimal(r.not_withheld).plus(r.in_cash).greaterThan(0)); // no ISR and no cash: nothing is missing
  if (theirs.length === 0) return null;
  return new ConflictError({
    key: 'payrun.void.paid_subsidy_outside_regime',
    params: {
      run: payRunId,
      workers: theirs.map((r) => `${r.worker} ${new Decimal(r.not_withheld).plus(r.in_cash).toFixed(2)}`).join('; '),
      cash: theirs.reduce((s, r) => s.plus(r.in_cash), new Decimal(0)).toFixed(2),
      others: rows.filter((r) => !r.here).length,
    },
  });
}

function taxRefusal(door: Door, run: string, rows: string[]): ConflictError {
  return new ConflictError({
    key: door === 'ptu' ? 'error.VALIDATION_ERROR.ptu.void.tax_deposited' : 'payrun.void.tax_not_pending',
    params: { run, rows: rows.join('; ') },
  });
}

/**
 * The months the run's quotas fall in whose SUA was already generated. The file
 * is of the company, and keeps whom it had: a worker of the run who is of
 * another company today was in it if they left afterwards, and neither the file
 * nor the record says when. So who they are of now is not asked, and nobody is
 * named (MNE-001-1099).
 */
async function suaMonthsOf(
  client: pg.PoolClient, scope: EntityScope, payRunId: string, period: { period_start: string; period_end: string }
): Promise<string[]> {
  const { rows } = await client.query<{ month: string }>(
    `SELECT DISTINCT f.tax_year || '-' || f.period AS month
       FROM tax_form_filings f
      WHERE f.tenant_id = $1 AND f.entity_id = $2 AND f.form_type = 'sua'
        AND f.tax_year || '-' || f.period BETWEEN $3 AND $4
        AND EXISTS (SELECT 1 FROM paychecks p
                     WHERE p.pay_run_id = $5 AND p.tenant_id = $1
                       AND COALESCE(p.imss_employer, 0) + COALESCE(p.imss_employee, 0) + COALESCE(p.infonavit_employer, 0) > 0)
      ORDER BY 1`,
    [scope.tenantId, scope.entityId, inicioDeMes(period.period_start).slice(0, 7), finDeMes(period.period_end).slice(0, 7), payRunId]
  );
  return rows.map((r) => r.month);
}

/**
 * The live runs of the same workers whose figures may have the voided run in
 * them. A calculated one is calculated again; an approved one keeps its
 * figures. What a paycheck reads of the others, and from where:
 *  · the same pay period: one IMSS quota, one subsidy, one overtime room;
 *  · the same month of the pay date: the subsidy of the month and the ISR of a
 *    separate payment. An earlier pay date counts a later run only once that
 *    one is approved (employment-subsidy-month.ts);
 *  · later in the year of the pay date: the yearly caps of a US worker, and in
 *    Mexico the yearly exemptions, when this run used one (isr-exemption.ts,
 *    social-welfare-exemption.ts);
 *  · the same garnishment order, whatever the year.
 */
async function laterRunsOf(client: pg.PoolClient, scope: EntityScope, payRunId: string, wasApproved: boolean): Promise<LaterRun[]> {
  const { rows } = await client.query<LaterRun>(
    `SELECT o.id, o.status, op.pay_date::text AS pay_date
       FROM pay_runs v
       JOIN pay_periods vp ON vp.id = v.pay_period_id AND vp.tenant_id = v.tenant_id
       JOIN pay_runs o ON o.tenant_id = v.tenant_id AND o.id <> v.id AND o.status IN ('calculated', 'approved', 'paid')
       JOIN pay_periods op ON op.id = o.pay_period_id AND op.tenant_id = o.tenant_id
       JOIN pay_schedules os ON os.id = op.pay_schedule_id AND os.tenant_id = op.tenant_id AND os.entity_id = $4
      WHERE v.id = $1 AND v.tenant_id = $2
        AND EXISTS (
          SELECT 1
            FROM paychecks vc
            JOIN paychecks oc ON oc.pay_run_id = o.id AND oc.tenant_id = v.tenant_id AND oc.employee_id = vc.employee_id
            JOIN employees e ON e.id = vc.employee_id AND e.tenant_id = v.tenant_id AND e.entity_id = $4
           WHERE vc.pay_run_id = v.id AND vc.tenant_id = v.tenant_id
             AND (o.pay_period_id = v.pay_period_id
               OR (e.country_code = 'MX' AND date_trunc('month', op.pay_date) = date_trunc('month', vp.pay_date)
                   AND (op.pay_date >= vp.pay_date OR $3))
               OR (op.pay_date >= vp.pay_date AND date_trunc('year', op.pay_date) = date_trunc('year', vp.pay_date)
                   AND (e.country_code <> 'MX'
                     OR EXISTS (SELECT 1 FROM paycheck_earnings pe WHERE pe.paycheck_id = vc.id AND pe.isr_exempt_amount > 0)
                     OR EXISTS (SELECT 1 FROM paycheck_earnings pe WHERE pe.paycheck_id = oc.id AND pe.earning_type = 'social_welfare')))
               OR (op.pay_date >= vp.pay_date
                   AND EXISTS (SELECT 1 FROM paycheck_deductions vd
                                 JOIN paycheck_deductions od ON od.garnishment_id = vd.garnishment_id AND od.paycheck_id = oc.id
                                WHERE vd.paycheck_id = vc.id))))
      ORDER BY op.pay_date, o.created_at, o.id`,
    [payRunId, scope.tenantId, wasApproved, scope.entityId]
  );
  return rows;
}

/** Whether another run of the entity holds a federal deposit still pending. */
async function hasFederalDeposits(client: pg.PoolClient, scope: EntityScope): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND jurisdiction = 'US-FEDERAL' AND status = 'pending' LIMIT 1`,
    [scope.tenantId, scope.entityId]
  );
  return rows.length > 0;
}
