import type pg from 'pg';
import Decimal from 'decimal.js';
import { desgloseCero, sumarDesgloses, type Casilla, type Desglose } from '../sat/diot/desglose.js';
import { rangoDelMes, type RangoDelMes } from '../sat/diot/hechos.js';
import { monthsFiledBefore } from './filed-returns.js';
import { RESTITUTION_RULE_SINCE, negated } from './issued-credit-notes.js';

// ============================================================
// THE CREDIT NOTES OF A MONTH, UP TO THE VALUE OF ITS TAXED ACTS (MNE-001-1309, #1782)
//
// RLIVA art. 24: the notes are deducted up to the value of the acts on which
// the tax is due, and what is left over goes in the monthly returns after it,
// until it runs out. So a month never charges a negative IVA for its notes, and
// what they exceed goes to the months after it, rate by rate: an act at 16 %
// is no room for a note at 8 %. The exempt box has no such ceiling, because
// the article speaks only of acts that pay the tax, 0 % included (LIVA art.
// 2o.-A). The finding quotes it.
//
// THE ORDER IS THIS PAPER'S: the article does not say which month's remainder
// goes first, so the oldest does, and the finding says it.
//
// NOTHING IS STORED. A remainder is computed from the facts each time: a note
// voided or a receipt undone in an earlier month moves it, and a stored figure
// would not. `remaindersBefore` reads back only as many months as can still
// matter, and none when no earlier note exists.
// ============================================================

/** What the notes of `month` left undeducted at one rate. */
export interface NoteRemainder {
  /** YYYY-MM: the month whose notes these were. */
  month: string;
  /** The key of the rate in the split, or the label of a rate off the form. */
  box: string;
  base: string;
  iva: string;
}

/** A month's acts, and its notes as the paper writes them: negative, or positive when an undo gives some back. */
export interface MonthOfNotes {
  month: string;
  acts: Desglose;
  notes: Desglose;
}

const TAXED = ['tasa16', 'tasa8', 'tasa0'] as const;
const q4 = (d: Decimal): string => d.toFixed(4);
const NOTHING: Casilla = { base: '0', iva: '0' };
const boxOf = (d: Desglose, box: string): Casilla =>
  (TAXED as readonly string[]).includes(box) ? d[box as (typeof TAXED)[number]] : d.otras.find((o) => o.etiqueta === box) ?? NOTHING;
const boxesOf = (d: Desglose): string[] => [...TAXED, ...d.otras.map((o) => o.etiqueta)];

/** A remainder, or its opposite, as a split. */
export function splitOf(r: Pick<NoteRemainder, 'box' | 'base' | 'iva'>): Desglose {
  const amounts = { base: r.base, iva: r.iva };
  return (TAXED as readonly string[]).includes(r.box)
    ? { ...desgloseCero(), [r.box]: amounts }
    : { ...desgloseCero(), otras: [{ etiqueta: r.box, ...amounts }] };
}

/** What is left for the months after `m`: the remainders `carried` into it, the oldest first, and then its own notes, less its acts. */
export function remaindersAfter(m: MonthOfNotes, carried: readonly NoteRemainder[]): NoteRemainder[] {
  const left: NoteRemainder[] = [];
  for (const box of new Set([...boxesOf(m.notes), ...carried.map((c) => c.box)])) {
    const acts = boxOf(m.acts, box);
    const own = boxOf(m.notes, box);
    // Notes given back by an undo are acts again: room for what was carried.
    const back = Decimal.max(own.base, 0);
    let room = Decimal.max(acts.base, 0).plus(back);
    let roomIva = Decimal.max(acts.iva, 0).plus(back.isZero() ? 0 : own.iva);
    const queue = carried.filter((c) => c.box === box);
    if (new Decimal(own.base).isNegative()) {
      queue.push({ month: m.month, box, base: q4(new Decimal(own.base).negated()), iva: q4(new Decimal(own.iva).negated()) });
    }
    for (const r of queue) {
      const base = new Decimal(r.base);
      if (base.lessThanOrEqualTo(room)) {
        room = room.minus(base);
        roomIva = roomIva.minus(r.iva);
        continue;
      }
      // It takes the last of the acts, and with them the last of their IVA: what is charged ends at 0.00.
      const iva = Decimal.min(r.iva, Decimal.max(roomIva, 0));
      left.push({ ...r, base: q4(base.minus(room)), iva: q4(new Decimal(r.iva).minus(iva)) });
      room = new Decimal(0);
      roomIva = new Decimal(0);
    }
  }
  return left;
}

