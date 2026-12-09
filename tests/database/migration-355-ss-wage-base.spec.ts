import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-275 · Migration 355 loads ss.wage_base for 2024, 2025 and 2026, each
// quoted from the IRS Publication 15 of its year, INSERT only.
// Hand figures: 168,600 (2024), 176,100 (2025), 184,500 (2026).
// ============================================================

const sql = (): string =>
  readFileSync(join(process.cwd(), 'src/database/migrations/355_the_social_security_wage_base_comes_from_the_law.sql'), 'utf8');

describe('migration 355 · the Social Security wage base', () => {
  it.each([
    ['2024-01-01', '168600.0000', 'https://www.irs.gov/pub/irs-prior/p15--2024.pdf', 'The social security wage base limit is $168,600.'],
    ['2025-01-01', '176100.0000', 'https://www.irs.gov/pub/irs-prior/p15--2025.pdf', 'The social security wage base limit is $176,100.'],
    ['2026-01-01', '184500.0000', 'https://www.irs.gov/pub/irs-prior/p15--2026.pdf', 'The social security wage base limit is $184,500.'],
  ])('loads %s at %s from its own edition, quoting it', (from, value, url, quote) => {
    const flat = sql().replace(/\s+/g, ' ');
    expect(flat).toContain(`('US', 'ss.wage_base', '${from}', '${value}', 'USD', '${url}',`);
    expect(flat).toContain(quote);
    expect(flat).toContain(`Publication 15 (${from.slice(0, 4)})`);
  });

  it('only inserts, and a base that already holds a row keeps it', () => {
    const body = sql().split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(body).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(body).not.toMatch(/\b(UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i);
    expect(body.match(/'ss\.wage_base'/g)).toHaveLength(3);
  });
});
