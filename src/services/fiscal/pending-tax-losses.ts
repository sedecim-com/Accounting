import Decimal from 'decimal.js';
import type pg from 'pg';
import type { EntityScope } from '../../database/scope.js';
import type { TranslationKey } from '../../i18n/index.js';
import { NotFoundError, ValidationError, type KeyedText } from '../../utils/errors.js';
import { factorEntrePeriodos } from './inpc/inpc-service.js';
import { exigirPeriodo, formatearPeriodo, type Periodo } from './inpc/periodo.js';
import {
  assertIncomeTaxCapture,
  incomeTaxInputForPayment,
  runOn,
  type IncomeTaxInputCapture,
  type ProvisionalPayment,
} from './provisional-income-tax-inputs.js';

// ============================================================
// THE PENDING TAX LOSSES A PAPER APPLIES — MNE-001-921 (#1388)
//
// ONE READER FOR BOTH PAPERS, the provisional ISR of LISR art. 14 and the
// annual one of art. 9, so the two cannot apply different losses.
//
// LISR art. 57, whose text the corpus quotes: a loss can be taken
// off the profit of the ten following years, so the loss of 2016 serves 2026
// and not 2027: loss year + 10 >= year of the paper. Each one is updated by
// the INPC on its own. A year of the loss that is not kept cannot lapse, so:
//
//   · when the return of the previous year has captures by year of origin
//     (migration 440), they rule: the highest seq of each year. What lapsed is
//     out and named, what lapses this year is in and named.
//   · when it has none, the single figure of migration 166 rules, whole, as
//     before: it does not say which part lapsed.
//   · when it has both and they do not add up to the same, the difference is
//     named and the ones by year rule.
//
// The losses are those left at the close of the previous year, so an older
// return's are stale: they still hold what the year after it took. That rule
// is the same for the two ways of capturing them.
//
// ROUNDED ONCE, ON THE SUM, at the decimals each paper states (LOSS_DECIMALS):
// the annual one the cent, and the provisional one four, as its settlement has
// always read them. The lines share the total's last decimals (shareRounded):
// rounded one by one, two losses could add up to more than the same losses
// captured as one figure. So the two ways of capturing give one same tax.
//
// THE WARNINGS DO NOT WAIT FOR THE INPC: what lapsed, what lapses this year and
// what does not agree are facts of the captures, so they come out with the
// losses and also when a missing index stops them.
//
// It reads and updates; how much of it a profit takes is each paper's.
// ============================================================

/** LISR art. 57, first paragraph. */
export const LOSS_LIFE_YEARS = 10;
/** The first year of LISR arts. 78-A to 78-E (DOF 13-11-2026): what art. 78-C did not let a year take goes on for twenty. */
const FIRST_YEAR_OF_LOSS_LIMIT = 2027;
/**
 * The decimals of the updated losses in each paper. NOTE: the provisional one
 * keeps four and not two, because its settlement rounds again: a loss cut to the
 * cent first (102.50 for 102.5050) gives another payment.
 */
export const LOSS_DECIMALS = { annual: 2, provisional: 4 } as const;

/** The loss of one year, in force and alive for the paper. */
export interface PendingLoss {
  lossYear: number;
  /** As the return states it, updated through `updatedThrough`. */
  value: string;
  updatedThrough: string;
  updatedTo: string;
  /** The INPC quotient as it comes out, below 1 included. */
  factor: string;
  /** What multiplied the loss: never below 1. */
  factorApplied: string;
  /** value x factorApplied, at the decimals of the paper: its share of the total. */
  updated: string;
  sourceFiledOn: string;
  sourceDocument: string;
}

export interface PendingLosses {
  sourceFiscalYear: number;
  sourceFiledOn: string;
  sourceDocument: string;
  value: string;
  /** Null when the losses by year are not all updated through the same month. */
  updatedThrough: string | null;
  updatedTo: string;
  /** Null when the losses by year do not share one quotient. */
  factor: string | null;
  /** Null when the losses by year do not share one factor applied. */
  factorApplied: string | null;
  /** At the decimals of the paper, and the sum of the ones by year. */
  updated: string;
  /** Oldest first. Null when the single figure of the return rules. */
  byOrigin: PendingLoss[] | null;
}

export interface LossFinding {
  /** LAST-YEAR, LAPSED or DIFFER: each paper puts its own prefix. */
  code: 'LAST-YEAR' | 'LAPSED' | 'DIFFER';
  text: KeyedText;
}

