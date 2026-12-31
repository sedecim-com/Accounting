import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import { monthsThatDoNotAddUp, planQuotaRows, type QuotaPlan, type QuotaRow, type QuotaTax, type RunQuota } from '../../../src/services/payroll/common/quota-liability-plan.js';

// ============================================================
// MNE-001-1434 (#329): which IMSS and INFONAVIT rows a run leaves. The
// integration specs have the cases with paychecks and PostgreSQL; here a book
// of cents, kept beside the plan and with none of its rules, says after every
// step what each month has to add up to: what the runs charged when they were
// approved. Seven days of an SBC of 500 are 688.40 and 175.00; three, 295.03
// and 75.00. Several runs charge the same on purpose, so that no amount says
// by itself whose it is.
// ============================================================

const IMSS: QuotaTax = 'imss_employer';
const [OCT, NOV] = ['2026-10', '2026-11'];
const lastDay = (month: string) => ({ '2026-09': '2026-09-30', '2026-10': '2026-10-31', '2026-11': '2026-11-30' })[month]!;
const quota = (run: string, month: string, own: string, elsewhere = '0', moved = Number(elsewhere) !== 0): RunQuota => ({ run, month, taxType: IMSS, own, elsewhere, moved });
const row = (id: string, run: string | null, month: string, amount: string, more: Partial<QuotaRow> = {}): QuotaRow =>
  ({ id, run, taxType: IMSS, start: `${month}-01`, end: lastDay(month), amount, pending: true, ...more });
/** The plan of the IMSS: the INFONAVIT is planned apart, and here it is always zero. */
const plan = (input: Partial<Parameters<typeof planQuotaRows>[0]>): QuotaPlan => {
  const p = planQuotaRows({ run: 'a', approving: false, byMonth: false, starts: [`${OCT}-26`, `${NOV}-01`], rows: [], quotas: [], ...input });
  expect(p.ofMonth.filter((x) => x.taxType !== IMSS).every((x) => x.amount.isZero())).toBe(true);
  return { ...p, ofMonth: p.ofMonth.filter((x) => x.taxType === IMSS) };
};
const amounts = (rows: QuotaPlan['ofRun']) => rows.map((r) => [r.start, r.amount.toFixed(2)]);
const ids = (rows: readonly QuotaRow[]) => rows.map((r) => r.id);

