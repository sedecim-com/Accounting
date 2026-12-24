import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-1350 and MNE-001-1240 (#1778) · The dated facts of the state payroll
// tax: the day it is due and what the law leaves out of the base, for the five
// states whose official text was read, and for no other.
// ============================================================

const FILE = 'src/database/migrations/422_each_state_has_its_payroll_tax_day_and_exemptions.sql';
const body = readFileSync(join(process.cwd(), FILE), 'utf8').split('\n').filter((l) => !l.startsWith('--')).join('\n');
const rows = [...body.matchAll(/\('MX', '([a-z_.]+)', '(\d{4}-\d{2}-\d{2})', '(\d+)\.0000', '[a-z_]+',\s+'(https:\/\/[^']+)',\s+'([^']+)'\)/g)]
  .map(([, key, from, value, url, note]) => ({ key, from, value: Number(value), url, note }));

describe('the migration of the state payroll tax', () => {
  it('loads these facts, each from the date of the text read, and no other', () => {
    expect(rows.map((r) => `${r.key} ${r.from} ${r.value}`)).toEqual([
      'isn.due_day.cmx 2024-01-01 17', 'isn.due_day.nle 2023-01-26 17', 'isn.due_day.jal 2024-04-16 12',
      'isn.due_day.que 2022-01-01 22', 'isn.due_day.bcn 2020-05-01 25',
      'isn.quarterly_up_to_workers.bcn 2020-05-01 25',
      'isn.ptu_excluded.cmx 2024-01-01 1', 'isn.ptu_excluded.nle 2023-01-26 1', 'isn.ptu_excluded.jal 2024-04-16 1',
      'isn.ptu_excluded.que 2022-01-01 1', 'isn.ptu_excluded.bcn 2020-05-01 1',
      'isn.risk_indemnity_by_law_excluded.cmx 2024-01-01 1', 'isn.risk_indemnity_by_law_excluded.nle 2023-01-26 1',
      'isn.risk_indemnity_by_law_excluded.jal 2024-04-16 1', 'isn.risk_indemnity_by_law_excluded.que 2022-01-01 1',
      'isn.risk_indemnity_by_contract_excluded.nle 2023-01-26 1', 'isn.risk_indemnity_by_contract_excluded.jal 2024-04-16 1',
      'isn.risk_indemnity_by_contract_excluded.que 2022-01-01 1',
    ]);
    expect(body.match(/\('MX', 'isn\./g)).toHaveLength(rows.length);
  });

  it('every row quotes its article, says when it was read, and takes one source per state', () => {
    for (const { key, note } of rows) expect(note, key).toMatch(/art\. .*«.+».*Read 2026-12-23/);
    expect(new Set(rows.map((r) => r.url)).size).toBe(5);
  });

  it('only inserts, and a base that already holds a row keeps it', () => {
    expect(body).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
    expect(body).not.toMatch(/\b(UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/);
  });
});
