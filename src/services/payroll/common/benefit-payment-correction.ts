import Decimal from 'decimal.js';
import type pg from 'pg';
import { query, withTransaction } from '../../../database/connection.js';
import { AccountingError, ConflictError } from '../../../utils/errors.js';
import { createDraft, type DraftPayload } from '../../../ai/draft-service.js';
import { getPolicy } from '../../policy/policy-service.js';
import { todayForEntity } from '../../policy/today.js';
import { ACCRUED_BENEFITS } from './benefit-payment.js';
import { censusBenefitPayments, type BenefitPaymentFinding } from './benefit-payment-census.js';

// ============================================================
// THE CORRECTING DRAFT OF WHAT THE CENSUS NAMES (#111, MNE-001-878, part 4)
//
// The census names the pay-run entries that paid an accrued benefit to wages
// while its provision held it. This turns its amounts, to the cent, into ONE
// draft per entity for `mnemosine review`: DR each provision, CR wages. The
// system never posts it: a person reviews it and posts it there.
//
// NEVER TWICE, by what the books hold and not by a promise:
//   · one live draft per entity: a second request while one awaits review is
//     refused and names it. The check and the insert run under a lock on the
//     entity's row, so two requests at once leave one draft;
//   · once posted, the provision holds less, and the census, which never
//     names more than the provision holds, names nothing for that amount: a
//     new request answers that nothing is left;
//   · reversed, the provision holds it again and the census names it again.
//
// WHICH PAYMENTS. Those of a fiscal year still open: an error of the year in
// course is corrected in the year, against the original accounts (NIF B-1,
// as the agent's manual of the register of entries carries it). A payment of
// a CLOSED year is left out and named: its correction goes against the
// results of prior years, with a person's judgement, and is not drafted here.
//
// IN WHICH PERIOD is the policy `benefit_payment_correction_period`
// (ADR-0006). Either way the date must fall in an open period: this never
// writes into a closed one, and reopens nothing.
// ============================================================

/** The policy. Its values are persisted: never rename them. */
export const BENEFIT_CORRECTION_PERIOD_POLICY = 'benefit_payment_correction_period';

export type BenefitCorrectionPeriod = 'current_period' | 'last_payment_month';

const KNOWN_PERIODS: readonly BenefitCorrectionPeriod[] = ['current_period', 'last_payment_month'];

/** Who writes these drafts (`ai_drafts.ai_model`) and how each is named: both persisted. */
export const BENEFIT_CORRECTION_PRODUCER = 'mnemosine/benefit-correction';
export const benefitCorrectionReference = (entityId: string): string => `benefit-correction:${entityId}`;

/** What a request would write, or wrote. */
export interface BenefitCorrectionPlan {
  entityId: string;
  period: BenefitCorrectionPeriod;
  payload: DraftPayload;
  total: string;
  /** The payments the draft corrects, as the census names them. */
  corrects: BenefitPaymentFinding[];
  /** Payments of a closed fiscal year: named, not drafted. */
  leftOut: BenefitPaymentFinding[];
}

/** Closed on declaring, like `readBenefitPayment`. */
export async function readBenefitCorrectionPeriod(
  ctx: { tenantId: string; entityId?: string },
  client?: pg.PoolClient
): Promise<BenefitCorrectionPeriod> {
  const policy = await getPolicy(ctx, BENEFIT_CORRECTION_PERIOD_POLICY, client);
  const period = KNOWN_PERIODS.find((p) => p === policy.value);
  if (!period) {
    throw new AccountingError(
      'BENEFIT_CORRECTION_PERIOD_UNKNOWN',
      `The policy ${BENEFIT_CORRECTION_PERIOD_POLICY} is "${policy.value}" and this reader only knows ` +
        `${KNOWN_PERIODS.join(', ')}. Correct it in mnemosine pending.`
    );
  }
  return period;
}

type Run = <T extends pg.QueryResultRow>(sql: string, params: unknown[]) => Promise<{ rows: T[] }>;

/**
 * THE DRY RUN, and the plan the draft is written from: it reads, refuses
 * what the draft would refuse, and writes nothing. A constant number of
 * statements for the entity, none per payment.
 */
