import Decimal from 'decimal.js';
import type pg from 'pg';
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));

import { applicationsCreditedAtOnce, parkWithheldVat, type PostedApplication } from '../../../src/services/accounting/withheld-vat-parking.js';

// ============================================================
// MNE-001-1307 · WHICH PAYMENTS OF A BILL CREDITED THE WITHHELD IVA AT ONCE
//
// The bill is the fees of the issue: 9,533.33 paid to the vendor, 1,600.00 of IVA and 1,066.67 of it withheld. The
// histories are posted by the program's own rule (`parkWithheldVat`, over a double of its two readings) or, under the
// retired answer, with a zero. The oracle knows which; the reader sees only the rows.
// ============================================================

const BILL = { tax: '1600.00', withheld: '1066.67', foreign: false };
const PAID = new Decimal('9533.33');

interface Known extends PostedApplication { amount: string; retired: boolean }
type Act = { pay: string; retired?: boolean } | { undo: number };

/** The rows the acts leave, in the order they were posted. */
async function posted(acts: readonly Act[]): Promise<Known[]> {
  const rows: Known[] = [];
  const total = (of: Known[], key: 'released' | 'parked' | 'amount'): Decimal => of.reduce((s, r) => s.plus(r[key]), new Decimal(0));
  for (const [i, act] of acts.entries()) {
    const now = String(i).padStart(3, '0');
    if ('undo' in act) {
      rows[act.undo].undoneAt = now;
      continue;
    }
    const live = rows.filter((r) => r.undoneAt === null);
    const upTo = total(live, 'amount').plus(act.pay).times(BILL.tax).dividedBy(PAID).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const released = Decimal.max(0, upTo.minus(total(live, 'released'))).toFixed(4);
    let parked = '0.0000';
    if (act.retired !== true) {
      const bill = { id: 'b', tax: BILL.tax, withheld: BILL.withheld };
      const client = {
        query: async (sql: string) => ({ rows: /JOIN payment_applications/.test(sql) ? rows.map((r) => ({ ...r, billId: 'b' })) : /FROM bills/.test(sql) ? [bill] : [{ role: 'iva_retenido_por_acreditar', account_id: 'p' }, { role: 'iva_acreditable', account_id: 'c' }] }),
      } as unknown as pg.PoolClient;
      parked = (await parkWithheldVat(client, 'e', [{ billId: 'b', billNumber: 'B', amount: released }], false)).byBill.get('b')!;
    }
    rows.push({ id: `${rows.length}`, postedAt: now, undoneAt: null, released, parked, amount: act.pay, retired: act.retired === true });
  }
  return rows;
}
const said = (rows: readonly PostedApplication[]): number[] => [...applicationsCreditedAtOnce(BILL, rows)].map(Number).sort((a, b) => a - b);
const early = (pay: string): Act => ({ pay, retired: true });
const today = (pay: string): Act => ({ pay });

