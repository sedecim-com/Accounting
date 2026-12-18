import type pg from 'pg';
import { query, withTransaction } from '../../../database/connection.js';
import { requireByIdInScope, type EntityScope } from '../../../database/scope.js';
import { registrarAuditoria } from '../../audit/audit-log.js';
import { assertEntityAdministrator } from '../../accounting/account-service.js';
import {
  invalidBenefitTerms,
  parseBenefitTermsInput,
  requireLegalFloor,
  type BenefitTermsInput,
  type EmployeeBenefitTerms,
} from './employee-benefit-terms.js';

// ============================================================
// THE WRITER AND THE LIST OF `employee_benefit_terms` (decision review #1502)
//
// `employee benefit-terms set | list`. Apart from the reader
// (employee-benefit-terms.ts) because only the writer needs the
// administrator's gate, and the settlement and the accrual import the reader.
// ============================================================

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BenefitTermsRow {
  id: string;
  seq: number;
  employee_number: string;
  effective_from: string;
  terms: EmployeeBenefitTerms;
  aguinaldo_days: number | null;
  vacation_premium_rate: string | null;
  extra_vacation_days: number | null;
  source: string;
  recorded_at: string;
}

const ROW_COLUMNS = `bt.id, bt.seq::int AS seq, e.employee_number, to_char(bt.effective_from, 'YYYY-MM-DD') AS effective_from,
  bt.terms, bt.aguinaldo_days, bt.vacation_premium_rate::text AS vacation_premium_rate, bt.extra_vacation_days,
  bt.source, bt.recorded_at`;

/** The employee, by id or payslip number, inside the scope (another entity's is a 404); Mexican payroll only. */
async function mxEmployee(employee: string, scope: EntityScope, client?: pg.PoolClient) {
  const e = await requireByIdInScope<{ id: string; employee_number: string; country_code: string }>('employees', employee, scope, {
    idColumn: UUID.test(employee) ? 'id' : 'employee_number',
    columns: 'id, employee_number, country_code',
    client,
  });
  if (e.country_code !== 'MX') {
    throw invalidBenefitTerms('not_mx', { employee: e.employee_number, country: e.country_code }, 'employee');
  }
  return e;
}

/**
 * Declares a worker's terms from a date: INSERT only, with its audit row, in
 * one transaction. Only the entity's administrator answers it, and an
 * override below the legal floor in force on its date is refused.
 */
export async function setEmployeeBenefitTerms(
  employee: string,
  input: BenefitTermsInput,
  scope: EntityScope,
  audit: { userId: string }
): Promise<BenefitTermsRow> {
  const parsed = parseBenefitTermsInput(input);
  return withTransaction(async (client) => {
    await assertEntityAdministrator(
      client,
      audit.userId,
      scope.entityId,
      'employee_benefit_terms',
      'error.FORBIDDEN.employee_benefit_terms_not_admin'
    );
    const e = await mxEmployee(employee, scope, client);
    await requireLegalFloor(parsed, parsed.effective_from);
    const { rows } = await client.query<BenefitTermsRow>(
      `WITH bt AS (
         INSERT INTO employee_benefit_terms (entity_id, employee_id, effective_from, terms, aguinaldo_days,
           vacation_premium_rate, extra_vacation_days, source, recorded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *)
       SELECT ${ROW_COLUMNS} FROM bt JOIN employees e ON e.id = bt.employee_id`,
      [
        scope.entityId,
        e.id,
        parsed.effective_from,
        parsed.terms,
        parsed.aguinaldo_days,
        parsed.vacation_premium_rate,
        parsed.extra_vacation_days,
        parsed.source,
        audit.userId,
      ]
    );
    const row = rows[0];
    await registrarAuditoria(client, {
      tenantId: scope.tenantId,
      legalEntityId: scope.entityId,
      userId: audit.userId,
      action: 'create',
      entityType: 'employee_benefit_terms',
      entityId: row.id,
      newValues: { ...row },
      reason: parsed.source,
    });
    return row;
  });
}

/** Every declaration of the worker, the latest date first. */
export async function listEmployeeBenefitTerms(employee: string, scope: EntityScope): Promise<BenefitTermsRow[]> {
  const e = await mxEmployee(employee, scope);
  const { rows } = await query<BenefitTermsRow>(
    `SELECT ${ROW_COLUMNS}
       FROM employee_benefit_terms bt
       JOIN employees e ON e.id = bt.employee_id AND e.tenant_id = $3
      WHERE bt.employee_id = $1 AND bt.entity_id = $2
      ORDER BY bt.effective_from DESC, bt.seq DESC`,
    [e.id, scope.entityId, scope.tenantId]
  );
  return rows;
}
