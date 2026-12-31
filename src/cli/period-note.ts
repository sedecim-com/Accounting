import type { PeriodRange } from '../services/reporting/report-service.js';
import { t } from '../i18n/index.js';

/**
 * CONTRACT (MNE-001-1034): what a report says on stderr when `--period` named
 * no single fiscal period. A year read by the entity's own fiscal year says so
 * with both dates; anything else fell back to the calendar, as before. Null
 * when a period matched. The one sentence of `report`, `cashflow generate`,
 * `cashflow reconcile`, `statement` and `tie-out check`.
 */
export function periodRangeNote(range: PeriodRange, period: string): string | null {
  if (range.matched_fiscal_period) return null;
  return t(range.fiscal_year ? 'report.period.fiscal_year' : 'report.period.calendar_fallback', {
    period,
    start: range.start_date,
    end: range.end_date,
  });
}
