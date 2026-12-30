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
// ONE RULE: THE SET OF RUNS OF A MONTH AND TAX HAS TO EXPLAIN ITS ROWS. What is
// explained may go, and is replaced by the same money, by run, month and tax.
// What is not is left as it is and named. What was deposited is neither touched
// nor stated again.
//
//  · A pending row of a run goes only when its amount IS what its run charged
//    for the months it covers, or when the rows of the run, all of them pending,
//    add up to all it charged and its workers are all still of the entity: they
//    had it split otherwise among the months, as a version that did not read the
//    months of a paycheck wrote it.
//  · The row of the month takes each run as it is approved, and none after it is
//    deposited. So the runs it holds are the FIRST ONES APPROVED of those with no
//    row of their own (`whatRowHolds`): its amount says how many. The rest are in
//    no row, one or several, and each is owed in its own when it is accrued again.
//    A version before this one also added the runs that did have a row of their
//    own: that overlap is proven when the first ones approved of ALL explain it.
//  · The row of the month changes by what is added to it or taken off, never by
//    working out again what it should be: an amount nobody can explain is not
//    replaced by one that looks right.
//  · And whatever is left, the rows of each month are added against what its
//    paychecks charged (`monthsThatDoNotAddUp`): none passes for clean when they
//    differ, whichever the reason.
//
// Some workers are of another entity now, moved after their runs were approved.
// Their quotas were charged here, and a row may hold them or not: it is read
// both ways, and what it holds of them stays.
// ============================================================

export type QuotaTax = 'imss_employer' | 'infonavit_employer';

/** An IMSS or INFONAVIT row of the entity: `run` is null in the row of a month. Dates are 'YYYY-MM-DD'. */
export interface QuotaRow { id: string; run: string | null; taxType: QuotaTax; start: string; end: string; amount: string; pending: boolean }

type Charged = { own: Decimal.Value; elsewhere: Decimal.Value };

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
  /** What versions before this one stated of the run in the month, when it is another amount: they split its period otherwise. */
  earlier?: readonly Charged[];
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
  /** Rows whose amount the paychecks do not explain, or explain as a split no longer theirs: left as they are. */
  unproven: QuotaRow[];
  /** Pending rows of a month proven to hold quotas booked by run too. */
  twice: QuotaRow[];
}

type Figure = 'own' | 'all';
const FIGURES = ['own', 'all'] as const;
/** What the row of a month holds of each run, and which figure of those with workers of another entity now. */
interface Held { of: ReadonlyMap<string, Decimal>; figure: Figure }

const covers = (row: QuotaRow, month: string): boolean => row.start.slice(0, 7) <= month && row.end.slice(0, 7) >= month;
const sum = (amounts: readonly Decimal.Value[]): Decimal => amounts.reduce<Decimal>((total, x) => total.plus(x), new Decimal(0));
const amountOf = (q: Charged, figure: Figure): Decimal => (figure === 'own' ? new Decimal(q.own) : new Decimal(q.own).plus(q.elsewhere));
const figureOf = (quotas: readonly RunQuota[], figure: Figure): Decimal => sum(quotas.map((q) => amountOf(q, figure)));

/** Beyond this many runs with no place in the order of the approvals, some set of them adds up to any amount: that proves nothing. */
const MOST_RUNS_OF_A_SET = 10;

/** The largest group of the first runs, in the order given, that adds up to the amount, each at one of the amounts `of` gives for it. */
function firstRuns(amount: Decimal, quotas: readonly RunQuota[], of: (q: RunQuota) => readonly Decimal[]): Map<string, Decimal>[] {
  let sets: { total: Decimal; held: Map<string, Decimal> }[] = [{ total: new Decimal(0), held: new Map() }];
  let found = sets.filter((x) => x.total.equals(amount));
  for (const q of quotas) {
    sets = sets.flatMap((x) => of(q).map((share) => ({ total: x.total.plus(share), held: new Map(x.held).set(q.run, share) })));
    if (sets.length > 2 ** MOST_RUNS_OF_A_SET) return [];
    const now = sets.filter((x) => x.total.equals(amount));
    if (now.length > 0) found = now;
  }
  return found.map((x) => x.held);
}

