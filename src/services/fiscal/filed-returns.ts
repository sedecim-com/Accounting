import Decimal from 'decimal.js';
import type pg from 'pg';
import { query, withTransaction } from '../../database/connection.js';
import type { EntityScope } from '../../database/scope.js';
import type { MessageParams, TranslationKey } from '../../i18n/index.js';
import { isRealCalendarDate } from '../../utils/calendar-date.js';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors.js';

// ============================================================
// THE RECORD OF FILED RETURNS: ITS WRITER AND ITS READER (#308 · MNE-001-576)
//
// Migration 337 keeps one append-only row per return a person filed with the
// SAT, and one per earlier balance in favour that return credited. This
// module is the only door to them, on the pattern of 166's service:
//
//   · recordFiledReturn writes a monthly IVA return and its credits, or any
//     other monthly return: the provisional ISR, the withholdings remitted,
//     the IEPS, the DIOT or the electronic accounting (MNE-001-912), in ONE
//     transaction. Its two doors are `filing record`
//     and, for an amended return, `filing correct` (MNE-001-629). Only the
//     IVA credits an earlier balance (LIVA art. 6): on the others a credit
//     is refused by key.
//   · A remittance of withholdings (migration 408) states how much of its
//     amount payable is IVA withheld, and leaves no balance in favour: LIVA
//     art. 1o.-A remits it with no credit, offset or reduction against it.
//   · The DIOT and the electronic accounting inform: they state no amount, no
//     capture line and no payment.
//   · filedReturnInForce reads the last link of a period's chain: an amended
//     return («complementaria», CFF art. 32) replaces the one before it, and
//     the return in force is the one nobody replaces.
//   · listFiledReturns (MNE-001-1265) lists the returns of a year, those in
//     force and those an amendment replaced, for one or several entities.
//   · filedChainOf (#1321) reads, for the obligations of a month, what the
//     chain says as a whole: when its first return was filed and what all of
//     them paid.
//   · balancesInFavorBefore (MNE-001-386) reads, for the IVA workpaper, each
//     earlier balance and what was already credited, compensated or asked
//     back from it.
//   · recordBalanceUse (MNE-001-630) writes what a person did with a balance
//     outside the return that credits it: asked it back or offset it. Its
//     door is `filing balance record`.
//   · provisionalPaymentsBefore (MNE-001-912) reads, for the ISR workpaper,
//     the provisional ISR returns in force of the earlier months of the same
//     fiscal year (LISR art. 14 fr. III), with what their chains record paid.
//   · withholdingsRemittedIn (MNE-001-909) reads, for the IVA workpaper and
//     the DIOT, the remittance of withholdings in force of one month, with
//     what its chain records paid (LIVA art. 5o. fr. IV).
//
// THE RULES ARE SAID BY KEY, in en and es, before Postgres says them as a
// constraint name: dates that are not days, a return filed before its month
// ends, a payment before the filing, an amount payable together with a
// balance in favour, more than two decimals. Two rules between rows that the
// schema cannot hold are this module's: an amendment is filed on or after
// the day of the return it replaces, and a credit (LIVA art. 6) comes from a
// return of an EARLIER month that left a balance in favour. The three UNIQUE
// violations (the acknowledgement, the period's original, the replaced
// return) are a race the pre-checks cannot close, so they are put into words
// when Postgres raises them.
//
// AN AMENDMENT THAT DROPS A CREDIT IS WARNED ABOUT, NOT REFUSED (MNE-001-749).
// An amended return states every credit again (CFF art. 32), so a credit the
// person forgot frees its balance. The writer compares, by source month, the
// credits of the amendment with those of the return it replaces, read by the
// same lookup that names that return, and hands back each month left out or
// lowered: dropping a credit may be exactly what the amendment corrects.
//
// A CREDIT TAKES NO MORE THAN IS LEFT (MNE-001-613, LIVA art. 6). Inside the
// transaction that writes, the writer runs once the query of
// balancesInFavorBefore, the workpaper's reader, and refuses a credit above
// what its source period still holds after the returns in force of other
// periods, the compensations and a refund request. An amendment that lowers a balance below what others
// already used is refused too, naming them: the later returns are amended
// first (CFF art. 32). Every write of an entity's record of one tax takes the
// advisory lock `filed_tax_returns:<entity>:<obligation>` first, so two
// filings that credit one balance run one after the other; recordBalanceUse,
// the writer of tax_balance_uses, takes the same lock. The cap at the
// month's tax payable stays the workpaper's (prior-balance.ts): this writer
// records what was filed and does not know that tax.
//
// WHAT EACH TAX LETS A PERSON DO WITH A BALANCE (MNE-001-630) is BALANCE_USES,
// each refusal with its article. The IVA is asked back whole or credited, and
// never offset (LIVA art. 6). A provisional ISR balance is offset (CFF art.
// 23) and not asked back before the annual return (CFF art. 22). The IEPS is
// offset, and only some exporters may ask it back (LIEPS art. 5), which the
// record cannot tell.
//
// ONE OPERATION NUMBER SERVES SEVERAL OBLIGATIONS ONLY WHEN THEY ARE ONE
// SUBMISSION (migration 408). The SAT's monthly return may declare IVA, ISR,
// withholdings and IEPS together. A number that another obligation of the
// entity already holds is therefore refused until the person says it is the
// same submission (`sameSubmission`), and then it has to carry that
// submission's month, filing date and capture line. Saying so for a number
// nobody holds is refused too: one of the two was mistyped. The DIOT and the
// electronic accounting are sent apart, so they never share a number. Writes
// of one number take the lock `filed_tax_returns:<entity>:number:<number>`
// after the obligation's.
//
// The entity and the user are bound inside each statement to the scope's
// tenant, so a foreign entity answers 404, never null and never a row.
// ============================================================

export type FiledReturnObligation = 'iva_monthly' | 'isr_provisional' | 'withholdings' | 'ieps_monthly' | 'diot' | 'e_accounting';

/** One earlier balance in favour the return credited, named by its acknowledgement. */
export interface FiledReturnCreditInput {
  /** The operation number of the return that generated the balance. */
  sourceAcknowledgement: string;
  /** Decimal string above zero, up to two places. */
  amount: string;
}

export interface FiledReturnFiling {
  /** The monthly IVA return, or one that credits no balance (MNE-001-912). */
  obligation: FiledReturnObligation;
  /** The month the return covers, YYYY-MM. */
  period: string;
  /** YYYY-MM-DD, after the month ends. */
  filedOn: string;
  /** The operation number on the SAT's acknowledgement («número de operación del acuse»). */
  acknowledgementNumber: string;
  /** The payment reference («línea de captura»), when the return has something to pay. */
  captureLine?: string;
  /** Decimal strings, zero or more, up to two places; never both above zero. Default 0. */
  amountPayable?: string;
  balanceInFavor?: string;
  /** Withholdings only, and always there: how much of `amountPayable` is IVA withheld (LIVA art. 1o.-A), 0 when none. */
  withheldVatPayable?: string;
  /** What was paid with this return's capture line, and when: both or neither. */
  amountPaid?: string;
  paidOn?: string;
  /** True when another obligation already recorded was declared in this same submission, under the same operation number. */
  sameSubmission?: boolean;
  /** Set for an amended return: the acknowledgement of the return in force it replaces. */
  replacesAcknowledgement?: string;
  credits?: FiledReturnCreditInput[];
  /** A user of the scope's tenant; any other answers 404. */
  recordedBy?: string;
}

