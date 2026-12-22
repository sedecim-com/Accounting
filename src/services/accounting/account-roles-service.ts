import type pg from 'pg';
import type Decimal from 'decimal.js';
import { v4 as uuidv4 } from 'uuid';
import { query, withTransaction } from '../../database/connection.js';
import { AccountingError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { OPEN_INVOICE_STATUSES } from '../ar/customer-service.js';
import { getPolicy } from '../policy/policy-service.js';
import { PAYABLE_OPEN_STATUSES, queryAccountBalance } from '../reporting/report-service.js';
import { ROLE_MAP, UNSEEDED_ROLES } from '../xml-ingestion/account-roles-seed.js';
import type { AccountRole } from '../xml-ingestion/cfdi-taxonomy.js';

// ============================================================
// F01 · ACCOUNT ROLES — el CRUD que la capa semántica no tenía
//
// account_roles traduce «cxc», «iva_pendiente_acreditar» o «banco» a
// una cuenta concreta, y TODO el posteo automático (AR/AP, REP,
// nómina) lee por rol. La tabla y la siembra existen desde la 015;
// lo que no existía era la manera de REAPUNTAR un rol sin SQL a mano.
//
// seedAccountRoles nunca sobreescribe una elección manual (sembrar es
// completar lo que falta); `role set` SÍ sobreescribe — son actos
// distintos y esa diferencia es la razón de este módulo.
//
// MNE-001-956: before it overwrites, `role set` looks at the account the
// role leaves (`guardRepoint`); with a balance or open documents there, the
// key role_repoint_with_history decides whether it refuses or warns.
//
// La unicidad real son DOS índices parciales (018): (entity, role)
// con qualifier NULL y (entity, role, qualifier) con qualifier no
// nulo. El upsert va por UPDATE-luego-INSERT dentro de transacción en
// vez de ON CONFLICT: apuntar el conflicto al índice parcial correcto
// según la nulidad del qualifier es exactamente la clase de sutileza
// que un refactor rompe sin que ningún test lo note.
// ============================================================

export interface AccountRoleRow {
  role: string;
  qualifier: string | null;
  account_id: string;
  account_code: string;
  account_name: string;
  notes: string | null;
}

/** Every role `role set` takes: the seeded ones and those only an administrator maps (#1507). */
export function rolesValidos(): string[] {
  return [...Object.keys(ROLE_MAP), ...UNSEEDED_ROLES].sort();
}

export function assertRolConocido(role: string): asserts role is AccountRole {
  if (!rolesValidos().includes(role)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.account_role.unknown',
      params: { role, known: rolesValidos().join(', ') },
    });
  }
}

export async function listAccountRoles(
  entityId: string,
  filtros: { role?: string; qualifier?: string } = {}
): Promise<AccountRoleRow[]> {
  const cond: string[] = ['ar.entity_id = $1'];
  const params: unknown[] = [entityId];
  let i = 2;
  if (filtros.role) {
    cond.push(`ar.role = $${i++}`);
    params.push(filtros.role);
  }
  if (filtros.qualifier) {
    cond.push(`ar.qualifier = $${i++}`);
    params.push(filtros.qualifier);
  }
  const result = await query<AccountRoleRow>(
    `SELECT ar.role, ar.qualifier, ar.account_id, a.code AS account_code,
            a.name AS account_name, ar.notes
       FROM account_roles ar
       JOIN accounts a ON a.id = ar.account_id
      WHERE ${cond.join(' AND ')}
      ORDER BY ar.role, ar.qualifier NULLS FIRST`,
    params
  );
  return result.rows;
}

export interface SetRoleResult {
  role: string;
  qualifier: string | null;
  account_code: string;
  /** 'reapuntado' si ya existía y cambió de cuenta; 'creado' si es variante nueva. */
  accion: 'reapuntado' | 'creado';
  /**
   * MNE-001-956: what the account the role left still holds, when the repoint
   * went ahead over it under `role_repoint_with_history` = warn; null otherwise.
   */
  left_behind: LeftBehind | null;
}

