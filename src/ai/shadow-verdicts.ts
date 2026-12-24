import { v4 as uuidv4 } from 'uuid';
import { query } from '../database/connection.js';
import type { AgentContext } from './context.js';

// ============================================================
// A4 · VEREDICTOS SOMBRA (047)
//
// El registro NO es inyectable a propósito: una sombra cuyos veredictos
// pudieran apagarse por dependencia dejaría de medir justo cuando más
// importa. Falla suave (la ingesta no se cae por no poder opinar), pero
// el fallo se DICE en el detail del resultado, nunca en silencio.
// ============================================================

export interface VeredictoSombra {
  draftId: string;
  wouldAutoPost: boolean;
  motivo: string;
  thresholds: Record<string, unknown>;
}

export async function registrarVeredictoSombra(
  ctx: AgentContext,
  v: VeredictoSombra
): Promise<void> {
  await query(
    `INSERT INTO ai_shadow_verdicts (id, tenant_id, entity_id, draft_id, would_auto_post, motivo, thresholds)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (draft_id) DO NOTHING`,
    [uuidv4(), ctx.tenantId, ctx.entityId, v.draftId, v.wouldAutoPost, v.motivo,
     JSON.stringify(v.thresholds)]
  );
}

export interface ConcordanciaSombra {
  veredictos: number;
  /** Veredictos cuyo borrador ya decidió un HUMANO (auto/política excluidos). */
  decididos: number;
  acuerdos: number;
  /** Of `decididos`, what the shadow would have posted and a person approved only after correcting it. */
  corregidos: number;
  /** acuerdos / decididos, null sin decisiones. */
  tasa_acuerdo: string | null;
  dias_con_veredictos: number;
}

/**
 * Whether the approval of draft `d` carried a correction (MNE-001-1338). It is
 * a datum since migration 437; an older approval is read by the difference it
 * stored, which `approveDraft` always wrote under this heading.
 */
const CORRECTED = `COALESCE(d.approved_with_correction, d.review_notes LIKE 'corrected by % before approval:%', FALSE)`;

/**
 * The shadow against the person: they agree when it would have posted and the
 * person approved without correcting, or when it would not have and the person
 * rejected. What a policy or the threshold approved is left out: the agreement
 * is measured against the judgement of a PERSON.
 *
 * The entity is REQUIRED (T6 · #93). The filter used to be
 * `$2 IS NULL OR v.entity_id = $2`, an optional filter that the one caller
 * that decides — `resolvePolicy` reached from `pending define` with no
 * entity — switched off, so the evidence of every company in the tenant
 * authorised auto-posting in each of them.
 */
export async function concordanciaSombra(
  ctx: { tenantId: string; entityId: string }
): Promise<ConcordanciaSombra> {
  const r = await query<{
    veredictos: number; decididos: number; acuerdos: number; corregidos: number; dias: number;
  }>(
    `SELECT COUNT(*)::int AS veredictos,
            COUNT(*) FILTER (WHERE d.status IN ('approved','rejected')
              AND COALESCE(d.review_notes,'') NOT LIKE 'auto-post by threshold%'
              AND COALESCE(d.reviewed_by,'') NOT LIKE 'policy:%')::int AS decididos,
            COUNT(*) FILTER (WHERE
              (v.would_auto_post AND d.status = 'approved' AND NOT ${CORRECTED}
                AND COALESCE(d.review_notes,'') NOT LIKE 'auto-post by threshold%'
                AND COALESCE(d.reviewed_by,'') NOT LIKE 'policy:%')
              OR (NOT v.would_auto_post AND d.status = 'rejected'))::int AS acuerdos,
            COUNT(*) FILTER (WHERE v.would_auto_post AND d.status = 'approved' AND ${CORRECTED})::int AS corregidos,
            COUNT(DISTINCT v.created_at::date)::int AS dias
       FROM ai_shadow_verdicts v
       JOIN ai_drafts d ON d.id = v.draft_id
      WHERE v.tenant_id = $1 AND v.entity_id = $2::uuid`,
    [ctx.tenantId, ctx.entityId]
  );
  const fila = r.rows[0];
  return {
    veredictos: fila.veredictos,
    decididos: fila.decididos,
    acuerdos: fila.acuerdos,
    corregidos: fila.corregidos,
    tasa_acuerdo: fila.decididos > 0 ? (fila.acuerdos / fila.decididos).toFixed(3) : null,
    dias_con_veredictos: fila.dias,
  };
}
