import type pg from 'pg';
import { query } from '../../database/connection.js';
import type { EntityScope } from '../../database/scope.js';
import { isRealCalendarDate } from '../../utils/calendar-date.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';
import { legalParameterAt, type LegalParameterInForce } from '../jurisdiction/legal-parameters.js';

// ============================================================
// THE INPUTS OF THE PROVISIONAL ISR OF A LEGAL ENTITY (#308 · MNE-001-115)
//
// LISR art. 14 needs three figures the ledger does not hold:
//
//   · the PROFIT COEFFICIENT and the TAX LOSSES pending amortization, which
//     the accountant reads off an annual return. They are captured here, each
//     with that return (its year, filing date and identification), in a table
//     by the return's fiscal year (owner decision MNE-001-114). Append-only,
//     enforced by a trigger: a correction is a new row (migration 166).
//   · the CORPORATE RATE, which is law: it is read from legal_parameters in
//     force on the last day of the month the payment covers (CFF art. 6: a
//     tax is caused by the law in force when its facts happen, not when it
//     is paid), never from a constant.
//
// WHICH RETURN A PAYMENT USES is the law's, not the latest capture's: the
// last return filed, or due, by the payment's due date (art. 14 fr. I). So
// January and February read the return before last unless the last one was
// already filed. A re-run passes asOf and reads what had been captured then.
//
// AN OLDER COEFFICIENT ONLY WHEN THE LATER RETURNS GAVE NONE (art. 14 fr. I,
// fourth paragraph; decision review #1507). A year with a tax loss gives no
// coefficient, and the payment then takes the last return that did, within
// five years. The reader cannot tell a loss year from a return nobody
// captured, so a return that gave none is captured as such (migration 389,
// `annual figure record --kind no_profit_coefficient`), and
// `coefficientReturnsNotCaptured` names the returns between the coefficient
// and the last one filed or due that say neither: the paper blocks on them.
//
// A COEFFICIENT OF ZERO IS NOT A COEFFICIENT (MNE-001-913). The coefficient
// is the fiscal profit divided by the nominal income (art. 14 fr. I, first
// paragraph): a year with no profit gives none, and a zero would settle every
// payment of the year at nothing. The capture refuses it, and a zero stored
// before that refusal (the rows are not edited) is read as the return saying
// it gave none: the reader passes over it to the last coefficient within five
// years, and `zeroCoefficientReturnsPassedOver` lets the paper name it.
//
// The calculation itself is MNE-001-059; this module only keeps and reads
// the inputs, and fails closed on what it cannot vouch for.
//
// TWO TOTALS OF THE RETURN, its accumulable income and its authorized
// deductions, are captured the same way for the deduction control of the
// LISR reform of DOF 13-11-2026 (#1486), in a table of their own (migration
// 379): the 2027 test reads them from the last return actually FILED by the
// payment's due date, art. 78-D from the previous year's return.
//
// THE PENDING LOSSES BY YEAR OF ORIGIN (MNE-001-921) have a table of their own
// too (migration 440). pending-tax-losses.ts records and reads them, and is the
// one reader of the losses of both papers: this module's single figure rules
// only when the return has no loss captured by year.
// ============================================================

/** The totals of an annual return the deduction control reads (migration 379). */
export type AnnualReturnTotalKind = 'accumulable_income' | 'authorized_deductions';
export type IncomeTaxInputKind = 'profit_coefficient' | 'pending_tax_losses' | AnnualReturnTotalKind;

/** The legal_parameters key of the corporate rate (LISR art. 9). */
export const CORPORATE_INCOME_TAX_RATE_KEY = 'income_tax.corporate_rate';

export interface IncomeTaxInputCapture {
  kind: IncomeTaxInputKind;
  /**
   * Decimal string, up to 4 places. A coefficient may exceed 1: the nominal
   * income of its denominator excludes the accumulable inflation adjustment
   * that the utilidad fiscal includes.
   */
  value: string;
  /** The year of the annual return the figure was read from. */
  sourceFiscalYear: number;
  /** When that return was filed, YYYY-MM-DD. */
  sourceFiledOn: string;
  /** How the accountant identifies that return (operation number). */
  sourceDocument: string;
  /**
   * Pending tax losses only, and required for them: the INPC month (YYYY-MM)
   * the amount is already updated through (LISR art. 57). The calculation
   * (MNE-001-059) finishes the update to the year of application.
   */
  updatedThrough?: string;
  /** A user of the scope's tenant; any other answers 404. */
  recordedBy?: string;
}

