import { query } from '../../../../database/connection.js';
import { AppError } from '../../../../utils/errors.js';

// ============================================================
// Form W-3 — Transmittal of Wage and Tax Statements
// Summary totals of all W-2s for an employer, submitted to SSA.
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
  box_12a_deferred: number;  // 401(k) etc.
  box_14_third_party_sick: number;
  box_16_state_wages: number;
  box_17_state_tax: number;
  box_18_local_wages: number;
  box_19_local_tax: number;
}

export async function generateW3(
  tenantId: string,
  entityId: string,
  taxYear: number
): Promise<W3Data> {
  const entResult = await query<{ tax_id: string; name: string; address_line1: string | null; city: string | null; state_province: string | null; postal_code: string | null }>(
    `SELECT tax_id, name, address_line1, city, state_province, postal_code FROM legal_entities WHERE id = $1`,
    [entityId]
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
         SELECT SUM((b->>'amount')::numeric) FROM jsonb_array_elements(data->'box_12') b WHERE b->>'code' = 'D'
       ), 0)), 0) AS box12a,
       COALESCE(SUM((data->>'box_16_state_wages')::numeric), 0) AS box16,
       COALESCE(SUM((data->>'box_17_state_tax')::numeric), 0) AS box17,
       COALESCE(SUM((data->>'box_18_local_wages')::numeric), 0) AS box18,
       COALESCE(SUM((data->>'box_19_local_tax')::numeric), 0) AS box19
     FROM tax_form_filings
     WHERE tenant_id = $1 AND entity_id = $2 AND form_type = 'w2' AND tax_year = $3 AND superseded_by IS NULL`,
    [tenantId, entityId, taxYear]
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

  await query(
    `INSERT INTO tax_form_filings (tenant_id, entity_id, form_type, tax_year, status, data)
     VALUES ($1, $2, 'w3', $3, 'ready', $4::jsonb)`,
    [tenantId, entityId, taxYear, JSON.stringify(w3)]
  );

  return w3;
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