/** The account a role leaves, as the guard of `role set` reads it (MNE-001-956). */
export interface LeftBehind {
  account_code: string;
  /** Lifetime posted balance, absolute, at two decimals or at its own scale below the cent. */
  balance: string;
  side: 'debit' | 'credit' | 'zero';
  /** Invoices and vendor bills still owed whose own posted entry has a line on the account. */
  open_documents: number;
}

const REPOINT_POLICY = 'role_repoint_with_history';
const REPOINT_VALUES = ['refuse', 'warn'];

export interface SetRoleOptions {
  qualifier?: string | null;
  notes?: string | null;
  /**
   * G3 · QUIÉN REAPUNTÓ EL ROL. Obligatorio, y no por simetría con el resto
   * del sistema: reapuntar `cxc` o `iva_pendiente_acreditar` redirige a dónde
   * van los asientos de MEDIA CONTABILIDAD —AR/AP, REP y nómina postean por
   * rol, nunca por código de cuenta—, y hasta hoy ese acto no dejaba una sola
   * fila. `audit_log.user_id` es NOT NULL (001:456): un hecho sin autor no se
   * registra, y registrarlo con un usuario inventado sería peor que no
   * registrarlo.
   */
  userId: string;
  /** Por qué se reapunta. Va tal cual a `audit_log.reason`. */
  reason?: string | null;
}