export interface IncomeTaxInput {
  id: string;
  kind: IncomeTaxInputKind;
  value: string;
  sourceFiscalYear: number;
  sourceFiledOn: string;
  sourceDocument: string;
  /** YYYY-MM, or null for a coefficient. */
  updatedThrough: string | null;
  recordedAt: string;
}

/** The monthly provisional payment whose input is asked for. */
export interface ProvisionalPayment {
  fiscalYear: number;
  /** 1..12, the month the payment covers. */
  month: number;
}

const RETURN_TOTALS: readonly IncomeTaxInputKind[] = ['accumulable_income', 'authorized_deductions'];
const KINDS: readonly IncomeTaxInputKind[] = ['profit_coefficient', 'pending_tax_losses', ...RETURN_TOTALS];
const DECIMAL_4 = /^\d+(\.\d{1,4})?$/;
/** DECIMAL(19,4): fifteen digits before the point (migration 166). */
const MAX_INTEGER_DIGITS = 15;
/** The CHECK of source_fiscal_year (migration 166). */
const YEAR_RANGE = { min: 2000, max: 2200 };
const ISO_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
/** LISR art. 14 fr. I: a coefficient from a return up to five years older. */
export const COEFFICIENT_MAX_AGE_YEARS = 5;
/** LISR art. 14: the provisional payment is due by the 17th of the next month. */
const PAYMENT_DUE_DAY = 17;

/**
 * LISR art. 76 fr. V: the annual return is filed within the three months
 * after the fiscal year ends, by 31 March for a calendar year. NOTE: incomeTaxInputForPayment says the same in its SQL
 * (make_date(source_fiscal_year + 1, 3, 31)), which the plan criterion of
 * MNE-001-115 pins; the two change together.
 */
export function annualReturnDueOn(fiscalYear: number): string {
  return `${fiscalYear + 1}-03-31`;
}

/**
 * Records one captured figure for the entity. Never overwrites: an earlier
 * capture of the same return stays as history and this one is in force.
 *
 * The entity and the user are bound inside the statement (each is copied
 * only if it belongs to the scope's tenant), so a foreign one answers 404
 * exactly like a missing one.
 */
export async function recordIncomeTaxInput(
  scope: EntityScope,
  capture: IncomeTaxInputCapture,
  client?: pg.PoolClient
): Promise<IncomeTaxInput> {
  assertCapture(capture);
  // A total of the return has no INPC month: its table (379) has no such column.
  const total = RETURN_TOTALS.includes(capture.kind);
  const who = total ? '$8' : '$9';
  const r = await run(client)<Partial<IncomeTaxInput> & { entityFound: boolean }>(
    `WITH le AS (
       SELECT id FROM legal_entities WHERE id = $1 AND tenant_id = $2
     ), who AS (
       SELECT id FROM users WHERE id = ${who}::uuid AND tenant_id = $2
     ), ins AS (
       INSERT INTO ${total ? 'income_tax_annual_return_totals' : 'income_tax_annual_inputs'}
         (entity_id, kind, value, source_fiscal_year, source_filed_on, source_document,
          ${total ? '' : 'updated_through, '}recorded_by)
       SELECT le.id, $3, $4::numeric, $5, $6::date, $7, ${total ? '' : '$8::date, '}(SELECT id FROM who)
         FROM le
        WHERE ${who}::uuid IS NULL OR EXISTS (SELECT 1 FROM who)
       RETURNING ${total ? TOTAL_COLUMNS : COLUMNS}
     )
     SELECT EXISTS (SELECT 1 FROM le) AS "entityFound", ins.*
       FROM (SELECT 1) AS one LEFT JOIN ins ON true`,
    [scope.entityId, scope.tenantId, capture.kind, capture.value, capture.sourceFiscalYear,
     capture.sourceFiledOn, capture.sourceDocument.trim(),
     ...(total ? [] : [capture.updatedThrough ? `${capture.updatedThrough}-01` : null]), capture.recordedBy ?? null]
  );
  const row = r.rows[0];
  if (!row?.entityFound) throw new NotFoundError('Entity', scope.entityId);
  if (!row.id) throw new NotFoundError('User', capture.recordedBy);
  const { entityFound: _entityFound, ...input } = row;
  return input as IncomeTaxInput;
}

