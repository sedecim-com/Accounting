import Decimal from 'decimal.js';
import type pg from 'pg';
import { query, withTransaction } from '../../database/connection.js';
import { AccountingError, ConflictError } from '../../utils/errors.js';
import { createDraft, type DraftPayload } from '../../ai/draft-service.js';
import { reclassRoles, vatNotCredited } from './iva-cash-basis.js';
import { splitOvercredit } from './vat-overcredit.js';
import { APPLICATION_CREDIT_DATE } from '../sat/diot/hechos.js';

// ============================================================
// A SPLIT MEAL PAID IN PARTS BEFORE MNE-001-1031 (MNE-001-1054 · #1075).
//
// A restaurant meal split by LISR art. 28 fr. XX (MNE-001-908) parks in 1135
// only the VAT of its deductible share (LIVA art. 5o. fr. I), and each payment
// credits its pro rata of that share (fr. III). Before #1152 each payment
// released the whole share again, because the cap did not net the payments
// before it: three meals paid in parts left 1130 at 190.40 and 1135 at
// −108.80. The writer is right since; what it posted stays.
//
// THE CENSUS reads and writes nothing. Per split meal, its live applications
// in the order they were written, what each stored as released against the
// cumulative target of the parked share (`splitOvercredit`, the arithmetic of
// MNE-001-562), per payment and per month of its credit day (the DIOT's,
// LIVA art. 1o.-B). Two statements and one of `vatNotCredited`, none per bill.
//
// THE CORRECTION is ONE draft per entity for `mnemosine review`, as
// MNE-001-878's: DR 1135 per meal, CR 1130 for the sum, dated the last day of
// the month the person names, which must be open and not before the last
// month with excess. The system never posts it and reopens nothing.
//
// THE DIOT does not see it: it reads the applications, and since #1152 it
// credits each payment's share. The census's months are the figures of a
// complementary return where a month was declared from 1130.
//
// NEVER TWICE: the entity's row is locked; a draft awaiting review refuses a
// second; what posted corrections put back (approved, not reversed) is netted
// for the entity, so once posted nothing is left, and reversed it is named
// again.
// ============================================================

/** Who writes these drafts (`ai_drafts.ai_model`) and how each is named: both persisted. */
export const SPLIT_MEAL_CORRECTION_PRODUCER = 'mnemosine/split-meal-vat-correction';
export const splitMealCorrectionReference = (entityId: string): string => `split-meal-vat:${entityId}`;

const SCALE = 4;
/** A figure under half a cent is rounding, not excess. */
const NOISE = new Decimal('0.005');

/** Why a listed meal is not corrected by the draft. */
export type SplitMealReason = 'release_not_stored' | 'foreign_currency' | 'closed_otherwise';

export interface SplitMealPayment {
  paymentNumber: string;
  /** Its credit day for the DIOT; null while its payment awaits the bank. */
  creditDate: string | null;
  applied: string;
  stored: string | null;
  should: string;
  excess: string | null;
}

export interface SplitMealFinding {
  billId: string;
  billNumber: string;
  /** The creditable share the meal's entry parked in 1135. */
  parked: string;
  released: string;
  should: string;
  excess: string;
  payments: SplitMealPayment[];
  byMonth: Array<{ month: string; excess: string }>;
  reasons: Array<{ code: SplitMealReason; detail: string }>;
}

export interface SplitMealCensus {
  findings: SplitMealFinding[];
  /** Over the meals the draft corrects. */
  excess: string;
  /** What posted corrections that stand put back into 1135. */
  corrected: string;
  correctionEntries: string[];
  /** `excess − corrected`. */
  open: string;
  byMonth: Array<{ month: string; excess: string }>;
}

interface Row {
  bill_id: string;
  bill_number: string;
  total: string;
  amount_due: string;
  foreign: boolean;
  payment_number: string;
  credit_date: string | null;
  applied: string;
  stored: string | null;
}

type Run = <T extends pg.QueryResultRow>(sql: string, params: unknown[]) => Promise<{ rows: T[] }>;