export type PendingLossReading =
  | { kind: 'none' }
  | { kind: 'stale'; sourceFiscalYear: number }
  /** The INPC of a month is missing. `lossYear` is null for the single figure. The warnings stand all the same. */
  | { kind: 'not_updated'; lossYear: number | null; updatedThrough: string; updatedTo: string; reason: string; findings: LossFinding[] }
  | { kind: 'losses'; losses: PendingLosses; findings: LossFinding[] };

/**
 * The figures of one notice as they were captured, all with the same decimals:
 * two when the cent holds them whole, or the four a capture keeps. So a notice
 * that says two figures differ never prints them alike.
 */
export function inFull(...figures: Decimal.Value[]): string[] {
  const places = figures.every((f) => new Decimal(f).decimalPlaces() <= 2) ? 2 : 4;
  return figures.map((f) => new Decimal(f).toFixed(places));
}

const toCents = (d: Decimal.Value): Decimal => new Decimal(d).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

/** CFF art. 17-A, fifth paragraph: when the quotient is below 1, the factor applied is 1. */
export function appliedUpdateFactor(quotient: string): string {
  return new Decimal(quotient).lt(1) ? '1.0000' : quotient;
}

/** Beside a factor applied that is not the quotient, what the quotient was; empty when they are the same. */
export function factorFloorNote(quotient: string): string {
  return new Decimal(quotient).lt(1) ? `INPC ${quotient} < 1, CFF 17-A` : '';
}

export function applyUpdateFactor(amount: Decimal.Value, quotient: string): Decimal {
  return new Decimal(amount).times(appliedUpdateFactor(quotient));
}

/**
 * The amounts at `places` decimals that add up to their sum rounded there. Each
 * is cut, and the units missing go one by one to the amounts cut the most; the
 * first one wins a tie. No share is a whole unit away from its amount.
 */
export function shareRounded(amounts: readonly Decimal.Value[], places: number): { total: string; shares: string[] } {
  const unit = new Decimal(10).pow(-places);
  const total = amounts.reduce<Decimal>((s, a) => s.plus(a), new Decimal(0)).toDecimalPlaces(places, Decimal.ROUND_HALF_UP);
  const shares = amounts.map((a) => new Decimal(a).toDecimalPlaces(places, Decimal.ROUND_DOWN));
  const missing = total.minus(shares.reduce((s, x) => s.plus(x), new Decimal(0))).div(unit).toNumber();
  amounts.map((a, i) => ({ i, cut: new Decimal(a).minus(shares[i]) }))
    .sort((a, b) => b.cut.comparedTo(a.cut) || a.i - b.i)
    .slice(0, missing)
    .forEach(({ i }) => { shares[i] = shares[i].plus(unit); });
  return { total: total.toFixed(places), shares: shares.map((x) => x.toFixed(places)) };
}

/**
 * What of each loss a profit takes, the oldest first, and what is left of it.
 * The profit keeps four decimals: what it takes is rounded to the cent once,
 * before it is shared, so applied + left is each loss as printed.
 */
export function takeOldestFirst<T extends { updated: Decimal.Value }>(
  losses: readonly T[],
  applied: Decimal.Value
): Array<T & { applied: string; left: string }> {
  let rest = toCents(applied);
  return losses.map((l) => {
    const updated = toCents(l.updated);
    const taken = Decimal.min(updated, rest);
    rest = rest.minus(taken);
    return { ...l, applied: taken.toFixed(2), left: updated.minus(taken).toFixed(2) };
  });
}

interface StoredLoss {
  lossYear: number;
  value: string;
  updatedThrough: string;
  sourceFiledOn: string;
  sourceDocument: string;
  seq: string;
}

/** The factor from the month the amount is updated through to the target; 1.0000 when it is already there. */
async function factorTo(target: Periodo, updatedThrough: string): Promise<string> {
  if (formatearPeriodo(target) <= updatedThrough) return '1.0000';
  return (await factorEntrePeriodos(exigirPeriodo(updatedThrough), target)).factor;
}

/**
 * The losses left at the close of the year before `year`, updated to `target`
 * and stated at the decimals of `paper`.
 * Bounded by the entity and its tenant; a foreign entity answers 404.
 */
