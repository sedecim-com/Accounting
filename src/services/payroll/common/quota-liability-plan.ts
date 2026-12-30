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
//    row of their own (`waysToReadRow`): its amount says how many. The rest are in
//    no row, one or several, and each is owed in its own when it is accrued again.
//    A version before this one also added the runs that did have a row of their
//    own: that overlap is proven when the first ones approved of ALL explain it.
//  · A run across two months is split by its days or, in rows a version before
//    this one wrote, split otherwise or whole in its last month: one or the
//    other in all its months. An amount can be read both ways, so the months a
//    run joins are read TOGETHER, with those beside them, which can tell which
//    (`whatRowsHold`). Where two readings differ nothing is written: a part
//    that looks owed in one month may be paid in the next.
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
  /** What versions before this one stated in the month of a run across two, one for each way they split it, in the same order in all its months. */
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
/** A way of reading the row of a month. `split`: of each run it holds, 0 as today, or which of its `earlier`. `whole`: it holds every run with no row of its own, and all of each. */
interface Reading extends Held { split: ReadonlyMap<string, number>; whole: boolean }

const covers = (row: QuotaRow, month: string): boolean => row.start.slice(0, 7) <= month && row.end.slice(0, 7) >= month;
const sum = (amounts: readonly Decimal.Value[]): Decimal => amounts.reduce<Decimal>((total, x) => total.plus(x), new Decimal(0));
const amountOf = (q: Charged, figure: Figure): Decimal => (figure === 'own' ? new Decimal(q.own) : new Decimal(q.own).plus(q.elsewhere));
const figureOf = (quotas: readonly RunQuota[], figure: Figure): Decimal => sum(quotas.map((q) => amountOf(q, figure)));

/** Beyond this many runs with no place in the order of the approvals, some set of them adds up to any amount: that proves nothing. */
const MOST_RUNS_OF_A_SET = 10;
/** Beyond this many ways of reading a month, or the months a run joins, they cannot be told apart. */
const MOST_READINGS = 4096;

/** The splits a run may be read with, by their place: 0, that of today, and those of before that differ from it in some month. */
type SplitsOf = (run: string) => readonly number[];
const chargedBy = (q: RunQuota, split: number): Charged => (split === 0 ? q : q.earlier?.[split - 1] ?? q);
type Shares = { run: string; shares: { split: number; amount: Decimal }[] }[];
const sharesOf = (quotas: readonly RunQuota[], splitsOf: SplitsOf, figure: Figure): Shares =>
  quotas.map((q) => ({ run: q.run, shares: splitsOf(q.run).map((split) => ({ split, amount: amountOf(chargedBy(q, split), figure) })) }));

interface Adding { total: Decimal; of: Map<string, Decimal>; split: Map<string, number> }
const NOTHING: Adding = { total: new Decimal(0), of: new Map(), split: new Map() };
const withRun = (x: Adding, run: string, share: { split: number; amount: Decimal }): Adding =>
  ({ total: x.total.plus(share.amount), of: new Map(x.of).set(run, share.amount), split: new Map(x.split).set(run, share.split) });

/** For each way of splitting them, the largest group of the first runs, in the order given, that adds up to the amount. Null when there are too many ways. */
function firstRuns(amount: Decimal, runs: Shares): Adding[] | null {
  const onlyMore = runs.every((r) => r.shares.every((x) => x.amount.gte(0)));
  const found: Adding[] = [];
  let sets: { at: Adding; fits: Adding | null }[] = [{ at: NOTHING, fits: amount.isZero() ? NOTHING : null }];
  for (const { run, shares } of runs) {
    sets = sets.flatMap(({ at, fits }) => shares.map((share) => {
      const next = withRun(at, run, share);
      return { at: next, fits: next.total.equals(amount) ? next : fits };
    })).filter((x) => {
      const past = onlyMore && x.at.total.gt(amount);
      if (past && x.fits) found.push(x.fits);
      return !past;
    });
    if (sets.length + found.length > MOST_READINGS) return null;
  }
  const all = [...found, ...sets.flatMap((x) => (x.fits ? [x.fits] : []))];
  return [...new Map(all.map((x) => [[...x.split].join(' '), x])).values()];
}

/**
 * What a run in no row is owed here for sure: what it charged to those who are of the entity now. Not when it charged others
 * less than zero: it moved quotas between them, and a part of that is not owed alone.
 */
const owedHere = (q: RunQuota): boolean => !q.moved || (new Decimal(q.own).gte(0) && new Decimal(q.elsewhere).gt(0));

