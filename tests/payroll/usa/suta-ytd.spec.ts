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

  it("adds the state's wages paid before the system, the row in force (decision review #1515)", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ wages: '9000' }] });
    await getEmployeeSutaYtd('emp1', 'run1', 'TX');
    const sql = String(mockQuery.mock.calls[0][0]);
    expect(sql).toContain('s.wages + o.wages AS wages');
    expect(sql).toContain('FROM payroll_opening_ytd oy');
    expect(sql).toContain("w.base = 'suta' AND w.state = $3");
    expect(sql).toContain('ORDER BY oy.base, oy.state, oy.seq DESC');
    expect(sql).toContain("oy.calendar_year = date_part('year', t.pay_date)::int");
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
        ss_ytd: '0', med_ytd: '0', futa_ytd: '0', suta_ytd: '0',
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

  it('the capped bases add the wages paid before the system; the rest do not (decision review #1515)', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        year: 2026, gross: '2000', ss_wages: '2000', med_wages: '2000', futa_wages: '2000', sit_wages: '2000',
        ss_ytd: '185000', med_ytd: '201000', futa_ytd: '9000', suta_ytd: '10500',
        isr_wages: '0', imss_wages: '0', fit: '0', ss: '0', med: '0', addl_med: '0', sit: '0',
        isr: '0', imss_ee: '0', infonavit: '0', subsidio: '0', cnt: '1',
      }],
    });
    const ytd = await getEmployeeYtd('emp1', 'run1');
    expect(ytd).toMatchObject({
      ss_taxable_wages: 185000, medicare_taxable_wages: 201000, futa_taxable_wages: 9000, suta_taxable_wages: 10500,
      gross_wages: 2000, sit_taxable_wages: 2000,
    });
    const sql = String(mockQuery.mock.calls[0][0]);
    expect(sql).toContain('s.futa_wages + o.futa  AS futa_ytd');
    expect(sql).toContain("FILTER (WHERE w.base = 'social_security')");
    expect(sql).toContain('FROM payroll_opening_ytd oy');
  });
});