describe('MNE-001-1434 · what goes is replaced by the same money', () => {
  /** A run of 26 October to 1 November whose October is in the row of the month, beside another run of 688.40. */
  const quotas = [quota('a', OCT, '590.06'), quota('a', NOV, '98.34'), quota('b', OCT, '688.40'), quota('b', NOV, '0')];
  const november = row('n', 'a', NOV, '98.34', { end: `${NOV}-01` });

  it.each([[true], [false]])('a run in the row of the month gets no row of its own when it is accrued by run: pending %s', (pending) => {
    const p = plan({ quotas, rows: [row('m', null, OCT, '1278.46', { pending }), november] });
    expect(amounts(p.ofRun)).toEqual([[`${NOV}-01`, '98.34']]);
    expect([p.remove, p.ofMonth, p.twice, p.unproven]).toEqual([[], [], [], []]);
  });

  it('a run the row of the month proves it does not hold is owed in a row of its own, and one it proves nothing of is named', () => {
    expect(amounts(plan({ quotas, rows: [row('m', null, OCT, '688.40', { pending: false }), november] }).ofRun)).toEqual([[`${OCT}-26`, '590.06'], [`${NOV}-01`, '98.34']]);
    const p = plan({ quotas, rows: [row('m', null, OCT, '700.00'), november] });
    expect([amounts(p.ofRun), ids(p.unproven)]).toEqual([[[`${NOV}-01`, '98.34']], ['m']]);
  });

  it('two runs that cancel each other leave no row of the month, and neither is booked again', () => {
    const moved = [quota('a', OCT, '-295.03'), quota('b', OCT, '295.03')];
    for (const run of ['a', 'b']) expect(plan({ run, quotas: moved, starts: [`${OCT}-01`] }).ofRun).toEqual([]);
  });

  it('a row of another run goes only when it is what that run charged, also for a worker who is of another entity now', () => {
    const next = { run: 'c', approving: true, byMonth: true, starts: [`${OCT}-12`] };
    const held = (own: string, elsewhere: string, amount: string) => {
      const p = plan({ ...next, quotas: [quota('b', OCT, own, elsewhere), quota('c', OCT, '688.40')], rows: [row('b1', 'b', OCT, amount)] });
      return [ids(p.remove), ids(p.unproven), p.ofMonth.map((x) => x.amount.toFixed(2))];
    };
    expect(held('688.40', '0', '688.40')).toEqual([['b1'], [], ['1376.80']]);
    expect(held('0', '688.40', '688.40')).toEqual([['b1'], [], ['1376.80']]);
    expect(held('688.40', '688.40', '1376.80')).toEqual([['b1'], [], ['2065.20']]);
    expect(held('688.40', '0', '700.00')).toEqual([[], ['b1'], ['688.40']]);
  });

  it('a row of the month that holds someone of another entity now keeps those quotas, and one that proves neither is left with the run beside it', () => {
    const next = { run: 'c', approving: true, byMonth: true, starts: [`${OCT}-12`] };
    const of = [quota('b', OCT, '688.40', '295.03'), quota('c', OCT, '688.40')];
    const with_ = (amount: string) => plan({ ...next, quotas: of, rows: [row('m', null, OCT, amount)] });
    expect(with_('983.43').ofMonth[0].amount.toFixed(2)).toBe('1671.83');
    expect(with_('688.40').ofMonth[0].amount.toFixed(2)).toBe('1376.80');
    const p = with_('800.00');
    expect([p.ofMonth, amounts(p.ofRun), ids(p.unproven)]).toEqual([[], [[`${OCT}-12`, '688.40']], ['m']]);
  });

  it('a row of the month that counted a run booked by run too is put right by month, and named by run', () => {
    const rows = [row('m', null, OCT, '1278.46'), row('o', 'a', OCT, '590.06', { start: `${OCT}-26` }), november];
    const month = plan({ byMonth: true, quotas, rows });
    expect(month.ofMonth.map((x) => x.amount.toFixed(2))).toEqual(['1278.46', '98.34']);
    expect(ids(month.remove)).toEqual(['o', 'n']);
    expect(ids(plan({ quotas, rows }).twice)).toEqual(['m']);
  });

  it('a row whole for two months is split by the same money, and one that is not the money of its run is left', () => {
    const whole = (amount: string) => plan({ quotas, rows: [row('w', 'a', OCT, amount, { start: `${OCT}-26`, end: `${NOV}-01` })] });
    expect(amounts(whole('688.40').ofRun)).toEqual([[`${OCT}-26`, '590.06'], [`${NOV}-01`, '98.34']]);
    const p = whole('700.00');
    expect([p.ofRun, p.remove, ids(p.unproven)]).toEqual([[], [], ['w']]);
  });

  it('the rows of a run split otherwise among its months are split again, only while all are pending, are all it charged and its workers are of the entity', () => {
    // 270.00 of October alone; split by the whole week, 3 days in 7 go to September: 115.71, and 154.29.
    const starts = ['2026-09-28', `${OCT}-01`];
    const split = (over: { september?: Partial<QuotaRow>; october?: string; moved?: boolean } = {}) => plan({
      starts, quotas: [quota('a', '2026-09', '0'), quota('a', OCT, '270.00', '0', over.moved)],
      rows: [row('s', 'a', '2026-09', '115.71', { start: '2026-09-28', ...over.september }), row('o', 'a', OCT, over.october ?? '154.29')],
    });
    const again = split();
    expect([ids(again.remove), amounts(again.ofRun), ids(again.unproven)]).toEqual([['s'], [[`${OCT}-01`, '270.00']], []]);
    const left = (p: QuotaPlan) => [ids(p.remove), p.ofRun, ids(p.unproven)];
    expect(left(split({ october: '154.30' }))).toEqual([[], [], ['s', 'o']]);
    expect(left(split({ moved: true }))).toEqual([[], [], ['s', 'o']]);
    expect(left(split({ september: { pending: false } }))).toEqual([[], [], ['o']]);
  });

  it('two workers of another entity now whose quotas cancel each other are not taken for none', () => {
    // The row of the month holds the two runs as they were approved, without the pair: neither figure is that of today.
    const p = plan({ run: 'a', byMonth: true, starts: [`${OCT}-01`], rows: [row('m', null, OCT, '-590.06')],
      quotas: [quota('a', OCT, '-295.03'), quota('b', OCT, '0', '0', true)] });
    expect([p.ofMonth, p.ofRun, ids(p.unproven)]).toEqual([[], [], ['m']]);
  });

  it('any order of approvals, deposits, transfers, answers of the panel and repairs: each month adds up to what was charged, and what was paid stays', () => {
    let seed = 20261230;
    const draw = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return Math.floor((seed / 0x80000000) * n); };
    const months = ['2026-09', OCT, NOV];
    // In cents, by worker: a week inside a month, across two, and one that moves what another charged.
    const shapes = [[0, 68840, 0], [0, 59006, 9834], [29503, 39337, 0], [29503, -29503, 0], [0, 29503, 0], [68840, 0, 0]];
    const cents = (amount: Decimal.Value) => new Decimal(amount).times(100).toNumber();
    let steps = 0;
    for (let sequence = 0; sequence < 200; sequence += 1) {
      const away = new Set<number>();
      const runs: { id: string; of: Map<number, number[]> }[] = [];
      let rows: QuotaRow[] = [];
      let next = 0;
      /** What the months have to add up to: written when a run is approved, and never again. */
      const book = [0, 0, 0];
      const paid = new Map<string, string>();
      const accrue = (r: (typeof runs)[number], approving: boolean, byMonth: boolean) => {
        const touched = months.filter((_, i) => [...r.of.values()].some((c) => c[i] !== 0));
        if (touched.length === 0) return;
        const starts = touched.map((m) => `${m}-${m === '2026-09' || touched[0] === m ? '26' : '01'}`);
        const p = plan({
          run: r.id, approving, byMonth, starts, rows: rows.filter((x) => touched.some((m) => x.start.slice(0, 7) === m)),
          quotas: runs.flatMap((x) => touched.map((m): RunQuota => {
            const total = (gone: boolean) => [...x.of].reduce((t, [worker, c]) => t + (away.has(worker) === gone ? c[months.indexOf(m)] : 0), 0);
            const moved = [...x.of].some(([worker, c]) => away.has(worker) && c[months.indexOf(m)] !== 0);
            return { run: x.id, month: m, taxType: IMSS, own: total(false) / 100, elsewhere: total(true) / 100, moved };
          })),
        });
        rows = rows.filter((x) => !p.remove.includes(x));
        for (const [planned, run] of [...p.ofMonth.map((x) => [x, null] as const), ...p.ofRun.map((x) => [x, r.id] as const)]) {
          const at = rows.find((x) => x.run === run && x.start === planned.start);
          expect(at?.pending).not.toBe(false);
          rows = rows.filter((x) => x !== at);
          if (at || !planned.amount.isZero()) {
            rows.push(row(at?.id ?? `r${(next += 1)}`, run, planned.month, planned.amount.toFixed(2), { start: planned.start }));
          }
        }
        // Nothing here was ever counted twice, so nothing is said to be.
        expect(p.twice).toEqual([]);
      };
      for (let step = 0; step < 14; step += 1) {
        const what = draw(8);
        const byMonth = draw(2) === 0;
        if (what < 4 || runs.length === 0) {
          // A run pays one or two workers of those who are of the entity, each with one of the shapes.
          const workers = [0, 1, 2, 3, 4].filter((w) => !away.has(w));
          const r = { id: `run${runs.length}`, of: new Map(Array.from({ length: 1 + draw(2) }, () => [workers[draw(workers.length)], shapes[draw(shapes.length)]])) };
          runs.push(r);
          for (const c of r.of.values()) c.forEach((x, i) => { book[i] += x; });
          accrue(r, true, byMonth);
        } else if (what === 4 && away.size < 3) {
          away.add(draw(5));
        } else if (what === 5) {
          const month = months[draw(3)];
          const some = draw(2) === 0;
          rows = rows.map((x) => (x.pending && x.start.startsWith(month) && (!some || draw(2) === 0) ? { ...x, pending: false } : x));
          for (const x of rows) if (!x.pending) paid.set(x.id, x.amount);
        } else {
          for (const r of runs) accrue(r, false, byMonth);
        }
        steps += 1;
        expect(months.map((m) => rows.filter((x) => x.start.startsWith(m)).reduce((t, x) => t + cents(x.amount), 0)), `sequence ${sequence}, step ${step}`).toEqual(book);
        for (const [id, amount] of paid) expect(rows.find((x) => x.id === id)).toMatchObject({ amount, pending: false });
      }
    }
    expect(steps).toBe(2800);
  });
});

