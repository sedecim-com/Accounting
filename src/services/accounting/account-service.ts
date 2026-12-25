import { dayOrToday } from '../policy/today.js';
import { v4 as uuidv4 } from 'uuid';
import type pg from 'pg';
import { breachOfEdge, breachMessage, coherenceCriterion } from './parent-child-coherence.js';
import { query, withTransaction } from '../../database/connection.js';
import { NotFoundError, ValidationError, ConflictError, ForbiddenError, textIn, type KeyedText } from '../../utils/errors.js';
import { hasPermission } from '../../auth/roles.js';
import type { TranslationKey } from '../../i18n/index.js';
import { logger } from '../../utils/logger.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { getPolicy } from '../policy/policy-service.js';
import type { PolicyContext } from '../policy/policy-service.js';
import { resolvePeriod } from './fiscal-calendar-service.js';
import { accountBalancesByPeriod, type CarryDifference } from '../reporting/report-service.js';
import {
  prepararValidacionAgrupador,
  validarCodigoAgrupador,
  exigirAgrupadorValido,
} from './sat-agrupadores.js';
import type {
  ContextoValidacionAgrupador,
  ResultadoValidacionAgrupador,
} from './sat-agrupadores.js';
import {
  CASH_FLOW_ACTIVITIES, IVA_CREDIT_DESTINATIONS, INCOME_STATEMENT_CATEGORIES, type Account, type CashFlowActivity,
  type IncomeStatementCategory, type IvaCreditDestination,
} from '../../types/index.js';
import { CASH_FLOW_INTEREST, type CashFlowInterest } from '../../types/index.js';

// ============================================================
// CHART OF ACCOUNTS — domain service
//
// Extracted from the Express handlers so there is ONE implementation
// of each capability, callable from the REST API, from the CLI and
// from the agent's tools. Duplicating this logic per surface is how
// the three of them start disagreeing about what an account is.
//
// The functions here own the rules the database can only express as
// raw constraint failures:
//   - UNIQUE(code, entity_id) becomes a named conflict, not a 23505.
//   - CHECK (is_header = false OR allow_manual_entries = false) is
//     satisfied by construction: a header account defaults to
//     rejecting manual entries instead of dying on insert.
//   - Deactivation is not deletion. The historical rule (refuse when
//     any line exists) is preserved for the REST surface, while a
//     caller that can justify itself may override it.
// ============================================================

// Los tres vocabularios de `accounts` viven en src/database/enums.ts, que es
// donde la prueba de contrato los coteja contra el CHECK real de Postgres. Aquí
// sólo se reexportan: una segunda copia escrita a mano es justo lo que dejó al
// enum de `fs_category` con once valores cuando la 078 subió el CHECK a doce.
export { ACCOUNT_TYPES, NORMAL_BALANCES, ACCOUNT_FS_CATEGORIES } from '../../database/enums.js';
import { ACCOUNT_TYPES, NORMAL_BALANCES, ACCOUNT_FS_CATEGORIES } from '../../database/enums.js';
export type AccountType = (typeof ACCOUNT_TYPES)[number];
export type NormalBalance = (typeof NORMAL_BALANCES)[number];
export type FsCategory = (typeof ACCOUNT_FS_CATEGORIES)[number];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AccountFilters {
  accountType?: string;
  isActive?: boolean;
  parentId?: string;
  /** Matches code or name, case-insensitively. */
  search?: string;
  limit?: number;
  offset?: number;
}

export interface AccountListPage {
  rows: Account[];
  /** Total matching rows, before limit/offset — so truncation is never silent. */
  total: number;
}

/** Rows carry children_count so a caller can render the hierarchy without a second pass. */
export async function listAccounts(
  entityId: string,
  filters: AccountFilters = {}
): Promise<AccountListPage> {
  const where: string[] = ['entity_id = $1'];
  const params: unknown[] = [entityId];
  let i = 2;

  if (filters.accountType) {
    where.push(`account_type = $${i++}`);
    params.push(filters.accountType);
  }
  if (filters.isActive !== undefined) {
    where.push(`is_active = $${i++}`);
    params.push(filters.isActive);
  }
  if (filters.parentId) {
    where.push(`parent_id = $${i++}`);
    params.push(filters.parentId);
  }
  if (filters.search) {
    where.push(`(code ILIKE $${i} OR name ILIKE $${i})`);
    params.push(`%${filters.search}%`);
    i++;
  }
  const whereClause = `WHERE ${where.join(' AND ')}`;

  const counted = await query<{ count: string }>(
    `SELECT COUNT(*) AS count FROM accounts ${whereClause}`,
    params
  );
  const total = parseInt(counted.rows[0].count, 10);

  const limit = filters.limit ?? total;
  const offset = filters.offset ?? 0;
  const rows = await query<Account>(
    `SELECT a.*,
            (SELECT COUNT(*) FROM accounts c WHERE c.parent_id = a.id) AS children_count
     FROM accounts a ${whereClause}
     ORDER BY a.code ASC
     LIMIT $${i++} OFFSET $${i}`,
    [...params, limit, offset]
  );

  return { rows: rows.rows, total };
}

export interface GetAccountOptions {
  includeBalance?: boolean;
  includeHierarchy?: boolean;
}

/**
 * Una cuenta por su id, DENTRO de una entidad (TEN-10, #188).
 *
 * `entityId` va primero y es obligatorio, como en `resolveAccount`. No es
 * estética: añadirlo al final y opcional habría dejado a cada llamador con el
 * agujero abierto en silencio. Así el compilador los nombra uno a uno.
 *
 * El filtro entra en el SQL, así que cero filas significa a la vez «no existe»
 * y «no es tuya»: quien llama devuelve 404 sin ramificar, y no hay oráculo que
 * diga si ese UUID vive en la sociedad hermana.
 */
export async function getAccountById(
  entityId: string,
  id: string,
  opts: GetAccountOptions = {}
): Promise<Record<string, unknown> | null> {
  const select = opts.includeHierarchy
    ? 'SELECT a.*, p.code AS parent_code, p.name AS parent_name'
    : 'SELECT a.*';
  const join = opts.includeHierarchy ? ' LEFT JOIN accounts p ON p.id = a.parent_id' : '';

  const result = await query<Account>(
    `${select} FROM accounts a${join} WHERE a.id = $1 AND a.entity_id = $2`,
    [id, entityId]
  );
  if (result.rows.length === 0) return null;
  const account = result.rows[0] as unknown as Record<string, unknown>;

  if (opts.includeBalance) {
    // Lifetime activity, NOT SUM(ending_balance): carried-forward periods embed
    // the prior ending in their beginning, so summing endings double-counts.
    // Activity totals are carryforward-invariant.
    const balance = await query<{ balance: string }>(
      `SELECT COALESCE(SUM(debit_total - credit_total), 0) AS balance
       FROM account_balances WHERE account_id = $1 AND entity_id = $2`,
      [id, entityId]
    );
    account.current_balance = balance.rows[0].balance;
  }
  return account;
}

