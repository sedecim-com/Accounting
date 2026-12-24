import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase } from '../../src/database/connection.js';
import { getPolicy, listPolicies, seedPolicies } from '../../src/services/policy/policy-service.js';
import { POLICY_CATALOG } from '../../src/services/policy/pending-catalog.js';
import { jurisdictionOf, sqlFiscalJurisdiction } from '../../src/services/jurisdiction/jurisdiction.js';
import { yearResultDestinationRole } from '../../src/services/accounting/period-close.js';
import { leerPanel } from '../../src/ai/tools/policy-tools.js';
import type { AgentContext } from '../../src/ai/context.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-324 (J0.3 1/2, #123), against Postgres.
//
// One tenant, two entities: a Mexican one and one of the United States. The
// acceptance is the first test: with no row at all, the two resolve a
// different `destino_del_resultado_del_ejercicio`.
//
// The second half is the rule the task was given: nothing an existing entity
// resolved may move unless a jurisdiction default says so in the open.
// `resolvedBefore` is the query `getPolicy` ran before this task, verbatim,
// with the fallback it applied; every registered key is read both ways, in
// four states of the panel.
// ============================================================

const KEY = 'destino_del_resultado_del_ejercicio';

let mx: Fixture;
let us: Fixture;

beforeAll(async () => {
  mx = await crearInquilino('MNE-001-324 · panel by jurisdiction');
  us = await crearEntidadHermana(mx, 'Delaware sister');
  await query(
    `UPDATE legal_entities
        SET incorporation_country = 'US', accounting_standard = 'us_gaap', functional_currency = 'USD'
      WHERE id = $1`,
    [us.entityId]
  );
});

afterAll(async () => {
  await closeDatabase();
});

/** `getPolicy` as it resolved on develop `3ca7fe83`: the row by scope, then `row default ?? catalog default`. */
async function resolvedBefore(entityId: string, key: string): Promise<string | undefined> {
  const r = await query<{ status: string; resolved_value: string | null; default_value: string | null }>(
    `SELECT status, resolved_value, default_value FROM policy_decisions
      WHERE tenant_id = $1 AND key = $2
        AND (entity_id IS NULL OR entity_id = $3::uuid)
        AND (jurisdiction IS NULL OR jurisdiction = $4)
      ORDER BY entity_id IS NULL ASC, jurisdiction IS NULL ASC
      LIMIT 1`,
    [mx.tenantId, key, entityId, null]
  );
  const row = r.rows[0];
  if (row?.status === 'resolved' && row.resolved_value !== null) return row.resolved_value;
  return row?.default_value ?? POLICY_CATALOG.find((s) => s.key === key)?.defaultValue;
}

/** Every key whose value differs between the old resolver and the new one, for one entity. */
async function moved(entityId: string): Promise<string[]> {
  const out: string[] = [];
  for (const spec of POLICY_CATALOG) {
    const before = await resolvedBefore(entityId, spec.key);
    const after = await getPolicy({ tenantId: mx.tenantId, entityId }, spec.key).then(
      (p) => p.value,
      // MNE-001-1276: an answer the entity's jurisdiction does not have stops the read.
      (e: { code?: string }) => { if (e.code !== 'POLICY_VALUE_UNKNOWN') throw e; return 'stops'; }
    );
    if (before !== after) out.push(`${spec.key}: ${before} -> ${after}`);
  }
  return out;
}

const rowsOfTenant = async (): Promise<number> =>
  Number(
    (await query<{ n: string }>('SELECT count(*)::text AS n FROM policy_decisions WHERE tenant_id = $1', [mx.tenantId]))
      .rows[0].n
  );