// The live applications of the entity's bills whose own entry debits the
// non-deductible expense, the mark of a split meal, in the order written.
const APPLICATIONS = `
SELECT b.id AS bill_id, b.bill_number, b.total_amount::text AS total, b.amount_due::text AS amount_due,
       (b.currency_code IS NOT NULL AND b.currency_code <> le.functional_currency) AS foreign,
       vp.payment_number, to_char(${APPLICATION_CREDIT_DATE}, 'YYYY-MM-DD') AS credit_date,
       pa.amount_applied::text AS applied, pa.iva_reclass_amount::text AS stored
  FROM bills b
  JOIN legal_entities le ON le.id = b.entity_id
  JOIN payment_applications pa ON pa.bill_id = b.id
  JOIN vendor_payments vp ON vp.id = pa.payment_id AND vp.entity_id = b.entity_id
 WHERE b.entity_id = $1
   AND b.status NOT IN ('void', 'cancelled')
   AND pa.unapplied_at IS NULL
   AND vp.journal_entry_id IS NOT NULL
   AND vp.status <> 'void'
   AND EXISTS (SELECT 1 FROM journal_entry_lines l
                 JOIN account_roles ar ON ar.account_id = l.account_id AND ar.entity_id = b.entity_id
                                      AND ar.qualifier IS NULL AND ar.role = 'gasto_no_deducible'
                WHERE l.journal_entry_id = b.journal_entry_id AND l.debit_amount > 0)
 ORDER BY b.created_at, b.id, pa.created_at, pa.id`;

function findingOf(bill: Row[], parked: string): SplitMealFinding | null {
  const split = splitOvercredit({
    vat: parked,
    total: bill[0].total,
    rows: bill.map((r) => ({ applied: r.applied, stored: r.stored, held: r.credit_date === null })),
  });
  const reasons: SplitMealFinding['reasons'] = [];
  const unstored = bill.filter((r) => r.stored === null).length;
  if (unstored > 0) {
    reasons.push({ code: 'release_not_stored', detail: `${unstored} live application(s) stored no release: its excess would be a guess` });
  }
  if (bill[0].foreign) {
    reasons.push({ code: 'foreign_currency', detail: 'in another currency: 1130 and 1135 moved at different rates' });
  }
  const paid = bill.reduce((s, r) => s.plus(r.applied), new Decimal(0));
  if (new Decimal(bill[0].amount_due).lessThanOrEqualTo(0) && paid.lessThan(bill[0].total)) {
    reasons.push({ code: 'closed_otherwise', detail: `closed with ${paid.toFixed(2)} paid of ${new Decimal(bill[0].total).toFixed(2)}: the VAT of the rest left 1135 by another path` });
  }
  if (new Decimal(split.excess).abs().lessThanOrEqualTo(NOISE) && unstored === 0) return null;

  const months = new Map<string, Decimal>();
  const payments = bill.map((r, i) => {
    const s = split.rows[i];
    if (r.credit_date && s.excess !== null) {
      const month = r.credit_date.slice(0, 7);
      months.set(month, (months.get(month) ?? new Decimal(0)).plus(s.excess));
    }
    return {
      paymentNumber: r.payment_number, creditDate: r.credit_date, applied: new Decimal(r.applied).toFixed(SCALE),
      stored: r.stored === null ? null : new Decimal(r.stored).toFixed(SCALE), should: s.should, excess: s.excess,
    };
  });
  return {
    billId: bill[0].bill_id, billNumber: bill[0].bill_number, parked: new Decimal(parked).toFixed(SCALE),
    released: split.released, should: split.should, excess: split.excess, payments,
    byMonth: byMonthOf(months), reasons,
  };
}

const byMonthOf = (m: Map<string, Decimal>) =>
  [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([month, e]) => ({ month, excess: e.toFixed(SCALE) }));

