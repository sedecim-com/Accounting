import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { AccountingError, ConflictError } from '../../utils/errors.js';
import { createDraft, type DraftPayload } from '../../ai/draft-service.js';
import { ivaDelDesglose } from '../sat/diot/index.js';
import { buildIvaWorkpaper, toCents, type Proration } from './iva-workpaper.js';
import { destinationLinesOfBills, IVA_PRORATION_CLOSE_PRODUCER } from './credit-destination.js';
import type { IvaCreditDestination } from '../../types/index.js';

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
// credits in the month, each line takes its share of the bill's VAT (by line
// VAT, as `destinationSharesOfBills`) and its destination, its own or its
// account's: exempt_only goes out whole, mixed × (1 − the paper's
// proportion), taxed_only stays. Summed per account, at the cent: DR each expense account,
// CR the 1130 role account for the sum, dated the month's last day. Bank fees
// and received credit notes have no bill line to go to: their share is named
// (`notAllocated`) and stays in 1130. The monthly determination takes the
// credit out of 1130 rounded ONCE, so the accounts and that share add up to what
// it leaves, at the cent; a cent of rounding goes where there is a fraction, so
// an exempt-only account goes out whole (`shareToTheCent`).
//
// THE DRAFT is ONE per entity and month for `mnemosine review`, as the
// corrections of `split-meal-overcredit.ts`: the system never posts it and
// reopens nothing; the month's period must be open. Once posted, the paper's
// tie-out of 1130 names its entry (`prorationClosesOfRange`).
//
// ONE READING: the paper reads the destinations to say what is credited and the
// plan reads them again to say of whom. If somebody changed one in between, the
// two figures are of different months and the plan is refused (`destinations_changed`).
//
// NEVER TWICE: the entity's row is locked; a draft of the month awaiting
// review refuses a second, and so does one posted and not reversed.
// ============================================================

export { IVA_PRORATION_CLOSE_PRODUCER };
export const ivaProrationCloseReference = (entityId: string, month: string): string => `iva-proration:${entityId}:${month}`;

/** A figure under half a cent is rounding, not VAT. */
const NOISE = new Decimal('0.005');
/** The paper states its destinations at four decimals. */
const FOUR_DECIMALS = new Decimal('0.0001');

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
 * share already whole is never touched and none moves a cent. `total` is two figures each
 * rounded, less than a cent away from the exact sum, so the fractions always cover it: `rest`
 * is exact too, or its rounding would take a cent that an expense owes.
 * Between equal fractions the larger share goes first, and `rest` last: it stays in 1130.
 */
function shareToTheCent(shares: ReadonlyMap<string, Decimal>, rest: Decimal, total: Decimal): Map<string, Decimal> {
  const parts = [...shares, [null, rest] as const].map(([account, exact]) => {
    // A weight is a quotient (one line of three): ten decimals drop its noise, not a share.
    const cents = exact.times(100).toDecimalPlaces(8);
    return { account, exact, whole: cents.floor(), fraction: cents.minus(cents.floor()) };
  });
  const left = total.times(100).minus(Decimal.sum(...parts.map((p) => p.whole))).toNumber();
  const order = [...parts].sort((a, b) => b.fraction.comparedTo(a.fraction)
    || Number(a.account === null) - Number(b.account === null)
    || b.exact.comparedTo(a.exact) || ((a.account ?? '') < (b.account ?? '') ? -1 : 1));
  return new Map(order.flatMap(({ account, whole }, i) =>
    account === null ? [] : [[account, whole.plus(i < left ? 1 : 0).dividedBy(100)] as const]));
}

type Scope = { tenantId: string; entityId: string };

type Refusal = 'month_unreadable' | 'draft_pending' | 'already_posted' | 'nothing_to_move' | 'period_not_open' | 'destinations_changed' | 'reason_required' | 'entity_unknown';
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

    const bills = paper.contributions.creditable.filter((x) => x.documentKind === 'bill');
    const lines = await destinationLinesOfBills(c, scope.entityId, bills.map((b) => b.documentId));
    const byAccount = new Map<string, { exemptOnly: Decimal; mixed: Decimal }>();
    let withoutLine = new Decimal(proration.paid);
    const read: Record<IvaCreditDestination, Decimal> = { taxed_only: new Decimal(0), exempt_only: new Decimal(0), mixed: new Decimal(0) };
    for (const bill of bills) {
      const iva = new Decimal(ivaDelDesglose(bill.breakdown));
      const ofBill = lines.filter((l) => l.billId === bill.documentId);
      if (ofBill.length > 0) withoutLine = withoutLine.minus(iva);
      for (const line of ofBill) {
        const share = iva.times(line.weight);
        read[line.destination] = read[line.destination].plus(share);
        const acc = byAccount.get(line.accountCode) ?? { exemptOnly: new Decimal(0), mixed: new Decimal(0) };
        if (line.destination === 'exempt_only') acc.exemptOnly = acc.exemptOnly.plus(share);
        else if (line.destination === 'mixed') acc.mixed = acc.mixed.plus(share.times(new Decimal(1).minus(factor)));
        byAccount.set(line.accountCode, acc);
      }
    }
    // Over other destinations than the paper's, the cents left would fall on accounts that owe none.
    const { taxedOnly, exemptOnly } = proration.destinations ?? { taxedOnly: 0, exemptOnly: 0 };
    if ([read.taxed_only.minus(taxedOnly), read.exempt_only.minus(exemptOnly)].some((gap) => gap.abs().greaterThan(FOUR_DECIMALS))) {
      refuse('destinations_changed', { month });
    }
    const notCreditable = new Decimal(proration.paid).minus(proration.creditable);
    const exact = new Map([...byAccount].map(([code, a]) => [code, a.exemptOnly.plus(a.mixed)] as const).filter(([, share]) => !share.isZero()));
    // Fees and notes go by the proportion. Taken from their own VAT, and not as what is left of the paper's figure:
    // that one is already rounded, and its rounding would pass for a part of theirs.
    const notAllocated = withoutLine.times(new Decimal(1).minus(factor));
    // What the determination leaves in 1130, shared with the fees and notes: their part is what stays there.
    const amounts = shareToTheCent(exact, notAllocated, toCents(proration.paid).minus(toCents(proration.creditable)));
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
      month, proration, notCreditable: notCreditable.toFixed(4), accounts,
      notAllocated: notAllocated.toFixed(4),
      payload: {
        entry_date: date,
        description: `Non-creditable VAT of ${month} to its expenses (LIVA art. 5o. fr. V inc. b and c)`,
        reference,
        lines: [
          ...accounts.map((a) => ({ account_code: a.accountCode, debit: Number(a.amount), description: `Non-creditable VAT: ${lineOf(a)}` })),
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
          `not creditable ${plan.notCreditable}, of which the bill lines carry ${plan.total} to their expenses: ` +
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