/**
 * Resolves a human-supplied reference — a UUID or an account code — inside one
 * entity. Codes are what people actually type; ids are what the tables hold.
 */
export async function resolveAccount(entityId: string, ref: string): Promise<Account> {
  const trimmed = ref.trim();
  const result = UUID_RE.test(trimmed)
    ? await query<Account>(`SELECT * FROM accounts WHERE id = $1 AND entity_id = $2`, [trimmed, entityId])
    : await query<Account>(`SELECT * FROM accounts WHERE code = $1 AND entity_id = $2`, [trimmed, entityId]);

  if (result.rows.length === 0) {
    throw new NotFoundError('Account', trimmed);
  }
  return result.rows[0];
}

export interface CreateAccountInput {
  code: string;
  name: string;
  account_type: AccountType;
  normal_balance: NormalBalance;
  entity_id: string;
  created_by: string;
  account_subtype?: string | null;
  fs_category?: string | null;
  parent_id?: string | null;
  currency_code?: string | null;
  allow_manual_entries?: boolean;
  is_header?: boolean;
  description?: string | null;
  tags?: string[];
  /** G3: por qué nace esta cuenta. Va a `audit_log.reason` si el llamador lo trae. */
  reason?: string | null;
}

// ============================================================
// G3 · EL CATÁLOGO DEJA RASTRO
//
// Una cuenta es el DESTINO del dinero. Crearla, renombrarla, archivarla o
// cambiarle las banderas de gobierno decide a dónde puede postear el sistema
// y a dónde ya no, y hasta hoy ninguno de esos cuatro actos escribía una fila
// en `audit_log`: quedaba `updated_by` —el ÚLTIMO que tocó, que se pisa con
// cada cambio— y nada más. `updated_by` no es un rastro; es una foto.
//
// Tres decisiones de forma, y ninguna es de estilo:
//
//  1. Cada escritor pasa a `withTransaction`. Con `query()` el hecho y su
//     rastro se confirmaban en transacciones distintas (dos conexiones del
//     pool), así que un fallo entre ambos dejaba uno sin el otro. Es la misma
//     razón que `registrarAuditoria` documenta al recibir el cliente.
//  2. Las columnas del rastro se ENUMERAN. Un `{...row}` publicaría en la
//     bitácora —que es de sólo agregar— cualquier columna que una migración
//     futura añada, sin que nadie lo decidiera.
//  3. El inquilino se resuelve con `tenantDe` desde la ENTIDAD de la cuenta,
//     no desde el contexto RLS a secas: los tres escritores que reciben sólo
//     un id de cuenta (update, archive, gobierno) tienen que leer la fila de
//     todas formas para poder decir de qué valor vino.
// ============================================================

/** Lo que un lector del rastro necesita de una cuenta, y nada más. */
const ACCOUNT_AUDIT_FIELDS = [
  'code', 'name', 'account_type', 'account_subtype', 'fs_category',
  'parent_id', 'currency_code', 'normal_balance', 'allow_manual_entries',
  'is_header', 'is_control_account', 'require_subsidiary', 'is_active',
  'description',
] as const;

function cuentaParaRastro(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of ACCOUNT_AUDIT_FIELDS) out[f] = row[f] ?? null;
  return out;
}

export async function createAccount(input: CreateAccountInput): Promise<Account> {
  const existing = await query<{ id: string }>(
    'SELECT id FROM accounts WHERE code = $1 AND entity_id = $2',
    [input.code, input.entity_id]
  );
  if (existing.rows.length > 0) {
    throw new ConflictError(`Account with code "${input.code}" already exists`);
  }

  // A header account is a grouping node, and the table's CHECK forbids it from
  // accepting manual entries. Defaulting it to false here turns what would be a
  // raw constraint violation into the behaviour the caller obviously meant.
  const isHeader = input.is_header ?? false;
  const allowManual = input.allow_manual_entries ?? !isHeader;
  if (isHeader && allowManual) {
    throw new ValidationError(
      'A header account cannot accept manual entries: pass allow_manual_entries=false, or make it a postable account.'
    );
  }

  return withTransaction(async (client) => {
    // LA COHERENCIA CON EL PADRE SE PREGUNTA AQUÍ, DENTRO DEL CANDADO (X1c).
    //
    // El SELECT de código duplicado de arriba corre FUERA de la transacción; la
    // categoría del padre se lee aquí para que nadie pueda cambiarla entre la
    // comprobación y el INSERT. Si no hay padre, o si alguno de los dos lados
    // no tiene categoría —la importación del SAT no escribe la columna en
    // ninguno—, no hay nada que juzgar y no se juzga.
    if (input.parent_id && input.fs_category) {
      const parentRow = await client.query<{ code: string; fs_category: string | null }>(
        'SELECT code, fs_category FROM accounts WHERE id = $1 AND entity_id = $2',
        [input.parent_id, input.entity_id]
      );
      const parent = parentRow.rows[0];
      if (parent) {
        const breach = breachOfEdge({ code: input.code, fs_category: input.fs_category }, parent);
        if (breach) {
          const criterion = await coherenceCriterion(
            await tenantDe(client, input.entity_id),
            input.entity_id
          );
          if (criterion.blocks) throw new ValidationError(breachMessage(breach));
        }
      }
    }

    const result = await client.query<Account>(
      `INSERT INTO accounts (
        id, code, name, account_type, account_subtype, fs_category,
        parent_id, entity_id, currency_code, normal_balance,
        allow_manual_entries, is_header, description, tags, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
      RETURNING *`,
      [
        uuidv4(), input.code, input.name, input.account_type,
        input.account_subtype || null, input.fs_category || null,
        input.parent_id || null, input.entity_id, input.currency_code || null,
        input.normal_balance, allowManual, isHeader,
        input.description || null, input.tags ? JSON.stringify(input.tags) : '{}',
        input.created_by,
      ]
    );
    const cuenta = result.rows[0];
    await registrarAuditoria(client, {
      tenantId: await tenantDe(client, input.entity_id),
      legalEntityId: input.entity_id,
      userId: input.created_by,
      action: 'create',
      entityType: 'account',
      entityId: cuenta.id,
      oldValues: null,
      newValues: cuentaParaRastro(cuenta as unknown as Record<string, unknown>),
      reason: input.reason ?? null,
    });
    return cuenta;
  });
}

/** The only columns a caller may change. Structure (code, type, parent) is immutable here. */
export const UPDATABLE_FIELDS = [
  'name', 'description', 'is_active', 'tags', 'fs_category', 'account_subtype',
] as const;
export type UpdatableField = (typeof UPDATABLE_FIELDS)[number];

export type AccountPatch = Partial<Record<UpdatableField, unknown>>;