export interface FiledReturnCredit {
  sourceAcknowledgement: string;
  /** YYYY-MM */
  sourcePeriod: string;
  amount: string;
}

export interface FiledReturn {
  id: string;
  obligation: FiledReturnObligation;
  /** YYYY-MM */
  period: string;
  returnType: 'original' | 'amended';
  replacesAcknowledgement: string | null;
  filedOn: string;
  acknowledgementNumber: string;
  captureLine: string | null;
  amountPayable: string;
  balanceInFavor: string;
  /** How much of `amountPayable` is IVA withheld; null on a return that is not a remittance of withholdings. */
  withheldVatPayable: string | null;
  amountPaid: string | null;
  paidOn: string | null;
  recordedAt: string;
  credits: FiledReturnCredit[];
}

const OBLIGATIONS: readonly FiledReturnObligation[] =
  ['iva_monthly', 'isr_provisional', 'withholdings', 'ieps_monthly', 'diot', 'e_accounting'];
/** The returns that inform and pay nothing (the CHECK of migration 408). Each is a submission of its own. */
export const INFORMATIVE_OBLIGATIONS: readonly FiledReturnObligation[] = ['diot', 'e_accounting'];
const ISO_MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
/** DECIMAL(19,2): seventeen digits before the point and two after (migration 337). */
const AMOUNT = /^\d{1,17}(\.\d{1,2})?$/;

/** The UNIQUE constraints of migrations 337 and 408 a filing can break, and the key that says each. */
const UNIQUE_KEYS: Readonly<Record<string, TranslationKey>> = {
  filed_tax_return_acknowledgement_once: 'filed_return.acknowledgement_taken',
  filed_tax_return_one_original: 'filed_return.original_exists',
  filed_tax_return_replaced_once: 'filed_return.already_replaced',
};

/** A return already recorded that the filing names, as the lookup reads it, with the credits it took. */
interface Referenced {
  id: string;
  acknowledgementNumber: string;
  period: string;
  filedOn: string;
  balanceInFavor: string;
  credits: FiledReturnCredit[];
}

/** MNE-001-749 · a source month the replaced return credited more of than its amendment does. Two decimals. */
export interface CreditLeftOut {
  /** YYYY-MM */
  sourcePeriod: string;
  /** The acknowledgement (or acknowledgements) of that month the replaced return credited. */
  sourceAcknowledgement: string;
  replaced: string;
  amended: string;
}

/** What recordFiledReturn wrote, and, for an amendment, the credits it left out or lowered. */
export interface RecordedReturn extends FiledReturn {
  creditsLeftOut: CreditLeftOut[];
}

/**
 * MNE-001-749 · each source month whose credit `amended` lowers or leaves out
 * against `replaced`, oldest first. By month, not by acknowledgement:
 * crediting the amended return of a month instead of its original draws on
 * the same balance.
 */
export function creditsLeftOut(
  replaced: readonly FiledReturnCredit[], amended: readonly FiledReturnCredit[]
): CreditLeftOut[] {
  const sum = (list: readonly FiledReturnCredit[], period: string): Decimal =>
    list.filter((x) => x.sourcePeriod === period).reduce((acc, x) => acc.plus(x.amount), new Decimal(0));
  return [...new Set(replaced.map((x) => x.sourcePeriod))].sort().flatMap((period) => {
    const before = sum(replaced, period);
    const now = sum(amended, period);
    if (now.greaterThanOrEqualTo(before)) return [];
    const acks = [...new Set(replaced.filter((x) => x.sourcePeriod === period).map((x) => x.sourceAcknowledgement))];
    return [{ sourcePeriod: period, sourceAcknowledgement: acks.join(', '), replaced: before.toFixed(2), amended: now.toFixed(2) }];
  });
}

/**
 * Records one filed return and the earlier balances it credited, in one
 * transaction: the caller's when `client` is given, a new one otherwise.
 * Never overwrites: an amended return is a new row that names the one in
 * force it replaces.
 */
export async function recordFiledReturn(
  scope: EntityScope,
  filing: FiledReturnFiling,
  client?: pg.PoolClient
): Promise<RecordedReturn> {
  assertFiling(filing);
  const write = (c: pg.PoolClient) => writeFiling(c, scope, filing);
  return client ? write(client) : withTransaction(write);
}

/**
 * The return in force of a period: the link of its chain that no amended
 * return replaces, with the credits it took. Null when the entity recorded
 * nothing for that period. An entity outside the scope's tenant answers 404,
 * never null.
 */
export async function filedReturnInForce(
  scope: EntityScope,
  obligation: FiledReturnObligation,
  period: string,
  client?: pg.PoolClient
): Promise<FiledReturn | null> {
  if (!OBLIGATIONS.includes(obligation)) {
    throw invalid('obligation', 'filed_return.obligation_invalid', { value: obligation, obligations: OBLIGATIONS.join(', ') });
  }
  assertPeriod(period);
  const r = await run(client)<Partial<FiledReturn>>(
    `SELECT t.* FROM legal_entities le
       LEFT JOIN LATERAL (
         ${RETURN_SELECT}
          WHERE r.entity_id = le.id AND r.obligation = $3 AND r.period = $4::date
            AND NOT EXISTS (SELECT 1 FROM filed_tax_returns n WHERE n.replaces_return_id = r.id)
          LIMIT 1
       ) t ON true
      WHERE le.id = $1 AND le.tenant_id = $2`,
    [scope.entityId, scope.tenantId, obligation, `${period}-01`]
  );
  if (r.rows.length === 0) throw new NotFoundError('Entity', scope.entityId);
  const row = r.rows[0];
  return row.id ? (row as FiledReturn) : null;
}

/** A return of the list: whose it is, and the return that took its place. */
export interface ListedReturn extends FiledReturn {
  entityId: string;
  entityName: string;
  /** Null on the return in force. */
  replacedByAcknowledgement: string | null;
}

/**
 * Every return recorded for the months of `year` by these entities, by
 * entity, obligation and month, each chain in the order it was filed. The
 * entities are the caller's: one outside the tenant gives no row.
 */
