import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { AccountingError, ConflictError } from '../../utils/errors.js';
import { createDraft, type DraftPayload } from '../../ai/draft-service.js';
import { getPolicy } from '../policy/policy-service.js';
import { todayFor } from '../policy/today.js';
import { CASH_RECLASS_PRODUCER, CASH_RECLASS_REFERENCE_PREFIX, reclassRoles } from './iva-cash-basis.js';
import { IN_FORCE } from '../fiscal/filed-returns.js';
import { APPLICATION_CREDIT_DATE } from '../sat/diot/hechos.js';

// ============================================================
// THE VAT OF A BILL RECLASSIFIED AS NON-DEDUCTIBLE, LEFT IN 1130
// (MNE-001-907 · #1075).
//
// LIVA art. 5o. fr. I: the IVA of an expense that is not deductible is not
// creditable (LISR art. 27 fr. III: cash above the limit). Under
// `cash_over_limit_outside_ingestion = draft_reclassification` the AP door
// proposes a draft that moves every debit of the bill's OWN entry to 6900
// (ap/cash-deductibility.ts): DR 6900 5,800.00 · CR 6100 5,000.00 ·
// CR 1135 800.00. Its approved entry has `ai_draft` as source, which the
// release cap (`ivaStillParked`) does not read, so a payment releases the
// 800.00 from 1135 to 1130 whether it came before the draft or after: the bill
// leaves 1135 at −800.00 and 1130 at 800.00, credited.
//
// The CFDI ingestion never posted such a bill (MNE-001-906, part 1: the answer
// could not reach `bill inbox run`), so the census reads the AP door's drafts.
//
// MNE-001-1189 · The door no longer writes this state: its draft credits the
// VAT a payment released in 1130 and only the rest in 1135, and once approved
// the bill releases nothing more. The census still names the drafts written
// before (what was already done): what a reclassification took back from 1130
// itself is not left there, so a draft of the door today is not named.
//
// THE CENSUS reads and writes nothing: four statements per entity, none per
// bill. Per bill, what its standing reclassification took out of 1135, what
// its live payments released to 1130 (the release each stored), the lesser of
// the two (the non-creditable VAT in 1130) and what the corrections of this
// file put back. By month of the credit day (the DIOT's and the IVA paper's,
// `APPLICATION_CREDIT_DATE`), with
// whether that month's IVA return is kept as filed: the complementary return
// is named, never filed or proposed.
//
// THE CORRECTION is ONE draft PER BILL for `mnemosine review`, DR 1135 ·
// CR 1130, only when the panel key `non_deductible_vat_correction` says
// `draft_correction` (the default `list_only` writes nothing). It is dated the
// later of the reclassification and the last release; when that day's period
// is not open or its month is filed, the closed-period key of the panel
// decides (`CLOSED_PERIOD_POLICY`): only its current-period answer dates it
// today. The system never posts it and reopens nothing. Neither the release
// cap nor the DIOT read its entry; since MNE-001-1189 both read the
// reclassification itself, so the bill's later payments release and credit
// nothing.
//
// NEVER TWICE: the entity's row is locked; a bill with a draft awaiting review
// is not drafted again; what corrections that stand put back is netted per
// bill, so a reversed correction names that bill again.
// ============================================================

/** The panel key (ADR-0006), read for each request by `draftNonDeductibleVatCorrection`. */
export const NON_DEDUCTIBLE_VAT_CORRECTION_POLICY = 'non_deductible_vat_correction';
/** Who writes these drafts (`ai_drafts.ai_model`) and how each names its bill: both persisted. */
export const NON_DEDUCTIBLE_VAT_CORRECTION_PRODUCER = 'mnemosine/non-deductible-vat-correction';
const REFERENCE_PREFIX = 'non-deductible-vat:';
/** Where a CFDI of a closed period is recorded; read here for a correction whose day is closed or filed. */
const CLOSED_PERIOD_POLICY = 'cfdi_periodo_cerrado';
const CURRENT_PERIOD = 'periodo_actual';
export const nonDeductibleVatReference = (billId: string): string => `${REFERENCE_PREFIX}${billId}`;

