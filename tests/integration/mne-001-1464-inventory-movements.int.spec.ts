import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// #1464 · PART 1 — THE ITEM SUBLEDGER KEEPS THE COST EACH MOVEMENT USED (migration 377)
//
// Nothing writes these rows yet (the movement writer is part 4 of the plan),
// so the schema is judged directly: what it refuses, what it keeps, and that a
// later difference is a `recost` row, never an edit. The figures are the
// plan's: case A (weighted average, 550.00 out of 2,200.00 for 200 units) and
// case N (negative stock: 3,000.00 posted at the current cost, +400.00 when
// the covering purchase of 50 at 120.00 arrives). Two tenants; synthetic data.
// The suite runs as a superuser, so the policy is judged under a NOBYPASSRLS
// probe role, as rls-por-su-predicado and the 954 spec do.
// ============================================================

const PROBE = `mnemosine_1464_probe_${randomBytes(4).toString('hex')}`;

let a: Fixture;
let b: Fixture;
let admin: pg.Client;
let seq = 0;

/** An item of the fixture's entity on its 1140 / 5100 / 4100 accounts. */
async function item(fx: Fixture, code: string, method = 'weighted_average', value = '0'): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO inventory_items (entity_id, item_code, item_name, costing_method, current_value,
       inventory_account_id, cogs_account_id, revenue_account_id)
     VALUES ($1, $2, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [fx.entityId, code, method, value, fx.cuentas['1140'], fx.cuentas['5100'], fx.cuentas['4100']]
  );
  return r.rows[0].id;
}

interface Move {
  kind: string;
  quantity: string;
  value: string;
  date?: string;
  corrects?: string;
  reverses?: string;
  source?: [string, string];
  entry?: string;
  tenant?: string;
  seq?: number;
}

async function move(fx: Fixture, itemId: string, m: Move): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO inventory_movements (tenant_id, entity_id, item_id, seq, movement_date, kind, quantity, value,
       corrects_movement_id, reverses_movement_id, source_type, source_id, journal_entry_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
    [m.tenant ?? fx.tenantId, fx.entityId, itemId, m.seq ?? ++seq, m.date ?? '2026-03-03', m.kind, m.quantity,
      m.value, m.corrects ?? null, m.reverses ?? null, m.source?.[0] ?? null, m.source?.[1] ?? null,
      m.entry ?? null, fx.userId]
  );
  return r.rows[0].id;
}

/** Quantity and value of an item, and the effective cost of one movement (its value plus its recost rows). */
async function pool(itemId: string): Promise<{ quantity: string; value: string }> {
  const r = await query<{ quantity: string; value: string }>(
    `SELECT SUM(quantity)::numeric(19,4)::text AS quantity, SUM(value)::numeric(19,2)::text AS value
       FROM inventory_movements WHERE item_id = $1`, [itemId]
  );
  return r.rows[0];
}
async function effective(movementId: string): Promise<string> {
  const r = await query<{ cost: string }>(
    `SELECT (m.value + COALESCE((SELECT SUM(c.value) FROM inventory_movements c
                                  WHERE c.corrects_movement_id = m.id), 0))::numeric(19,2)::text AS cost
       FROM inventory_movements m WHERE m.id = $1`, [movementId]
  );
  return r.rows[0].cost;
}

beforeAll(async () => {
  a = await crearInquilino('MNE-001-1464 A');
  b = await crearInquilino('MNE-001-1464 B');
  admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE ROLE ${PROBE} NOLOGIN NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA public TO ${PROBE}`);
  await admin.query(`GRANT EXECUTE ON FUNCTION public.app_current_tenant() TO ${PROBE}`);
}, 180_000);

afterAll(async () => {
  if (admin) {
    await admin.query(`DROP OWNED BY ${PROBE}`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${PROBE}`).catch(() => undefined);
    await admin.end();
  }
  await closeDatabase();
});

