import { describe, expect, it } from 'vitest';
import {
  choicesThatAddUp, monthsBookedAgain, monthsWithoutRun, monthsWithRun, type QuotaMonth, type QuotaMonths, type QuotaPayslip,
} from '../../../src/services/payroll/common/quota-month-readings.js';
import { splitByContributionMonth } from '../../../src/services/payroll/tax-engine/tax-tables.js';

// MNE-001-1099: the row of a month keeps an amount, not whom it counted nor how
// a run across two months was split. What is written is what every way of
// reading it gives, and the money of all the months changes by exactly what the
// voided run charged.

const cents = (x: number | string) => Math.round(Number(x) * 100);

/** What stays, of each pair [goes, stays], for every choice of them that adds up to the row. */
const rests = (row: string, ...pairs: Array<[number, number]>) =>
  choicesThatAddUp(pairs.map(([goes, stays]) => ({ cents: cents(goes) + cents(stays), notes: [cents(stays)] })), cents(row), 1)
    ?.map(([x]) => (x / 100).toFixed(2)).sort();

describe('what stays in the row of the month when a run is taken out', () => {
  it('two workers with the same quota, one in each run: either one adds up, and they leave different amounts', () => {
    expect(rests('100', [100, 0], [0, 100])).toEqual(['0.00', '100.00']);
  });
  it('a cent apart, only one of them adds up', () => {
    expect(rests('100', [100, 0], [0, 100.01])).toEqual(['0.00']);
    expect(rests('100.01', [100, 0], [0, 100.01])).toEqual(['100.01']);
  });
  it('two choices that leave the same amount are one answer', () => {
    expect(rests('150', [100, 50], [100, 50])).toEqual(['50.00']);
  });
  it('nothing adds up: no answer', () => {
    expect(rests('99', [100, 0], [0, 100])).toEqual([]);
    expect(rests('201', [100, 0], [0, 100])).toEqual([]);
  });
  it('too many choices to follow: null, which the caller refuses as it refuses two answers', () => {
    const many = Array.from({ length: 30 }, (_, i): [number, number] => [2 ** i, 2 ** i]);
    expect(rests(String(2 ** 30), ...many)).toBeUndefined();
  });
  it('one payslip missing among five hundred is found, looking for what is missing', () => {
    const many = Array.from({ length: 500 }, (_, i): [number, number] => (i % 2 ? [500 + i, 0] : [0, 500 + i]));
    const [all, stays] = [many.reduce((sum, [a, b]) => sum + a + b, 0), many.reduce((sum, [, b]) => sum + b, 0)];
    expect(rests(String(all - 500 - 20), ...many)).toEqual([(stays - 520).toFixed(2)]);
    expect(rests(String(all - 500 - 21), ...many)).toEqual([stays.toFixed(2)]);
  });
  it('an amount below zero is followed too', () => {
    expect(rests('50', [100, 0], [0, -50], [0, 70])).toEqual(['-50.00']);
  });
});

/** The first day, the last day, and what each worker charged in cents. */
interface Run { start: string; end: string; quotas: number[] }
const partsOf = (r: Run, amount: number) => new Map(splitByContributionMonth(r.start, r.end, amount / 100)
  .map((s) => [`${s.start.slice(0, 7)}-01`, Math.round(s.amount.times(100).toNumber())]));
const monthsOf = (r: Run): string[] => [...partsOf(r, 0).keys()];
const monthAfter = (month: string, by: number): string => {
  const day = new Date(`${month}T00:00:00Z`);
  day.setUTCMonth(day.getUTCMonth() + by);
  return day.toISOString().slice(0, 10);
};

/** A row a run holds by itself. */
interface OwnRow { run: number; months: string[]; cents: number; pending: boolean }

/** The table as the service would find it, and what it asks of it for one run. */
class Books {
  readonly rows = new Map<string, { cents: number; pending: boolean }>();
  own: OwnRow[] = [];
  readonly approved = new Set<number>();
  readonly here: boolean[];
  constructor(readonly runs: Run[]) { this.here = runs[0].quotas.map(() => true); }