const SCALE = 4;
/** A figure under half a cent is rounding, not VAT. */
const NOISE = new Decimal('0.005');

export type NonDeductibleVatReason = 'release_not_stored' | 'foreign_currency' | 'over_corrected';

export interface NonDeductibleVatFinding {
  billId: string;
  billNumber: string;
  /** The reclassification entries that stand for the bill. */
  reclassEntries: string;
  /** What they took out of 1135. */
  moved: string;
  /** What the bill's live payments released from 1135 to 1130. */
  released: string;
  /**
   * The lesser of the two: the non-creditable VAT in 1130. MNE-001-1189: less
   * what the reclassification itself credited in 1130 (a draft of the door
   * since then), taken from the earliest releases.
   */
  inCreditable: string;
  /** What the corrections that stand put back into 1135. */
  corrected: string;
  /** `inCreditable − corrected`. */
  open: string;
  byMonth: Array<{ month: string; amount: string; filed: boolean }>;
  /** The correction of this bill awaiting review, if any. */
  pendingDraft: string | null;
  /** The day the error is complete: the later of the reclassification and the last release. */
  lastDay: string;
  reasons: Array<{ code: NonDeductibleVatReason; detail: string }>;
}

export interface NonDeductibleVatCensus {
  findings: NonDeductibleVatFinding[];
  /** The IVA months kept as filed (`filed_tax_returns`), YYYY-MM. */
  filedMonths: string[];
}

type Scope = { tenantId: string; entityId: string };

// The bills whose approved reclassification stands and credits the pending role.
const RECLASSIFIED = `
SELECT b.id AS bill_id, b.bill_number,
       (b.currency_code IS NOT NULL AND b.currency_code <> le.functional_currency) AS foreign,
       string_agg(DISTINCT je.entry_number, ', ') AS entries,
       to_char(MAX(je.entry_date), 'YYYY-MM-DD') AS reclass_day,
       SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)) FILTER (WHERE ar.role = $3)::text AS moved,
       COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)) FILTER (WHERE ar.role = $6), 0)::text AS taken
  FROM ai_drafts d
  JOIN journal_entries je ON je.id = d.journal_entry_id AND je.entity_id = d.entity_id
  JOIN journal_entry_lines l ON l.journal_entry_id = je.id
  JOIN account_roles ar ON ar.account_id = l.account_id AND ar.entity_id = je.entity_id
                       AND ar.qualifier IS NULL AND ar.role IN ($3, $6)
  JOIN bills b ON b.entity_id = d.entity_id AND d.payload->>'reference' = $4 || b.id::text
  JOIN legal_entities le ON le.id = b.entity_id
 WHERE d.tenant_id = $1 AND d.entity_id = $2 AND d.ai_model = $5 AND d.status = 'approved'
   AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
   AND b.status NOT IN ('void', 'cancelled')
 GROUP BY b.id, b.bill_number, b.currency_code, le.functional_currency
HAVING SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)) FILTER (WHERE ar.role = $3) > 0
 ORDER BY b.bill_number COLLATE "C", b.id`;

// Their live applications, in the order they were credited.
const APPLICATIONS = `
SELECT pa.bill_id, to_char(${APPLICATION_CREDIT_DATE}, 'YYYY-MM-DD') AS credit_date,
       pa.iva_reclass_amount::text AS stored
  FROM payment_applications pa
  JOIN bills b ON b.id = pa.bill_id AND b.entity_id = $1
  JOIN vendor_payments vp ON vp.id = pa.payment_id AND vp.entity_id = b.entity_id
 WHERE pa.bill_id = ANY($2::uuid[]) AND pa.unapplied_at IS NULL
   AND vp.journal_entry_id IS NOT NULL AND vp.status <> 'void'
 ORDER BY 2 NULLS LAST, pa.created_at, pa.id`;

