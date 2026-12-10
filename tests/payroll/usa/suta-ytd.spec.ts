import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
}));

import { getEmployeeSutaYtd, getEmployeeYtd } from '../../../src/services/payroll/tax-engine/ytd-service.js';
import { query } from '../../../src/database/connection.js';

const mockQuery = query as unknown as Mock;

describe('getEmployeeSutaYtd — per-state SUTA wage tracking', () => {
  beforeEach(() => mockQuery.mockReset());

  it('filters paychecks by employee.work_state, before the run it is asked for', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ wages: '6500' }] });
    const ytd = await getEmployeeSutaYtd('emp1', 'run1', 'CA');
    expect(ytd).toBe(6500);

    const [sql, params] = mockQuery.mock.calls[0];
    expect(params).toEqual(['emp1', 'run1', 'CA']);
    // MNE-001-978: the pay-date year, and what comes before this run in
    // (pay date, creation, id): the other run of the same day counts.
    expect(sql).toContain('(pp.pay_date, pr.created_at, pr.id) < (t.pay_date, t.created_at, t.id)');
    expect(sql).toContain("date_trunc('year', t.pay_date)");
    expect(sql).not.toContain('tax_year');
  });

  it('counts the SUTA wages the paychecks took, the FICA base, not the FUTA one (MNE-001-1118)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ wages: '3300' }] });
    await getEmployeeSutaYtd('emp1', 'run1', 'TX');
    const sql = String(mockQuery.mock.calls[0][0]);
    expect(sql).toContain('SUM(p.taxable_wages_fica)');
    expect(sql).not.toContain('taxable_wages_futa');
  });

  it('returns 0 when no paychecks match', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ wages: '0' }] });
    expect(await getEmployeeSutaYtd('emp1', 'run1', 'TX')).toBe(0);
  });

  it('refuses a run it cannot find', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(getEmployeeSutaYtd('emp1', 'gone', 'NY')).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('getEmployeeYtd — the year of the run’s pay date (MNE-001-978)', () => {
  beforeEach(() => mockQuery.mockReset());

  it('answers the pay-date year and the sums before the run', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        year: 2027, gross: '0', ss_wages: '0', med_wages: '0', futa_wages: '0', sit_wages: '0',
        isr_wages: '0', imss_wages: '0', fit: '0', ss: '0', med: '0', addl_med: '0', sit: '0',
        isr: '0', imss_ee: '0', infonavit: '0', subsidio: '0', cnt: '0',
      }],
    });
    const ytd = await getEmployeeYtd('emp1', 'run1');
    expect(ytd.year).toBe(2027);
    expect(ytd.paycheck_count).toBe(0);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(params).toEqual(['emp1', 'run1']);
    expect(sql).toContain('(pp.pay_date, pr.created_at, pr.id) < (t.pay_date, t.created_at, t.id)');
    expect(sql).not.toContain('tax_year');
  });

  it('refuses a run it cannot find', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(getEmployeeYtd('emp1', 'gone')).rejects.toMatchObject({ statusCode: 404 });
  });
});
