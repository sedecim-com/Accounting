import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-981 (#1084), part 2 · Migration 363 loads the FUTA credit reduction
// states of 2024, 2025 and 2026 from the Schedule A (Form 940) of each year,
// quoting it. Hand figures, from the three schedules read on irs.gov on
// 2026-12-02: 2024 CA 0.009, NY 0.009, VI 0.042 (three states); 2025 CA 0.012,
// VI 0.045 (two; NY off the list); 2026 CA 0.015 (one; VI off the list).
// ============================================================

const dir = join(process.cwd(), 'src/database/migrations');
const file = readdirSync(dir).find((n) => n.startsWith('363_'));
const sql = (): string => readFileSync(join(dir, file ?? 'missing-363.sql'), 'utf8');

const ROWS: Array<[string, string, string, string]> = [
  ['list', '2024', '3', 'states'],
  ['CA', '2024', '0.0090', 'rate'],
  ['NY', '2024', '0.0090', 'rate'],
  ['VI', '2024', '0.0420', 'rate'],
  ['list', '2025', '2', 'states'],
  ['CA', '2025', '0.0120', 'rate'],
  ['NY', '2025', '0.0000', 'rate'],
  ['VI', '2025', '0.0450', 'rate'],
  ['list', '2026', '1', 'states'],
  ['CA', '2026', '0.0150', 'rate'],
  ['VI', '2026', '0.0000', 'rate'],
];

describe('migration 363 · the FUTA credit reduction states by year', () => {
  it('exists', () => expect(file).toBeDefined());

  it.each(ROWS)('loads futa.credit_reduction.%s of %s = %s from that year’s Schedule A', (state, year, value, unit) => {
    const flat = sql().replace(/\s+/g, ' ');
    const url = `https://www.irs.gov/pub/irs-prior/f940sa--${year}.pdf`;
    expect(flat).toContain(`('US', 'futa.credit_reduction.${state}', '${year}-01-01', '${value}', '${unit}', '${url}',`);
  });

  it('quotes each year’s list as the schedule prints it', () => {
    const flat = sql().replace(/\s+/g, ' ');
    expect(flat).toContain('Credit reduction states for 2024. The credit reduction rate for California and New York is 0.009 (0.9%). The credit reduction rate for the U.S. Virgin Islands is 0.042 (4.2%).');
    expect(flat).toContain('Credit reduction states for 2025. The credit reduction rate for California is 0.012 (1.2%). The credit reduction rate for the U.S. Virgin Islands is 0.045 (4.5%).');
    expect(flat).toContain('Credit reduction state for 2026. The credit reduction rate for California is 0.015 (1.5%).');
  });

  it('only inserts, with DO NOTHING, eleven rows', () => {
    const body = sql().split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    expect(body).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(body).not.toMatch(/\b(UPDATE|DELETE|ALTER|DROP|TRUNCATE|CREATE)\b/i);
    expect(body.match(/\('US', 'futa\.credit_reduction\.[A-Za-z]+'/g)).toHaveLength(ROWS.length);
  });
});