export async function listFiledReturns(
  tenantId: string,
  entityIds: readonly string[],
  year: number,
  obligation?: FiledReturnObligation
): Promise<ListedReturn[]> {
  const { rows } = await query<ListedReturn>(
    `SELECT le.id AS "entityId", le.name AS "entityName", t.*, n.acknowledgement_number AS "replacedByAcknowledgement"
       FROM legal_entities le
      CROSS JOIN LATERAL (
        ${RETURN_SELECT}
         WHERE r.entity_id = le.id AND r.period >= make_date($3::int, 1, 1) AND r.period < make_date($3::int + 1, 1, 1)
           AND ($4::text IS NULL OR r.obligation = $4)
      ) t
       JOIN filed_tax_returns o ON o.id = t.id
       LEFT JOIN filed_tax_returns n ON n.replaces_return_id = t.id
      WHERE le.id = ANY($1::uuid[]) AND le.tenant_id = $2
      ORDER BY le.name, le.id, t.obligation, t.period, o.seq`,
    [entityIds, tenantId, year, obligation ?? null]
  );
  return rows;
}

/**
 * The months (YYYY-MM) of an obligation whose return in force was filed before
 * `before`, each with the day it was filed (MNE-001-1308): the months whose
 * paper was read by the rule in force until then. An amended return filed
 * since takes its month out of the list.
 */
export async function monthsFiledBefore(
  client: pg.PoolClient, entityId: string, obligation: FiledReturnObligation, before: string
): Promise<Map<string, string>> {
  const { rows } = await client.query<{ month: string; filed_on: string }>(
    `SELECT to_char(r.period, 'YYYY-MM') AS month, r.filed_on::text AS filed_on FROM filed_tax_returns r
      WHERE r.entity_id = $1 AND r.obligation = $2 AND r.filed_on < $3::date
        AND NOT EXISTS (SELECT 1 FROM filed_tax_returns n WHERE n.replaces_return_id = r.id)`,
    [entityId, obligation, before]
  );
  return new Map(rows.map((r) => [r.month, r.filed_on]));
}

/** What the whole chain of a month says that its return in force alone does not. */
export interface FiledChain {
  /** The first return of the month: the day it was filed says whether the month was filed in time. */
  firstFiledOn: string;
  firstAcknowledgement: string;
  firstAmountPayable: string;
  /** Each payment a return of the chain records with its own capture line, oldest first. */
  payments: Array<{ on: string; amount: string }>;
  /** Their sum, two decimals. */
  amountPaid: string;
}

/**
 * The chain of a month, original and amendments: an amendment is filed after
 * the due day by nature and pays only the difference, so neither lateness nor
 * the payment is read from the return in force alone. Null when the entity
 * recorded nothing for the month, or is not of the scope's tenant.
 */
export async function filedChainOf(
  scope: EntityScope,
  obligation: FiledReturnObligation,
  period: string,
  client?: pg.PoolClient
): Promise<FiledChain | null> {
  assertPeriod(period);
  const r = await run(client)<Pick<FiledReturn, 'filedOn' | 'acknowledgementNumber' | 'amountPayable' | 'amountPaid' | 'paidOn'>>(
    `${RETURN_SELECT}
       JOIN legal_entities le ON le.id = r.entity_id AND le.tenant_id = $2
      WHERE r.entity_id = $1 AND r.obligation = $3 AND r.period = $4::date
      ORDER BY r.seq`,
    [scope.entityId, scope.tenantId, obligation, `${period}-01`]
  );
  const first = r.rows[0];
  if (!first) return null;
  const payments = r.rows
    .flatMap((x) => (x.paidOn !== null && x.amountPaid !== null ? [{ on: x.paidOn, amount: x.amountPaid }] : []))
    .sort((a, b) => a.on.localeCompare(b.on));
  return {
    firstFiledOn: first.filedOn, firstAcknowledgement: first.acknowledgementNumber,
    firstAmountPayable: first.amountPayable, payments,
    amountPaid: payments.reduce((sum, x) => sum.plus(x.amount), new Decimal(0)).toFixed(2),
  };
}

/** An earlier period's balance in favour, with what the record says was already done with it. */
export interface BalanceInFavorSource {
  /** The return in force of that period. */
  acknowledgementNumber: string;
  /** YYYY-MM */
  period: string;
  filedOn: string;
  balanceInFavor: string;
  /** Credited by the returns in force of every period but the one being prepared. */
  credited: string;
  compensated: string;
  refundRequested: string;
}

/**
 * The balances in favour of the periods before `period`, oldest first: the
 * return in force of each, with what the returns in force of OTHER periods
 * credited from its chain and what was compensated or asked as a refund.
 * Summed by the source period, not the source row: a credit taken from a
 * return later amended still draws on that period's balance. A replaced
 * return's credits do not count: its amendment restates its own. What is
 * still available, and the cap, are the workpaper's (prior-balance.ts).
 * A foreign entity answers 404, never an empty list.
 */
export async function balancesInFavorBefore(
  scope: EntityScope,
  obligation: FiledReturnObligation,
  period: string,
  client?: pg.PoolClient
): Promise<BalanceInFavorSource[]> {
  assertPeriod(period);
  return readBalances(scope, obligation, period, false, client);
}

/** The remittance of withholdings in force of one month, with what its chain records paid. Amounts in two decimals. */
export interface WithholdingsRemitted {
  acknowledgementNumber: string;
  /** Everything the return remits, ISR and VAT. */
  amountPayable: string;
  /** The part of it that is VAT withheld to vendors. */
  withheldVatPayable: string;
  /** What every return of the month's chain records paid with its own capture line. */
  amountPaid: string;
}

/** Null when the entity recorded no remittance for that month. A foreign entity answers 404, never null. */
export async function withholdingsRemittedIn(
  scope: EntityScope,
  period: string,
  client?: pg.PoolClient
): Promise<WithholdingsRemitted | null> {
  assertPeriod(period);
  const r = await run(client)<Partial<WithholdingsRemitted>>(
    `SELECT r.acknowledgement_number AS "acknowledgementNumber", r.amount_payable::text AS "amountPayable",
            r.withheld_vat_payable::text AS "withheldVatPayable",
            (SELECT COALESCE(SUM(c.amount_paid), 0)::numeric(19,2)::text FROM filed_tax_returns c
              WHERE c.entity_id = le.id AND c.obligation = 'withholdings' AND c.period = $3::date) AS "amountPaid"
       FROM legal_entities le
       LEFT JOIN filed_tax_returns r ON r.entity_id = le.id AND r.obligation = 'withholdings' AND r.period = $3::date
             AND NOT EXISTS (SELECT 1 FROM filed_tax_returns n WHERE n.replaces_return_id = r.id)
      WHERE le.id = $1 AND le.tenant_id = $2`,
    [scope.entityId, scope.tenantId, `${period}-01`]
  );
  if (r.rows.length === 0) throw new NotFoundError('Entity', scope.entityId);
  return r.rows[0].acknowledgementNumber ? (r.rows[0] as WithholdingsRemitted) : null;
}

