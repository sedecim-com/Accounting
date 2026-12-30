import Decimal from 'decimal.js';
import { query } from '../../../database/connection.js';
import { toCalendarDate } from '../../../utils/calendar-date.js';
import { queryEntryMovementsOnAccount } from '../../reporting/report-service.js';
import { getPolicy } from '../../policy/policy-service.js';
import { BENEFIT_ROW_STANDS } from '../../accruals/prepaid-service.js';
import {
  ACCRUED_BENEFITS,
  benefitFactsOfRuns,
  chargeToProvision,
  type AccruedBenefit,
} from './benefit-payment.js';

// ============================================================
// THE CENSUS OF BENEFITS PAID TO WAGES WHILE THEIR PROVISION HELD THEM
// (#111, MNE-001-878, part 3)
//
// Before the pay-run entry consumed provisions, a year-end bonus, vacation
// days or a vacation premium paid in a run was debited whole to wages while
// the close had already accrued it: expensed twice, and still owed on the
// books. This names each such payment, with its amount and its month. It
// reads and writes nothing: the correction is a draft a person reviews, and
// it is another part of the task.
//
// A PAYMENT IS IN THE CENSUS BY FACTS, never by the text of a line: a live
// pay-run entry that paid more of a benefit (`paycheck_earnings`) than it
// debited to the benefit's provision account, in a month at whose end that
// provision held a balance. The rows are the ones the accrual reads
// (`benefitFactsOfRuns`). An entry posted since the rule debits what the
// provision holds, so what it leaves in wages is over the provision and the
// census does not name it; if it does appear, a person moved the debit in
// review, or the month was accrued while its entry was still a draft.
//
// HOW MUCH OF IT: what the pay-run entry would have debited had the rule
// been there, replayed oldest first. An entry takes what the provision held
// at the end of its month, less what the earlier entries of the census take,
// and never more than the provision holds today: an entry booked later that
// did consume it leaves less to correct.
// ============================================================

/** A payment the census names: one pay-run entry and one benefit. */
export interface BenefitPaymentFinding {
  runId: string;
  entryId: string;
  entryNumber: string;
  /** YYYY-MM-DD. */
  entryDate: string;
  /** YYYY-MM of the entry. */
  month: string;
  /** The last day of the entry's fiscal period, YYYY-MM-DD. */
  periodEnd: string;
  benefit: AccruedBenefit;
  /** The code of the provision account, as the entity's chart has it. */
  provisionAccount: string;
  paid: string;
  debited: string;
  /** What went to wages and the provision held: what a correction would move. */
  expensedWhileHeld: string;
}

/** The census of one entity. */
export interface BenefitPaymentCensus {
  entityId: string;
  findings: BenefitPaymentFinding[];
  /** Per provision with a finding: what it holds today and what the findings add up to. */
  provisions: Array<{ benefit: AccruedBenefit; account: string; heldNow: string; expensedWhileHeld: string }>;
}

/**
 * The replay, pure. `payments` are one benefit's, oldest first: what each
 * left out of its provision and what the provision held at the end of its
 * month. Returns what each would have debited, in cents like the entry.
 */
export function replayAgainstProvision(
  payments: ReadonlyArray<{ notDebited: Decimal.Value; heldAtMonthEnd: Decimal.Value }>,
  heldNow: Decimal.Value
): Decimal[] {
  let taken = new Decimal(0);
  return payments.map((p) => {
    const room = Decimal.min(p.heldAtMonthEnd, heldNow).minus(taken);
    const amount = chargeToProvision(p.notDebited, room);
    taken = taken.plus(amount);
    return amount;
  });
}

/**
 * Read-only. One statement for the facts of the entity's pay runs; when one
 * of them left a benefit out of its provision, one more for the provision
 * accounts and one per provision concerned for its movements (three at
 * most). None per run or per paycheck.
 */
