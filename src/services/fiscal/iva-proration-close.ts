import Decimal from 'decimal.js';
import type pg from 'pg';
import { query, withTransaction } from '../../database/connection.js';
import { AccountingError, ConflictError } from '../../utils/errors.js';
import { createDraft, type DraftPayload } from '../../ai/draft-service.js';
import { ivaDelDesglose, releasesAhead } from '../sat/diot/index.js';
import { inReadOnlySnapshot } from './filing-workpaper.js';
import { buildIvaWorkpaper, settleIva, toCents, type IvaWorkpaper, type Proration } from './iva-workpaper.js';
import { byBill, destinationLinesOfBills, IVA_PRORATION_CLOSE_PRODUCER } from './credit-destination.js';
import { IVA_SETTLEMENT_PRODUCER } from './iva-settlement-link.js';
import { PARKED_WITHHELD_VAT_ROLE } from '../accounting/withheld-vat-parking.js';
import { queryEntryMovementsOnAccount } from '../reporting/report-service.js';

// ============================================================
// DECISION REVIEW #1516 · THE CLOSE DRAFT THAT TAKES THE NON-CREDITABLE VAT
// OUT OF 1130
//
// LIVA art. 5o. fr. V (the review's copy, decisions/laws/LIVA.txt lines
// 636-672): the VAT on what serves only acts that pay no VAT is not
// creditable (inc. b), and of what serves both only the proportion is
// (inc. c). A payment releases a bill's whole VAT to the creditable VAT
// account (1130) and the monthly IVA paper credits only its share
// (`prorate`), so the rest stays in 1130 as an asset nobody will recover. It
// is a cost of the expense that paid it.
//
// THE PLAN reads the month's paper and writes nothing. Of each bill the paper
// credits in the month, each line takes its share of the VAT (by line VAT) and
// its destination, its own or its account's: exempt_only takes out whole what
// the bill's payments RELEASED into 1130, mixed the VAT the paper prorated ×
// (1 − its proportion), taxed_only stays. Summed per account, at the cent: DR each expense account,
// CR the 1130 role account for the sum, dated the month's last day. Bank fees
// and received credit notes have no bill line to go to: their share is named
// (`notAllocated`) and stays in 1130. The monthly determination takes the
// credit out of 1130 at the cent, rounded once with a proportion and once per rate
// without one (`creditedAtTheCent`), so the accounts and that share add up to what
// it leaves; a cent of rounding goes where the whole debit of an account has a
// fraction, so an exempt-only account goes out whole (`shareToTheCent`).
//
// RELEASED, NOT PAID (MNE-001-1431): the paper accumulates each bill's VAT at four
// decimals and each payment releases it at the cent, so half of 2.01 is 1.0050
// there and 1.01 in 1130. What is out of 1130 is what got in. The 0.0050 is not a
// cost: it is the next payment's, which releases 1.00. It is taken as the balance
// that the bills paid in part have on the month's first and last day
// (`releasesAhead`), exact, and never as a share of the month; a half cent stays in 1130
// until it is there.
//
// WHAT NO EXPENSE CAN TAKE IS NOT LOST: the month's rounding can owe a cent that no
// expense has a fraction for, or have no draft to go in. It is carried to the next month
// until an expense has room for it. No expense takes a cent or more away from its own share,
// but the one a close in force left away from its figure (its destination changed, or another
// version rounded it), which gives back or takes what its bill left. The close's own lines say
// which one that is. What comes back is what 1130 would be short of, and never more than the
// closes in force took to that expense. A month closed as it would be today has no difference,
// however its cents were rounded: it gives no reason to give anything back.
//
// THE ENTRIES SAY WHAT IS IN 1130, NOT TODAY'S ANSWERS (`placeMonth`): the months are read
// again from the first payment, and where a month has a close or a determination in force
// (posted and not reversed), what those entries took counts, not what the month would give
// today. A month closed by an earlier version, or before a destination was changed, left
// another cent or none. When a month's own determination in force does not credit what its
// paper credits now, there is no telling what is left, and nothing is proposed.
//
// THE DRAFT is ONE per entity and month for `mnemosine review`, as the
// corrections of `split-meal-overcredit.ts`: the system never posts it and
// reopens nothing; the month's period must be open. Once posted, the paper's
// tie-out of 1130 names its entry (`prorationClosesOfRange`).
//
// ONE SNAPSHOT for the whole plan (`planIvaProrationClose`): each month's paper reads the
// destinations of the same bills again, and their payments. Read one after the other, February
// could count the cent that waits for a mixed bill and January, read later as exempt-only, say
// nothing of it, and more was taken than 1130 held. A change saved meanwhile is as one saved
// after the draft.
//
// NEVER TWICE: the draft is written with the entity's row locked, and asks again there whether
// the month has one (`refuseSecond`): awaiting review it refuses a second, and so does one
// posted and not reversed. The plan is read before the lock and not under it: a snapshot is as
// old as its transaction, so one that waited for the lock would not see the draft it waited for,
// and a second connection while this one is held can leave a full pool waiting for itself.
// ============================================================