describe('MNE-001-1434 · the runs of a month have to explain its rows', () => {
  /** Weeks of October in the order they were approved: 12 to 18, 26 to 1 November and 28 September to 4 October. By hand: 7, 6 and 4 days. */
  const weeks = [quota('a', OCT, '688.40'), quota('b', OCT, '590.06'), quota('c', OCT, '393.37')];
  /** What each of the three is told in the repair, every time from the rows there are. */
  const repair = (rows: QuotaRow[], quotas: RunQuota[], byMonth: boolean) => ['a', 'b', 'c', 'd'].map((run) => {
    const p = plan({ run, byMonth, starts: [`${OCT}-01`], rows, quotas });
    return [p.ofRun.map((x) => x.amount.toFixed(2)), ids(p.unproven), p.ofMonth.map((x) => x.amount.toFixed(2)), ids(p.twice)];
  });

  it.each([[true], [false]])('one, two or three runs left out of a deposited month: each is owed what it charged, by month %s', (byMonth) => {
    const with_ = (amount: string) => repair([row('m', null, OCT, amount, { pending: false })], weeks, byMonth).map(([of]) => of);
    expect(with_('1671.83')).toEqual([[], [], [], []]);
    expect(with_('1278.46')).toEqual([[], [], ['393.37'], []]);
    expect(with_('688.40')).toEqual([[], ['590.06'], ['393.37'], []]);
    // Out of the order of the approvals, while only one set of runs adds up to it.
    expect(with_('983.43')).toEqual([['688.40'], [], [], []]);
  });

  it('of four weeks alike the first ones approved are in the deposited month, and the last ones are owed', () => {
    const alike = ['a', 'b', 'c', 'd'].map((run) => quota(run, OCT, '688.40'));
    const paid = [row('m', null, OCT, '1376.80', { pending: false })];
    expect(repair(paid, alike, false).map(([of]) => of)).toEqual([[], [], ['688.40'], ['688.40']]);
  });

  it.each([[true, true], [true, false], [false, true], [false, false]])(
    'an amount no set of runs explains stays, is named, and nothing is owed beside it: by month %s, pending %s', (byMonth, pending) => {
      const kept = repair([row('m', null, OCT, '700.00', { pending })], weeks, byMonth);
      expect(kept.slice(0, 3)).toEqual([[[], ['m'], [], []], [[], ['m'], [], []], [[], ['m'], [], []]]);
      // The next approval is owed in a row of its own, and the row of the month is not touched either.
      const next = plan({ run: 'd', approving: true, byMonth, starts: [`${OCT}-19`], quotas: [...weeks, quota('d', OCT, '688.40')], rows: [row('m', null, OCT, '700.00', { pending })] });
      expect([amounts(next.ofRun), next.ofMonth, ids(next.unproven)]).toEqual([[[`${OCT}-19`, '688.40']], [], ['m']]);
    }
  );

  it('two sets of runs that add up to the same amount say nothing of who is in it', () => {
    // 688.40 is the week of a, and also 590.06 and 98.34 of the other two: d was approved first and is in neither.
    const quotas = [quota('d', OCT, '295.03'), quota('a', OCT, '688.40'), quota('b', OCT, '590.06'), quota('c', OCT, '98.34')];
    for (const [of, unproven] of repair([row('m', null, OCT, '688.40', { pending: false })], quotas, false)) expect([of, unproven]).toEqual([[], ['m']]);
  });

  it('an overlap is said only when the runs booked apart explain it, and by month it is put right', () => {
    const apart = row('o', 'a', OCT, '688.40');
    const of = (amount: string, byMonth = false) => plan({ run: 'b', byMonth, starts: [`${OCT}-26`], quotas: weeks.slice(0, 2), rows: [row('m', null, OCT, amount), apart] });
    expect([ids(of('1278.46').twice), ids(of('1278.46').unproven)]).toEqual([['m'], []]);
    expect([ids(of('700.00').twice), ids(of('700.00').unproven)]).toEqual([[], ['m']]);
    const right = of('1278.46', true);
    expect([ids(right.remove), right.ofMonth.map((x) => x.amount.toFixed(2))]).toEqual([['o'], ['1278.46']]);
    // Its own row was paid: it leaves the row of the month, which keeps the other week alone.
    const paid = plan({ run: 'b', byMonth: true, starts: [`${OCT}-26`], quotas: weeks.slice(0, 2), rows: [row('m', null, OCT, '1278.46'), { ...apart, pending: false }] });
    expect(paid.ofMonth.map((x) => x.amount.toFixed(2))).toEqual(['590.06']);
  });

  it('a run left out of a month, with one worker of another entity now: what it charged to the other is owed, and the rest is named', () => {
    const quotas = [weeks[0], quota('b', OCT, '295.03', '295.03')];
    const rows = [row('m', null, OCT, '688.40', { pending: false })];
    const p = plan({ run: 'b', starts: [`${OCT}-26`], quotas, rows });
    expect(amounts(p.ofRun)).toEqual([[`${OCT}-26`, '295.03']]);
    const after = [...rows, row('b1', 'b', OCT, '295.03')];
    expect(monthsThatDoNotAddUp(quotas, after).map((x) => [x.month, x.booked.toFixed(2), x.charged.toFixed(2)])).toEqual([[OCT, '983.43', '1278.46']]);
    // One that took quotas from the worker who left and gave them to the other says nothing alone.
    expect(plan({ run: 'b', starts: [`${OCT}-26`], quotas: [weeks[0], quota('x', OCT, '590.06'), quota('b', OCT, '295.03', '-295.03')], rows }).ofRun).toEqual([]);
  });

  it('by month, a pending row takes the runs of the month that are in no row, and not one that crosses to another', () => {
    const quotas = [weeks[0], quota('d', OCT, '688.40'), { ...weeks[1], earlier: [{ own: '0', elsewhere: '0' }] }, quota('e', OCT, '295.03')];
    const p = plan({ run: 'e', approving: true, byMonth: true, starts: [`${OCT}-05`], quotas, rows: [row('m', null, OCT, '688.40')] });
    expect(p.ofMonth.map((x) => x.amount.toFixed(2))).toEqual(['1671.83']);
  });

  it('rows of the months an earlier version split otherwise are put right together, or left when one of them was paid', () => {
    // 270.00 of October alone. By all the days of the week, 115.71 went to September and 154.29 to October; before that, all to the last month.
    const quotas: RunQuota[] = [
      { ...quota('a', '2026-09', '0'), earlier: [{ own: '115.71', elsewhere: '0' }] },
      { ...quota('a', OCT, '270.00'), earlier: [{ own: '154.29', elsewhere: '0' }] },
    ];
    const starts = ['2026-09-28', `${OCT}-01`];
    const rows = (paid: string[] = []) => [row('s', null, '2026-09', '115.71'), row('o', null, OCT, '154.29')].map((x) => ({ ...x, pending: !paid.includes(x.id) }));
    expect(plan({ starts, byMonth: true, quotas, rows: rows() }).ofMonth.map((x) => x.amount.toFixed(2))).toEqual(['0.00', '270.00']);
    for (const [byMonth, paid] of [[false, []], [true, ['s']], [false, ['s']], [true, ['s', 'o']]] as const) {
      const p = plan({ starts, byMonth, quotas, rows: rows([...paid]) });
      expect([p.remove, p.ofRun, ids(p.unproven)]).toEqual([[], [], ['s', 'o']]);
      expect(p.ofMonth.map((x) => x.amount.toFixed(2))).toEqual(byMonth && !paid.includes('o' as never) ? ['154.29'] : []);
    }
  });

  it('a week an earlier version put whole in the month it ends in, deposited there, is not owed again in the other', () => {
    const quotas: RunQuota[] = [
      { ...quota('a', OCT, '590.06'), earlier: [{ own: '0', elsewhere: '0' }] }, { ...quota('a', NOV, '98.34'), earlier: [{ own: '688.40', elsewhere: '0' }] },
    ];
    const p = plan({ quotas, rows: [row('n', null, NOV, '688.40', { pending: false })] });
    expect([p.ofRun, ids(p.unproven)]).toEqual([[], ['n']]);
  });

  it('each month is added up, a row over two months with both', () => {
    const quotas = [quota('a', OCT, '590.06'), quota('a', NOV, '98.34')];
    const whole = row('w', 'a', OCT, '688.40', { start: `${OCT}-26`, end: `${NOV}-01` });
    const out = (rows: QuotaRow[]) => monthsThatDoNotAddUp(quotas, rows).map((x) => [x.month, x.booked.toFixed(2), x.charged.toFixed(2)]);
    expect(out([whole])).toEqual([]);
    expect(out([{ ...whole, amount: '700.00' }])).toEqual([[`${OCT}, ${NOV}`, '700.00', '688.40']]);
    expect(out([row('m', null, OCT, '590.06')])).toEqual([[NOV, '0.00', '98.34']]);
  });

  it('every history of six runs, with some left in no row and one amount changed or not: the repair restores the total, or names the month', () => {
    // The oracle is an addition: what the approved runs charged, in cents. A run approved after the deposit was in no row.
    const cents = [68840, 59006, 39337, 68840, 9834, 29503];
    let restored = 0;
    let named = 0;
    for (let deposit = 0; deposit <= 6; deposit += 1) {
      for (let apart = 0; apart < 64; apart += 1) {
        for (const changed of [0, 1, 10994, -34400]) {
          const of = cents.map((c, i) => ({ id: `r${i}`, cents: c, before: i < deposit, apart: Boolean((apart >> i) & 1) }));
          const quotas = of.map((r) => quota(r.id, OCT, (r.cents / 100).toFixed(2)));
          const inMonth = of.filter((r) => r.before && !r.apart).reduce((t, r) => t + r.cents, 0);
          let rows = of.filter((r) => r.apart).map((r) => row(`o${r.id}`, r.id, OCT, (r.cents / 100).toFixed(2), { start: `${OCT}-05` }));
          if (inMonth > 0 || changed !== 0) rows.push(row('m', null, OCT, ((inMonth + changed) / 100).toFixed(2), { pending: false }));
          const paid = JSON.stringify(rows.find((x) => x.id === 'm'));
          let unproven = false;
          for (const r of of) {
            const p = plan({ run: r.id, starts: [`${OCT}-05`], rows, quotas });
            unproven ||= p.unproven.length > 0;
            rows = [...rows.filter((x) => !p.remove.includes(x) && !(x.run === r.id && p.ofRun.length > 0)), ...p.ofRun.map((x) => row(`o${r.id}`, r.id, OCT, x.amount.toFixed(2), { start: x.start }))];
          }
          expect(JSON.stringify(rows.find((x) => x.id === 'm'))).toBe(paid);
          const total = rows.reduce((t, x) => t + Math.round(Number(x.amount) * 100), 0);
          const ties = total === cents.reduce((t, c) => t + c, 0);
          const out = monthsThatDoNotAddUp(quotas, rows);
          expect(out.length, `deposit ${deposit}, apart ${apart}, changed ${changed}`).toBe(ties ? 0 : 1);
          if (changed === 0) expect([ties, unproven]).toEqual([true, false]);
          if (ties) restored += 1; else named += 1;
        }
      }
    }
    expect(restored).toBeGreaterThanOrEqual(448);
    expect(named).toBeGreaterThan(1000);
  });
});