export async function pendingLossesFor(
  scope: EntityScope,
  year: number,
  target: Periodo,
  paper: keyof typeof LOSS_DECIMALS,
  client?: pg.PoolClient
): Promise<PendingLossReading> {
  const places = LOSS_DECIMALS[paper];
  // December's due date admits every return of the previous year, so it finds that one if captured.
  const single = await incomeTaxInputForPayment(scope, 'pending_tax_losses', decemberOf(year), {}, client);
  const { rows } = await runOn(client)<StoredLoss & { sourceFiscalYear: number }>(
    `SELECT DISTINCT ON (l.loss_year) l.source_fiscal_year AS "sourceFiscalYear", l.loss_year AS "lossYear", l.amount::text AS value,
            to_char(l.updated_through, 'YYYY-MM') AS "updatedThrough", to_char(l.source_filed_on, 'YYYY-MM-DD') AS "sourceFiledOn",
            l.source_document AS "sourceDocument", l.seq::text AS seq
       FROM income_tax_pending_losses l
       JOIN legal_entities le ON le.id = l.entity_id AND le.tenant_id = $2
      WHERE l.entity_id = $1
        AND l.source_fiscal_year = (SELECT max(m.source_fiscal_year) FROM income_tax_pending_losses m
                                     WHERE m.entity_id = $1 AND m.source_fiscal_year < $3)
      ORDER BY l.loss_year, l.seq DESC`,
    [scope.entityId, scope.tenantId, year]
  );
  const newest = Math.max(single?.sourceFiscalYear ?? 0, rows[0]?.sourceFiscalYear ?? 0);
  if (newest === 0) return { kind: 'none' };
  if (newest < year - 1) return { kind: 'stale', sourceFiscalYear: newest };

  const updatedTo = formatearPeriodo(target);
  if (rows[0]?.sourceFiscalYear !== year - 1) {
    const input = single as NonNullable<typeof single>;
    const updatedThrough = input.updatedThrough as string;
    try {
      const factor = await factorTo(target, updatedThrough);
      return { kind: 'losses', findings: [], losses: {
        sourceFiscalYear: input.sourceFiscalYear, sourceFiledOn: input.sourceFiledOn, sourceDocument: input.sourceDocument,
        value: input.value, updatedThrough, updatedTo, factor, factorApplied: appliedUpdateFactor(factor),
        updated: applyUpdateFactor(input.value, factor).toFixed(places), byOrigin: null,
      } };
    } catch (e) {
      return { kind: 'not_updated', lossYear: null, updatedThrough, updatedTo, reason: (e as Error).message, findings: [] };
    }
  }

  // A loss used up is a row of 0: nothing to update, to warn about or to print.
  const pending = rows.filter((r) => !new Decimal(r.value).isZero());
  const alive = pending.filter((r) => r.lossYear + LOSS_LIFE_YEARS >= year);
  const lapsed = pending.filter((r) => r.lossYear + LOSS_LIFE_YEARS < year);
  const findings: LossFinding[] = [];
  const note = (code: LossFinding['code'], key: TranslationKey, params: Record<string, string | number>): void => {
    findings.push({ code, text: { key, params } });
  };
  const listed = (xs: ReadonlyArray<{ lossYear: number; value: string }>): string => {
    const values = inFull(...xs.map((x) => x.value));
    return xs.map((x, i) => `${x.lossYear}: ${values[i]}`).join(', ');
  };
  const total = (xs: ReadonlyArray<{ value: string }>): Decimal => xs.reduce((s, x) => s.plus(x.value), new Decimal(0));
  const lastYear = alive.filter((r) => r.lossYear + LOSS_LIFE_YEARS === year);
  if (lastYear.length > 0) {
    note('LAST-YEAR', 'income_tax.losses.finding.last_year',
      { year, losses: listed(lastYear), limited: year >= FIRST_YEAR_OF_LOSS_LIMIT ? 'yes' : 'no' });
  }
  if (lapsed.length > 0) {
    const limited = lapsed.some((r) => year > FIRST_YEAR_OF_LOSS_LIMIT && r.lossYear + LOSS_LIFE_YEARS >= FIRST_YEAR_OF_LOSS_LIMIT);
    note('LAPSED', 'income_tax.losses.finding.lapsed', { year, losses: listed(lapsed), limited: limited ? 'yes' : 'no' });
  }
  if (single?.sourceFiscalYear === year - 1 && !total(pending).equals(single.value)) {
    const [byYear, asOne] = inFull(total(pending), single.value);
    note('DIFFER', 'income_tax.losses.finding.differ', { year: year - 1, by_year: byYear, single: asOne });
  }

  const exact: PendingLoss[] = [];
  for (const r of alive) {
    try {
      const factor = await factorTo(target, r.updatedThrough);
      exact.push({
        lossYear: r.lossYear, value: r.value, updatedThrough: r.updatedThrough, updatedTo, factor,
        factorApplied: appliedUpdateFactor(factor), updated: applyUpdateFactor(r.value, factor).toFixed(), sourceFiledOn: r.sourceFiledOn, sourceDocument: r.sourceDocument,
      });
    } catch (e) {
      return { kind: 'not_updated', lossYear: r.lossYear, updatedThrough: r.updatedThrough, updatedTo, reason: (e as Error).message, findings };
    }
  }
  const { total: updated, shares } = shareRounded(exact.map((l) => l.updated), places);
  const byOrigin = exact.map((l, i) => ({ ...l, updated: shares[i] }));

  // The return, as its last capture identifies it.
  const last = rows.reduce((a, b) => (BigInt(b.seq) > BigInt(a.seq) ? b : a));
  const shared = <K extends 'updatedThrough' | 'factor' | 'factorApplied'>(k: K): string | null =>
    byOrigin.length > 0 && byOrigin.every((l) => l[k] === byOrigin[0][k]) ? byOrigin[0][k] : null;
  return { kind: 'losses', findings, losses: {
    sourceFiscalYear: year - 1, sourceFiledOn: last.sourceFiledOn, sourceDocument: last.sourceDocument,
    value: total(alive).toFixed(4), updatedThrough: shared('updatedThrough'), updatedTo, factor: shared('factor'), factorApplied: shared('factorApplied'),
    updated, byOrigin,
  } };
}