export { IVA_PRORATION_CLOSE_PRODUCER };
export const ivaProrationCloseReference = (entityId: string, month: string): string => `iva-proration:${entityId}:${month}`;

/** A figure under half a cent is rounding, not VAT. */
const NOISE = new Decimal('0.005');

export interface IvaProrationCloseAccount {
  accountCode: string;
  /** VAT of lines used only for non-taxed acts: out whole. Four decimals. */
  exemptOnly: string;
  /** VAT of mixed lines × (1 − factor). Four decimals. */
  mixed: string;
  /** What the draft debits, at the cent. */
  amount: string;
}

export interface IvaProrationClosePlan {
  month: string;
  proration: Proration;
  /** The month's VAT paid as it reached 1130: its bills at the cent, and the fees and notes. Four decimals. */
  released: string;
  /** paid − creditable of the paper. Four decimals. */
  notCreditable: string;
  accounts: IvaProrationCloseAccount[];
  /** Of `notCreditable`, what no bill line carries (bank fees, received notes): it stays in 1130. Four decimals. */
  notAllocated: string;
  /** The other months whose entries in force part from their paper by more than rounding: nothing of it is taken. */
  unexplained: Array<{ month: string; apart: string }>;
  payload: DraftPayload;
  total: string;
}

const debitOf = (d: Decimal): { debit: number } | { credit: number } => (d.isNegative() ? { credit: d.abs().toNumber() } : { debit: d.toNumber() });

/** What one account owes, of its exempt-only and its mixed lines together, exact. `account` null: the fees and notes, which no expense takes. */
interface Share { account: string | null; exact: Decimal }

/**
 * `total` over the exact shares: each gets its own down to the cent, and the cents left go to the largest fractions, so a
 * share already whole is never touched (between equal fractions the larger share goes first, and the one of fees and notes
 * last: it stays in 1130). `total` is as exact as the balance that waits, and goes to the nearest cent; a half one stays
 * in 1130, so it is never taken before it is there.
 * NO SHARE IS A CENT OR MORE AWAY FROM ITS EXACT FIGURE: each is rounded down or up and nothing else, so none changes
 * its sign. `unplaced` are the cents that found no fraction, or that the whole ones took over them; `carried`, all that
 * `total` is apart from what was given, which the next month takes.
 */
function shareToTheCent(shares: readonly Share[], total: Decimal): { cents: Decimal[]; unplaced: number; carried: Decimal } {
  const parts = shares.map(({ account, exact }) => {
    // A weight is a quotient (one line of three): ten decimals drop its noise, not a share.
    const inCents = exact.times(100).toDecimalPlaces(8);
    return { account, exact, given: inCents.floor(), fraction: inCents.minus(inCents.floor()) };
  });
  const left = total.times(100).minus(Decimal.sum(0, ...parts.map((p) => p.given))).toDecimalPlaces(6);
  let unplaced = left.minus('0.5').ceil().toNumber();
  const order = parts.filter((p) => !p.fraction.isZero()).sort((a, b) => b.fraction.comparedTo(a.fraction)
    || Number(a.account === null) - Number(b.account === null)
    || b.exact.comparedTo(a.exact) || ((a.account ?? '') < (b.account ?? '') ? -1 : 1));
  for (const p of order) {
    if (unplaced <= 0) break;
    p.given = p.given.plus(1);
    unplaced -= 1;
  }
  const cents = parts.map((p) => p.given.dividedBy(100));
  return { cents, unplaced, carried: total.minus(Decimal.sum(0, ...cents)) };
}

