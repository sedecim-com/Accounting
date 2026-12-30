import Decimal from 'decimal.js';
import type pg from 'pg';
import { atMinorUnit } from '../fx/conversion.js';
import { AccountingError } from '../../utils/errors.js';
import { getPolicy, type PolicyContext } from '../policy/policy-service.js';
import { queryEntryMovementsOnAccount } from '../reporting/report-service.js';
import { IVA_SETTLEMENT_SOURCE } from '../fiscal/iva-settlement-link.js';
import type { AccountRole } from '../xml-ingestion/cfdi-taxonomy.js';
import type { JeLine } from './ar-ap-posting.js';
import { reclassRoles } from './iva-cash-basis.js';

// ============================================================
// THE VAT WITHHELD TO A VENDOR WAITS IN ITS OWN ACCOUNT (#1075, MNE-001-909, part 2)
//
// LIVA art. 5o. fr. IV: the VAT withheld under art. 1o.-A may be credited in
// the monthly return after the one that remitted it. The month's payment made
// it creditable all the same: it moved the whole VAT of the bill from 1135 to
// 1130. The same entry now takes the withheld share on to an account of its
// own (1137, PARKED_WITHHELD_VAT_ROLE), where it stays until a month's
// determination credits it.
//
// A PAIR OF ITS OWN, NOT A SMALLER RELEASE. The release (1135 to 1130) keeps
// its lines, its amount and the column that stores it, because its readers
// (the caps, the unapply, the list of over-credited bills, the day on which a
// check counted) read those; netting the two would leave a bill whose VAT is withheld
// whole with no debit in 1130 and hide its payment from them. The second pair
// says why the VAT does not stay there.
//
// HOW MUCH: the share of what was released that the bill's CFDI withheld,
// measured on the cumulative so that the payments of one bill add up to the
// withholding to the cent. In another currency, on the amount released at the
// rate of the day it is paid, which is what reached 1130.
//
// WHAT IS NEVER TOUCHED: a payment posted before this module. Its row says
// NULL, its VAT is in 1130 and stays there; the paper names it. Nor one posted
// under `payment_month`, the option the panel retired because no text of the
// law allows it (MNE-001-1307): its row says 0 beside a release that had a cent
// or more to park (`CREDITED_WITH_PAYMENT`).
// ============================================================

/** The panel key. Its values are persisted: never rename them. */
export const WITHHELD_VAT_CREDIT_MONTH_KEY = 'withheld_vat_credit_month';

/** The one option: LIVA art. 5o. fr. IV names the month. `payment_month` is retired and read as it (MNE-001-1307). */
export type WithheldVatCreditMonth = 'after_remittance';

/**
 * What a paper prints of the key, and what the row still says when that is not its one option (null when it is, or
 * says nothing): the retired one or any other text. No such row says that a month is settled, and the notice names it.
 */
export interface WithheldVatCreditMonthAnswer {
  key: string;
  value: WithheldVatCreditMonth;
  defined: boolean;
  retired: string | null;
}

export const PARKED_WITHHELD_VAT_ROLE = 'iva_retenido_por_acreditar' satisfies AccountRole;

/**
 * MNE-001-1307 · True for an application `pa` of a bill `b` whose CFDI withheld `withheld`, when its payment was
 * posted under the retired `payment_month`: the row released IVA whose withheld share is a cent or more, and parked
 * none of it. A 0 with less than a cent to park is also what rounding leaves on a payment of today: alone it proves
 * nothing, and `applicationsCreditedAtOnce` reads it with the bill's others.
 */
const CREDITED_WITH_PAYMENT = (withheld: string): string =>
  `(pa.withheld_vat_parked = 0 AND pa.iva_reclass_amount * ${withheld} >= 0.01 * b.tax_amount)`;

/**
 * True for an application written before the ledger parked anything (migration 410): its row cannot say under which
 * answer it was posted. One posted since with no account to park in says NULL too, and stores the VAT it held for
 * lack of a document (migration 424), 0 included.
 */
export const POSTED_BEFORE_PARKING = '(pa.withheld_vat_parked IS NULL AND pa.vat_unsupported_amount IS NULL)';