describe('#1464 part 1 · the item subledger (migration 377)', () => {
  it('T1 · LIFO is refused on an item; the three admitted formulas are not', async () => {
    await expect(item(a, 'LIFO-1', 'lifo')).rejects.toThrow(/ck_inventory_items_no_lifo/);
    for (const m of ['weighted_average', 'fifo', 'specific_identification']) {
      await expect(item(a, `OK-${m}`, m)).resolves.toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it('T2 · nothing is finer than a cent: the item value, a layer and a movement', async () => {
    await expect(item(a, 'CENT-1', 'fifo', '10.005')).rejects.toThrow(/ck_inventory_items_value_at_cent/);
    const x = await item(a, 'CENT-2', 'fifo');
    await expect(query(
      `INSERT INTO inventory_layers (item_id, acquired_date, quantity, remaining_quantity, unit_cost, total_cost)
       VALUES ($1, '2026-03-03', 3, 3, 3.3367, 10.01)`, [x]
    )).resolves.toBeDefined();
    await expect(query(
      `INSERT INTO inventory_layers (item_id, acquired_date, quantity, remaining_quantity, unit_cost, total_cost)
       VALUES ($1, '2026-03-03', 3, 3, 3.3367, 10.0101)`, [x]
    )).rejects.toThrow(/ck_inventory_layers_total_at_cent/);
    await expect(move(a, x, { kind: 'receipt', quantity: '9', value: '30.005' }))
      .rejects.toThrow(/ck_inventory_movements_value_at_cent/);
  });

  it('T3 · case A: each movement keeps the cost it posted — 200 units for 2,200.00, 50 out at 550.00, 150 left at 1,650.00', async () => {
    const x = await item(a, 'A-AVG');
    await move(a, x, { kind: 'receipt', quantity: '100', value: '1000.00' });
    await move(a, x, { kind: 'receipt', quantity: '100', value: '1200.00' });
    const sale = await move(a, x, { kind: 'sale', quantity: '-50', value: '-550.00', date: '2026-03-20' });
    expect(await pool(x)).toEqual({ quantity: '150.0000', value: '1650.00' });
    expect(await effective(sale)).toBe('-550.00');
  });

  it('T4 · case N: a sale beyond stock posts at the current cost and its difference is a recost row, never an edit', async () => {
    const x = await item(a, 'N-AVG');
    await move(a, x, { kind: 'opening', quantity: '10', value: '1000.00' });
    // 10 covered at 1,000.00 and 20 uncovered at the current 100.0000: 3,000.00, leaving −20 / −2,000.00.
    const sale = await move(a, x, { kind: 'sale', quantity: '-30', value: '-3000.00' });
    expect(await pool(x)).toEqual({ quantity: '-20.0000', value: '-2000.00' });
    // The covering purchase: 50 at 120.00. The 20 waiting units should have cost 2,400.00, so +400.00 of cost.
    await move(a, x, { kind: 'receipt', quantity: '50', value: '6000.00' });
    await move(a, x, { kind: 'recost', quantity: '0', value: '-400.00', corrects: sale });
    expect(await effective(sale)).toBe('-3400.00');
    expect(await pool(x)).toEqual({ quantity: '30.0000', value: '3600.00' });
    // N0: an item never bought sells at 0.00, and its covering purchase of 10 at 40.00 corrects it by 200.00.
    const y = await item(a, 'N0-AVG');
    const uncosted = await move(a, y, { kind: 'sale', quantity: '-5', value: '0.00' });
    await move(a, y, { kind: 'receipt', quantity: '10', value: '400.00' });
    await move(a, y, { kind: 'recost', quantity: '0', value: '-200.00', corrects: uncosted });
    expect(await pool(y)).toEqual({ quantity: '5.0000', value: '200.00' });
  });

  it('T5 · the shape of each kind, and one movement per document', async () => {
    const x = await item(a, 'SHAPE');
    const other = await item(a, 'SHAPE-2');
    const receipt = await move(a, x, { kind: 'receipt', quantity: '10', value: '100.00', source: ['bill_line', uuidv4()] });
    const foreign = await move(a, other, { kind: 'receipt', quantity: '1', value: '1.00' });
    const line = uuidv4();
    await move(a, x, { kind: 'sale', quantity: '-1', value: '-10.00', source: ['invoice_line', line] });
    const refused: Array<[Move, RegExp]> = [
      [{ kind: 'recost', quantity: '0', value: '-1.00' }, /ck_inventory_movements_recost_names/],
      [{ kind: 'sale', quantity: '-1', value: '-1.00', corrects: receipt }, /ck_inventory_movements_recost_names/],
      [{ kind: 'reversal', quantity: '-10', value: '-100.00' }, /ck_inventory_movements_reversal_names/],
      [{ kind: 'sale', quantity: '-1', value: '10.00' }, /ck_inventory_movements_sign/],
      [{ kind: 'receipt', quantity: '-1', value: '10.00' }, /ck_inventory_movements_sign/],
      [{ kind: 'recost', quantity: '5', value: '-1.00', corrects: receipt }, /ck_inventory_movements_sign/],
      [{ kind: 'count_adjustment', quantity: '-5', value: '55.00' }, /ck_inventory_movements_sign/],
      [{ kind: 'recost', quantity: '0', value: '-1.00', corrects: foreign }, /fk_inventory_movements_corrects/],
      [{ kind: 'sale', quantity: '-1', value: '-10.00', source: ['invoice_line', line] }, /uq_inventory_movements_document/],
      [{ kind: 'receipt', quantity: '1', value: '1.00', seq: seq }, /uq_inventory_movements_item_seq/],
    ];
    for (const [m, why] of refused) {
      await expect(move(a, x, m), JSON.stringify(m)).rejects.toThrow(why);
    }
    await move(a, x, { kind: 'opening', quantity: '1', value: '1.00' });
    await expect(move(a, x, { kind: 'opening', quantity: '1', value: '1.00' })).rejects.toThrow(/uq_inventory_movements_opening/);
    await move(a, x, { kind: 'reversal', quantity: '-10', value: '-100.00', reverses: receipt });
    await expect(move(a, x, { kind: 'reversal', quantity: '-10', value: '-100.00', reverses: receipt }))
      .rejects.toThrow(/uq_inventory_movements_reversed_once/);
  });

  it('T6 · a row belongs to its own tenant, entity, item and entry', async () => {
    const x = await item(a, 'ISO');
    const ofB = await item(b, 'ISO-B');
    await expect(move(a, x, { kind: 'receipt', quantity: '1', value: '1.00', tenant: b.tenantId }))
      .rejects.toThrow(/fk_inventory_movements_entity/);
    await expect(move(a, ofB, { kind: 'receipt', quantity: '1', value: '1.00' }))
      .rejects.toThrow(/fk_inventory_movements_item/);
    const entryOfB = (await query<{ id: string }>(
      `INSERT INTO journal_entries (entry_number, entry_type, entity_id, fiscal_period_id, entry_date, created_by)
       VALUES ($1, 'standard', $2, $3, '2026-03-20', $4) RETURNING id`,
      [`INV-1464-${b.tenantId.slice(0, 8)}`, b.entityId, b.periodos[3], b.userId]
    )).rows[0].id;
    await expect(move(a, x, { kind: 'receipt', quantity: '1', value: '1.00', entry: entryOfB }))
      .rejects.toThrow(/fk_inventory_movements_entry/);
  });

  it('T7 · isolated by tenant under a forced policy: B sees none of A, and A cannot file under B', async () => {
    await admin.query(`GRANT SELECT, INSERT ON inventory_movements TO ${PROBE}`);
    const ofB = await item(b, 'RLS-B');
    await move(b, ofB, { kind: 'receipt', quantity: '2', value: '20.00' });
    const shape = await query<{ rls: boolean; forced: boolean; qual: string }>(
      `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced, p.qual
         FROM pg_class c JOIN pg_policies p ON p.tablename = c.relname AND p.schemaname = 'public'
        WHERE c.relname = 'inventory_movements' AND p.policyname = 'tenant_isolation'`
    );
    expect(shape.rows).toEqual([{ rls: true, forced: true, qual: '(tenant_id = app_current_tenant())' }]);
    const asProbe = async <T extends pg.QueryResultRow>(tenant: string | null, sql: string, params: unknown[] = []) => {
      await admin.query('BEGIN');
      try {
        if (tenant !== null) await admin.query('SELECT set_config($1, $2, true)', ['app.current_tenant', tenant]);
        await admin.query(`SET LOCAL ROLE ${PROBE}`);
        return (await admin.query<T>(sql, params)).rows;
      } finally {
        await admin.query('ROLLBACK');
      }
    };
    const seen = (tenant: string | null) =>
      asProbe<{ entity_id: string }>(tenant, 'SELECT DISTINCT entity_id FROM inventory_movements ORDER BY 1');
    expect(await seen(a.tenantId)).toEqual([{ entity_id: a.entityId }]);
    expect(await seen(b.tenantId)).toEqual([{ entity_id: b.entityId }]);
    expect(await seen(null), 'without a tenant, nothing').toEqual([]);
    const write = `INSERT INTO inventory_movements (tenant_id, entity_id, item_id, seq, movement_date, kind, quantity, value, created_by)
                   VALUES ($1, $2, $3, 999999, '2026-03-03', 'receipt', 1, 1.00, $4)`;
    await expect(asProbe(a.tenantId, write, [b.tenantId, b.entityId, ofB, a.userId]), 'A cannot file a row under B')
      .rejects.toThrow(/row-level security/);
  });

  it('T8 · append-only for everyone, sealed ALWAYS, and mnemosine_app keeps SELECT and INSERT only', async () => {
    await expect(query(`UPDATE inventory_movements SET value = value WHERE entity_id = $1`, [a.entityId]))
      .rejects.toThrow('inventory_movements is append-only: UPDATE refused');
    await expect(query(`DELETE FROM inventory_movements WHERE entity_id = $1`, [a.entityId]))
      .rejects.toThrow('inventory_movements is append-only: DELETE refused');
    await expect(query('TRUNCATE inventory_movements CASCADE'))
      .rejects.toThrow('inventory_movements is append-only: TRUNCATE refused');
    const sealed = await query<{ tgname: string; tgenabled: string; sealed: boolean }>(
      `SELECT t.tgname, t.tgenabled, obj_description(t.oid, 'pg_trigger') LIKE 'garantia-sellada:%' AS sealed
         FROM pg_trigger t WHERE t.tgrelid = 'public.inventory_movements'::regclass AND NOT t.tgisinternal
        ORDER BY t.tgname`
    );
    expect(sealed.rows).toEqual([
      { tgname: 'inventory_movements_append_only', tgenabled: 'A', sealed: true },
      { tgname: 'inventory_movements_no_truncate', tgenabled: 'A', sealed: true },
    ]);
    const role = await query(`SELECT 1 FROM pg_roles WHERE rolname = 'mnemosine_app'`);
    if (role.rows.length === 0) {
      expect(role.rows, 'mnemosine_app does not exist in this cluster').toHaveLength(0);
      return;
    }
    const r = await query<{ can_update: boolean; can_delete: boolean; can_insert: boolean; can_select: boolean }>(
      `SELECT has_table_privilege('mnemosine_app', 'public.inventory_movements', 'UPDATE') AS can_update,
              has_table_privilege('mnemosine_app', 'public.inventory_movements', 'DELETE') AS can_delete,
              has_table_privilege('mnemosine_app', 'public.inventory_movements', 'INSERT') AS can_insert,
              has_table_privilege('mnemosine_app', 'public.inventory_movements', 'SELECT') AS can_select`
    );
    expect(r.rows[0]).toEqual({ can_update: false, can_delete: false, can_insert: true, can_select: true });
  });
});
