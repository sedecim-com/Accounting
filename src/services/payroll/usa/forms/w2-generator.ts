import { query } from '../../../../database/connection.js';
import { decrypt } from '../../../../utils/encryption.js';
import { requireByIdInScope, type Scope } from '../../../../database/scope.js';
import { socialSecurityWageBase } from '../federal/fica-calculator.js';
import { saveOneFiling } from './one-filing.js';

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
  box_12: Array<{ code: string; amount: number }>;  // D=401k, W=HSA, DD=employer health, etc.
  box_14: Array<{ label: string; amount: number }>; // Other (SDI, union dues, etc.)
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
 * digits keep nothing. Migration 363 applies the same rule to the rows written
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
  employeeId: string,
  taxYear: number,
  scope: Scope
): Promise<W2Data> {
  const e = await requireByIdInScope<{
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
  }>('employees', employeeId, scope, {
    columns:
      'ssn_encrypted, first_name, last_name, address_line1, city, state_province, postal_code, entity_id, work_state, work_city',
  });

  // Box 3 cannot exceed the year's SS wage base: the row FICA read, on the
  // year's last day (MNE-001-275). Read before anything is summed or filed, so
  // a year with no row in force refuses by key and files nothing.
  const ssCap = await socialSecurityWageBase(`${taxYear}-12-31`);

  const entResult = await query<{ tax_id: string; name: string; address_line1: string | null; city: string | null; state_province: string | null; postal_code: string | null }>(
    `SELECT tax_id, name, address_line1, city, state_province, postal_code FROM legal_entities WHERE id = $1`,
    [e.entity_id]
  );
  const ent = entResult.rows[0];

  const totals = await query<{
    box1: string; box2: string;
    box3: string; box4: string;
    box5: string; box6: string;
    pretax_401k: string;
    employer_hsa: string;
    employer_health: string;
    box16: string; box17: string;
    box18: string; box19: string;
    sdi: string;
  }>(
    `SELECT
       COALESCE(SUM(p.taxable_wages_fit), 0) AS box1,
       COALESCE(SUM(p.fit_withheld), 0) AS box2,
       COALESCE(SUM(p.taxable_wages_fica), 0) AS box3,
       COALESCE(SUM(p.fica_ss_withheld), 0) AS box4,
       COALESCE(SUM(p.taxable_wages_fica), 0) AS box5,
       COALESCE(SUM(p.fica_medicare_withheld + p.additional_medicare_withheld), 0) AS box6,
       COALESCE(SUM((SELECT SUM(amount) FROM paycheck_deductions WHERE paycheck_id = p.id AND deduction_type = '401k' AND NOT is_employer_contribution)), 0) AS pretax_401k,
       COALESCE(SUM((SELECT SUM(amount) FROM paycheck_deductions WHERE paycheck_id = p.id AND deduction_type = 'hsa' AND NOT is_employer_contribution)), 0) AS employer_hsa,
       COALESCE(SUM((SELECT SUM(amount) FROM paycheck_deductions WHERE paycheck_id = p.id AND deduction_type = 'health_insurance' AND is_employer_contribution)), 0) AS employer_health,
       COALESCE(SUM(p.taxable_wages_state), 0) AS box16,
       COALESCE(SUM(p.state_tax_withheld), 0) AS box17,
       COALESCE(SUM(p.taxable_wages_state), 0) AS box18,
       COALESCE(SUM(p.local_tax_withheld), 0) AS box19,
       COALESCE(SUM(p.sdi_withheld), 0) AS sdi
     FROM paychecks p
     JOIN pay_runs pr ON pr.id = p.pay_run_id
     JOIN pay_periods pp ON pp.id = pr.pay_period_id
     WHERE p.employee_id = $1 AND pp.tax_year = $2 AND pr.status IN ('approved', 'paid')`,
    [employeeId, taxYear]
  );
  const t = totals.rows[0];

  // Medicare (box 5) is uncapped.
  const box3Capped = Math.min(parseFloat(t.box3), ssCap);

  const box12: Array<{ code: string; amount: number }> = [];
  if (parseFloat(t.pretax_401k) > 0) box12.push({ code: 'D', amount: parseFloat(t.pretax_401k) });
  if (parseFloat(t.employer_hsa) > 0) box12.push({ code: 'W', amount: parseFloat(t.employer_hsa) });
  if (parseFloat(t.employer_health) > 0) box12.push({ code: 'DD', amount: parseFloat(t.employer_health) });

  const box14: Array<{ label: string; amount: number }> = [];
  if (parseFloat(t.sdi) > 0) box14.push({ label: 'SDI', amount: parseFloat(t.sdi) });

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
    box_14: box14,
    box_15_state: e.work_state || '',
    box_16_state_wages: parseFloat(t.box16),
    box_17_state_tax: parseFloat(t.box17),
    box_18_local_wages: parseFloat(t.box18),
    box_19_local_tax: parseFloat(t.box19),
    box_20_locality: e.work_city || '',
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
  await saveOneFiling({
    tenantId: scope.tenantId, entityId: e.entity_id, formType: 'w2', taxYear, period: null, employeeId, data: stored,
    alreadyFiled: { key: 'payroll.w2.already_filed', params: { year: String(taxYear), employee: `${e.first_name} ${e.last_name}` } },
  });

  return served;
}