// The corrections of this file: awaiting review, or approved with what their entry put back while it stands.
const CORRECTIONS = `
SELECT substring(d.payload->>'reference' from ${REFERENCE_PREFIX.length + 1}) AS bill_id, d.id, d.status,
       COALESCE((SELECT SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))
                   FROM journal_entries je
                   JOIN journal_entry_lines l ON l.journal_entry_id = je.id
                   JOIN account_roles ar ON ar.account_id = l.account_id AND ar.entity_id = je.entity_id
                                        AND ar.qualifier IS NULL AND ar.role = $3
                  WHERE je.id = d.journal_entry_id AND je.entity_id = d.entity_id
                    AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL), 0)::text AS back
  FROM ai_drafts d
 WHERE d.tenant_id = $1 AND d.entity_id = $2 AND d.ai_model = $4 AND d.status IN ('pending_review', 'approved')`;

const FILED = `
SELECT to_char(r.period, 'YYYY-MM') AS month FROM filed_tax_returns r
 WHERE r.entity_id = $1 AND r.obligation = 'iva_monthly' AND ${IN_FORCE('r')} ORDER BY 1`;

const fmt = (d: Decimal): string => d.toFixed(SCALE);

/** THE CENSUS. Writes nothing. */
export async function censusNonDeductibleVat(scope: Scope, client?: pg.PoolClient): Promise<NonDeductibleVatCensus> {
  const work = async (c: pg.PoolClient): Promise<NonDeductibleVatCensus> => {
    const { from: pending, to: creditable } = reclassRoles('received');
    const bills = (await c.query<{
      bill_id: string; bill_number: string; foreign: boolean; entries: string; reclass_day: string; moved: string; taken: string;
    }>(RECLASSIFIED, [scope.tenantId, scope.entityId, pending, CASH_RECLASS_REFERENCE_PREFIX, CASH_RECLASS_PRODUCER, creditable])).rows;
    const filedMonths = (await c.query<{ month: string }>(FILED, [scope.entityId])).rows.map((r) => r.month);
    if (bills.length === 0) return { findings: [], filedMonths };

    const apps = (await c.query<{ bill_id: string; credit_date: string | null; stored: string | null }>(
      APPLICATIONS, [scope.entityId, bills.map((b) => b.bill_id)]
    )).rows;
    const corrections = (await c.query<{ bill_id: string; id: string; status: string; back: string }>(
      CORRECTIONS, [scope.tenantId, scope.entityId, pending, NON_DEDUCTIBLE_VAT_CORRECTION_PRODUCER]
    )).rows;
    const filed = new Set(filedMonths);

    const findings: NonDeductibleVatFinding[] = [];
    for (const b of bills) {
      const moved = new Decimal(b.moved);
      // MNE-001-1189: what the reclassification took out of 1130 itself; those releases are not left there.
      let taken = Decimal.max(new Decimal(b.taken), 0);
      const reach = moved.plus(taken);
      let reached = new Decimal(0);
      // A payment that waits for its check to clear has released nothing yet.
      const credited = apps.filter((a) => a.bill_id === b.bill_id && a.credit_date !== null);
      const unstored = credited.filter((a) => a.stored === null).length;
      const months = new Map<string, Decimal>();
      let inCreditable = new Decimal(0);
      let released = new Decimal(0);
      let lastDay = b.reclass_day;
      for (const a of credited.filter((x) => x.stored !== null)) {
        released = released.plus(a.stored!);
        let share = Decimal.min(new Decimal(a.stored!), Decimal.max(reach.minus(reached), 0));
        reached = reached.plus(share);
        const back = Decimal.min(share, taken);
        taken = taken.minus(back);
        share = share.minus(back);
        if (share.lessThanOrEqualTo(0)) continue;
        inCreditable = inCreditable.plus(share);
        const month = a.credit_date!.slice(0, 7);
        months.set(month, (months.get(month) ?? new Decimal(0)).plus(share));
        if (a.credit_date! > lastDay) lastDay = a.credit_date!;
      }
      const mine = corrections.filter((x) => x.bill_id === b.bill_id);
      const corrected = mine.filter((x) => x.status === 'approved').reduce((s, x) => s.plus(x.back), new Decimal(0));
      const open = inCreditable.minus(corrected);

      const reasons: NonDeductibleVatFinding['reasons'] = [];
      if (unstored > 0) {
        reasons.push({ code: 'release_not_stored', detail: `${unstored} live application(s) stored no release: what reached 1130 would be a guess` });
      }
      if (b.foreign) {
        reasons.push({ code: 'foreign_currency', detail: 'in another currency: 1130 and 1135 moved at different rates' });
      }
      if (open.lessThan(NOISE.negated())) {
        reasons.push({ code: 'over_corrected', detail: `the corrections that stand put back ${fmt(corrected)}, more than the ${fmt(inCreditable)} released: a payment was undone after them; reverse the correction and run this again` });
      }
      const pendingDraft = mine.find((x) => x.status === 'pending_review')?.id ?? null;
      if (open.abs().lessThanOrEqualTo(NOISE) && reasons.length === 0 && !pendingDraft) continue;

      findings.push({
        billId: b.bill_id, billNumber: b.bill_number, reclassEntries: b.entries,
        moved: fmt(moved), released: fmt(released), inCreditable: fmt(inCreditable),
        corrected: fmt(corrected), open: fmt(open),
        byMonth: [...months].sort(([x], [y]) => (x < y ? -1 : 1))
          .map(([month, amount]) => ({ month, amount: fmt(amount), filed: filed.has(month) })),
        pendingDraft, lastDay, reasons,
      });
    }
    return { findings, filedMonths };
  };
  return client ? work(client) : withTransaction(work);
}

