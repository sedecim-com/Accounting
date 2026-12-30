import Decimal from 'decimal.js';

// ============================================================
// WHICH IMSS AND INFONAVIT ROWS A RUN LEAVES IN `employer_tax_liabilities`
// (#329, MNE-001-1434)
//
// The quotas of a month are in rows by run, in the row of the month, or in
// both, and no column says which runs the row of the month holds. This decides,
// from the rows there are and what each approved run charged, which rows go and
// which are written. It reads nothing and writes nothing: whoever accrues a run
// writes what it says (`employer-liability-service.ts`).
//
// ONE RULE: WHAT GOES IS REPLACED BY THE SAME MONEY, by run, month and tax, and
// what was deposited is neither touched nor stated again.
//
//  · A pending row goes only when its amount IS what its run charged for the
//    months it covers, or when the rows of the run, all of them pending, add up
//    to all it charged and its workers are all still of the entity: they had it
//    split otherwise among the months, as a version that did not read the months
//    of a paycheck wrote it. If not, it stays, and it is named.
//  · A run accrued again that has no row of its own in a month whose row exists
//    is IN that row, unless the amount of the row proves that it is not: that is
//    what is left after the row of the month absorbed it, paid since or not.
//  · The row of the month is worked out again from the paychecks of the runs it
//    holds. That is the whole truth while every worker of those runs is still of
//    the entity: whatever a version before this one counted twice or left out is
//    put right. When some are not (they were moved to another entity after their
//    runs were approved), their quotas are here as far as the amount of the row
//    proves it, and stay; when it proves neither, the row is left as it is and
//    the run is booked in rows of its own.
// ============================================================

export type QuotaTax = 'imss_employer' | 'infonavit_employer';

/** An IMSS or INFONAVIT row of the entity: `run` is null in the row of a month. Dates are 'YYYY-MM-DD'. */
export interface QuotaRow { id: string; run: string | null; taxType: QuotaTax; start: string; end: string; amount: string; pending: boolean }

/** What an approved run charged for one month ('YYYY-MM') and tax. */
export interface RunQuota {
  run: string;
  month: string;
  taxType: QuotaTax;
  /** Of the workers who are of the entity today. */
  own: Decimal.Value;
  /** Of those who are of another one today: moved since, or never of this entity. */
  elsewhere: Decimal.Value;
  /** Whether any of those charged something for the month, even when what they charged adds up to zero. */
  moved: boolean;
}

/** What a row has to hold; `start`, the first day of the month, or the first of the run in it. */
export interface PlannedRow { taxType: QuotaTax; month: string; start: string; amount: Decimal }

export interface QuotaPlan {
  /** Pending rows that go: what is written holds the same quotas. */
  remove: QuotaRow[];
  /** The rows of the months, as they have to be. */
  ofMonth: PlannedRow[];
  /** The rows of the run being accrued. */
  ofRun: PlannedRow[];
  /** Rows of the run, or of its months, that are no longer pending: left as they are. */
  settled: QuotaRow[];
  /** Pending rows whose amount the paychecks do not prove: left as they are. */
  unproven: QuotaRow[];
  /** Pending rows of a month that hold quotas booked by run too. */
  twice: QuotaRow[];
}

type Figure = 'own' | 'all';
/** What some runs charged; whether all their workers are of the entity (`certain`: one figure and not two), and whether these charged nothing (`none`). */
type Held = Record<Figure, Decimal> & { certain: boolean; none: boolean };

const covers = (row: QuotaRow, month: string): boolean => row.start.slice(0, 7) <= month && row.end.slice(0, 7) >= month;
const sum = (amounts: readonly Decimal.Value[]): Decimal => amounts.reduce<Decimal>((total, x) => total.plus(x), new Decimal(0));
const heldBy = (quotas: readonly RunQuota[]): Held => ({
  own: sum(quotas.map((q) => q.own)), all: sum(quotas.map((q) => new Decimal(q.own).plus(q.elsewhere))), certain: quotas.every((q) => !q.moved),
  none: quotas.every((q) => new Decimal(q.own).isZero()),
});
const figureAt = (held: Held, amount: Decimal.Value): Figure | null => (['own', 'all'] as const).find((figure) => held[figure].equals(amount)) ?? null;

/**
 * `starts`: the first day of the run in each month it touches, in order.
 * `quotas`: of every approved run of the entity in those months, the one being
 * accrued included. `approving`: it is approved now, so no row holds it yet.
 */
export function planQuotaRows(input: {
  run: string; approving: boolean; byMonth: boolean; starts: readonly string[]; rows: readonly QuotaRow[]; quotas: readonly RunQuota[];
}): QuotaPlan {
  const plan: QuotaPlan = { remove: [], ofMonth: [], ofRun: [], settled: [], unproven: [], twice: [] };
  for (const taxType of ['imss_employer', 'infonavit_employer'] as const) planTax(taxType, input, plan);
  return plan;
}

