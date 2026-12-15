import Decimal from 'decimal.js';
import { query } from '../../../../database/connection.js';
import { AppError, ValidationError } from '../../../../utils/errors.js';

// ============================================================
// Form W-3 — Transmittal of Wage and Tax Statements
// Summary totals of all W-2s for an employer, submitted to SSA.
//
// MNE-001-982 (#1084), part 2. General Instructions for Forms W-2 and W-3
// (2026), https://www.irs.gov/pub/irs-pdf/iw2w3.pdf, read 2026-12-07: «Be sure
// that the amounts on Form W-3 are the total amounts from Forms W-2». So the
// W-3 is refused by key, naming each worker, while a worker paid by an approved
// or paid run of the year (generateW2's paychecks) has no live W-2. And
// «Reconcile Form W-3 with your four quarterly Forms 941 … by comparing amounts
// reported for the following»: reconcileW3 below.
// ============================================================

export interface W3Data {
  tax_year: number;
  employer: { ein: string; name: string; address: string };
  kind_of_payer: '941' | '943' | '944' | 'CT-1' | 'Hshld' | 'Medicare';
  total_w2_count: number;
  box_1_wages: number;
  box_2_fit_withheld: number;
  box_3_ss_wages: number;
  box_4_ss_withheld: number;
  box_5_medicare_wages: number;
  box_6_medicare_withheld: number;
  box_7_ss_tips: number;
  box_8_allocated_tips: number;
  box_10_dependent_care: number;
  box_11_nonqualified: number;
  box_12a_deferred: number;  // the W-2s' box 12 codes in W3_BOX_12A_CODES
  box_14_third_party_sick: number;
  box_16_state_wages: number;
  box_17_state_tax: number;
  box_18_local_wages: number;
  box_19_local_tax: number;
}

/**
 * The W-2 box 12 codes whose amounts W-3 box 12a totals. General Instructions
 * for Forms W-2 and W-3 (2026), https://www.irs.gov/pub/irs-pdf/iw2w3.pdf, read
 * 2026-12-15, Box 12a—Deferred compensation: «Enter the total of all amounts
 * reported with codes D through H, S, Y, AA, BB, and EE in box 12 on Forms
 * W-2. Do not enter a code.» The rest, W and DD among the codes the W-2
 * writes, are «not reported on Form W-3». Decision review #1515: only D was
 * summed, so a Roth 401(k) (AA) was left out.
 */
export const W3_BOX_12A_CODES: readonly string[] = ['D', 'E', 'F', 'G', 'H', 'S', 'Y', 'AA', 'BB', 'EE'];

/** At most this many workers are named in the refusal; the rest are counted. */
const NAMED = 10;

/**
 * The W-3 of the entity and year as its live W-2s add up, read only. Refused
 * by key (422) while a US worker of the entity paid by an approved or paid run
 * of the year has no live W-2: one anti-join, no loop per worker.
 */
