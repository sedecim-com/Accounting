import type { PoolClient } from 'pg';
import { query, withTransaction } from '../../database/connection.js';
import { ensureEntityAccounting } from './entity-accounting.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { keepsMexicanBooks } from '../jurisdiction/jurisdiction.js';
import type { KeyedText } from '../../utils/errors.js';
import {
  NON_POSTING_ROLES, REQUIRED_ACCOUNTS, cuentasRequeridasPara, rolesPara, type AccountSpec,
} from '../xml-ingestion/account-roles-seed.js';
import { breachOfEdge, coherenceCriterion } from './parent-child-coherence.js';
import type { AccountRole } from '../xml-ingestion/cfdi-taxonomy.js';

// ============================================================
// RELLENO DE LA CAPA SEMÁNTICA EN BASES YA DESPLEGADAS.
//
// `ensureEntityAccounting` siembra catálogo y roles en el alta, pero sólo
// para las entidades que crea ÉL. Toda entidad dada de alta antes —o por
// SQL, o por el asistente, que todavía tiene su propio camino— no tiene una
// sola fila en `account_roles`.
//
// Eso no era grave mientras el sistema resolvía las cuentas por su código
// literal. Ahora no: la ingesta de CFDI, el posteo de AR/AP y el servicio de
// pagos resuelven POR ROL, y una entidad sin roles muere con
// MISSING_ROLE_ACCOUNT en la primera factura del día del despliegue. Es la
// dependencia que hay que pagar ANTES de que nada más sirva.
//
// El censo no escribe. La aplicación va entidad por entidad en su propia
// transacción: una que falle —le falta una cuenta padre, tiene el catálogo a
// medias— no debe impedir que las demás queden listas.
// ============================================================

export interface EntidadSinRoles {
  entity_id: string;
  entity_name: string;
  tenant_id: string;
  roles_actuales: number;
  cuentas_actuales: number;
}

/**
 * Entidades activas cuya capa semántica está vacía o incompleta.
 *
 * El criterio es «cero roles», no «faltan algunos»: una entidad con roles
 * parciales ya pasó por el sembrador, que es idempotente y habría mapeado
 * lo que pudiera. Lo que queda ahí son roles sin cuenta en el catálogo, y
 * eso lo reporta `mnemosine doctor`, no un relleno masivo.
 */
export async function censarEntidadesSinRoles(
  tenantId?: string | null
): Promise<EntidadSinRoles[]> {
  const r = await query<EntidadSinRoles>(
    `SELECT le.id        AS entity_id,
            le.name      AS entity_name,
            le.tenant_id,
            (SELECT count(*)::int FROM account_roles ar
              WHERE ar.entity_id = le.id)          AS roles_actuales,
            (SELECT count(*)::int FROM accounts a
              WHERE a.entity_id = le.id)           AS cuentas_actuales
       FROM legal_entities le
      WHERE le.is_active = true
        AND ($1::uuid IS NULL OR le.tenant_id = $1::uuid)
        AND NOT EXISTS (SELECT 1 FROM account_roles ar WHERE ar.entity_id = le.id)
      ORDER BY le.name`,
    [tenantId ?? null]
  );
  return r.rows;
}

export interface ResultadoRelleno {
  sembradas: number;
  cuentasCreadas: number;
  rolesMapeados: number;
  sinMapear: Array<{ entidad: string; role: string; code: string }>;
  /** By key where this file writes it; the text of an error of the seed travels as it came (#1373). */
  fallos: Array<string | KeyedText>;
}

/**
 * Siembra la capa semántica de cada entidad del censo.
 *
 * `seedAccountRoles` es idempotente y crea las cuentas que falten, así que
 * correr esto dos veces no duplica nada. El actor se resuelve por entidad
 * porque `accounts.created_by` es NOT NULL y tiene que ser un usuario real
 * del inquilino, no un identificador inventado.
 */
