import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import {
  censarEntidadesSinRoles,
  rellenarRoles,
  actoresPorInquilino,
  censusRootRoleAccounts,
  rehangRootRoleAccounts,
} from '../../src/services/accounting/account-roles-backfill.js';
import { postBillEntry } from '../../src/services/accounting/ar-ap-posting.js';
import { withTransaction } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { ensureFiscalYear } from '../../src/services/accounting/fiscal-calendar-service.js';

/**
 * EL RELLENO QUE HACE FALTA PARA QUE UNA BASE DESPLEGADA SIGA FUNCIONANDO.
 *
 * `ensureEntityAccounting` siembra roles sólo para las entidades que crea él.
 * Toda entidad anterior —o dada de alta por SQL, o por el asistente, que aún
 * tiene su propio camino— no tiene una fila en `account_roles`. Mientras el
 * sistema resolvía por código literal daba igual; ahora la ingesta, el
 * posteo de AR/AP y los pagos resuelven POR ROL, y esas entidades mueren con
 * MISSING_ROLE_ACCOUNT en la primera factura.
 *
 * Lo que se demuestra aquí no es que el guion corra, sino que una entidad
 * que ANTES no podía contabilizar, DESPUÉS puede.
 */

let f: Fixture;
let entidadDesnuda: string;

beforeAll(async () => {
  f = await crearInquilino('Relleno de roles');

  // Una entidad como las de una base vieja: existe, tiene su organización,
  // y nadie le sembró nada.
  entidadDesnuda = uuidv4();
  const org = await query<{ id: string }>(
    `SELECT id FROM organizations WHERE tenant_id = $1 LIMIT 1`, [f.tenantId]
  );
  await query(
    `INSERT INTO legal_entities (
       id, organization_id, tenant_id, name, entity_type, tax_id, tax_id_type,
       incorporation_country, functional_currency, accounting_standard, is_active
     ) VALUES ($1,$2,$3,'Entidad heredada','sapi','HER010101HH1','rfc','MX','MXN','mx_nif',true)`,
    [entidadDesnuda, org.rows[0].id, f.tenantId]
  );
});

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('censo', () => {
  it('encuentra la entidad sin roles y no la que sí los tiene', async () => {
    const censo = await censarEntidadesSinRoles(f.tenantId);
    const ids = censo.map((e) => e.entity_id);
    expect(ids).toContain(entidadDesnuda);
    expect(ids, 'la entidad del fixture ya pasó por ensureEntityAccounting').not.toContain(f.entityId);
  });

  it('el censo no escribe nada', async () => {
    const antes = await query<{ n: string }>(`SELECT count(*) AS n FROM account_roles`);
    await censarEntidadesSinRoles(f.tenantId);
    const despues = await query<{ n: string }>(`SELECT count(*) AS n FROM account_roles`);
    expect(despues.rows[0].n).toBe(antes.rows[0].n);
  });
});

