import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-327 part 2 · Migration 358 loads the federal minimum wage and the
// CCPA Title III garnishment limits, each quoted from dol.gov, INSERT only.
// Hand figures: 7.25 since 2009-07-24 (FLSA §6); 25 % and 30 × since 1970-07-01
// (Pub. L. 90-321, §303(a)); 50 / 60 % and 55 / 65 % since 1977-06-01
// (Pub. L. 95-30, §303(b)(2)).
// ============================================================

const FILE = 'src/database/migrations/358_the_federal_minimum_wage_and_ccpa_limits_come_from_the_law.sql';
const sql = (): string => readFileSync(join(process.cwd(), FILE), 'utf8');
const MW = 'https://www.dol.gov/agencies/whd/minimum-wage';
const LAW = 'https://www.dol.gov/sites/dolgov/files/WHD/legacy/files/garn01.pdf';

describe('migration 358 · federal minimum wage and CCPA', () => {
  it.each([
    ['minimum_wage.federal_hourly', '2009-07-24', '7.2500', 'USD', MW],
    ['ccpa.creditor_share', '1970-07-01', '0.2500', 'rate', LAW],
    ['ccpa.weekly_minimum_wage_multiple', '1970-07-01', '30.0000', 'hours', LAW],
    ['ccpa.support_share.supporting_other_family', '1977-06-01', '0.5000', 'rate', LAW],
    ['ccpa.support_share.not_supporting_other_family', '1977-06-01', '0.6000', 'rate', LAW],
    ['ccpa.support_share.supporting_other_family_arrears', '1977-06-01', '0.5500', 'rate', LAW],
    ['ccpa.support_share.not_supporting_other_family_arrears', '1977-06-01', '0.6500', 'rate', LAW],
  ])('loads %s from %s: %s %s', (key, from, value, unit, url) => {
    const flat = sql().replace(/\s+/g, ' ');
    expect(flat).toContain(`('US', '${key}', '${from}', '${value}', '${unit}', '${url}',`);
  });

  it('quotes what it read, with the reading date', () => {
    const flat = sql().replace(/\s+/g, ' ');
    expect(flat).toContain('The federal minimum wage is $7.25 per hour effective July 24, 2009.');
    expect(flat).toContain('25 per centum of his disposable earnings for that week');
    expect(flat).toContain('thirty times the Federal minimum hourly wage');
    expect(flat).toContain('shall be deemed to be 55 per centum and the 60 per centum specified in clause (B) shall be deemed to be 65 per centum');
    expect(flat).toContain('25% of the employee’s disposable earnings, or the amount by which an employee’s disposable earnings are greater than 30 times the federal minimum wage');
    expect(flat).toContain('Read on dol.gov on 2026-12-01');
  });

  it('only inserts, and a base that already holds a row keeps it', () => {
    const body = sql().split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(body).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(body).not.toMatch(/\b(UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i);
    expect(body.match(/\('US', '(minimum_wage|ccpa)\.[a-z_.]+'/g)).toHaveLength(7);
  });
});