/** Why a bill's correction cannot be dated: its day's period, and the closed-period key's answer. */
export interface CorrectionBlocked {
  code: 'period_not_open' | 'month_filed';
  day: string;
  period: string;
  status: string;
  policy: string;
}

export interface PlannedCorrection {
  billId: string;
  billNumber: string;
  amount: string;
  date: string | null;
  blocked: CorrectionBlocked | null;
  payload: DraftPayload | null;
}

export interface NonDeductibleVatPlan {
  census: NonDeductibleVatCensus;
  /** The panel's answer: only `draft_correction` lets a request write. */
  policy: string;
  corrections: PlannedCorrection[];
}

/**
 * THE DRY RUN, and the plan the drafts are written from: per bill with VAT
 * left in 1130, no reason against it and no draft awaiting review, its date or
 * why it has none. Writes nothing.
 */
export async function planNonDeductibleVatCorrection(
  scope: Scope,
  options: { now?: Date } = {},
  client?: pg.PoolClient
): Promise<NonDeductibleVatPlan> {
  const work = async (c: pg.PoolClient): Promise<NonDeductibleVatPlan> => {
    const census = await censusNonDeductibleVat(scope, c);
    const policy = (await getPolicy(scope, NON_DEDUCTIBLE_VAT_CORRECTION_POLICY, c)).value;
    const due = census.findings.filter((x) => x.reasons.length === 0 && !x.pendingDraft && new Decimal(x.open).greaterThan(NOISE));
    if (due.length === 0) return { census, policy, corrections: [] };

    const periods = (await c.query<{ start: string; end: string; name: string; status: string }>(
      `SELECT start_date::text AS start, end_date::text AS "end", period_name AS name, status FROM fiscal_periods
        WHERE entity_id = $1 AND period_type = 'regular'`,
      [scope.entityId]
    )).rows;
    const periodOf = (day: string) => periods.find((p) => p.start <= day && day <= p.end);
    const filed = new Set(census.filedMonths);
    const closedAnswer = (await getPolicy(scope, CLOSED_PERIOD_POLICY, c)).value;
    const today = await todayFor(scope, { client: c, now: options.now });

    const { from, to } = reclassRoles('received');
    const codes = await c.query<{ role: string; code: string }>(
      `SELECT ar.role, a.code FROM account_roles ar JOIN accounts a ON a.id = ar.account_id AND a.entity_id = ar.entity_id
        WHERE ar.entity_id = $1 AND ar.qualifier IS NULL AND ar.role = ANY($2::text[])`,
      [scope.entityId, [from, to]]
    );
    const code = (role: string): string => {
      const hit = codes.rows.find((r) => r.role === role);
      if (!hit) throw new AccountingError('MISSING_ROLE_ACCOUNT', { key: 'error.MISSING_ROLE_ACCOUNT.unmapped', params: { role } });
      return hit.code;
    };

    const corrections = due.map((x): PlannedCorrection => {
      const amount = new Decimal(x.open).toDecimalPlaces(2);
      const own = periodOf(x.lastDay);
      let date: string | null = null;
      let blocked: CorrectionBlocked | null = null;
      if (own?.status === 'open' && !filed.has(x.lastDay.slice(0, 7))) {
        date = x.lastDay;
      } else {
        const day = today < x.lastDay ? x.lastDay : today;
        const now = periodOf(day);
        if (closedAnswer === CURRENT_PERIOD && now?.status === 'open' && !filed.has(day.slice(0, 7))) {
          date = day;
        } else {
          blocked = {
            code: own?.status === 'open' ? 'month_filed' : 'period_not_open',
            day: x.lastDay, period: own?.name ?? '—', status: own?.status ?? 'missing', policy: closedAnswer,
          };
        }
      }
      const payload: DraftPayload | null = date === null ? null : {
        entry_date: date,
        description: `Correction: VAT of bill ${x.billNumber}, reclassified as non-deductible, that a payment credited (LIVA art. 5o. fr. I)`,
        reference: nonDeductibleVatReference(x.billId),
        lines: [
          { account_code: code(from), debit: amount.toNumber(), description: `Bill ${x.billNumber}: its reclassification took this VAT out of 1135 already` },
          { account_code: code(to), credit: amount.toNumber(), description: `Bill ${x.billNumber}: non-deductible, its VAT is not creditable` },
        ],
      };
      return { billId: x.billId, billNumber: x.billNumber, amount: amount.toFixed(2), date, blocked, payload };
    });
    return { census, policy, corrections };
  };
  return client ? work(client) : withTransaction(work);
}