function planTax(taxType: QuotaTax, input: Parameters<typeof planQuotaRows>[0], plan: QuotaPlan): void {
  const { run, approving, byMonth, starts } = input;
  const months = starts.map((s) => s.slice(0, 7));
  const rows = input.rows.filter((r) => r.taxType === taxType);
  const quotas = input.quotas.filter((q) => q.taxType === taxType);
  /** What the rows of one run hold: the figure that each of them is, over the months it covers. */
  const figureOf = (of: string, held: readonly QuotaRow[]): Figure | null => (['own', 'all'] as const).find(
    (figure) => held.every((r) => heldBy(quotas.filter((q) => q.run === of && covers(r, q.month)))[figure].equals(r.amount))
  ) ?? null;
  /** What the runs with no row of their own in the month charged for it: what its row holds. */
  const without = (month: string, withThis: boolean): Held => heldBy(
    quotas.filter((q) => q.month === month && (withThis || q.run !== run) && !rows.some((r) => r.run === q.run && covers(r, month)))
  );

  /** No other run without a row of its own charged anything for the month: with no row of the month, nobody booked this one. */
  const isAlone = (month: string): boolean => {
    const others = without(month, false);
    return others.certain && others.none;
  };

  const mine = rows.filter((r) => r.run === run);
  const pending = mine.filter((r) => r.pending);
  // Beside a row of its own that was deposited for the same month, a pending one proves nothing.
  const beside = pending.some((r) => mine.some((x) => !x.pending && months.some((m) => covers(r, m) && covers(x, m))));
  /** All the rows of the run, none of them deposited, over all the months it charged: the money is the same, split otherwise. */
  const splitOtherwise = (): Figure | null => {
    const charged = quotas.filter((q) => q.run === run && (q.moved || !new Decimal(q.own).isZero()));
    const whole = pending.length === mine.length && charged.every((q) => !q.moved && pending.some((r) => covers(r, q.month)));
    return whole && heldBy(charged).own.equals(sum(pending.map((r) => r.amount))) ? 'own' : null;
  };
  const figure = beside ? null : figureOf(run, pending) ?? splitOtherwise();
  if (!figure) plan.unproven.push(...pending);
  const share = (month: string): Decimal => heldBy(quotas.filter((q) => q.run === run && q.month === month))[figure ?? 'own'];

  /** Whether what the run charged for the month, with no row of its own there, is in the row of the month already. */
  const inRowOfMonth = (month: string, rowOfMonth: QuotaRow | undefined): boolean => {
    if (share(month).isZero()) return true;
    const withThis = without(month, true);
    // Runs that cancel each other leave no row of the month (a charge, and the move that takes it away).
    if (!rowOfMonth) return figureAt(withThis, 0) !== null || !(withThis.certain || isAlone(month));
    if (figureAt(withThis, rowOfMonth.amount)) return true;
    // With workers of another entity among them, two sums may be alike by chance: that proves nothing.
    if (withThis.certain && without(month, false).own.equals(rowOfMonth.amount)) return false;
    if (rowOfMonth.pending && !plan.unproven.includes(rowOfMonth)) plan.unproven.push(rowOfMonth);
    return true;
  };

  const absorbing: string[] = [];
  const byRun: PlannedRow[] = [];
  months.forEach((month, i) => {
    const rowOfMonth = rows.find((r) => r.run === null && r.start === `${month}-01`);
    const own = mine.find((r) => !r.pending && covers(r, month)) ?? pending.find((r) => covers(r, month));
    const ownGoes = own?.pending === true && figure !== null;

    if (byMonth && rowOfMonth?.pending !== false) {
      const held = without(month, !approving);
      // Every worker is of the entity: the paychecks say it all. If not, the amount of the row says whose quotas it holds,
      // and no row is one at zero, which nobody writes.
      const amount = new Decimal(rowOfMonth?.amount ?? 0);
      const holds = held.certain ? held.own : figureAt(held, amount) ? amount : rowOfMonth ? null : approving || !isAlone(month) ? amount : held.own;
      if (holds) {
        const others = rows.filter((r) => r.run !== null && r.run !== run && r.pending && covers(r, month) && r.start.slice(0, 7) === r.end.slice(0, 7));
        const absorbed = others.filter((r) => figureOf(r.run!, [r]));
        plan.unproven.push(...others.filter((r) => !absorbed.includes(r)));
        plan.remove.push(...absorbed);
        plan.ofMonth.push({
          taxType, month, start: `${month}-01`,
          amount: sum([holds, ...absorbed.map((r) => r.amount), approving || ownGoes ? share(month) : 0]),
        });
        absorbing.push(month);
        return;
      }
      plan.unproven.push(rowOfMonth!);
    }
    if (own && !own.pending && !plan.settled.includes(own)) plan.settled.push(own);
    if (byMonth && rowOfMonth?.pending === false) plan.settled.push(rowOfMonth);

    if (own ? ownGoes : approving || !inRowOfMonth(month, rowOfMonth)) byRun.push({ taxType, month, start: starts[i], amount: share(month) });
  });
  const written = byRun.filter((r) => !r.amount.isZero());
  plan.ofRun.push(...written);
  // Its own pending rows are replaced: one that keeps its first day is rewritten where it is, and the rest go.
  if (figure) {
    plan.remove.push(...pending.filter((r) => absorbing.some((m) => covers(r, m)) || !written.some((x) => x.start === r.start)));
  }
  if (byMonth) return;
  for (const month of months) {
    const rowOfMonth = rows.find((r) => r.run === null && r.start === `${month}-01` && r.pending);
    if (!rowOfMonth) continue;
    const held = without(month, !approving && !written.some((x) => x.month === month));
    if (held.certain) {
      if (held.own.lt(rowOfMonth.amount)) plan.twice.push(rowOfMonth);
    } else if (!figureAt(held, rowOfMonth.amount) && !plan.unproven.includes(rowOfMonth)) {
      plan.unproven.push(rowOfMonth);
    }
  }
}