export async function readW3(
  tenantId: string,
  entityId: string,
  taxYear: number
): Promise<W3Data> {
  // SECURITY: names and employee numbers only; the SSN is never read here.
  const missing = await query<{ name: string; employee_number: string }>(
    `SELECT e.first_name || ' ' || e.last_name AS name, e.employee_number
       FROM employees e
      WHERE e.tenant_id = $1 AND e.entity_id = $2 AND e.country_code = 'US'
        AND EXISTS (
          SELECT 1 FROM paychecks p
            JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.status IN ('approved', 'paid')
            JOIN pay_periods pp ON pp.id = pr.pay_period_id
           WHERE p.employee_id = e.id AND p.tenant_id = $1 AND pp.tax_year = $3)
        AND NOT EXISTS (
          SELECT 1 FROM tax_form_filings w
           WHERE w.tenant_id = $1 AND w.entity_id = $2 AND w.form_type = 'w2' AND w.tax_year = $3
             AND w.employee_id = e.id AND w.superseded_by IS NULL)
      ORDER BY e.employee_number COLLATE "C", e.id`,
    [tenantId, entityId, taxYear]
  );
  if (missing.rows.length > 0) {
    const named = missing.rows.slice(0, NAMED);
    throw new ValidationError(
      {
        key: 'payroll.w3.missing_w2',
        params: {
          year: String(taxYear),
          count: missing.rows.length,
          workers: named.map((w) => `${w.name} (${w.employee_number})`).join(', '),
          more: missing.rows.length - named.length,
        },
      },
      undefined,
      { missing: missing.rows }
    );
  }

  const entResult = await query<{ tax_id: string; name: string; address_line1: string | null; city: string | null; state_province: string | null; postal_code: string | null }>(
    `SELECT tax_id, name, address_line1, city, state_province, postal_code FROM legal_entities WHERE id = $1 AND tenant_id = $2`,
    [entityId, tenantId]
  );
  const ent = entResult.rows[0];

  // One live W-2 per employee and year (MNE-001-641): rows migration 367
  // marked superseded are history and not summed.
  const totals = await query<{
    cnt: string;
    box1: string; box2: string;
    box3: string; box4: string;
    box5: string; box6: string;
    box12a: string;
    box16: string; box17: string;
    box18: string; box19: string;
  }>(
    `SELECT
       COUNT(*) AS cnt,
       COALESCE(SUM((data->>'box_1_wages')::numeric), 0) AS box1,
       COALESCE(SUM((data->>'box_2_fit_withheld')::numeric), 0) AS box2,
       COALESCE(SUM((data->>'box_3_ss_wages')::numeric), 0) AS box3,
       COALESCE(SUM((data->>'box_4_ss_withheld')::numeric), 0) AS box4,
       COALESCE(SUM((data->>'box_5_medicare_wages')::numeric), 0) AS box5,
       COALESCE(SUM((data->>'box_6_medicare_withheld')::numeric), 0) AS box6,
       COALESCE(SUM(COALESCE((
         SELECT SUM((b->>'amount')::numeric) FROM jsonb_array_elements(data->'box_12') b WHERE b->>'code' = ANY($4::text[])
       ), 0)), 0) AS box12a,
       COALESCE(SUM((data->>'box_16_state_wages')::numeric), 0) AS box16,
       COALESCE(SUM((data->>'box_17_state_tax')::numeric), 0) AS box17,
       COALESCE(SUM((data->>'box_18_local_wages')::numeric), 0) AS box18,
       COALESCE(SUM((data->>'box_19_local_tax')::numeric), 0) AS box19
     FROM tax_form_filings
     WHERE tenant_id = $1 AND entity_id = $2 AND form_type = 'w2' AND tax_year = $3 AND superseded_by IS NULL`,
    [tenantId, entityId, taxYear, W3_BOX_12A_CODES]
  );
  const t = totals.rows[0];

  const w3: W3Data = {
    tax_year: taxYear,
    employer: {
      ein: ent?.tax_id || '',
      name: ent?.name || '',
      address: [ent?.address_line1, ent?.city, ent?.state_province, ent?.postal_code].filter(Boolean).join(', '),
    },
    kind_of_payer: '941',
    total_w2_count: parseInt(t.cnt, 10),
    box_1_wages: parseFloat(t.box1),
    box_2_fit_withheld: parseFloat(t.box2),
    box_3_ss_wages: parseFloat(t.box3),
    box_4_ss_withheld: parseFloat(t.box4),
    box_5_medicare_wages: parseFloat(t.box5),
    box_6_medicare_withheld: parseFloat(t.box6),
    box_7_ss_tips: 0,
    box_8_allocated_tips: 0,
    box_10_dependent_care: 0,
    box_11_nonqualified: 0,
    box_12a_deferred: parseFloat(t.box12a),
    box_14_third_party_sick: 0,
    box_16_state_wages: parseFloat(t.box16),
    box_17_state_tax: parseFloat(t.box17),
    box_18_local_wages: parseFloat(t.box18),
    box_19_local_tax: parseFloat(t.box19),
  };
  return w3;
}

/** The W-3 of the entity and year, stored as a 'ready' filing; refused like readW3. */
export async function generateW3(
  tenantId: string,
  entityId: string,
  taxYear: number
): Promise<W3Data> {
  const w3 = await readW3(tenantId, entityId, taxYear);
  await query(
    `INSERT INTO tax_form_filings (tenant_id, entity_id, form_type, tax_year, status, data)
     VALUES ($1, $2, 'w3', $3, 'ready', $4::jsonb)`,
    [tenantId, entityId, taxYear, JSON.stringify(w3)]
  );

  return w3;
}

/** One line of `w2 reconcile`: a W-3 box against the year's four 941s. */
export interface W3ReconcileLine {
  item: 'wages' | 'fit' | 'ss_wages' | 'medicare_wages' | 'ss_tips' | 'withheld';
  w3_box: string;
  form_941_line: string;
  /** Amounts to the cent, as decimal strings (money is never a JSON number). */
  w3: string;
  form_941: string;
  /** The W-3 less the 941s. */
  difference: string;
}

export interface W3Reconciliation {
  tax_year: number;
  /** The quarters whose 941 is stored here, and those with none. */
  quarters: string[];
  missing_quarters: string[];
  lines: W3ReconcileLine[];
  /** Every difference is zero and the four 941s are there. */
  foots: boolean;
}

const QUARTERS = ['Q1', 'Q2', 'Q3', 'Q4'];