/**
 * The figure a provisional payment uses: from the latest return filed, or
 * due, by the payment's due date (LISR art. 14 fr. I) and, for a coefficient,
 * no more than five years older than the payment's year; within that return,
 * the latest capture. `asOf` (an ISO timestamp) reads only what had been
 * captured by then, so a re-run explains the payment as it was filed.
 *
 * A coefficient captured before a capture of its return as giving none
 * (migration 389), or before a zero of its return, is set aside, and the next
 * older return is read. A zero is never returned (MNE-001-913).
 *
 * Null when nothing applicable was captured. Null is not zero: the caller
 * decides what a missing coefficient means. An entity outside the scope's
 * tenant answers 404, never null.
 */
export async function incomeTaxInputForPayment(
  scope: EntityScope,
  kind: IncomeTaxInputKind,
  payment: ProvisionalPayment,
  options: { asOf?: string } = {},
  client?: pg.PoolClient
): Promise<IncomeTaxInput | null> {
  const dueOn = provisionalPaymentDueOn(payment);
  const r = await run(client)<Partial<IncomeTaxInput>>(
    `SELECT t.* FROM legal_entities le
       LEFT JOIN LATERAL (
         SELECT ${COLUMNS}
           FROM income_tax_annual_inputs
          WHERE entity_id = le.id AND kind = $3
            AND source_fiscal_year < $4
            -- #1507 · a return captured later as giving no coefficient sets this one aside.
            AND (kind <> 'profit_coefficient' OR NOT EXISTS (
                   SELECT 1 FROM income_tax_returns_without_coefficient n
                    WHERE n.entity_id = le.id AND n.source_fiscal_year = income_tax_annual_inputs.source_fiscal_year
                      AND n.recorded_at > income_tax_annual_inputs.recorded_at
                      AND ($7::timestamptz IS NULL OR n.recorded_at <= $7::timestamptz)))
            -- MNE-001-913 · a zero is no coefficient, and a later zero of the same return sets this one aside.
            AND (kind <> 'profit_coefficient' OR (value > 0 AND NOT EXISTS (
                   SELECT 1 FROM income_tax_annual_inputs z
                    WHERE z.entity_id = le.id AND z.kind = 'profit_coefficient' AND z.value = 0
                      AND z.source_fiscal_year = income_tax_annual_inputs.source_fiscal_year
                      AND z.seq > income_tax_annual_inputs.seq
                      AND ($7::timestamptz IS NULL OR z.recorded_at <= $7::timestamptz))))
            AND (kind <> 'profit_coefficient' OR source_fiscal_year >= $4 - $5)
            AND (source_filed_on <= $6::date
                 OR make_date(source_fiscal_year + 1, 3, 31) <= $6::date)
            AND ($7::timestamptz IS NULL OR recorded_at <= $7::timestamptz)
          ORDER BY source_fiscal_year DESC, seq DESC
          LIMIT 1
       ) t ON true
      WHERE le.id = $1 AND le.tenant_id = $2`,
    [scope.entityId, scope.tenantId, kind, payment.fiscalYear, COEFFICIENT_MAX_AGE_YEARS,
     dueOn, options.asOf ?? null]
  );
  if (r.rows.length === 0) throw new NotFoundError('Entity', scope.entityId);
  const row = r.rows[0];
  return row.id ? (row as IncomeTaxInput) : null;
}

/**
 * A total of the return of `fiscalYear` (the latest capture of it), or null
 * when none was captured. Art. 78-D reads the previous year's accumulable
 * income from the same return the pending losses come from.
 */
export async function annualReturnTotalOf(
  scope: EntityScope,
  kind: AnnualReturnTotalKind,
  fiscalYear: number,
  client?: pg.PoolClient
): Promise<IncomeTaxInput | null> {
  const r = await run(client)<Partial<IncomeTaxInput>>(
    `SELECT t.* FROM legal_entities le
       LEFT JOIN LATERAL (
         SELECT ${TOTAL_COLUMNS} FROM income_tax_annual_return_totals
          WHERE entity_id = le.id AND kind = $3 AND source_fiscal_year = $4
          ORDER BY seq DESC LIMIT 1
       ) t ON true
      WHERE le.id = $1 AND le.tenant_id = $2`,
    [scope.entityId, scope.tenantId, kind, fiscalYear]
  );
  if (r.rows.length === 0) throw new NotFoundError('Entity', scope.entityId);
  const row = r.rows[0];
  return row.id ? (row as IncomeTaxInput) : null;
}

