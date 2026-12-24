import { query } from '../../../src/database/connection.js';
import { MX_STATE_KEYS } from '../../../src/services/payroll/common/employee-service.js';

/**
 * MNE-001-278 (#92): the payroll CFDI refuses to stamp without the entity's
 * regime, fiscal postal code and IMSS registration and the employee's postal
 * code. MNE-001-928 adds the state where the employee works (ClaveEntFed), a
 * key of the SAT's c_Estado: the fixtures that wrote none, or 'JA', get 'JAL'.
 * MNE-001-1322 adds the contract type and the regime, which the receipt no
 * longer supposes: the fixtures that wrote none get 01 and 02.
 * A spec that stamps for another reason declares them here, synthetic, for the
 * entity and for every employee of it that has none yet.
 */
export async function declarePayrollCfdiParties(tenantId: string, entityId: string): Promise<void> {
  await query(
    `UPDATE legal_entities SET tax_regime = '601', tax_postal_code = '06600', imss_registro_patronal = 'A1234567895'
      WHERE id = $1 AND tenant_id = $2`,
    [entityId, tenantId]
  );
  await query(
    `UPDATE employees SET postal_code = '06600' WHERE entity_id = $1 AND tenant_id = $2 AND postal_code IS NULL`,
    [entityId, tenantId]
  );
  await query(
    `UPDATE employees SET work_state = 'JAL'
      WHERE entity_id = $1 AND tenant_id = $2 AND country_code = 'MX'
        AND (work_state IS NULL OR NOT work_state = ANY($3::text[]))`,
    [entityId, tenantId, MX_STATE_KEYS]
  );
  await query(
    `UPDATE employees SET tipo_contrato_sat = COALESCE(tipo_contrato_sat, '01'), tipo_regimen_sat = COALESCE(tipo_regimen_sat, '02')
      WHERE entity_id = $1 AND tenant_id = $2 AND country_code = 'MX'`,
    [entityId, tenantId]
  );
}
