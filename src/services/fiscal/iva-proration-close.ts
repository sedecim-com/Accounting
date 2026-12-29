import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { AccountingError, ConflictError } from '../../utils/errors.js';
import { createDraft, type DraftPayload } from '../../ai/draft-service.js';
import { ivaDelDesglose, releasesAhead } from '../sat/diot/index.js';
import { buildIvaWorkpaper, toCents, type IvaWorkpaper, type Proration } from './iva-workpaper.js';
import { byBill, destinationLinesOfBills, IVA_PRORATION_CLOSE_PRODUCER, type DestinationLine } from './credit-destination.js';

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
// credit out of 1130 rounded ONCE, so the accounts and that share add up to what
// it leaves, at the cent; a cent of rounding goes where there is a fraction, so
// an exempt-only account goes out whole (`shareToTheCent`).
//
// RELEASED, NOT PAID (MNE-001-1431): the paper accumulates each bill's VAT at four
// decimals and each payment releases it at the cent, so half of 2.01 is 1.0050
// there and 1.01 in 1130. What is out of 1130 is what got in. The 0.0050 is not a
// cost: it is the next payment's, which releases 1.00. It is taken as the balance
// that the bills paid in part have on the month's first and last day
// (`releasesAhead`), at the cent, and never as a share of the month: what a month
// leaves in 1130 the next one takes, and bills paid whole leave nothing there.
//
// THE DRAFT is ONE per entity and month for `mnemosine review`, as the
// corrections of `split-meal-overcredit.ts`: the system never posts it and
// reopens nothing; the month's period must be open. Once posted, the paper's
// tie-out of 1130 names its entry (`prorationClosesOfRange`).
//
// ONE READING of the destinations: the paper reads them to say what is credited
// and hands its lines over, so what the plan says of whom is of the same answers.
//
// NEVER TWICE: the entity's row is locked; a draft of the month awaiting
// review refuses a second, and so does one posted and not reversed.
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
  payload: DraftPayload;
  total: string;
}

/**
 * `total`, at the cent, over the exact shares and `rest`, what no expense takes: each gets
 * its own share down to the cent, and the cents left go to the largest fractions, so a
 * share already whole is never touched. `rest` is exact too, or its rounding would take a cent
 * that an expense owes. Three roundings part `total` from the exact sum by a cent and a half at
 * most (the determination's, and the balance of the bills paid in part on two days), so once in
 * a while a cent is over or short of the fractions: the largest share that has one takes it.
 * With no fraction to take it, it stays in 1130.
 * Between equal fractions the larger share goes first, and `rest` last: it stays in 1130.
 */
function shareToTheCent(shares: ReadonlyMap<string, Decimal>, rest: Decimal, total: Decimal): Map<string, Decimal> {
  const parts = [...shares, [null, rest] as const].map(([account, exact]) => {
    // A weight is a quotient (one line of three): ten decimals drop its noise, not a share.
    const cents = exact.times(100).toDecimalPlaces(8);
    return { account, exact, whole: cents.floor(), fraction: cents.minus(cents.floor()) };
  });
  const left = total.times(100).minus(Decimal.sum(...parts.map((p) => p.whole))).round().toNumber();
  const order = [...parts].sort((a, b) => b.fraction.comparedTo(a.fraction)
    || Number(a.account === null) - Number(b.account === null)
    || b.exact.comparedTo(a.exact) || ((a.account ?? '') < (b.account ?? '') ? -1 : 1));
  const withFraction = order.filter((p) => !p.fraction.isZero());
  const uncovered = left < 0 ? left : Math.max(0, left - withFraction.length);
  const [largest] = withFraction.filter((p) => p.account !== null).sort((a, b) => b.exact.comparedTo(a.exact));
  return new Map(order.flatMap((p, i) => (p.account === null ? [] : [[
    p.account, p.whole.plus(i < left && !p.fraction.isZero() ? 1 : 0).plus(p === largest ? uncovered : 0).dividedBy(100),
  ] as const])));
}