/** A provisional ISR return in force of an earlier month of the year, with what its chain records paid. */
export interface ProvisionalPaymentFiled {
  acknowledgementNumber: string;
  /** YYYY-MM */
  period: string;
  filedOn: string;
  /** The payment the return in force determined: the whole month, an amendment states it again. */
  amountPayable: string;
  /** What every return of the month's chain records paid with its own capture line, two decimals. */
  amountPaid: string;
}

/**
 * The provisional ISR returns in force of the months of `period`'s fiscal
 * year before it, oldest first (LISR art. 14 fr. III: the payments of the
 * same year made before). A month's chain is every return of that month, so
 * what an original and its amendment each paid adds up. A foreign entity
 * answers 404, never an empty list.
 */
export async function provisionalPaymentsBefore(
  scope: EntityScope,
  period: string,
  client?: pg.PoolClient
): Promise<ProvisionalPaymentFiled[]> {
  assertPeriod(period);
  const r = await run(client)<Partial<ProvisionalPaymentFiled>>(
    `WITH chain AS (
       SELECT r.* FROM filed_tax_returns r
        WHERE r.entity_id = $1 AND r.obligation = 'isr_provisional'
          AND r.period >= date_trunc('year', $3::date)::date AND r.period < $3::date
     ), paid AS (
       SELECT c.period, SUM(c.amount_paid) AS amount FROM chain c GROUP BY c.period
     ), in_force AS (
       SELECT c.entity_id, c.acknowledgement_number AS "acknowledgementNumber",
              to_char(c.period, 'YYYY-MM') AS period, to_char(c.filed_on, 'YYYY-MM-DD') AS "filedOn",
              c.amount_payable::text AS "amountPayable", COALESCE(p.amount, 0)::numeric(19,2)::text AS "amountPaid"
         FROM chain c JOIN paid p ON p.period = c.period
        WHERE NOT EXISTS (SELECT 1 FROM filed_tax_returns n WHERE n.replaces_return_id = c.id)
     )
     SELECT x."acknowledgementNumber", x.period, x."filedOn", x."amountPayable", x."amountPaid"
       FROM legal_entities le LEFT JOIN in_force x ON x.entity_id = le.id
      WHERE le.id = $1 AND le.tenant_id = $2
      ORDER BY x.period`,
    [scope.entityId, scope.tenantId, `${period}-01`]
  );
  if (r.rows.length === 0) throw new NotFoundError('Entity', scope.entityId);
  return r.rows.filter((x) => x.acknowledgementNumber) as ProvisionalPaymentFiled[];
}

/** What a balance still holds to credit, never below zero (LIVA art. 6, CFF art. 23). */
export function availableOf(s: BalanceInFavorSource): Decimal {
  if (new Decimal(s.refundRequested).greaterThan(0)) return new Decimal(0);
  return Decimal.max(new Decimal(s.balanceInFavor).minus(s.credited).minus(s.compensated), 0);
}

/**
 * The reader's query. `including` also returns `period`'s own row, with what
 * the returns in force of other periods took from it: the use an amendment
 * of that period must still cover.
 */
async function readBalances(
  scope: EntityScope,
  obligation: FiledReturnObligation,
  period: string,
  including: boolean,
  client?: pg.PoolClient
): Promise<BalanceInFavorSource[]> {
  const r = await run(client)<Partial<BalanceInFavorSource>>(
    `WITH in_force AS (
       SELECT r.* FROM filed_tax_returns r
        WHERE r.entity_id = $1 AND r.obligation = $3
          AND NOT EXISTS (SELECT 1 FROM filed_tax_returns n WHERE n.replaces_return_id = r.id)
     ), credited AS (
       SELECT c.source_period, SUM(c.amount) AS amount FROM filed_tax_return_credits c
         JOIN in_force f ON f.id = c.return_id
        WHERE f.period <> $4::date GROUP BY c.source_period
     ), used AS (
       SELECT u.source_period, SUM(u.amount) FILTER (WHERE u.kind = 'compensation') AS compensated,
              SUM(u.amount) FILTER (WHERE u.kind = 'refund_request') AS refund
         FROM tax_balance_uses u WHERE u.entity_id = $1 AND u.obligation = $3 GROUP BY u.source_period
     ), sources AS (
       SELECT s.entity_id, s.acknowledgement_number AS "acknowledgementNumber",
              to_char(s.period, 'YYYY-MM') AS period, to_char(s.filed_on, 'YYYY-MM-DD') AS "filedOn",
              s.balance_in_favor::text AS "balanceInFavor", COALESCE(cr.amount, 0)::numeric(19,2)::text AS credited,
              COALESCE(us.compensated, 0)::numeric(19,2)::text AS compensated,
              COALESCE(us.refund, 0)::numeric(19,2)::text AS "refundRequested"
         FROM in_force s
         LEFT JOIN credited cr ON cr.source_period = s.period
         LEFT JOIN used us ON us.source_period = s.period
        WHERE (s.period < $4::date OR ($5::boolean AND s.period = $4::date))
          AND (s.balance_in_favor > 0 OR cr.amount > 0 OR us.compensated > 0 OR us.refund > 0)
     )
     SELECT x."acknowledgementNumber", x.period, x."filedOn", x."balanceInFavor", x.credited, x.compensated,
            x."refundRequested"
       FROM legal_entities le LEFT JOIN sources x ON x.entity_id = le.id
      WHERE le.id = $1 AND le.tenant_id = $2
      ORDER BY x.period`,
    [scope.entityId, scope.tenantId, obligation, `${period}-01`, including]
  );
  if (r.rows.length === 0) throw new NotFoundError('Entity', scope.entityId);
  return r.rows.filter((x) => x.acknowledgementNumber) as BalanceInFavorSource[];
}

/** What was done with a balance in favour, apart from crediting it in a later return. */
export type BalanceUseInput = {
  obligation: FiledReturnObligation;
  /** The operation number of the return in force that left the balance. */
  sourceAcknowledgement: string;
  /** YYYY-MM-DD: the day the refund was asked, or the offset filed. */
  usedOn: string;
  /** The number of the refund request, or of the return the offset was stated in. */
  reference: string;
  /** A user of the scope's tenant; any other answers 404. */
  recordedBy?: string;
} & (
  /** A refund is of everything left, so it takes no amount. */
  | { kind: 'refund_request' }
  /** The amount offset, as the balance states it (before the update of CFF art. 17-A), and the month whose tax it paid, YYYY-MM. */
  | { kind: 'compensation'; amount: string; offsetPeriod: string }
);

export interface RecordedBalanceUse {
  id: string;
  sourceAcknowledgement: string;
  /** YYYY-MM */
  sourcePeriod: string;
  amount: string;
  recordedAt: string;
  /** What the balance still holds after this use. */
  left: string;
}