/**
 * What a run in no row is owed here for sure: what it charged to those who are of the entity now. Not when it charged others
 * less than zero: it moved quotas between them, and a part of that is not owed alone.
 */
const owedHere = (q: RunQuota): boolean => !q.moved || (new Decimal(q.own).gte(0) && new Decimal(q.elsewhere).gt(0));

/** Every set of these runs that adds up to the amount. */
function anyRuns(amount: Decimal, quotas: readonly RunQuota[], figure: Figure): Map<string, Decimal>[] {
  const charging = quotas.filter((q) => !amountOf(q, figure).isZero());
  if (charging.length > MOST_RUNS_OF_A_SET) return [];
  return Array.from({ length: 2 ** charging.length }, (_, bits) => charging.filter((_q, i) => (bits >> i) & 1))
    .filter((set) => figureOf(set, figure).equals(amount))
    .map((set) => new Map(set.map((q): [string, Decimal] => [q.run, amountOf(q, figure)])));
}

/** The one reading of these, or null when there is none, or two that differ in some amount. One that names a run at zero knows more. */
function theOnly(readings: readonly Held[]): Held | null {
  if (readings.length === 0) return null;
  const of = new Map(readings.flatMap((x) => [...x.of]));
  return readings.every((x) => [...of].every(([run, amount]) => (x.of.get(run) ?? new Decimal(0)).equals(amount))) ? { of, figure: readings[0].figure } : null;
}

/**
 * Which runs a row of a month holds, and how much of each, by its amount, or
 * null when nothing says it, or two readings say it differently. `quotas`: of
 * the runs that may be in it, in the order they were approved; `apart`: those
 * that have a row of their own for the month.
 */
function whatRowHolds(amount: Decimal, quotas: readonly RunQuota[], apart: (q: RunQuota) => boolean): Held | null {
  const alone = quotas.filter((q) => !apart(q));
  // All of them, and all they charged: nobody is missing, however else the amount might be read.
  if (figureOf(alone, 'all').equals(amount)) return { of: new Map(alone.map((q) => [q.run, amountOf(q, 'all')])), figure: 'all' };
  const figures = (of: readonly RunQuota[]) => (of.some((q) => q.moved) ? FIGURES : (['own'] as const));
  const first = (of: readonly RunQuota[], before: boolean): Held[] => figures(of).flatMap((figure) => firstRuns(
    amount, of, (q) => [amountOf(q, figure), ...(before ? q.earlier ?? [] : []).map((x) => amountOf(x, figure))]
  ).map((held) => ({ of: held, figure })));
  const plain = first(alone, false);
  if (plain.length > 0) return theOnly(plain);
  // Rounds of what is less usual: an overlap a version before this one left, an order nobody recorded, a split of before.
  const other = [...first(quotas, false), ...figures(alone).flatMap((figure) => anyRuns(amount, alone, figure).map((held) => ({ of: held, figure })))];
  return theOnly(other.length > 0 ? other : [...first(alone, true), ...first(quotas, true)]);
}

/**
 * `starts`: the first day of the run in each month it touches, in order.
 * `quotas`: of every approved run of the entity in those months, the one being
 * accrued included, IN THE ORDER THEY WERE APPROVED. `approving`: it is approved
 * now, so no row holds it yet.
 */
export function planQuotaRows(input: {
  run: string; approving: boolean; byMonth: boolean; starts: readonly string[]; rows: readonly QuotaRow[]; quotas: readonly RunQuota[];
}): QuotaPlan {
  const plan: QuotaPlan = { remove: [], ofMonth: [], ofRun: [], settled: [], unproven: [], twice: [] };
  for (const taxType of ['imss_employer', 'infonavit_employer'] as const) planTax(taxType, input, plan);
  return plan;
}

