import type pg from 'pg';
import Decimal from 'decimal.js';
import { legalParameterAt, LegalParameterUnavailableError } from '../jurisdiction/legal-parameters.js';
import { jurisdictionOf } from '../jurisdiction/jurisdiction.js';
import { getPolicy } from '../policy/policy-service.js';
import { tenantDe } from '../audit/audit-log.js';
import { createDraft, DraftValidationError, type DraftLine } from '../../ai/draft-service.js';
import { convertirImporte } from '../fx/conversion.js';
import { PARKED_WITHHELD_VAT_ROLE } from '../accounting/withheld-vat-parking.js';
import { LAW_KEYS } from '../xml-ingestion/cfdi-decisions.js';
import {
  CASH_RECLASS_PRODUCER,
  CASH_RECLASS_REFERENCE_PREFIX,
  reclassRoles,
} from '../accounting/iva-cash-basis.js';

/** LISR art. 27 fr. III, read by the date of the payment and never hard-coded; the key the ingestion reads too. */
export const CASH_LIMIT_KEY = LAW_KEYS.cashLimit;

/**
 * The panel key that decides what happens with cash above the limit OUTSIDE the
 * CFDI ingestion (the ingestion asks the same fork as `efectivo_no_deducible`).
 * Options: `signal` (default), `draft_reclassification`, `ignore`.
 */
export const CASH_POLICY_KEY = 'cash_over_limit_outside_ingestion';

/**
 * MNE-001-962 · The panel key that decides WHAT is measured against the limit:
 * `operation` (default), the total of the expense the cash settles, so every
 * cash payment of a bill above the limit is signalled from the first; or
 * `payment`, each cash payment by itself. The ingestion measures the CFDI's
 * total, which for FormaPago 01 is both (a PUE paid in one exhibition).
 */
export const CASH_MEASURE_KEY = 'cash_limit_measured_by';

/** c_FormaPago 01 = cash. */
const CFDI_CASH = '01';

/**
 * Who writes the reclassification drafts (`ai_drafts.ai_model`) and how each
 * names its bill (`payload.reference`): both persisted, and read by the census
 * of MNE-001-907 (accounting/non-deductible-vat-correction.ts). MNE-001-1189:
 * defined with the release cap that reads them (accounting/iva-cash-basis.ts).
 */
export { CASH_RECLASS_PRODUCER, CASH_RECLASS_REFERENCE_PREFIX };

/** Where the finding was raised: the CFDI's FormaPago at approval, or a real payment. */
export type CashFindingSource = 'bill_approve' | 'vendor_payment';

/**
 * A signal, not a ledger change. What to do with cash above the limit is a fork
 * the firm decides (panel key `cash_over_limit_outside_ingestion`): signal only,
 * propose the reclassification to `gasto_no_deducible` as a draft that a person
 * approves, or stay silent. The entry that was posted is never changed here.
 */
export interface CashDeductibilityFinding {
  code: 'cash_over_limit_deductibility_at_risk' | 'cash_limit_unavailable' | 'cash_limit_no_peso_rate';
  billNumber: string;
  /**
   * What was measured against the limit, in MXN: the cash paid, or under
   * `cash_limit_measured_by = operation` the total of the bills it settles when
   * that is larger. Null when no rate to MXN is known (`cash_limit_no_peso_rate`).
   */
  amount: string | null;
  /** MNE-001-962: how `amount` was measured, as the panel answered. */
  measuredBy: CashLimitMeasure;
  /** MNE-001-962: the cash of this payment in MXN, present only when the operation measured is larger. */
  paid?: string;
  /**
   * MNE-001-1053: an amount in another currency as paid, and the rate it was
   * converted to MXN at (null when there is none). Absent for an amount in MXN.
   */
  original?: { amount: string; currency: string; rate: string | null };
  /** Null when no vigencia covers the date (`cash_limit_unavailable`). */
  limit: string | null;
  /** The date the limit was read at, YYYY-MM-DD. */
  onDate: string;
  sourceUrl: string | null;
  source: CashFindingSource;
  /** The reclassification drafts proposed under `draft_reclassification`, for a person to review. */
  draftIds: string[];
  /**
   * What the person reads, as a catalog key and its parameters: a service never
   * resolves the language (it would answer in the process's, ignoring
   * Accept-Language). The edge renders it with `cashFindingMessage`.
   */
  messageKey: string;
  messageParams: Record<string, string>;
  /** The reclassification draft outcome, appended after the message when present. */
  noteKey?: string;
  noteParams?: Record<string, string>;
}

