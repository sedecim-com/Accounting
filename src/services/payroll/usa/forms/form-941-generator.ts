import Decimal from 'decimal.js';
import { query, withTransaction } from '../../../../database/connection.js';
import { ConflictError } from '../../../../utils/errors.js';
import type { HallazgoNomina } from '../../mx/isn-calculator.js';
import { ficaRates, type UsFicaRates } from '../federal/fica-calculator.js';

// ============================================================
// Form 941 — Employer's QUARTERLY Federal Tax Return, lines 1 to 15
// MNE-001-980 (#1084), part 1.
//
// Form 941 and its Instructions (Rev. March 2026,
// https://www.irs.gov/instructions/i941) and Pub 15 (2026) §13
// (https://www.irs.gov/pub/irs-pdf/p15.pdf), read 2026-12-02:
//  · 1 «the number of employees on your payroll for the pay period including
//    March 12, June 12, September 12, or December 12»;
//  · 2 what box 1 of the W-2 carries; 3 the federal income tax withheld;
//  · 4 checked «If no wages, tips, and other compensation on line 2 are
//    subject to social security or Medicare tax»;
//  · 5a wages subject to social security tax, «Stop … entering an
//    employee’s wages on line 5a when the employee’s taxable wages and tips
//    reach» the wage base, × 0.124; 5c all Medicare wages, × 0.029; 5d «all
//    wages … subject to Additional Medicare Tax withholding», × 0.009; 5e adds
//    column 2; 6 = 3 + 5e + 5f;
//  · 7 «adjustments for fractions of cents (due to rounding) relating to the
//    employee share of social security and Medicare taxes withheld»: Pub 15
//    multiplies the quarter's wages by 6.2 %, 1.45 % and 0.9 % and compares
//    that «employee share» with what was «actually withheld»;
//  · 10 combines 6 to 9; 12 = 10 − 11 and «can’t be less than zero»; 13 the
//    deposits for the quarter; 14 if 12 is more than 13, 15a if 13 is more than
//    12, «Never make an entry on both».
//
// Every figure comes from what the approved runs left in `paycheck_taxes`: the
// capped Social Security base and the Additional Medicare base are the ones the
// calculators used (MNE-001-978). The rates are legal_parameters' on the
// quarter's last day (MNE-001-514), refused by key without a row in force.
// This engine has no tips, third-party sick pay, Section 3121(q) notice or
// Form 8974 credit: 5b, 5f, 8, 9 and 11 are zero. Line 16 and Schedule B are
// part 2. No 941-X: a filed return is never rewritten.
// ============================================================

export interface Form941Lines {
  line_1_num_employees: number;
  line_2_wages_tips: number;
  line_3_fit_withheld: number;
  line_4_no_ss_medicare: boolean;
  line_5a_ss_wages: number;
  line_5a_ss_tax: number;
  line_5b_ss_tips: number;
  line_5b_ss_tips_tax: number;
  line_5c_medicare_wages: number;
  line_5c_medicare_tax: number;
  line_5d_additional_medicare_wages: number;
  line_5d_additional_medicare_tax: number;
  line_5e_total_ss_medicare_tax: number;
  line_5f_section_3121q_tax: number;
  line_6_total_taxes_before_adjustments: number;
  line_7_fractions_of_cents: number;
  line_8_sick_pay: number;
  line_9_tips_and_group_term_life: number;
  line_10_total_taxes_after_adjustments: number;
  line_11_qualified_small_business_credit: number;
  /** Line 12: after adjustments and nonrefundable credits (the name predates line 11). */
  line_12_total_taxes_after_adjustments: number;
  line_13_total_deposits: number;
  line_14_balance_due: number;
  line_15_overpayment: number;
  /** The employer share the runs booked, and the one the form figures (5e less the employee share). */
  employer_share_booked: number;
  employer_share_on_form: number;
}

export interface Form941Data extends Form941Lines {
  tax_year: number;
  quarter: 1 | 2 | 3 | 4;
  employer: { ein: string; name: string };
  findings: HallazgoNomina[];
  /** The one filing of the entity and quarter this call created or refreshed. */
  filing: { id: string; action: 'created' | 'refreshed' };
}

/** What the quarter's paychecks carry, as decimal strings. */
export interface Form941Inputs {
  employees: number;
  wages: string;
  fit: string;
  ss: { wages: string; employee: string; employer: string };
  medicare: { wages: string; employee: string; employer: string };
  additionalMedicare: { wages: string; employee: string };
  deposits: string;
  rates: UsFicaRates;
}

const cents = (d: Decimal.Value): Decimal => new Decimal(d).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

