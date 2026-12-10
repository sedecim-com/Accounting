import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-979 · Migration 361 loads federal_deposit.next_day_threshold and
// futa.deposit_threshold for 2024, 2025 and 2026, each quoted from the IRS
// Publication 15 of its year (sections 11 and 14), and lets a state row carry
// no due date. Hand figures: 100,000 and 500, the same in the three editions.
// ============================================================

const dir = join(process.cwd(), 'src/database/migrations');
const file = readdirSync(dir).find((n) => n.startsWith('361_'));
const sql = (): string => readFileSync(join(dir, file ?? 'missing-361.sql'), 'utf8');

describe('migration 361 · US deposit thresholds', () => {
  it('exists', () => expect(file).toBeDefined());

  it.each(['2024', '2025', '2026'])('loads %s from its own edition, quoting it', (year) => {
    const flat = sql().replace(/\s+/g, ' ');
    const url = `https://www.irs.gov/pub/irs-prior/p15--${year}.pdf`;
    expect(flat).toContain(`('US', 'federal_deposit.next_day_threshold', '${year}-01-01', '100000.0000', 'USD', '${url}',`);
    expect(flat).toContain(`('US', 'futa.deposit_threshold', '${year}-01-01', '500.0000', 'USD', '${url}',`);
    expect(flat).toContain(`Publication 15 (${year}), section 11`);
    expect(flat).toContain(`Publication 15 (${year}), section 14`);
    expect(flat).toContain('If you accumulate $100,000 or more in taxes on any day during a monthly or semiweekly deposit period');
    expect(flat).toContain('is over $500 (including any FUTA tax carried forward from an earlier quarter)');
  });

  it('inserts with DO NOTHING and only drops the NOT NULL of due_date', () => {
    const body = sql().split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(body).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(body).toMatch(/ALTER TABLE employer_tax_liabilities\s+ALTER COLUMN due_date DROP NOT NULL;/);
    expect(body).not.toMatch(/\b(UPDATE|DELETE|DROP TABLE|DROP COLUMN|TRUNCATE)\b/i);
    expect(body.match(/'(federal_deposit\.next_day_threshold|futa\.deposit_threshold)'/g)).toHaveLength(6);
  });
});