/**
 * The fiscal year of the last annual return the entity had FILED by the
 * payment's due date, or null when no capture says one was: the last annual
 * return filed, which the decree of DOF 13-11-2026 (second article, fr. I)
 * tests. Unlike art. 14 fr. I, a return only due does not count. Every
 * capture names its return and when it was filed, so any of them, of any of
 * the four tables, witnesses that the return was filed; the newest fiscal
 * year wins.
 */
export async function lastFiledAnnualReturnYear(
  scope: EntityScope,
  payment: ProvisionalPayment,
  client?: pg.PoolClient
): Promise<number | null> {
  const r = await run(client)<{ year: number | null }>(
    `SELECT (SELECT max(source_fiscal_year) FROM (
               SELECT source_fiscal_year, source_filed_on FROM income_tax_annual_inputs WHERE entity_id = le.id
               UNION ALL
               SELECT source_fiscal_year, source_filed_on FROM income_tax_annual_return_totals WHERE entity_id = le.id
               UNION ALL
               SELECT source_fiscal_year, source_filed_on FROM income_tax_returns_without_coefficient WHERE entity_id = le.id
               UNION ALL
               SELECT source_fiscal_year, source_filed_on FROM income_tax_pending_losses WHERE entity_id = le.id
             ) f
             WHERE f.source_fiscal_year < $3 AND f.source_filed_on <= $4::date) AS year
       FROM legal_entities le
      WHERE le.id = $1 AND le.tenant_id = $2`,
    [scope.entityId, scope.tenantId, payment.fiscalYear, provisionalPaymentDueOn(payment)]
  );
  if (r.rows.length === 0) throw new NotFoundError('Entity', scope.entityId);
  return r.rows[0].year;
}

/** A return captured as giving no profit coefficient (migration 389). */
export interface ReturnWithoutCoefficient {
  id: string;
  sourceFiscalYear: number;
  sourceFiledOn: string;
  sourceDocument: string;
  recordedAt: string;
}

/**
 * Records that the annual return of a year gave no profit coefficient (LISR
 * art. 14 fr. I, fourth paragraph: a tax loss), so the payments pass over it
 * to the last return that gave one. Append-only, bound to the scope's tenant
 * inside the statement as recordIncomeTaxInput is.
 */
export async function recordNoProfitCoefficient(
  scope: EntityScope,
  capture: Omit<IncomeTaxInputCapture, 'kind' | 'value' | 'updatedThrough'>,
  client?: pg.PoolClient
): Promise<ReturnWithoutCoefficient> {
  // A placeholder figure: this capture states none, only its return is checked.
  assertCapture({ ...capture, kind: 'profit_coefficient', value: '1' });
  const r = await run(client)<Partial<ReturnWithoutCoefficient> & { entityFound: boolean }>(
    `WITH le AS (
       SELECT id FROM legal_entities WHERE id = $1 AND tenant_id = $2
     ), who AS (
       SELECT id FROM users WHERE id = $6::uuid AND tenant_id = $2
     ), ins AS (
       INSERT INTO income_tax_returns_without_coefficient
         (entity_id, source_fiscal_year, source_filed_on, source_document, recorded_by)
       SELECT le.id, $3, $4::date, $5, (SELECT id FROM who)
         FROM le
        WHERE $6::uuid IS NULL OR EXISTS (SELECT 1 FROM who)
       RETURNING id, source_fiscal_year AS "sourceFiscalYear",
         to_char(source_filed_on, 'YYYY-MM-DD') AS "sourceFiledOn", source_document AS "sourceDocument",
         to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"
     )
     SELECT EXISTS (SELECT 1 FROM le) AS "entityFound", ins.*
       FROM (SELECT 1) AS one LEFT JOIN ins ON true`,
    [scope.entityId, scope.tenantId, capture.sourceFiscalYear, capture.sourceFiledOn,
     capture.sourceDocument.trim(), capture.recordedBy ?? null]
  );
  const row = r.rows[0];
  if (!row?.entityFound) throw new NotFoundError('Entity', scope.entityId);
  if (!row.id) throw new NotFoundError('User', capture.recordedBy);
  const { entityFound: _entityFound, ...saved } = row;
  return saved as ReturnWithoutCoefficient;
}

/**
 * #1507 · The returns art. 14 fr. I would read BEFORE the coefficient's own:
 * every fiscal year after `coefficientYear`, up to the last return filed or
 * due by the payment's due date, that no capture says gave no coefficient.
 * A zero that is its return's latest coefficient capture says so too
 * (MNE-001-913).
 * Newest first; empty when the coefficient is the one the law picks. A
 * coefficient of one of those years would already have been read, so a year
 * listed here has none captured either way.
 */