/** Every set of these runs that adds up to the amount, each run split in any of its ways. */
function anyRuns(amount: Decimal, runs: Shares): Adding[] {
  const charging = runs.map((r) => ({ ...r, shares: r.shares.filter((x) => !x.amount.isZero()) })).filter((r) => r.shares.length > 0);
  if (charging.length > MOST_RUNS_OF_A_SET || charging.reduce((n, r) => n * (r.shares.length + 1), 1) > MOST_READINGS) return [];
  return charging.reduce<Adding[]>((sets, r) => sets.flatMap((x) => [x, ...r.shares.map((share) => withRun(x, r.run, share))]), [NOTHING])
    .filter((x) => x.total.equals(amount));
}

/** What these readings say of the runs that are `asked`, or null when there is none, or two that differ on one of them. One that names a run at zero knows more. */
function theOnly(readings: readonly Held[], asked: (run: string) => boolean): Held | null {
  if (readings.length === 0) return null;
  const of = new Map(readings.flatMap((x) => [...x.of].filter(([run]) => asked(run))));
  return readings.every((x) => [...of].every(([run, amount]) => (x.of.get(run) ?? new Decimal(0)).equals(amount))) ? { of, figure: readings[0].figure } : null;
}

/** A month to be read: what its row holds, and the runs that may be in it, in the order they were approved. `apart`: those with a row of their own. */
interface MonthToRead { month: string; amount: Decimal; quotas: readonly RunQuota[]; apart: ReadonlySet<string> }

/**
 * Every way of reading the row of a month by its amount: `usual`, the first
 * runs approved of those with no row of their own; `other`, an overlap a
 * version before this one left, or an order nobody recorded. Null when nothing
 * explains it, or too much does.
 */
function waysToReadRow({ amount, quotas, apart }: MonthToRead, splitsOf: SplitsOf): { usual: Reading[]; other: Reading[] } | null {
  const alone = quotas.filter((q) => !apart.has(q.run));
  const figures = (of: readonly RunQuota[]): readonly Figure[] => (of.some((q) => q.moved) ? FIGURES : ['own']);
  const read = (of: readonly RunQuota[], how: (runs: Shares) => Adding[] | null): Reading[] | null => {
    const ways = figures(of).map((figure) => how(sharesOf(of, splitsOf, figure))?.map(({ of: held, split }): Reading => ({
      of: held, split, figure, whole: of === alone && held.size === alone.length && (figure === 'all' || !alone.some((q) => q.moved)),
    })));
    return ways.some((x) => !x) ? null : ways.flatMap((x) => x!);
  };
  const usual = read(alone, (runs) => firstRuns(amount, runs));
  const overlap = apart.size > 0 ? read(quotas, (runs) => firstRuns(amount, runs)) : [];
  if (!usual || !overlap) return null;
  const other = [...overlap, ...read(alone, (runs) => anyRuns(amount, runs))!];
  return usual.length + other.length > 0 ? { usual, other } : null;
}

/** The readings of several months in which every run is split in one way. Null when they are too many. */
function together(months: readonly (readonly Reading[])[]): Reading[][] | null {
  let ways: { split: ReadonlyMap<string, number>; of: Reading[] }[] = [{ split: new Map(), of: [] }];
  for (const readings of months) {
    if (ways.length * readings.length > MOST_READINGS * MOST_RUNS_OF_A_SET) return null;
    ways = ways.flatMap((way) => readings
      .filter((x) => [...x.split].every(([run, split]) => (way.split.get(run) ?? split) === split))
      .map((x) => ({ split: new Map([...way.split, ...x.split]), of: [...way.of, x] })));
  }
  return ways.map((x) => x.of);
}

/**
 * What the rows of the months of a run hold of each run, by month, read with
 * those `beside` them. Null for a month nothing explains, and for all of them
 * when two readings differ, in one, on what the plan would write: this run, those
 * with a row of their own and those inside the month. How two others across it
 * share the same money changes nothing of it, and is not said.
 *
 * WHEN EVERY MONTH OF THE RUN HOLDS ALL IT WAS CHARGED, as it is split today,
 * nobody is missing and nothing is owed, however else it might be read. If not,
 * the first of these that some reading fits: nobody is missing in the months of
 * the run; the usual way of each month; and any way. A month nothing explains
 * says nothing of the others, and what a run may have in it is not owed.
 */