/** THE CENSUS. Writes nothing. */
export async function censusSplitMealOvercredit(
  scope: { tenantId: string; entityId: string },
  client?: pg.PoolClient
): Promise<SplitMealCensus> {
  const work = async (c: pg.PoolClient): Promise<SplitMealCensus> => {
    const { rows } = await c.query<Row>(APPLICATIONS, [scope.entityId]);
    const byBill = new Map<string, Row[]>();
    for (const r of rows) byBill.set(r.bill_id, [...(byBill.get(r.bill_id) ?? []), r]);
    const { part } = await vatNotCredited(c, scope.entityId, [...byBill.keys()]);

    const findings: SplitMealFinding[] = [];
    for (const [billId, bill] of byBill) {
      const parked = part.get(billId);
      const x = parked ? findingOf(bill, parked) : null;
      if (x) findings.push(x);
    }
    const correctable = findings.filter((x) => x.reasons.length === 0);
    const excess = correctable.reduce((s, x) => s.plus(x.excess), new Decimal(0));
    const months = new Map<string, Decimal>();
    for (const m of correctable.flatMap((x) => x.byMonth)) months.set(m.month, (months.get(m.month) ?? new Decimal(0)).plus(m.excess));

    // What the corrections that stand put back into 1135: the drafts of this
    // producer a person approved, whose entry is posted and not reversed.
    const back = await c.query<{ corrected: string; entries: string[] | null }>(
      `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::text AS corrected,
              array_agg(DISTINCT je.entry_number) AS entries
         FROM ai_drafts d
         JOIN journal_entries je ON je.id = d.journal_entry_id AND je.entity_id = d.entity_id
         JOIN journal_entry_lines l ON l.journal_entry_id = je.id
         JOIN account_roles ar ON ar.account_id = l.account_id AND ar.entity_id = je.entity_id
                              AND ar.qualifier IS NULL AND ar.role = $3
        WHERE d.tenant_id = $1 AND d.entity_id = $2 AND d.ai_model = $4 AND d.status = 'approved'
          AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL`,
      [scope.tenantId, scope.entityId, reclassRoles('received').from, SPLIT_MEAL_CORRECTION_PRODUCER]
    );
    const corrected = new Decimal(back.rows[0]?.corrected ?? 0);
    const open = excess.minus(corrected);
    // Once the corrections cover the excess, a corrected meal is not named again.
    const named = open.abs().lessThanOrEqualTo(NOISE) ? findings.filter((x) => x.reasons.length > 0) : findings;
    return {
      findings: named,
      excess: excess.toFixed(SCALE),
      corrected: corrected.toFixed(SCALE),
      correctionEntries: (back.rows[0]?.entries ?? []).filter((e): e is string => e !== null),
      open: open.toFixed(SCALE),
      byMonth: byMonthOf(months),
    };
  };
  return client ? work(client) : withTransaction(work);
}

/** What a request would write, or wrote. */
export interface SplitMealCorrectionPlan {
  payload: DraftPayload;
  total: string;
  census: SplitMealCensus;
}

/**
 * THE DRY RUN, and the plan the draft is written from: it reads, refuses what
 * the draft would refuse, and writes nothing.
 */