/**
 * THE DOOR THAT WRITES: a draft per bill for `mnemosine review`, never an
 * entry, and only under `draft_correction`. The lock on the entity's row
 * serializes two requests; the second finds the first's drafts pending.
 */
export async function draftNonDeductibleVatCorrection(
  scope: Scope,
  request: { reason: string; now?: Date }
): Promise<{ drafts: Array<{ billNumber: string; draftId: string; date: string; amount: string }>; plan: NonDeductibleVatPlan }> {
  const reason = request.reason.trim();
  if (reason === '') throw new ConflictError({ key: 'ap.non_deductible_vat_correction.reason_required' });
  return withTransaction(async (client) => {
    const locked = await client.query(
      'SELECT id FROM legal_entities WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
      [scope.entityId, scope.tenantId]
    );
    if (locked.rowCount !== 1) throw new ConflictError({ key: 'ap.non_deductible_vat_correction.entity_unknown' });
    const plan = await planNonDeductibleVatCorrection(scope, { now: request.now }, client);
    if (plan.policy !== 'draft_correction') {
      throw new ConflictError({
        key: 'ap.non_deductible_vat_correction.list_only', params: { key: NON_DEDUCTIBLE_VAT_CORRECTION_POLICY },
      });
    }
    const ready = plan.corrections.filter((x) => x.payload !== null);
    if (ready.length === 0) {
      throw new ConflictError({
        key: 'ap.non_deductible_vat_correction.nothing_to_draft',
        params: {
          named: plan.census.findings.length,
          pending: plan.census.findings.filter((x) => x.pendingDraft).length,
          blocked: plan.corrections.length,
        },
      });
    }
    const drafts = [];
    for (const x of ready) {
      const finding = plan.census.findings.find((y) => y.billId === x.billId)!;
      const draft = await createDraft(
        scope,
        {
          payload: x.payload!,
          // The figures are the census's and the accounts the entity's roles: nothing here is a guess.
          confidence: 1,
          reasoning:
            `Bill ${x.billNumber} was reclassified as non-deductible (${finding.reclassEntries}), taking ${finding.moved} out of 1135, ` +
            `and its payments released ${finding.released} to 1130: ${x.amount} of non-creditable VAT is credited ` +
            `(${finding.byMonth.map((m) => `${m.month} ${m.amount}${m.filed ? ', return filed' : ''}`).join('; ')}).`,
          model: NON_DEDUCTIBLE_VAT_CORRECTION_PRODUCER,
          userRequest: reason,
        },
        client
      );
      drafts.push({ billNumber: x.billNumber, draftId: draft.id, date: x.date!, amount: x.amount });
    }
    return { drafts, plan };
  });
}