export async function rellenarRoles(
  entidades: EntidadSinRoles[],
  actorPorInquilino: Map<string, string>
): Promise<ResultadoRelleno> {
  const salida: ResultadoRelleno = {
    sembradas: 0, cuentasCreadas: 0, rolesMapeados: 0, sinMapear: [], fallos: [],
  };

  for (const e of entidades) {
    const actor = actorPorInquilino.get(e.tenant_id);
    if (!actor) {
      salida.fallos.push({
        key: 'accounting.role_backfill.no_user_to_seed',
        params: { entity: e.entity_name, tenant: e.tenant_id },
      });
      continue;
    }
    try {
      // ensureEntityAccounting, NO seedAccountRoles.
      //
      // seedAccountRoles sólo crea REQUIRED_ACCOUNTS, y ninguna es de las que
      // todo posteo necesita. ROLE_MAP necesita además —1111 banco, 1120
      // clientes, 2110 proveedores, 4100 ingresos, 6100 gastos y otras— las
      // que vienen del catálogo base. Llamando sólo al sembrador de
      // roles, una entidad heredada terminaba con 17 roles y SIN cxc, cxp,
      // banco, ingreso ni gasto: seguía muriendo con MISSING_ROLE_ACCOUNT en
      // la primera factura, que es literalmente el fallo que este relleno
      // existe para eliminar.
      //
      // ensureEntityAccounting corre ensureBaseChart primero, con estrategia
      // 'auto': catálogo completo si la entidad no tiene ninguno, y respeta
      // el suyo si llegó con uno propio.
      const r = await withTransaction((client) =>
        ensureEntityAccounting(e.entity_id, e.tenant_id, actor, {
          client,
          estrategia: 'auto',
        })
      );
      salida.sembradas += 1;
      salida.cuentasCreadas += r.cuentasBaseCreadas.length + r.accountsCreated.length;
      salida.rolesMapeados += r.rolesMapped;
      for (const u of r.unmapped) {
        salida.sinMapear.push({ entidad: e.entity_name, role: u.role, code: u.code });
      }
    } catch (err) {
      salida.fallos.push(`${e.entity_name}: ${(err as Error).message}`);
    }
  }
  return salida;
}

/** Un usuario activo por inquilino, para firmar el alta de las cuentas. */
export async function actoresPorInquilino(
  inquilinos: string[]
): Promise<Map<string, string>> {
  if (inquilinos.length === 0) return new Map();
  const r = await query<{ tenant_id: string; id: string }>(
    `SELECT DISTINCT ON (tenant_id) tenant_id, id
       FROM users
      WHERE tenant_id = ANY($1::uuid[]) AND is_active = true
      ORDER BY tenant_id, created_at`,
    [inquilinos]
  );
  return new Map(r.rows.map((x) => [x.tenant_id, x.id]));
}

// ============================================================
// BAN-1 (#324): A ROLE ADDED TO THE SEED AFTER THE ENTITY WAS SEEDED.
//
// `efectivo` joined ROLE_MAP after most entities were seeded, and the census
// above only looks at entities with NO roles, so it would never reach them.
// This pass adds one named role's default mapping (qualifier NULL) where it is
// missing, pointing at the code the seed uses for that entity's books.
//
// It is one role at a time on purpose, not "every role the entity lacks": a
// missing mapping in a seeded entity can be an accountant's deliberate choice,
// and bringing it back is not a backfill's call. Idempotent: the census skips
// entities that already have the role, and the insert does nothing on
// conflict.
//
// #699 · An account the seed itself creates (REQUIRED_ACCOUNTS, such as 2181
// for `ieps_trasladado_no_cobrado`) is created here too when the chart lacks
// it, as the seed would have, under its class header. One the chart already
// has under that code is used only if it is the kind the seed creates (type
// and normal balance, not a header): anything else is reported, not guessed.
// ============================================================

/** Why each role reached the seed late, for the audit row of its backfill. */
const LATE_ROLE_ORIGIN: Partial<Record<AccountRole, string>> = {
  efectivo: 'BAN-1 (#324)',
  ieps_trasladado_no_cobrado: 'MNE-001-505 (#699)',
  provision_ptu: 'MNE-001-298 (#111)',
  ptu_gasto: 'MNE-001-298 (#111)',
  isr_por_pagar: 'MNE-001-300 (#111)',
  isr_causado_gasto: 'MNE-001-300 (#111)',
  perdida_baja_activo: 'MNE-001-879 (#1069)',
  utilidad_venta_activo: 'MNE-001-879 (#1069)',
  // Migration 368 seeds them on every entity; this names them for one it missed.
  resumen_de_resultados: 'MNE-001-867 (#1068)',
  resultado_del_ejercicio: 'MNE-001-867 (#1068)',
  resultados_acumulados: 'MNE-001-867 (#1068)',
  // Migration 382 seeds it on every entity whose 5100 is an expense account.
  costo_ventas: 'Decision review #1508',
  // Migration 390 seeds them on every entity whose 5100 and 1149 can take them.
  ajuste_inventario: 'MNE-001-1204 (#1464)',
  estimacion_inventario: 'MNE-001-1204 (#1464)',
  // Mexican books only, with its account 1175 and grouping code 107.05.
  cxc_terceros: 'MNE-001-1003 (#1318)',
  // No migration: their accounts are new to every chart, so this pass creates them as the seed would.
  iva_por_pagar: 'MNE-001-915 (#308)',
  iva_a_favor: 'MNE-001-915 (#308)',
  isr_pagos_provisionales: 'MNE-001-915 (#308)',
  // Mexican books only, with its account 1137 and grouping code 119.01.
  iva_retenido_por_acreditar: 'MNE-001-909 (#1075)',
};