/** The uses each tax allows, and the refusal of the other one. A tax not here leaves no balance in favour. */
const BALANCE_USES: Readonly<Partial<Record<FiledReturnObligation, Partial<Record<BalanceUseInput['kind'], TranslationKey>>>>> = {
  iva_monthly: { compensation: 'filed_return.use_iva_not_offset' },
  isr_provisional: { refund_request: 'filed_return.use_provisional_not_refunded' },
  ieps_monthly: {},
};

/**
 * Records that a balance in favour was asked back or offset: one row that is
 * never edited, in the caller's transaction when `client` is given. The
 * amount of a refund is everything the balance holds, and an offset takes no
 * more than that. A retry is refused, never written twice.
 */
export async function recordBalanceUse(
  scope: EntityScope,
  use: BalanceUseInput,
  client?: pg.PoolClient
): Promise<RecordedBalanceUse> {
  assertBalanceUse(use);
  const write = (c: pg.PoolClient) => writeBalanceUse(c, scope, use);
  return client ? write(client) : withTransaction(write);
}

function assertBalanceUse(use: BalanceUseInput): void {
  const refused = BALANCE_USES[use.obligation];
  if (!refused) throw invalid('obligation', 'filed_return.use_obligation_without_balance', { obligation: use.obligation });
  const refusal = refused[use.kind];
  if (refusal) throw invalid('kind', refusal, {});
  if (use.sourceAcknowledgement.trim() === '') throw invalid('sourceAcknowledgement', 'filed_return.acknowledgement_required', {});
  if (use.reference.trim() === '') throw invalid('reference', 'filed_return.use_reference_blank', {});
  if (!isRealCalendarDate(use.usedOn)) throw invalid('usedOn', 'filed_return.use_day_invalid', { value: use.usedOn });
  if (use.kind === 'compensation') {
    assertAmount('amount', use.amount);
    if (Number(use.amount) === 0) throw invalid('amount', 'filed_return.use_amount_not_positive', {});
    assertPeriod(use.offsetPeriod);
  }
}

async function writeBalanceUse(c: pg.PoolClient, scope: EntityScope, use: BalanceUseInput): Promise<RecordedBalanceUse> {
  const acknowledgement = use.sourceAcknowledgement.trim();
  const reference = use.reference.trim();
  const lookup = await c.query<{ entityFound: boolean; userFound: boolean; period: string | null }>(
    `SELECT EXISTS (SELECT 1 FROM legal_entities WHERE id = $1 AND tenant_id = $2) AS "entityFound",
            ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM users WHERE id = $3::uuid AND tenant_id = $2)) AS "userFound",
            (SELECT to_char(r.period, 'YYYY-MM') FROM filed_tax_returns r
               JOIN legal_entities le ON le.id = r.entity_id AND le.tenant_id = $2
              WHERE r.entity_id = $1 AND r.obligation = $4 AND r.acknowledgement_number = $5) AS period`,
    [scope.entityId, scope.tenantId, use.recordedBy ?? null, use.obligation, acknowledgement]
  );
  const { entityFound, userFound, period } = lookup.rows[0];
  if (!entityFound) throw new NotFoundError('Entity', scope.entityId);
  if (!userFound) throw new NotFoundError('User', use.recordedBy);
  if (period === null) throw invalid('sourceAcknowledgement', 'filed_return.use_source_unknown', { acknowledgement });

  // From here on no other filing or use of this tax can change what is read.
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [`filed_tax_returns:${scope.entityId}:${use.obligation}`]);
  const source = (await filedReturnInForce(scope, use.obligation, period, c))!;
  if (source.acknowledgementNumber !== acknowledgement) {
    throw invalid('sourceAcknowledgement', 'filed_return.use_source_replaced',
      { acknowledgement, inForce: source.acknowledgementNumber, period });
  }
  if (Number(source.balanceInFavor) === 0) throw invalid('sourceAcknowledgement', 'filed_return.use_no_balance', { acknowledgement });
  if (use.usedOn < source.filedOn) {
    throw invalid('usedOn', 'filed_return.use_before_filed', { usedOn: use.usedOn, acknowledgement, filedOn: source.filedOn });
  }
  const offsetPeriod = use.kind === 'compensation' ? use.offsetPeriod : null;
  if (offsetPeriod !== null) assertOffsetPeriod(use, offsetPeriod, period);

  const taken = await c.query(
    `SELECT 1 FROM tax_balance_uses
      WHERE entity_id = $1 AND obligation = $2 AND kind = 'compensation' AND source_period = $3::date
        AND offset_period = $4::date AND reference = $5`,
    [scope.entityId, use.obligation, `${period}-01`, offsetPeriod && `${offsetPeriod}-01`, reference]
  );
  if (taken.rows.length > 0) {
    throw new ConflictError({ key: 'filed_return.use_already_recorded', params: { acknowledgement, offsetPeriod: offsetPeriod!, reference } });
  }
  // The row is there: the return in force of this month left a balance.
  const balance = (await readBalances(scope, use.obligation, period, true, c)).find((x) => x.period === period)!;
  if (Number(balance.refundRequested) > 0) throw invalid('sourceAcknowledgement', 'filed_return.use_already_refunded', { acknowledgement, period });
  const available = availableOf(balance);
  const used = new Decimal(balance.credited).plus(balance.compensated);
  if (use.kind === 'refund_request' && use.obligation === 'iva_monthly' && used.greaterThan(0)) {
    throw invalid('sourceAcknowledgement', 'filed_return.use_refund_not_whole',
      { acknowledgement, balance: balance.balanceInFavor, used: used.toFixed(2) });
  }
  const amount = use.kind === 'compensation' ? new Decimal(use.amount) : available;
  if (amount.greaterThan(available) || available.isZero()) {
    throw invalid('amount', 'filed_return.use_above_available',
      {
        acknowledgement, period, available: available.toFixed(2),
        requested: use.kind === 'compensation' ? amount.toFixed(2) : balance.balanceInFavor,
      });
  }

  const ins = await c.query<{ id: string; recordedAt: string }>(
    `INSERT INTO tax_balance_uses
       (entity_id, obligation, kind, source_return_id, source_period, used_on, amount, reference, offset_period, recorded_by)
     SELECT le.id, $3, $4, $5::uuid, $6::date, $7::date, $8::numeric, $9, $10::date, $11::uuid
       FROM legal_entities le WHERE le.id = $1 AND le.tenant_id = $2
     RETURNING id, to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"`,
    [scope.entityId, scope.tenantId, use.obligation, use.kind, source.id, `${period}-01`, use.usedOn, amount.toFixed(2),
     reference, offsetPeriod && `${offsetPeriod}-01`, use.recordedBy ?? null]
  );
  if (ins.rows.length !== 1) throw new NotFoundError('Entity', scope.entityId);
  return {
    ...ins.rows[0], sourceAcknowledgement: acknowledgement, sourcePeriod: period, amount: amount.toFixed(2),
    left: available.minus(amount).toFixed(2),
  };
}