// ============================================================
// AN AMOUNT HAS SEVERAL READINGS. Before the split by month (#231) a run across
// two months went whole to the last one, or was split by all its days. The
// months a run joins are read together: 688.40 of March may be the week that
// ends in it, whole, or the parts of the two weeks at its ends.
// ============================================================
describe('MNE-001-1434 · the months a run joins are read together', () => {
  const [FEB, MAR, APR, MAY] = ['2026-02', '2026-03', '2026-04', '2026-05'];
  const MONTHS = [FEB, MAR, APR, MAY];
  const end = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);
  const money = (cents: number) => (cents / 100).toFixed(2);
  /** A run by the cents of each month: as it is split today, by all its days, and whole in the month it ends in. */
  interface Run { id: string; today: number[]; days: number[]; whole: number[]; crosses: boolean }
  const quotasOf = (runs: readonly Run[], view = MONTHS): RunQuota[] => runs.flatMap((r) => view.filter((m) => {
    const i = MONTHS.indexOf(m);
    return [r.today, r.days, r.whole].some((x) => x[i] !== 0);
  }).map((m): RunQuota => {
    const i = MONTHS.indexOf(m);
    return { ...quota(r.id, m, money(r.today[i])), ...(r.crosses ? { earlier: [r.days, r.whole].map((x) => ({ own: money(x[i]), elsewhere: '0' })) } : {}) };
  }));
  const week = (id: string, month: number, cents: number, before = 7, after = 0): Run => {
    const at = (parts: [number, number][]) => MONTHS.map((_, i) => parts.find(([m]) => m === i)?.[1] ?? 0);
    const first = Math.round((cents * before) / (before + after));
    const days = after === 0 ? at([[month, cents]]) : at([[month, first], [month + 1, cents - first]]);
    return { id, today: days, days, whole: at([[after === 0 ? month : month + 1, cents]]), crosses: after > 0 };
  };
  const monthRow = (month: string, amount: string, pending = false) => ({ ...row(`m${month}`, null, month, amount, { pending }), end: end(month) });
  const accrued = (run: string, starts: string[], rows: QuotaRow[], runs: readonly Run[], byMonth: boolean) => {
    const p = planQuotaRows({ run, approving: false, byMonth, starts, rows, quotas: quotasOf(runs) });
    return { written: [...p.ofRun.map((x) => [x.start, x.amount.toFixed(2)]), ...p.ofMonth.filter((x) => x.taxType === IMSS && !x.amount.equals(rows.find((r) => r.run === null && r.start === x.start)?.amount ?? 0)).map((x) => [x.month, x.amount.toFixed(2)])], left: ids(p.unproven) };
  };
  const [one, two] = [week('a', 0, 68840, 4, 3), week('b', 1, 68840, 4, 3)];

  it.each([[false], [true]])('two weeks deposited whole, March and April: March equals the split of both, and nothing is owed again; by month %s', (byMonth) => {
    const rows = [monthRow(MAR, '688.40'), monthRow(APR, '688.40')];
    for (const [run, starts] of [['a', [`${FEB}-25`, `${MAR}-01`]], ['b', [`${MAR}-28`, `${APR}-01`]]] as const) {
      const { written, left } = accrued(run, [...starts], rows, [one, two], byMonth);
      expect([written, left.length > 0]).toEqual([[], true]);
    }
  });

  it('a part no row holds is owed when the amounts say one thing only, and named when it may be of either week', () => {
    // The second week is 700.00: 400.00 of March and 300.00 of April. 695.03 of March are the parts of the two, and February lacks the first.
    const other = week('b', 1, 70000, 4, 3);
    const clear = [monthRow(MAR, '695.03'), monthRow(APR, '300.00')];
    expect(accrued('a', [`${FEB}-25`, `${MAR}-01`], clear, [one, other], false)).toEqual({ written: [[`${FEB}-25`, '393.37']], left: [] });
    expect(accrued('b', [`${MAR}-28`, `${APR}-01`], clear, [one, other], false)).toEqual({ written: [], left: [] });
    // Alike, 688.40 of March are also the first week whole, and then it is the second that lacks 393.37, of March.
    const either = [monthRow(MAR, '688.40'), monthRow(APR, '295.03')];
    expect(accrued('a', [`${FEB}-25`, `${MAR}-01`], either, [one, two], false)).toEqual({ written: [], left: [`m${MAR}`] });
    // In the two months of the second nobody has to be missing, and it books nothing; the gap is of February, and is told there.
    expect(accrued('b', [`${MAR}-28`, `${APR}-01`], either, [one, two], false)).toEqual({ written: [], left: [] });
    expect(monthsThatDoNotAddUp(quotasOf([one, two]), either).map((x) => [x.month, x.booked.toFixed(2), x.charged.toFixed(2)])).toEqual([[FEB, '0.00', '393.37']]);
  });

  it('two readings that differ on other runs alone stop nothing: in both, this run is whole in April, and it is split by month or left as it is', () => {
    // 856.99 of April: a whole and d by today's split, or a whole and c by its days. May, 519.81, is of c and d in both.
    const a = week('a', 1, 68840, 4, 3);
    const d = week('d', 2, 29503, 4, 3);
    const c: Run = { ...week('c', 2, 39337, 3, 4), today: [0, 0, 0, 39337] };
    const rows = [monthRow(APR, '856.99', true), monthRow(MAY, '519.81', true)];
    const of = (byMonth: boolean) => accrued('a', [`${MAR}-28`, `${APR}-01`], rows, [a, c, d], byMonth);
    expect(of(true)).toEqual({ written: [[MAR, '393.37'], [APR, '463.62']], left: [] });
    expect(of(false)).toEqual({ written: [], left: [`m${APR}`] });
  });

  it('a charge and the move that takes it away leave October at zero, and a week inside it that is in no row is owed', () => {
    const across = (id: string, sep: string, oct: string, days: [string, string], whole: string): RunQuota[] => [
      { ...quota(id, '2026-09', sep), earlier: [{ own: days[0], elsewhere: '0' }, { own: '0', elsewhere: '0' }] },
      { ...quota(id, OCT, oct), earlier: [{ own: days[1], elsewhere: '0' }, { own: whole, elsewhere: '0' }] },
    ];
    const quotas = [...across('b', '0', '295.03', ['126.44', '168.59'], '295.03'), ...across('a', '295.03', '-295.03', ['0', '0'], '0'), quota('c', OCT, '688.40')];
    const p = plan({ run: 'c', byMonth: true, starts: [`${OCT}-12`], quotas, rows: [row('s', null, '2026-09', '295.03'), row('m', null, OCT, '0.00')] });
    expect([p.ofMonth.map((x) => x.amount.toFixed(2)), ids(p.unproven)]).toEqual([['688.40'], []]);
  });

  // The oracle keeps, outside the plan, how much of each run some row really holds: what an earlier version wrote, whole or by days, by run or in the
  // row of the month, and what the plan wrote at its approval. The repair may only add what a run is lacking.
  const dice = (seed: number) => {
    let a = seed;
    return (n: number) => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
  };
  const WEEKS: [number, number, number][] = [[0, 7, 0], [0, 7, 0], [0, 4, 3], [1, 7, 0], [1, 7, 0], [1, 4, 3], [1, 3, 4], [2, 7, 0], [2, 3, 4], [2, 4, 3], [3, 7, 0]];

  /** One history of up to eleven runs, deposits and repairs; what it owes twice or loses, or null. */
  function history(seed: number, style: 'whole' | 'days', charges: number[], count: Record<string, number>): string | null {
    const roll = dice(seed);
    const left = [...WEEKS].map((w) => ({ w, at: roll(1e6) })).sort((x, y) => x.at - y.at).map((x) => x.w);
    const runs: Run[] = [];
    const held = new Map<string, number>();
    const log: string[] = [];
    let rows: QuotaRow[] = [];
    let before = true;
    let n = 0;
    const cents = (r: QuotaRow) => Math.round(Number(r.amount) * 100);
    const total = () => rows.reduce((t, r) => t + cents(r), 0);
    const all = (r: Run) => r.today.reduce((t, x) => t + x, 0);
    const store = (run: string | null, start: string, last: string, amount: number, pending = true) => rows.push({ id: `r${(n += 1)}`, run, taxType: IMSS, start, end: last, amount: money(amount), pending });
    const accrue = (r: Run, approving: boolean, byMonth: boolean) => {
      const its = [0, 1, 2, 3].filter((i) => [r.today, r.days, r.whole].some((x) => x[i] !== 0));
      const view = MONTHS.slice(Math.max(0, its[0] - 1), its[its.length - 1] + 2);
      const p = planQuotaRows({
        run: r.id, approving, byMonth, starts: its.map((i, k) => `${MONTHS[i]}-${its.length > 1 && k === 0 ? '26' : '01'}`),
        rows: rows.filter((x) => view.some((m) => x.start.slice(0, 7) <= m && x.end.slice(0, 7) >= m)), quotas: quotasOf(runs, view),
      });
      const paid = JSON.stringify(rows.filter((x) => !x.pending));
      rows = rows.filter((x) => !p.remove.includes(x));
      for (const [x, run] of [...p.ofMonth.filter((y) => y.taxType === IMSS).map((y) => [y, null] as const), ...p.ofRun.map((y) => [y, r.id] as const)]) {
        rows = rows.filter((y) => !(y.run === run && y.start === x.start));
        if (!x.amount.isZero()) store(run, x.start, end(x.month), Math.round(x.amount.toNumber() * 100));
      }
      return { named: p.unproven.length > 0, paid: JSON.stringify(rows.filter((x) => !x.pending)) === paid };
    };
    for (let step = 0; step < 22; step += 1) {
      const act = roll(10);
      if (act < 4 && left.length > 0) {
        const [month, days, after] = left.pop()!;
        const r = week(`w${runs.length}`, month, charges[roll(charges.length)], days, after);
        // One in four charged only the days of its last month: the first had been charged by another run.
        if (r.crosses && roll(4) === 0) r.today = [...r.whole];
        runs.push(r);
        const byMonth = roll(3) > 0;
        log.push(`${r.id} ${r.today.join('/')} ${before ? `as before, ${style}` : 'now'} ${byMonth ? 'by month' : 'by run'}`);
        if (before) {
          let kept = 0;
          (style === 'whole' ? r.whole : r.days).forEach((x, i) => {
            if (x === 0) return;
            const m = rows.find((y) => y.run === null && y.start === `${MONTHS[i]}-01`);
            if (byMonth && m?.pending === false) return; // Approved after the deposit: an earlier version left it in no row.
            if (byMonth && m) m.amount = money(cents(m) + x);
            else if (byMonth) store(null, `${MONTHS[i]}-01`, end(MONTHS[i]), x);
            else store(r.id, `${MONTHS[r.crosses && (style === 'whole' || i === month) ? month : i]}-${r.crosses && (style === 'whole' || i === month) ? '26' : '01'}`, end(MONTHS[i]), x);
            kept += x;
          });
          held.set(r.id, kept);
        } else {
          const was = total();
          if (!accrue(r, true, byMonth).paid) return `what was paid changed: ${log.join('; ')}`;
          held.set(r.id, all(r));
          if (total() - was < all(r)) return `an approval lost money: ${log.join('; ')}`;
        }
      } else if (act === 4) {
        const month = MONTHS[roll(4)];
        rows.forEach((x) => { if (x.start.startsWith(month) && (x.run === null || roll(2) === 1)) x.pending = false; });
        log.push(`deposit ${month}`);
      } else if (act === 5) before = false;
      else if (act > 5 && !before && runs.length > 0) {
        const r = runs[roll(runs.length)];
        const byMonth = roll(2) === 0;
        const was = total();
        const byMonths = () => MONTHS.map((m) => rows.filter((x) => x.start.startsWith(m)).reduce((t, x) => t + cents(x), 0)).join(' ');
        const months = byMonths();
        const { named, paid } = accrue(r, false, byMonth);
        let added = total() - was;
        log.push(`repair ${r.id} ${byMonth ? 'by month' : 'by run'} ${added}`);
        if (!paid) return `what was paid changed: ${log.join('; ')}`;
        if (added < 0) return `lost: ${log.join('; ')}`;
        count[added > 0 ? 'booked' : byMonths() !== months ? 'moved' : named ? 'named' : 'same'] += 1;
        // What is added has to be lacking: of this run and, by month, of those inside the month that are in no row.
        for (const x of [r, ...runs.filter((y) => y !== r && !y.crosses)]) {
          const lacks = all(x) - held.get(x.id)!;
          if (added > 0 && lacks > 0 && lacks <= added) { added -= lacks; held.set(x.id, all(x)); }
        }
        if (added !== 0) return `owed again: ${log.join('; ')}`;
        // And again, in the same mode: nothing.
        const now = JSON.stringify(rows.map((x) => ({ ...x, id: '' })).sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1)));
        accrue(r, false, byMonth);
        if (JSON.stringify(rows.map((x) => ({ ...x, id: '' })).sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1))) !== now) return `a second one changed it: ${log.join('; ')}`;
      }
      if (total() > runs.reduce((t, x) => t + all(x), 0)) return `more than was charged: ${log.join('; ')}`;
    }
    return null;
  }

  it.each<[string, 'whole' | 'days', number[]]>([
    ['whole in the last month, all alike', 'whole', [68840]], ['whole, a cent apart', 'whole', [68840, 68841]], ['whole, amounts that add up to one another', 'whole', [68840, 39337, 29503, 137680]],
    ['by all the days, all alike', 'days', [68840]], ['by all the days, amounts that add up to one another', 'days', [68840, 39337, 29503, 137680]],
  ])('six hundred histories of runs an earlier version booked %s: no repair owes again what a row holds, loses any, or changes anything twice', (_name, style, charges) => {
    const count = { named: 0, booked: 0, moved: 0, same: 0 };
    for (let seed = 1; seed <= 600; seed += 1) expect(history(seed, style, charges, count), `history ${seed}`).toBeNull();
    // It is not by leaving everything as it was: what was lacking is booked, what was whole is split, and most is neither changed nor doubted.
    expect([count.booked > 0, count.booked + count.moved > 20], JSON.stringify(count)).toEqual([true, true]);
    expect(count.same).toBeGreaterThan(count.named);
  });
});
