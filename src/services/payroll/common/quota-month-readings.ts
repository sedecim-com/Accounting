// ============================================================
// WHAT THE ROWS OF THE MONTHS HOLD OF A RUN (MNE-001-1099)
//
// The employer IMSS and INFONAVIT of a month, booked once a month, are in one
// row that keeps an amount: not its runs, nor its workers, nor which version
// wrote it. Whoever takes a run out of it, or books it again, has to know what
// it holds of that run. This works it out from the amount and the payslips. It
// reads no database and writes nothing (`employer-liability-service.ts` does).
//
// ONE RULE: MONEY IS NEITHER MADE NOR LOST. A void takes out exactly what its
// run charged; booking a run again moves its money between its months and rows.
// What a row holds is never replaced by what it should hold: every way of
// READING the rows is followed, and what is written is what all of them give.
// When two give different figures, or none explains the rows, there is no
// answer (null) and nothing is written.
//
// A READING says, of each payslip and month, whether the row has it and with
// how much:
//  · Its worker may have been of another entity when the run was approved, and
//    then it is in no row. Who they are of today proves nothing of that day,
//    neither for the worker nor for their other payslips.
//  · A run across two months is split by its days, or it is whole in the last
//    one, as versions before #231 booked it. It is one or the other in both
//    months, so the row of the next one says which.
//  · A run with rows of its own is not in the month, except when a version
//    before this one added it there as well.
//
// THE READING WITH NOBODY MISSING COMES FIRST. When every payslip, and nothing
// else, adds up to the rows of the run and to those beside them, that is what
// they hold: with many payslips some other choice of them always adds up too,
// and it would take an old version, an absent worker and a coincidence to the
// cent. While every worker is of the entity it is enough that the months of the
// run add up so, and that the ones beside them can be explained: a run approved
// after one of those was paid is not in it. But with runs that have rows of
// their own beside a worker who is of another entity today, every choice is
// followed: there the coincidence is only two equal quotas.
// ============================================================

/** What a payslip charged, as it is read for one month. Amounts in cents. */
export interface QuotaPayslip {
  run: string;
  /** Of the run that is voided or booked. */
  asked: boolean;
  /** Its worker is of the entity, and of Mexico, today. */
  here: boolean;
  /** Its part of each month its period touches, by first day ('YYYY-MM-01') and in order. */
  parts: ReadonlyMap<string, number>;
  /** The months for which its run holds rows of its own. */
  own: ReadonlySet<string>;
  /** Whether one of those rows is of more than one month: an earlier version wrote it. */
  ownWhole: boolean;
}

export interface QuotaMonth {
  /** Its first day. */
  month: string;
  /** What its row holds: 0 when there is none. */
  cents: number;
  /** Whether it can be written: there is no row, or it is not settled. */
  pending: boolean;
  payslips: readonly QuotaPayslip[];
}

/** The months of the run asked about, in order, and those beside them that were read: the more there are, the more is told apart. */
export interface QuotaMonths { ofRun: readonly QuotaMonth[]; beside: readonly QuotaMonth[] }

/** How many sums are followed before it is said that a row cannot be told apart. */
const MOST_SUMS = 5000;
/** How many runs across two months are tried both ways, each one doubling the work. */
const MOST_ACROSS = 8;

/** Something a row may hold: its cents, and what is noted of it when the row has it. */
export interface Part { cents: number; notes: number[] }

const plus = (a: readonly number[], b: readonly number[]): number[] => a.map((x, i) => x + b[i]);
const total = (parts: readonly Part[], width: number): Part => parts.reduce<Part>(
  (sum, p) => ({ cents: sum.cents + p.cents, notes: plus(sum.notes, p.notes) }), { cents: 0, notes: Array<number>(width).fill(0) });

/**
 * The notes of EVERY choice of parts that adds up to `cents`, each once: one
 * when the amount can only be read one way, several when it can be read
 * several, none when nothing adds up. Null when there are too many sums to
 * follow. It looks for what is in the row or for what is missing, whichever is
 * less, so one absent worker is found among hundreds.
 */