/** What the month's determination credits to 1130: the lines of the paper that subtract, each at its own cent (one per rate without a proportion). */
const creditedAtTheCent = (paper: IvaWorkpaper): Decimal =>
  settleIva(paper.figures, paper.rounding.value).lines
    .filter((l) => l.sign === -1 && l.key.startsWith('creditable.'))
    .reduce((sum, l) => sum.plus(l.cents), new Decimal(0));

type Scope = { tenantId: string; entityId: string };

type Refusal = 'month_unreadable' | 'draft_pending' | 'already_posted' | 'nothing_to_move' | 'determination_differs' | 'period_not_open' | 'reason_required' | 'entity_unknown';
const refuse = (key: Refusal, params: Record<string, string | number> = {}): never => {
  throw new ConflictError({ key: `fiscal.iva_proration_close.${key}`, params });
};

/** What a line has of the rounding that its bill, paid in part, is ahead before the month and after it (`releasesAhead`). */
interface Ahead { bill: string; account: string; exemptOnly: boolean; before: Decimal; after: Decimal }

/** A month as its paper and today's answers say it, with no cent placed yet. */
export interface MonthRead {
  month: string;
  /** What reached 1130, and what the determination credits (`creditedAtTheCent`). */
  released: Decimal;
  credited: Decimal;
  shares: Share[];
  ahead: Ahead[];
  /** The bills and the expense accounts the month rounds. */
  roundings: number;
}

/** What the entries in force of a month took out of 1130; null for an entry that is not there. `toExpenses`: what the close debits each account, by code. */
export interface MonthTaken { close: Decimal | null; determination: Decimal | null; toExpenses: ReadonlyMap<string, Decimal> }

/** The rounding that waits in 1130 for the next payments, exact. An exempt-only line waits for nothing: what it released is out. */
const waiting = (ahead: readonly Ahead[], on: 'before' | 'after'): Decimal =>
  ahead.filter((a) => !a.exemptOnly).reduce((s, a) => s.plus(a[on]), new Decimal(0)).toDecimalPlaces(8);

/** A month closed otherwise than today's answers say: the bills that wait in it, and how far above its figure of today the close left each expense, exact. */
interface MonthOff { bills: ReadonlySet<string>; above: ReadonlyMap<string, Decimal> }

/** null for a month closed as it would be today, to the cent: its roundings are no difference, however many there are. */
function offOfMonth(of: MonthRead, today: readonly Decimal[], { toExpenses }: MonthTaken): MonthOff | null {
  const above = new Map(toExpenses);
  const took = (account: string): Decimal => toExpenses.get(account) ?? new Decimal(0);
  let same = [...toExpenses.keys()].every((account) => of.shares.some((x) => x.account === account));
  of.shares.forEach(({ account, exact }, i) => {
    if (account === null) return;
    above.set(account, took(account).minus(exact));
    same = same && took(account).equals(today[i]);
  });
  return same ? null : { bills: new Set(of.ahead.map((a) => a.bill)), above };
}

const sumOfExpenses = (shares: readonly Share[], cents: readonly Decimal[]): Decimal =>
  shares.reduce((s, { account }, i) => (account === null ? s : s.plus(cents[i])), new Decimal(0));

/**
 * What each share of `month` takes. `read` has every month from the first payment to the last close in force, in order.
 *
 * AS TODAY SAYS: each month gives its expenses what the determination leaves, less what it adds to the rounding that waits
 * and plus what the month before could not place. Bills whose payments released less than the paper has of them wait for
 * nothing: 1130 is not left below zero for them. AS THE ENTRIES SAY: where a month has entries in force, what they took
 * more or less than that is not in 1130, or still is, and `month` takes that much less or more; also for a later month
 * closed first, which counted on what this one would leave. Further apart than a month rounds it is no rounding but another
 * document, or another answer between its two entries: nothing of it is taken, and the month is named (`unexplained`).
 *
 * WHOSE THE DIFFERENCE IS: where a destination changed, a bill's line now for exempt acts only still has in 1130 what waited
 * for its next payment, and one that no longer is took it out already. When the fractions cannot take the difference, those
 * accounts do: the ones that a close in force left away from their figure in a month where those bills wait (`offOfMonth`),
 * first the ones a cent or more away, whose destination changed, and the furthest first; none more than its lines had waiting.
 * A GIVEN CENT comes back only if 1130 would end below zero, and from no expense more than the closes took to it: one that
 * they left below its figure can take less now, not give back. A cent taken is of what the entries left there. So an expense
 * that no close touched and that owes nothing gives nothing back, and what has no owner stays in 1130.
 */