  row(month: string) { return this.rows.get(month) ?? { cents: 0, pending: true }; }
  write(month: string, amount: number): void {
    if (!this.row(month).pending) throw new Error(`${month} is settled`);
    if (amount === 0) this.rows.delete(month);
    else this.rows.set(month, { cents: amount, pending: true });
  }
  /** What the workers of `who` charge in the run, by month. */
  charge(run: number, who: readonly boolean[] = this.here): Map<string, number> {
    const sums = new Map<string, number>();
    this.runs[run].quotas.forEach((q, w) => partsOf(this.runs[run], who[w] ? q : 0).forEach((c, m) => sums.set(m, (sums.get(m) ?? 0) + c)));
    return sums;
  }
  private read(month: string, asked: number): QuotaMonth {
    const payslips = this.runs.flatMap((run, r): QuotaPayslip[] => {
      if (!(this.approved.has(r) || r === asked) || !monthsOf(run).includes(month)) return [];
      const own = this.own.filter((x) => x.run === r);
      return run.quotas.map((q, w) => ({
        run: String(r), asked: r === asked, here: this.here[w], parts: partsOf(run, q),
        own: new Set(own.flatMap((x) => x.months)), ownWhole: own.some((x) => x.months.length > 1),
      }));
    });
    return { month, ...this.row(month), payslips };
  }
  months(run: number): QuotaMonths {
    const of = monthsOf(this.runs[run]);
    const ofRun = of.map((m) => this.read(m, run));
    const touched = new Set(ofRun.flatMap((m) => m.payslips).filter((p) => p.own.size === 0 && [...p.parts.values()].some((x) => x !== 0)).flatMap((p) => [...p.parts.keys()]));
    return { ofRun, beside: [monthAfter(of[0], -1), monthAfter(of[of.length - 1], 1)].filter((m) => touched.has(m)).map((m) => this.read(m, -1)) };
  }
}

const amounts = (months: Map<string, number> | null) => months && Object.fromEntries([...months].map(([m, c]) => [m.slice(0, 7), (c / 100).toFixed(2)]));
const given = (rows: Record<string, [amount: number, pending?: boolean]>, ...runs: Array<[string, string, ...number[]]>): Books => {
  const books = new Books(runs.map(([start, end, ...quotas]) => ({ start, end, quotas: quotas.map(cents) })));
  for (const [month, [amount, pending = true]] of Object.entries(rows)) books.rows.set(`${month}-01`, { cents: cents(amount), pending });
  runs.forEach((_, r) => books.approved.add(r));
  return books;
};