describe('the acceptance: two entities of one tenant, no row at all', () => {
  it('the Mexican one waits for the shareholders, the US one goes straight to retained earnings', async () => {
    expect(await rowsOfTenant()).toBe(0);

    const m = await getPolicy({ tenantId: mx.tenantId, entityId: mx.entityId }, KEY);
    const u = await getPolicy({ tenantId: mx.tenantId, entityId: us.entityId }, KEY);

    expect(m).toMatchObject({ value: 'dos_pasos_hasta_asamblea', defined: false, link: 'universal_default', jurisdiction: null });
    expect(u).toMatchObject({ value: 'directo_a_acumulados', defined: false, link: 'jurisdiction_default', jurisdiction: 'US' });
    // What the year-end close does with each answer: the roles seeded on 3300 and 3200.
    expect(yearResultDestinationRole(m.value)).toBe('resultado_del_ejercicio');
    expect(yearResultDestinationRole(u.value)).toBe('resultados_acumulados');
    expect(await rowsOfTenant()).toBe(0);
  });

  it('nobody passes the jurisdiction by hand, and a caller that does is believed', async () => {
    const asMexican = await getPolicy({ tenantId: mx.tenantId, entityId: us.entityId, jurisdiction: 'MX' }, KEY);
    expect(asMexican.value).toBe('dos_pasos_hasta_asamblea');
    // A tenant read has no entity to ask: it stays universal.
    const tenant = await getPolicy({ tenantId: mx.tenantId }, KEY);
    expect(tenant).toMatchObject({ value: 'dos_pasos_hasta_asamblea', link: 'universal_default' });
    // An entity of another tenant, or one that does not exist, lends no jurisdiction.
    const other = await crearInquilino('MNE-001-324 · another tenant', { pais: 'US' });
    const foreign = await getPolicy({ tenantId: mx.tenantId, entityId: other.entityId }, KEY);
    expect(foreign).toMatchObject({ value: 'dos_pasos_hasta_asamblea', link: 'universal_default' });
  });
});

describe('the SQL twin of jurisdictionOf(...).fiscal answers what the TypeScript answers', () => {
  it('over every way a country reaches the column', async () => {
    const countries = ['MX', 'mx', 'US', 'us', 'CA', 'DE', '  ', '', null, 'U ', ' U'];
    for (const country of countries) {
      const r = await query<{ code: string }>(
        `SELECT ${sqlFiscalJurisdiction('le')} AS code
           FROM (SELECT $1::char(2) AS incorporation_country) le`,
        [country]
      );
      expect(r.rows[0].code, `country ${JSON.stringify(country)}`).toBe(
        jurisdictionOf({ incorporation_country: country }).fiscal
      );
    }
  });
});