/** The answers of `cash_limit_measured_by`. */
export type CashLimitMeasure = 'operation' | 'payment';

export interface CashLimitArgs {
  entityId: string;
  billNumber: string;
  amount: string;
  currency: string;
  /**
   * MNE-001-1053: the rate the operation is booked at, from `currency` to the
   * books' functional currency (the bill's `exchange_rate` at approval, the
   * payment's rate on a payment). Read only when `currency` is not MXN.
   */
  rate?: string | null;
  onDate: string;
  source: CashFindingSource;
  /**
   * The bills the cash settles; the reclassification drafts are proposed for
   * these, and under `operation` their total is the operation measured.
   */
  billIds?: string[];
  /** False in a dry run: nothing may be written, so no draft is proposed. */
  proposeDrafts?: boolean;
}

/**
 * The findings when `amount` paid in cash on `onDate` exceeds the limit in force
 * that day, or `[]`. Under `cash_limit_measured_by = operation` (the default,
 * MNE-001-962) the amount measured is the larger of the cash and the total of
 * the bills it settles, so a 5,000.00 bill paid in cash in three payments under
 * the limit is signalled on each. Only Mexican-law entities are judged, and in MXN (CFF
 * art. 20: contributions are computed in national currency): another currency
 * is converted at the rate the operation is booked at, with the arithmetic the
 * ledger converts with (MNE-001-1053, as the ingestion since MNE-001-1030). With
 * no rate to MXN (books in another currency, or no rate at all) the finding
 * says so: it is not judged as if it were MXN, and it is not silent.
 *
 * The parameter is read ONLY when a cash payment is actually in play, so an
 * unseeded table cannot stop an operation that has nothing to do with cash. Once
 * in play, a date with no vigencia is NOT silent and does not block either: it
 * comes back as a `cash_limit_unavailable` finding (the signal is informative,
 * and the posting it rides on has already been decided).
 */
