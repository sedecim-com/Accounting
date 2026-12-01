import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-327 · Migration 356 loads futa.wage_base, futa.rate and
// futa.max_credit_rate for 2024, 2025 and 2026, each quoted from the IRS
// Publication 15 of its year (section 14), INSERT only.
// Hand figures: 7,000; 6.0 %; 5.4 %, the same in the three editions.
// ============================================================

const sql = (): string =>
  readFileSync(join(process.cwd(), 'src/database/migrations/356_the_futa_rate_and_wage_base_come_from_the_law.sql'), 'utf8');

describe('migration 356 · FUTA', () => {
  it.each(['2024', '2025', '2026'])('loads %s from its own edition, quoting it', (year) => {
    const flat = sql().replace(/\s+/g, ' ');
    const url = `https://www.irs.gov/pub/irs-prior/p15--${year}.pdf`;
    expect(flat).toContain(`('US', 'futa.wage_base', '${year}-01-01', '7000.0000', 'USD', '${url}',`);
    expect(flat).toContain(`('US', 'futa.rate', '${year}-01-01', '0.0600', 'rate', '${url}',`);
    expect(flat).toContain(`('US', 'futa.max_credit_rate', '${year}-01-01', '0.0540', 'rate', '${url}',`);
    expect(flat).toContain(`Publication 15 (${year}), section 14`);
    expect(flat).toContain(`For ${year}, the FUTA tax rate is 6.0%. The tax applies to the first $7,000`);
    expect(flat).toContain('The credit may be as much as 5.4% of FUTA taxable wages.');
  });

  it('only inserts, and a base that already holds a row keeps it', () => {
    const body = sql().split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(body).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(body).not.toMatch(/\b(UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i);
    expect(body.match(/'futa\.(wage_base|rate|max_credit_rate)'/g)).toHaveLength(9);
  });
});
