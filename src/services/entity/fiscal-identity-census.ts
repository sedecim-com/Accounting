import { query } from '../../database/connection.js';
import { imssRegistrationProblem, regimeInForce, regimePersonMismatch, type PersonType } from './fiscal-identity.js';

// ============================================================
// THE CENSUS OF ENTITIES `entity edit` WOULD REFUSE TODAY (#1340, MNE-001-1041)
//
// The regime and the registration were stored before anything checked them
// against the RFC or the check digit's position. This names, per tenant,
// the active entities whose stored data the new checks refuse. It reads and
// writes nothing: what the right regime or registration is, the entity's
// tax status certificate and IMSS card say, and a person captures it.
// ============================================================

export type FiscalIdentityFinding =
  | { code: 'regime_person_mismatch'; regime: string; person: PersonType }
  | { code: 'regime_not_in_force'; regime: string }
  | { code: 'imss_registration_shape' | 'imss_registration_check_digit'; registration: string };

export interface FiscalIdentityCensusRow {
  entityId: string;
  name: string;
  taxId: string;
  findings: FiscalIdentityFinding[];
}

/** The findings of one stored entity; empty when `entity edit` would take its data. */
export function findingsOf(row: {
  tax_id: string | null;
  tax_regime: string | null;
  imss_registro_patronal: string | null;
}): FiscalIdentityFinding[] {
  const findings: FiscalIdentityFinding[] = [];
  if (row.tax_regime !== null && !regimeInForce(row.tax_regime)) {
    findings.push({ code: 'regime_not_in_force', regime: row.tax_regime });
  } else if (row.tax_regime !== null) {
    const person = regimePersonMismatch(row.tax_regime, row.tax_id);
    if (person !== null) findings.push({ code: 'regime_person_mismatch', regime: row.tax_regime, person });
  }
  if (row.imss_registro_patronal !== null) {
    const problem = imssRegistrationProblem(row.imss_registro_patronal);
    if (problem !== null) {
      findings.push({ code: `imss_registration_${problem}`, registration: row.imss_registro_patronal });
    }
  }
  return findings;
}

/** The active entities of the tenant that would be refused, in creation order. */
export async function censusEntityFiscalIdentity(scope: { tenantId: string }): Promise<FiscalIdentityCensusRow[]> {
  const { rows } = await query<{
    id: string;
    name: string;
    tax_id: string;
    tax_regime: string | null;
    imss_registro_patronal: string | null;
  }>(
    `SELECT id, name, tax_id, tax_regime, imss_registro_patronal
       FROM legal_entities
      WHERE tenant_id = $1 AND is_active = true
        AND (tax_regime IS NOT NULL OR imss_registro_patronal IS NOT NULL)
      ORDER BY created_at, id`,
    [scope.tenantId]
  );
  return rows
    .map((r) => ({ entityId: r.id, name: r.name, taxId: r.tax_id, findings: findingsOf(r) }))
    .filter((r) => r.findings.length > 0);
}
