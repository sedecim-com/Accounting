import { query } from '../../../src/database/connection.js';

/**
 * MNE-001-278 (#92): the payroll CFDI refuses to stamp without the entity's
 * regime, fiscal postal code and IMSS registration and the employee's postal
 * code. A spec that stamps for another reason declares them here, synthetic,
 * for the entity and for every employee of it that has none yet.
 */
export async function declarePayrollCfdiParties(tenantId: string, entityId: string): Promise<void> {
  await query(
    `UPDATE legal_entities SET tax_regime = '601', tax_postal_code = '06600', imss_registro_patronal = 'A1234567890'
      WHERE id = $1 AND tenant_id = $2`,
    [entityId, tenantId]
  );
  await query(
    `UPDATE employees SET postal_code = '06600' WHERE entity_id = $1 AND tenant_id = $2 AND postal_code IS NULL`,
    [entityId, tenantId]
  );
}