export function placeMonth(
  read: readonly MonthRead[], taken: ReadonlyMap<string, MonthTaken>, month: string
): { cents: Decimal[]; unexplained: Array<{ month: string; apart: Decimal }> } {
  let carried = new Decimal(0);
  let own: { shares: Share[]; ahead: Ahead[]; total: Decimal; stays: Decimal } | null = null;
  const apart = { before: new Decimal(0), after: new Decimal(0) };
  const off = { before: [] as MonthOff[], after: [] as MonthOff[] };
  /** What the closes in force took to each expense, of every other month. */
  const charged = new Map<string, Decimal>();
  const unexplained: Array<{ month: string; apart: Decimal }> = [];
  for (const of of read) {
    const next = waiting(of.ahead, 'after');
    const stays = Decimal.max(0, next);
    const total = toCents(of.released).minus(of.credited).plus(waiting(of.ahead, 'before')).minus(stays).plus(carried);
    const today = shareToTheCent(of.shares, total);
    carried = today.carried.plus(stays).minus(next);
    if (of.month === month) {
      own = { shares: of.shares, ahead: of.ahead, total, stays };
      continue;
    }
    const entries = taken.get(of.month);
    for (const [account, amount] of entries?.toExpenses ?? []) charged.set(account, (charged.get(account) ?? new Decimal(0)).plus(amount));
    const side = own ? 'after' : 'before';
    const gives = sumOfExpenses(of.shares, today.cents);
    // A determination that credits what the paper says, with no close: the month is still to be closed, or had nothing to
    // move. It gives what its own draft would, which counts what the entries before it took.
    if (!entries || (entries.close === null && (entries.determination ?? of.credited).equals(of.credited))) {
      if (side === 'before') apart.before = apart.before.plus(gives).minus(sumOfExpenses(of.shares, shareToTheCent(of.shares, total.plus(apart.before)).cents));
      continue;
    }
    const gap = gives.plus(of.credited).minus(entries.close ?? 0).minus(entries.determination ?? of.credited);
    if (gap.abs().greaterThan(new Decimal(of.roundings).plus(1).times('0.01'))) unexplained.push({ month: of.month, apart: gap });
    else {
      apart[side] = apart[side].plus(gap);
      const other = offOfMonth(of, today.cents, entries);
      if (other) off[side].push(other);
    }
  }
  if (!own) throw new Error(`The month ${month} was not read`);
  const total = own.total.plus(apart.before).plus(apart.after);
  const placed = shareToTheCent(own.shares, total);
  const cents = [...placed.cents];
  const toward = Math.sign(placed.unplaced);
  // A cent comes back only when 1130 would end below zero: half a cent short of what waits there is not that.
  const below = placed.carried.plus(own.stays).times(-100).toDecimalPlaces(6).ceil().toNumber();
  let left = toward < 0 ? Math.min(-placed.unplaced, Math.max(0, below)) : placed.unplaced;
  for (const side of ['before', 'after'] as const) {
    const owners = own.shares.flatMap(({ account, exact }, i) => {
      if (account === null) return [];
      // Its lines whose rounding is not where today's answers have it, and what the closes of the months where they wait took.
      const lines = own.ahead.filter((a) => a.account === account && a[side].times(a.exemptOnly === (side === 'before') ? toward : -toward).greaterThan(0));
      const months = off[side].filter((m) => lines.some((a) => m.bills.has(a.bill))).map((m) => m.above.get(account) ?? new Decimal(0));
      const far = Decimal.sum(0, ...months).times(-toward).toDecimalPlaces(8);
      // A cent or more in one month is no rounding: a destination changed since, and the lines say the way. Less than that
      // is rounding, and counts only when it is what is given or taken now.
      const changed = months.some((d) => d.abs().greaterThanOrEqualTo('0.01'));
      if (far.isZero() || (far.isNegative() && !changed)) return [];
      const owed = Decimal.sum(0, ...lines.map((a) => a[side].abs()));
      return [{
        i, account, changed, far: far.abs(),
        // Up to the next whole cent of its own share and what waited, and not beyond.
        most: exact.times(toward).plus(owed).times(100).toDecimalPlaces(8).ceil(),
        least: far.isNegative() ? new Decimal(0) : Decimal.max(0, charged.get(account) ?? 0).negated(),
      }];
      // The furthest first; between equal ones, the account that comes last gives and the one that comes first takes.
    }).sort((a, b) => Number(b.changed) - Number(a.changed) || b.far.comparedTo(a.far) || (a.account < b.account ? -toward : toward));
    let room = toward < 0 ? left : Decimal.min(left, Decimal.max(0, apart[side].times(100))).toNumber();
    for (let gave = true; gave && room > 0;) {
      gave = false;
      for (const o of owners) {
        const next = cents[o.i].plus(new Decimal(toward).dividedBy(100));
        if (room <= 0 || cents[o.i].times(toward * 100).greaterThanOrEqualTo(o.most) || (toward < 0 && next.lessThan(o.least))) continue;
        cents[o.i] = next;
        [room, left, gave] = [room - 1, left - 1, true];
      }
    }
  }
  return { cents, unexplained };
}