export function choicesThatAddUp(parts: readonly Part[], cents: number, width: number): number[][] | null {
  const charging = parts.filter((p) => p.cents !== 0);
  const all = total(charging, width);
  const anyBelowZero = charging.some((p) => p.cents < 0);
  if (!anyBelowZero && (cents < 0 || cents > all.cents)) return [];
  const missing = all.cents - cents < cents;
  const wanted = missing ? all.cents - cents : cents;
  let sums = new Map<string, Part>([['', { cents: 0, notes: Array<number>(width).fill(0) }]]);
  for (const part of charging) {
    const next = new Map(sums);
    for (const sum of sums.values()) {
      const added = { cents: sum.cents + part.cents, notes: plus(sum.notes, part.notes) };
      if (anyBelowZero || added.cents <= wanted) next.set([added.cents, ...added.notes].join(' '), added);
    }
    if (next.size > MOST_SUMS) return null;
    sums = next;
  }
  const found = [...sums.values()].filter((s) => s.cents === wanted).map((s) => (missing ? s.notes.map((x, i) => all.notes[i] - x) : s.notes));
  return [...new Map(found.map((notes) => [notes.join(' '), notes])).values()];
}

/** The runs read as whole in their last month; every other one is split. */
type Whole = ReadonlySet<string>;

/** One way of reading the rows of the months of the run. */
interface Reading {
  /** The run is whole in its last month. */
  whole: boolean;
  /** Of each month of the run, in order: what its row holds of the run, and of others that have a row of their own. */
  months: Array<{ held: number; twice: number; /** The part in each month of the run of the payslips it holds, when it is whole. */ parts: number[] }>;
}

const lastOf = (p: QuotaPayslip): string => [...p.parts.keys()][p.parts.size - 1];
const sumOf = (p: QuotaPayslip): number => [...p.parts.values()].reduce((sum, x) => sum + x, 0);
const charges = (p: QuotaPayslip): boolean => sumOf(p) !== 0;
const hasOwn = (p: QuotaPayslip, month: string): boolean => p.own.has(month);
/** Whether how its run was split can be asked: it is of two months or more, and holds no row that says it. */
const canBeWhole = (p: QuotaPayslip): boolean => p.parts.size > 1 && p.own.size === 0 && charges(p);

/** What the row of `month` may have, read with the runs of `whole`: the payslips that should be in it, and those that would be there twice. */
function partsOf({ month, payslips }: QuotaMonth, whole: Whole, months: readonly string[]): { due: Array<Part & { run: string }>; twice: Array<Part & { run: string }> } {
  const due: Array<Part & { run: string }> = [];
  const twice: Array<Part & { run: string }> = [];
  for (const p of payslips) {
    const inLast = month === lastOf(p) ? sumOf(p) : 0;
    const split = p.parts.get(month) ?? 0;
    const noted = (cents: number, spread: boolean): Part & { run: string } => ({
      run: p.run, cents,
      notes: [p.asked ? cents : 0, !p.asked && hasOwn(p, month) ? cents : 0, ...months.map((m) => (p.asked && spread ? p.parts.get(m) ?? 0 : 0))],
    });
    if (hasOwn(p, month)) {
      twice.push(noted(split, false));
      if (p.ownWhole && inLast !== split) twice.push(noted(inLast, false));
    } else {
      due.push(whole.has(p.run) ? noted(inLast, true) : noted(split, false));
    }
  }
  return { due, twice };
}

/** The payslips of each run together. */
function byRun(parts: ReadonlyArray<Part & { run: string }>, width: number): Part[] {
  const runs = new Map<string, Part[]>();
  for (const p of parts) runs.set(p.run, [...(runs.get(p.run) ?? []), p]);
  return [...runs.values()].map((of) => total(of, width));
}

/**
 * The ways of reading the rows, by the first of the rules above that finds any.
 * Empty when none explains them, and null when they are too many to follow.
 */