/** An offset pays another month's tax, in or after the return of that month; the IEPS, only a later month's (LIEPS art. 5). */
function assertOffsetPeriod(use: BalanceUseInput, offsetPeriod: string, sourcePeriod: string): void {
  if (offsetPeriod === sourcePeriod || (use.obligation === 'ieps_monthly' && offsetPeriod < sourcePeriod)) {
    throw invalid('offsetPeriod', 'filed_return.use_offset_not_later', { offsetPeriod, sourcePeriod });
  }
  if (use.usedOn < dayAfterPeriod(offsetPeriod)) {
    throw invalid('usedOn', 'filed_return.use_before_offset_month_ends',
      { usedOn: use.usedOn, offsetPeriod, earliest: dayAfterPeriod(offsetPeriod) });
  }
}

async function writeFiling(c: pg.PoolClient, scope: EntityScope, f: FiledReturnFiling): Promise<RecordedReturn> {
  const credits = (f.credits ?? []).map((x) => ({ ack: x.sourceAcknowledgement.trim(), amount: x.amount }));
  const replaces = f.replacesAcknowledgement?.trim();
  const own = f.acknowledgementNumber.trim();
  const named = [...new Set([own, ...credits.map((x) => x.ack), ...(replaces ? [replaces] : [])])];

  // Who and what the filing names, read in the same transaction it is written
  // in. Filed rows never change, so what is read here stays true.
  const lookup = await c.query<{ entityFound: boolean; userFound: boolean; refs: Referenced[] }>(
    `SELECT EXISTS (SELECT 1 FROM legal_entities WHERE id = $1 AND tenant_id = $2) AS "entityFound",
            ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM users WHERE id = $3::uuid AND tenant_id = $2)) AS "userFound",
            COALESCE((
              SELECT json_agg(json_build_object(
                       'id', r.id, 'acknowledgementNumber', r.acknowledgement_number,
                       'period', to_char(r.period, 'YYYY-MM'), 'filedOn', to_char(r.filed_on, 'YYYY-MM-DD'),
                       'balanceInFavor', r.balance_in_favor::text, 'credits', ${CREDITS_OF_R}))
                FROM filed_tax_returns r
                JOIN legal_entities le ON le.id = r.entity_id AND le.tenant_id = $2
               WHERE r.entity_id = $1 AND r.obligation = $4 AND r.acknowledgement_number = ANY($5::text[])
            ), '[]'::json) AS refs`,
    [scope.entityId, scope.tenantId, f.recordedBy ?? null, f.obligation, named]
  );
  const found = lookup.rows[0];
  if (!found?.entityFound) throw new NotFoundError('Entity', scope.entityId);
  if (!found.userFound) throw new NotFoundError('User', f.recordedBy);
  const byAck = new Map(found.refs.map((x) => [x.acknowledgementNumber, x]));

  let replaced: Referenced | undefined;
  if (replaces) {
    replaced = byAck.get(replaces);
    if (!replaced) {
      throw invalid('replacesAcknowledgement', 'filed_return.replaced_unknown', { acknowledgement: replaces });
    }
    if (replaced.period !== f.period) {
      throw invalid('replacesAcknowledgement', 'filed_return.replaced_other_period',
        { acknowledgement: replaces, replacedPeriod: replaced.period, period: f.period });
    }
    if (f.filedOn < replaced.filedOn) {
      throw invalid('filedOn', 'filed_return.amended_before_replaced',
        { filedOn: f.filedOn, acknowledgement: replaces, replacedFiledOn: replaced.filedOn });
    }
  }
  const sources = credits.map((x, i) => {
    const field = `credits[${i}].sourceAcknowledgement`;
    const source = byAck.get(x.ack);
    if (!source) throw invalid(field, 'filed_return.credit_source_unknown', { acknowledgement: x.ack });
    if (source.period >= f.period) {
      throw invalid(field, 'filed_return.credit_source_not_earlier',
        { acknowledgement: x.ack, sourcePeriod: source.period, period: f.period });
    }
    if (Number(source.balanceInFavor) === 0) {
      throw invalid(field, 'filed_return.credit_source_no_balance', { acknowledgement: x.ack });
    }
    return source;
  });

  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [`filed_tax_returns:${scope.entityId}:${f.obligation}`]);
  // One read serves both rules: the earlier months for the credits and, for an
  // amendment, its own month, which `including` adds without changing the rest.
  const balances = credits.length > 0 || replaced
    ? await readBalances(scope, f.obligation, f.period, Boolean(replaced), c)
    : [];
  assertCreditsAvailable(f, credits, sources, balances);
  if (replaced) await assertAmendmentCoversUse(c, scope, f, balances);

  // The same return typed twice also breaks the one original per month, and
  // Postgres names whichever index is older: the number is the answer that
  // does not send the person to file an amendment. A race still meets the UNIQUE.
  if (byAck.has(own)) {
    throw new ConflictError({ key: 'filed_return.acknowledgement_taken', params: { acknowledgement: own, period: f.period } });
  }
  await assertOneSubmission(c, scope, f, own);

  let id: string;
  try {
    const ins = await c.query<{ id: string }>(
      `INSERT INTO filed_tax_returns
         (entity_id, obligation, period, return_type, replaces_return_id, filed_on, acknowledgement_number,
          capture_line, amount_payable, balance_in_favor, amount_paid, paid_on, recorded_by, withheld_vat_payable)
       SELECT le.id, $3, $4::date, $5, $6::uuid, $7::date, $8, $9, $10::numeric, $11::numeric, $12::numeric,
              $13::date, $14::uuid, $15::numeric
         FROM legal_entities le
        WHERE le.id = $1 AND le.tenant_id = $2
       RETURNING id`,
      [scope.entityId, scope.tenantId, f.obligation, `${f.period}-01`, replaced ? 'amended' : 'original',
       replaced?.id ?? null, f.filedOn, own, f.captureLine?.trim() ?? null,
       f.amountPayable ?? '0', f.balanceInFavor ?? '0', f.amountPaid ?? null, f.paidOn ?? null,
       f.recordedBy ?? null, f.withheldVatPayable ?? null]
    );
    if (ins.rows.length !== 1) throw new NotFoundError('Entity', scope.entityId);
    id = ins.rows[0].id;
  } catch (e) {
    throw inWords(e, f, replaces);
  }
  if (sources.length > 0) {
    const written = await c.query(
      `INSERT INTO filed_tax_return_credits
         (entity_id, obligation, return_id, return_period, source_return_id, source_period, amount)
       SELECT r.entity_id, r.obligation, r.id, r.period, s.id, s.period, s.amount
         FROM filed_tax_returns r
         JOIN legal_entities le ON le.id = r.entity_id AND le.tenant_id = $2
        CROSS JOIN unnest($3::uuid[], $4::date[], $5::numeric[]) WITH ORDINALITY AS s(id, period, amount, n)
        WHERE r.id = $1
        ORDER BY s.n`,
      [id, scope.tenantId, sources.map((s) => s.id), sources.map((s) => `${s.period}-01`),
       credits.map((x) => x.amount)]
    );
    // A return never stays without one of the credits it states: this throws, and the write rolls back.
    if (written.rowCount !== sources.length) {
      throw new Error(`Filed return ${id}: ${written.rowCount} of its ${sources.length} credits were written`);
    }
  }
  const back = await c.query<FiledReturn>(`${RETURN_SELECT} WHERE r.id = $1`, [id]);
  const saved = back.rows[0];
  return { ...saved, creditsLeftOut: replaced ? creditsLeftOut(replaced.credits, saved.credits) : [] };
}

