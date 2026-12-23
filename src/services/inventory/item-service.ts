import type pg from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { query, withTransaction } from '../../database/connection.js';
import { AccountingError, ConflictError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { getPolicy } from '../policy/policy-service.js';
import { jurisdictionOf } from '../jurisdiction/jurisdiction.js';
import { readInventoryCostFormula } from './cost-formula.js';
import { listLots, type LotView } from './lots.js';

// ============================================================
// MNE-001-1204 (#1464, part 3 of 14) · THE ITEM MASTER
//
// `inventory item create` gives an entity an item of merchandise; `list` and
// `show` read them. Nothing posts here: an item is born with no units and no
// value, and the movement writer of part 4 is what fills it.
//
//   · ONLY ON PERPETUAL INVENTORIES. The engine runs for an entity whose
//     inventory-method key (INVENTORY_POLICY_KEY) answers perpetual (plan of
//     #1464, §2, «Adoption is per entity»); under the periodic or the direct
//     answer the purchase already posts to cost of sales, and an item there would be a second record of the same
//     goods. Refused by key, naming the answer.
//   · ONLY MERCHANDISE. A raw material or a finished good needs the cost of
//     conversion, with the fixed overhead absorbed at normal capacity (IAS 2,
//     as the IFRS manual carries it); none of that is built, so the item is
//     refused by key, naming what is missing.
//   · ITS FORMULA is the panel's `inventory_cost_formula` when it is born, and
//     it keeps it (cost-formula.ts): LIFO never gets in. An item that is not
//     interchangeable (`--specific`) is costed by specific identification, which
//     IAS 2 makes mandatory for it: a fact about the item, not a choice of the
//     panel, so the key is not read (plan of #1464, §2; MNE-001-1210).
//   · ITS ACCOUNTS come from the roles, because the three account columns of
//     migration 003 are NOT NULL (ITEM_ACCOUNT_ROLES): the inventory role, the
//     cost-of-sales role of migration 382 (reused) and the revenue role. The
//     revenue column is filled and nothing reads it: a sale
//     posts its revenue from the invoice line, as it does today.
// ============================================================

/** The type of an item the engine costs. */
export const MERCHANDISE = 'merchandise';
/** The types that need a production cost, refused until it is built. */
export const MANUFACTURING_ITEM_TYPES = ['raw-material', 'work-in-process', 'finished-good'] as const;
export const ITEM_TYPES = [MERCHANDISE, ...MANUFACTURING_ITEM_TYPES] as const;

/** The roles an item takes its three accounts from, by column. */
const ITEM_ACCOUNT_ROLES = {
  inventory_account_id: 'inventario',
  cogs_account_id: 'costo_ventas',
  revenue_account_id: 'ingreso',
} as const;

export const INVENTORY_POLICY_KEY = 'lleva_inventarios';
export const PERPETUAL = 'perpetuos';

/** Merchandise passes; a manufacturing type is refused by key; anything else is not a type. */
export function assertMerchandise(type: string): void {
  if (type === MERCHANDISE) return;
  if ((MANUFACTURING_ITEM_TYPES as readonly string[]).includes(type)) {
    throw new AccountingError('INVENTORY_MANUFACTURING_NOT_SUPPORTED', {
      key: 'error.INVENTORY_MANUFACTURING_NOT_SUPPORTED',
      params: { type },
    });
  }
  throw new ValidationError({ key: 'inventory.item.type_unknown', params: { type, types: ITEM_TYPES.join(', ') } }, 'type');
}

export interface InventoryScope {
  tenantId: string;
  entityId: string;
}

export interface CreateItemInput {
  code: string;
  name: string;
  description?: string;
  /** `merchandise` when absent. */
  type?: string;
  /** Not interchangeable: costed by the lot each sale names. */
  specific?: boolean;
  userId: string;
}

/** One item as `list` and `show` print it: amounts as strings, accounts by code. */
export type InventoryItemView = {
  id: string;
  code: string;
  name: string;
  description: string | null;
  formula: string;
  quantity: string;
  value: string;
  /** The average of what is on hand, to four decimals; null with no units. */
  unit_cost: string | null;
  inventory_account: string;
  cogs_account: string;
  revenue_account: string;
  active: boolean;
  created_at: string;
  /** Only `show`, and only for an item sold by its lots: the number a sale names each by, and what is left of it. */
  lots?: LotView[];
};

const ITEM_SELECT = `
  SELECT i.id, i.item_code AS code, i.item_name AS name, i.description, i.costing_method AS formula,
         i.current_quantity::numeric(19,4)::text AS quantity, i.current_value::numeric(19,2)::text AS value,
         CASE WHEN i.current_quantity > 0 THEN round(i.current_value / i.current_quantity, 4)::text END AS unit_cost,
         inv.code AS inventory_account, cogs.code AS cogs_account, rev.code AS revenue_account,
         i.is_active AS active, i.created_at::text AS created_at
    FROM inventory_items i
    JOIN legal_entities le ON le.id = i.entity_id AND le.tenant_id = $1
    JOIN accounts inv ON inv.id = i.inventory_account_id AND inv.entity_id = i.entity_id
    JOIN accounts cogs ON cogs.id = i.cogs_account_id AND cogs.entity_id = i.entity_id
    JOIN accounts rev ON rev.id = i.revenue_account_id AND rev.entity_id = i.entity_id
   WHERE i.entity_id = $2`;

export async function createInventoryItem(scope: InventoryScope, input: CreateItemInput): Promise<InventoryItemView> {
  assertMerchandise(input.type ?? MERCHANDISE);
  const code = input.code.trim();
  const name = input.name.trim();
  if (code === '' || code.length > 50) throw new ValidationError({ key: 'inventory.item.code_invalid', params: { code } }, 'code');
  if (name === '' || name.length > 255) throw new ValidationError({ key: 'inventory.item.name_invalid' }, 'name');

  return withTransaction(async (client) => {
    const entity = (await client.query<{ name: string; incorporation_country: string | null; accounting_standard: string | null }>(
      `SELECT name, incorporation_country, accounting_standard FROM legal_entities WHERE id = $1 AND tenant_id = $2`,
      [scope.entityId, scope.tenantId]
    )).rows[0];
    if (!entity) throw new NotFoundError('Entity', scope.entityId);

    const method = (await getPolicy(scope, INVENTORY_POLICY_KEY, client)).value;
    if (method !== PERPETUAL) {
      throw new AccountingError('INVENTORY_NOT_PERPETUAL', {
        key: 'error.INVENTORY_NOT_PERPETUAL',
        params: { entity: entity.name, method },
      });
    }
    const formula = input.specific ? 'specific_identification' : await readInventoryCostFormula(scope, jurisdictionOf(entity).books, client);
    const accounts = await itemAccounts(client, scope, entity.name);

    const id = uuidv4();
    try {
      await client.query(
        `INSERT INTO inventory_items (id, entity_id, item_code, item_name, description, costing_method,
                                      inventory_account_id, cogs_account_id, revenue_account_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, scope.entityId, code, name, input.description?.trim() || null, formula,
          accounts.inventory_account_id, accounts.cogs_account_id, accounts.revenue_account_id]
      );
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        throw new ConflictError({ key: 'inventory.item.code_taken', params: { code } });
      }
      throw err;
    }
    const item = await readItem(client, scope, code);
    await registrarAuditoria(client, {
      tenantId: scope.tenantId,
      legalEntityId: scope.entityId,
      userId: input.userId,
      action: 'create',
      entityType: 'inventory_item',
      entityId: id,
      newValues: { ...item },
    });
    return item;
  });
}

/** The item's three accounts, from its roles; a missing role is named, never guessed. */
async function itemAccounts(
  client: pg.PoolClient,
  scope: InventoryScope,
  entityName: string
): Promise<Record<keyof typeof ITEM_ACCOUNT_ROLES, string>> {
  const roles = Object.values(ITEM_ACCOUNT_ROLES);
  const mapped = new Map((await client.query<{ role: string; account_id: string }>(
    `SELECT ar.role, ar.account_id FROM account_roles ar
      WHERE ar.entity_id = $1 AND ar.tenant_id = $2 AND ar.role = ANY($3::text[]) AND ar.qualifier IS NULL`,
    [scope.entityId, scope.tenantId, roles]
  )).rows.map((r) => [r.role, r.account_id]));
  const out = {} as Record<keyof typeof ITEM_ACCOUNT_ROLES, string>;
  for (const [column, role] of Object.entries(ITEM_ACCOUNT_ROLES) as Array<[keyof typeof ITEM_ACCOUNT_ROLES, string]>) {
    const account = mapped.get(role);
    if (!account) {
      throw new AccountingError('MISSING_ROLE_ACCOUNT', {
        key: 'error.MISSING_ROLE_ACCOUNT.inventory_item',
        params: { entity: entityName, role },
      });
    }
    out[column] = account;
  }
  return out;
}

async function readItem(client: pg.PoolClient | null, scope: InventoryScope, code: string): Promise<InventoryItemView> {
  const sql = `${ITEM_SELECT} AND i.item_code = $3`;
  const params = [scope.tenantId, scope.entityId, code];
  const row = (client ? await client.query<InventoryItemView>(sql, params) : await query<InventoryItemView>(sql, params)).rows[0];
  if (!row) throw new NotFoundError({ key: 'inventory.item.not_found', params: { code } });
  return row;
}

/** `inventory item show <code>`. */
export async function showInventoryItem(scope: InventoryScope, code: string): Promise<InventoryItemView> {
  const item = await readItem(null, scope, code.trim());
  return item.formula === 'specific_identification' ? { ...item, lots: await listLots(scope, item.id) } : item;
}

/** `inventory item list`, by code; `active` narrows to the active or the inactive ones. */
export async function listInventoryItems(
  scope: InventoryScope,
  opts: { active?: boolean; limit?: number; offset?: number } = {}
): Promise<{ rows: InventoryItemView[]; total: number }> {
  const rows = (await query<InventoryItemView & { total: string }>(
    `SELECT *, count(*) OVER ()::text AS total FROM (${ITEM_SELECT} AND ($3::boolean IS NULL OR i.is_active = $3)) i
      ORDER BY i.code COLLATE "C" LIMIT $4 OFFSET $5`,
    [scope.tenantId, scope.entityId, opts.active ?? null, opts.limit ?? null, opts.offset ?? 0]
  )).rows;
  return { rows: rows.map(({ total: _total, ...r }) => r), total: Number(rows[0]?.total ?? 0) };
}