export async function planSplitMealCorrection(
  scope: { tenantId: string; entityId: string },
  month: string,
  client?: pg.PoolClient
): Promise<SplitMealCorrectionPlan> {
  const run: Run = client ? (sql, params) => client.query(sql, params) : query;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new ConflictError({ key: 'ap.split_meal_correction.month_unreadable', params: { value: month } });
  }
  const pending = await run<{ id: string }>(
    `SELECT id FROM ai_drafts
      WHERE tenant_id = $1 AND entity_id = $2 AND ai_model = $3 AND payload->>'reference' = $4 AND status = 'pending_review'
      ORDER BY created_at LIMIT 1`,
    [scope.tenantId, scope.entityId, SPLIT_MEAL_CORRECTION_PRODUCER, splitMealCorrectionReference(scope.entityId)]
  );
  if (pending.rows[0]) {
    throw new ConflictError({ key: 'ap.split_meal_correction.draft_pending', params: { draft: pending.rows[0].id } });
  }

  const census = await censusSplitMealOvercredit(scope, client);
  const open = new Decimal(census.open);
  if (open.lessThan(NOISE.negated())) {
    throw new ConflictError({
      key: 'ap.split_meal_correction.over_corrected',
      params: { corrected: census.corrected, excess: census.excess, entries: census.correctionEntries.join(', ') },
    });
  }
  const correctable = census.findings.filter((x) => x.reasons.length === 0);
  if (open.lessThanOrEqualTo(NOISE) || correctable.length === 0) {
    throw new ConflictError({
      key: 'ap.split_meal_correction.nothing_left',
      params: {
        hasPosted: census.correctionEntries.length > 0 ? 'yes' : 'no',
        entries: census.correctionEntries.join(', '),
        named: census.findings.length,
      },
    });
  }
  const last = census.byMonth.at(-1)?.month ?? '';
  if (month < last) {
    throw new ConflictError({ key: 'ap.split_meal_correction.month_before_excess', params: { month, last } });
  }

  const monthEnd = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);
  // By the month's last day: a company's first period may start after the 1st (MNE-001-348).
  const period = await run<{ period_name: string; status: string; end_date: string }>(
    `SELECT period_name, status, end_date::text AS end_date FROM fiscal_periods
      WHERE entity_id = $1 AND period_type = 'regular' AND $2::date BETWEEN start_date AND end_date`,
    [scope.entityId, monthEnd]
  );
  const target = period.rows[0];
  const date = target?.end_date ?? monthEnd;
  if (target?.status !== 'open') {
    throw new ConflictError({
      key: 'ap.split_meal_correction.period_not_open',
      params: { date, period: target?.period_name ?? '—', status: target?.status ?? 'missing' },
    });
  }

  const { from, to } = reclassRoles('received');
  const codes = await run<{ role: string; code: string }>(
    `SELECT ar.role, a.code FROM account_roles ar JOIN accounts a ON a.id = ar.account_id AND a.entity_id = ar.entity_id
      WHERE ar.entity_id = $1 AND ar.qualifier IS NULL AND ar.role = ANY($2::text[])`,
    [scope.entityId, [from, to]]
  );
  const code = (role: string): string => {
    const hit = codes.rows.find((r) => r.role === role);
    if (!hit) throw new AccountingError('MISSING_ROLE_ACCOUNT', { key: 'error.MISSING_ROLE_ACCOUNT.unmapped', params: { role } });
    return hit.code;
  };

  // One debit per meal, at the cent of its excess; one credit for the sum.
  const lines: DraftPayload['lines'] = correctable.map((x) => ({
    account_code: code(from),
    debit: new Decimal(x.excess).toDecimalPlaces(2).toNumber(),
    description: `Bill ${x.billNumber}: VAT its payments credited twice before MNE-001-1031`,
  }));
  const total = correctable.reduce((s, x) => s.plus(new Decimal(x.excess).toDecimalPlaces(2)), new Decimal(0));
  lines.push({ account_code: code(to), credit: total.toNumber(), description: 'Creditable VAT of split meals released twice' });

  return {
    payload: {
      entry_date: date,
      description: `Correction: VAT of ${correctable.length} split meal(s) paid in parts before MNE-001-1031`,
      reference: splitMealCorrectionReference(scope.entityId),
      lines,
    },
    total: total.toFixed(2),
    census,
  };
}

/**
 * THE DOOR THAT WRITES: one draft for `mnemosine review`, never an entry. The
 * lock on the entity's row serializes two requests; the second finds the
 * first's draft and is refused.
 */
export async function draftSplitMealCorrection(
  scope: { tenantId: string; entityId: string },
  request: { month: string; reason: string }
): Promise<{ draftId: string; plan: SplitMealCorrectionPlan }> {
  const reason = request.reason.trim();
  if (reason === '') throw new ConflictError({ key: 'ap.split_meal_correction.reason_required' });
  return withTransaction(async (client) => {
    const locked = await client.query(
      'SELECT id FROM legal_entities WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
      [scope.entityId, scope.tenantId]
    );
    if (locked.rowCount !== 1) throw new ConflictError({ key: 'ap.split_meal_correction.entity_unknown' });
    const plan = await planSplitMealCorrection(scope, request.month, client);
    const draft = await createDraft(
      scope,
      {
        payload: plan.payload,
        // The figures are the census's and the accounts the entity's roles: nothing here is a guess.
        confidence: 1,
        reasoning:
          `VAT released twice by payments of split meals before MNE-001-1031: ` +
          plan.census.findings.filter((x) => x.reasons.length === 0)
            .map((x) => `${x.billNumber} ${x.excess} (${x.byMonth.map((m) => `${m.month} ${m.excess}`).join(', ')})`).join('; ') + '.',
        model: SPLIT_MEAL_CORRECTION_PRODUCER,
        userRequest: reason,
      },
      client
    );
    return { draftId: draft.id, plan };
  });
}
