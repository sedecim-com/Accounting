import { describe, it, expect, vi } from 'vitest';
import { desgloseCero, type Desglose } from '../../../src/services/sat/diot/desglose.js';
import type { RangoDelMes } from '../../../src/services/sat/diot/hechos.js';
import {
  difference, remaindersAfter, remaindersBefore, splitOf, type MonthOfNotes, type NoteRemainder,
} from '../../../src/services/fiscal/credit-note-ceiling.js';

// ============================================================
// MNE-001-1309 (#1782) · THE NOTES OF A MONTH GO UP TO ITS TAXED ACTS, AND THE REST TO THE MONTHS AFTER
//
// RLIVA art. 24: «hasta por el valor de las actividades por las que se deba
// pagar el Impuesto. En el caso de resultar remanentes se deducirán en las
// siguientes declaraciones de pagos mensuales hasta agotarlos». Hand figures.
// ============================================================

const at = (base: number, iva: number) => ({ base: base.toFixed(4), iva: iva.toFixed(4) });
const split = (d: Partial<Desglose>): Desglose => ({ ...desgloseCero(), ...d });
const month = (m: string, acts: Partial<Desglose>, notes: Partial<Desglose>): MonthOfNotes => ({ month: m, acts: split(acts), notes: split(notes) });
const left = (m: string, base: number, iva: number, box = 'tasa16'): NoteRemainder => ({ month: m, box, ...at(base, iva) });

describe('remaindersAfter', () => {
  it('July: 10,000.00 of acts take 10,000.00 of 15,000.00 of notes, and 5,000.00 / 800.00 are left; August takes them', () => {
    const july = remaindersAfter(month('2026-07', { tasa16: at(10000, 1600) }, { tasa16: at(-15000, -2400) }), []);
    expect(july).toEqual([left('2026-07', 5000, 800)]);
    expect(remaindersAfter(month('2026-08', { tasa16: at(20000, 3200) }, {}), july)).toEqual([]);
  });

  it('each rate by itself: room at 16 % is none for a note at 8 %, at 0 % or at a rate off the form', () => {
    const others = splitOf({ box: '11 %', ...at(-100, -11) }).otras;
    expect(remaindersAfter(
      month('2026-07', { tasa16: at(10000, 1600), tasa8: at(300, 24) }, { tasa16: at(-500, -80), tasa8: at(-1000, -80), tasa0: at(-50, 0), otras: others }), []
    )).toEqual([left('2026-07', 700, 56, 'tasa8'), left('2026-07', 50, 0, 'tasa0'), left('2026-07', 100, 11, '11 %')]);
  });

  it('the oldest month goes first, before the month\'s own notes', () => {
    const carried = [left('2026-05', 300, 48), left('2026-06', 400, 64)];
    expect(remaindersAfter(month('2026-07', { tasa16: at(500, 80) }, { tasa16: at(-200, -32) }), carried))
      .toEqual([left('2026-06', 200, 32), left('2026-07', 200, 32)]);
  });

  it('a month with no act takes nothing; notes an undo gives back are room for what was carried', () => {
    const carried = [left('2026-05', 300, 48)];
    expect(remaindersAfter(month('2026-06', {}, {}), carried)).toEqual(carried);
    expect(remaindersAfter(month('2026-06', {}, { tasa16: at(100, 16) }), carried)).toEqual([left('2026-05', 200, 32)]);
  });

  it('the acts end charged at 0.00 to the cent, whatever the cents of the notes\' own IVA', () => {
    const [r] = remaindersAfter(month('2026-07', { tasa16: at(33.33, 5.33) }, { tasa16: at(-100, -16.01) }), []);
    expect(r).toEqual(left('2026-07', 66.67, 10.68)); // 16.01 − 5.33
  });
});

describe('difference', () => {
  it('what a month left over is added and what it took of an earlier one is subtracted', () => {
    expect(difference([left('2026-07', 5000, 800)], [])).toEqual([left('2026-07', 5000, 800)]);
    expect(difference([left('2026-06', 100, 16)], [left('2026-06', 400, 64)])).toEqual([left('2026-06', -300, -48)]);
    expect(difference([left('2026-06', 100, 16)], [left('2026-06', 100, 16)])).toEqual([]);
  });
});

describe('remaindersBefore', () => {
  /** A ledger of months by hand; months not listed have neither acts nor notes. */
  const book = (first: string | null, months: Record<string, [acts: number, notes: number]>, filed: string[] = []) => {
    const client = {
      query: vi.fn(async (sql: string) => ({
        rows: /FROM filed_tax_returns/.test(sql) ? filed.map((m) => ({ month: m, filed_on: '2026-08-17' })) : [{ first, until: '2026-07-31' }],
      })),
    };
    const monthOf = vi.fn(async (range: RangoDelMes) => {
      const [acts, notes] = months[range.desde.slice(0, 7)] ?? [0, 0];
      return { acts: split({ tasa16: at(acts, acts * 0.16) }), notes: split({ tasa16: at(-notes, -notes * 0.16) }) };
    });
    const all = Object.entries(months).reduce((s, [, [, notes]]) => s + notes, 0);
    const notesUntil = vi.fn(async () => split({ tasa16: at(-all, -all * 0.16) }));
    return { monthOf, notesUntil, read: () => remaindersBefore(client as never, 'e-1', '2026-08-01', { monthOf, notesUntil } as never) };
  };

  it('with no earlier note it reads no month at all', async () => {
    const b = book(null, {});
    expect(await b.read()).toEqual([]);
    expect(b.monthOf).not.toHaveBeenCalled();
    expect(b.notesUntil).not.toHaveBeenCalled();
  });

  it('one month whose acts take every note there ever was is read alone', async () => {
    const b = book('2024-01', { '2024-01': [1000, 200], '2026-07': [10000, 300] });
    expect(await b.read()).toEqual([]);
    expect(b.monthOf).toHaveBeenCalledTimes(1);
  });

  it('a remainder of May that June does not finish is carried with its month, and nothing older is read', async () => {
    const b = book('2026-01', { '2026-01': [900, 100], '2026-04': [9000, 0], '2026-05': [100, 1000], '2026-06': [300, 0], '2026-07': [200, 50] });
    expect(await b.read()).toEqual([left('2026-05', 400, 64), left('2026-07', 50, 8)]);
    expect(b.monthOf.mock.calls.map(([r]) => r.desde.slice(0, 7))).toEqual(['2026-07', '2026-06', '2026-05', '2026-04']);
  });

  it('a month filed under the rule before took its notes whole: it leaves nothing, and nothing before it is read', async () => {
    const b = book('2026-05', { '2026-05': [0, 1000], '2026-06': [0, 700], '2026-07': [100, 300] }, ['2026-06']);
    expect(await b.read()).toEqual([left('2026-07', 200, 32)]);
    expect(b.monthOf).toHaveBeenCalledTimes(1);
  });
});