describe('the void of a run', () => {
  it('X in two runs, and X and Y of another entity: 150.00 is X of the first and Z, or one of the second and Z', () => {
    const books = given({ '2026-03': [150] }, ['2026-03-02', '2026-03-08', 100, 0, 0], ['2026-03-09', '2026-03-15', 100, 100, 50]);
    for (const who of [[false, false, true], [true, true, true]]) {
      books.here.splice(0, 3, ...who);
      for (const run of [0, 1]) expect(monthsWithoutRun(books.months(run))).toBeNull();
    }
    books.rows.set('2026-03-01', { cents: cents(350), pending: true });
    expect(amounts(monthsWithoutRun(books.months(1)))).toEqual({ '2026-03': '100.00' });
    expect(amounts(monthsWithoutRun(books.months(0)))).toEqual({ '2026-03': '250.00' });
  });

  it.each([[1500, false, '500.00'], [1500, true, '500.00'], [1214.29, false, undefined], [1214.29, true, undefined]])(
    'the week across February and March, with %d in March: whole there or split', (march, pending, whole) => {
      const books = given({ '2026-02': [whole ? 1000 : 1285.71], '2026-03': [march, pending] },
        ['2026-02-02', '2026-02-08', 500], ['2026-02-09', '2026-02-15', 500], ['2026-02-25', '2026-03-03', 500], ['2026-03-09', '2026-03-15', 1000]);
      expect(amounts(monthsWithoutRun(books.months(0)))).toEqual({ '2026-02': whole ?? '785.71' });
      if (pending) expect(amounts(monthsWithoutRun(books.months(2)))).toEqual({ '2026-02': '1000.00', '2026-03': '1000.00' });
    });

  it('three weeks that were whole, whose parts are the same 500.00 in March: the months beside it say so', () => {
    const books = given({ '2026-03': [500], '2026-04': [500, false] }, ['2026-02-25', '2026-03-03', 500], ['2026-03-28', '2026-04-03', 500]);
    expect(amounts(monthsWithoutRun(books.months(0)))).toEqual({ '2026-02': '0.00', '2026-03': '0.00' });
    expect(amounts(monthsBookedAgain(books.months(0), new Set()))).toEqual({ '2026-02': '285.71', '2026-03': '214.29' });
    // The second is in the month that is paid: nothing of it can be moved.
    expect(monthsBookedAgain(books.months(1), new Set())).toBeNull();
  });

  it('a run with a row of its own that an earlier version added to the month too: it goes from the month with whichever is voided', () => {
    const books = given({ '2026-03': [300] }, ['2026-03-02', '2026-03-08', 100], ['2026-03-09', '2026-03-15', 200]);
    books.own.push({ run: 0, months: ['2026-03-01'], cents: cents(100), pending: true });
    expect(amounts(monthsWithoutRun(books.months(0)))).toEqual({ '2026-03': '200.00' });
    expect(amounts(monthsWithoutRun(books.months(1)))).toEqual({ '2026-03': '0.00' });
  });

  it('a run whose days of the paid month cost nothing, and which may be whole there: it is not voided', () => {
    // A certified leave: 500.00 in February and nothing in March, booked whole in March by an earlier version, and paid.
    const parts = new Map([['2026-02-01', cents(500)], ['2026-03-01', 0]]);
    const payslip: QuotaPayslip = { run: 'leave', asked: true, here: true, parts, own: new Set(), ownWhole: false };
    const with500 = (feb: number, mar: number): QuotaMonths => ({ beside: [], ofRun: [
      { month: '2026-02-01', cents: cents(feb), pending: true, payslips: [payslip] },
      { month: '2026-03-01', cents: cents(mar), pending: false, payslips: [payslip] }] });
    expect(monthsWithoutRun(with500(0, 500))).toBeNull();
    expect(amounts(monthsWithoutRun(with500(500, 0)))).toEqual({ '2026-02': '0.00' });
  });

  it('a run that charged nothing changes nothing, whatever the month holds', () => {
    const books = given({ '2026-03': [77] }, ['2026-03-02', '2026-03-08', 100], ['2026-03-09', '2026-03-15', 0]);
    expect(monthsWithoutRun(books.months(1))).toEqual(new Map());
    expect(monthsWithoutRun(books.months(0))).toBeNull();
  });

  it('three hundred workers with a quota each, and one who was elsewhere: it is answered, and at once', () => {
    const quotas = Array.from({ length: 300 }, (_, w) => 400 + w * 1.37);
    const books = given({}, ['2026-02-25', '2026-03-03', ...quotas], ['2026-03-04', '2026-03-10', ...quotas], ['2026-03-11', '2026-03-17', ...quotas]);
    const all = books.here.map(() => true);
    for (const run of [0, 1, 2]) for (const [m, c] of books.charge(run, all)) books.write(m, books.row(m).cents + c);
    const [before, second] = [books.row('2026-03-01').cents, books.charge(1, all).get('2026-03-01')!];
    books.here[7] = false;
    const started = Date.now();
    expect(monthsWithoutRun(books.months(1))).toEqual(new Map([['2026-03-01', before - second]]));
    expect(Date.now() - started).toBeLessThan(20_000);
  });
});

// ------------------------------------------------------------
// HISTORIES MADE AT RANDOM, against a ledger the readings never see: of each
// run, what the row of each month has of it.
// ------------------------------------------------------------