export async function coefficientReturnsNotCaptured(
  scope: EntityScope,
  payment: ProvisionalPayment,
  coefficientYear: number,
  client?: pg.PoolClient
): Promise<number[]> {
  const dueOn = provisionalPaymentDueOn(payment);
  const lastDue = annualReturnDueOn(payment.fiscalYear - 1) <= dueOn ? payment.fiscalYear - 1 : payment.fiscalYear - 2;
  const last = Math.max(lastDue, (await lastFiledAnnualReturnYear(scope, payment, client)) ?? lastDue);
  if (coefficientYear >= last) return [];
  const r = await run(client)<{ year: number }>(
    `SELECT DISTINCT n.source_fiscal_year AS year
       FROM legal_entities le
       JOIN income_tax_returns_without_coefficient n ON n.entity_id = le.id
      WHERE le.id = $1 AND le.tenant_id = $2
        AND n.source_fiscal_year > $3 AND n.source_fiscal_year <= $4
        AND NOT EXISTS (SELECT 1 FROM income_tax_annual_inputs c
                         WHERE c.entity_id = le.id AND c.kind = 'profit_coefficient'
                           AND c.source_fiscal_year = n.source_fiscal_year AND c.recorded_at > n.recorded_at)
     UNION
     SELECT z.source_fiscal_year AS year
       FROM legal_entities le
       JOIN income_tax_annual_inputs z ON z.entity_id = le.id AND z.kind = 'profit_coefficient' AND z.value = 0
      WHERE le.id = $1 AND le.tenant_id = $2
        AND z.source_fiscal_year > $3 AND z.source_fiscal_year <= $4
        AND NOT EXISTS (SELECT 1 FROM income_tax_annual_inputs c
                         WHERE c.entity_id = le.id AND c.kind = 'profit_coefficient'
                           AND c.source_fiscal_year = z.source_fiscal_year AND c.seq > z.seq)`,
    [scope.entityId, scope.tenantId, coefficientYear, last]
  );
  const none = new Set(r.rows.map((x) => x.year));
  const missing: number[] = [];
  for (let y = last; y > coefficientYear; y--) if (!none.has(y)) missing.push(y);
  return missing;
}

/**
 * MNE-001-913 · The returns whose coefficient the reader passed over because
 * it is a zero: every fiscal year after `coefficientYear` and before the
 * payment's, filed or due by its due date, whose latest coefficient capture
 * is a zero and that no later capture says gave none. Newest first. The paper
 * names them, with the coefficient it used instead.
 */
export async function zeroCoefficientReturnsPassedOver(
  scope: EntityScope,
  payment: ProvisionalPayment,
  coefficientYear: number,
  client?: pg.PoolClient
): Promise<number[]> {
  const r = await run(client)<{ year: number }>(
    `SELECT DISTINCT z.source_fiscal_year AS year
       FROM legal_entities le
       JOIN income_tax_annual_inputs z ON z.entity_id = le.id AND z.kind = 'profit_coefficient' AND z.value = 0
      WHERE le.id = $1 AND le.tenant_id = $2
        AND z.source_fiscal_year > $3 AND z.source_fiscal_year < $4
        AND (z.source_filed_on <= $5::date OR make_date(z.source_fiscal_year + 1, 3, 31) <= $5::date)
        AND NOT EXISTS (SELECT 1 FROM income_tax_annual_inputs c
                         WHERE c.entity_id = le.id AND c.kind = 'profit_coefficient'
                           AND c.source_fiscal_year = z.source_fiscal_year AND c.seq > z.seq)
        AND NOT EXISTS (SELECT 1 FROM income_tax_returns_without_coefficient n
                         WHERE n.entity_id = le.id AND n.source_fiscal_year = z.source_fiscal_year
                           AND n.recorded_at > z.recorded_at)
      ORDER BY year DESC`,
    [scope.entityId, scope.tenantId, coefficientYear, payment.fiscalYear, provisionalPaymentDueOn(payment)]
  );
  return r.rows.map((x) => x.year);
}