describe('no resolved value moves for an existing entity, over every registered key', () => {
  // What the United States declares, in catalog order: the capitalization line
  // of the de minimis safe harbor (MNE-001-325), the three amounts with no
  // official US figure, which ask a person (MNE-001-325 part 2b), the
  // destination of the result, and the rate source, which the IRS leaves to
  // the firm, so a person sets the rate (MNE-001-325 part 2c).
  const US_MOVES = [
    'umbral_capitalizacion_mxn: 20000 -> 2500',
    'umbral_anticipado_mxn: 5000 -> 0',
    `${KEY}: dos_pasos_hasta_asamblea -> directo_a_acumulados`,
    'fuente_tipo_cambio: dof -> manual',
    'ingest_auto_post_max_monto: 10000 -> 0',
    'cotejo_monto_maximo_auto: 50000 -> preguntar',
  ];
  it('with no row: the Mexican entity moves nothing, the US one moves only what its jurisdiction declares', async () => {
    expect(await moved(mx.entityId)).toEqual([]);
    expect(await moved(us.entityId)).toEqual(US_MOVES);
  });

  it('with the panel seeded and nothing answered: the same', async () => {
    const { inserted } = await seedPolicies({ tenantId: mx.tenantId });
    expect(inserted).toBe(POLICY_CATALOG.length);
    expect(await moved(mx.entityId)).toEqual([]);
    expect(await moved(us.entityId)).toEqual(US_MOVES);

    // And the listing of each entity shows the default its books run on.
    const listed = async (entityId: string): Promise<string | null | undefined> =>
      (await listPolicies({ tenantId: mx.tenantId, entityId }, 'pending')).find((p) => p.key === KEY)?.default_value;
    expect(await listed(us.entityId)).toBe('directo_a_acumulados');
    expect(await listed(mx.entityId)).toBe('dos_pasos_hasta_asamblea');
    expect((await listPolicies({ tenantId: mx.tenantId }, 'pending')).find((p) => p.key === KEY)?.default_value).toBe(
      'dos_pasos_hasta_asamblea'
    );

    // The agent reads the same panel: for the US entity, the US default and its wording.
    const agent = (entityId: string, country: string): AgentContext => ({
      tenantId: mx.tenantId, entityId, entityName: 'x', currency: 'USD', country, accountingStandard: 'us_gaap', taxId: 'x',
    });
    const forUs = (await leerPanel(agent(us.entityId, 'US'), [KEY])).policies[0];
    expect(forUs).toMatchObject({ status: 'unanswered', value: 'directo_a_acumulados', default_value: 'directo_a_acumulados' });
    const forMx = (await leerPanel(agent(mx.entityId, 'MX'), [KEY])).policies[0];
    expect(forMx).toMatchObject({ status: 'unanswered', value: 'dos_pasos_hasta_asamblea' });
  });

  /** The one universal default the United States does not offer (MNE-001-1276): its reader stops, on neither option. */
  const US_STOPS = ['fuente_tipo_cambio: dof -> stops'];

  it('with every key answered by the firm: nothing moves for either, the tenant link beats the country default', async () => {
    // The firm answers each key with the universal default: for the US entity
    // that is the answer that DIFFERS from its jurisdiction default.
    await query(
      `UPDATE policy_decisions
          SET status = 'resolved', resolved_value = default_value, resolved_by = 'test', resolved_at = NOW()
        WHERE tenant_id = $1 AND entity_id IS NULL`,
      [mx.tenantId]
    );
    expect(await moved(mx.entityId)).toEqual([]);
    expect(await moved(us.entityId)).toEqual(US_STOPS);
    const u = await getPolicy({ tenantId: mx.tenantId, entityId: us.entityId }, KEY);
    expect(u).toMatchObject({ value: 'dos_pasos_hasta_asamblea', defined: true, link: 'tenant', jurisdiction: null });
  });

  it('with an answer of the entity on top: nothing moves, and the entity link wins', async () => {
    await query(
      `INSERT INTO policy_decisions
         (tenant_id, entity_id, key, category, question, impact, options, default_value,
          status, resolved_value, resolved_by, resolved_at, source)
       SELECT tenant_id, $2::uuid, key, category, question, impact, options, default_value,
              'resolved', 'directo_a_acumulados', 'test', NOW(), 'test'
         FROM policy_decisions WHERE tenant_id = $1 AND entity_id IS NULL AND key = $3`,
      [mx.tenantId, mx.entityId, KEY]
    );
    expect(await moved(mx.entityId)).toEqual([]);
    expect(await moved(us.entityId)).toEqual(US_STOPS);
    const m = await getPolicy({ tenantId: mx.tenantId, entityId: mx.entityId }, KEY);
    expect(m).toMatchObject({ value: 'directo_a_acumulados', defined: true, link: 'entity' });
  });
});

describe('the middle link: an answer of the tenant for one jurisdiction', () => {
  it('governs the entities of that jurisdiction, over the tenant answer, and no other', async () => {
    // A tenant row with a jurisdiction beside the universal one: what
    // migration 350 lets a tenant store.
    const key = 'fuente_tipo_cambio';
    const universal = (await getPolicy({ tenantId: mx.tenantId, entityId: mx.entityId }, key)).value;
    try {
      await query(
        `INSERT INTO policy_decisions
           (tenant_id, entity_id, key, category, question, impact, options, default_value,
            status, resolved_value, resolved_by, resolved_at, jurisdiction, source)
         VALUES ($1, NULL, $2, 'contable', 'q', 'i', '[]'::jsonb, $3,
                 'resolved', 'fed', 'test', NOW(), 'US', 'test')`,
        [mx.tenantId, key, universal]
      );
      const u = await getPolicy({ tenantId: mx.tenantId, entityId: us.entityId }, key);
      expect(u).toMatchObject({ value: 'fed', defined: true, link: 'tenant_jurisdiction', jurisdiction: 'US' });
      const m = await getPolicy({ tenantId: mx.tenantId, entityId: mx.entityId }, key);
      expect(m).toMatchObject({ value: universal, link: 'tenant', jurisdiction: null });
      // The listing of each entity follows the same row.
      const listed = async (entityId: string): Promise<string | null | undefined> =>
        (await listPolicies({ tenantId: mx.tenantId, entityId })).find((p) => p.key === key)?.resolved_value;
      expect(await listed(us.entityId)).toBe('fed');
      expect(await listed(mx.entityId)).toBe(universal);
    } finally {
      await query(`DELETE FROM policy_decisions WHERE tenant_id = $1 AND key = $2 AND jurisdiction = 'US'`, [
        mx.tenantId,
        key,
      ]);
    }
  });
});