export async function setAccountRole(
  entityId: string,
  tenantId: string,
  role: string,
  accountId: string,
  opts: SetRoleOptions
): Promise<SetRoleResult> {
  assertRolConocido(role);
  const qualifier = opts.qualifier ?? null;

  // La cuenta destino debe ser de ESTA entidad: la frontera vive en el SQL.
  const cuenta = await query<{ code: string; is_active: boolean }>(
    `SELECT code, is_active FROM accounts WHERE id = $1 AND entity_id = $2`,
    [accountId, entityId]
  );
  if (cuenta.rows.length === 0) throw new NotFoundError('Account', accountId);
  if (!cuenta.rows[0].is_active) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.account_role.account_archived',
      params: { code: cuenta.rows[0].code },
    });
  }

  return withTransaction(async (client) => {
    // El ESTADO ANTERIOR se lee con FOR UPDATE antes de tocarlo, y no se
    // deduce del `rowCount` del UPDATE. Son dos cosas distintas: el rowCount
    // dice si HABÍA fila, y el rastro tiene que decir A QUÉ CUENTA apuntaba
    // —que es justo el dato que hace investigable un reapunte—. Además el
    // candado cierra la carrera entre dos reapuntes simultáneos del mismo
    // rol, que sin él terminan con la fila de uno y el rastro del otro.
    const antes = await client.query<{ id: string; account_id: string; notes: string | null }>(
      `SELECT id, account_id, notes FROM account_roles
        WHERE entity_id = $1 AND role = $2 AND qualifier IS NOT DISTINCT FROM $3
        FOR UPDATE`,
      [entityId, role, qualifier]
    );
    const previo = antes.rows[0] ?? null;
    const leftBehind = previo && previo.account_id !== accountId
      ? await guardRepoint(client, { entityId, tenantId, role, qualifier, accountId: previo.account_id })
      : null;

    let filaId: string;
    if (previo) {
      await client.query(
        `UPDATE account_roles
            SET account_id = $1, notes = COALESCE($2, notes)
          WHERE id = $3`,
        [accountId, opts.notes ?? null, previo.id]
      );
      filaId = previo.id;
    } else {
      filaId = uuidv4();
      await client.query(
        `INSERT INTO account_roles (id, tenant_id, entity_id, role, account_id, qualifier, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [filaId, tenantId, entityId, role, accountId, qualifier, opts.notes ?? null]
      );
    }

    // `entity_id` es la fila de `account_roles`, no la cuenta ni la entidad:
    // el objeto que cambió es el MAPEO. Rol y calificador viajan en los
    // valores porque el id de la fila, solo, no dice qué se reapuntó.
    await registrarAuditoria(client, {
      tenantId,
      legalEntityId: entityId,
      userId: opts.userId,
      action: previo ? 'update' : 'create',
      entityType: 'account_role',
      entityId: filaId,
      oldValues: previo
        ? { role, qualifier, account_id: previo.account_id, notes: previo.notes }
        : null,
      newValues: {
        role, qualifier, account_id: accountId, notes: opts.notes ?? previo?.notes ?? null,
        ...(leftBehind ? { left_behind: leftBehind } : {}),
      },
      reason: opts.reason ?? null,
    });

    return {
      role,
      qualifier,
      account_code: cuenta.rows[0].code,
      accion: previo ? 'reapuntado' : 'creado',
      left_behind: leftBehind,
    };
  });
}

/** The document's own posted, unreversed entry has a line on the account ($2). */
const LINE_ON_ACCOUNT = (alias: string) =>
  `SELECT 1 FROM journal_entries je
     JOIN journal_entry_lines l ON l.journal_entry_id = je.id
    WHERE je.id = ${alias}.journal_entry_id AND je.entity_id = $1
      AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL AND l.account_id = $2`;

/**
 * MNE-001-956 · THE ACCOUNT A ROLE LEAVES. Several reads find a document's
 * amounts by the role as it is mapped TODAY (`writtenOffOf`, `ivaStillParked`,
 * `openInvoicedAdvance`, `vatKeptByReversal`), so the lines already posted on
 * the old account stop being found the moment the role moves. When that
 * account has a balance or open documents, `role_repoint_with_history`
 * decides: refuse (the default) throws and nothing is written; warn returns
 * what is left, for the output and the audit row. Read on the repoint's own
 * transaction, after the lock.
 *
 * NOTE: a ledger line does not record which role chose its account, so "open
 * documents posted through the role" is read as invoices and vendor bills still
 * owed whose own posted, unreversed entry has a line on the account. The balance
 * is the whole account's, even when another role or variant shares it.
 */
async function guardRepoint(
  client: pg.PoolClient,
  r: { entityId: string; tenantId: string; role: string; qualifier: string | null; accountId: string }
): Promise<LeftBehind | null> {
  const balance = await queryAccountBalance(r.entityId, r.accountId, client);
  const docs = await client.query<{ code: string; documents: number }>(
    `SELECT a.code,
            ((SELECT COUNT(*) FROM invoices i
               WHERE i.entity_id = $1 AND i.status = ANY($3::text[]) AND i.amount_due > 0
                 AND EXISTS (${LINE_ON_ACCOUNT('i')}))
           + (SELECT COUNT(*) FROM bills b
               WHERE b.entity_id = $1 AND b.status = ANY($4::text[]) AND b.amount_due > 0
                 AND EXISTS (${LINE_ON_ACCOUNT('b')})))::int AS documents
       FROM accounts a
      WHERE a.id = $2 AND a.entity_id = $1`,
    [r.entityId, r.accountId, [...OPEN_INVOICE_STATUSES], [...PAYABLE_OPEN_STATUSES]]
  );
  const { code, documents } = docs.rows[0];
  if (balance.isZero() && documents === 0) return null;

  const left: LeftBehind = {
    account_code: code,
    balance: shown(balance.abs()),
    side: balance.isZero() ? 'zero' : balance.isPositive() ? 'debit' : 'credit',
    open_documents: documents,
  };
  const policy = await getPolicy({ tenantId: r.tenantId, entityId: r.entityId }, REPOINT_POLICY, client);
  if (policy.value === 'warn') return left;
  if (policy.value !== 'refuse') {
    throw new AccountingError('POLICY_VALUE_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN',
      params: { policy: REPOINT_POLICY, value: policy.value, known: REPOINT_VALUES.join(', ') },
    });
  }
  throw new ValidationError({
    key: 'error.VALIDATION_ERROR.account_role.repoint_has_history',
    params: {
      role: r.role, qualifier: r.qualifier ? `[${r.qualifier}]` : '', code,
      balance: left.balance, side: left.side, documents,
    },
  });
}

/** Two decimals, or the amount's own scale when it holds a fraction of a cent. */
function shown(amount: Decimal): string {
  return amount.toFixed(Math.max(2, amount.decimalPlaces()));
}