/** The 17th of the month after the one the payment covers (LISR art. 14). */
export function provisionalPaymentDueOn(p: ProvisionalPayment): string {
  if (!Number.isInteger(p.fiscalYear) || !Number.isInteger(p.month) || p.month < 1 || p.month > 12) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.income_tax_input.payment_month', params: { year: String(p.fiscalYear), month: String(p.month) } }, 'month');
  }
  const year = p.month === 12 ? p.fiscalYear + 1 : p.fiscalYear;
  const month = p.month === 12 ? 1 : p.month + 1;
  return `${year}-${String(month).padStart(2, '0')}-${PAYMENT_DUE_DAY}`;
}

/**
 * The corporate ISR rate in force on `onDate`, with its date of entry and its
 * source. A provisional payment passes the last day of the month it covers
 * (CFF art. 6), not the day it is paid. Fails closed (LegalParameterUnavailableError) when
 * the law has no row for that date.
 */
export function corporateIncomeTaxRateAt(
  onDate: string,
  client?: pg.PoolClient
): Promise<LegalParameterInForce> {
  return legalParameterAt('MX', CORPORATE_INCOME_TAX_RATE_KEY, onDate, client);
}

const COLUMNS = `id, kind, value::text AS value, source_fiscal_year AS "sourceFiscalYear",
       to_char(source_filed_on, 'YYYY-MM-DD') AS "sourceFiledOn", source_document AS "sourceDocument",
       to_char(updated_through, 'YYYY-MM') AS "updatedThrough",
       to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"`;

const TOTAL_COLUMNS = `id, kind, value::text AS value, source_fiscal_year AS "sourceFiscalYear",
       to_char(source_filed_on, 'YYYY-MM-DD') AS "sourceFiledOn", source_document AS "sourceDocument",
       NULL::text AS "updatedThrough",
       to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"`;

function run(client?: pg.PoolClient) {
  return client
    ? <T extends pg.QueryResultRow>(sql: string, params: unknown[]) => client.query<T>(sql, params)
    : query;
}

/**
 * The same rules the table's CHECKs hold, said to the accountant in words
 * before Postgres says them as a constraint name.
 */
function assertCapture(c: IncomeTaxInputCapture): void {
  if (!KINDS.includes(c.kind)) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.income_tax_input.kind', params: { kind: String(c.kind), known: KINDS.join(', ') } }, 'kind');
  }
  if (!Number.isInteger(c.sourceFiscalYear)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.income_tax_input.year_not_integer' }, 'sourceFiscalYear');
  }
  if (c.sourceFiscalYear < YEAR_RANGE.min || c.sourceFiscalYear > YEAR_RANGE.max) {
    throw new ValidationError(
      { key: 'income_tax_input.year_out_of_range', params: { ...YEAR_RANGE, year: c.sourceFiscalYear } },
      'sourceFiscalYear');
  }
  if (!DECIMAL_4.test(c.value)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.income_tax_input.value_format', params: { value: String(c.value) } }, 'value');
  }
  if (c.value.split('.')[0].length > MAX_INTEGER_DIGITS) {
    throw new ValidationError({ key: 'income_tax_input.value_too_large', params: { value: c.value } }, 'value');
  }
  // MNE-001-913 · a year with no profit gives no coefficient (LISR art. 14 fr. I): never a zero.
  if (c.kind === 'profit_coefficient' && /^0*(\.0*)?$/.test(c.value)) {
    throw new ValidationError({ key: 'income_tax_input.coefficient_zero' }, 'value');
  }
  if (c.sourceDocument.trim() === '') {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.income_tax_input.source_missing' }, 'sourceDocument');
  }
  if (!isRealCalendarDate(c.sourceFiledOn)) {
    throw new ValidationError(
      { key: 'income_tax_input.filed_on_not_a_day', params: { value: c.sourceFiledOn } }, 'sourceFiledOn');
  }
  if (c.sourceFiledOn <= `${c.sourceFiscalYear}-12-31`) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.income_tax_input.filed_inside_year', params: { year: String(c.sourceFiscalYear), filedOn: c.sourceFiledOn } },
      'sourceFiledOn');
  }
  const losses = c.kind === 'pending_tax_losses';
  if (losses !== (c.updatedThrough !== undefined) ||
      (c.updatedThrough !== undefined && !ISO_MONTH.test(c.updatedThrough))) {
    throw new ValidationError(
      { key: losses ? 'error.VALIDATION_ERROR.income_tax_input.update_month_required' : 'error.VALIDATION_ERROR.income_tax_input.update_month_only_for_losses' },
      'updatedThrough');
  }
}

/** For pending-tax-losses.ts, whose captures are figures of the same returns. */
export { assertCapture as assertIncomeTaxCapture, run as runOn };
