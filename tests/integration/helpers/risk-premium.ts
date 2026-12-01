import { query } from '../../../src/database/connection.js';

/**
 * MNE-001-927 (#1076): a Mexican pay run is refused without the work-risk
 * premium of the entity's IMSS employer registration. A spec that calculates
 * a run for another reason declares here, synthetic, the registration (the
 * one MNE-001-278's helper declares, when the entity has none) and the class I
 * mean of LSS art. 73, 0.54355 %, for every day from 2020 to February 2030:
 * the premium the employer quota charged an employee of class I, or of no
 * class, before this task, so the spec keeps its figures.
 */
export async function loadClassOneRiskPremium(tenantId: string, entityId: string): Promise<void> {
  await query(
    `UPDATE legal_entities SET imss_registro_patronal = 'A1234567890'
      WHERE id = $1 AND tenant_id = $2 AND imss_registro_patronal IS NULL`,
    [entityId, tenantId]
  );
  await query(
    `INSERT INTO imss_risk_premiums (entity_id, employer_registration, kind, risk_class, premium_percent,
       effective_from, effective_to, source)
     SELECT id, imss_registro_patronal, 'class_mean', 1, 0.54355, '2020-01-01', '2030-02-28',
            'Synthetic: the class I mean, for a spec that tests something else'
       FROM legal_entities WHERE id = $1 AND tenant_id = $2`,
    [entityId, tenantId]
  );
}