export async function censusBenefitPayments(
  scope: { tenantId: string; entityId: string }
): Promise<BenefitPaymentCensus> {
  const empty: BenefitPaymentCensus = { entityId: scope.entityId, findings: [], provisions: [] };
  const left = (await benefitFactsOfRuns(scope)).filter((f) => f.paid.greaterThan(f.debited));
  if (left.length === 0) return empty;

  const mapped = await query<{ role: string; id: string; code: string }>(
    `SELECT r.role, a.id, a.code
       FROM account_roles r
       JOIN accounts a ON a.id = r.account_id AND a.entity_id = r.entity_id
      WHERE r.entity_id = $1 AND r.role = ANY($2) AND r.qualifier IS NULL`,
    [scope.entityId, ACCRUED_BENEFITS.map((b) => b.role)]
  );

  const census: BenefitPaymentCensus = { ...empty, findings: [], provisions: [] };
  for (const b of ACCRUED_BENEFITS) {
    const account = mapped.rows.find((r) => r.role === b.role);
    const payments = left.filter((f) => f.benefit === b.benefit);
    // An entity without the role has no provision: nothing was held.
    if (!account || payments.length === 0) continue;

    // Credit-positive: what the provision held on a day is every posted
    // movement to that day, from the report layer.
    const movements = (await queryEntryMovementsOnAccount(scope.entityId, account.id))
      .map((m) => ({ date: toCalendarDate(m.entry_date), credit: new Decimal(m.amount).negated() }));
    const heldOn = (day: string): Decimal =>
      movements.reduce((sum, m) => (m.date <= day ? sum.plus(m.credit) : sum), new Decimal(0));
    const heldNow = movements.reduce((sum, m) => sum.plus(m.credit), new Decimal(0));

    const amounts = replayAgainstProvision(
      payments.map((f) => ({ notDebited: f.paid.minus(f.debited), heldAtMonthEnd: heldOn(f.periodEnd) })),
      heldNow
    );
    let total = new Decimal(0);
    payments.forEach((f, i) => {
      if (amounts[i].isZero()) return;
      total = total.plus(amounts[i]);
      census.findings.push({
        runId: f.runId,
        entryId: f.entryId,
        entryNumber: f.entryNumber,
        entryDate: f.entryDate,
        month: f.entryDate.slice(0, 7),
        periodEnd: f.periodEnd,
        benefit: b.benefit,
        provisionAccount: account.code,
        paid: f.paid.toFixed(2),
        debited: f.debited.toFixed(2),
        expensedWhileHeld: amounts[i].toFixed(2),
      });
    });
    if (total.greaterThan(0)) {
      census.provisions.push({
        benefit: b.benefit, account: account.code, heldNow: heldNow.toFixed(4), expensedWhileHeld: total.toFixed(2),
      });
    }
  }
  return census;
}

// ============================================================
// THE NOTICE OF A VACATION PROVISION NO PAY RUN HAS CONSUMED (part 5)
//
// A notice, never a block: it reads, and nothing depends on it.
//
// THE TERM IS THE LAW'S. Vacations must be granted within six months of the
// completion of the year of service (LFT art. 81; the agent's payroll manual
// quotes the text, with its source and the day it was read). A firm that
// accrues the year's vacations at the anniversary should have paid them six
// months after it accrued them; one that accrues them day by day through the
// year of service (art. 76), eighteen months after the first of those days.
// Which of the two the firm does is the vacation-accrual policy the accrual
// already reads: no new key.
//
// AT THE LEVEL THE FACTS SUPPORT. The provision is one account per entity,
// not one per worker, so the amount is the entity's: what the account held
// at the cut, less what pay-run entries debited to it since (the oldest
// accrual is consumed first), and never more than it holds today. No
// per-worker amount is stated. What IS a fact per worker is whether a pay
// run has itemized a vacation line for them since the cut: the notice
// counts the workers who had accrued by then and have none.
// ============================================================

/** A provision holding what was accrued longer ago than the law lets vacations go untaken. */
export interface UnconsumedProvisionNotice {
  benefit: Extract<AccruedBenefit, 'vacaciones' | 'prima_vacacional'>;
  account: string;
  /** Six months, or eighteen: see the header. */
  termMonths: number;
  /** The cut, YYYY-MM-DD: what was accrued on or before it is past its term. */
  accruedBy: string;
  /** What of it no pay run has consumed. */
  amount: string;
  heldNow: string;
  /** Workers with a live accrual row of this benefit on or before the cut. */
  workersAccrued: number;
  /** Of those, the ones with no earning line of the benefit in a live pay run since. */
  workersWithoutPay: number;
}

/** LFT art. 81: six months from the anniversary; eighteen from the first day of a year accrued day by day. */
export function vacationTermMonths(accrualConvention: string): number {
  return accrualConvention === 'aniversario' ? 6 : 18;
}

