import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-980 (#1084), part 2 · Migration 363 loads form_941.de_minimis_threshold
// and form_941.de_minimis_record_threshold for 2024, 2025 and 2026, each quoted
// from the Instructions for Form 941 of its year (Rev. March, line 16, De minimis
// exception). Hand figures: 2,500 and 100,000, the same in the three editions.
// ============================================================

const dir = join(process.cwd(), 'src/database/migrations');
const file = readdirSync(dir).find((n) => n.startsWith('363_'));
const sql = (): string => readFileSync(join(dir, file ?? 'missing-363.sql'), 'utf8');

describe('migration 363 · the Form 941 de minimis thresholds', () => {
  it('exists', () => expect(file).toBeDefined());

  it.each(['2024', '2025', '2026'])('loads %s from its own edition, quoting it', (year) => {
    const flat = sql().replace(/\s+/g, ' ');
    const url = `https://www.irs.gov/pub/irs-prior/i941--${year}.pdf`;
    expect(flat).toContain(`('US', 'form_941.de_minimis_threshold', '${year}-01-01', '2500.0000', 'USD', '${url}',`);
    expect(flat).toContain(`('US', 'form_941.de_minimis_record_threshold', '${year}-01-01', '100000.0000', 'USD', '${url}',`);
    expect(flat).toContain(`Instructions for Form 941 (Rev. March ${year})`);
    expect(flat).toContain('If line 12 is less than $2,500 or line 12 on the prior quarterly return was less than $2,500');
    expect(flat).toContain('line 12 for the current quarter is $100,000 or more, you must provide a record of your federal tax liability');
  });

  it('only inserts, with DO NOTHING', () => {
    const body = sql().split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(body).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(body).not.toMatch(/\b(UPDATE|DELETE|ALTER|DROP|TRUNCATE|CREATE)\b/i);
    expect(body.match(/'form_941\.de_minimis_(record_)?threshold'/g)).toHaveLength(6);
  });
});