function whatRowsHold(run: string, months: readonly MonthToRead[], beside: readonly MonthToRead[], splitsOf: SplitsOf): (Held | null)[] {
  const alone = (m: MonthToRead) => m.quotas.filter((q) => !m.apart.has(q.run));
  if (months.every((m) => figureOf(alone(m), 'all').equals(m.amount))) {
    return months.map((m) => ({ of: new Map(alone(m).map((q) => [q.run, amountOf(q, 'all')])), figure: 'all' }));
  }
  const ways = [...months, ...beside].map((m) => waysToReadRow(m, splitsOf));
  const known = months.flatMap((_, i) => (ways[i] ? [i] : []));
  const near = ways.slice(months.length).filter((x) => x !== null);
  type Ways = NonNullable<(typeof ways)[number]>;
  const usual = (x: Ways) => (x.usual.length > 0 ? x.usual : x.other);
  const any = (x: Ways) => [...x.usual, ...x.other];
  const own = known.map((i) => ways[i]!);
  for (const readings of [
    [...own.map((x) => x.usual.filter((r) => r.whole)), ...near.map(usual)], [...own, ...near].map(usual), [...own, ...near].map(any), own.map(any),
  ]) {
    const found = together(readings);
    if (!found) break;
    if (found.length === 0) continue;
    const held = found.map((of) => {
      const split = known.map((_, i) => of[i].split.get(run)).find((x) => x !== undefined) ?? 0;
      // A split of before with none of its money in the row of any of its months says only that the run is in none.
      const inSome = months.some((m, i) => {
        const at = known.indexOf(i);
        const q = m.quotas.find((x) => x.run === run);
        return at < 0 ? q !== undefined && FIGURES.some((figure) => !amountOf(chargedBy(q, split), figure).isZero()) : !(of[at].of.get(run) ?? new Decimal(0)).isZero();
      });
      const nowhere = split > 0 && !inSome;
      return known.map((_, i): Held => ({ figure: of[i].figure, of: nowhere ? new Map([...of[i].of].filter(([x]) => x !== run)) : of[i].of }));
    });
    // Where two readings differ in one of its months, nothing is known of the others either: what it lacks there may be paid here.
    const only = known.map((at, i) => {
      const m = months[at];
      const inside = new Set(m.quotas.filter((q) => !q.earlier?.length).map((q) => q.run));
      return theOnly(held.map((of) => of[i]), (x) => x === run || m.apart.has(x) || inside.has(x));
    });
    if (only.includes(null)) break;
    return months.map((_, i) => (known.includes(i) ? only[known.indexOf(i)] : null));
  }
  return months.map(() => null);
}

/**
 * `starts`: the first day of the run in each month it touches, in order.
 * `quotas`: of every approved run of the entity in those months, the one being
 * accrued included, IN THE ORDER THEY WERE APPROVED. `approving`: it is approved
 * now, so no row holds it yet. The months of `quotas` it does not touch, those
 * beside it, are only read: they say how the runs across two months were split.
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

  const monthsOfRun = input.starts.map((start) => start.slice(0, 7));
  const toRead = (month: string): MonthToRead => {
    const of = quotas.filter((q) => q.month === month && !(approving && q.run === run));
    return {
      month, quotas: of, amount: new Decimal(rows.find((r) => r.run === null && r.start === `${month}-01`)?.amount ?? 0),
      apart: new Set(of.filter((q) => rows.some((r) => r.run === q.run && covers(r, month))).map((q) => q.run)),
    };
  };
  const splits = new Map([...new Set(quotas.map((q) => q.run))].map((of): [string, number[]] => {
    const its = quotas.filter((q) => q.run === of);
    // Its own rows, each of one month and with what it is charged today, say how it is split.
    const booked = rows.filter((r) => r.run === of);
    if (booked.length > 0 && booked.every((r) => r.start.slice(0, 7) === r.end.slice(0, 7)) && figureOfRows(of, booked)) return [of, [0]];
    const by = (split: number) => its.map((q) => FIGURES.map((x) => amountOf(chargedBy(q, split), x).toFixed()).join('/')).join(' ');
    const ways = [0, ...Array.from({ length: Math.max(0, ...its.map((q) => q.earlier?.length ?? 0)) }, (_, i) => i + 1)];
    return [of, ways.filter((split, i) => ways.findIndex((x) => by(x) === by(split)) === i)];
  }));
  const monthsBeside = [...new Set(quotas.map((q) => q.month))].filter((m) => !monthsOfRun.includes(m)).sort();
  const heldIn = whatRowsHold(run, monthsOfRun.map(toRead), monthsBeside.map(toRead), (of) => splits.get(of) ?? [0]);

  const months = input.starts.map((start, i) => {
    const month = start.slice(0, 7);
    const rowOfMonth = rows.find((r) => r.run === null && r.start === `${month}-01`);
    const own = mine.find((r) => !r.pending && covers(r, month)) ?? pending.find((r) => covers(r, month));
    // Runs that cancel each other leave no row of the month (a charge, and the move that takes it away): it reads as one at zero.
    const amount = new Decimal(rowOfMonth?.amount ?? 0);
    const held = heldIn[i];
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
 * `more`: other months to add up, in which no run charged anything.
 */
export function monthsThatDoNotAddUp(quotas: readonly RunQuota[], rows: readonly QuotaRow[], more: readonly string[] = []): MonthOutOfTie[] {
  const months = [...new Set([...quotas.map((q) => q.month), ...more])].sort();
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