/**
 * Edita los campos editables de una cuenta, DENTRO de una entidad (TEN-10).
 *
 * `entityId` obligatorio y primero, por lo mismo que en `getAccountById`. Y el
 * filtro entra en el `SELECT … FOR UPDATE` y también en el `UPDATE`: acotar
 * sólo la lectura dejaría la ventana entre comprobar y escribir, que es el
 * defecto que la serie TEN ya cerró en el lote de XML.
 */
export async function updateAccount(
  entityId: string,
  id: string,
  patch: AccountPatch,
  userId: string,
  reason?: string | null
): Promise<Account> {
  const cambiados = UPDATABLE_FIELDS.filter((f) => patch[f] !== undefined);
  if (cambiados.length === 0) {
    throw new ValidationError(
      `No updatable field given. One of: ${UPDATABLE_FIELDS.join(', ')}.`
    );
  }

  return withTransaction(async (client) => {
    // FOR UPDATE: la fila anterior es el `old_values` del rastro y a la vez
    // el candado que impide que dos ediciones simultáneas dejen el estado de
    // una y el antes de la otra.
    const antes = await client.query<Account>(
      'SELECT * FROM accounts WHERE id = $1 AND entity_id = $2 FOR UPDATE',
      [id, entityId]
    );
    if (antes.rows.length === 0) throw new NotFoundError('Account', id);
    const previa = antes.rows[0] as unknown as Record<string, unknown>;

    // EDITAR LA CATEGORÍA TIENE DOS LADOS, Y EL DE ABAJO NO LO MIRABA NADIE.
    //
    // `UPDATABLE_FIELDS` deja mover `fs_category` pero no `parent_id` ni
    // `account_type` —«Structure is immutable here»—, así que ésta es la única
    // edición que puede romper la coherencia. Y la rompe en dos direcciones:
    // hacia arriba, contra el padre de esta cuenta; hacia abajo, contra sus
    // hijas, que hoy ninguna consulta mira y que pueden ser seis de una vez.
    if (patch.fs_category !== undefined && patch.fs_category !== null) {
      const edited = { code: String(previa.code), fs_category: String(patch.fs_category) };
      const relatives = await client.query<{ code: string; fs_category: string | null; side: string }>(
        `SELECT code, fs_category, 'parent' AS side FROM accounts WHERE id = $1 AND entity_id = $3
          UNION ALL
         SELECT code, fs_category, 'child' AS side FROM accounts WHERE parent_id = $2 AND entity_id = $3`,
        [previa.parent_id ?? null, id, entityId]
      );
      const breaches = relatives.rows
        .map((r) => (r.side === 'parent' ? breachOfEdge(edited, r) : breachOfEdge(r, edited)))
        .filter((b): b is NonNullable<typeof b> => b !== null);
      if (breaches.length > 0) {
        const criterion = await coherenceCriterion(await tenantDe(client, entityId), entityId);
        if (criterion.blocks) throw new ValidationError(breachMessage(breaches[0]));
      }
    }

    const sets: string[] = [];
    const params: unknown[] = [];
    let i = 1;
    for (const field of cambiados) {
      sets.push(`${field} = $${i++}`);
      params.push(field === 'tags' ? JSON.stringify(patch[field]) : patch[field]);
    }
    sets.push('updated_at = NOW()');
    sets.push(`updated_by = $${i++}`);
    params.push(userId, id, entityId);

    const result = await client.query<Account>(
      `UPDATE accounts SET ${sets.join(', ')} WHERE id = $${i} AND entity_id = $${i + 1} RETURNING *`,
      params
    );
    const despues = result.rows[0] as unknown as Record<string, unknown>;

    // Sólo los campos TOCADOS, con su antes y su después. El documento
    // completo convertiría cada renombre en una copia entera de la cuenta y
    // haría ilegible la pregunta que el rastro contesta: qué cambió.
    await registrarAuditoria(client, {
      tenantId: await tenantDe(client, previa.entity_id as string),
      legalEntityId: previa.entity_id as string,
      userId,
      action: 'update',
      entityType: 'account',
      entityId: id,
      oldValues: Object.fromEntries(cambiados.map((f) => [f, previa[f] ?? null])),
      newValues: Object.fromEntries(cambiados.map((f) => [f, despues[f] ?? null])),
      reason: reason ?? null,
    });

    return result.rows[0];
  });
}

export interface DeactivateOptions {
  /**
   * When false (the default, and what the REST surface passes), an account
   * that has ever been posted to cannot be deactivated. That is strictly the
   * rule for a DELETE; a caller that understands the difference — and can
   * record a reason — may deactivate an account with history, which is the
   * normal way to retire a line of the chart at year end.
   */
  allowWithHistory?: boolean;
  /**
   * F01: la regla del ARCHIVADO (`account archive`) — la cuenta puede tener
   * historia, pero no saldo vivo: archivar una cuenta con saldo esconde
   * dinero del catálogo activo. `--force` con razón lo salta a sabiendas.
   * Actividad de por vida (Σ cargos − Σ abonos), invariante al arrastre.
   *
   * T13 · POR QUÉ ESTE GUARDIÁN SE QUEDA COMO ESTÁ, dicho aquí porque la
   * pregunta vuelve. Una cuenta de resultados barrida por el cierre cumple
   * SIEMPRE el saldo de por vida cero, así que `account archive 4100` pasa
   * sin `--force`, y durante un tiempo eso reescribió el estado de resultados
   * de un ejercicio ya firmado. La tentación era endurecer aquí —prohibir
   * archivar una cuenta con movimiento—, y habría sido el remedio equivocado:
   * retirar una línea del catálogo al cierre del ejercicio es el acto normal
   * que `allowWithHistory` existe para permitir, y el que lo hacía peligroso
   * no era este guardián sino los INFORMES, que leían `is_active` para decidir
   * qué dinero enseñar. Corregido eso (ver reporting/criterio-archivadas.ts),
   * archivar no puede mover ninguna cifra de ningún informe emitido: lo único
   * que cambia es si un renglón en cero sigue apareciendo en la balanza, y eso
   * lo decide el panel. Un archivado inerte no necesita un candado más duro.
   */
  enforceZeroBalance?: boolean;
  /** Corre las verificaciones y NO escribe: el informe de `--dry-run`. */
  dryRun?: boolean;
  /**
   * G3: por qué se archiva. `--force` sobre una cuenta con saldo vivo YA
   * exige razón en el CLI (§3.5); esto es lo que hace que esa razón llegue a
   * algún sitio en vez de morir en la terminal.
   */
  reason?: string | null;
}

/**
 * Baja lógica de una cuenta, DENTRO de una entidad (TEN-10).
 *
 * LA FRONTERA VA LA PRIMERA, antes que los conteos, y no sólo dentro de la
 * transacción. Con `dryRun` esta función devuelve historia y saldo SIN entrar
 * nunca en ella: comprobar el alcance más abajo dejaba que un ensayo sobre la
 * cuenta de la sociedad hermana contestara cuántos asientos tiene y cuánto
 * suma. El `FOR UPDATE` y el `UPDATE` se acotan TAMBIÉN, porque esta lectura
 * previa no cierra la ventana entre comprobar y escribir — sólo evita la fuga
 * del ensayo.
 */