export interface MissingRole {
  entityId: string;
  entityName: string;
  tenantId: string;
  role: AccountRole;
  /** Null when the chart lacks the account and `create` says how the seed makes it. */
  accountId: string | null;
  code: string;
  create?: AccountSpec;
}

export interface MissingRoleCensus {
  missing: MissingRole[];
  /** Entities whose chart lacks the account the seed would use, or has another kind under its code. */
  unmappable: Array<{ entityName: string; role: AccountRole; code: string; why?: string }>;
}

/** Read-only: seeded entities with no default mapping for `role`. */
export async function censusMissingRole(
  role: AccountRole,
  tenantId?: string | null
): Promise<MissingRoleCensus> {
  const r = await query<{
    entity_id: string; entity_name: string; tenant_id: string;
    incorporation_country: string | null; accounting_standard: string | null;
  }>(
    `SELECT le.id AS entity_id, le.name AS entity_name, le.tenant_id,
            le.incorporation_country, le.accounting_standard
       FROM legal_entities le
      WHERE le.is_active = true
        AND ($1::uuid IS NULL OR le.tenant_id = $1::uuid)
        AND EXISTS (SELECT 1 FROM account_roles ar
                     WHERE ar.entity_id = le.id AND ar.tenant_id = le.tenant_id)
        AND NOT EXISTS (SELECT 1 FROM account_roles ar
                         WHERE ar.entity_id = le.id AND ar.tenant_id = le.tenant_id
                           AND ar.role = $2 AND ar.qualifier IS NULL)
      ORDER BY le.name`,
    [tenantId ?? null, role]
  );

  const census: MissingRoleCensus = { missing: [], unmappable: [] };
  for (const e of r.rows) {
    const mexican = keepsMexicanBooks(e.incorporation_country, e.accounting_standard);
    const code = rolesPara(mexican)[role];
    if (!code) continue;
    const spec = cuentasRequeridasPara(mexican).find((a) => a.code === code);
    const base = { entityId: e.entity_id, entityName: e.entity_name, tenantId: e.tenant_id, role, code };
    const account = await query<{ id: string; is_active: boolean; fits: boolean }>(
      `SELECT id, is_active, (NOT is_header AND account_type = $3 AND normal_balance = $4) AS fits
         FROM accounts WHERE entity_id = $1 AND code = $2`,
      [e.entity_id, code, spec?.account_type ?? null, spec?.normal_balance ?? null]
    );
    const found = account.rows[0];
    if (found?.is_active && (!spec || found.fits)) {
      census.missing.push({ ...base, accountId: found.id });
    } else if (!found && spec) {
      census.missing.push({ ...base, accountId: null, create: spec });
    } else if (found?.is_active) {
      census.unmappable.push({
        entityName: e.entity_name, role, code,
        why: `${code} is not a ${spec?.account_type} account with a ${spec?.normal_balance} balance`,
      });
    } else {
      census.unmappable.push({ entityName: e.entity_name, role, code });
    }
  }
  return census;
}

export interface AddRolesResult {
  added: number;
  failures: Array<string | KeyedText>;
}

