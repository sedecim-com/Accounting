import { resolvePeriodRange } from '../services/reporting/report-service.js';
import { usageError } from './kernel/index.js';

/**
 * The dates a list filters by (MNE-001-1436): `--period` as the range of the
 * period it names, or `--since` and `--until` as they were typed, never both.
 * A period that names nothing is refused by the resolver: it never means «all».
 */
export async function listDates(
  entityId: string,
  opts: { period?: string; since?: string; until?: string }
): Promise<{ since?: string; until?: string }> {
  if (opts.period === undefined) return { since: opts.since, until: opts.until };
  if (opts.since || opts.until) throw usageError({ key: 'ar.invoice.list.period_or_range' });
  const range = await resolvePeriodRange(entityId, opts.period);
  return { since: range.start_date, until: range.end_date };
}