export async function cashLimitFinding(
  client: pg.PoolClient,
  args: CashLimitArgs
): Promise<CashDeductibilityFinding[]> {
  const e = await client.query<{
    incorporation_country: string | null; accounting_standard: string | null; functional_currency: string;
  }>(
    'SELECT incorporation_country, accounting_standard, functional_currency FROM legal_entities WHERE id = $1',
    [args.entityId]
  );
  if (e.rows.length === 0 || jurisdictionOf(e.rows[0]).fiscal !== 'MX') return [];

  const tenantId = await tenantDe(client, args.entityId);
  const policy = await getPolicy({ tenantId, entityId: args.entityId }, CASH_POLICY_KEY, client);
  if (policy.value === 'ignore') return [];

  const measure = await getPolicy({ tenantId, entityId: args.entityId }, CASH_MEASURE_KEY, client);
  const measuredBy: CashLimitMeasure = measure.value === 'payment' ? 'payment' : 'operation';
  // Under `operation` the larger of the cash and the total of the bills it
  // settles: it signals everything `payment` signals, and the split expense too.
  const operation = measuredBy === 'operation' ? await totalOfBills(client, args.entityId, args.billIds ?? []) : null;
  const byOperation = operation !== null && operation.greaterThan(args.amount);
  const measured = new Decimal(byOperation ? operation : args.amount).toFixed(2);
  const inMxn = amountInMxn({ ...args, amount: measured }, e.rows[0].functional_currency);
  if (inMxn === null) {
    return [{
      code: 'cash_limit_no_peso_rate',
      billNumber: args.billNumber,
      amount: null,
      measuredBy,
      original: { amount: measured, currency: args.currency, rate: null },
      limit: null,
      onDate: args.onDate,
      sourceUrl: null,
      source: args.source,
      draftIds: [],
      messageKey: 'cash_limit.finding.no_peso_rate',
      messageParams: {
        bill: args.billNumber, amount: measured, currency: args.currency, date: args.onDate,
        functional: e.rows[0].functional_currency,
      },
    }];
  }
  const amount = new Decimal(inMxn);
  // The rate as a number reads, not as its DECIMAL(19,10) column stores it: 18.4, not 18.4000000000.
  const original = args.currency === 'MXN'
    ? null
    : { amount: measured, currency: args.currency, rate: new Decimal(String(args.rate)).toString() };
  const paidInMxn = byOperation ? new Decimal(amountInMxn(args, e.rows[0].functional_currency) as string).toFixed(2) : null;
  const base = {
    billNumber: args.billNumber,
    amount: amount.toFixed(2),
    measuredBy,
    ...(paidInMxn ? { paid: paidInMxn } : {}),
    ...(original ? { original } : {}),
    onDate: args.onDate,
    source: args.source,
    draftIds: [] as string[],
  };

  let limit;
  try {
    limit = await legalParameterAt('MX', CASH_LIMIT_KEY, args.onDate, client);
  } catch (err) {
    if (!(err instanceof LegalParameterUnavailableError)) throw err;
    return [{
      ...base,
      code: 'cash_limit_unavailable',
      limit: null,
      sourceUrl: null,
      messageKey: 'cash_limit.finding.unavailable',
      messageParams: { bill: args.billNumber, date: args.onDate },
    }];
  }
  if (!amount.greaterThan(limit.value)) return [];
  const limitText = new Decimal(limit.value).toFixed(2);

  const draftIds: string[] = [];
  let note: { key: string; params: Record<string, string> } | null = null;
  if (policy.value === 'draft_reclassification' && args.proposeDrafts !== false) {
    try {
      for (const billId of args.billIds ?? []) {
        const id = await proposeNonDeductibleDraft(client, tenantId, args.entityId, billId, args.onDate);
        if (id) draftIds.push(id);
      }
      if (draftIds.length > 0) {
        note = { key: 'cash_limit.finding.draft_proposed', params: { count: String(draftIds.length) } };
      }
    } catch (err) {
      if (!(err instanceof DraftValidationError)) throw err;
      note = { key: 'cash_limit.finding.draft_failed', params: { reason: err.errors.join('; ') } };
    }
  }

  return [{
    ...base,
    code: 'cash_over_limit_deductibility_at_risk',
    limit: limitText,
    sourceUrl: limit.sourceUrl,
    draftIds,
    messageKey: messageKeyOf(args.source, original !== null, paidInMxn !== null),
    messageParams: {
      bill: args.billNumber,
      ...(original ? { original: original.amount, currency: original.currency, rate: original.rate } : {}),
      amount: amount.toFixed(2),
      ...(paidInMxn ? { paid: paidInMxn } : {}),
      date: args.onDate, limit: limitText,
    },
    ...(note ? { noteKey: note.key, noteParams: note.params } : {}),
  }];
}

/** The finding's text: where it was raised, whether it was converted, and whether the operation was larger than the payment. */
function messageKeyOf(source: CashFindingSource, converted: boolean, byOperation: boolean): string {
  const at = source === 'bill_approve' ? 'at_approve' : byOperation ? 'at_payment_operation' : 'at_payment';
  return `cash_limit.finding.${at}${converted ? '_converted' : ''}`;
}

/**
 * MNE-001-962 · The total of the bills a cash payment settles, in their (the
 * payment's) currency, read inside the entity; null when there are none (a pure
 * advance is measured by the payment).
 */
async function totalOfBills(client: pg.PoolClient, entityId: string, billIds: string[]): Promise<Decimal | null> {
  if (billIds.length === 0) return null;
  const r = await client.query<{ total: string | null }>(
    `SELECT SUM(total_amount)::text AS total FROM bills WHERE entity_id = $1 AND id = ANY($2::uuid[])`,
    [entityId, billIds]
  );
  return r.rows[0]?.total ? new Decimal(r.rows[0].total) : null;
}

/**
 * MNE-001-1053 · The cash amount in MXN: as stated when it is in MXN; at the
 * rate it is booked at when the books are in MXN (half-up at the cent, the
 * ledger's own arithmetic in fx/conversion.ts); null when no rate to MXN
 * is known. The 1.0 capture default is not a rate (`postBillEntry` refuses it).
 */