interface MonthOfPaper extends MonthRead {
  paper: IvaWorkpaper;
  notAllocated: Decimal;
  byAccount: Map<string, { exemptOnly: Decimal; mixed: Decimal }>;
}

/** The month's paper shared among its expenses, exact: what each owes, and what waits of the bills paid in part. */
async function readMonth(c: pg.PoolClient, scope: Scope, month: string): Promise<MonthOfPaper> {
  const [year, mm] = month.split('-').map(Number);
  const paper = await buildIvaWorkpaper({ ...scope, year, month: mm, client: c });
  const { proration } = paper.figures;
  const kept = new Decimal(1).minus(proration?.factor ?? 1);
  const lines = byBill(paper.destinationLines);
  const byAccount: MonthOfPaper['byAccount'] = new Map();
  const of = (account: string) => {
    const acc = byAccount.get(account) ?? { exemptOnly: new Decimal(0), mixed: new Decimal(0) };
    byAccount.set(account, acc);
    return acc;
  };
  const paidOfMonth = paper.contributions.creditable.reduce((sum, x) => sum.plus(ivaDelDesglose(x.breakdown)), new Decimal(0));
  // Fees and notes go by the proportion. Taken from their own VAT, and not as what is left of the paper's figure:
  // that one is already rounded, and its rounding would pass for a part of theirs.
  let withoutLine = new Decimal(proration?.paid ?? paidOfMonth);
  let released = withoutLine;
  const bills = paper.contributions.creditable.filter((x) => x.documentKind === 'bill');
  for (const bill of bills) {
    const paid = new Decimal(ivaDelDesglose(bill.breakdown));
    const iva = new Decimal(bill.released ?? paid);
    released = released.plus(iva).minus(paid);
    const ofBill = lines.get(bill.documentId) ?? [];
    if (ofBill.length > 0) withoutLine = withoutLine.minus(paid);
    for (const line of proration ? ofBill : []) {
      const share = (line.destination === 'mixed' ? paid : iva).times(line.weight);
      const acc = of(line.accountCode);
      if (line.destination === 'exempt_only') acc.exemptOnly = acc.exemptOnly.plus(share);
      else if (line.destination === 'mixed') acc.mixed = acc.mixed.plus(share.times(kept));
    }
  }
  const byRelease = await releasesAhead(c, scope.entityId, paper.period, paper.undoMonth);
  const others = byBill(await destinationLinesOfBills(c, scope.entityId, [...byRelease.keys()].filter((id) => !lines.has(id))));
  const ahead = [...byRelease].flatMap(([id, a]) => (lines.get(id) ?? others.get(id) ?? []).map((l): Ahead => ({
    bill: id, account: l.accountCode, exemptOnly: l.destination === 'exempt_only', before: a.before.times(l.weight), after: a.after.times(l.weight),
  })));
  if (proration) ahead.forEach((a) => of(a.account));
  const notAllocated = withoutLine.times(kept);
  return {
    month, paper, notAllocated, byAccount, ahead, released, credited: creditedAtTheCent(paper),
    // By account, and not by destination: 0.5050 exempt-only and 0.5050 mixed are a debit of 1.01, which has nothing to round.
    shares: [...[...byAccount].map(([account, a]) => ({ account, exact: a.exemptOnly.plus(a.mixed) })), { account: null, exact: notAllocated }],
    roundings: bills.length + byAccount.size,
  };
}