function planTax(taxType: QuotaTax, input: Parameters<typeof planQuotaRows>[0], plan: QuotaPlan): void {
  const { run, approving, byMonth } = input;
  const rows = input.rows.filter((r) => r.taxType === taxType);
  const quotas = input.quotas.filter((q) => q.taxType === taxType);
  const charged = quotas.filter((q) => q.run === run);
  const leave = (row: QuotaRow) => { if (!plan.unproven.includes(row)) plan.unproven.push(row); };

  /** What the rows of one run hold: the figure that each of them is, over the months it covers. */
  const figureOfRows = (of: string, held: readonly QuotaRow[]): Figure | null =>
    FIGURES.find((figure) => held.every((r) => figureOf(quotas.filter((q) => q.run === of && covers(r, q.month)), figure).equals(r.amount))) ?? null;
  const mine = rows.filter((r) => r.run === run);
  const pending = mine.filter((r) => r.pending);
  // Beside a row of its own that was deposited for the same month, a pending one proves nothing.
  const beside = pending.some((r) => mine.some((x) => !x.pending && input.starts.some((s) => covers(r, s.slice(0, 7)) && covers(x, s.slice(0, 7)))));
  /** All the rows of the run, none of them deposited, over all the months it charged: the money is the same, split otherwise. */
  const splitOtherwise = (): Figure | null => {
    const some = charged.filter((q) => q.moved || !new Decimal(q.own).isZero());
    const whole = pending.length === mine.length && some.every((q) => !q.moved && pending.some((r) => covers(r, q.month)));
    return whole && figureOf(some, 'own').equals(sum(pending.map((r) => r.amount))) ? 'own' : null;
  };
  const figure = beside ? null : figureOfRows(run, pending) ?? splitOtherwise();
  if (!figure) pending.forEach(leave);

  const months = input.starts.map((start) => {
    const month = start.slice(0, 7);
    const rowOfMonth = rows.find((r) => r.run === null && r.start === `${month}-01`);
    const own = mine.find((r) => !r.pending && covers(r, month)) ?? pending.find((r) => covers(r, month));
    // Runs that cancel each other leave no row of the month (a charge, and the move that takes it away): it reads as one at zero.
    const amount = new Decimal(rowOfMonth?.amount ?? 0);
    const held = whatRowHolds(
      amount, quotas.filter((q) => q.month === month && !(approving && q.run === run)), (q) => rows.some((r) => r.run === q.run && covers(r, month))
    );
    if (!held && rowOfMonth) leave(rowOfMonth);
    const stated = held?.of.get(run);
    const ofMonth = charged.filter((q) => q.month === month);
    const missing = !own && held !== null && !stated && ofMonth.every(owedHere);
    const asHeld = !own && stated && FIGURES.some((x) => figureOf(ofMonth, x).equals(stated)) ? stated : null;
    const share = asHeld ?? figureOf(ofMonth, own || !stated ? figure ?? 'own' : held!.figure);
    return { month, start, rowOfMonth, own, ownGoes: own?.pending === true && figure !== null, amount, held, stated, missing, share };
  });
  type Month = (typeof months)[number];

  /** The row of the month can be written: it is not deposited, and what it holds is known. */
  const writable = (m: Month): boolean => byMonth && m.rowOfMonth?.pending !== false && m.held !== null;
  // A row of the month that holds this run by a split of before states money of its other months too: they are put right
  // together, or the run is left as it is.
  const ofBefore = months.filter((m) => !m.own && m.stated && !m.stated.isZero() && !m.stated.equals(m.share));
  const leftAsItIs = ofBefore.length > 0 && !months.every(writable);
  if (leftAsItIs) ofBefore.forEach((m) => leave(m.rowOfMonth!));

  const absorbing: string[] = [];
  const written: PlannedRow[] = [];
  for (const m of months) {
    const { month, start, rowOfMonth, own, ownGoes, held, missing, share } = m;
    const stated = m.stated ?? new Decimal(0);
    if (writable(m)) {
      const others = rows.filter((r) => r.run !== null && r.run !== run && r.pending && covers(r, month) && r.start.slice(0, 7) === r.end.slice(0, 7));
      const absorbed = others.filter((r) => figureOfRows(r.run!, [r]));
      others.filter((r) => !absorbed.includes(r)).forEach(leave);
      plan.remove.push(...absorbed);
      // Whoever has a row of their own goes out of this one, and comes in again only with that row.
      const twice = [...held!.of].filter(([of]) => of !== run && rows.some((r) => r.run === of && covers(r, month))).map(([, x]) => x);
      // And a run in no row comes in, while its period is of this month alone: one that crosses it is read with its other
      // month, when it is accrued itself.
      const missed = quotas.filter((q) => q.month === month && q.run !== run && !held!.of.has(q.run) && !q.earlier?.length && owedHere(q)
        && !rows.some((r) => r.run === q.run && covers(r, month))).map((q) => q.own);
      const brings = approving || ownGoes || ((m.stated || missing) && !own && !leftAsItIs) ? share : own ? new Decimal(0) : stated;
      plan.ofMonth.push({
        taxType, month, start: `${month}-01`,
        amount: m.amount.minus(sum(twice)).plus(sum(absorbed.map((r) => r.amount))).minus(stated).plus(brings).plus(sum(missed)),
      });
      absorbing.push(month);
      continue;
    }
    if (own && !own.pending && !plan.settled.includes(own)) plan.settled.push(own);
    if (byMonth && rowOfMonth?.pending === false) plan.settled.push(rowOfMonth);
    if (own ? ownGoes : approving || (missing && !leftAsItIs)) written.push({ taxType, month, start, amount: share });
    if (!byMonth && rowOfMonth?.pending && [...(held?.of ?? [])].some(([of, x]) => !x.isZero() && rows.some((r) => r.run === of && covers(r, month)))) {
      plan.twice.push(rowOfMonth);
    }
  }
  const ofRun = written.filter((r) => !r.amount.isZero());
  plan.ofRun.push(...ofRun);
  // Its own pending rows are replaced: one that keeps its first day is rewritten where it is, and the rest go.
  if (figure) {
    plan.remove.push(...pending.filter((r) => absorbing.some((m) => covers(r, m)) || !ofRun.some((x) => x.start === r.start)));
  }
}