/** The same day `months` calendar months earlier, or that month's last day when it has no such day. */
export function monthsBefore(day: string, months: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 - months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10);
}

/** What was held at the cut and not consumed since, never above what is held today nor below zero. */
export function unconsumedSince(heldAtCut: Decimal.Value, consumedSince: Decimal.Value, heldNow: Decimal.Value): Decimal {
  return Decimal.max(0, Decimal.min(new Decimal(heldAtCut).minus(consumedSince), heldNow));
}

/**
 * Read-only. `today` is the entity's day (YYYY-MM-DD). A constant number of
 * statements: the policy, the two accounts, the movements of each, the facts
 * of the pay runs since the cut, and the worker count of each provision named.
 */
export async function unconsumedVacationProvisions(
  scope: { tenantId: string; entityId: string },
  today: string
): Promise<UnconsumedProvisionNotice[]> {
  const convention = await getPolicy(scope, 'devengo_vacaciones');
  const termMonths = vacationTermMonths(convention.value);
  const cut = monthsBefore(today, termMonths);
  const benefits = ACCRUED_BENEFITS.filter((b) => b.benefit !== 'aguinaldo');

  const mapped = await query<{ role: string; id: string; code: string }>(
    `SELECT r.role, a.id, a.code
       FROM account_roles r
       JOIN accounts a ON a.id = r.account_id AND a.entity_id = r.entity_id
      WHERE r.entity_id = $1 AND r.role = ANY($2) AND r.qualifier IS NULL`,
    [scope.entityId, benefits.map((b) => b.role)]
  );
  if (mapped.rows.length === 0) return [];
  const since = await benefitFactsOfRuns(scope, { from: cut, to: today });

  const notices: UnconsumedProvisionNotice[] = [];
  for (const b of benefits) {
    const account = mapped.rows.find((r) => r.role === b.role);
    if (!account) continue;
    const movements = (await queryEntryMovementsOnAccount(scope.entityId, account.id))
      .map((m) => ({ date: toCalendarDate(m.entry_date), credit: new Decimal(m.amount).negated() }));
    const heldAtCut = movements.reduce((sum, m) => (m.date <= cut ? sum.plus(m.credit) : sum), new Decimal(0));
    const heldNow = movements.reduce((sum, m) => sum.plus(m.credit), new Decimal(0));
    const consumed = since
      .filter((f) => f.benefit === b.benefit && f.entryDate > cut)
      .reduce((sum, f) => sum.plus(f.debited), new Decimal(0));
    const amount = unconsumedSince(heldAtCut, consumed, heldNow);
    // Under a cent is the fraction the cents of an entry leave, not a balance.
    if (amount.lessThan('0.01')) continue;

    const column = b.benefit === 'vacaciones' ? 's.vacaciones_amount' : 's.prima_vacacional_amount';
    const workers = await query<{ accrued: number; without_pay: number }>(
      `SELECT count(*)::int AS accrued, (count(*) FILTER (WHERE NOT w.paid))::int AS without_pay
         FROM (
           SELECT s.employee_id,
                  EXISTS (
                    SELECT 1
                      FROM paychecks p
                      JOIN paycheck_earnings pe ON pe.paycheck_id = p.id AND pe.earning_type = ANY($4)
                      JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = $2
                      JOIN journal_entries je ON je.id = pr.journal_entry_id AND je.entity_id = $1
                       AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL AND je.entry_date > $3::date
                     WHERE p.employee_id = s.employee_id AND p.tenant_id = $2
                  ) AS paid
             FROM benefit_provision_schedules s
            WHERE s.entity_id = $1 AND s.provision_date <= $3::date AND ${column} > 0
              AND ${BENEFIT_ROW_STANDS}
            GROUP BY s.employee_id
         ) w`,
      [scope.entityId, scope.tenantId, cut, b.earningTypes]
    );
    notices.push({
      benefit: b.benefit as UnconsumedProvisionNotice['benefit'],
      account: account.code,
      termMonths,
      accruedBy: cut,
      amount: amount.toFixed(4),
      heldNow: heldNow.toFixed(4),
      workersAccrued: workers.rows[0].accrued,
      workersWithoutPay: workers.rows[0].without_pay,
    });
  }
  return notices;
}
