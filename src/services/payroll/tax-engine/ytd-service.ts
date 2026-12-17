import { query } from '../../../database/connection.js';
import { NotFoundError } from '../../../utils/errors.js';

// ============================================================
// YEAR-TO-DATE SERVICE
// Critical for capped taxes: Social Security wage base, FUTA $7k,
// SUTA per-state wage base, IMSS 25 UMA cap, Additional Medicare.
// Reads from paychecks table (authoritative source), plus the wages the
// employer paid in the year before it used the system (payroll_opening_ytd,
// migration 384, decision review #1515).
// ============================================================

export interface YtdSnapshot {
  year: number;
  gross_wages: number;
  ss_taxable_wages: number;
  medicare_taxable_wages: number;
  futa_taxable_wages: number;
  suta_taxable_wages: number;
  sit_taxable_wages: number;
  isr_taxable_wages: number;
  imss_taxable_wages: number;
  fit_withheld: number;
  ss_withheld: number;
  medicare_withheld: number;
  additional_medicare_withheld: number;
  sit_withheld: number;
  isr_withheld: number;
  imss_employee: number;
  infonavit_withheld: number;
  subsidio_empleo: number;
  pretax_401k: number;
  employer_401k: number;
  paycheck_count: number;
}

/**
 * WHAT THIS RUN COUNTS AS ALREADY PAID (MNE-001-978, #91).
 *
 * The yearly caps are per worker and calendar year of the wages PAID (IRS Pub
 * 15, 2026: the wage base is «the maximum wage subject to the tax for the
 * year»; Additional Medicare is withheld on wages paid «in excess of $200,000
 * in a calendar year»; FUTA stops «when taxable wages reach $7,000 for the
 * calendar year»). So the year is the run's PAY DATE's, not the period's
 * `tax_year` label, and a run counts every other run of the worker that comes
 * before it in (pay date, creation, id):
 *
 * - the run created earlier on the same pay date. A run's pay date is its
 *   period's, so a bonus on the period of the regular run is paid the same
 *   day; `pay_date < this pay date` let neither see the other, and each used
 *   the whole room under the cap.
 * - never itself: a recalculation reads on the pool, where the paychecks it is
 *   replacing are still committed.
 * - never a run paid later, even one calculated earlier (an off-cycle run paid
 *   between two regular runs). That later run is recalculated to count it.
 *
 * A total order, not «every other run»: with that, two runs of one day would
 * each count the other and tax nothing under the cap.
 */
const COUNTED_BEFORE_THIS_RUN = `
       FROM paychecks p
       JOIN pay_runs pr    ON pr.id = p.pay_run_id
       JOIN pay_periods pp ON pp.id = pr.pay_period_id
      WHERE p.employee_id = $1
        AND pr.id <> t.id
        AND pr.status IN ('calculated', 'approved', 'paid')
        AND pp.pay_date >= date_trunc('year', t.pay_date)::date
        AND (pp.pay_date, pr.created_at, pr.id) < (t.pay_date, t.created_at, t.id)`;

const THIS_RUN = `
       FROM (SELECT r.id, r.created_at, pp.pay_date
               FROM pay_runs r JOIN pay_periods pp ON pp.id = r.pay_period_id
              WHERE r.id = $2) t`;

/**
 * WHAT WAS PAID BEFORE THE SYSTEM (decision review #1515, migration 384).
 *
 * A worker's wages of the year paid before the employer ran payroll here
 * count toward the same caps: the wage base is «the maximum wage subject to
 * the tax for the year» and FUTA «applies to the first $7,000 you pay to each
 * employee as wages during the year» (IRS Pub 15, 2026). Without them a
 * mid-year adoption taxed the same base twice. Each base (and, for the SUTA,
 * each state) takes its row in force, the highest seq: a correction is a new
 * row. Every run of the year counts them, since all of them come after.
 */
const OPENING_IN_FORCE = `
       FROM (SELECT DISTINCT ON (oy.base, oy.state) oy.base, oy.state, oy.wages
               FROM payroll_opening_ytd oy
              WHERE oy.employee_id = $1 AND oy.calendar_year = date_part('year', t.pay_date)::int
              ORDER BY oy.base, oy.state, oy.seq DESC) w`;