export async function planBenefitCorrection(
  scope: { tenantId: string; entityId: string },
  client?: pg.PoolClient
): Promise<BenefitCorrectionPlan> {
  const run: Run = client ? (sql, params) => client.query(sql, params) : query;
  const reference = benefitCorrectionReference(scope.entityId);

  // The engine's own drafts, by producer and reference: never by a line's text.
  const drafts = await run<{ id: string; status: string; journal_entry_id: string | null }>(
    `SELECT id, status, journal_entry_id FROM ai_drafts
      WHERE tenant_id = $1 AND entity_id = $2 AND ai_model = $3 AND payload->>'reference' = $4
        AND status IN ('pending_review', 'approved')
      ORDER BY created_at DESC`,
    [scope.tenantId, scope.entityId, BENEFIT_CORRECTION_PRODUCER, reference]
  );
  const pending = drafts.rows.find((d) => d.status === 'pending_review');
  if (pending) {
    throw new ConflictError({ key: 'payroll.benefit_correction.draft_pending', params: { draft: pending.id } });
  }

  const census = await censusBenefitPayments(scope);
  const years = await run<{ start_date: string; end_date: string; status: string }>(
    `SELECT start_date::text, end_date::text, status FROM fiscal_years WHERE entity_id = $1`,
    [scope.entityId]
  );
  const yearClosed = (day: string): boolean =>
    years.rows.some((y) => y.start_date <= day && day <= y.end_date && y.status === 'closed');
  const corrects = census.findings.filter((x) => !yearClosed(x.entryDate));
  const leftOut = census.findings.filter((x) => yearClosed(x.entryDate));
  if (corrects.length === 0) {
    const posted = drafts.rows.find((d) => d.status === 'approved' && d.journal_entry_id !== null);
    throw new ConflictError({
      key: 'payroll.benefit_correction.nothing_left',
      params: {
        closedYears: leftOut.length,
        hasPosted: posted ? 'yes' : 'no',
        entry: posted?.journal_entry_id ?? '',
      },
    });
  }

  const period = await readBenefitCorrectionPeriod(scope, client);
  const entryDate = period === 'current_period'
    ? await todayForEntity(scope.entityId)
    : corrects.reduce((last, x) => (x.periodEnd > last ? x.periodEnd : last), '');
  const open = await run<{ period_name: string; status: string }>(
    `SELECT period_name, status FROM fiscal_periods
      WHERE entity_id = $1 AND period_type = 'regular' AND $2::date BETWEEN start_date AND end_date`,
    [scope.entityId, entryDate]
  );
  if (open.rows[0]?.status !== 'open') {
    throw new ConflictError({
      key: 'payroll.benefit_correction.period_not_open',
      params: {
        date: entryDate,
        period: open.rows[0]?.period_name ?? '—',
        status: open.rows[0]?.status ?? 'missing',
        key: BENEFIT_CORRECTION_PERIOD_POLICY,
        value: period,
      },
    });
  }

  const wages = await run<{ code: string }>(
    `SELECT a.code FROM payroll_account_mapping m
       JOIN accounts a ON a.id = m.account_id AND a.entity_id = m.entity_id
      WHERE m.entity_id = $1 AND m.bucket = 'wages_expense'`,
    [scope.entityId]
  );
  if (wages.rows.length === 0) throw new Error('Missing payroll_account_mapping for bucket: wages_expense');

  // One debit per provision, in the order of the list; one credit to wages.
  const lines: DraftPayload['lines'] = [];
  let total = new Decimal(0);
  for (const b of ACCRUED_BENEFITS) {
    const ofBenefit = corrects.filter((x) => x.benefit === b.benefit);
    if (ofBenefit.length === 0) continue;
    const amount = ofBenefit.reduce((sum, x) => sum.plus(x.expensedWhileHeld), new Decimal(0));
    total = total.plus(amount);
    lines.push({
      account_code: ofBenefit[0].provisionAccount,
      debit: amount.toNumber(),
      description: `${b.benefit} paid to wages while provisioned, ${ofBenefit.length} pay-run entr${ofBenefit.length === 1 ? 'y' : 'ies'}`,
    });
  }
  lines.push({ account_code: wages.rows[0].code, credit: total.toNumber(), description: 'Benefits expensed twice: at the close and in the pay run' });

  return {
    entityId: scope.entityId,
    period,
    payload: {
      entry_date: entryDate,
      description: `Correction: benefits paid to wages while provisioned (${corrects.length} payment(s))`,
      reference,
      lines,
    },
    total: total.toFixed(2),
    corrects,
    leftOut,
  };
}

/**
 * THE DOOR THAT WRITES: one draft for `mnemosine review`, never an entry.
 * The lock on the entity's row serializes two requests; the second finds the
 * first's draft and is refused.
 */
export async function draftBenefitCorrection(
  scope: { tenantId: string; entityId: string },
  request: { reason: string }
): Promise<{ draftId: string; plan: BenefitCorrectionPlan }> {
  const reason = request.reason.trim();
  if (reason === '') throw new ConflictError({ key: 'payroll.benefit_correction.reason_required' });
  return withTransaction(async (client) => {
    const locked = await client.query(
      'SELECT id FROM legal_entities WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
      [scope.entityId, scope.tenantId]
    );
    if (locked.rowCount !== 1) throw new ConflictError({ key: 'payroll.benefit_correction.entity_unknown' });
    const plan = await planBenefitCorrection(scope, client);
    const draft = await createDraft(
      scope,
      {
        payload: plan.payload,
        // The figures are the census's and the accounts the firm's: nothing here is a guess.
        confidence: 1,
        reasoning:
          `Correction of ${plan.corrects.length} benefit payment(s) debited to wages while their provision held them: ` +
          plan.corrects.map((x) => `${x.entryNumber} (${x.month}, ${x.benefit}) ${x.expensedWhileHeld}`).join('; ') + '.',
        model: BENEFIT_CORRECTION_PRODUCER,
        userRequest: reason,
      },
      client
    );
    return { draftId: draft.id, plan };
  });
}