/**
 * A number other obligations of the entity hold is this return's only when the
 * person says it is the same submission, and it matches it: otherwise it is
 * the number of one tax typed on another.
 */
async function assertOneSubmission(c: pg.PoolClient, scope: EntityScope, f: FiledReturnFiling, own: string): Promise<void> {
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [`filed_tax_returns:${scope.entityId}:number:${own}`]);
  const held = await c.query<{ obligation: FiledReturnObligation; period: string; filedOn: string; captureLine: string | null }>(
    `SELECT r.obligation, to_char(r.period, 'YYYY-MM') AS period, to_char(r.filed_on, 'YYYY-MM-DD') AS "filedOn",
            r.capture_line AS "captureLine"
       FROM filed_tax_returns r
       JOIN legal_entities le ON le.id = r.entity_id AND le.tenant_id = $2
      WHERE r.entity_id = $1 AND r.acknowledgement_number = $3 AND r.obligation <> $4
      ORDER BY r.seq`,
    [scope.entityId, scope.tenantId, own, f.obligation]
  );
  if (held.rows.length === 0) {
    if (f.sameSubmission) throw invalid('sameSubmission', 'filed_return.submission_unknown', { acknowledgement: own });
    return;
  }
  const apart = [f.obligation, ...held.rows.map((x) => x.obligation)].find((o) => INFORMATIVE_OBLIGATIONS.includes(o));
  if (apart) {
    throw invalid('acknowledgementNumber', 'filed_return.number_of_another_submission',
      { acknowledgement: own, holder: held.rows[0].obligation, period: held.rows[0].period, apart });
  }
  if (!f.sameSubmission) {
    throw invalid('acknowledgementNumber', 'filed_return.number_held_by_another',
      { acknowledgement: own, holder: held.rows[0].obligation, period: held.rows[0].period });
  }
  const line = f.captureLine?.trim();
  for (const x of held.rows) {
    const differs: [string, string] | null =
      x.period !== f.period ? [x.period, f.period]
      : x.filedOn !== f.filedOn ? [x.filedOn, f.filedOn]
      : line !== undefined && x.captureLine !== null && x.captureLine !== line ? [x.captureLine, line]
      : null;
    if (differs) {
      throw invalid('acknowledgementNumber', 'filed_return.submission_differs',
        { acknowledgement: own, holder: x.obligation, recorded: differs[0], given: differs[1] });
    }
  }
}

/**
 * Each credit draws on what its source PERIOD still holds, in the order the
 * credits come: the reader sums by period, so two credits naming a month's
 * original and its amendment share one figure. The filing's own period is
 * left out by the reader, so an amendment is checked against what the
 * return it replaces did not use, not against it twice.
 */
function assertCreditsAvailable(
  f: FiledReturnFiling, credits: ReadonlyArray<{ ack: string; amount: string }>, sources: readonly Referenced[],
  balances: readonly BalanceInFavorSource[]
): void {
  const left = new Map(balances.map((x) => [x.period, availableOf(x)]));
  credits.forEach((x, i) => {
    const sourcePeriod = sources[i].period;
    const available = left.get(sourcePeriod) ?? new Decimal(0);
    if (available.lessThan(x.amount)) {
      throw invalid(`credits[${i}].amount`, 'filed_return.credit_above_available', {
        acknowledgement: x.ack, sourcePeriod, requested: new Decimal(x.amount).toFixed(2), available: available.toFixed(2),
      });
    }
    left.set(sourcePeriod, available.minus(x.amount));
  });
}

/**
 * An amendment keeps at least what the returns in force of other periods
 * credited from its month and what was compensated from it. Below that the
 * record would hold a credit LIVA art. 6 does not allow, so it is refused,
 * naming the returns to amend first: the conservative reading of #308.
 */
async function assertAmendmentCoversUse(
  c: pg.PoolClient, scope: EntityScope, f: FiledReturnFiling, balances: readonly BalanceInFavorSource[]
): Promise<void> {
  const own = balances.find((x) => x.period === f.period);
  if (!own) return;
  const used = new Decimal(own.credited).plus(own.compensated);
  const balance = new Decimal(f.balanceInFavor ?? 0);
  if (balance.greaterThanOrEqualTo(used)) return;
  const by = await c.query<{ returns: string | null }>(
    `SELECT string_agg(r.acknowledgement_number, ', ' ORDER BY r.period, r.acknowledgement_number) AS returns
       FROM filed_tax_returns r
      WHERE r.entity_id = $1 AND r.obligation = $2
        AND NOT EXISTS (SELECT 1 FROM filed_tax_returns n WHERE n.replaces_return_id = r.id)
        AND EXISTS (SELECT 1 FROM filed_tax_return_credits k WHERE k.return_id = r.id AND k.source_period = $3::date)`,
    [scope.entityId, f.obligation, `${f.period}-01`]
  );
  throw invalid('balanceInFavor', 'filed_return.amended_below_used', {
    period: f.period, balance: balance.toFixed(2), used: used.toFixed(2), credited: own.credited,
    compensated: own.compensated, returns: by.rows[0]?.returns ?? '—',
  });
}

/** The credits of the return `r`, in the shape of FiledReturnCredit, in the order they were stated. */
const CREDITS_OF_R = `COALESCE((
           SELECT json_agg(json_build_object(
                    'sourceAcknowledgement', s.acknowledgement_number,
                    'sourcePeriod', to_char(s.period, 'YYYY-MM'), 'amount', c.amount::text) ORDER BY c.seq)
             FROM filed_tax_return_credits c
             JOIN filed_tax_returns s ON s.id = c.source_return_id
            WHERE c.return_id = r.id
         ), '[]'::json)`;

/** A return with the acknowledgement it replaces and its credits, in the shape of FiledReturn. */
const RETURN_SELECT = `
  SELECT r.id, r.obligation, to_char(r.period, 'YYYY-MM') AS period, r.return_type AS "returnType",
         p.acknowledgement_number AS "replacesAcknowledgement", to_char(r.filed_on, 'YYYY-MM-DD') AS "filedOn",
         r.acknowledgement_number AS "acknowledgementNumber", r.capture_line AS "captureLine",
         r.amount_payable::text AS "amountPayable", r.balance_in_favor::text AS "balanceInFavor",
         r.withheld_vat_payable::text AS "withheldVatPayable", r.amount_paid::text AS "amountPaid", to_char(r.paid_on, 'YYYY-MM-DD') AS "paidOn",
         to_char(r.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt",
         ${CREDITS_OF_R} AS credits
    FROM filed_tax_returns r
    LEFT JOIN filed_tax_returns p ON p.id = r.replaces_return_id`;