/**
 * What the closes and the determinations in force took out of 1130, by month; of a determination, also out of the account
 * where the VAT withheld to vendors was parked, which is inside what it credits (`settlementLines`).
 */
async function takenByEntries(c: pg.PoolClient, scope: Scope): Promise<Map<string, MonthTaken & { entry: string }>> {
  const { rows } = await c.query<{ model: string; month: string; id: string; entry: string }>(
    `SELECT d.ai_model AS model, right(d.payload->>'reference', 7) AS month, je.id::text, je.entry_number AS entry
       FROM ai_drafts d JOIN journal_entries je ON je.id = d.journal_entry_id AND je.entity_id = d.entity_id
      WHERE d.tenant_id = $1 AND d.entity_id = $2 AND d.ai_model = ANY($3::text[]) AND d.status = 'approved'
        AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL`,
    [scope.tenantId, scope.entityId, [IVA_PRORATION_CLOSE_PRODUCER, IVA_SETTLEMENT_PRODUCER]]
  );
  const out = new Map<string, MonthTaken & { entry: string }>();
  if (rows.length === 0) return out;
  const { rows: accounts } = await c.query<{ account_id: string }>(
    `SELECT DISTINCT account_id::text FROM account_roles
      WHERE tenant_id = $1 AND entity_id = $2 AND qualifier IS NULL AND role = ANY($3::text[])`,
    [scope.tenantId, scope.entityId, ['iva_acreditable', PARKED_WITHHELD_VAT_ROLE]]
  );
  const closes = rows.filter((r) => r.model === IVA_PRORATION_CLOSE_PRODUCER).map((r) => r.id);
  const { rows: expenses } = await c.query<{ id: string; code: string }>(
    `SELECT DISTINCT a.id::text, a.code FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id AND a.entity_id = $1
      WHERE l.journal_entry_id = ANY($2::uuid[]) AND NOT (l.account_id = ANY($3::uuid[]))`,
    [scope.entityId, closes, accounts.map((a) => a.account_id)]
  );
  const debited = new Map<string, Map<string, Decimal>>(closes.map((id) => [id, new Map()]));
  for (const { id, code } of expenses) {
    for (const m of await queryEntryMovementsOnAccount(scope.entityId, id, { entryIds: closes, client: c })) debited.get(m.journal_entry_id)?.set(code, new Decimal(m.amount));
  }
  const credited = new Map<string, Decimal>();
  for (const { account_id } of accounts) {
    for (const m of await queryEntryMovementsOnAccount(scope.entityId, account_id, { entryIds: rows.map((r) => r.id), client: c })) {
      credited.set(m.journal_entry_id, (credited.get(m.journal_entry_id) ?? new Decimal(0)).minus(m.amount));
    }
  }
  for (const r of rows) {
    const of = out.get(r.month) ?? { close: null, determination: null, toExpenses: new Map<string, Decimal>(), entry: '' };
    const amount = credited.get(r.id) ?? new Decimal(0);
    out.set(r.month, r.model === IVA_PRORATION_CLOSE_PRODUCER ? { ...of, close: amount, toExpenses: debited.get(r.id) ?? of.toExpenses } : { ...of, determination: amount, entry: r.entry });
  }
  return out;
}