/**
 * What the month adds to the rounding that waits in 1130 for the next payment of the bills paid in part, at the cent:
 * its balance on the last day less the one on the day before the first. An exempt-only line waits for nothing, since
 * what it released is out. A half cent does not count: the determination, which rounds it up, has taken it.
 */
async function waitingInMonth(client: pg.PoolClient, entityId: string, paper: IvaWorkpaper): Promise<Decimal> {
  const ahead = await releasesAhead(client, entityId, paper.period, paper.undoMonth);
  const read = byBill(paper.destinationLines);
  const others = byBill(await destinationLinesOfBills(client, entityId, [...ahead.keys()].filter((id) => !read.has(id))));
  const kept = (lines: readonly DestinationLine[] = []): Decimal =>
    lines.filter((l) => l.destination === 'exempt_only').reduce((s, l) => s.minus(l.weight), new Decimal(1));
  const balance = (on: 'before' | 'after'): Decimal =>
    [...ahead].reduce((s, [id, a]) => s.plus(a[on].times(kept(read.get(id) ?? others.get(id)))), new Decimal(0))
      .toDecimalPlaces(8).toDecimalPlaces(2, Decimal.ROUND_HALF_DOWN);
  return balance('after').minus(balance('before'));
}

type Scope = { tenantId: string; entityId: string };

type Refusal = 'month_unreadable' | 'draft_pending' | 'already_posted' | 'nothing_to_move' | 'period_not_open' | 'reason_required' | 'entity_unknown';
const refuse = (key: Refusal, params: Record<string, string | number> = {}): never => {
  throw new ConflictError({ key: `fiscal.iva_proration_close.${key}`, params });
};