function run(client?: pg.PoolClient) {
  return client
    ? <T extends pg.QueryResultRow>(sql: string, params: unknown[]) => client.query<T>(sql, params)
    : query;
}

function invalid(field: string, key: TranslationKey, params: MessageParams): ValidationError {
  return new ValidationError({ key, params }, field);
}

/** A UNIQUE of migration 337, said in words; anything else goes through as it came. */
function inWords(e: unknown, f: FiledReturnFiling, replaces: string | undefined): unknown {
  const err = e as { code?: string; constraint?: string };
  const key = err?.code === '23505' && err.constraint ? UNIQUE_KEYS[err.constraint] : undefined;
  if (!key) return e;
  const acknowledgement = key === 'filed_return.already_replaced' ? replaces ?? '' : f.acknowledgementNumber.trim();
  return new ConflictError({ key, params: { acknowledgement, period: f.period } });
}

function assertPeriod(period: string): void {
  if (!ISO_MONTH.test(period)) throw invalid('period', 'filed_return.period_invalid', { value: period });
}

/** The first day of the month after `period` (YYYY-MM): the earliest a return for it is filed. */
function dayAfterPeriod(period: string): string {
  const [, y, m] = ISO_MONTH.exec(period)!;
  const year = Number(y) + (m === '12' ? 1 : 0);
  const month = m === '12' ? 1 : Number(m) + 1;
  return `${year}-${String(month).padStart(2, '0')}-01`;
}

function assertAmount(field: string, value: string | undefined): void {
  if (value !== undefined && !AMOUNT.test(value)) throw invalid(field, 'filed_return.amount_invalid', { value });
}

/** What only a remittance of withholdings states, and what it cannot leave (LIVA art. 1o.-A; the CHECK of migration 408). */
function assertWithheldVat(f: FiledReturnFiling): void {
  assertAmount('withheldVatPayable', f.withheldVatPayable);
  if (f.obligation !== 'withholdings') {
    if (f.withheldVatPayable !== undefined) {
      throw invalid('withheldVatPayable', 'filed_return.withheld_vat_not_for_obligation', { obligation: f.obligation });
    }
    return;
  }
  if (Number(f.balanceInFavor ?? 0) > 0) throw invalid('balanceInFavor', 'filed_return.withholdings_in_favor', {});
  if (f.withheldVatPayable === undefined) throw invalid('withheldVatPayable', 'filed_return.withheld_vat_required', {});
  if (new Decimal(f.withheldVatPayable).greaterThan(f.amountPayable ?? '0')) {
    throw invalid('withheldVatPayable', 'filed_return.withheld_vat_above_payable',
      { withheldVat: f.withheldVatPayable, payable: f.amountPayable ?? '0' });
  }
}

/**
 * The rules of one return that need no other row, said before Postgres
 * says them as a CHECK of migration 337.
 */
function assertFiling(f: FiledReturnFiling): void {
  if (!OBLIGATIONS.includes(f.obligation)) {
    throw invalid('obligation', 'filed_return.obligation_invalid', { value: f.obligation, obligations: OBLIGATIONS.join(', ') });
  }
  if (f.obligation !== 'iva_monthly' && (f.credits ?? []).length > 0) {
    throw invalid('credits', 'filed_return.credits_not_for_obligation', { obligation: f.obligation });
  }
  if (INFORMATIVE_OBLIGATIONS.includes(f.obligation) &&
      (Number(f.amountPayable ?? 0) > 0 || Number(f.balanceInFavor ?? 0) > 0 || f.amountPaid !== undefined
       || f.paidOn !== undefined || f.captureLine !== undefined)) {
    throw invalid('amountPayable', 'filed_return.informative_states_no_amount', { obligation: f.obligation });
  }
  assertPeriod(f.period);
  if (!isRealCalendarDate(f.filedOn)) {
    throw invalid('filedOn', 'filed_return.filed_on_not_a_day', { value: f.filedOn });
  }
  const earliest = dayAfterPeriod(f.period);
  if (f.filedOn < earliest) {
    throw invalid('filedOn', 'filed_return.filed_before_period_ends', { value: f.filedOn, period: f.period, earliest });
  }
  if (f.acknowledgementNumber.trim() === '') {
    throw invalid('acknowledgementNumber', 'filed_return.acknowledgement_required', {});
  }
  if (f.captureLine !== undefined && f.captureLine.trim() === '') {
    throw invalid('captureLine', 'filed_return.capture_line_blank', {});
  }
  if (f.replacesAcknowledgement !== undefined && f.replacesAcknowledgement.trim() === '') {
    throw invalid('replacesAcknowledgement', 'filed_return.acknowledgement_required', {});
  }
  assertAmount('amountPayable', f.amountPayable);
  assertAmount('balanceInFavor', f.balanceInFavor);
  assertAmount('amountPaid', f.amountPaid);
  assertWithheldVat(f);
  if (Number(f.amountPayable ?? 0) > 0 && Number(f.balanceInFavor ?? 0) > 0) {
    throw invalid('balanceInFavor', 'filed_return.payable_and_in_favor',
      { payable: f.amountPayable!, inFavor: f.balanceInFavor! });
  }
  if ((f.amountPaid === undefined) !== (f.paidOn === undefined)) {
    throw invalid(f.paidOn === undefined ? 'paidOn' : 'amountPaid', 'filed_return.payment_incomplete', {});
  }
  if (f.paidOn !== undefined) {
    if (!isRealCalendarDate(f.paidOn)) throw invalid('paidOn', 'filed_return.paid_on_not_a_day', { value: f.paidOn });
    if (f.paidOn < f.filedOn) {
      throw invalid('paidOn', 'filed_return.paid_before_filed', { paidOn: f.paidOn, filedOn: f.filedOn });
    }
  }
  const seen = new Set<string>();
  (f.credits ?? []).forEach((x, i) => {
    const ack = x.sourceAcknowledgement.trim();
    if (ack === '') throw invalid(`credits[${i}].sourceAcknowledgement`, 'filed_return.acknowledgement_required', {});
    if (seen.has(ack)) {
      throw invalid(`credits[${i}].sourceAcknowledgement`, 'filed_return.credit_repeated', { acknowledgement: ack });
    }
    seen.add(ack);
    assertAmount(`credits[${i}].amount`, x.amount);
    if (Number(x.amount) === 0) throw invalid(`credits[${i}].amount`, 'filed_return.credit_amount_not_positive', {});
  });
}
