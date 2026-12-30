import Decimal from 'decimal.js';
import type pg from 'pg';
import { query, withTransaction } from '../../../database/connection.js';
import { AccountingError, ConflictError } from '../../../utils/errors.js';
import { createDraft, type DraftPayload } from '../../../ai/draft-service.js';
import { getPolicy } from '../../policy/policy-service.js';
import { todayForEntity } from '../../policy/today.js';
import { isFiscalYearSealed } from '../../accounting/ledger-checks.js';
import { payrollDataGap } from '../tax-engine/tax-tables.js';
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
// CLOSED IS SEALED (MNE-001-1300): the year's last period is hard-closed, so
// its result already went to equity. `isFiscalYearSealed` answers it, the
// definition the check year-sweep reads. NOTE: not `fiscal_years.status`: it
// stays `open` when the firm seals the year over months that are not closed
// (`year_seal_with_unsealed_months` = accept_unsealed), and an entry drafted
// there would post after the sweep, where that check blocks the next close.
//
// ONE FISCAL YEAR PER DRAFT (decision review #1502). Until its last period is
// sealed, from January to March as a rule, the prior year is still open. Its
// correction belongs to THAT year, never to the current one: a request
// corrects the earliest open year that has payments, and names the later ones,
// which the next request drafts once this draft is settled (one live draft per
// entity, as above).
//
// IN WHICH PERIOD is the policy `benefit_payment_correction_period`
// (ADR-0006). `current_period` dates the year in course today and an earlier
// year on the last day of its last open REGULAR period. NOTE: not period 13:
// a draft is placed by its date alone and December 31 is December's; only
// the income-tax draft names period 13 when it is approved. With no regular
// period of that year open the request is refused, naming the payments and
// the year. A year that has not begun by the entity's day has no day in
// course: `current_period` waits for it, since today belongs to another year.
// Either way the date must fall in the year it corrects and in an open period: this never
// writes into a closed one, and reopens nothing.
// ============================================================

/** The policy. Its values are persisted: never rename them. */
export const BENEFIT_CORRECTION_PERIOD_POLICY = 'benefit_payment_correction_period';

export type BenefitCorrectionPeriod = 'current_period' | 'last_payment_month';

const KNOWN_PERIODS: readonly BenefitCorrectionPeriod[] = ['current_period', 'last_payment_month'];

/** Who writes these drafts (`ai_drafts.ai_model`) and how each is named: both persisted. */
export const BENEFIT_CORRECTION_PRODUCER = 'mnemosine/benefit-correction';
export const benefitCorrectionReference = (entityId: string): string => `benefit-correction:${entityId.toLowerCase()}`;
/** A reference holds the id as it was typed the day it was written: case, hyphens and braces name the same uuid. */
const sameReference = (a: string, b: string): string => `translate(lower(${a}), '{}-', '') = translate(lower(${b}), '{}-', '')`;

/** What a request would write, or wrote. */
export interface BenefitCorrectionPlan {
  entityId: string;
  period: BenefitCorrectionPeriod;
  payload: DraftPayload;
  total: string;
  /** The fiscal year whose payments the draft corrects, and in which it is dated. */
  fiscalYear: number | null;
  /** The payments the draft corrects, as the census names them. */
  corrects: BenefitPaymentFinding[];
  /** Payments of a later open fiscal year: the next request drafts them, once this draft is settled. */
  waiting: BenefitPaymentFinding[];
  /** Payments of a closed fiscal year, one already sealed: named, not drafted. */
  leftOut: BenefitPaymentFinding[];
}

/** A fiscal year as this file reads it. */
export interface CorrectionFiscalYear {
  id: string;
  year_number: number;
  start_date: string;
  end_date: string;
  /** `isFiscalYearSealed`: its last period is hard-closed and its result went to equity. */
  sealed: boolean;
}

const fiscalYearOf = (years: CorrectionFiscalYear[], day: string): CorrectionFiscalYear | undefined =>
  years.find((y) => y.start_date <= day && day <= y.end_date);

/**
 * Which fiscal year a request corrects, pure (#1502): the earliest open year
 * that has payments. `earlier` says that year ended before `today`, so its
 * correction is dated inside it and never today. `today` and the dates are
 * YYYY-MM-DD, compared as text.
 */