/** Adds each census row in its own transaction, with an audit row per mapping. */
export async function addMissingRoles(
  rows: MissingRole[],
  actorByTenant: Map<string, string>
): Promise<AddRolesResult> {
  const out: AddRolesResult = { added: 0, failures: [] };
  for (const row of rows) {
    const actor = actorByTenant.get(row.tenantId);
    if (!actor) {
      out.failures.push({
        key: 'accounting.role_backfill.no_user_to_change',
        params: { entity: row.entityName, tenant: row.tenantId },
      });
      continue;
    }
    const origin = LATE_ROLE_ORIGIN[row.role] ?? 'ROLE_MAP';
    const added = await withTransaction(async (client) => {
      const accountId = row.accountId ?? (await createSeedAccount(client, row, actor, origin));
      if (!accountId) return false;
      const ins = await client.query<{ id: string }>(
        `INSERT INTO account_roles (tenant_id, entity_id, role, account_id)
         VALUES ($1, $2, $3, $4)
         -- No target: uniqueness lives in two partial indexes (018).
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [row.tenantId, row.entityId, row.role, accountId]
      );
      if (!ins.rows[0]) return false;
      await registrarAuditoria(client, {
        tenantId: row.tenantId,
        legalEntityId: row.entityId,
        userId: actor,
        action: 'create',
        entityType: 'account_role',
        entityId: ins.rows[0].id,
        oldValues: null,
        newValues: { role: row.role, qualifier: null, account_id: accountId, code: row.code },
        reason: `${origin}: el rol ${row.role} se añadió a la semilla después del alta`,
      });
      return true;
    });
    if (added) out.added += 1;
    else out.failures.push({ key: 'accounting.role_backfill.already_mapped', params: { entity: row.entityName, role: row.role } });
  }
  return out;
}

/**
 * Creates the account the seed would have created for `row`, under its class
 * header as `seedAccountRoles` hangs it, with an audit row. Null when the code
 * appeared since the census: the transaction then writes nothing, and the
 * next run's census decides about the account that is there.
 */
async function createSeedAccount(
  client: PoolClient, row: MissingRole, actor: string, origin: string
): Promise<string | null> {
  const spec = row.create;
  if (!spec) return null;
  const taken = await client.query(`SELECT 1 FROM accounts WHERE entity_id = $1 AND code = $2`, [row.entityId, spec.code]);
  if (taken.rows.length > 0) return null;
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO accounts (
       code, name, account_type, normal_balance, fs_category, description,
       entity_id, allow_manual_entries, is_header, created_by, parent_id, codigo_agrupador_sat
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, true, false, $8,
               (SELECT id FROM accounts WHERE entity_id = $7 AND code = $9 AND is_header), $10)
     RETURNING id`,
    [
      spec.code, spec.name, spec.account_type, spec.normal_balance, spec.fs_category ?? null,
      spec.description, row.entityId, actor, spec.parent ?? null, spec.groupingCode ?? null,
    ]
  );
  const accountId = inserted.rows[0].id;
  await registrarAuditoria(client, {
    tenantId: row.tenantId,
    legalEntityId: row.entityId,
    userId: actor,
    action: 'create',
    entityType: 'account',
    entityId: accountId,
    oldValues: null,
    newValues: {
      code: spec.code, name: spec.name, account_type: spec.account_type, normal_balance: spec.normal_balance,
      ...(spec.groupingCode ? { codigo_agrupador_sat: spec.groupingCode } : {}),
    },
    reason: `${origin}: la semilla crea ${spec.code} para el rol ${row.role}, y el catálogo no la tenía`,
  });
  return accountId;
}

// ============================================================
// BAN-1 (#324): ROLES SEEDED ONTO A PARENT ACCOUNT.
//
// The seed used to map `banco` to 1110 «Caja y Bancos», the PARENT of the
// bank accounts, and `seedAccountRoles` never overwrites an existing mapping.
// So fixing ROLE_MAP fixes new entities only; every entity seeded before keeps
// posting its collections and payments onto the parent. This pass repoints
// those rows.
//
// It moves a default mapping (qualifier NULL) only when all three hold:
//   · its account has active children, so posting there is wrong whoever
//     chose it;
//   · the seed now maps that role to a DIFFERENT code for this entity's books;
//   · that code exists in the entity as an active leaf.
// Anything else is reported, not guessed: a qualified variant or a mapping
// the seed cannot improve is the accountant's call (`account role set`).
// NON_POSTING_ROLES are skipped: `efectivo` sits on 1110 by design.
// Idempotent by construction: once repointed, the row no longer matches.
// Entries already posted to the parent are NOT moved; that is a reclass.
// ============================================================

export interface RoleOnParent {
  roleId: string;
  entityId: string;
  entityName: string;
  tenantId: string;
  role: string;
  fromAccountId: string;
  fromCode: string;
  toAccountId: string;
  toCode: string;
}

export interface RolesOnParentCensus {
  fixable: RoleOnParent[];
  /** Mappings on a parent that the seed cannot repoint by itself. */
  unfixable: Array<{ entityName: string; role: string; code: string; why: string }>;
}

/** Read-only: which default posting-role mappings sit on an account with children. */
export async function censusRolesOnParentAccounts(
  tenantId?: string | null
): Promise<RolesOnParentCensus> {
  const r = await query<{
    role_id: string; entity_id: string; entity_name: string; tenant_id: string;
    role: string; from_account_id: string; from_code: string;
    incorporation_country: string | null; accounting_standard: string | null;
  }>(
    `SELECT ar.id AS role_id, ar.entity_id, le.name AS entity_name, ar.tenant_id,
            ar.role, a.id AS from_account_id, a.code AS from_code,
            le.incorporation_country, le.accounting_standard
       FROM account_roles ar
       JOIN legal_entities le ON le.id = ar.entity_id AND le.tenant_id = ar.tenant_id
       JOIN accounts a ON a.id = ar.account_id AND a.entity_id = ar.entity_id
      WHERE le.is_active = true
        AND ar.qualifier IS NULL
        AND NOT (ar.role = ANY($2::text[]))
        AND ($1::uuid IS NULL OR ar.tenant_id = $1::uuid)
        AND EXISTS (SELECT 1 FROM accounts c
                     WHERE c.parent_id = a.id AND c.entity_id = ar.entity_id AND c.is_active)
      ORDER BY le.name, ar.role`,
    [tenantId ?? null, [...NON_POSTING_ROLES]]
  );

  const census: RolesOnParentCensus = { fixable: [], unfixable: [] };
  for (const row of r.rows) {
    const mexican = keepsMexicanBooks(row.incorporation_country, row.accounting_standard);
    const toCode = (rolesPara(mexican) as Record<string, string | undefined>)[row.role];
    const base = { entityName: row.entity_name, role: row.role, code: row.from_code };
    if (!toCode || toCode === row.from_code) {
      census.unfixable.push({ ...base, why: 'the seed maps this role to the same account' });
      continue;
    }
    const leaf = await query<{ id: string }>(
      `SELECT t.id FROM accounts t
        WHERE t.entity_id = $1 AND t.code = $2 AND t.is_active
          AND NOT EXISTS (SELECT 1 FROM accounts c
                           WHERE c.parent_id = t.id AND c.entity_id = t.entity_id AND c.is_active)`,
      [row.entity_id, toCode]
    );
    if (!leaf.rows[0]) {
      census.unfixable.push({ ...base, why: `${toCode} is missing, archived or has children` });
      continue;
    }
    census.fixable.push({
      roleId: row.role_id, entityId: row.entity_id, entityName: row.entity_name,
      tenantId: row.tenant_id, role: row.role, fromAccountId: row.from_account_id,
      fromCode: row.from_code, toAccountId: leaf.rows[0].id, toCode,
    });
  }
  return census;
}

export interface RepointResult {
  repointed: number;
  failures: Array<string | KeyedText>;
}

/**
 * Repoints each census row in its own transaction, with an audit row per
 * move: redirecting where half the ledger posts is the same act as
 * `account role set`, and it leaves the same trail.
 */
export async function repointRolesToLeaves(
  rows: RoleOnParent[],
  actorByTenant: Map<string, string>
): Promise<RepointResult> {
  const out: RepointResult = { repointed: 0, failures: [] };
  for (const row of rows) {
    const actor = actorByTenant.get(row.tenantId);
    if (!actor) {
      out.failures.push({
        key: 'accounting.role_backfill.no_user_to_change',
        params: { entity: row.entityName, tenant: row.tenantId },
      });
      continue;
    }
    // The guard is the state we censused: same row, same entity, still on the
    // parent. Zero rows means someone repointed it in between; that is left
    // alone and said, never overwritten.
    const moved = await withTransaction(async (client) => {
      const u = await client.query(
        `UPDATE account_roles SET account_id = $1, updated_at = NOW()
          WHERE id = $2 AND entity_id = $3 AND tenant_id = $4
            AND account_id = $5 AND qualifier IS NULL`,
        [row.toAccountId, row.roleId, row.entityId, row.tenantId, row.fromAccountId]
      );
      if (u.rowCount !== 1) return false;
      await registrarAuditoria(client, {
        tenantId: row.tenantId,
        legalEntityId: row.entityId,
        userId: actor,
        action: 'update',
        entityType: 'account_role',
        entityId: row.roleId,
        oldValues: { role: row.role, qualifier: null, account_id: row.fromAccountId, code: row.fromCode },
        newValues: { role: row.role, qualifier: null, account_id: row.toAccountId, code: row.toCode },
        reason: `BAN-1 (#324): ${row.fromCode} tiene subcuentas; el rol pasa a la hoja ${row.toCode}`,
      });
      return true;
    });
    if (moved) out.repointed += 1;
    else out.failures.push({ key: 'accounting.role_backfill.changed_since_census', params: { entity: row.entityName, role: row.role } });
  }
  return out;
}

// ============================================================
// MNE-001-673 (#778): ROLE ACCOUNTS AN OLDER SEED LEFT AT THE ROOT.
//
// Since MNE-001-482 (#717) the seed creates each role account under the
// header of its class (1135 under 1100), but it never re-hangs an account
// that exists, so every entity seeded before keeps them at the root. A
// trial balance that nests 1135 under 1100 then leaves 1135's balance on the
// header, and the opening refuses it. `account update` cannot change
// `parent_id`, so this pass is the only way to move them.
//
// An account is re-hung only when all of these hold:
//   · it sits at the root, in an active entity the seed has run on;
//   · its code is in that entity's own seed list (`cuentasRequeridasPara`);
//   · it is still the seed's own row: the spec's name, type and normal
//     balance, not a header, active, and with no sub-accounts (the 001
//     trigger recomputes the level of the moved row only, so a child's would
//     go stale in the Anexo 24 chart);
//   · the spec's parent is a header of the entity, as the seed requires;
//   · the edge passes the parent-child coherence test the way
//     `createAccount` applies it.
// Anything else is reported, not guessed: a root that differs from the seed's
// row may be a person's choice. Idempotent by construction: once re-hung, the
// account is no longer at the root. Balances and entries do not move; only
// the tree does, so the Anexo 24 chart has to be sent again afterwards.
// ============================================================

export interface RootRoleAccount {
  accountId: string;
  entityId: string;
  entityName: string;
  tenantId: string;
  code: string;
  /** The seed's row as censused: the apply re-checks it in its WHERE. */
  name: string;
  accountType: string;
  normalBalance: string;
  parentId: string;
  parentCode: string;
}

export interface RootRoleAccountsCensus {
  fixable: RootRoleAccount[];
  /** Root accounts of the seed list this pass leaves where they are, and why. */
  leftAlone: Array<{ entityId: string; entityName: string; code: string; why: string }>;
}

/** Read-only: which role accounts of the seed sit at the root, and where each would hang. */
export async function censusRootRoleAccounts(
  tenantId?: string | null
): Promise<RootRoleAccountsCensus> {
  const r = await query<{
    account_id: string; code: string; name: string; account_type: string; normal_balance: string;
    fs_category: string | null; is_header: boolean; is_active: boolean; has_children: boolean;
    entity_id: string; entity_name: string; tenant_id: string;
    incorporation_country: string | null; accounting_standard: string | null;
  }>(
    `SELECT a.id AS account_id, a.code, a.name, a.account_type, a.normal_balance, a.fs_category,
            a.is_header, a.is_active,
            EXISTS (SELECT 1 FROM accounts c WHERE c.parent_id = a.id AND c.entity_id = a.entity_id) AS has_children,
            le.id AS entity_id, le.name AS entity_name, le.tenant_id,
            le.incorporation_country, le.accounting_standard
       FROM accounts a
       JOIN legal_entities le ON le.id = a.entity_id
      WHERE le.is_active = true
        AND ($1::uuid IS NULL OR le.tenant_id = $1::uuid)
        AND a.parent_id IS NULL
        AND a.code = ANY($2::text[])
        AND EXISTS (SELECT 1 FROM account_roles ar
                     WHERE ar.entity_id = le.id AND ar.tenant_id = le.tenant_id)
      ORDER BY le.name, a.code COLLATE "C"`,
    [tenantId ?? null, REQUIRED_ACCOUNTS.map((s) => s.code)]
  );

  const census: RootRoleAccountsCensus = { fixable: [], leftAlone: [] };
  for (const row of r.rows) {
    const mexican = keepsMexicanBooks(row.incorporation_country, row.accounting_standard);
    // With 1166 (MNE-001-496): a root one is the seed's whatever the panel answers today.
    const spec = cuentasRequeridasPara(mexican, true).find((s) => s.code === row.code);
    if (!spec?.parent) continue;
    const leave = (why: string): void => {
      census.leftAlone.push({ entityId: row.entity_id, entityName: row.entity_name, code: row.code, why });
    };
    const differs = [
      row.name !== spec.name && 'name',
      row.account_type !== spec.account_type && 'type',
      row.normal_balance !== spec.normal_balance && 'normal balance',
    ].filter(Boolean);
    if (differs.length > 0) { leave(`not the seed's row: its ${differs.join(', ')} changed`); continue; }
    if (row.is_header || !row.is_active) { leave(`not the seed's row: ${row.is_header ? 'a header' : 'archived'}`); continue; }
    if (row.has_children) { leave('has sub-accounts'); continue; }

    const header = await query<{ id: string; is_header: boolean; fs_category: string | null }>(
      `SELECT id, is_header, fs_category FROM accounts WHERE entity_id = $1 AND code = $2`,
      [row.entity_id, spec.parent]
    );
    const h = header.rows[0];
    if (!h) { leave(`header ${spec.parent} is missing`); continue; }
    if (!h.is_header) { leave(`${spec.parent} is not a header: it takes entries`); continue; }
    const breach = breachOfEdge(
      { code: row.code, fs_category: row.fs_category },
      { code: spec.parent, fs_category: h.fs_category }
    );
    if (breach && (await coherenceCriterion(row.tenant_id, row.entity_id)).blocks) {
      leave(`${row.code} (${breach.childCategory}) and ${spec.parent} (${breach.parentCategory}) are in different statement sections`);
      continue;
    }
    census.fixable.push({
      accountId: row.account_id, entityId: row.entity_id, entityName: row.entity_name,
      tenantId: row.tenant_id, code: row.code, name: row.name, accountType: row.account_type,
      normalBalance: row.normal_balance, parentId: h.id, parentCode: spec.parent,
    });
  }
  return census;
}

export interface RehangResult {
  rehung: number;
  failures: Array<string | KeyedText>;
}

/** Re-hangs each census row in its own transaction, with an audit row per move. */
export async function rehangRootRoleAccounts(
  rows: RootRoleAccount[],
  actorByTenant: Map<string, string>
): Promise<RehangResult> {
  const out: RehangResult = { rehung: 0, failures: [] };
  for (const row of rows) {
    const actor = actorByTenant.get(row.tenantId);
    if (!actor) {
      out.failures.push(`${row.entityName}: tenant ${row.tenantId} has no active user to sign the change.`);
      continue;
    }
    // The guard is the state we censused: same account, same entity, still at
    // the root, still the seed's row with no children, and the header still a
    // header. Zero rows means something changed in between; it is said, not
    // overwritten.
    const moved = await withTransaction(async (client) => {
      const u = await client.query(
        `UPDATE accounts SET parent_id = $1, updated_at = NOW(), updated_by = $2
          WHERE id = $3 AND entity_id = $4 AND parent_id IS NULL
            AND name = $5 AND account_type = $6 AND normal_balance = $7
            AND NOT is_header AND is_active
            AND NOT EXISTS (SELECT 1 FROM accounts c WHERE c.parent_id = $3 AND c.entity_id = $4)
            AND EXISTS (SELECT 1 FROM accounts h WHERE h.id = $1 AND h.entity_id = $4 AND h.is_header)`,
        [row.parentId, actor, row.accountId, row.entityId, row.name, row.accountType, row.normalBalance]
      );
      if (u.rowCount !== 1) return false;
      await registrarAuditoria(client, {
        tenantId: row.tenantId,
        legalEntityId: row.entityId,
        userId: actor,
        action: 'update',
        entityType: 'account',
        entityId: row.accountId,
        oldValues: { code: row.code, parent_id: null, parent_code: null },
        newValues: { code: row.code, parent_id: row.parentId, parent_code: row.parentCode },
        reason: `MNE-001-673 (#778): a seed older than MNE-001-482 left ${row.code} at the root; it hangs from ${row.parentCode}`,
      });
      return true;
    });
    if (moved) out.rehung += 1;
    else out.failures.push(`${row.entityName}: account ${row.code} changed since the census; left alone.`);
  }
  return out;
}