const WEEKS: Array<[string, string]> = [
  ['2026-01-28', '2026-02-03'], ['2026-02-04', '2026-02-10'], ['2026-02-11', '2026-02-17'], ['2026-02-25', '2026-03-03'],
  ['2026-03-04', '2026-03-10'], ['2026-03-11', '2026-03-17'], ['2026-03-28', '2026-04-03'], ['2026-04-04', '2026-04-10'],
];

/** A generator with a seed: the case that fails is the case that runs again. */
function dice(seed: number): (n: number) => number {
  let a = seed;
  return (n) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

interface World { quotas: number[]; earlier: boolean; moves: boolean; byRun: boolean }

/** One history of 28 acts: approve as today or as an earlier version did, deposit, move a worker, change the panel, book again and void. */
function history(seed: number, { quotas, earlier, moves, byRun }: World, seen: Record<string, number>): void {
  const roll = dice(seed);
  const books = new Books(WEEKS.map(([start, end]) => ({ start, end, quotas: [0, 1, 2].map(() => quotas[roll(quotas.length)]) })));
  const ledger = WEEKS.map(() => new Map<string, number>());
  /** Of a run across two months that is whole in the last one: who was of the entity when it was approved. */
  const whole = new Map<number, boolean[]>();
  const said = [`seed ${seed}`];
  const tally = (what: string) => { seen[what] = (seen[what] ?? 0) + 1; };
  const ownOf = (run: number) => books.own.filter((x) => x.run === run);
  let [old, own, moved] = [earlier && roll(2) === 0, byRun && roll(2) === 0, false];

  /** The rows of the months are the ledger, to the cent. */
  const check = () => {
    for (const m of new Set([...books.rows.keys(), ...ledger.flatMap((x) => [...x.keys()])])) {
      expect(books.row(m).cents, `${said.join(' · ')}: ${m}`).toBe(ledger.reduce((sum, x) => sum + (x.get(m) ?? 0), 0));
    }
  };
  /** The runs in no row of a month with nothing in it, which come in with the one that is booked. */
  const neverBooked = (run: number, month: string) => {
    if (books.row(month).cents !== 0 || !books.row(month).pending) return;
    for (const other of books.approved) {
      const of = monthsOf(books.runs[other]);
      if (other !== run && of.length === 1 && of[0] === month && ownOf(other).length === 0) ledger[other].set(month, books.charge(other).get(month)!);
    }
  };

  for (let i = 0; i < 28; i++) {
    const act = roll(14);
    const run = roll(WEEKS.length);
    const months = monthsOf(books.runs[run]);
    if (act < 5) {
      const next = ledger.findIndex((_, r) => !books.approved.has(r) && !said.some((x) => x.startsWith(`approve ${r} `)));
      if (next < 0) continue;
      said.push(`approve ${next} ${own ? 'by run' : 'by month'}${old ? ', earlier version' : ''}, here ${books.here.map(Number).join('')}`);
      const of = monthsOf(books.runs[next]);
      const charge = books.charge(next);
      const all = [...charge.values()].reduce((sum, x) => sum + x, 0);
      books.approved.add(next);
      if (own) {
        if (old && all > 0) books.own.push({ run: next, months: of, cents: all, pending: true });
        if (!old) charge.forEach((c, m) => { if (c > 0) books.own.push({ run: next, months: [m], cents: c, pending: true }); });
      } else if (old) {
        const last = of[of.length - 1];
        if (!books.row(last).pending || all === 0) continue;
        if (of.length > 1) whole.set(next, [...books.here]);
        books.write(last, books.row(last).cents + all);
        ledger[next].set(last, all);
      } else {
        const left = monthsWithRun(books.months(next));
        for (const [m, c] of left) {
          neverBooked(next, m);
          ledger[next].set(m, charge.get(m)!);
          books.write(m, c);
        }
      }
      check();
    } else if (act === 5) old = false;
    else if (act === 6) {
      const pending = [...books.rows.values(), ...books.own].filter((x) => x.pending);
      if (pending.length === 0) continue;
      const which = roll(pending.length);
      pending[which].pending = false;
      said.push(`deposit ${which}`);
    } else if (act === 7 && moves) {
      const w = roll(3);
      books.here[w] = !books.here[w];
      moved = true;
      said.push(`worker ${w} ${books.here[w] ? 'comes back' : 'leaves'}`);
    } else if (act === 8 && byRun) {
      own = !own;
      said.push(own ? 'the panel by run' : 'the panel by month');
    } else if (act > 8 && act < 11) {
      // What the service does before it asks: a whole row that is settled is left alone, and a row that the month would add passes to it.
      if (!books.approved.has(run) || own || old || ownOf(run).some((x) => !x.pending && x.months.length > 1)) continue;
      const charge = books.charge(run);
      const passes = ownOf(run).filter((x) => x.pending && x.months.every((m) => books.row(m).pending) && x.cents === x.months.reduce((sum, m) => sum + charge.get(m)!, 0));
      const passing = new Set(passes.flatMap((x) => x.months));
      const left = monthsBookedAgain(books.months(run), passing);
      said.push(`book ${run} again: ${left ? JSON.stringify(amounts(left)) : 'refused'}`);
      tally(left ? 'booked' : 'refused');
      if (!left || left.size === 0) continue;
      const split = whole.get(run);
      whole.delete(run);
      for (const m of months) neverBooked(run, m);
      if (split) books.charge(run, split).forEach((c, m) => ledger[run].set(m, c));
      const stays = new Set(ownOf(run).filter((x) => !passes.includes(x)).flatMap((x) => x.months));
      for (const m of months) {
        if (books.row(m).pending && !stays.has(m) && !ledger[run].get(m) && !split) ledger[run].set(m, charge.get(m)!);
      }
      books.own = books.own.filter((x) => !passes.includes(x));
      left.forEach((c, m) => books.write(m, c));
      check();
      // Again, it is the same.
      expect(monthsBookedAgain(books.months(run), new Set()) ?? left, said.join(' · ')).toEqual(left);
    } else if (act > 10) {
      if (!books.approved.has(run) || ownOf(run).some((x) => !x.pending)) continue;
      const asked = books.months(run);
      // Paid, and the run may be in it: the service refuses before it asks.
      if (asked.ofRun.some((m) => !m.pending && m.payslips.some((p) => p.asked && p.parts.get(m.month)! > 0))) continue;
      const left = monthsWithoutRun(asked);
      said.push(`void ${run}: ${left ? JSON.stringify(amounts(left)) : 'refused'}`);
      tally(left ? 'voided' : moved ? 'void refused' : 'void refused with nobody moved');
      if (!left) continue;
      books.approved.delete(run);
      books.own = books.own.filter((x) => x.run !== run);
      ledger[run].clear();
      left.forEach((c, m) => books.write(m, c));
      check();
    }
  }
}

describe('histories made at random: what is written is what the ledger says, or nothing is', () => {
  const quotas = {
    'every payslip with the same quota': [500_00],
    'quotas a cent or a peso apart': [500_00, 500_01, 501_00],
    // The parts of a week of 500.00 and of 1,000.00 across two months, so that the sums coincide as often as they can.
    'quotas that are parts of one another': [500_00, 1000_00, 285_71, 214_29, 0],
  };
  const worlds = Object.entries(quotas).flatMap(([how, of]) => [false, true].flatMap((earlier) => [false, true].flatMap((moves) => [false, true].map((byRun) =>
    [`${how}${earlier ? ', runs of an earlier version' : ''}${moves ? ', workers who move' : ''}${byRun ? ', the panel by run and by month' : ''}`, { quotas: of, earlier, moves, byRun }] as const))));

  it.each(worlds)('%s', (_how, world) => {
    const seen: Record<string, number> = {};
    for (let seed = 1; seed <= 60; seed++) history(seed, world, seen);
    for (const what of ['booked', 'voided', ...(world.moves ? ['void refused'] : [])]) expect(seen[what] ?? 0, JSON.stringify(seen)).toBeGreaterThan(5);
    // Nobody moved and no earlier version: every void is answered.
    if (!world.earlier && !world.moves) expect(seen['void refused with nobody moved'] ?? 0).toBe(0);
  }, 120_000);
});