/** The reader of `withheld_vat_credit_month`: whatever the row says reads as its one option, and what is not that option is told apart. */
export async function readWithheldVatCreditMonth(
  ctx: PolicyContext,
  client: pg.PoolClient
): Promise<WithheldVatCreditMonthAnswer> {
  const p = await getPolicy(ctx, WITHHELD_VAT_CREDIT_MONTH_KEY, client);
  return { key: p.key, value: 'after_remittance', defined: p.defined, retired: p.retiredAnswer ?? null };
}

/** What an event moved into the creditable account for one bill, in the functional currency. */
export interface CreditedVat {
  billId: string;
  billNumber: string;
  amount: string;
}

export interface ParkedVat {
  lines: JeLine[];
  /** By bill: what was parked, or null where the ledger had no account to park it in. A bill with no VAT withheld is absent. */
  byBill: Map<string, string | null>;
}

/** The pair, one way or the other: `park` takes the VAT out of the creditable account, `giveBack` returns it. */
function pair(accounts: { parked: string; creditable: string }, amount: string, bill: string, way: 'park' | 'giveBack'): JeLine[] {
  const line = (account: string, debit: boolean, description: string): JeLine =>
    ({ account_id: account, debit_amount: debit ? amount : null, credit_amount: debit ? null : amount, description });
  const park = way === 'park';
  const parked = line(accounts.parked, park, park
    ? `IVA withheld to the vendor, creditable after its remittance (LIVA art. 5-IV) - Bill ${bill}`
    : `IVA withheld to the vendor leaves ${PARKED_WITHHELD_VAT_ROLE} (unapply) - Bill ${bill}`);
  const creditable = line(accounts.creditable, !park, `${park ? 'IVA withheld out of' : 'IVA withheld back in'} ${reclassRoles('received').to} - Bill ${bill}`);
  return park ? [parked, creditable] : [creditable, parked];
}

async function accountsOf(client: pg.PoolClient, entityId: string): Promise<{ parked?: string; creditable?: string }> {
  const creditable = reclassRoles('received').to;
  const { rows } = await client.query<{ role: string; account_id: string }>(
    `SELECT role, account_id FROM account_roles WHERE entity_id = $1 AND qualifier IS NULL AND role = ANY($2::text[])`,
    [entityId, [PARKED_WITHHELD_VAT_ROLE, creditable]]
  );
  const of = (role: string): string | undefined => rows.find((r) => r.role === role)?.account_id;
  return { parked: of(PARKED_WITHHELD_VAT_ROLE), creditable: of(creditable) };
}

/** What the applications of a bill stand at when another one is posted. */
interface BillStanding {
  released: Decimal.Value;
  parked: Decimal.Value;
  /** Released by those that parked nothing. */
  unparked: Decimal.Value;
  /** One of them was credited with its payment (`CREDITED_WITH_PAYMENT`). */
  early: boolean;
  undone: boolean;
}

/** THE RULE OF WHAT IS PARKED: of `amount`, released beside what `standing` says, the share the bill's CFDI withheld. */
function shareToPark(bill: { tax: string; withheld: string }, standing: BillStanding, amount: Decimal.Value, foreign: boolean): Decimal {
  const share = (released: Decimal): Decimal =>
    Decimal.min(atMinorUnit(released.times(bill.withheld).dividedBy(bill.tax)), foreign ? released : bill.withheld);
  // What the bill's earlier releases parked or, under the retired answer, left where it was.
  const settled = standing.undone
    ? share(new Decimal(standing.early ? standing.unparked : 0)).plus(standing.parked)
    : Decimal.max(share(new Decimal(standing.released)), standing.parked);
  const target = foreign ? share(new Decimal(amount)) : share(new Decimal(standing.released).plus(amount)).minus(settled);
  return Decimal.max(0, Decimal.min(target, amount));
}

/** One application of a bill that says what it parked, as its row stores it. */
export interface PostedApplication {
  id: string;
  released: string;
  parked: string;
  /** When its IVA was released and when it was undone: the moment each was written, in a text that sorts, not its accounting day. */
  postedAt: string;
  undoneAt: string | null;
}

/**
 * MNE-001-1307 · Of a bill's applications, those whose payment credited the withheld IVA at once: the retired answer
 * posted them. The evidence is each one's own: it parked nothing where `shareToPark` parks a cent or more, over what
 * the bill stood at when it was posted. So undoing another one later neither gives that evidence nor takes it away.
 * One whose 0 the rule explains too was posted under either answer, and goes with those beside it that do say: next to
 * one credited early, before or after, it cannot be told and counts as it; between payments of today it is one of them.
 */
