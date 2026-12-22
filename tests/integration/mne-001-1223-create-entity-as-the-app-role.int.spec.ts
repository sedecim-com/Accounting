import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { closeDatabase } from '../../src/database/connection.js';
import { createEntity } from '../../src/services/entity/entity-service.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1223 (#1293) · THE FIRST ENTITY IS CREATED UNDER THE APP'S ROLE
//
// `mnemosine init`, run as mnemosine_app on a database with no tenant, created
// the tenant and then stopped at the policy of `organizations`: nothing had
// told the transaction which tenant it was writing for. The same happened with
// one tenant and no --tenant. createEntity now sets it on its own transaction.
//
// The role is a NOLOGIN probe without BYPASSRLS taken with SET LOCAL ROLE, as in
// tenant-isolation.int.spec.ts; every case rolls back. The whole command, as
// mnemosine_app and from an installed build, is run by scripts/smoke-dist.sh.
// ============================================================

const PROBE = 'mnemosine_rls_probe_1223';

let admin: pg.Client;
let a: Fixture;
let b: Fixture;

beforeAll(async () => {
  a = await crearInquilino('MNE-001-1223 A');
  b = await crearInquilino('MNE-001-1223 B');
  admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE ROLE ${PROBE} NOLOGIN NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA public TO ${PROBE}`);
  await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${PROBE}`);
  await admin.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${PROBE}`);
}, 180_000);

afterAll(async () => {
  // A role belongs to the cluster and outlives the suite's database.
  await admin?.query(`DROP OWNED BY ${PROBE}`).catch(() => undefined);
  await admin?.query(`DROP ROLE IF EXISTS ${PROBE}`).catch(() => undefined);
  await admin?.end();
  await closeDatabase();
});

const COMPANY = { name: 'Despacho Nuevo', taxId: 'XAXX010101000', country: 'MX' as const };

/** Runs `act` as the probe, in a transaction that rolls back, with or without a tenant already set. */
async function asProbe<T>(context: string | null, act: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  await admin.query('BEGIN');
  try {
    if (context) await admin.query('SELECT set_config($1, $2, true)', ['app.current_tenant', context]);
    await admin.query(`SET LOCAL ROLE ${PROBE}`);
    return await act(admin as unknown as pg.PoolClient);
  } finally {
    await admin.query('ROLLBACK');
  }
}

/** The suite's database has other tenants; this client sees the list a new installation has: none. */
const newInstallation = (client: pg.PoolClient): pg.PoolClient =>
  ({
    query: (sql: string, params?: unknown[]) =>
      /FROM public\.tenants ORDER BY/.test(sql) ? Promise.resolve({ rows: [], rowCount: 0 }) : client.query(sql, params),
  }) as unknown as pg.PoolClient;

describe('MNE-001-1223 · createEntity under a role subject to the policies', () => {
  it('on a new installation it creates the tenant, the organization, the entity and its chart', async () => {
    const seen = await asProbe(null, async (client) => {
      const created = await createEntity(COMPANY, { client: newInstallation(client) });
      const { rows } = await client.query<{ tenant_id: string; accounts: string; roles: string }>(
        `SELECT tenant_id, (SELECT count(*)::text FROM accounts WHERE entity_id = e.id) AS accounts,
                (SELECT count(*)::text FROM account_roles WHERE entity_id = e.id) AS roles
           FROM legal_entities e`
      );
      return { created, rows };
    });
    // Only the new tenant's entity is in sight: the policies are on, not bypassed.
    expect(seen.rows).toHaveLength(1);
    expect(seen.rows[0].tenant_id).toBe(seen.created.tenantId);
    expect(Number(seen.rows[0].accounts)).toBeGreaterThan(0);
    expect(Number(seen.rows[0].roles)).toBeGreaterThan(0);
  }, 60_000);

  it('for a tenant that is named and not set on the connection', async () => {
    const created = await asProbe(null, (client) =>
      createEntity({ ...COMPANY, taxId: 'EKU9003173C9', tenantId: a.tenantId }, { client })
    );
    expect(created.tenantId).toBe(a.tenantId);
  }, 60_000);

  it('a tax id that tenant already has is seen, and refused as a duplicate', async () => {
    await expect(
      asProbe(null, (client) => createEntity({ ...COMPANY, tenantId: a.tenantId }, { client }))
    ).rejects.toMatchObject({ statusCode: 409 });
  }, 60_000);

  it('a caller already scoped to one tenant cannot create in another: the policy refuses it', async () => {
    await expect(
      asProbe(a.tenantId, (client) => createEntity({ ...COMPANY, taxId: 'EKU9003173C9', tenantId: b.tenantId }, { client }))
    ).rejects.toMatchObject({ code: '42501' });
  }, 60_000);
});
