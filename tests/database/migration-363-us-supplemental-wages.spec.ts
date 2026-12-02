import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-977 · Migration 363 loads the three figures of IRS Publication 15, section 7
// «Supplemental Wages», for 2024, 2025 and 2026, each quoted from the edition of its year:
// the optional flat rate 22 %, the mandatory flat rate 37 % and its $1,000,000 threshold.
// Hand figures: 0.2200, 0.3700 and 1,000,000, the same in the three editions.
// ============================================================

const dir = join(process.cwd(), 'src/database/migrations');
const file = readdirSync(dir).find((n) => n.startsWith('363_'));
const sql = (): string => readFileSync(join(dir, file ?? 'missing-363.sql'), 'utf8');

describe('migration 363 · the supplemental wage figures of Pub 15 §7', () => {
  it('exists', () => expect(file).toBeDefined());

  it.each(['2024', '2025', '2026'])('loads %s from its own edition, quoting it', (year) => {
    const flat = sql().replace(/\s+/g, ' ');
    const url = `https://www.irs.gov/pub/irs-prior/p15--${year}.pdf`;
    expect(flat).toContain(`('US', 'fit.supplemental.optional_flat_rate', '${year}-01-01', '0.2200', 'rate', '${url}',`);
    expect(flat).toContain(`('US', 'fit.supplemental.mandatory_flat_rate', '${year}-01-01', '0.3700', 'rate', '${url}',`);
    expect(flat).toContain(`('US', 'fit.supplemental.mandatory_threshold', '${year}-01-01', '1000000.0000', 'USD', '${url}',`);
    expect(flat).toContain(`IRS Publication 15 (${year}), section 7 (Supplemental Wages)`);
    expect(flat).toContain('a. Withhold a flat 22% (no other percentage allowed).');
    expect(flat).toContain('exceeds $1 million, the excess is subject to withholding at 37% (or the highest rate of income tax for the year).');
  });

  it('only inserts, with DO NOTHING on the unique key', () => {
    const body = sql().split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(body).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(body).not.toMatch(/\b(UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i);
    expect(body.match(/'fit\.supplemental\.(optional_flat_rate|mandatory_flat_rate|mandatory_threshold)'/g)).toHaveLength(9);
  });
});