const decemberOf = (fiscalYear: number): ProvisionalPayment => ({ fiscalYear, month: 12 });

export interface PendingLossCapture extends Omit<IncomeTaxInputCapture, 'kind' | 'updatedThrough'> {
  /** The fiscal year the loss occurred in. */
  lossYear: number;
  updatedThrough: string;
}

/**
 * Records what a return leaves pending of the loss of one year. Append-only:
 * an earlier capture of the same return and year stays as history and this one
 * is in force. The entity and the user are bound inside the statement, as
 * recordIncomeTaxInput does, so a foreign one answers 404.
 */
export async function recordPendingLoss(
  scope: EntityScope,
  capture: PendingLossCapture,
  client?: pg.PoolClient
): Promise<{ id: string; value: string; updatedThrough: string; recordedAt: string }> {
  const { lossYear, sourceFiscalYear, updatedThrough } = capture;
  assertIncomeTaxCapture({ ...capture, kind: 'pending_tax_losses' });
  if (!Number.isInteger(lossYear) || lossYear < 2000 || lossYear > sourceFiscalYear) {
    throw new ValidationError({ key: 'income_tax_input.loss_year_invalid', params: { value: String(lossYear), year: sourceFiscalYear } }, 'lossYear');
  }
  if (updatedThrough < `${lossYear}-01`) {
    throw new ValidationError({ key: 'income_tax_input.updated_before_loss', params: { value: updatedThrough, loss_year: lossYear } }, 'updatedThrough');
  }
  const { rows: [row] } = await runOn(client)<{ found: boolean; id: string | null; value: string; updatedThrough: string; recordedAt: string }>(
    `WITH le AS (SELECT id FROM legal_entities WHERE id = $1 AND tenant_id = $2),
          who AS (SELECT id FROM users WHERE id = $9::uuid AND tenant_id = $2),
          ins AS (
            INSERT INTO income_tax_pending_losses
              (entity_id, source_fiscal_year, loss_year, amount, updated_through, source_filed_on, source_document, recorded_by)
            SELECT le.id, $3, $4, $5::numeric, $6::date, $7::date, $8, (SELECT id FROM who)
              FROM le WHERE $9::uuid IS NULL OR EXISTS (SELECT 1 FROM who)
            RETURNING id, amount::text AS value, to_char(updated_through, 'YYYY-MM') AS "updatedThrough",
              to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt")
     SELECT EXISTS (SELECT 1 FROM le) AS found, ins.* FROM (SELECT 1) AS one LEFT JOIN ins ON true`,
    [scope.entityId, scope.tenantId, sourceFiscalYear, lossYear, capture.value, `${updatedThrough}-01`, capture.sourceFiledOn,
     capture.sourceDocument.trim(), capture.recordedBy ?? null]
  );
  if (!row?.found) throw new NotFoundError('Entity', scope.entityId);
  if (!row.id) throw new NotFoundError('User', capture.recordedBy);
  return { id: row.id, value: row.value, updatedThrough: row.updatedThrough, recordedAt: row.recordedAt };
}
