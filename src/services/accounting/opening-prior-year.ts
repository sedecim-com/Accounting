import type pg from 'pg';
import { query } from '../../database/connection.js';
import { ConflictError } from '../../utils/errors.js';
import type { MessageParams, TranslationKey } from '../../i18n/index.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { ensureFiscalYear } from './fiscal-calendar-service.js';
import { carryForwardBalances, closeFiscalYearIfSealed } from './period-close.js';
import type { OpeningFinding } from './opening-balance.js';

// ============================================================
// MNE-001-1216 (#1078) · THE OPENING IS THE CLOSING BALANCE OF THE YEAR BEFORE
//
// The owner's answer to MNE-001-877 (option B, #1289 Q6), for every new load:
// the first trial balance after a migration declares the opening as its
// SaldoIni, equal to the SaldoFin the client filed from the previous system,
// and as its debits and credits only the month's own movements.
//
// So the opening is no longer dated on the first day of the year it opens,
// inside that year's first month. It is dated on the cutoff day, the last day
// of the PREVIOUS fiscal year, which the load creates when the entity does not
// keep it, and which is born sealed: every period hard-closed, the year
// closed, and the carry-forward that already exists (`carryForwardBalances`)
// seeds the first month's beginning balances with it. Every reader of the
// ledger then sees the same thing: an initial balance derived from the ledger
// (everything posted before the first day) and one carried by the hard close
// (the panel's other answer on where the initial balance comes from) are both
// the file's.
//
// The year holds nothing else, which is what keeps its closing balance the
// previous system's: a year in which this system already posted is refused.
// Sealed, it cannot take a second opening: a reload reopens its month first,
// as any change to a sealed year does.
//
// A LOAD ALREADY MADE DOES NOT CHANGE, and is told apart by its date: its
// opening is dated on the first day of its own year, inside it. Nothing
// rewrites it, and `sealYearOfOpening` leaves its year alone.
// ============================================================