export async function deactivateAccount(
  entityId: string,
  id: string,
  userId: string,
  opts: DeactivateOptions = {}
): Promise<{ hadHistory: boolean; balance: string }> {
  const suya = await query<{ uno: number }>(
    'SELECT 1 AS uno FROM accounts WHERE id = $1 AND entity_id = $2',
    [id, entityId]
  );
  if (suya.rows.length === 0) throw new NotFoundError('Account', id);

  const lines = await query<{ count: string }>(
    'SELECT COUNT(*) AS count FROM journal_entry_lines WHERE account_id = $1',
    [id]
  );
  const hadHistory = parseInt(lines.rows[0].count, 10) > 0;

  if (hadHistory && !opts.allowWithHistory) {
    throw new ValidationError('Cannot delete account with existing transactions');
  }

  const saldo = await query<{ balance: string }>(
    `SELECT COALESCE(SUM(debit_total - credit_total), 0)::text AS balance
       FROM account_balances WHERE account_id = $1`,
    [id]
  );
  const balance = saldo.rows[0].balance;
  if (opts.enforceZeroBalance && Number(balance) !== 0) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.account_archive_with_balance', params: { balance } }
    );
  }

  if (opts.dryRun) return { hadHistory, balance };

  await withTransaction(async (client) => {
    const antes = await client.query<{ entity_id: string; code: string; is_active: boolean }>(
      'SELECT entity_id, code, is_active FROM accounts WHERE id = $1 AND entity_id = $2 FOR UPDATE',
      [id, entityId]
    );
    if (antes.rows.length === 0) throw new NotFoundError('Account', id);
    const previa = antes.rows[0];

    await client.query(
      `UPDATE accounts SET is_active = false, updated_at = NOW(), updated_by = $1
        WHERE id = $2 AND entity_id = $3`,
      [userId, id, entityId]
    );

    // Archivar es 'update', no 'delete': la cuenta sigue ahí y su historia
    // también. El vocabulario de `audit_log.action` lo fija un CHECK (001) y
    // llamarle 'delete' a lo que no borra haría mentir a todo lector que
    // filtre por acción.
    //
    // El saldo y la historia entran en `new_values` porque son las DOS
    // condiciones que el archivado evalúa: quien lea el rastro tiene que
    // poder ver si se archivó una cuenta con movimientos, o con saldo vivo
    // por la vía de `--force`, sin recalcular nada seis meses después.
    await registrarAuditoria(client, {
      tenantId: await tenantDe(client, previa.entity_id),
      legalEntityId: previa.entity_id,
      userId,
      action: 'update',
      entityType: 'account',
      entityId: id,
      oldValues: { code: previa.code, is_active: previa.is_active },
      newValues: {
        code: previa.code,
        is_active: false,
        had_history: hadHistory,
        balance_at_archive: balance,
        forced_with_balance: opts.enforceZeroBalance !== true && Number(balance) !== 0,
      },
      reason: opts.reason ?? null,
    });
  });

  return { hadHistory, balance };
}

export async function reactivateAccount(
  entityId: string,
  id: string,
  userId: string,
  reason?: string | null
): Promise<Account> {
  return updateAccount(entityId, id, { is_active: true }, userId, reason);
}

// ============================================================
// F01 · BANDERAS DE GOBIERNO — un escritor propio, no un PATCH más
//
// allow_manual_entries, is_header, is_control_account,
// require_subsidiary y currency_code existen desde la 001 y nadie las
// escribía: el PATCH del REST las excluye de UPDATABLE_FIELDS a
// propósito (son gobierno del catálogo, no edición de texto) y esa
// exclusión es contrato. El escritor vive aparte, con la resolución
// por construcción del CHECK `is_header = false OR
// allow_manual_entries = false` que createAccount ya practica.
// ============================================================

export interface GovernanceFlags {
  allow_manual_entries?: boolean;
  is_header?: boolean;
  is_control_account?: boolean;
  require_subsidiary?: boolean;
  /** null limpia la restricción de moneda. */
  currency_code?: string | null;
  /**
   * MNE-001-866 · NIF B-15: true, a monetary item in `currency_code`, revalued
   * at the close; false, declared non-monetary; null, nobody said.
   */
  fx_monetary?: boolean | null;
  /**
   * MNE-001-873: the cash-flow section of the account's movement; null clears
   * it, back to the rule by type and category.
   */
  cash_flow_activity?: CashFlowActivity | null;
  /**
   * MNE-001-870: `financing` presents the account in the financing result of
   * the income statement; null clears it, back to its fs_category.
   */
  income_statement_category?: IncomeStatementCategory | null;
  /**
   * Decision review #1516: which acts the expense on this account serves (LIVA
   * art. 5o. fr. V inc. a, b, c); null clears it, read as mixed.
   */
  iva_credit_destination?: IvaCreditDestination | null;
  /**
   * MNE-001-1172: interest `received` (an income account) or `paid` (an
   * expense account); null clears it, back to net income.
   */
  cash_flow_interest?: CashFlowInterest | null;
}

/**
 * MNE-001-1172: the one account type each interest mark goes on. Received
 * interest is income and paid interest is expense; the other way round the
 * statement would present it with the wrong sign in its section.
 */
const INTEREST_TYPE: Readonly<Record<CashFlowInterest, ReadonlySet<string>>> = {
  received: new Set(['revenue']),
  paid: new Set(['expense']),
};

/**
 * Decision review #1516: the account types a bill line posts to (an expense,
 * or an asset such as inventory or a prepaid), the only ones whose VAT paid
 * the workpaper credits.
 */
const IVA_DESTINATION_TYPES: ReadonlySet<string> = new Set(['expense', 'asset']);

/**
 * Decision review #1516 · ADR-0006 amendment of 15 Dec 2026: where the norm
 * leaves the answer to the entity, its administrator gives it: an active user
 * of its tenant whose permissions carry settings:manage (or the owner's
 * wildcard, which grants verbs) and whose accessible entities name it. Also
 * the gate of a bill line's own destination (bill-service.ts, migration 387);
 * `code` names the account or the line in the refusal.
 */
export async function assertEntityAdministrator(
  client: pg.PoolClient,
  userId: string,
  entityId: string,
  code: string,
  /** The refusal, by key: it names what only the administrator answers (`{code}` in it). */
  refusal: TranslationKey = 'error.FORBIDDEN.account_iva_credit_destination_not_admin'
): Promise<void> {
  const { rows } = await client.query<{ permissions: unknown; entities: unknown }>(
    `SELECT permissions, accessible_entities AS entities FROM users
      WHERE id = $1 AND is_active = true AND tenant_id = (SELECT tenant_id FROM legal_entities WHERE id = $2)`,
    [userId, entityId]
  );
  const granted = Array.isArray(rows[0]?.permissions) ? (rows[0].permissions as string[]) : [];
  const entities = Array.isArray(rows[0]?.entities) ? (rows[0].entities as string[]) : [];
  if (!hasPermission(granted, 'settings:manage') || !entities.includes(entityId)) {
    throw new ForbiddenError({ key: refusal, params: { code } });
  }
}