export function yearToCorrect(
  findings: BenefitPaymentFinding[],
  years: CorrectionFiscalYear[],
  today: string
): {
  year: CorrectionFiscalYear | undefined;
  earlier: boolean;
  corrects: BenefitPaymentFinding[];
  waiting: BenefitPaymentFinding[];
  leftOut: BenefitPaymentFinding[];
} {
  const yearOf = (day: string) => fiscalYearOf(years, day);
  const leftOut = findings.filter((x) => yearOf(x.entryDate)?.sealed === true);
  const open = findings.filter((x) => yearOf(x.entryDate)?.sealed !== true);
  const year = open
    .map((x) => yearOf(x.entryDate))
    .reduce<CorrectionFiscalYear | undefined>((first, y) => (y && (!first || y.start_date < first.start_date) ? y : first), undefined);
  // NOTE: a payment with no fiscal year row cannot be posted, so it does not
  // occur; were it to, it goes with the request that has no year to choose.
  const inYear = (x: BenefitPaymentFinding): boolean => yearOf(x.entryDate) === year;
  return {
    year,
    earlier: year !== undefined && year.end_date < today,
    corrects: open.filter(inYear),
    waiting: open.filter((x) => !inYear(x)),
    leftOut,
  };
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
 * Of the entries posted from approved drafts, newest first, the one whose effect is in this
 * entity's ledger; failing that, the newest, which was undone. An approved draft says that a
 * person posted it, not that it still stands. A reversal can be reversed too, so an entry
 * stands when the chain of its reversals has an even length.
 */
async function postedCorrection(run: Run, entityId: string, entryIds: string[]): Promise<{ entry: string; stands: boolean } | undefined> {
  if (entryIds.length === 0) return undefined;
  const { rows } = await run<{ id: string }>(
    `WITH RECURSIVE chain AS (
       SELECT id AS root, reversed_by_entry_id AS next, 0 AS depth FROM journal_entries
        WHERE entity_id = $1 AND id = ANY($2::uuid[]) AND status = 'posted'
       UNION ALL
       SELECT c.root, j.reversed_by_entry_id, c.depth + 1
         FROM chain c JOIN journal_entries j ON j.id = c.next AND j.entity_id = $1
     )
     SELECT root AS id FROM chain GROUP BY root HAVING max(depth) % 2 = 0`,
    [entityId, entryIds]
  );
  const standing = entryIds.find((id) => rows.some((r) => r.id === id));
  return { entry: standing ?? entryIds[0], stands: standing !== undefined };
}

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

  const years = (await run<CorrectionFiscalYear>(
    `SELECT fy.id, fy.year_number, fy.start_date::text, fy.end_date::text,
            EXISTS (SELECT 1 FROM fiscal_periods last
                     WHERE last.entity_id = fy.entity_id AND last.fiscal_year_id = fy.id
                       AND ${isFiscalYearSealed('last')}) AS sealed
       FROM fiscal_years fy WHERE fy.entity_id = $1`,
    [scope.entityId]
  )).rows;

  // The engine's own drafts, by producer and reference: never by a line's text.
  const drafts = await run<{ id: string; status: string; journal_entry_id: string | null; entry_date: string }>(
    `SELECT id, status, journal_entry_id, payload->>'entry_date' AS entry_date FROM ai_drafts
      WHERE tenant_id = $1 AND entity_id = $2 AND ai_model = $3 AND ${sameReference("payload->>'reference'", '$4')}
        AND status IN ('pending_review', 'approved')
      ORDER BY created_at DESC`,
    [scope.tenantId, scope.entityId, BENEFIT_CORRECTION_PRODUCER, reference]
  );
  const pending = drafts.rows.find((d) => d.status === 'pending_review');
  if (pending) {
    // One drafted before its year was sealed is left as it is, and named with its date and its year.
    const year = fiscalYearOf(years, pending.entry_date);
    throw new ConflictError({
      key: 'payroll.benefit_correction.draft_pending',
      params: {
        draft: pending.id,
        sealed: year?.sealed === true ? 'yes' : 'no',
        date: pending.entry_date,
        year: year?.year_number ?? '',
      },
    });
  }

  const census = await censusBenefitPayments(scope);
  const today = await todayForEntity(scope.entityId);
  const { year, earlier, corrects, waiting, leftOut } = yearToCorrect(census.findings, years, today);
  // Every refusal from here on names the payments of a sealed year: the script prints no plan with it.
  const closed = { closedYears: leftOut.length, closedEntries: leftOut.map((x) => x.entryNumber).join(', ') };
  if (corrects.length === 0) {
    const posted = await postedCorrection(run, scope.entityId, drafts.rows.flatMap((d) => d.journal_entry_id ?? []));
    throw new ConflictError({
      key: 'payroll.benefit_correction.nothing_left',
      params: {
        ...closed,
        hasPosted: posted === undefined ? 'no' : posted.stands ? 'yes' : 'reversed',
        entry: posted?.entry ?? '',
      },
    });
  }

  const period = await readBenefitCorrectionPeriod(scope, client);
  let entryDate = period === 'current_period'
    ? today
    : corrects.reduce((last, x) => (x.periodEnd > last ? x.periodEnd : last), '');
  if (earlier && year && period === 'current_period') {
    // The year ended and is not sealed: the latest day of it still open to a
    // draft, which is the end of its last open regular period.
    const last = await run<{ end_date: string }>(
      `SELECT end_date::text FROM fiscal_periods
        WHERE entity_id = $1 AND fiscal_year_id = $2 AND period_type = 'regular' AND status = 'open'
        ORDER BY end_date DESC LIMIT 1`,
      [scope.entityId, year.id]
    );
    if (last.rows.length === 0) {
      throw new ConflictError({
        key: 'payroll.benefit_correction.earlier_year_not_open',
        params: { count: corrects.length, entries: corrects.map((x) => x.entryNumber).join(', '), year: year.year_number, ...closed },
      });
    }
    entryDate = last.rows[0].end_date;
  }
  if (year && fiscalYearOf(years, entryDate) !== year) {
    // A payment dated ahead of the entity's day, the year before still in course: today is not of its year.
    throw new ConflictError({
      key: 'payroll.benefit_correction.year_not_begun',
      params: {
        count: corrects.length, entries: corrects.map((x) => x.entryNumber).join(', '), year: year.year_number,
        start: year.start_date, date: entryDate, key: BENEFIT_CORRECTION_PERIOD_POLICY, ...closed,
      },
    });
  }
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
        ...closed,
      },
    });
  }

  const wages = await run<{ code: string }>(
    `SELECT a.code FROM payroll_account_mapping m
       JOIN accounts a ON a.id = m.account_id AND a.entity_id = m.entity_id
      WHERE m.entity_id = $1 AND m.bucket = 'wages_expense'`,
    [scope.entityId]
  );
  if (wages.rows.length === 0) {
    throw payrollDataGap('PAYROLL_ACCOUNT_MAPPING_MISSING', {
      key: 'error.PAYROLL_ACCOUNT_MAPPING_MISSING.required_bucket', params: { bucket: 'wages_expense' },
    });
  }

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
    fiscalYear: year?.year_number ?? null,
    corrects,
    waiting,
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