/** The arithmetic of lines 2 to 15, to the cent, half up. */
export function form941Lines(i: Form941Inputs): Form941Lines {
  const r = i.rates;
  const ssWages = cents(i.ss.wages);
  const medWages = cents(i.medicare.wages);
  const addlWages = cents(i.additionalMedicare.wages);
  const ssTax = cents(ssWages.times(new Decimal(r.ssRateEmployee).plus(r.ssRateEmployer)));
  const medTax = cents(medWages.times(new Decimal(r.medicareRateEmployee).plus(r.medicareRateEmployer)));
  const addlTax = cents(addlWages.times(r.additionalMedicareRate));
  const line5e = ssTax.plus(medTax).plus(addlTax);
  const fit = cents(i.fit);
  const line6 = fit.plus(line5e);
  const employeeShare = cents(ssWages.times(r.ssRateEmployee)).plus(cents(medWages.times(r.medicareRateEmployee))).plus(addlTax);
  const withheld = new Decimal(i.ss.employee).plus(i.medicare.employee).plus(i.additionalMedicare.employee);
  const line7 = cents(withheld.minus(employeeShare));
  const line10 = line6.plus(line7);
  const line12 = Decimal.max(0, line10);
  const deposits = cents(i.deposits);
  const wages = cents(i.wages);
  const n = (d: Decimal): number => d.toNumber();
  return {
    line_1_num_employees: i.employees,
    line_2_wages_tips: n(wages),
    line_3_fit_withheld: n(fit),
    line_4_no_ss_medicare: wages.gt(0) && ssWages.isZero() && medWages.isZero(),
    line_5a_ss_wages: n(ssWages),
    line_5a_ss_tax: n(ssTax),
    line_5b_ss_tips: 0,
    line_5b_ss_tips_tax: 0,
    line_5c_medicare_wages: n(medWages),
    line_5c_medicare_tax: n(medTax),
    line_5d_additional_medicare_wages: n(addlWages),
    line_5d_additional_medicare_tax: n(addlTax),
    line_5e_total_ss_medicare_tax: n(line5e),
    line_5f_section_3121q_tax: 0,
    line_6_total_taxes_before_adjustments: n(line6),
    line_7_fractions_of_cents: n(line7),
    line_8_sick_pay: 0,
    line_9_tips_and_group_term_life: 0,
    line_10_total_taxes_after_adjustments: n(line10),
    line_11_qualified_small_business_credit: 0,
    line_12_total_taxes_after_adjustments: n(line12),
    line_13_total_deposits: n(deposits),
    line_14_balance_due: n(Decimal.max(0, line12.minus(deposits))),
    line_15_overpayment: n(Decimal.max(0, deposits.minus(line12))),
    employer_share_booked: n(cents(new Decimal(i.ss.employer).plus(i.medicare.employer))),
    employer_share_on_form: n(line5e.minus(employeeShare)),
  };
}

/** The quarter's first and last day, and the 12th of its last month (line 1). */
export function quarterOf(year: number, q: 1 | 2 | 3 | 4): { start: string; end: string; twelfth: string } {
  const day = (m: number, d: number): string => new Date(Date.UTC(year, m, d)).toISOString().slice(0, 10);
  return { start: day((q - 1) * 3, 1), end: day(q * 3, 0), twelfth: day(q * 3 - 1, 12) };
}

const FEDERAL_941 = ['fit', 'fica_ss', 'fica_medicare', 'additional_medicare'];

/** Statuses of a filing this engine may still rewrite; any other one is a return a person answers for. */
const OPEN = ['draft', 'ready'];
const CLOSED = ['filed', 'accepted', 'amended'];