const monthNumber = (month: string): number => Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1;
const monthOf = (n: number): string => `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;

/**
 * Every month from the entity's first payment, however old, to the last one with a close in force: the balance of the bills
 * paid in part (`releasesAhead`) counts every payment, so a later start would take for left in 1130 what a determination
 * before it took out. The month asked for is read first, and the others for the cents they left.
 */
async function monthsAround(
  c: pg.PoolClient, scope: Scope, own: MonthOfPaper, taken: ReadonlyMap<string, MonthTaken>
): Promise<MonthRead[]> {
  const { rows: [first] } = await c.query<{ month: string | null }>(
    `SELECT to_char(MIN(payment_date), 'YYYY-MM') AS month FROM vendor_payments WHERE entity_id = $1`, [scope.entityId]
  );
  const at = monthNumber(own.month);
  const closed = [...taken].filter(([, t]) => t.close !== null).map(([m]) => monthNumber(m));
  const read: MonthRead[] = [];
  for (let n = Math.min(at, first.month ? monthNumber(first.month) : at); n <= Math.max(at, ...closed); n++) {
    read.push(n === at ? own : await readMonth(c, scope, monthOf(n)));
  }
  return read;
}

/** Refuses the month that has a draft awaiting review, or a close posted and not reversed. */
async function refuseSecond(c: pg.PoolClient, scope: Scope, month: string): Promise<void> {
  const { rows: [prior] } = await c.query<{ id: string; status: string; entry: string | null }>(
    `SELECT d.id, d.status, je.entry_number AS entry
       FROM ai_drafts d
       LEFT JOIN journal_entries je ON je.id = d.journal_entry_id AND je.entity_id = d.entity_id
      WHERE d.tenant_id = $1 AND d.entity_id = $2 AND d.ai_model = $3 AND d.payload->>'reference' = $4
        AND (d.status = 'pending_review'
             OR (d.status = 'approved' AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL))
      ORDER BY d.created_at LIMIT 1`,
    [scope.tenantId, scope.entityId, IVA_PRORATION_CLOSE_PRODUCER, ivaProrationCloseReference(scope.entityId, month)]
  );
  if (prior?.status === 'pending_review') refuse('draft_pending', { draft: prior.id, month });
  if (prior) refuse('already_posted', { entry: prior.entry ?? '—', month });
}

/**
 * THE PLAN, and the dry run: reads, refuses what the draft would refuse, writes nothing. It opens its own snapshot and takes
 * no client: in a caller's transaction each statement would see what others saved since the one before.
 */
export async function planIvaProrationClose(scope: Scope, month: string): Promise<IvaProrationClosePlan> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) refuse('month_unreadable', { value: month });
  return inReadOnlySnapshot(scope.tenantId, async (c) => {
    await refuseSecond(c, scope, month);

    const [year, mm] = month.split('-').map(Number);
    const own = await readMonth(c, scope, month);
    const { released, notAllocated, byAccount, credited } = own;
    const proration = own.paper.figures.proration;
    if (!proration) return refuse('nothing_to_move', { month });
    const taken = await takenByEntries(c, scope);
    const determination = taken.get(month);
    if (determination?.determination && !determination.determination.equals(credited)) {
      refuse('determination_differs', { month, entry: determination.entry, posted: determination.determination.toFixed(2), paper: credited.toFixed(2) });
    }
    const { cents, unexplained } = placeMonth(await monthsAround(c, scope, own, taken), taken, month);
    const amountOf = new Map(own.shares.map((s, i) => [s.account, cents[i]]));
    const notCreditable = new Decimal(proration.paid).minus(proration.creditable);
    const accounts = [...byAccount]
      .map(([accountCode, a]) => ({
        accountCode, exemptOnly: a.exemptOnly.toFixed(4), mixed: a.mixed.toFixed(4), amount: amountOf.get(accountCode)!.toFixed(2),
      }))
      .filter((a) => !new Decimal(a.amount).isZero())
      .sort((a, b) => (a.accountCode < b.accountCode ? -1 : a.accountCode > b.accountCode ? 1 : 0));
    const sum = accounts.reduce((s, a) => s.plus(a.amount), new Decimal(0));
    if (accounts.length === 0) refuse('nothing_to_move', { month });

    const period = await c.query<{ period_name: string; status: string; end_date: string }>(
      `SELECT period_name, status, end_date::text AS end_date FROM fiscal_periods
        WHERE entity_id = $1 AND period_type = 'regular' AND $2::date BETWEEN start_date AND end_date`,
      [scope.entityId, `${month}-01`]
    );
    const date = period.rows[0]?.end_date ?? new Date(Date.UTC(year, mm, 0)).toISOString().slice(0, 10);
    if (period.rows[0]?.status !== 'open') {
      refuse('period_not_open', { date, period: period.rows[0]?.period_name ?? '—', status: period.rows[0]?.status ?? 'missing' });
    }
    const role = await c.query<{ code: string }>(
      `SELECT a.code FROM account_roles ar JOIN accounts a ON a.id = ar.account_id AND a.entity_id = ar.entity_id
        WHERE ar.entity_id = $1 AND ar.qualifier IS NULL AND ar.role = 'iva_acreditable'`,
      [scope.entityId]
    );
    if (!role.rows[0]) {
      throw new AccountingError('MISSING_ROLE_ACCOUNT', { key: 'error.MISSING_ROLE_ACCOUNT.unmapped', params: { role: 'iva_acreditable' } });
    }

    const lineOf = (a: IvaProrationCloseAccount): string =>
      [new Decimal(a.exemptOnly).isZero() ? '' : `${a.exemptOnly} exempt-only`,
        new Decimal(a.mixed).isZero() ? '' : `${a.mixed} of mixed × (1 − ${proration.factor})`].filter(Boolean).join(' + ') || 'rounding of a bill paid in part';
    return {
      month, proration, released: released.toFixed(4), notCreditable: notCreditable.toFixed(4), accounts,
      notAllocated: notAllocated.toFixed(4),
      unexplained: unexplained.map((u) => ({ month: u.month, apart: u.apart.toFixed(2) })),
      payload: {
        entry_date: date,
        description: `Non-creditable VAT of ${month} to its expenses (LIVA art. 5o. fr. V inc. b and c)`,
        reference: ivaProrationCloseReference(scope.entityId, month),
        lines: [
          ...accounts.map((a) => ({ account_code: a.accountCode, ...debitOf(new Decimal(a.amount)), description: `Non-creditable VAT: ${lineOf(a)}` })),
          ...(sum.isZero() ? [] : [{ account_code: role.rows[0].code, ...debitOf(sum.negated()), description: `Non-creditable VAT of ${month} out of iva_acreditable` }]),
        ],
      },
      total: sum.toFixed(2),
    };
  });
}

/**
 * THE DOOR THAT WRITES: one draft for `mnemosine review`, never an entry. The
 * lock on the entity's row serializes two requests; the second asks again once
 * it has the lock, finds the first's draft and is refused.
 */
export async function draftIvaProrationClose(
  scope: Scope,
  request: { month: string; reason: string }
): Promise<{ draftId: string; plan: IvaProrationClosePlan }> {
  const reason = request.reason.trim();
  if (reason === '') refuse('reason_required');
  const known = await query('SELECT 1 FROM legal_entities WHERE id = $1 AND tenant_id = $2', [scope.entityId, scope.tenantId]);
  if (known.rowCount !== 1) refuse('entity_unknown');
  const plan = await planIvaProrationClose(scope, request.month);
  return withTransaction(async (client) => {
    const locked = await client.query('SELECT id FROM legal_entities WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [scope.entityId, scope.tenantId]);
    if (locked.rowCount !== 1) refuse('entity_unknown');
    await refuseSecond(client, scope, plan.month);
    const p = plan.proration;
    const draft = await createDraft(
      scope,
      {
        payload: plan.payload,
        // The figures are the IVA paper's and the destinations the administrator's: nothing here is a guess.
        confidence: 1,
        reasoning:
          `IVA paid in ${plan.month} ${p.paid}, credited ${p.creditable} (proportion ${p.factor}: ${p.taxedActs} of ${p.totalActs}); ` +
          `not creditable ${plan.notCreditable}` + (new Decimal(plan.released).equals(p.paid) ? '' : `, over ${plan.released} released at the cent`) + `, of which the bill lines carry ${plan.total} to their expenses: ` +
          plan.accounts.map((a) => `${a.accountCode} ${a.amount}`).join(', ') +
          (new Decimal(plan.notAllocated).abs().greaterThan(NOISE) ? `; ${plan.notAllocated} of fees and notes stays in iva_acreditable` : '') +
          (plan.unexplained.length === 0 ? '' : `; the entries of ${plan.unexplained.map((u) => `${u.month} (${u.apart})`).join(', ')} part from their paper by more than rounding, and no cent of them is taken`) + '.',
        model: IVA_PRORATION_CLOSE_PRODUCER,
        userRequest: reason,
      },
      client
    );
    return { draftId: draft.id, plan };
  });
}