/** The worker's year to date before `payRunId`, in the year of its pay date. */
export async function getEmployeeYtd(employeeId: string, payRunId: string): Promise<YtdSnapshot> {
  const result = await query<{
    year: number;
    gross: string;
    ss_ytd: string;
    med_ytd: string;
    futa_ytd: string;
    suta_ytd: string;
    sit_wages: string;
    isr_wages: string;
    imss_wages: string;
    fit: string;
    ss: string;
    med: string;
    addl_med: string;
    sit: string;
    isr: string;
    imss_ee: string;
    infonavit: string;
    subsidio: string;
    cnt: string;
  }>(
    `SELECT date_part('year', t.pay_date)::int AS year, s.*,
            s.ss_wages + o.ss      AS ss_ytd,
            s.med_wages + o.med    AS med_ytd,
            s.futa_wages + o.futa  AS futa_ytd,
            s.ss_wages + o.suta    AS suta_ytd
       ${THIS_RUN.trim()}
      CROSS JOIN LATERAL (
     SELECT
        COALESCE(SUM(p.gross_earnings), 0)              AS gross,
        COALESCE(SUM(p.taxable_wages_fica), 0)          AS ss_wages,
        COALESCE(SUM(p.taxable_wages_fica), 0)          AS med_wages,
        COALESCE(SUM(p.taxable_wages_futa), 0)          AS futa_wages,
        COALESCE(SUM(p.taxable_wages_state), 0)         AS sit_wages,
        COALESCE(SUM(p.taxable_wages_isr), 0)           AS isr_wages,
        COALESCE(SUM(p.taxable_wages_imss), 0)          AS imss_wages,
        COALESCE(SUM(p.fit_withheld), 0)                AS fit,
        COALESCE(SUM(p.fica_ss_withheld), 0)            AS ss,
        COALESCE(SUM(p.fica_medicare_withheld), 0)      AS med,
        COALESCE(SUM(p.additional_medicare_withheld),0) AS addl_med,
        COALESCE(SUM(p.state_tax_withheld), 0)          AS sit,
        COALESCE(SUM(p.isr_withheld), 0)                AS isr,
        COALESCE(SUM(p.imss_employee), 0)               AS imss_ee,
        COALESCE(SUM(p.infonavit_withheld), 0)          AS infonavit,
        COALESCE(SUM(p.subsidio_empleo), 0)             AS subsidio,
        COUNT(*)                                        AS cnt
     ${COUNTED_BEFORE_THIS_RUN.trim()}
      ) s
      CROSS JOIN LATERAL (
     SELECT COALESCE(SUM(w.wages) FILTER (WHERE w.base = 'social_security'), 0) AS ss,
            COALESCE(SUM(w.wages) FILTER (WHERE w.base = 'medicare'), 0)        AS med,
            COALESCE(SUM(w.wages) FILTER (WHERE w.base = 'futa'), 0)            AS futa,
            COALESCE(SUM(w.wages) FILTER (WHERE w.base = 'suta'), 0)            AS suta
     ${OPENING_IN_FORCE.trim()}
      ) o`,
    [employeeId, payRunId]
  );

  const r = result.rows[0];
  if (!r) throw new NotFoundError('Pay run', payRunId);

  return {
    year: Number(r.year),
    gross_wages: parseFloat(r.gross),
    ss_taxable_wages: parseFloat(r.ss_ytd),
    medicare_taxable_wages: parseFloat(r.med_ytd),
    futa_taxable_wages: parseFloat(r.futa_ytd),
    suta_taxable_wages: parseFloat(r.suta_ytd), // The SUTA's base is the FICA one (MNE-001-1118), every state's opening wages; use getEmployeeSutaYtd(state) for per-state cap
    sit_taxable_wages: parseFloat(r.sit_wages),
    isr_taxable_wages: parseFloat(r.isr_wages),
    imss_taxable_wages: parseFloat(r.imss_wages),
    fit_withheld: parseFloat(r.fit),
    ss_withheld: parseFloat(r.ss),
    medicare_withheld: parseFloat(r.med),
    additional_medicare_withheld: parseFloat(r.addl_med),
    sit_withheld: parseFloat(r.sit),
    isr_withheld: parseFloat(r.isr),
    imss_employee: parseFloat(r.imss_ee),
    infonavit_withheld: parseFloat(r.infonavit),
    subsidio_empleo: parseFloat(r.subsidio),
    pretax_401k: 0,
    employer_401k: 0,
    paycheck_count: parseInt(r.cnt, 10),
  };
}

/**
 * Per-state SUTA YTD. SUTA wage bases are state-specific (CA $7k, WA $72,800,
 * etc.) and an employee that moves states resets toward a new base in the new
 * state. We track wages where the employee's recorded work_state matches the
 * requested state. Multi-state employees in a single year are handled by
 * computing this separately per state. What counts is what getEmployeeYtd
 * counts: the runs before `payRunId` in the year of its pay date. The wages are
 * the SUTA's own base, the FICA one, not the FUTA one (MNE-001-1118); every
 * paycheck stored before that task holds the same figure in both columns.
 * The state's wages paid before the system are added (#1515).
 */
export async function getEmployeeSutaYtd(
  employeeId: string,
  payRunId: string,
  state: string
): Promise<number> {
  const r = await query<{ wages: string }>(
    `SELECT s.wages + o.wages AS wages
       ${THIS_RUN.trim()}
      CROSS JOIN LATERAL (
     SELECT COALESCE(SUM(p.taxable_wages_fica), 0) AS wages
     ${COUNTED_BEFORE_THIS_RUN.trim()}
        AND EXISTS (SELECT 1 FROM employees e WHERE e.id = p.employee_id AND e.work_state = $3)
      ) s
      CROSS JOIN LATERAL (
     SELECT COALESCE(SUM(w.wages), 0) AS wages
     ${OPENING_IN_FORCE.trim()}
      WHERE w.base = 'suta' AND w.state = $3
      ) o`,
    [employeeId, payRunId, state]
  );
  if (r.rows.length === 0) throw new NotFoundError('Pay run', payRunId);
  return parseFloat(r.rows[0].wages);
}

/**
 * Remaining room against a capped wage base.
 * Returns the portion of new wages that is taxable.
 */
export function cappedTaxableWages(
  ytdTaxableWages: number,
  newWages: number,
  wageBaseCap: number
): number {
  const remaining = Math.max(0, wageBaseCap - ytdTaxableWages);
  return Math.min(newWages, remaining);
}