function amountInMxn(args: CashLimitArgs, functional: string): string | null {
  if (args.currency === 'MXN') return args.amount;
  if (functional !== 'MXN' || !args.rate) return null;
  const rate = new Decimal(args.rate);
  if (!rate.greaterThan(0) || rate.equals(1)) return null;
  return convertirImporte(args.amount, args.rate, 'MXN');
}

/**
 * The reclassification of a bill's posted expense to `gasto_no_deducible`, as a
 * draft in the same review queue as everything else (never a posting). Every
 * debit of the bill's entry (the expense and the IVA it credited) moves to the
 * non-deductible account: no deduction and no IVA credit, LISR 27-III and LIVA
 * 5-I. One open draft per bill: a second signal returns null.
 *
 * MNE-001-1189: the IVA is credited where it sits on the draft's day. A
 * payment releases it from 1135 to 1130 before this runs (payment-service.ts)
 * and stores what it released on its application, so of what the bill debited
 * to 1135 the live releases are credited in 1130 and only the rest in 1135.
 * Crediting 1135 by the bill's own entry left 1135 at −800.00 and 1130 at
 * 800.00 for a 5,000.00 + 800.00 bill paid in cash. Once approved, the release
 * cap reads the draft's entry and the bill releases nothing more
 * (`ivaStillParked`, `ivaReclassificationsFor`).
 *
 * MNE-001-909: what the payment withheld from the vendor is not in 1130 but in
 * the parked role's account, and each application says how much.
 */
async function proposeNonDeductibleDraft(
  client: pg.PoolClient,
  tenantId: string,
  entityId: string,
  billId: string,
  onDate: string
): Promise<string | null> {
  const reference = `${CASH_RECLASS_REFERENCE_PREFIX}${billId}`;
  const open = await client.query(
    `SELECT 1 FROM ai_drafts WHERE entity_id = $1 AND payload->>'reference' = $2
        AND status IN ('pending_review', 'approved')`,
    [entityId, reference]
  );
  if ((open.rowCount ?? 0) > 0) return null;

  const target = await client.query<{ code: string }>(
    `SELECT a.code FROM account_roles r JOIN accounts a ON a.id = r.account_id
      WHERE r.entity_id = $1 AND r.role = 'gasto_no_deducible' AND r.qualifier IS NULL`,
    [entityId]
  );
  const targetCode = target.rows[0]?.code;
  if (!targetCode) throw new DraftValidationError(['no account is mapped to the role gasto_no_deducible']);

  const debits = await client.query<{ code: string; amount: string }>(
    `SELECT a.code, SUM(l.debit_amount)::text AS amount
       FROM bills b
       JOIN journal_entry_lines l ON l.journal_entry_id = b.journal_entry_id
       JOIN accounts a ON a.id = l.account_id
      WHERE b.id = $1 AND b.entity_id = $2 AND l.debit_amount > 0 AND a.code <> $3
      GROUP BY a.code ORDER BY a.code`,
    [billId, entityId, targetCode]
  );
  if (debits.rows.length === 0) return null;

  const { from, to } = reclassRoles('received');
  const roles = await client.query<{ role: string; code: string }>(
    `SELECT r.role, a.code FROM account_roles r JOIN accounts a ON a.id = r.account_id
      WHERE r.entity_id = $1 AND r.qualifier IS NULL AND r.role = ANY($2::text[])`,
    [entityId, [from, to, PARKED_WITHHELD_VAT_ROLE]]
  );
  const pendingCode = roles.rows.find((r) => r.role === from)?.code;
  const creditableCode = roles.rows.find((r) => r.role === to)?.code;
  const withheldCode = roles.rows.find((r) => r.role === PARKED_WITHHELD_VAT_ROLE)?.code;
  const released = await client.query<{ amount: string; withheld: string }>(
    `SELECT COALESCE(SUM(pa.iva_reclass_amount), 0)::text AS amount, COALESCE(SUM(pa.withheld_vat_parked), 0)::text AS withheld
       FROM payment_applications pa JOIN bills b ON b.id = pa.bill_id
      WHERE b.entity_id = $1 AND pa.bill_id = $2 AND pa.unapplied_at IS NULL`,
    [entityId, billId]
  );

  const credits = new Map<string, Decimal>();
  const credit = (code: string, amount: Decimal): void => {
    if (amount.greaterThan(0)) credits.set(code, (credits.get(code) ?? new Decimal(0)).plus(amount));
  };
  let total = new Decimal(0);
  for (const d of debits.rows) {
    const amount = new Decimal(d.amount);
    total = total.plus(amount);
    if (d.code === pendingCode && creditableCode) {
      const inCreditable = Decimal.min(new Decimal(released.rows[0]?.amount ?? '0'), amount);
      const withheld = withheldCode ? Decimal.min(released.rows[0]?.withheld ?? '0', inCreditable) : new Decimal(0);
      if (withheldCode) credit(withheldCode, withheld);
      credit(creditableCode, inCreditable.minus(withheld));
      credit(d.code, amount.minus(inCreditable));
    } else {
      credit(d.code, amount);
    }
  }
  const lines: DraftLine[] = [...credits].map(([code, amount]) => ({
    account_code: code,
    credit: amount.toNumber(),
    description: 'Reclassify: cash above the LISR 27-III limit',
  }));
  lines.push({
    account_code: targetCode,
    debit: total.toNumber(),
    description: 'Non-deductible: cash above the LISR 27-III limit',
  });

  const draft = await createDraft(
    { tenantId, entityId },
    {
      payload: {
        entry_date: onDate,
        description: 'Reclassify to non-deductible: cash payment above the LISR art. 27 fr. III limit',
        reference,
        lines,
      },
      confidence: 1,
      reasoning:
        'The expense settled in cash above the limit in force (LISR 27-III; its IVA is not creditable, LIVA 5-I). ' +
        'The figures are the posted entry; the review decides whether the CFDI payment method is in fact wrong.',
      model: CASH_RECLASS_PRODUCER,
    },
    client
  );
  return draft.id;
}