/**
 * MNE-001-873: the account types that can state a cash-flow activity. Income
 * and expense compose net income, the first line of the indirect method; a
 * contra-asset is a valuation that moves no cash; equity is financing already.
 */
const ACTIVITY_TYPES: ReadonlySet<string> = new Set(['asset', 'liability', 'contra_liability']);

/** MNE-001-870: the account types the income statement reads. */
const INCOME_STATEMENT_TYPES: ReadonlySet<string> = new Set(['revenue', 'expense']);

/** The account types a monetary item can be: the balance sheet's, assets and liabilities with their contras. */
const MONETARY_TYPES: ReadonlySet<string> = new Set(['asset', 'liability', 'contra_asset', 'contra_liability']);

export async function setAccountGovernance(
  id: string,
  flags: GovernanceFlags,
  userId: string,
  reason?: string | null
): Promise<Account> {
  const keys = Object.keys(flags) as (keyof GovernanceFlags)[];
  if (keys.length === 0) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.account_governance_no_flag' });
  }
  if (flags.currency_code != null && !/^[A-Z]{3}$/.test(flags.currency_code)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.account_currency_unreadable',
      params: { currency: flags.currency_code },
    });
  }
  if (flags.cash_flow_activity != null && !(CASH_FLOW_ACTIVITIES as readonly string[]).includes(flags.cash_flow_activity)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.account_cash_flow_activity_unknown',
      params: { value: String(flags.cash_flow_activity), known: CASH_FLOW_ACTIVITIES.join(', ') },
    });
  }
  const category = flags.income_statement_category;
  if (category != null && !(INCOME_STATEMENT_CATEGORIES as readonly string[]).includes(category)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.account_income_statement_category_unknown',
      params: { value: String(category), known: INCOME_STATEMENT_CATEGORIES.join(', ') },
    });
  }
  const destination = flags.iva_credit_destination;
  if (destination != null && !(IVA_CREDIT_DESTINATIONS as readonly string[]).includes(destination)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.account_iva_credit_destination_unknown',
      params: { value: String(destination), known: IVA_CREDIT_DESTINATIONS.join(', ') },
    });
  }
  const interest = flags.cash_flow_interest;
  if (interest != null && !(CASH_FLOW_INTEREST as readonly string[]).includes(interest)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.account_cash_flow_interest_unknown',
      params: { value: String(interest), known: CASH_FLOW_INTEREST.join(', ') },
    });
  }

  return withTransaction(async (client) => {
    const actual = await client.query<Account>(
      'SELECT * FROM accounts WHERE id = $1 FOR UPDATE',
      [id]
    );
    if (actual.rows.length === 0) throw new NotFoundError('Account', id);
    const cuenta = actual.rows[0];

    // El CHECK de la 001 en una frase, ANTES del UPDATE: un nodo agrupador no
    // acepta pólizas manuales. Se valida sobre el estado RESULTANTE.
    const seraHeader = flags.is_header ?? cuenta.is_header;
    const aceptaraManual = flags.allow_manual_entries ?? cuenta.allow_manual_entries;
    if (seraHeader && aceptaraManual) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.account_header_takes_no_entries' });
    }

    // MNE-001-866: a monetary mark is checked on the RESULTING state too: its
    // currency, a foreign one, and an account of the balance sheet. The CHECK
    // of 369 holds the first in the database as well.
    if ((flags.fx_monetary ?? cuenta.fx_monetary) === true) {
      const currency = flags.currency_code !== undefined ? flags.currency_code : cuenta.currency_code;
      if (currency == null) {
        throw new ValidationError({ key: 'error.VALIDATION_ERROR.account_monetary_needs_currency', params: { code: cuenta.code } });
      }
      const functional = await client.query<{ functional_currency: string }>(
        'SELECT functional_currency FROM legal_entities WHERE id = $1',
        [cuenta.entity_id]
      );
      if (currency.trim() === functional.rows[0]?.functional_currency) {
        throw new ValidationError({
          key: 'error.VALIDATION_ERROR.account_monetary_in_functional_currency',
          params: { code: cuenta.code, currency: currency.trim() },
        });
      }
      if (!MONETARY_TYPES.has(cuenta.account_type)) {
        throw new ValidationError({
          key: 'error.VALIDATION_ERROR.account_monetary_not_balance_sheet',
          params: { code: cuenta.code, type: cuenta.account_type },
        });
      }
    }

    if (flags.cash_flow_activity != null && !ACTIVITY_TYPES.has(cuenta.account_type)) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.account_cash_flow_activity_not_balance_sheet',
        params: { code: cuenta.code, type: cuenta.account_type },
      });
    }

    // MNE-001-870: only an account of the income statement has a place in its levels.
    if (category != null && !INCOME_STATEMENT_TYPES.has(cuenta.account_type)) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.account_income_statement_category_not_income',
        params: { code: cuenta.code, type: cuenta.account_type },
      });
    }

    if (destination !== undefined) {
      await assertEntityAdministrator(client, userId, cuenta.entity_id, cuenta.code);
      if (destination !== null && !IVA_DESTINATION_TYPES.has(cuenta.account_type)) {
        throw new ValidationError({
          key: 'error.VALIDATION_ERROR.account_iva_credit_destination_not_expense',
          params: { code: cuenta.code, type: cuenta.account_type },
        });
      }
    }

    if (interest != null && !INTEREST_TYPE[interest].has(cuenta.account_type)) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.account_cash_flow_interest_wrong_type',
        params: { code: cuenta.code, type: cuenta.account_type },
      });
    }

    const sets: string[] = [];
    const params: unknown[] = [];
    let i = 1;
    for (const k of keys) {
      sets.push(`${k} = $${i++}`);
      params.push(flags[k] ?? null);
    }
    sets.push('updated_at = NOW()', `updated_by = $${i++}`);
    params.push(userId, id);

    const result = await client.query<Account>(
      `UPDATE accounts SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`,
      params
    );

    // Las banderas de gobierno son la puerta del posteo: `allow_manual_entries`
    // decide si un humano puede escribir en esta cuenta, y `is_control_account`
    // si el mayor la considera control de un subdiario. Cambiarlas sin dejar
    // quién es exactamente lo que hace irrebatible un asiento discutido.
    const previa = cuenta as unknown as Record<string, unknown>;
    const despues = result.rows[0] as unknown as Record<string, unknown>;
    await registrarAuditoria(client, {
      tenantId: await tenantDe(client, cuenta.entity_id),
      legalEntityId: cuenta.entity_id,
      userId,
      action: 'update',
      entityType: 'account',
      entityId: id,
      oldValues: Object.fromEntries(keys.map((k) => [k, previa[k] ?? null])),
      newValues: Object.fromEntries(keys.map((k) => [k, despues[k] ?? null])),
      reason: reason ?? null,
    });

    return result.rows[0];
  });
}