export async function generateForm941(
  tenantId: string,
  entityId: string,
  taxYear: number,
  quarter: 1 | 2 | 3 | 4
): Promise<Form941Data> {
  const { start, end, twelfth } = quarterOf(taxYear, quarter);
  const rates = await ficaRates(end);

  // ONE read: the entity's US paychecks of approved or paid runs that were paid
  // in the quarter or whose period holds the 12th; from them the federal
  // taxes by type and side, line 2, line 1, and line 13 (deposited 941 rows of
  // pay dates in the quarter, MNE-001-979).
  const read = await query<{ item: string; side: string | null; wages: string | null; tax: string | null }>(
    `WITH pc AS (
       SELECT p.id, p.employee_id, p.taxable_wages_fit, p.gross_earnings, pp.pay_date, pp.period_start, pp.period_end
         FROM paychecks p
         JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.status IN ('approved', 'paid')
         JOIN pay_periods pp ON pp.id = pr.pay_period_id
         JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
        WHERE p.tenant_id = $1 AND e.entity_id = $2 AND e.country_code = 'US'
          AND (pp.pay_date BETWEEN $3::date AND $4::date OR $5::date BETWEEN pp.period_start AND pp.period_end)
     )
     SELECT pt.tax_type AS item, pt.employee_employer AS side,
            SUM(pt.taxable_wages)::text AS wages, SUM(pt.tax_amount)::text AS tax
       FROM pc JOIN paycheck_taxes pt ON pt.paycheck_id = pc.id
      WHERE pc.pay_date BETWEEN $3::date AND $4::date
        AND pt.jurisdiction = 'US-FEDERAL' AND pt.tax_type = ANY($6::text[])
      GROUP BY pt.tax_type, pt.employee_employer
     UNION ALL
     SELECT 'line_2', NULL, COALESCE(SUM(taxable_wages_fit) FILTER (WHERE pay_date BETWEEN $3::date AND $4::date), 0)::text, NULL
       FROM pc
     UNION ALL
     SELECT 'line_1', NULL,
            (COUNT(DISTINCT employee_id) FILTER (WHERE $5::date BETWEEN period_start AND period_end AND gross_earnings > 0))::text, NULL
       FROM pc
     UNION ALL
     SELECT 'line_13', NULL, COALESCE(SUM(amount), 0)::text, NULL
       FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND tax_type = '941_federal' AND jurisdiction = 'US-FEDERAL'
        AND deposited_at IS NOT NULL AND period_start BETWEEN $3::date AND $4::date`,
    [tenantId, entityId, start, end, twelfth, FEDERAL_941]
  );
  const of = (item: string, side: string | null = null): { wages: string; tax: string } => {
    const row = read.rows.find((x) => x.item === item && x.side === side);
    return { wages: row?.wages ?? '0', tax: row?.tax ?? '0' };
  };

  const lines = form941Lines({
    employees: Number(of('line_1').wages),
    wages: of('line_2').wages,
    fit: of('fit', 'EE').tax,
    ss: { wages: of('fica_ss', 'EE').wages, employee: of('fica_ss', 'EE').tax, employer: of('fica_ss', 'ER').tax },
    medicare: {
      wages: of('fica_medicare', 'EE').wages,
      employee: of('fica_medicare', 'EE').tax,
      employer: of('fica_medicare', 'ER').tax,
    },
    additionalMedicare: { wages: of('additional_medicare', 'EE').wages, employee: of('additional_medicare', 'EE').tax },
    deposits: of('line_13').wages,
    rates,
  });

  const span = `${start} a ${end}`;
  const findings: HallazgoNomina[] = [];
  const difference = new Decimal(lines.employer_share_booked).minus(lines.employer_share_on_form);
  if (!difference.isZero()) {
    findings.push({
      codigo: 'form_941_employer_share_rounding',
      severidad: 'aviso',
      periodo: span,
      mensaje: {
        key: 'payroll.finding.form_941_employer_share_rounding',
        params: {
          booked: lines.employer_share_booked.toFixed(2),
          form: lines.employer_share_on_form.toFixed(2),
          difference: difference.toFixed(2),
        },
      },
    });
  }
  findings.push({
    codigo: 'form_941_line_16_not_prepared',
    severidad: 'aviso',
    periodo: span,
    mensaje: { key: 'payroll.finding.form_941_line_16_not_prepared', params: { period: `${taxYear}-Q${quarter}` } },
  });

  const entity = await query<{ tax_id: string; name: string }>(
    `SELECT tax_id, name FROM legal_entities WHERE id = $1 AND tenant_id = $2`,
    [entityId, tenantId]
  );
  const form = {
    tax_year: taxYear,
    quarter,
    employer: { ein: entity.rows[0]?.tax_id ?? '', name: entity.rows[0]?.name ?? '' },
    ...lines,
    findings,
  };
  const filing = await saveForm941(tenantId, entityId, taxYear, quarter, form);
  return { ...form, filing };
}

/**
 * ONE filing per entity and quarter (tax_form_filings has no unique key to
 * lean on, as SUA's sheet found): under a lock of the quarter, the newest draft
 * or ready row is refreshed, else one is inserted. A return already filed,
 * accepted or amended is refused by key and left as it is: correcting it is a
 * Form 941-X, which this engine does not make.
 */
async function saveForm941(
  tenantId: string,
  entityId: string,
  taxYear: number,
  quarter: number,
  data: Omit<Form941Data, 'filing'>
): Promise<Form941Data['filing']> {
  const period = `Q${quarter}`;
  return withTransaction(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`form_941:${entityId}:${taxYear}:${period}`]);
    const rows = await c.query<{ id: string; status: string }>(
      `SELECT id, status FROM tax_form_filings
        WHERE tenant_id = $1 AND entity_id = $2 AND form_type = '941' AND tax_year = $3 AND period = $4
        ORDER BY created_at DESC, id`,
      [tenantId, entityId, taxYear, period]
    );
    const closed = rows.rows.find((r) => CLOSED.includes(r.status));
    if (closed) {
      throw new ConflictError({
        key: 'payroll.form_941.already_filed',
        params: { period: `${taxYear}-${period}`, status: closed.status, id: closed.id },
      });
    }
    const open = rows.rows.find((r) => OPEN.includes(r.status));
    if (open) {
      await c.query(`UPDATE tax_form_filings SET data = $2::jsonb, status = 'ready' WHERE id = $1`, [open.id, JSON.stringify(data)]);
      return { id: open.id, action: 'refreshed' as const };
    }
    const created = await c.query<{ id: string }>(
      `INSERT INTO tax_form_filings (tenant_id, entity_id, form_type, tax_year, period, status, data)
       VALUES ($1, $2, '941', $3, $4, 'ready', $5::jsonb) RETURNING id`,
      [tenantId, entityId, taxYear, period, JSON.stringify(data)]
    );
    return { id: created.rows[0].id, action: 'created' as const };
  });
}