/** THE PLAN, and the dry run: reads, refuses what the draft would refuse, writes nothing. */
export async function planIvaProrationClose(scope: Scope, month: string, client?: pg.PoolClient): Promise<IvaProrationClosePlan> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) refuse('month_unreadable', { value: month });
  const work = async (c: pg.PoolClient): Promise<IvaProrationClosePlan> => {
    const reference = ivaProrationCloseReference(scope.entityId, month);
    const earlier = await c.query<{ id: string; status: string; entry: string | null }>(
      `SELECT d.id, d.status, je.entry_number AS entry
         FROM ai_drafts d
         LEFT JOIN journal_entries je ON je.id = d.journal_entry_id AND je.entity_id = d.entity_id
        WHERE d.tenant_id = $1 AND d.entity_id = $2 AND d.ai_model = $3 AND d.payload->>'reference' = $4
          AND (d.status = 'pending_review'
               OR (d.status = 'approved' AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL))
        ORDER BY d.created_at LIMIT 1`,
      [scope.tenantId, scope.entityId, IVA_PRORATION_CLOSE_PRODUCER, reference]
    );
    const prior = earlier.rows[0];
    if (prior?.status === 'pending_review') refuse('draft_pending', { draft: prior.id, month });
    if (prior) refuse('already_posted', { entry: prior.entry ?? '—', month });

    const [year, mm] = month.split('-').map(Number);
    const paper = await buildIvaWorkpaper({ ...scope, year, month: mm, client: c });
    const proration = paper.figures.proration;
    if (!proration) return refuse('nothing_to_move', { month });
    const factor = new Decimal(proration.factor);

    const lines = byBill(paper.destinationLines);
    const byAccount = new Map<string, { exemptOnly: Decimal; mixed: Decimal }>();
    // Fees and notes go by the proportion. Taken from their own VAT, and not as what is left of the paper's figure:
    // that one is already rounded, and its rounding would pass for a part of theirs.
    let withoutLine = new Decimal(proration.paid);
    let released = new Decimal(proration.paid);
    for (const bill of paper.contributions.creditable.filter((x) => x.documentKind === 'bill')) {
      const paid = new Decimal(ivaDelDesglose(bill.breakdown));
      const iva = new Decimal(bill.released ?? paid);
      released = released.plus(iva).minus(paid);
      const ofBill = lines.get(bill.documentId) ?? [];
      if (ofBill.length > 0) withoutLine = withoutLine.minus(paid);
      for (const line of ofBill) {
        const share = (line.destination === 'mixed' ? paid : iva).times(line.weight);
        const acc = byAccount.get(line.accountCode) ?? { exemptOnly: new Decimal(0), mixed: new Decimal(0) };
        if (line.destination === 'exempt_only') acc.exemptOnly = acc.exemptOnly.plus(share);
        else if (line.destination === 'mixed') acc.mixed = acc.mixed.plus(share.times(new Decimal(1).minus(factor)));
        byAccount.set(line.accountCode, acc);
      }
    }
    const notCreditable = new Decimal(proration.paid).minus(proration.creditable);
    const exact = new Map([...byAccount].map(([code, a]) => [code, a.exemptOnly.plus(a.mixed)] as const).filter(([, share]) => !share.isZero()));
    const notAllocated = withoutLine.times(new Decimal(1).minus(factor));
    // What the determination leaves in 1130, less what waits there for the next payments, shared with the part of fees and notes.
    const waiting = await waitingInMonth(c, scope.entityId, paper);
    const amounts = shareToTheCent(exact, notAllocated, toCents(released).minus(toCents(proration.creditable)).minus(waiting));
    const accounts = [...byAccount]
      .map(([accountCode, a]) => ({
        accountCode, exemptOnly: a.exemptOnly.toFixed(4), mixed: a.mixed.toFixed(4),
        amount: (amounts.get(accountCode) ?? new Decimal(0)).toFixed(2),
      }))
      .filter((a) => !new Decimal(a.amount).isZero())
      .sort((a, b) => (a.accountCode < b.accountCode ? -1 : a.accountCode > b.accountCode ? 1 : 0));
    const sum = accounts.reduce((s, a) => s.plus(a.amount), new Decimal(0));
    if (sum.lessThanOrEqualTo(NOISE)) refuse('nothing_to_move', { month });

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
        new Decimal(a.mixed).isZero() ? '' : `${a.mixed} of mixed × (1 − ${proration.factor})`].filter(Boolean).join(' + ');
    return {
      month, proration, released: released.toFixed(4), notCreditable: notCreditable.toFixed(4), accounts,
      notAllocated: notAllocated.toFixed(4),
      payload: {
        entry_date: date,
        description: `Non-creditable VAT of ${month} to its expenses (LIVA art. 5o. fr. V inc. b and c)`,
        reference,
        lines: [
          ...accounts.map((a) => ({ account_code: a.accountCode, [a.amount.startsWith('-') ? 'credit' : 'debit']: Math.abs(Number(a.amount)), description: `Non-creditable VAT: ${lineOf(a)}` })),
          { account_code: role.rows[0].code, credit: sum.toNumber(), description: `Non-creditable VAT of ${month} out of iva_acreditable` },
        ],
      },
      total: sum.toFixed(2),
    };
  };
  return client ? work(client) : withTransaction(work);
}

/**
 * THE DOOR THAT WRITES: one draft for `mnemosine review`, never an entry. The
 * lock on the entity's row serializes two requests; the second finds the
 * first's draft and is refused.
 */
export async function draftIvaProrationClose(
  scope: Scope,
  request: { month: string; reason: string }
): Promise<{ draftId: string; plan: IvaProrationClosePlan }> {
  const reason = request.reason.trim();
  if (reason === '') refuse('reason_required');
  return withTransaction(async (client) => {
    const locked = await client.query('SELECT id FROM legal_entities WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [scope.entityId, scope.tenantId]);
    if (locked.rowCount !== 1) refuse('entity_unknown');
    const plan = await planIvaProrationClose(scope, request.month, client);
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
          (new Decimal(plan.notAllocated).abs().greaterThan(NOISE) ? `; ${plan.notAllocated} of fees and notes stays in iva_acreditable` : '') + '.',
        model: IVA_PRORATION_CLOSE_PRODUCER,
        userRequest: reason,
      },
      client
    );
    return { draftId: draft.id, plan };
  });
}