/**
 * MNE-001-1325 · `pre_registrations.result_type` of a CFDI linked to a bill
 * captured by hand (`bill support add`): the ingestion did not make the bill, so
 * it asked nothing about its cash, and the two readers below do not take it
 * for a decision.
 */
export const LINKED_BILL = 'linked_bill';

/**
 * Does the bill's CFDI say it was paid in cash AND did the bill NOT come from the
 * ingestion? A bill the ingestion created already went through its
 * `efectivo_no_deducible` question, whose answer is the human decision; the
 * signal never second-guesses it.
 */
export async function billCfdiPaidInCash(
  client: pg.PoolClient,
  entityId: string,
  cfdiUuid: string | null,
  billId: string
): Promise<boolean> {
  if (!cfdiUuid) return false;
  const r = await client.query<{ forma_pago: string | null }>(
    `SELECT x.forma_pago FROM xml_documents x
      WHERE lower(x.cfdi_uuid) = lower($1) AND x.entity_id = $2
        AND NOT EXISTS (SELECT 1 FROM pre_registrations p
                         WHERE p.xml_document_id = x.id AND p.bill_id = $3 AND p.result_type IS DISTINCT FROM $4)`,
    [cfdiUuid, entityId, billId, LINKED_BILL]
  );
  return (r.rows[0]?.forma_pago ?? '').trim() === CFDI_CASH;
}

/**
 * The bills a cash payment settles whose cash question the ingestion already
 * asked (born from a pre-registration whose CFDI said cash): their decision is
 * recorded and the payment signal leaves them out.
 */
export async function billsDecidedByIngestion(
  client: pg.PoolClient,
  entityId: string,
  billIds: string[]
): Promise<Set<string>> {
  if (billIds.length === 0) return new Set();
  const r = await client.query<{ bill_id: string }>(
    `SELECT p.bill_id FROM pre_registrations p JOIN xml_documents x ON x.id = p.xml_document_id
      WHERE p.entity_id = $1 AND p.bill_id = ANY($2::uuid[]) AND btrim(x.forma_pago) = $3 AND p.result_type IS DISTINCT FROM $4`,
    [entityId, billIds, CFDI_CASH, LINKED_BILL]
  );
  return new Set(r.rows.map((x) => x.bill_id));
}