export function applicationsCreditedAtOnce(
  bill: { tax: string; withheld: string; foreign: boolean },
  applications: readonly PostedApplication[]
): Set<string> {
  const posted = [...applications].sort((a, b) => (a.postedAt < b.postedAt ? -1 : a.postedAt > b.postedAt ? 1 : 0));
  const none = (a: PostedApplication): boolean => new Decimal(a.parked).isZero();
  /** `CREDITED_WITH_PAYMENT`, of a row already read. */
  const wholeCent = (a: PostedApplication): boolean => none(a) && new Decimal(a.released).times(bill.withheld).greaterThanOrEqualTo(new Decimal(bill.tax).times('0.01'));
  const sum = (of: readonly PostedApplication[], key: 'released' | 'parked'): Decimal => of.reduce((s, a) => s.plus(a[key]), new Decimal(0));
  const said = posted.map((a, i) => {
    if (!none(a)) return 'today';
    // NOTE: in another currency the row keeps its release at the rate of the bill, and what it parks is at that of the payment.
    if (bill.foreign) return wholeCent(a) ? 'early' : null;
    const before = posted.slice(0, i);
    const live = before.filter((x) => x.undoneAt === null || x.undoneAt > a.postedAt);
    const standing: BillStanding = {
      released: sum(live, 'released'), parked: sum(live, 'parked'), unparked: sum(live.filter(none), 'released'),
      early: before.some(wholeCent), undone: live.length < before.length,
    };
    return shareToPark(bill, standing, a.released, false).greaterThan(0) ? 'early' : null;
  });
  const beside = (i: number, step: 1 | -1): string | null => {
    let j = i + step;
    while (said[j] === null) j += step;
    return said[j] ?? null;
  };
  return new Set(posted.filter((_, i) => said[i] === 'early' || (said[i] === null && [beside(i, -1), beside(i, 1)].includes('early'))).map((a) => a.id));
}

/**
 * The lines that park the withheld share of what `credited` moved into the
 * creditable account, and the figure each application stores. One statement
 * for every bill of the event, and none more when no CFDI withheld VAT.
 *
 * NOTE: what the payments of a bill parked is always the share of all they
 * released, to the cent, so a shortfall is VAT the retired `payment_month`
 * left in 1130 (MNE-001-1307). It stays there: the next payment parks its own
 * share, not both. An undone application leaves a cent of its own behind, which
 * the next one does take; then only the rows that say so count as retired.
 *
 * NOTE: an entity whose chart has no account for the role is not refused. Its
 * payment posts as before this module and stores NULL, so a payment never
 * waits for a backfill, and the paper of the month says where the VAT is.
 */
export async function parkWithheldVat(
  client: pg.PoolClient,
  entityId: string,
  credited: readonly CreditedVat[],
  foreign: boolean
): Promise<ParkedVat> {
  const out: ParkedVat = { lines: [], byBill: new Map() };
  if (credited.length === 0) return out;
  const { rows } = await client.query<{
    id: string; tax: string; withheld: string; released: string; parked: string; unparked: string; early: boolean; undone: boolean;
  }>(
    `SELECT b.id, b.tax_amount::text AS tax, x.total_iva_retenido::text AS withheld,
            COALESCE(SUM(pa.iva_reclass_amount) FILTER (WHERE pa.unapplied_at IS NULL), 0)::text AS released,
            COALESCE(SUM(pa.withheld_vat_parked) FILTER (WHERE pa.unapplied_at IS NULL), 0)::text AS parked,
            COALESCE(SUM(pa.iva_reclass_amount) FILTER (WHERE pa.unapplied_at IS NULL AND pa.withheld_vat_parked = 0), 0)::text AS unparked,
            COALESCE(BOOL_OR(${CREDITED_WITH_PAYMENT('x.total_iva_retenido')}), false) AS early,
            COALESCE(BOOL_OR(pa.unapplied_at IS NOT NULL), false) AS undone
       FROM bills b
       JOIN xml_documents x ON lower(x.cfdi_uuid) = lower(b.cfdi_uuid) AND x.entity_id = b.entity_id AND x.total_iva_retenido > 0
       LEFT JOIN payment_applications pa ON pa.bill_id = b.id AND pa.withheld_vat_parked IS NOT NULL
      WHERE b.entity_id = $1 AND b.id = ANY($2::uuid[]) AND b.tax_amount > 0
      GROUP BY b.id, x.total_iva_retenido`,
    [entityId, credited.map((c) => c.billId)]
  );
  if (rows.length === 0) return out;
  const { parked: parkedId, creditable } = await accountsOf(client, entityId);
  for (const c of credited) {
    const bill = rows.find((r) => r.id === c.billId);
    if (!bill) continue;
    if (!parkedId || !creditable) {
      out.byBill.set(c.billId, null);
      continue;
    }
    const amount = shareToPark(bill, bill, c.amount, foreign).toFixed(4);
    out.byBill.set(c.billId, amount);
    if (new Decimal(amount).greaterThan(0)) out.lines.push(...pair({ parked: parkedId, creditable }, amount, c.billNumber, 'park'));
  }
  return out;
}