describe('lo que el relleno arregla', () => {
  it('antes del relleno, la entidad heredada NO puede contabilizar un gasto', async () => {
    await expect(
      withTransaction((client) =>
        postBillEntry(
          client,
          {
            id: uuidv4(), entity_id: entidadDesnuda, bill_number: 'BILL-X',
            vendor_id: uuidv4(), bill_date: fechaEnPeriodo(),
            subtotal: '100.00', tax_amount: '16.00', total_amount: '116.00',
            currency_code: 'MXN',
          } as never,
          [],
          f.userId
        )
      )
    ).rejects.toThrow();
  });

  it('el relleno le siembra cuentas y roles', async () => {
    const censo = (await censarEntidadesSinRoles(f.tenantId))
      .filter((e) => e.entity_id === entidadDesnuda);
    const actores = await actoresPorInquilino([f.tenantId]);
    const r = await rellenarRoles(censo, actores);

    expect(r.fallos).toEqual([]);
    expect(r.sembradas).toBe(1);
    expect(r.cuentasCreadas, 'la entidad no tenía ni catálogo').toBeGreaterThan(0);

    // NO basta con contar roles. La primera versión sólo exigía «más de 10» y
    // 17 lo satisfacía — pero eran los 17 de REQUIRED_ACCOUNTS, ninguno de
    // ellos cxc, cxp, banco, ingreso ni gasto. La entidad quedaba con roles y
    // seguía sin poder contabilizar.
    const roles = await query<{ role: string }>(
      `SELECT role FROM account_roles WHERE entity_id = $1`, [entidadDesnuda]
    );
    const mapeados = new Set(roles.rows.map((x) => x.role));
    for (const imprescindible of ['cxc', 'cxp', 'banco', 'ingreso', 'gasto', 'iva_acreditable', 'iva_pendiente_acreditar', 'iva_trasladado']) {
      expect(mapeados, `sin el rol "${imprescindible}" no se puede postear nada`).toContain(imprescindible);
    }
  });

  it('DESPUÉS del relleno, la misma entidad SÍ contabiliza un gasto', async () => {
    // Es la afirmación que da sentido al paquete, y la que faltaba: la
    // versión anterior de esta suite contaba roles y daba por hecho el resto.
    const vendorId = uuidv4();
    await query(
      `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
       VALUES ($1,$2,'V-HER','Proveedor heredado','HHH010101HH1','rfc','MXN',$3)`,
      [vendorId, entidadDesnuda, f.userId]
    );
    // El ejercicio fiscal de la entidad heredada, que tampoco tenía. Se usa
    // el servicio real en vez de SQL a mano: si su forma cambia, esta prueba
    // se entera en lugar de fabricar filas que ya no valen.
    await ensureFiscalYear(entidadDesnuda, 2026);

    const cuentaGasto = await query<{ id: string }>(
      `SELECT id FROM accounts WHERE entity_id = $1 AND code = '6100'`, [entidadDesnuda]
    );
    const billId = uuidv4();
    const asiento = await withTransaction((client) =>
      postBillEntry(
        client,
        {
          id: billId, entity_id: entidadDesnuda, bill_number: 'BILL-HER',
          vendor_id: vendorId, bill_date: fechaEnPeriodo(),
          subtotal: '1000.00', tax_amount: '160.00', total_amount: '1160.00',
          currency_code: 'MXN',
        } as never,
        [{
          id: uuidv4(), bill_id: billId, line_number: 1,
          account_id: cuentaGasto.rows[0].id, description: 'Servicio',
          quantity: '1', unit_price: '1000.00', line_amount: '1000.00',
          tax_amount: '160.00', total_amount: '1160.00',
        } as never],
        f.userId
      )
    );
    expect(asiento, 'el gasto tiene que llegar al mayor').not.toBeNull();

    // Y el IVA cae donde debe: sin MetodoPago se asume PPD, así que va a
    // pendiente de acreditar. Es la prueba de que los roles sirven de verdad
    // y no sólo de que existen.
    const lineas = await query<{ code: string; debit: string }>(
      `SELECT a.code, jel.debit_amount::text AS debit
         FROM journal_entry_lines jel JOIN accounts a ON a.id = jel.account_id
        WHERE jel.journal_entry_id = $1 AND a.code IN ('1130','1135')`,
      [asiento!.id]
    );
    expect(lineas.rows).toHaveLength(1);
    expect(lineas.rows[0].code).toBe('1135');
  });

  it('después del relleno, la misma entidad ya no sale en el censo', async () => {
    const censo = await censarEntidadesSinRoles(f.tenantId);
    expect(censo.map((e) => e.entity_id)).not.toContain(entidadDesnuda);
  });

  it('correrlo dos veces no duplica cuentas ni roles', async () => {
    const antesCuentas = await query<{ n: string }>(
      `SELECT count(*) AS n FROM accounts WHERE entity_id = $1`, [entidadDesnuda]
    );
    const antesRoles = await query<{ n: string }>(
      `SELECT count(*) AS n FROM account_roles WHERE entity_id = $1`, [entidadDesnuda]
    );

    // Se fuerza una segunda pasada sobre la MISMA entidad, saltándose el
    // censo: es el escenario de alguien que corre el guion dos veces.
    const actores = await actoresPorInquilino([f.tenantId]);
    const r = await rellenarRoles(
      [{
        entity_id: entidadDesnuda, entity_name: 'Entidad heredada',
        tenant_id: f.tenantId, roles_actuales: 0, cuentas_actuales: 0,
      }],
      actores
    );
    expect(r.fallos).toEqual([]);
    expect(r.cuentasCreadas, 'la segunda pasada no crea nada').toBe(0);

    const despuesCuentas = await query<{ n: string }>(
      `SELECT count(*) AS n FROM accounts WHERE entity_id = $1`, [entidadDesnuda]
    );
    const despuesRoles = await query<{ n: string }>(
      `SELECT count(*) AS n FROM account_roles WHERE entity_id = $1`, [entidadDesnuda]
    );
    expect(despuesCuentas.rows[0].n).toBe(antesCuentas.rows[0].n);
    expect(despuesRoles.rows[0].n).toBe(antesRoles.rows[0].n);
  });
});

