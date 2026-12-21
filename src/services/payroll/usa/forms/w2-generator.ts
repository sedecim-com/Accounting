import { query } from '../../../../database/connection.js';
import { decrypt } from '../../../../utils/encryption.js';
import { requireByIdInScope, type Scope } from '../../../../database/scope.js';
import { socialSecurityWageBase } from '../federal/fica-calculator.js';
import { hasStateIncomeTax } from '../state/state-tax-calculator.js';
import { saveOneFiling } from './one-filing.js';
import { workersWithOpeningYtd } from '../opening-ytd.js';
import { ValidationError } from '../../../../utils/errors.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ============================================================
// W-2 Wage and Tax Statement — annual form per employee
// IRS Forms W-2 + W-3 (transmittal).
// Format: EFW2 (Electronic Filing W-2) for SSA Business Services Online.
// ============================================================

export interface W2Data {
  tax_year: number;
  employer: {
    ein: string;
    name: string;
    address: string;
  };
  employee: {
    ssn: string;
    first_name: string;
    last_name: string;
    address: string;
  };
  box_1_wages: number;                   // Wages, tips, other compensation (FIT taxable)
  box_2_fit_withheld: number;            // Federal income tax withheld
  box_3_ss_wages: number;                // Social Security wages (capped)
  box_4_ss_withheld: number;             // SS tax withheld
  box_5_medicare_wages: number;          // Medicare wages (uncapped)
  box_6_medicare_withheld: number;       // Medicare tax withheld (incl. additional)
  box_12: Array<{ code: string; amount: number }>;  // D 401(k), W HSA, AA Roth 401(k), DD health cost, in that order
  box_13: { statutory_employee: boolean; retirement_plan: boolean; third_party_sick_pay: boolean };
  box_14: Array<{ label: string; amount: number }>; // Other (SDI, union dues, etc.); 14a on the 2026 form
  // Boxes 15 to 17 only where the work state taxes wages, 18 to 20 only where
  // local tax was withheld; otherwise '' and 0 (MNE-001-982).
  box_15_state: string;
  box_16_state_wages: number;
  box_17_state_tax: number;
  box_18_local_wages: number;
  box_19_local_tax: number;
  box_20_locality: string;
}

/**
 * The SSN as the stored W-2 keeps it (MNE-001-282, #96): the truncated form the
 * IRS allows on employee copies. General Instructions for Forms W-2 and W-3
 * (2026), https://www.irs.gov/pub/irs-pdf/iw2w3.pdf, read on 2026-12-02: «To
 * truncate where allowed, replace the first five digits of the nine-digit
 * number with asterisks (*) or Xs (for example, an SSN xxx-xx-1234 would appear
 * on the employee copies as ***-**-1234 or XXX-XX-1234).» Fewer than four
 * digits keep nothing. Migration 365 applies the same rule to the rows written
 * before.
 */
export function maskSsn(ssn: string): string {
  const digits = ssn.replace(/\D/g, '');
  return digits.length >= 4 ? `XXX-XX-${digits.slice(-4)}` : '';
}

/**
 * A stored W-2 with the employee's full SSN, decrypted from
 * `employees.ssn_encrypted` at the moment it is served. The same text forbids
 * truncation on Copy A, so whatever files with the SSA reads the SSN here, not
 * from `tax_form_filings.data`.
 */
export function withEmployeeSsn(stored: W2Data, ssnEncrypted: string | null): W2Data {
  return { ...stored, employee: { ...stored.employee, ssn: ssnEncrypted ? decrypt(ssnEncrypted) : '' } };
}

/**
 * La W-2 de un empleado, si el alcance lo alcanza (T9b · #96).
 *
 * Esta función leía `FROM employees WHERE id = $1` sin acotar, devolvía
 * `ssn: decrypt(e.ssn_encrypted)` —el ÚNICO sitio de las 36 rutas de nómina
 * donde un SSN sale en claro— y remataba insertando en `tax_form_filings` con
 * el `tenant_id` y el `entity_id` DE LA FILA LEÍDA. Medido: desde una sesión
 * que sólo concedía la sociedad A, `POST /payroll/w2` con el id de un empleado
 * de la hermana contestaba 200 con
 * `{"employer":{"ein":"XAXX010101000","name":"… sociedad B"},
 *   "employee":{"ssn":"123-45-6789"}}` y le dejaba a B una declaración 'ready'
 * firmada con su EIN que nunca pidió.
 *
 * Ahora el empleado se resuelve DENTRO del alcance —`employees` lleva
 * `entity_id` propio, así que el ayudante de la casa acota de verdad— y la
 * declaración se escribe con la entidad del ALCANCE, no con la de la fila.
 */