// ============================================================
// F01 · SALDO POR PERIODO — la descomposición que ninguna ruta exponía
//
// account_balances lleva las cuatro columnas por (cuenta, periodo)
// desde la 001 y la única lectura era el SUM de por vida. Este es el
// servicio ÚNICO de descomposición: lo comparten `account balance
// show` y `ledger balance show` (el catálogo tiene las dos puertas y
// no las reconcilia; dos servicios serían la deriva asegurada).
//
// MNE-001-1302 (#1782): the beginning comes from the ledger, not from the
// carry the hard close writes, which read 0.00 until that close. The status
// of each period tells the reader which figures can still change.
// ============================================================

export interface SaldoPorPeriodo {
  period_number: number;
  period_name: string;
  start_date: string;
  end_date: string;
  period_status: string;
  beginning_balance: string;
  debit_total: string;
  credit_total: string;
  ending_balance: string;
  /** Only when the hard close carried another figure than the ledger's. */
  carry_differs?: CarryDifference;
}

export async function getAccountBalanceByPeriod(
  entityId: string,
  accountId: string,
  filtros: { period?: string; asOf?: string } = {}
): Promise<SaldoPorPeriodo[]> {
  if (filtros.asOf !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(filtros.asOf)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.account_as_of_unreadable',
      params: { date: filtros.asOf },
    });
  }
  // Por id, no por texto: `resolvePeriod` acepta uuid, «2026-08» o parte
  // inequívoca del nombre, y se niega en vez de contestar sobre la nada.
  const periodId = filtros.period ? (await resolvePeriod(entityId, filtros.period)).id : undefined;
  const balances = await accountBalancesByPeriod(entityId, accountId, { periodId, asOf: filtros.asOf });
  return balances.map((b) => ({
    period_number: b.period_number,
    period_name: b.period_name,
    start_date: b.start_date,
    end_date: b.end_date,
    period_status: b.period_status,
    beginning_balance: b.beginning.toFixed(4),
    debit_total: b.debits.toFixed(4),
    credit_total: b.credits.toFixed(4),
    ending_balance: b.beginning.plus(b.debits).minus(b.credits).toFixed(4),
    ...(b.carry_differs ? { carry_differs: b.carry_differs } : {}),
  }));
}

// ============================================================
// F01 · MAPEOS ESTATUTARIOS — las columnas que nadie escribía
//
// us_gaap_code, mx_nif_code e ifrs_code viven en accounts desde la
// 001, tipadas y siempre nulas: ninguna ruta las escribía. Son la
// tarea de alta más pesada de un despacho. Esquemas sin columna
// (fs-line, cash-flow, consolidation) se RECHAZAN con mensaje, no se
// ignoran: fingir que se guardó un mapeo es peor que decir que aún no
// se puede.
//
// F07a · EL AGRUPADOR CAMBIA DE CASILLA. Hasta la 063, 'sat-agrupador'
// escribía en mx_nif_code. Era el sitio equivocado y se notaba en el
// nombre: mx_nif_code nació hermana de us_gaap_code e ifrs_code, o sea
// una familia de códigos de NORMA CONTABLE — cómo se PRESENTA una
// cuenta bajo NIF, US-GAAP o IFRS. El agrupador del SAT es FISCAL: cómo
// la AGRUPA la autoridad para leer la contabilidad. Compartían casilla
// mientras nadie usara las dos; el día que una entidad mexicana
// necesitara su código NIF de presentación Y su agrupador del Anexo 24,
// uno pisaba al otro en silencio. Desde la 063 el agrupador tiene la
// suya, `accounts.codigo_agrupador_sat`, que es la que la 037 había
// creado para esto y llevaba dos años sin un solo lector.
// ============================================================

export const MAPPING_SCHEMES = {
  'sat-agrupador': 'codigo_agrupador_sat',
  'us-tax-line': 'us_gaap_code',
  'ifrs': 'ifrs_code',
} as const;
export type MappingScheme = keyof typeof MAPPING_SCHEMES;

const ESQUEMAS_SIN_COLUMNA = ['fs-line', 'cash-flow', 'consolidation'];

export function resolverEsquema(scheme: string): (typeof MAPPING_SCHEMES)[MappingScheme] {
  if (scheme in MAPPING_SCHEMES) return MAPPING_SCHEMES[scheme as MappingScheme];
  const params = { scheme, supported: Object.keys(MAPPING_SCHEMES).join(', ') };
  if (ESQUEMAS_SIN_COLUMNA.includes(scheme)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.account_scheme_without_column', params });
  }
  throw new ValidationError({ key: 'error.VALIDATION_ERROR.account_scheme_unknown', params });
}

export interface OpcionesDeMapeo {
  /**
   * Fecha contra la que se comprueba la vigencia del catálogo del SAT. El
   * agrupador válido depende del EJERCICIO, así que la fecha es un dato del
   * mapeo, no del reloj: por omisión hoy, pero quien mapea un ejercicio
   * anterior debe poder decirlo.
   */
  fecha?: string;
  /** Veredicto ya resuelto por el llamador (import en lote): evita releer la política por fila. */
  validacion?: ContextoValidacionAgrupador;
  /** Recibe el aviso cuando el código se acepta con reparos, en vez de perderlo. */
  onAviso?: (r: ResultadoValidacionAgrupador) => void;
}

/**
 * Resuelve el contexto de políticas de una cuenta. `setAccountMapping` sólo
 * recibe el id de la cuenta, y la política vive por inquilino/entidad: hay que
 * subir por la cuenta hasta su entidad. Se hace en UNA consulta.
 */
async function contextoDePoliticaDeCuenta(id: string): Promise<PolicyContext | null> {
  const r = await query<{ entity_id: string; tenant_id: string }>(
    `SELECT a.entity_id, le.tenant_id
       FROM accounts a JOIN legal_entities le ON le.id = a.entity_id
      WHERE a.id = $1`,
    [id]
  );
  const row = r.rows[0];
  return row ? { tenantId: row.tenant_id, entityId: row.entity_id } : null;
}

