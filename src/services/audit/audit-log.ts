import { v4 as uuidv4 } from 'uuid';
import type pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { currentTenant } from '../../database/connection.js';

// ============================================================
// RASTRO DE AUDITORÍA — un solo punto de escritura.
//
// Hasta ahora la misma sentencia INSERT estaba copiada en cuatro
// servicios de dominio, y el motor de posteo —el único lugar por el que
// pasa TODO asiento— no escribía ninguna. Un asiento creado desde la CLI
// o por el agente no dejaba rastro: quedaba el asiento, no quién lo hizo
// ni por qué.
//
// Dos diferencias con las copias que reemplaza:
//
//  1. Recibe el CLIENTE de la transacción, no usa query(). query() saca
//     otra conexión del pool, así que el rastro se confirmaba en una
//     transacción distinta de la del hecho auditado: si el asiento se
//     revertía, el renglón de auditoría se quedaba. Aquí el rastro se
//     confirma con el hecho o no se confirma.
//  2. La acción es un tipo, no una cadena. El vocabulario lo fija un
//     CHECK en la tabla (migración 001) y un valor fuera de él revienta
//     en tiempo de ejecución; así revienta en tiempo de compilación.
// ============================================================

/** Vocabulario del CHECK de audit_log.action. */
export type AccionAuditada =
  | 'create' | 'update' | 'delete' | 'post'
  | 'void' | 'approve' | 'close' | 'reopen';

/**
 * What kind of actor did it (#1517 · MNE-001-1339), the vocabulary of the CHECK
 * of audit_log.actor_type (migration 438). It is the one `draft explain` uses.
 */
export type ActorType = 'person' | 'policy' | 'threshold' | 'system';

/** A decision taken with nobody there: `label` says which policy or which threshold. */
export interface UnattendedActor {
  type: Extract<ActorType, 'policy' | 'threshold'>;
  label: string;
}

const acting = new AsyncLocalStorage<UnattendedActor>();

/**
 * Runs `fn` with every audit row of it attributed to `actor`. An approval
 * writes rows in several services (the entry, its posting, the bill born with
 * it), and all of them are the act of the policy or the threshold that decided:
 * the door that knows it says it once, here, and no service in between has to.
 */
export function actingAs<T>(actor: UnattendedActor, fn: () => Promise<T>): Promise<T> {
  return acting.run(actor, fn);
}

export interface EntradaAuditoria {
  tenantId: string;
  /**
   * CONTRACT: the legal entity the audited fact belongs to (migration 324).
   * Required so a forgotten call does not compile: tenant-level facts (users,
   * the tenant itself, the HTTP middleware row) write an explicit `null`.
   * Queries that scope by entity (e.g. `invoice series check`) do not count
   * NULL rows directly.
   */
  legalEntityId: string | null;
  /** Quién. Es NOT NULL en la tabla: un hecho sin autor no se registra. */
  userId: string;
  action: AccionAuditada;
  /** Tabla o agregado afectado: 'journal_entries', 'customers'… */
  entityType: string;
  entityId: string;
  oldValues?: Record<string, unknown> | null;
  newValues?: Record<string, unknown> | null;
  reason?: string | null;
  /** The HTTP request behind the fact, when there is one. */
  request?: { ip?: string | null; userAgent?: string | null; id: string };
}

/**
 * El inquilino para un renglón de auditoría: el del contexto RLS si lo hay,
 * o el de la entidad. Lanza si no resuelve — un hecho sin inquilino no se
 * registra, y registrarlo con uno inventado sería peor. (R1: compartido para
 * que los ciclos de vida de invoice/bill/payment no dupliquen la lógica.)
 */
export async function tenantDe(client: pg.PoolClient, entityId: string): Promise<string> {
  const delContexto = currentTenant();
  if (delContexto) return delContexto;
  const r = await client.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM legal_entities WHERE id = $1',
    [entityId]
  );
  const tenantId = r.rows[0]?.tenant_id;
  if (!tenantId) {
    // Developer-only: every entity row has a tenant, so a missing one is a wrong id in the caller.
    throw new Error(`The tenant of entity ${entityId} could not be determined: the event is not recorded without a trace.`);
  }
  return tenantId;
}

/**
 * Writes the row. The kind of actor is set here and nowhere else: what
 * `actingAs` declared or, when nobody declared anything, what the author's own
 * login says, `system` for the system account and `person` for somebody's. An
 * author that is no login of the firm leaves it NULL, not known.
 */
export async function registrarAuditoria(
  client: Pick<pg.PoolClient, 'query'>,
  entrada: EntradaAuditoria
): Promise<void> {
  const actor = acting.getStore();
  await client.query(
    `INSERT INTO audit_log (
       id, user_id, tenant_id, legal_entity_id, action, entity_type, entity_id,
       old_values, new_values, reason, ip_address, user_agent, request_id, actor_label, actor_type
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
       CASE WHEN $15::text IS NOT NULL THEN $15::text ELSE
         (SELECT CASE WHEN u.roles @> '["system"]'::jsonb THEN 'system' ELSE 'person' END
            FROM users u WHERE u.id = $2 AND u.tenant_id = $3) END)`,
    [
      uuidv4(),
      entrada.userId,
      entrada.tenantId,
      entrada.legalEntityId,
      entrada.action,
      entrada.entityType,
      entrada.entityId,
      entrada.oldValues ? JSON.stringify(entrada.oldValues) : null,
      entrada.newValues ? JSON.stringify(entrada.newValues) : null,
      entrada.reason ?? null,
      entrada.request?.ip ?? null,
      entrada.request?.userAgent ?? null,
      entrada.request?.id ?? null,
      actor?.label ?? null,
      actor?.type ?? null,
    ]
  );
}