function readingsOf({ ofRun, beside }: QuotaMonths): Reading[] | null {
  const months = ofRun.map((m) => m.month);
  const width = 2 + months.length;
  const payslips = [...ofRun, ...beside].flatMap((m) => m.payslips);
  const askedWhole = (whole: Whole): boolean => payslips.some((p) => p.asked && whole.has(p.run));
  const across = [...new Set(ofRun.flatMap((m) => m.payslips).filter(canBeWhole).map((p) => p.run))];
  const outer = new Set(beside.flatMap((m) => m.payslips).filter((p) => canBeWhole(p) && !across.includes(p.run)).map((p) => p.run));
  if (across.length > MOST_ACROSS) return null;
  const ways: Whole[] = Array.from({ length: 2 ** across.length }, (_, bits) => new Set(across.filter((_run, i) => (bits >> i) & 1)));

  /** The month with nobody missing. */
  const complete = (m: QuotaMonth, whole: Whole): number[][] => {
    const { due, twice } = partsOf(m, whole, months);
    // A run that goes on beyond what is read may be whole there: it is tried both ways where it is.
    const sure = total(due.filter((p) => !outer.has(p.run)), width);
    const open = m.payslips.filter((p) => outer.has(p.run));
    const waysOut = [...new Set(open.map((p) => p.run))].reduce<number[]>((sums, run) => {
      const of = open.filter((p) => p.run === run);
      const [split, inLast] = [
        of.reduce((sum, p) => sum + (p.parts.get(m.month) ?? 0), 0), of.reduce((sum, p) => sum + (lastOf(p) === m.month ? sumOf(p) : 0), 0),
      ];
      return [...new Set(sums.flatMap((sum) => [sum + split, sum + inLast]))];
    }, [0]);
    return waysOut.flatMap((out) => choicesThatAddUp(byRun(twice, width), m.cents - sure.cents - out, width) ?? []).map((notes) => plus(notes, sure.notes));
  };
  /** The month with any payslip missing, but for those of the runs of `fixed`. */
  const anyChoice = (m: QuotaMonth, whole: Whole, fixed: ReadonlySet<string> = new Set()): number[][] | null => {
    const { due, twice } = partsOf(m, whole, months);
    const also = m.payslips.filter((p) => outer.has(p.run)).map((p) => ({ cents: lastOf(p) === m.month ? sumOf(p) : 0, notes: Array<number>(width).fill(0) }));
    const sure = total(due.filter((p) => fixed.has(p.run)), width);
    return choicesThatAddUp([...due.filter((p) => !fixed.has(p.run)), ...twice, ...also], m.cents - sure.cents, width)?.map((notes) => plus(notes, sure.notes)) ?? null;
  };

  const readings = (whole: Whole, of: Array<number[][]>): Reading[] => of
    .reduce<number[][][]>((so, choices) => so.flatMap((x) => choices.map((c) => [...x, c])), [[]])
    .map((x) => ({ whole: askedWhole(whole), months: x.map(([held, twice, ...parts]) => ({ held, twice, parts })) }));

  /** Nobody missing in any month. */
  const nobodyMissing = (): Reading[] => ways.flatMap((whole) => (beside.some((m) => complete(m, whole).length === 0)
    ? [] : readings(whole, ofRun.map((m) => complete(m, whole)))));
  /** Nobody missing where the run can be written, and the other months explained. */
  const nobodyMissingHere = (): Reading[] => ways.flatMap((whole) => {
    const own = ofRun.map((m) => (m.pending ? complete(m, whole) : anyChoice(m, whole) ?? [[1, 0, ...months.map(() => 0)]]));
    if (own.some((x) => x.length === 0)) return [];
    // A run that is in these months is in the next one too, unless that one was settled before it.
    const here = new Set(ofRun.filter((m) => m.pending).flatMap((m) => m.payslips).filter(canBeWhole).map((p) => p.run));
    return beside.some((m) => anyChoice(m, whole, m.pending ? here : undefined)?.length === 0) ? [] : readings(whole, own);
  });
  const anyoneMissing = (): Reading[] | null => {
    const found: Reading[] = [];
    for (const whole of ways) {
      if (beside.some((m) => anyChoice(m, whole)?.length === 0)) continue;
      const own = ofRun.map((m) => anyChoice(m, whole));
      if (own.some((x) => x?.length === 0)) continue;
      if (own.some((x) => x === null) || own.reduce((n, x) => n * x!.length, 1) > MOST_SUMS) return null;
      found.push(...readings(whole, own.map((x) => x!)));
    }
    return found;
  };

  const someoneLeft = payslips.some((p) => !p.here && charges(p));
  if (someoneLeft && ofRun.some((m) => m.payslips.some((p) => hasOwn(p, m.month) && charges(p)))) return anyoneMissing();
  const all = nobodyMissing();
  if (all.length > 0) return all;
  const any = someoneLeft ? anyoneMissing() : null;
  if (any) return any;
  const here = nobodyMissingHere();
  return here.length > 0 ? here : anyoneMissing();
}