/** The mirror for an unapply: what the application's row says it parked goes back to the creditable account, which the unapply empties. */
export async function giveBackWithheldVat(client: pg.PoolClient, entityId: string, amount: string, bill: string): Promise<JeLine[]> {
  if (!new Decimal(amount).greaterThan(0)) return [];
  const { parked, creditable } = await accountsOf(client, entityId);
  if (!parked || !creditable) {
    throw new AccountingError('MISSING_ROLE_ACCOUNT', { key: 'error.MISSING_ROLE_ACCOUNT.unmapped', params: { role: PARKED_WITHHELD_VAT_ROLE } });
  }
  return pair({ parked, creditable }, amount, bill, 'giveBack');
}

/** What a release's row stores: nothing withheld is 0, and a null is the ledger having no account for the role. */
export const parkedOf = (parked: ParkedVat | undefined, billId: string): string | null => {
  const amount = parked?.byBill.get(billId);
  return amount === undefined ? '0' : amount;
};

/** What the month's entries did to the parked account. Debit positive. */
export interface ParkedVatMovement {
  /** Parked by the payments of the month. */
  parked: Decimal;
  /** Given back by the undoes of the month, zero or negative. */
  givenBack: Decimal;
  /** Taken from the parked account into the creditable one by an entry no payment posted: a person's transfer, never the month's determination. */
  transferred: Decimal;
}

/** The sources whose entries (and mirrors) move the VAT of a payment to a vendor. */
const PAYMENT_SOURCES = ['vendor_payment', 'vendor_application', 'vendor_unapplication', 'bank_check_clearing'];

/** The parked account's movements between two days, from the one layer that sums the ledger. The IVA paper ties its creditable figure out with it. */
export async function parkedVatMovement(
  client: pg.PoolClient,
  entityId: string,
  from: string,
  to: string
): Promise<ParkedVatMovement> {
  const out: ParkedVatMovement = { parked: new Decimal(0), givenBack: new Decimal(0), transferred: new Decimal(0) };
  const { parked, creditable } = await accountsOf(client, entityId);
  if (!parked || !creditable) return out;
  const range = { since: from, asOf: to, client };
  for (const e of await queryEntryMovementsOnAccount(entityId, parked, { ...range, onlySourceTypes: PAYMENT_SOURCES })) {
    const way = new Decimal(e.amount).isNegative() ? 'givenBack' : 'parked';
    out[way] = out[way].plus(e.amount);
  }
  const taken = new Map(
    (await queryEntryMovementsOnAccount(entityId, parked, { ...range, excludeSourceTypes: [...PAYMENT_SOURCES, IVA_SETTLEMENT_SOURCE] }))
      .filter((e) => new Decimal(e.amount).isNegative()).map((e) => [e.journal_entry_id, e.amount])
  );
  if (taken.size === 0) return out;
  for (const e of await queryEntryMovementsOnAccount(entityId, creditable, { client, entryIds: [...taken.keys()] })) {
    out.transferred = out.transferred.plus(Decimal.max(0, Decimal.min(e.amount, new Decimal(taken.get(e.journal_entry_id) ?? '0').negated())));
  }
  return out;
}