describe('applicationsCreditedAtOnce', () => {
  it('0.06 and 0.06 under the retired answer and the rest today: the two of July, whichever of the three is undone later', async () => {
    const acts = [early('0.06'), early('0.06'), today('9533.21')];
    expect((await posted(acts)).map((r) => r.parked)).toEqual(['0.0000', '0.0000', '1066.6600']);
    for (const undone of [[], [2], [0], [1], [0, 1], [0, 2], [1, 2], [0, 1, 2]]) {
      expect(said(await posted([...acts, ...undone.map((undo) => ({ undo }))])), `undone: ${undone.join(', ')}`).toEqual([0, 1]);
    }
  });

  it('the same three all of today: none, whichever is undone, and paid again or not', async () => {
    const acts = [today('0.06'), today('0.06'), today('9533.21')];
    expect((await posted(acts)).map((r) => r.parked)).toEqual(['0.0100', '0.0000', '1066.6600']);
    for (const undone of [[], [2], [0], [1], [0, 1], [0, 2], [1, 2], [0, 1, 2]]) {
      const undo = undone.map((i) => ({ undo: i }));
      expect(said(await posted([...acts, ...undo])), `undone: ${undone.join(', ')}`).toEqual([]);
      expect(said(await posted([...acts, ...undo, ...undone.map((i) => acts[i])])), `paid again: ${undone.join(', ')}`).toEqual([]);
    }
  });

  it('a payment undone and made again parks what it parked before, after two or twelve of 0.06 under the retired answer or of today', async () => {
    // 1,066.67 less the 0.0133 and the 0.0800 that the small ones withheld, to the cent.
    for (const [small, count, rest, parks] of [[early, 2, '9533.21', '1066.6600'], [early, 12, '9532.61', '1066.5900'], [today, 2, '9533.21', '1066.6600'], [today, 12, '9532.61', '1066.5900']] as const) {
      const first = Array.from({ length: count }, () => small('0.06'));
      const rows = await posted([...first, today(rest), { undo: count }, today(rest), { undo: count + 1 }, today(rest)]);
      expect(rows.slice(count).map((r) => r.parked), `${count} ${small === early ? 'early' : 'of today'}`).toEqual([parks, parks, parks]);
    }
    // One of the small ones undone and made again, of today: the cent it had parked and no more.
    expect((await posted([today('0.06'), today('0.06'), { undo: 0 }, today('0.06')])).map((r) => r.parked)).toEqual(['0.0100', '0.0000', '0.0100']);
  });

  it('a zero that rounding explains goes with the payment beside it: held next to an early one, of today between two of today', async () => {
    const half = '4766.67';
    expect(said(await posted([early(half), today('0.06')])), 'after an early one it cannot be told').toEqual([0, 1]);
    expect(said(await posted([early('0.06'), early('0.06')])), 'the second parked what today parks').toEqual([0, 1]);
    expect(said(await posted([early(half), today('100.00'), today('0.03'), today('0.03')])), 'after one of today, it is of today').toEqual([0]);
    expect(said(await posted([today('0.06'), today('0.06'), early(half)])), 'before an early one it cannot be told').toEqual([1, 2]);
  });

  it('a cheque released when the bank cashed it, after another payment, is read in that order', () => {
    const row = (id: string, postedAt: string, parked: string): PostedApplication => ({ id, postedAt, undoneAt: null, released: '0.0100', parked });
    expect([said([row('0', '3', '0.0000'), row('1', '2', '0.0100')]), said([row('0', '1', '0.0000'), row('1', '2', '0.0100')])]).toEqual([[], [0]]);
  });

  it('in another currency only one that left a whole cent says it, and a zero beside it goes with it', () => {
    const row = (id: string, released: string, parked: string): PostedApplication => ({ id, postedAt: id, undoneAt: null, released, parked });
    const of = (list: PostedApplication[]): string[] => [...applicationsCreditedAtOnce({ ...BILL, foreign: true }, list)];
    expect([of([row('0', '0.0100', '0.0000')]), of([row('0', '0.0200', '0.0000'), row('1', '0.0100', '0.0000'), row('2', '10.0000', '6.6700')])]).toEqual([[], ['0', '1']]);
  });

  it('histories of any amounts, answers and undoes: none of a bill paid today is ever counted; no later undo changes what the others say; one of the retired answer is missed only when, posted today, it leaves the same row', async () => {
    let seed = 4933;
    const upTo = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const seen = { today: 0, early: 0, undoneLater: 0, cannotBeTold: 0 };
    for (let i = 0; i < 4_000; i++) {
      const count = 2 + upTo(5);
      const [from, to] = [upTo(count + 1), upTo(count + 1)].sort((a, b) => a - b);
      const acts: Act[] = [];
      const paid: Array<{ cents: number; undone: boolean }> = [];
      for (let k = 0; k < count; k++) {
        const left = 953_333 - paid.reduce((s, p) => s + (p.undone ? 0 : p.cents), 0);
        const cents = Math.min(left, k === count - 1 && upTo(2) === 0 ? left : [1, 2, 3, 6, 6, 6, 9, 12, 10_000, 200_000][upTo(10)]);
        if (cents === 0) break;
        acts.push({ pay: (cents / 100).toFixed(2), retired: i % 3 !== 0 && k >= from && k < to });
        paid.push({ cents, undone: false });
        const undo = upTo(paid.length);
        if (i % 2 === 0 && upTo(3) === 0 && !paid[undo].undone) {
          acts.push({ undo });
          paid[undo].undone = true;
        }
      }
      const rows = await posted(acts);
      const text = JSON.stringify({ acts, rows: rows.map((r) => `${r.released}/${r.parked}`) });
      const counted = said(rows);
      for (const k of rows.keys()) {
        if (rows[k].undoneAt !== null) continue;
        expect(said(await posted([...acts, { undo: k }])), `${k} undone at the end, ${text}`).toEqual(counted);
        seen.undoneLater++;
      }
      if (rows.every((r) => !r.retired)) {
        expect(counted, text).toEqual([]);
        seen.today++;
        continue;
      }
      expect(counted.filter((k) => Number(rows[k].parked) > 0), text).toEqual([]);
      for (const [k, r] of rows.entries()) {
        if (!r.retired || counted.includes(k)) continue;
        let payment = -1;
        const now = await posted(acts.map((a) => ('pay' in a && ++payment === k ? { pay: a.pay } : a)));
        expect(now[k].parked, `${k}, ${text}`).toBe(r.parked);
        seen.cannotBeTold++;
      }
      seen.early++;
    }
    for (const n of Object.values(seen)) expect(n).toBeGreaterThan(200);
  }, 60_000);
});