const through = (months: readonly MonthOfNotes[], start: readonly NoteRemainder[]): NoteRemainder[] =>
  months.reduce<NoteRemainder[]>((carried, m) => remaindersAfter(m, carried), [...start]);

/** Every remainder of `a` and `b`, one per month and rate, as `a − b`: what a month left over, less what it took of earlier ones. */
export function difference(a: readonly NoteRemainder[], b: readonly NoteRemainder[]): NoteRemainder[] {
  const out = new Map<string, NoteRemainder>();
  for (const [sign, list] of [[1, a], [-1, b]] as const) {
    for (const r of list) {
      const key = `${r.month} ${r.box}`;
      const was = out.get(key) ?? { ...r, base: '0', iva: '0' };
      out.set(key, { ...r, base: q4(new Decimal(was.base).plus(new Decimal(r.base).times(sign))), iva: q4(new Decimal(was.iva).plus(new Decimal(r.iva).times(sign))) });
    }
  }
  return [...out.values()].filter((r) => !new Decimal(r.base).isZero() || !new Decimal(r.iva).isZero());
}

/** The months, oldest first, whose remainders a reading needs: one month's facts, and what every note until a day subtracts. */
export interface NotesHistory {
  monthOf: (range: RangoDelMes) => Promise<Omit<MonthOfNotes, 'month'>>;
  notesUntil: (day: string) => Promise<Desglose>;
}

/**
 * The remainders carried into the day `from`, a first of month.
 *
 * It walks back from the month before, and stops as soon as the older months
 * cannot matter: all the notes before a month, taken as if none had been
 * deducted, bound what it could receive, and once that bound and a start from
 * zero leave the same, zero is the answer for it. So an entity whose last
 * month took every note it ever had reads one month, and one with no earlier
 * note reads none. A month filed under the rule before leaves nothing: its
 * return subtracted its notes whole (`RESTITUTION_RULE_SINCE`).
 */
export async function remaindersBefore(
  client: pg.PoolClient, entityId: string, from: string, history: NotesHistory
): Promise<NoteRemainder[]> {
  const { rows } = await client.query<{ first: string | null; until: string }>(
    `SELECT to_char(MIN(je.entry_date), 'YYYY-MM') AS first, ($2::date - 1)::text AS until
       FROM credit_notes cn JOIN journal_entries je ON je.id = cn.journal_entry_id AND je.entity_id = $1 AND je.status = 'posted'
      WHERE cn.entity_id = $1 AND cn.status NOT IN ('draft', 'void') AND je.entry_date < $2::date`,
    [entityId, from]
  );
  const first = rows[0]?.first;
  if (!first) return [];
  const { until } = rows[0];
  const filed = await monthsFiledBefore(client, entityId, 'iva_monthly', RESTITUTION_RULE_SINCE);
  const months: MonthOfNotes[] = [];
  let older = await history.notesUntil(until);
  for (let at = until.slice(0, 7); at >= first && !filed.has(at); at = previous(at)) {
    const [year, month] = at.split('-').map(Number);
    const facts = await history.monthOf(rangoDelMes(year, month));
    months.unshift({ month: at, ...facts });
    older = sumarDesgloses(older, negated(facts.notes));
    const bound = boxesOf(older).map((box) => ({ month: '', box, ...boxOf(negated(older), box) }))
      .filter((r) => new Decimal(r.base).greaterThan(0));
    if (total(through(months, bound)).minus(total(through(months, []))).lessThanOrEqualTo('0.01')) break;
  }
  return through(months, []);
}

const total = (list: readonly NoteRemainder[]): Decimal => list.reduce((s, r) => s.plus(r.base), new Decimal(0));
const previous = (month: string): string => {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
};