describe('un inquilino sin usuarios activos', () => {
  it('se reporta en vez de inventar un autor para las cuentas', async () => {
    // accounts.created_by es NOT NULL y tiene que ser un usuario real.
    const r = await rellenarRoles(
      [{
        entity_id: uuidv4(), entity_name: 'Huérfana',
        tenant_id: uuidv4(), roles_actuales: 0, cuentas_actuales: 0,
      }],
      new Map()
    );
    expect(r.sembradas).toBe(0);
    expect(r.fallos[0]).toMatchObject({ key: 'accounting.role_backfill.no_user_to_seed' });
  });
});

// ============================================================
// MNE-001-673 (#778) · ROLE ACCOUNTS AN OLDER SEED LEFT AT THE ROOT.
//
// Before MNE-001-482 (#717) the seed created its role accounts with no
// parent, and it never re-hangs an account that exists. The setup is that
// old seed: a seeded entity whose 21 role accounts get `parent_id` NULL by
// SQL. Around it, in the same tenant, a sibling seeded after #717 (nothing to
// list) and a sibling whose chart has 1100 as an account of record and no
// 2100; in another tenant, an entity off Mexican books.
// ============================================================

const SEEDED_UNDER: Record<string, string[]> = {
  '1100': ['1135', '1145', '1146', '1150', '1160', '1165'],
  '2100': ['2125', '2141', '2142', '2150', '2160', '2170', '2180', '2190'],
  '4000': ['4310', '4320', '4400'],
  '5000': ['5200'],
  '6000': ['6310', '6320', '6900'],
};
const ROLE_CODES = Object.values(SEEDED_UNDER).flat();
const TARGET = Object.fromEntries(
  Object.entries(SEEDED_UNDER).flatMap(([parent, codes]) => codes.map((code) => [code, parent]))
);

