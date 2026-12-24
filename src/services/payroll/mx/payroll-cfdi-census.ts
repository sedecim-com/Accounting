import { query } from '../../../database/connection.js';
import { FREE_TO_STAMP } from '../../integrations/mexico/pac/stamp-once.js';
import { sqlFiscalJurisdiction } from '../../jurisdiction/jurisdiction.js';

// ============================================================
// MX — WHOSE NEXT PAYROLL CFDI WILL BE REFUSED FOR WHAT USED TO BE SUPPOSED
// (#1526, MNE-001-1322)
//
// Until MNE-001-1322 a worker with no contract type or no regime on file was
// stamped as 01 and 02, and a deduction with no SAT key as 004. Now the stamp
// is refused, so `doctor` names them before the next run. It reads, and
// writes nothing.
//
// WHO: the workers of the active Mexican entities who are not terminated, and
// a terminated one while a paycheck of his still waits for its CFDI (a final
// settlement is calculated about that day).
// WHICH DEDUCTIONS: those of his last regular paycheck, which the next run is
// expected to repeat. An older one is history, stamped or not.
// ============================================================

export interface UnsupportedPayrollCfdi {
  entityName: string;
  employeeNumber: string;
  lacksContract: boolean;
  lacksRegime: boolean;
  /** The types of the deductions of his last regular paycheck with no key, separated by commas; null when none. */
  deductions: string | null;
}

export async function censusPayrollCfdiData(
  scope: { tenantId?: string } = {}
): Promise<{ workers: number; lacking: UnsupportedPayrollCfdi[] }> {
  const { rows } = await query<UnsupportedPayrollCfdi>(
    `SELECT le.name AS "entityName", e.employee_number AS "employeeNumber",
            NULLIF(btrim(e.tipo_contrato_sat), '') IS NULL AS "lacksContract",
            NULLIF(btrim(e.tipo_regimen_sat), '') IS NULL AS "lacksRegime",
            last_run.deductions
       FROM employees e
       JOIN legal_entities le ON le.id = e.entity_id AND le.tenant_id = e.tenant_id
       LEFT JOIN LATERAL (
              SELECT (SELECT string_agg(DISTINCT d.deduction_type, ', ')
                        FROM paycheck_deductions d
                       WHERE d.paycheck_id = p.id AND NOT d.is_employer_contribution
                         AND round(d.amount, 2) > 0 AND NULLIF(btrim(d.cfdi_clave_sat), '') IS NULL) AS deductions
                FROM paychecks p
                JOIN pay_runs pr ON pr.id = p.pay_run_id
                JOIN pay_periods pp ON pp.id = pr.pay_period_id
               WHERE p.employee_id = e.id AND p.tenant_id = e.tenant_id
                 AND pr.run_type = 'regular' AND pr.status <> 'voided'
               ORDER BY pp.period_end DESC, p.id
               LIMIT 1) last_run ON true
      WHERE e.country_code = 'MX' AND le.is_active = true
        AND ${sqlFiscalJurisdiction('le')} = 'MX'
        AND ($1::uuid IS NULL OR e.tenant_id = $1)
        AND (e.status <> 'terminated'
             OR EXISTS (SELECT 1 FROM paychecks waiting
                          JOIN pay_runs of_run ON of_run.id = waiting.pay_run_id
                         WHERE waiting.employee_id = e.id AND waiting.tenant_id = e.tenant_id
                           AND of_run.status <> 'voided'
                           AND (waiting.cfdi_status IS NULL OR waiting.cfdi_status = ANY($2::text[]))))
      ORDER BY le.name COLLATE "C", le.id, e.employee_number COLLATE "C"`,
    [scope.tenantId ?? null, FREE_TO_STAMP]
  );
  return { workers: rows.length, lacking: rows.filter((r) => r.lacksContract || r.lacksRegime || r.deductions) };
}