/** What every reading gives for each month that can be written, or null when there is none or two of them differ. */
function theOnly(months: readonly QuotaMonth[], readings: readonly Reading[] | null, of: (reading: Reading) => number[] | null): Map<string, number> | null {
  const [first, ...rest] = (readings ?? []).map(of);
  if (!first || rest.some((x) => !x || x.some((cents, i) => cents !== first[i]))) return null;
  return new Map(months.flatMap((m, i) => (m.pending ? [[m.month, first[i]] as const] : [])));
}

const askedCharges = (m: QuotaMonths): boolean => m.ofRun.some((x) => x.payslips.some((p) => p.asked && charges(p)));
const hereIn = ({ month, payslips }: QuotaMonth, of: (p: QuotaPayslip) => boolean): number =>
  payslips.reduce((sum, p) => (p.here && of(p) ? sum + (p.parts.get(month) ?? 0) : sum), 0);
/** What the runs in no row of a month with nothing booked owe it: those of that month alone. One across two is booked when it is asked about. */
const neverBooked = (m: QuotaMonth): number => (m.cents === 0 && m.pending ? hereIn(m, (p) => !p.asked && p.parts.size === 1 && p.own.size === 0) : 0);

/**
 * What the row of each month of a run is left with once it is voided: without
 * it, and without what a run that has a row of its own had there as well. Empty
 * when no month holds anything; null when that cannot be told, or when a row
 * already settled may hold it.
 */
export function monthsWithoutRun(months: QuotaMonths): Map<string, number> | null {
  if (!askedCharges(months) || months.ofRun.every((m) => m.cents === 0)) return new Map();
  return theOnly(months.ofRun, readingsOf(months), ({ months: read }) => (read.some((x, i) => x.held !== 0 && !months.ofRun[i].pending)
    ? null : read.map(({ held, twice }, i) => months.ofRun[i].cents - held - twice)));
}

/**
 * What the row of each month of a run is left with when it is booked for the
 * first time, by its approval: with what its workers of today owe. No row has
 * it yet, so there is always an answer. What others have there twice goes too,
 * when the row says so.
 */
export function monthsWithRun({ ofRun }: { ofRun: readonly QuotaMonth[] }): Map<string, number> {
  const others = ofRun.map((m) => ({ ...m, payslips: m.payslips.filter((p) => !p.asked) }));
  return new Map(others.filter((m) => m.pending).map((m) => {
    const [first, ...rest] = (readingsOf({ ofRun: [m], beside: [] }) ?? []).map((r) => r.months[0].twice);
    const twice = first !== undefined && rest.every((x) => x === first) ? first : 0;
    return [m.month, m.cents - twice + neverBooked(m) + hereIn(ofRun.find((x) => x.month === m.month)!, (p) => p.asked)];
  }));
}

/**
 * What the row of each month of a run is left with when it is booked again.
 * `passing`: the months whose own row of the run goes to the month. The run is
 * split between its months if it was whole in the last one, and comes in where
 * no row has it. Null when it cannot be told, and when its money is in a month
 * already settled and belongs to another one.
 */
export function monthsBookedAgain(months: QuotaMonths, passing: ReadonlySet<string>): Map<string, number> | null {
  const { ofRun } = months;
  if (!askedCharges(months) || ofRun.every((m) => !m.pending)) return new Map();
  return theOnly(ofRun, readingsOf(months), ({ whole, months: read }) => {
    const wholeIn = whole ? read.findIndex((x) => x.held !== 0) : -1;
    if (wholeIn >= 0 && ofRun.some((m) => !m.pending)) return null;
    return ofRun.map((m, i) => {
      const { held, twice } = read[i];
      const rest = m.cents - twice + neverBooked(m);
      const mine = (p: QuotaPayslip) => p.asked;
      const ownRow = m.payslips.some((p) => p.asked && hasOwn(p, m.month));
      if (ownRow) return rest - held + (passing.has(m.month) ? hereIn(m, mine) : 0);
      if (wholeIn >= 0) return rest - held + read[wholeIn].parts[i];
      return held === 0 ? rest + hereIn(m, mine) : rest;
    });
  });
}
