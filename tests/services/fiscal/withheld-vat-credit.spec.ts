import Decimal from 'decimal.js';
import type pg from 'pg';
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));

import { checkedRemittance, earlyCreditTakenOut, splitWithheld } from '../../../src/services/fiscal/withheld-vat-credit.js';
import { filedResultsOf } from '../../../src/services/fiscal/filed-returns.js';
import { desgloseCero, ivaDelDesglose, type Desglose } from '../../../src/services/sat/diot/index.js';
import { ValidationError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-909 (#1075) · THE WITHHELD PART OF A PAID BILL'S IVA, BY HAND
//
// `splitWithheld` takes the IVA withheld to the vendor out of what a month
// paid, by rate; `checkedRemittance` is the door of a person's statement.
// ============================================================

const split = (boxes: Partial<Record<'tasa16' | 'tasa8', [string, string]>>): Desglose => {
  const d = desgloseCero();
  for (const [k, [base, iva]] of Object.entries(boxes) as Array<['tasa16' | 'tasa8', [string, string]]>) d[k] = { base, iva };
  return d;
};
const ivas = (d: Desglose): string[] => [d.tasa16.iva, d.tasa8.iva];

describe('splitWithheld', () => {
  it('fees of 10,000.00 + 1,600.00 with 1,066.67 withheld: 533.33 paid to the vendor, and the base stays with the payment', () => {
    const r = splitWithheld({ ivaPagado: '1600.0000', ivaRetenido: '1066.6700' }, split({ tasa16: ['10000.0000', '1600.0000'] }));
    expect([r.paid.tasa16, r.withheld.tasa16]).toEqual([{ base: '10000.0000', iva: '533.3300' }, { base: '0.0000', iva: '1066.6700' }]);
  });

  it('two rates share the withheld IVA in the proportion of their IVA, and the two parts add up to the cent', () => {
    // 1,200.00 at 16 % and 400.00 at 8 %, half withheld: 600.00 and 200.00.
    const even = splitWithheld({ ivaPagado: '1600.0000', ivaRetenido: '800.0000' }, split({ tasa16: ['7500.0000', '1200.0000'], tasa8: ['5000.0000', '400.0000'] }));
    expect([ivas(even.paid), ivas(even.withheld)]).toEqual([['600.0000', '200.0000'], ['600.0000', '200.0000']]);
    // 100.00 and 0.01 with 33.33 withheld: 100 × 33.33 / 100.01 = 33.3267 and 0.01 × 33.33 / 100.01 = 0.0033.
    const odd = splitWithheld({ ivaPagado: '100.0100', ivaRetenido: '33.3300' }, split({ tasa16: ['625.0000', '100.0000'], tasa8: ['0.1250', '0.0100'] }));
    expect([ivas(odd.withheld), ivas(odd.paid)]).toEqual([['33.3267', '0.0033'], ['66.6733', '0.0067']]);
    expect([ivaDelDesglose(odd.withheld), ivaDelDesglose(odd.paid)]).toEqual(['33.3300', '66.6800']);
  });

  it('never holds back more than the month counted, and nothing of an undo', () => {
    const whole = split({ tasa16: ['10000.0000', '600.0000'] });
    expect(ivas(splitWithheld({ ivaPagado: '600.0000', ivaRetenido: '1066.6700' }, whole).paid)).toEqual(['0.0000', '0.0000']);
    const legacy = split({ tasa16: ['10000.0000', '0.0000'] });
    expect(splitWithheld({ ivaPagado: '0.0000', ivaRetenido: '1066.6700' }, legacy).paid).toBe(legacy);
    const undo = split({ tasa16: ['-10000.0000', '-1600.0000'] });
    const r = splitWithheld({ ivaPagado: '-1600.0000', ivaRetenido: '-1066.6700' }, undo);
    expect([r.paid, ivaDelDesglose(r.withheld)]).toEqual([undo, '0.0000']);
  });
});

// MNE-001-1307 · 1,066.67 credited early: only an amended return that raises the result by it, and by nothing else, says it was taken out.
describe('earlyCreditTakenOut', () => {
  const out = (results: string[], early: string | string[] = '1066.6700', withinOneUnit = false): boolean =>
    earlyCreditTakenOut(results.map((result, i) => ({ acknowledgementNumber: `N${i}`, result, withinOneUnit })), [early].flat().map((e) => new Decimal(e)));

  it('says so when one amendment raises the result by that IVA, in cents or in the whole units either side of it, from a balance in favour too', () => {
    for (const results of [['3000.00', '4066.67'], ['3000.00', '4066.00'], ['3000.00', '4067.00'], ['-500.00', '567.00'], ['0.00', '300.00', '1367.00', '1500.00']]) {
      expect(out(results), results.join(' > ')).toBe(true);
    }
  });

  it('does not for no return, the original alone, any other amendment, or one that puts the IVA back', () => {
    for (const results of [[], ['3000.00'], ['3000.00', '3000.00'], ['3000.00', '3300.00'], ['3000.00', '4068.00'], ['3000.00', '9000.00'],
      ['3000.00', '1933.00'], ['3000.00', '4067.00', '3000.00']]) {
      expect(out(results), results.join(' > ')).toBe(false);
    }
  });

  it('MNE-001-1307 · the return in force decides: back to a result that may carry it, or an amendment that only undid another, holds it', () => {
    const cases: Array<[string, boolean]> = [
      ['3000 4067 4200 3000', false], ['3000 4067 4200', true], ['3000 4067 4067', true], ['3000 4067 3900', false], ['3000 4067 3000 4200', false],
      ['3000 4067 3000 4067', true], ['3000 4067 4200 3000 4067', true], ['3000 4067 4200 4067', true],
      ['3000 1933 3000', false], ['3000 5000 3933 5000', false], ['3000 4200 4067', false], ['3000 2500 3000 4067', true],
      ['3000 4067 5200 4133', false], ['3000 4067 5200 4600 4133', false], ['3000 4067 3500 3000', false],
      ['-500 567 700 -500', false], ['-2000 -933 -2000', false], ['-2000 -933', true],
      ['3001 4066', false], ['3001 4068', true], ['3001 4069', false],
    ];
    expect(cases.map(([chain]) => [chain, out(chain.split(' '))])).toEqual(cases);
  });

  it('an IVA of whole units moves a return by that figure and by no other', () => {
    expect(['999', '1000', '1001'].map((rise) => out(['0', rise], '1000.0000'))).toEqual([false, true, false]);
  });

  it('under one unit no return can say it: an amendment of 1.00 is not a credit of 0.53', () => {
    expect(out(['100.00', '101.00'], '0.5300')).toBe(false);
  });

  it('each rate is a line rounded apart: 100.50 at 16 % and 100.50 at 8 % move a return by 200, 201 or 202, and one line of 201.00 only by 201', () => {
    const rises = ['3199', '3200', '3201', '3202', '3203'];
    expect(rises.map((r) => out(['3000', r], ['100.5000', '100.5000']))).toEqual([false, true, true, true, false]);
    expect(rises.map((r) => out(['3000', r], '201.0000'))).toEqual([false, false, true, false, false]);
    expect(out(['3000', '3001'], ['0.6000', '0.6000']), 'no line of it reaches a unit').toBe(false);
  });

  it('what rounding alone can move is neither the IVA taken out nor hides that it was put back: up to 4 units between two returns, and 5 with earlier balances in cents', () => {
    // 3,201 to 3,202 is 1.07 taken out by one method, or nothing by two.
    expect([out(['3200', '3201'], '1.0700'), out(['3201', '3202'], '1.0700'), out(['3201', '3202'], '1.0700', true)]).toEqual([false, false, false]);
    expect(['4.9900', '5.0000', '5.9900', '6.0000'].map((early) => [false, true].map((cents) => out(['3000', `${3000 + Number.parseInt(early, 10)}`], early, cents))))
      .toEqual([[false, false], [true, false], [true, false], [true, true]]);
    expect([out(['3000', '4067'], '1066.6700'), out(['3000', '4067'], '1066.6700', true)]).toEqual([true, true]);
    // Taken out, amended up for another reason, and put back with a result that reads some units high.
    expect(['5233', '5235', '5238', '5239', '5240'].map((back) => [false, true].map((cents) => out(['3000', '4067', '6300', back], '1066.6700', cents))))
      .toEqual([[false, false], [false, false], [false, false], [true, false], [true, true]]);
  });

  it('returns built line by line under both roundings, with balances of any cents: never released while the return carries the IVA, whatever it credited, and always once it was taken out', async () => {
    let seed = 1886;
    const upTo = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    /** CFF art. 20 in whole cents, apart from the program's own. */
    const units = (cents: number): number => Math.floor(cents / 100) + (cents % 100 > 50 ? 1 : 0);
    const money = (cents: number): string => (cents / 100).toFixed(2);
    /** One return: what it paid after crediting `credited`, by the answer to the rounding of the return. */
    const filed = (other: number, creditable: number, credited: number, byLine: boolean): { payable: string; inFavor: string; credited: string } => ({
      payable: byLine ? `${units(other) - units(creditable) - units(credited)}` : `${units(other - creditable - credited)}`, inFavor: '0', credited: money(credited),
    });
    const read = async (rows: Array<ReturnType<typeof filed>>, early: number): Promise<boolean> => {
      const client = { query: async () => ({ rows: rows.map((r, i) => ({ acknowledgementNumber: `N${i}`, ...r })) }) } as unknown as pg.PoolClient;
      return earlyCreditTakenOut(await filedResultsOf({ tenantId: 't', entityId: 'e' } as never, 'iva_monthly', '2026-07', client), [new Decimal(early).dividedBy(100)]);
    };
    for (let i = 0; i < 2_000; i++) {
      const byLine = i % 2 === 0;
      const early = [107, 150, 199, 200, 250, 106_667, 20_100, 500, 777][upTo(9)];
      const [other, own] = [900_000 + upTo(200_000), upTo(200_000)];
      const balance = (): number => [0, upTo(50_000), upTo(500) * 100][upTo(3)];
      const carrying = Array.from({ length: 1 + upTo(3) }, () => filed(other, own + early, balance(), byLine));
      const without = filed(other, own, balance(), byLine);
      const said = JSON.stringify({ byLine, early, carrying, without });
      expect(await read(carrying, early), said).toBe(false);
      expect(await read([...carrying, without, filed(other, own + early, balance(), byLine)], early), `put back, ${said}`).toBe(false);
      // By line, the figures are the return's own: whole balances leave no doubt, and it is released.
      const whole = [...carrying, without].every((r) => Number.isInteger(Number(r.credited)));
      // Under five units it is what the rounding of nine lines may move, and a person says it.
      if (byLine && whole) expect(await read([...carrying, without], early), `taken out, ${said}`).toBe(early >= 500);
    }
  }, 60_000);

  /**
   * THE ORACLE KNOWS WHAT EACH RETURN CARRIED AND BY WHICH METHOD IT WAS ROUNDED; the program reads only the results.
   * A return is its lines in cents, and the early IVA is part of one of them.
   */
  describe('returns of one month rounded by different methods', () => {
    type Method = 'line' | 'payment';
    const METHODS: readonly Method[] = ['line', 'payment'];
    /** CFF art. 20 in whole cents, apart from the program's own. */
    const units = (cents: number): number => (cents < 0 ? -1 : 1) * (Math.floor(Math.abs(cents) / 100) + (Math.abs(cents) % 100 > 50 ? 1 : 0));
    const add = (list: readonly number[]): number => list.reduce((s, x) => s + x, 0);
    /** `lines` are signed; the earlier balance is a line too, and the record adds it back rounded once. */
    const result = (lines: readonly number[], method: Method, balance = 0): number =>
      (method === 'line' ? add(lines.map(units)) - units(balance) : units(add(lines) - balance)) + units(balance);
    const says = (results: readonly number[], early: number, cents = false): boolean => out(results.map(String), new Decimal(early).dividedBy(100).toFixed(4), cents);

    it('the two returns of the review, 3,200 and 3,201 with the same 3,202.30 and 1.60, say nothing in either order, nor does the one without the 1.07 beside them', () => {
      const [carried, without] = [[320_230, -160], [320_230, -53]];
      expect(METHODS.map((m) => [result(carried, m), result(without, m)])).toEqual([[3200, 3201], [3201, 3202]]);
      for (const a of METHODS) for (const b of METHODS) for (const last of [carried, without]) expect(says([result(carried, a), result(last, b)], 107)).toBe(false);
    });

    it('charged, creditable and early IVA of any cents, in chains of two and three with every method each: never released while the return carries it, and released once taken out when the change is that IVA and the rounding cannot explain it', () => {
      const seen = { released: 0, asked: 0, carried: 0 };
      for (const charged of [320_230, 320_250, 320_251, 320_299, 320_200]) {
        for (const other of [0, 1, 49, 50, 51, 99]) {
          for (const early of [53, 107, 150, 250, 499, 500, 550, 777, 5_051, 106_667]) {
            for (const methods of [...METHODS.flatMap((a) => METHODS.map((b) => [a, b])), ...METHODS.flatMap((a) => METHODS.flatMap((b) => METHODS.map((c) => [a, b, c])))]) {
              for (let took = 1; took <= methods.length; took++) {
                // Taken out by return `took`; by none when it is past the last.
                const chain = methods.map((m, i) => result([charged, -(other + (i >= took ? 0 : early))], m));
                const released = says(chain, early);
                const said = JSON.stringify({ charged, other, early, methods, took, chain });
                if (took === methods.length) {
                  expect(released, said).toBe(false);
                  seen.carried++;
                  continue;
                }
                const rise = chain[took] - chain[took - 1];
                // And no return since is so low, or fell by so much, that rounded another way it may carry it again.
                const highest = Math.max(...chain.slice(0, took));
                const certain = early >= 500 && rise >= Math.floor(early / 100) && rise <= Math.ceil(early / 100)
                  && chain.slice(took).every((r) => r - highest >= Math.floor(early / 100) && chain[took] - r < Math.floor(early / 100) - 4);
                expect(released, said).toBe(certain);
                seen[released ? 'released' : 'asked']++;
              }
            }
          }
        }
      }
      for (const n of Object.values(seen)) expect(n).toBeGreaterThan(500);
    });

    it('up to nine lines and balances of any cents, amended for other reasons in between: never released while the return in force carries it, put back too', () => {
      let seed = 3202;
      const upTo = (n: number): number => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return Math.floor((seed / 2147483648) * n);
      };
      let released = 0;
      for (let i = 0; i < 20_000; i++) {
        const early = [107, 250, 499, 500, 600, 777, 1_050, 5_051, 106_667][upTo(9)];
        const own = Array.from({ length: 1 + upTo(8) }, () => (upTo(2) === 0 ? 1 : -1) * upTo(500_000));
        const cents = upTo(2) === 0;
        /** The same lines, some of them amended by much more than the early IVA, which is another reason and not it. */
        const filed = (carries: boolean, other = 0): number =>
          result([...own.slice(0, -1), own[own.length - 1] - (carries ? early : 0), ...(own.length < 9 && other !== 0 ? [other] : [])], METHODS[upTo(2)],
            upTo(2) === 0 ? 0 : cents ? upTo(50_000) : upTo(500) * 100);
        const before = Array.from({ length: 1 + upTo(2) }, () => filed(true));
        const said = JSON.stringify({ early, own, cents, before });
        expect(says(before, early, cents), said).toBe(false);
        const without = filed(false);
        if (says([...before, without], early, cents)) released++;
        expect(says([...before, without, filed(true)], early, cents), `put back, ${said}`).toBe(false);
        const more = own.length < 9 ? 900_000 : 0;
        expect(says([...before, without, filed(false, more), filed(true, more)], early, cents), `amended up and put back, ${said}`).toBe(false);
      }
      expect(released).toBeGreaterThan(2_000);
    });
  });
});

describe('checkedRemittance', () => {
  const key = (run: () => unknown): string => {
    try { run(); } catch (e) { return e instanceof ValidationError ? e.messageKey?.key ?? '' : String(e); }
    return 'accepted';
  };
  const MARCH = { year: 2026, month: 3 };
  const A = { acknowledgement: 'A' };

  it('takes the month before the paper\'s, trimmed and as typed; December for January\'s paper; repeated, it is one statement', () => {
    expect(checkedRemittance([{ period: ' 2026-02 ', acknowledgement: ' acuse 1/x ' }], MARCH))
      .toEqual({ period: '2026-02', acknowledgement: 'acuse 1/x' });
    expect(checkedRemittance([{ period: '2026-12', ...A }], { year: 2027, month: 1 })).toEqual({ period: '2026-12', ...A });
    expect(checkedRemittance([{ period: '2026-02', ...A }, { period: '2026-02', ...A }], MARCH)).toEqual({ period: '2026-02', ...A });
    expect([checkedRemittance(undefined, MARCH), checkedRemittance([], MARCH)]).toEqual([null, null]);
  });

  it('refuses any other month, naming the paper it belongs on; a blank acuse; and two acuses', () => {
    const OTHER = 'filing.workpaper.withheld_vat.remittance_other_month';
    for (const period of ['2026-01', '2026-03', '2026-04', '2025-02']) {
      expect(key(() => checkedRemittance([{ period, ...A }], MARCH)), period).toBe(OTHER);
    }
    try {
      checkedRemittance([{ period: '2025-12', ...A }], MARCH);
    } catch (e) {
      expect((e as ValidationError).messageKey?.params).toEqual({ period: '2025-12', belongs: '2026-01', month: '2026-03', before: '2026-02' });
    }
    const INVALID = 'filing.workpaper.withheld_vat.remittance_invalid';
    expect(key(() => checkedRemittance([{ period: '2026-02', acknowledgement: '' }], MARCH))).toBe(INVALID);
    expect(key(() => checkedRemittance([{ period: '2026-13', ...A }], MARCH))).toBe(INVALID);
    expect(key(() => checkedRemittance([{ period: '2026-02', ...A }, { period: '2026-02', acknowledgement: 'B' }], MARCH))).toBe(INVALID);
  });
});