/** A month and tax whose rows are not what its paychecks charged. */
export interface MonthOutOfTie { taxType: QuotaTax; month: string; booked: Decimal; charged: Decimal }

/**
 * The months of `quotas` whose rows do not add up to what their approved runs
 * charged, by tax: with those of workers who are of another entity today, since
 * it was this one that charged them. It asks nothing of who is in which row, so
 * it holds whatever the plan took for granted. A row over two months is read
 * with both; one that goes past them cannot be, and is left to its own run.
 */
export function monthsThatDoNotAddUp(quotas: readonly RunQuota[], rows: readonly QuotaRow[]): MonthOutOfTie[] {
  const months = [...new Set(quotas.map((q) => q.month))].sort();
  return (['imss_employer', 'infonavit_employer'] as const).flatMap((taxType) => {
    const ofTax = rows.filter((r) => r.taxType === taxType);
    const groups: string[][] = [];
    for (const month of months) {
      const last = groups[groups.length - 1];
      if (last && ofTax.some((r) => covers(r, month) && covers(r, last[last.length - 1]))) last.push(month);
      else groups.push([month]);
    }
    return groups.flatMap((group): MonthOutOfTie[] => {
      const of = ofTax.filter((r) => group.some((m) => covers(r, m)));
      if (of.some((r) => !group.includes(r.start.slice(0, 7)) || !group.includes(r.end.slice(0, 7)))) return [];
      const [booked, charged] = [sum(of.map((r) => r.amount)), figureOf(quotas.filter((q) => q.taxType === taxType && group.includes(q.month)), 'all')];
      return booked.equals(charged) ? [] : [{ taxType, month: group.join(', '), booked, charged }];
    });
  });
}