export async function setAccountMapping(
  id: string,
  scheme: string,
  value: string | null,
  userId: string,
  opts: OpcionesDeMapeo = {}
): Promise<Account> {
  const columna = resolverEsquema(scheme);

  // F07a · el agrupador se valida contra el catálogo oficial ANTES de
  // escribirse. Sólo el agrupador: us-tax-line e ifrs son otras taxonomías y
  // no tienen catálogo sembrado que las juzgue. Limpiar (value null) nunca se
  // valida — borrar un mapeo no puede estar «fuera de catálogo».
  if (scheme === 'sat-agrupador' && value !== null) {
    const ctxPol = await contextoDePoliticaDeCuenta(id);
    if (ctxPol === null) throw new NotFoundError('Account', id);
    // The day is resolved lazily: a caller that brings its batch context
    // (the bulk import) must not cost a policy read per row.
    const ctxVal =
      opts.validacion ??
      (await prepararValidacionAgrupador(ctxPol, await dayOrToday(ctxPol, opts.fecha)));
    // Revienta si la política dice rechazar; devuelve el veredicto si no.
    const veredicto = await exigirAgrupadorValido(ctxVal, value);
    // Un aviso que nadie recoge es un aviso perdido, así que va al log
    // SIEMPRE y además al llamador si lo pidió. Lo que no se hace es
    // guardarlo en una variable de módulo: este servicio atiende peticiones
    // concurrentes y dos mapeos a la vez se robarían el aviso el uno al otro.
    const said = [veredicto.aviso, veredicto.headingNotice].filter((text) => text !== undefined);
    for (const text of said) {
      logger.warn(textIn(text, 'en'), { cuenta: id, codigo: value, veredicto: veredicto.veredicto });
    }
    if (said.length > 0) opts.onAviso?.(veredicto);
  }

  return withTransaction(async (client) => {
    const held = await client.query<{ entity_id: string; before: string | null }>(
      `SELECT entity_id, ${columna} AS before FROM accounts WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (held.rows.length === 0) throw new NotFoundError('Account', id);
    const { entity_id: entityId, before } = held.rows[0];
    const result = await client.query<Account>(
      `UPDATE accounts SET ${columna} = $1, updated_at = NOW(), updated_by = $2
        WHERE id = $3 AND entity_id = $4 RETURNING *`,
      [value, userId, id, entityId]
    );
    const account = result.rows[0];
    // MNE-001-1342 (#1520): the code an account is grouped or presented under is part of the
    // chart the books are read with (CFF art. 28 fr. I inciso A), so a change leaves its trace
    // here, where the CSV load passes too. Storing the same code again changes nothing.
    if (before !== value) {
      await registrarAuditoria(client, {
        tenantId: await tenantDe(client, entityId),
        legalEntityId: entityId,
        userId,
        action: 'update',
        entityType: 'account',
        entityId: id,
        oldValues: { code: account.code, [columna]: before },
        newValues: { code: account.code, [columna]: value },
        reason: `account map: ${scheme}`,
      });
    }
    return account;
  });
}

export interface FilaMapeo {
  code: string;
  name: string;
  account_level: number;
  is_active: boolean;
  /** El agrupador FISCAL del Anexo 24. Desde la 063 vive aquí. */
  codigo_agrupador_sat: string | null;
  /** Presentación bajo NIF mexicanas. NO es el agrupador: ver MAPPING_SCHEMES. */
  mx_nif_code: string | null;
  us_gaap_code: string | null;
  ifrs_code: string | null;
}

export async function listAccountMappings(entityId: string): Promise<FilaMapeo[]> {
  const result = await query<FilaMapeo>(
    `SELECT code, name, account_level, is_active,
            codigo_agrupador_sat, mx_nif_code, us_gaap_code, ifrs_code
       FROM accounts WHERE entity_id = $1 AND is_active = true
      ORDER BY code`,
    [entityId]
  );
  return result.rows;
}

export interface ResultadoImportacionMapeo {
  code: string;
  resultado: 'aplicado' | 'sin_cuenta' | 'valor_vacio' | 'fuera_de_catalogo';
  detalle?: string;
  /**
   * Why a row was refused for its code, by key (MNE-001-1378): the command prints it in its reader's
   * language, on the first run and on a replay under the same idempotency key.
   */
  aviso?: KeyedText;
  /** The row was applied and its code is a heading with subaccounts (MNE-001-1280). */
  headingNotice?: KeyedText;
}

/**
 * Carga masiva de un esquema desde pares (código de cuenta, valor).
 *
 * F07a: el agrupador ya SÍ se valida contra el c_CodAgrup (`sat-agrupadores`).
 * La política y la vigencia del catálogo se resuelven UNA vez para toda la
 * tanda —son las mismas para las mil filas de un CSV— y una fila fuera de
 * catálogo no aborta el lote: se marca y el resto entra. Un import de mil
 * cuentas que muere en la 700 deja al despacho peor que uno que reporta las
 * tres malas.
 */
export async function importAccountMappings(
  entityId: string,
  scheme: string,
  pares: { code: string; value: string }[],
  userId: string,
  opts: { dryRun?: boolean; fecha?: string } = {}
): Promise<ResultadoImportacionMapeo[]> {
  resolverEsquema(scheme); // valida ANTES de tocar fila alguna

  let ctxVal: ContextoValidacionAgrupador | undefined;
  if (scheme === 'sat-agrupador') {
    const r = await query<{ tenant_id: string }>(
      'SELECT tenant_id FROM legal_entities WHERE id = $1',
      [entityId]
    );
    const tenantId = r.rows[0]?.tenant_id;
    if (tenantId) {
      ctxVal = await prepararValidacionAgrupador(
        { tenantId, entityId },
        await dayOrToday({ tenantId, entityId }, opts.fecha)
      );
    }
  }

  const resultados: ResultadoImportacionMapeo[] = [];
  for (const par of pares) {
    if (!par.value?.trim()) {
      resultados.push({ code: par.code, resultado: 'valor_vacio' });
      continue;
    }
    let cuenta: Account;
    try {
      cuenta = await resolveAccount(entityId, par.code);
    } catch {
      resultados.push({ code: par.code, resultado: 'sin_cuenta' });
      continue;
    }
    const valor = par.value.trim();

    let headingNotice: KeyedText | undefined;
    // En dry-run también se valida: el sentido de un dry-run es enterarse
    // antes, y un dry-run que aprueba lo que la corrida real va a rechazar es
    // el peor de los dos mundos.
    if (ctxVal) {
      const v = await validarCodigoAgrupador(ctxVal, valor);
      if (v.accion === 'rechazar') {
        // The result is stored with its idempotency key. `aviso` is the reason by key, which `account map import`
        // prints for each refused row; `detalle` is its Spanish, as results stored before this one carry it.
        resultados.push({
          code: par.code, resultado: 'fuera_de_catalogo', detalle: v.aviso && textIn(v.aviso, 'es'), ...(v.aviso && { aviso: v.aviso }),
        });
        continue;
      }
      if (v.aviso) logger.warn(textIn(v.aviso, 'en'), { cuenta: par.code, codigo: valor });
      headingNotice = v.headingNotice;
    }

    if (!opts.dryRun) {
      await setAccountMapping(cuenta.id, scheme, valor, userId, { validacion: ctxVal });
    }
    resultados.push({ code: par.code, resultado: 'aplicado', ...(headingNotice && { headingNotice }) });
  }
  return resultados;
}

export interface HuecoDeCobertura {
  account_id: string;
  code: string;
  name: string;
  account_level: number;
  /** Cuántas líneas posteadas tiene en el alcance medido. 0 bajo los alcances que no miran el mayor. */
  lineas_posteadas: number;
}

/** Los tres alcances del panel para 'agrupador_alcance_de_la_compuerta'. */
export const ALCANCES_DE_COMPUERTA = [
  'cuentas_con_movimientos',
  'todas_las_de_detalle',
  'todas',
] as const;
export type AlcanceDeCompuerta = (typeof ALCANCES_DE_COMPUERTA)[number];

export interface OpcionesDeCompuerta {
  /** Evita subir por la entidad para encontrar el inquilino cuando el llamador ya lo sabe. */
  tenantId?: string;
  /** Acota el movimiento a un periodo fiscal concreto. */
  fiscalPeriodId?: string;
  /** Acota el movimiento por fecha de asiento. */
  desde?: string;
  hasta?: string;
  /** Fuerza el alcance sin pasar por el panel. Para pruebas y para `--scope`. */
  alcance?: AlcanceDeCompuerta;
}

export interface CoberturaDeMapeo {
  alcance: AlcanceDeCompuerta;
  /** true = el usuario contestó la política; false = se usó el defecto. */
  alcanceElegido: boolean;
  /** Cuentas de la población medida, con hueco y sin él. */
  poblacion: number;
  huecos: HuecoDeCobertura[];
}

/**
 * `map check --check coverage`: la compuerta previa al XML de catálogo del
 * Anexo 24 — qué cuentas no pueden entregarse porque les falta el mapeo.
 *
 * F07a · POR QUÉ ESTO SE REESCRIBIÓ ENTERO. La versión anterior filtraba
 * `account_level <= 2`, y una sonda contra una entidad real con dos cuentas
 * movidas devolvió 43 huecos, 42 de ellos cuentas SIN UN SOLO MOVIMIENTO —
 * mientras que la única cuenta que sí se había movido sin agrupador, la 1120,
 * NO salía en la lista por estar en el nivel 3. Fallaba en las dos
 * direcciones a la vez: ruido donde no hay riesgo y silencio donde lo hay.
 * Las dos mitades del fallo son la misma equivocación — el nivel de una
 * cuenta en el catálogo no dice nada sobre si la autoridad va a leerla.
 *
 * Lo que la autoridad lee es el saldo y las pólizas, así que la población por
 * omisión son las cuentas CON MOVIMIENTO POSTEADO. Es la respuesta que el
 * panel trae de fábrica en 'agrupador_alcance_de_la_compuerta', y quien
 * prefiera cubrir el catálogo entero antes de que se mueva lo contesta ahí.
 *
 * Sobre `nivel`: el tercer parámetro se acepta como número por compatibilidad
 * con los llamadores de F01 y se IGNORA a propósito — es el filtro que
 * causaba el defecto. Está anotado en el informe de F07a para que el CLI
 * retire `--level` en vez de seguir prometiendo un recorte que no ocurre.
 */
export async function checkMappingCoverageDetallada(
  entityId: string,
  scheme: string,
  opciones: OpcionesDeCompuerta = {}
): Promise<CoberturaDeMapeo> {
  const columna = resolverEsquema(scheme);

  let alcance: AlcanceDeCompuerta;
  let alcanceElegido = false;
  if (opciones.alcance) {
    alcance = opciones.alcance;
  } else {
    const tenantId =
      opciones.tenantId ??
      (
        await query<{ tenant_id: string }>(
          'SELECT tenant_id FROM legal_entities WHERE id = $1',
          [entityId]
        )
      ).rows[0]?.tenant_id;
    if (!tenantId) throw new NotFoundError('LegalEntity', entityId);
    const pol = await getPolicy({ tenantId, entityId }, 'agrupador_alcance_de_la_compuerta');
    alcance = (ALCANCES_DE_COMPUERTA as readonly string[]).includes(pol.value)
      ? (pol.value as AlcanceDeCompuerta)
      : 'cuentas_con_movimientos';
    alcanceElegido = pol.defined;
  }

  // La entidad va DENTRO del SQL en las dos tablas, no sólo en `accounts`:
  // un asiento de otra entidad no puede ser el que obligue a mapear ésta.
  const params: unknown[] = [entityId];
  const movimiento: string[] = [];
  if (opciones.fiscalPeriodId) {
    params.push(opciones.fiscalPeriodId);
    movimiento.push(`AND je.fiscal_period_id = $${params.length}`);
  }
  if (opciones.desde) {
    params.push(opciones.desde);
    movimiento.push(`AND je.entry_date >= $${params.length}`);
  }
  if (opciones.hasta) {
    params.push(opciones.hasta);
    movimiento.push(`AND je.entry_date <= $${params.length}`);
  }

  // Un solo recorrido para las dos cifras: la población y el hueco. Contarlas
  // por separado invita a que una consulta cambie y la otra no, y entonces el
  // «3 de 40» del informe deja de ser sobre el mismo conjunto.
  const poblacionFiltro =
    alcance === 'todas'
      ? ''
      : alcance === 'todas_las_de_detalle'
        ? 'AND a.is_header = false'
        : 'AND m.lineas > 0';

  const result = await query<HuecoDeCobertura & { sin_mapeo: boolean }>(
    `WITH mov AS (
       SELECT jel.account_id, COUNT(*)::int AS lineas
         FROM journal_entry_lines jel
         JOIN journal_entries je
           ON je.id = jel.journal_entry_id
          AND je.status = 'posted'
          AND je.entity_id = $1
        ${movimiento.join(' ')}
        GROUP BY jel.account_id
     )
     SELECT a.id AS account_id, a.code, a.name, a.account_level,
            COALESCE(m.lineas, 0) AS lineas_posteadas,
            (a.${columna} IS NULL) AS sin_mapeo
       FROM accounts a
       LEFT JOIN mov m ON m.account_id = a.id
      WHERE a.entity_id = $1 AND a.is_active = true
        ${poblacionFiltro}
      ORDER BY a.code`,
    params
  );

  return {
    alcance,
    alcanceElegido,
    poblacion: result.rows.length,
    huecos: result.rows
      .filter((r) => r.sin_mapeo)
      .map(({ account_id, code, name, account_level, lineas_posteadas }) => ({
        account_id, code, name, account_level, lineas_posteadas,
      })),
  };
}

/** Forma histórica: sólo los huecos. Los llamadores de F01 siguen compilando. */
export async function checkMappingCoverage(
  entityId: string,
  scheme: string,
  nivelOOpciones: number | OpcionesDeCompuerta = 2
): Promise<HuecoDeCobertura[]> {
  const opciones = typeof nivelOOpciones === 'number' ? {} : nivelOOpciones;
  const r = await checkMappingCoverageDetallada(entityId, scheme, opciones);
  return r.huecos;
}