describe('MNE-001-673: role accounts an older seed left at the root', () => {
  let a: Fixture;
  let afterSeed: Fixture;
  let odd: Fixture;
  let us: Fixture;
  let postedEntryId: string;

  const detach = async (entityId: string, codes: string[]): Promise<void> => {
    const r = await query(
      `UPDATE accounts SET parent_id = NULL WHERE entity_id = $1 AND code = ANY($2::text[]) AND parent_id IS NOT NULL`,
      [entityId, codes]
    );
    expect(r.rowCount).toBe(codes.length);
  };
  const parentOf = async (entityId: string, codes: string[]): Promise<Record<string, string | null>> => {
    const r = await query<{ code: string; parent_code: string | null }>(
      `SELECT a.code, p.code AS parent_code
         FROM accounts a LEFT JOIN accounts p ON p.id = a.parent_id AND p.entity_id = a.entity_id
        WHERE a.entity_id = $1 AND a.code = ANY($2::text[])`,
      [entityId, codes]
    );
    return Object.fromEntries(r.rows.map((x) => [x.code, x.parent_code]));
  };
  const auditCount = async (tenantId: string): Promise<number> =>
    Number((await query<{ n: string }>(`SELECT count(*) AS n FROM audit_log WHERE tenant_id = $1`, [tenantId])).rows[0].n);
  const ledgerOf = async (entityId: string): Promise<unknown[]> =>
    (await query(
      `SELECT a.code, jel.debit_amount::text AS d, jel.credit_amount::text AS c
         FROM journal_entry_lines jel JOIN accounts a ON a.id = jel.account_id
        WHERE a.entity_id = $1 ORDER BY a.code COLLATE "C", jel.id`,
      [entityId]
    )).rows.concat((await query(
      `SELECT a.code, ab.fiscal_period_id, ab.debit_total::text AS d, ab.credit_total::text AS c
         FROM account_balances ab JOIN accounts a ON a.id = ab.account_id
        WHERE a.entity_id = $1 ORDER BY a.code COLLATE "C", ab.fiscal_period_id`,
      [entityId]
    )).rows);

  beforeAll(async () => {
    a = await crearInquilino('MNE-001-673 old seed');
    afterSeed = await crearEntidadHermana(a, 'MNE-001-673 seeded after 717');
    odd = await crearEntidadHermana(a, 'MNE-001-673 imported chart');
    us = await crearInquilino('MNE-001-673 off Mexican books', { pais: 'US' });

    await detach(a.entityId, ROLE_CODES);
    // A person renamed one, another gave one a sub-account, and a third moved
    // one's category to the other side of the balance sheet.
    await query(`UPDATE accounts SET name = 'IVA retenido por clientes' WHERE entity_id = $1 AND code = '1146'`, [a.entityId]);
    await query(
      `INSERT INTO accounts (code, name, account_type, normal_balance, entity_id, created_by, parent_id)
       VALUES ('1160-01', 'Subcuenta', 'asset', 'debit', $1, $2, $3)`,
      [a.entityId, a.userId, a.cuentas['1160']]
    );
    await query(`UPDATE accounts SET fs_category = 'current_liabilities' WHERE entity_id = $1 AND code = '1165'`, [a.entityId]);
    // A balance on a root account, to show that nothing posted moves.
    postedEntryId = (await createJournalEntry(
      a.entityId, '2026-03-15', JournalEntryType.STANDARD, 'IVA pendiente',
      [
        { account_id: a.cuentas['1135'], debit_amount: '320.0000', credit_amount: null, description: 'IVA' },
        { account_id: a.cuentas['1111'], debit_amount: null, credit_amount: '320.0000', description: 'Banco' },
      ],
      a.userId, { autoPost: true }
    )).id;

    // The imported chart: 1100 takes entries and there is no 2100.
    await detach(odd.entityId, ['1135', '2125']);
    await query(
      `UPDATE accounts SET is_header = false, allow_manual_entries = true WHERE entity_id = $1 AND code = '1100'`,
      [odd.entityId]
    );
    await query(`UPDATE accounts SET code = '2100-X' WHERE entity_id = $1 AND code = '2100'`, [odd.entityId]);

    // Off Mexican books, 1135 is not in the entity's list; 1150 is.
    await query(
      `INSERT INTO accounts (code, name, account_type, normal_balance, fs_category, entity_id, created_by)
       VALUES ('1135', 'IVA Pendiente de Acreditar', 'asset', 'debit', 'current_assets', $1, $2)`,
      [us.entityId, us.userId]
    );
    await detach(us.entityId, ['1150']);
  });

  it('without --aplicar lists each account with its target and writes nothing', async () => {
    const auditBefore = await auditCount(a.tenantId);
    const census = await censusRootRoleAccounts(a.tenantId);
    const listed = census.fixable.filter((r) => r.entityId === a.entityId);

    const expected = ROLE_CODES.filter((c) => !['1146', '1160', '1165'].includes(c));
    expect(listed.map((r) => `${r.code} → ${r.parentCode}`).sort()).toEqual(
      expected.map((c) => `${c} → ${TARGET[c]}`).sort()
    );
    expect(listed.map((r) => `${r.code} → ${r.parentCode}`)).toEqual(expect.arrayContaining(['1135 → 1100', '2125 → 2100']));

    expect(await auditCount(a.tenantId)).toBe(auditBefore);
    expect(Object.values(await parentOf(a.entityId, ROLE_CODES)).every((p) => p === null)).toBe(true);
  });

  it('reports and leaves an account that is no longer the seed\'s own row, has sub-accounts, or breaks its header\'s section', async () => {
    const census = await censusRootRoleAccounts(a.tenantId);
    const left = Object.fromEntries(
      census.leftAlone.filter((r) => r.entityId === a.entityId).map((r) => [r.code, r.why])
    );
    expect(Object.keys(left).sort()).toEqual(['1146', '1160', '1165']);
    expect(left['1146']).toMatch(/name/);
    expect(left['1160']).toMatch(/sub-account/);
    expect(left['1165']).toMatch(/1100/);
  });

  it('a chart without the target header, or with it as an account of record, keeps the account at the root and says so', async () => {
    const census = await censusRootRoleAccounts(a.tenantId);
    expect(census.fixable.filter((r) => r.entityId === odd.entityId)).toEqual([]);
    const left = Object.fromEntries(
      census.leftAlone.filter((r) => r.entityId === odd.entityId).map((r) => [r.code, r.why])
    );
    expect(Object.keys(left).sort()).toEqual(['1135', '2125']);
    expect(left['1135']).toMatch(/1100.*not a header/);
    expect(left['2125']).toMatch(/2100.*missing/);
  });

  it('lists nothing for an account with a parent, an entity seeded after #717, or an account outside the entity\'s own list', async () => {
    const census = await censusRootRoleAccounts(a.tenantId);
    const entities = new Set([...census.fixable, ...census.leftAlone].map((r) => r.entityId));
    expect(entities.has(afterSeed.entityId)).toBe(false);
    expect(census.fixable.map((r) => r.code)).not.toContain('1130');

    // The other tenant: only its own list, and never in tenant A's census.
    expect(entities.has(us.entityId)).toBe(false);
    const usCensus = await censusRootRoleAccounts(us.tenantId);
    expect(usCensus.fixable.map((r) => `${r.code} → ${r.parentCode}`)).toEqual(['1150 → 1100']);
    expect(usCensus.leftAlone).toEqual([]);
  });

  it('with --aplicar each one hangs from its header with an audit row, balances stay, and a second run lists nothing', async () => {
    const ledgerBefore = await ledgerOf(a.entityId);
    const census = await censusRootRoleAccounts(a.tenantId);
    const rows = census.fixable.filter((r) => r.entityId === a.entityId);
    const actors = await actoresPorInquilino([a.tenantId]);

    // Interrupted after the first one: the next run picks up the rest.
    const first = await rehangRootRoleAccounts(rows.slice(0, 1), actors);
    expect(first).toEqual({ rehung: 1, failures: [] });
    const resumed = (await censusRootRoleAccounts(a.tenantId)).fixable.filter((r) => r.entityId === a.entityId);
    expect(resumed).toHaveLength(rows.length - 1);
    const rest = await rehangRootRoleAccounts(resumed, actors);
    expect(rest).toEqual({ rehung: rows.length - 1, failures: [] });

    const codes = rows.map((r) => r.code);
    expect(await parentOf(a.entityId, codes)).toEqual(Object.fromEntries(codes.map((c) => [c, TARGET[c]])));
    // The trigger of 001 recomputes the level the Anexo 24 chart declares.
    const levels = await query<{ code: string; ok: boolean }>(
      `SELECT a.code, a.account_level = p.account_level + 1 AS ok
         FROM accounts a JOIN accounts p ON p.id = a.parent_id
        WHERE a.entity_id = $1 AND a.code = ANY($2::text[])`,
      [a.entityId, codes]
    );
    expect(levels.rows.filter((l) => !l.ok)).toEqual([]);

    const audit = await query<{ entity_id: string; old_values: Record<string, unknown>; new_values: Record<string, unknown> }>(
      `SELECT entity_id, old_values, new_values FROM audit_log
        WHERE tenant_id = $1 AND legal_entity_id = $2 AND action = 'update' AND entity_type = 'account'`,
      [a.tenantId, a.entityId]
    );
    expect(audit.rows).toHaveLength(rows.length);
    const r1135 = rows.find((r) => r.code === '1135');
    const a1135 = audit.rows.find((x) => x.entity_id === r1135?.accountId);
    expect(a1135?.old_values).toMatchObject({ parent_id: null, parent_code: null });
    expect(a1135?.new_values).toMatchObject({ parent_id: a.cuentas['1100'], parent_code: '1100' });

    // A row that changed since the census is reported and not written.
    const stale = await rehangRootRoleAccounts(rows.slice(0, 1), actors);
    expect(stale.rehung).toBe(0);
    expect(stale.failures[0]).toMatch(rows[0].code);

    expect((await censusRootRoleAccounts(a.tenantId)).fixable.filter((r) => r.entityId === a.entityId)).toEqual([]);
    expect(await ledgerOf(a.entityId)).toEqual(ledgerBefore);
    const posted = await query<{ n: string }>(
      `SELECT count(*) AS n FROM journal_entry_lines WHERE journal_entry_id = $1`, [postedEntryId]
    );
    expect(posted.rows[0].n).toBe('2');
  });
});
