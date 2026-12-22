import { query } from '../../../database/connection.js';
import { sqlFiscalJurisdiction } from '../../jurisdiction/jurisdiction.js';
import { computeNextPeriod, type PayScheduleInput } from '../common/pay-period-service.js';
import { firstDayWithoutPremium } from './risk-premium.js';

// ============================================================
// MX — WHOSE NEXT PAY RUN WILL BE REFUSED FOR WANT OF A PREMIUM
// (#1076, MNE-001-1042)
//
// `pay-run calculate` is refused while a day of the period has no work-risk
// premium of the employer registration (./risk-premium.ts, MNE-001-927). This
// asks the same question before the run, for `doctor` and for the close
// checklist: the Mexican entities with workers on the Mexican payroll whose
// NEXT pay period has a day without one. It reads, and writes nothing.
//
// THE NEXT PERIOD, by pay schedule with workers on it:
//   · the first one on file after the last whose regular run was calculated;
//     if it is not on file yet, the one the schedule computes;
//   · with no regular run calculated ever, the first one on file that ends
//     today or later. An old period nobody ran is not the next one;
//   · today, when none of those exists or the worker is on no schedule.
// ============================================================

/** An entity whose next pay run would be refused, with the first day it lacks. */
export interface MissingRiskPremium {
  entityId: string;
  entityName: string;
  taxId: string;
  /** Null when the entity has none on file: the premium hangs on it, so it comes first. */
  registration: string | null;
  missingOn: string;
  periodStart: string;
  periodEnd: string;
}

export interface NextPeriodPremiumCensus {
  /** Active Mexican entities with workers on the Mexican payroll. */
  entities: number;
  missing: MissingRiskPremium[];
}

interface CandidateRow {
  entity_id: string;
  entity_name: string;
  tax_id: string;
  registration: string | null;
  frequency: PayScheduleInput['frequency'] | null;
  last_end: string | null;
  next_start: string | null;
  next_end: string | null;
  windows: Array<{ from: string; to: string }>;
}

/** The period to look at, as the header says. */
function nextPeriodOf(row: CandidateRow, today: string): { start: string; end: string } {
  if (row.next_start !== null && row.next_end !== null) return { start: row.next_start, end: row.next_end };
  if (row.last_end !== null && row.frequency !== null) {
    // The offset only moves the pay date, which is not read here.
    const next = computeNextPeriod(row.frequency, new Date(`${row.last_end}T00:00:00Z`), 0);
    return { start: next.period_start, end: next.period_end };
  }
  return { start: today, end: today };
}

/**
 * The census, in one statement. `today` is a calendar date (YYYY-MM-DD). An
 * entity with several schedules comes once, with the earliest day it lacks.
 */
export async function censusRiskPremiumOfNextPeriod(
  scope: { tenantId?: string; entityId?: string },
  today: string
): Promise<NextPeriodPremiumCensus> {
  const { rows } = await query<CandidateRow>(
    `SELECT le.id AS entity_id, le.name AS entity_name, le.tax_id,
            NULLIF(btrim(le.imss_registro_patronal), '') AS registration,
            w.frequency,
            to_char(done.last_end, 'YYYY-MM-DD') AS last_end,
            to_char(nxt.period_start, 'YYYY-MM-DD') AS next_start,
            to_char(nxt.period_end, 'YYYY-MM-DD') AS next_end,
            COALESCE((SELECT jsonb_agg(jsonb_build_object(
                               'from', to_char(p.effective_from, 'YYYY-MM-DD'),
                               'to', to_char(p.effective_to, 'YYYY-MM-DD')))
                        FROM imss_risk_premiums p
                       WHERE p.entity_id = le.id AND p.employer_registration = le.imss_registro_patronal), '[]'::jsonb) AS windows
       FROM legal_entities le
       JOIN (SELECT DISTINCT e.entity_id, ps.id AS schedule_id, ps.frequency
               FROM employees e
               LEFT JOIN pay_schedules ps
                 ON ps.id = e.pay_schedule_id AND ps.entity_id = e.entity_id AND ps.is_active
              WHERE e.country_code = 'MX' AND e.status <> 'terminated') w ON w.entity_id = le.id
       LEFT JOIN LATERAL (
              SELECT max(pp.period_end) AS last_end
                FROM pay_periods pp
                JOIN pay_runs pr ON pr.pay_period_id = pp.id
               WHERE pp.pay_schedule_id = w.schedule_id
                 AND pr.run_type = 'regular' AND pr.status IN ('calculated', 'approved', 'paid')) done ON true
       LEFT JOIN LATERAL (
              SELECT pp.period_start, pp.period_end
                FROM pay_periods pp
               WHERE pp.pay_schedule_id = w.schedule_id
                 AND CASE WHEN done.last_end IS NULL THEN pp.period_end >= $1::date
                          ELSE pp.period_start > done.last_end END
               ORDER BY pp.period_start
               LIMIT 1) nxt ON true
      WHERE le.is_active = true
        AND ${sqlFiscalJurisdiction('le')} = 'MX'
        AND ($2::uuid IS NULL OR le.tenant_id = $2)
        AND ($3::uuid IS NULL OR le.id = $3)
      ORDER BY le.name, le.id`,
    [today, scope.tenantId ?? null, scope.entityId ?? null]
  );

  const missing = new Map<string, MissingRiskPremium>();
  for (const row of rows) {
    const { start, end } = nextPeriodOf(row, today);
    const day = row.registration === null ? start : firstDayWithoutPremium(row.windows, start, end);
    const known = missing.get(row.entity_id);
    if (day === null || (known && known.missingOn <= day)) continue;
    missing.set(row.entity_id, {
      entityId: row.entity_id, entityName: row.entity_name, taxId: row.tax_id, registration: row.registration,
      missingOn: day, periodStart: start, periodEnd: end,
    });
  }
  return { entities: new Set(rows.map((r) => r.entity_id)).size, missing: [...missing.values()] };
}

/** The command that gives an entity what it lacks: its registration first, then the premium. */
export function riskPremiumCommand(m: Pick<MissingRiskPremium, 'taxId' | 'registration'>): string {
  return m.registration === null
    ? `mnemosine entity edit ${m.taxId} --imss-registration <number>`
    : `mnemosine entity risk-premium add ${m.taxId}`;
}