/**
 * The W-3 against the year's four Forms 941, line by line, read only
 * (MNE-001-982, part 2). General Instructions for Forms W-2 and W-3 (2026),
 * read 2026-12-07: «Reconcile Form W-3 with your four quarterly Forms 941 … by
 * comparing amounts reported for the following. 1. Income tax withholding (box
 * 2). 2. Social security wages, Medicare wages and tips, and social security
 * tips (boxes 3, 5, and 7). … 3. Social security and Medicare taxes (boxes 4
 * and 6). The amounts shown on the four quarterly Forms 941 …, including
 * current-year adjustments, should be approximately twice the amounts shown on
 * Form W-3.» Box 1 goes against line 2, which the 941 fills with what box 1 of
 * the W-2 carries. «Approximately twice» is a judgement; the exact half is
 * what was withheld: the employee share of 5a to 5d (5e less the employer
 * share the form figures) plus line 7, the fractions of cents of what was
 * actually withheld, against boxes 4 and 6 together (line 7 does not split).
 *
 * The 941s are the ones stored here (one per quarter, `filing prepare --form
 * 941`), never generated: generating writes, and refuses a filed quarter. A
 * filed one is preferred, as the IRS has it. The W-3 is readW3's, refused the
 * same way while a paid worker has no W-2.
 */
export async function reconcileW3(tenantId: string, entityId: string, taxYear: number): Promise<W3Reconciliation> {
  const w3 = await readW3(tenantId, entityId, taxYear);
  const filed = await query<{ period: string; data: Record<string, unknown> }>(
    `SELECT DISTINCT ON (period) period, data
       FROM tax_form_filings
      WHERE tenant_id = $1 AND entity_id = $2 AND form_type = '941' AND tax_year = $3
        AND period = ANY($4::text[]) AND superseded_by IS NULL AND status <> 'rejected'
      ORDER BY period, (status IN ('filed', 'accepted', 'amended')) DESC, created_at DESC, id`,
    [tenantId, entityId, taxYear, QUARTERS]
  );
  const sum = (of: (d: Record<string, unknown>) => Decimal.Value): Decimal =>
    filed.rows.reduce((s, r) => s.plus(of(r.data)), new Decimal(0));
  const line = (key: string) => (d: Record<string, unknown>): Decimal.Value => Number(d[key] ?? 0);
  const withheld = (d: Record<string, unknown>): Decimal =>
    new Decimal(line('line_5e_total_ss_medicare_tax')(d)).minus(line('employer_share_on_form')(d)).plus(line('line_7_fractions_of_cents')(d));

  const rows: Array<[W3ReconcileLine['item'], string, string, Decimal.Value, Decimal]> = [
    ['wages', '1', '2', w3.box_1_wages, sum(line('line_2_wages_tips'))],
    ['fit', '2', '3', w3.box_2_fit_withheld, sum(line('line_3_fit_withheld'))],
    ['ss_wages', '3', '5a', w3.box_3_ss_wages, sum(line('line_5a_ss_wages'))],
    ['medicare_wages', '5', '5c', w3.box_5_medicare_wages, sum(line('line_5c_medicare_wages'))],
    ['ss_tips', '7', '5b', w3.box_7_ss_tips, sum(line('line_5b_ss_tips'))],
    ['withheld', '4 + 6', '5a–5d employee share + 7', new Decimal(w3.box_4_ss_withheld).plus(w3.box_6_medicare_withheld), sum(withheld)],
  ];
  const cents = (d: Decimal.Value): Decimal => new Decimal(d).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const lines = rows.map(([item, w3_box, form_941_line, box, form]): W3ReconcileLine => ({
    item, w3_box, form_941_line,
    w3: cents(box).toFixed(2),
    form_941: cents(form).toFixed(2),
    difference: cents(box).minus(cents(form)).toFixed(2),
  }));
  const quarters = filed.rows.map((r) => r.period);
  const missing_quarters = QUARTERS.filter((q) => !quarters.includes(q));
  return {
    tax_year: taxYear, quarters, missing_quarters, lines,
    foots: missing_quarters.length === 0 && lines.every((l) => new Decimal(l.difference).isZero()),
  };
}

/**
 * MNE-001-983 part 1 (#1084): the EFW2 file is refused while its record layout
 * is not verified against SSA Pub 42-007 (Specifications for Filing Forms W-2
 * Electronically). The writer this replaces called itself «Simplified», put
 * the RW amounts at column 145 (the research places the specification's at
 * 188, to verify) and wrote no RS record. Part 2 writes RA, RE, RW, RS, RT and RF at their positions from the
 * text. The caller throws this before reading anything, so no SSN is read.
 * 422, not 501: the file is pending, not withdrawn (see NotImplementedError).
 */
export function efw2LayoutNotVerified(): AppError {
  return new AppError(422, 'EFW2_LAYOUT_NOT_VERIFIED', { key: 'error.EFW2_LAYOUT_NOT_VERIFIED' });
}