/** The cutoff: the day before the fiscal year the opening opens starts. */
export function cutoffDayBefore(startDate: string): string {
  const [y, m, d] = startDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

/** A finding of the year before, written by key. */
function priorYearFinding(rule: string, key: TranslationKey, params: MessageParams): OpeningFinding {
  return { regla: rule, severidad: 'bloquea', mensaje: `${key} ${JSON.stringify(params)}`, messageKey: { key, params } };
}

/**
 * What stops an opening dated `cutoff` from closing the year that ends that
 * day: the month it lands in is sealed (a reload, before reopening it), or
 * the year already holds entries of this system other than an opening and
 * the mirror of a voided one. When the year does not exist the load creates
 * it, unless the company was incorporated after it ended (MNE-001-348): the
 * calendar would refuse that year, so the dry run says it first. One query.
 */
export async function priorYearFindings(entityId: string, cutoff: string): Promise<OpeningFinding[]> {
  const r = await query<{ year_number: number | null; sealed: boolean; entries: number; incorporated_after: string | null }>(
    `SELECT fy.year_number,
            NOT EXISTS (SELECT 1 FROM fiscal_periods fp
                         WHERE fp.entity_id = fy.entity_id AND fp.fiscal_year_id = fy.id
                           AND $2::date BETWEEN fp.start_date AND fp.end_date
                           AND fp.status NOT IN ('hard_close', 'locked')) AS sealed,
            (SELECT count(*) FROM journal_entries je
              WHERE je.entity_id = fy.entity_id
                AND je.entry_date BETWEEN fy.start_date AND fy.end_date
                AND je.status <> 'void'
                AND je.source_type IS DISTINCT FROM 'opening_balance'
                AND NOT EXISTS (SELECT 1 FROM journal_entries o
                                 WHERE o.id = je.reverses_entry_id AND o.entity_id = je.entity_id
                                   AND o.source_type = 'opening_balance'))::int AS entries,
            CASE WHEN le.incorporated_on > $2::date THEN le.incorporated_on::text END AS incorporated_after
       FROM legal_entities le
       LEFT JOIN fiscal_years fy ON fy.entity_id = le.id AND fy.end_date = $2::date
      WHERE le.id = $1`,
    [entityId, cutoff]
  );
  const year = r.rows[0];
  if (year === undefined) return [];
  if (year.year_number === null) {
    return year.incorporated_after === null
      ? []
      : [priorYearFinding('APE-ANTERIOR-A-LA-CONSTITUCION', 'migration.opening.before_incorporation', { date: cutoff, incorporated: year.incorporated_after })];
  }
  return [
    ...(year.sealed
      ? [priorYearFinding('APE-EJERCICIO-ANTERIOR-SELLADO', 'migration.opening.prior_year_sealed', {
          year: year.year_number,
          date: cutoff,
        })]
      : []),
    ...(year.entries > 0
      ? [priorYearFinding('APE-EJERCICIO-ANTERIOR-CON-MOVIMIENTOS', 'migration.opening.prior_year_has_entries', {
          year: year.year_number,
          count: year.entries,
          date: cutoff,
        })]
      : []),
  ];
}

/**
 * The year the opening closes, with its periods, when the entity does not
 * keep it: `ensureFiscalYear`, idempotent. In its own transaction, before the
 * load's: the posting engine validates the entry's period outside the caller's
 * transaction, so a year created inside it would not be seen. A load that
 * then fails leaves that year empty and open, and the next run takes it.
 */
export async function ensurePriorYear(entityId: string, yearNumber: number, userId: string): Promise<void> {
  try {
    await ensureFiscalYear(entityId, yearNumber, new Date(), { actor: async () => userId });
  } catch (e) {
    // Two loads at once: the other one created it between the look and the insert.
    const err = e as { code?: string; constraint?: string };
    if (err.code !== '23505' || err.constraint !== 'fiscal_years_entity_id_year_number_key') throw e;
  }
}

/** What sealing the year of an opening did. */
export interface PriorYearSeal {
  yearNumber: number;
  /** The periods this seal hard-closed, in books order. */
  periods: string[];
  /** The periods whose beginnings the carry wrote: the closing month's successors. */
  carriedInto: string[];
}

/**
 * Seals the fiscal year a posted opening closes: every period not yet sealed
 * is hard-closed, the opening's month carries its endings forward (into the
 * year-end period and on into the first month of the next year), the year is
 * closed, and the act leaves its audit row. Called by the load that posts and
 * by `entry post` of a draft opening, in their transaction.
 *
 * Only an opening dated on its year's LAST day is the closing balance of that
 * year. One dated on the first day of its year (a load made before
 * MNE-001-1216) returns null and seals nothing.
 */
export async function sealYearOfOpening(
  client: pg.PoolClient,
  entityId: string,
  entryId: string,
  userId: string
): Promise<PriorYearSeal | null> {
  const r = await client.query<{ year_id: string; year_number: number; period_id: string }>(
    `SELECT fy.id AS year_id, fy.year_number, fp.id AS period_id
       FROM journal_entries je
       JOIN fiscal_periods fp ON fp.id = je.fiscal_period_id AND fp.entity_id = je.entity_id
       JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id AND fy.entity_id = je.entity_id
      WHERE je.id = $1 AND je.entity_id = $2 AND je.source_type = 'opening_balance'
        AND je.status = 'posted' AND je.entry_date = fy.end_date`,
    [entryId, entityId]
  );
  const year = r.rows[0];
  if (year === undefined) return null;

  const sealed = await client.query<{ period_name: string; start_date: string; period_number: number }>(
    `UPDATE fiscal_periods
        SET status = 'hard_close', hard_close_date = NOW(), closed_by = $3, updated_at = NOW()
      WHERE entity_id = $1 AND fiscal_year_id = $2 AND status NOT IN ('hard_close', 'locked')
      RETURNING period_name, start_date::text AS start_date, period_number`,
    [entityId, year.year_id, userId]
  );
  // The opening was just posted into one of these periods, so at least that
  // one was open: none sealed means the year changed under the load.
  if (sealed.rows.length === 0) {
    throw new ConflictError({ key: 'migration.opening.prior_year_not_sealed', params: { year: year.year_number } });
  }
  const carry = await carryForwardBalances(client, entityId, year.period_id);
  await closeFiscalYearIfSealed(client, entityId, year.period_id);
  const periods = [...sealed.rows]
    .sort((a, b) => a.start_date.localeCompare(b.start_date) || a.period_number - b.period_number)
    .map((p) => p.period_name);
  await registrarAuditoria(client, {
    tenantId: await tenantDe(client, entityId),
    legalEntityId: entityId,
    userId,
    action: 'close',
    entityType: 'fiscal_year',
    entityId: year.year_id,
    oldValues: null,
    newValues: {
      status: 'closed',
      fiscal_year: year.year_number,
      sealed_by_opening: entryId,
      periods_sealed: periods,
      carried_into: carry.periods,
    },
  });
  return { yearNumber: year.year_number, periods, carriedInto: carry.periods };
}