export async function generateW2(
  employee: string,
  taxYear: number,
  scope: Scope
): Promise<W2Data & { filing: { id: string; action: 'created' | 'refreshed' } }> {
  // By id, or by the number on the payslip (`w2 prepare --employee`), unique per tenant.
  const e = await requireByIdInScope<{
    id: string;
    ssn_encrypted: string | null;
    first_name: string;
    last_name: string;
    address_line1: string | null;
    city: string | null;
    state_province: string | null;
    postal_code: string | null;
    entity_id: string;
    work_state: string | null;
    work_city: string | null;
    is_statutory_employee: boolean | null;
  }>('employees', employee, scope, {
    idColumn: UUID.test(employee) ? 'id' : 'employee_number',
    columns:
      'id, ssn_encrypted, first_name, last_name, address_line1, city, state_province, postal_code, entity_id, work_state, work_city, is_statutory_employee',
  });
  const employeeId = e.id;

  // Wages paid before the system (decision review #1515): the W-2 reports
  // every wage of the year, and the opening figures hold the capped bases,
  // not box 1, the tax withheld or box 12. Refused by key, nothing filed,
  // until the W-2 carries them.
  const opening = await workersWithOpeningYtd(scope.tenantId, e.entity_id, taxYear, employeeId);
  if (opening.length > 0) {
    throw new ValidationError(
      {
        key: 'payroll.w2.opening_ytd_not_carried',
        params: { year: String(taxYear), worker: `${opening[0].name} (${opening[0].employee_number})` },
      },
      'employee'
    );
  }

  // Box 3 cannot exceed the year's SS wage base: the row FICA read, on the
  // year's last day (MNE-001-275). Read before anything is summed or filed, so
  // a year with no row in force refuses by key and files nothing.
  const ssCap = await socialSecurityWageBase(`${taxYear}-12-31`);

  const entResult = await query<{ tax_id: string; name: string; address_line1: string | null; city: string | null; state_province: string | null; postal_code: string | null }>(
    `SELECT tax_id, name, address_line1, city, state_province, postal_code FROM legal_entities WHERE id = $1`,
    [e.entity_id]
  );
  const ent = entResult.rows[0];

  // General Instructions for Forms W-2 and W-3 (2026),
  // https://www.irs.gov/pub/irs-pdf/iw2w3.pdf, read 2026-12-02 (MNE-001-982):
  //  · code W: «Show any employer contributions (including amounts the employee
  //    elected to contribute using a section 125 (cafeteria) plan) to an HSA»;
  //    an employee's HSA «unless made through a cafeteria plan» is wages: the
  //    employer's line, and the employee's line taken before tax.
  //  · code AA: «designated Roth contributions under a section 401(k) plan».
  //  · code DD: «the cost of employer-sponsored health coverage», which «should
  //    include both the portion paid by the employer and the portion paid by the
  //    employee» (IRS, Form W-2 reporting of employer-sponsored health coverage,
  //    irs.gov/affordable-care-act/form-w-2-reporting-of-employer-sponsored-health-coverage,
  //    read 2026-12-02); dental and vision are optional there and left out.
  //  · box 13 «Retirement plan»: an «active participant» in a 401(k) plan, any
  //    year «that employer or employee contributions … are added to their account».
  // One read: the year's paychecks and, by the paycheck index, their deductions.
  const totals = await query<{
    box1: string; box2: string;
    box3: string; box4: string;
    box5: string; box6: string;
    code_d: string; code_w: string; code_aa: string; code_dd: string;
    retirement_plan: boolean;
    box16: string; box17: string;
    box18: string; box19: string;
    sdi: string;
  }>(
    `WITH pc AS (
       SELECT p.id, p.taxable_wages_fit, p.fit_withheld, p.taxable_wages_fica, p.fica_ss_withheld,
              p.fica_medicare_withheld, p.additional_medicare_withheld, p.taxable_wages_state,
              p.state_tax_withheld, p.local_tax_withheld, p.sdi_withheld
         FROM paychecks p
         JOIN pay_runs pr ON pr.id = p.pay_run_id
         JOIN pay_periods pp ON pp.id = pr.pay_period_id
        WHERE p.employee_id = $1 AND pp.tax_year = $2 AND pr.status IN ('approved', 'paid')
     ), wages AS (
       SELECT
         COALESCE(SUM(taxable_wages_fit), 0) AS box1,
         COALESCE(SUM(fit_withheld), 0) AS box2,
         COALESCE(SUM(taxable_wages_fica), 0) AS box3,
         COALESCE(SUM(fica_ss_withheld), 0) AS box4,
         COALESCE(SUM(taxable_wages_fica), 0) AS box5,
         COALESCE(SUM(fica_medicare_withheld + additional_medicare_withheld), 0) AS box6,
         COALESCE(SUM(taxable_wages_state), 0) AS box16,
         COALESCE(SUM(state_tax_withheld), 0) AS box17,
         COALESCE(SUM(taxable_wages_state) FILTER (WHERE local_tax_withheld > 0), 0) AS box18,
         COALESCE(SUM(local_tax_withheld), 0) AS box19,
         COALESCE(SUM(sdi_withheld), 0) AS sdi
       FROM pc
     ), codes AS (
       SELECT
         COALESCE(SUM(amount) FILTER (WHERE deduction_type = '401k' AND NOT is_employer_contribution), 0) AS code_d,
         COALESCE(SUM(amount) FILTER (WHERE deduction_type = 'hsa' AND (is_employer_contribution OR is_pre_tax)), 0) AS code_w,
         COALESCE(SUM(amount) FILTER (WHERE deduction_type = 'roth_401k' AND NOT is_employer_contribution), 0) AS code_aa,
         COALESCE(SUM(amount) FILTER (WHERE deduction_type = 'health_insurance'), 0) AS code_dd,
         COALESCE(BOOL_OR(deduction_type IN ('401k', 'roth_401k') AND amount > 0), false) AS retirement_plan
       FROM paycheck_deductions
       WHERE paycheck_id IN (SELECT id FROM pc)
     )
     SELECT * FROM wages, codes`,
    [employeeId, taxYear]
  );
  const t = totals.rows[0];

  // Medicare (box 5) is uncapped.
  const box3Capped = Math.min(parseFloat(t.box3), ssCap);

  const box12: Array<{ code: string; amount: number }> = [];
  for (const [code, amount] of [['D', t.code_d], ['W', t.code_w], ['AA', t.code_aa], ['DD', t.code_dd]] as const) {
    if (parseFloat(amount) > 0) box12.push({ code, amount: parseFloat(amount) });
  }

  const box14: Array<{ label: string; amount: number }> = [];
  if (parseFloat(t.sdi) > 0) box14.push({ label: 'SDI', amount: parseFloat(t.sdi) });

  // Boxes 15 to 20 «report state and local income tax information»: none for a
  // state with no income tax (TX, FL), none for a locality that withheld nothing.
  const state = e.work_state && hasStateIncomeTax(e.work_state) ? e.work_state : '';
  const local = parseFloat(t.box19) > 0;

  const w2: W2Data = {
    tax_year: taxYear,
    employer: {
      ein: ent?.tax_id || '',
      name: ent?.name || '',
      address: [ent?.address_line1, ent?.city, ent?.state_province, ent?.postal_code].filter(Boolean).join(', '),
    },
    employee: {
      ssn: '',
      first_name: e.first_name,
      last_name: e.last_name,
      address: [e.address_line1, e.city, e.state_province, e.postal_code].filter(Boolean).join(', '),
    },
    box_1_wages: parseFloat(t.box1),
    box_2_fit_withheld: parseFloat(t.box2),
    box_3_ss_wages: box3Capped,
    box_4_ss_withheld: parseFloat(t.box4),
    box_5_medicare_wages: parseFloat(t.box5),
    box_6_medicare_withheld: parseFloat(t.box6),
    box_12: box12,
    // Third-party sick pay: this payroll records none (Form 941 line 8 is 0 too).
    box_13: { statutory_employee: e.is_statutory_employee === true, retirement_plan: t.retirement_plan === true, third_party_sick_pay: false },
    box_14: box14,
    box_15_state: state,
    box_16_state_wages: state ? parseFloat(t.box16) : 0,
    box_17_state_tax: state ? parseFloat(t.box17) : 0,
    box_18_local_wages: local ? parseFloat(t.box18) : 0,
    box_19_local_tax: local ? parseFloat(t.box19) : 0,
    box_20_locality: local ? e.work_city || '' : '',
  };

  // The row keeps the truncated SSN; the caller gets the full one.
  const served = withEmployeeSsn(w2, e.ssn_encrypted);
  const stored: W2Data = { ...w2, employee: { ...w2.employee, ssn: maskSsn(served.employee.ssn) } };

  // La declaración se archiva en la entidad del ALCANCE, no en la de la fila:
  // tomarla de la fila es lo que dejaba una declaración fiscal en la sociedad
  // hermana. El empleado ya está comprobado dentro del alcance más arriba, así
  // que las dos coinciden por construcción.
  // One W-2 per employee and year (MNE-001-641): generating it again refreshes
  // the open row; a filed one is refused by key, since correcting it is a Form
  // W-2c (General Instructions for Forms W-2 and W-3 (2026), read 2026-12-02).
  const filing = await saveOneFiling({
    tenantId: scope.tenantId, entityId: e.entity_id, formType: 'w2', taxYear, period: null, employeeId, data: stored,
    alreadyFiled: { key: 'payroll.w2.already_filed', params: { year: String(taxYear), employee: `${e.first_name} ${e.last_name}` } },
  });

  return { ...served, filing };
}
