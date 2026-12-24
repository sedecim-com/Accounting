import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Command } from 'commander';
import { query, getClient, closeDatabase } from '../../src/database/connection.js';
import {
  getPolicy,
  resolvePolicy,
  dismissPolicy,
  reopenPolicy,
  seedPolicies,
} from '../../src/services/policy/policy-service.js';
import { POLICY_CATALOG } from '../../src/services/policy/pending-catalog.js';
import { registerPendingCommands } from '../../src/cli/pending-command.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-324 part 2 (J0.3, #123), against Postgres.
//
// Part 1 taught the readers the tenant x jurisdiction link; nothing could
// write it, because migration 017's two unique indexes left one row per key
// at tenant scope. Migration 350 replaces them by their equivalents with the
// jurisdiction, and the writers take one: `pending define|dismiss|reopen
// --jurisdiction <code>` and `resolvePolicy({ tenantId, jurisdiction })`.
// ============================================================

const KEY = 'destino_del_resultado_del_ejercicio';
const MIGRATION = path.join(
  process.cwd(),
  'src/database/migrations/350_a_tenant_answers_the_panel_once_per_jurisdiction.sql'
);

let mx: Fixture;
let us: Fixture;
let reviewer: string;

const plain = { dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s };

/** Runs `mnemosine pending ...` for real and returns what it printed, its errors and its exit code. */
async function pending(argv: string[]) {
  let exitCode: number | undefined;
  const errs: unknown[] = [];
  const out: string[] = [];
  const logOriginal = console.log;
  console.log = (...a: unknown[]) => {
    out.push(a.map(String).join(' '));
  };
  try {
    const p = new Command('mnemosine');
    p.exitOverride();
    registerPendingCommands(p, {
      color: plain,
      colorErr: { dim: (s) => s, red: (s) => s },
      shutdown: (async (c: number) => {
        exitCode = c;
      }) as unknown as (code: number) => Promise<never>,
      reportError: (e: unknown) => {
        errs.push(e);
      },
      ask: async () => null,
    });
    const who = ['define', 'dismiss', 'reopen'].includes(argv[0]) ? ['--user', reviewer] : [];
    await p.parseAsync(['node', 'mnemosine', 'pending', ...argv, ...who]);
  } finally {
    console.log = logOriginal;
  }
  return { exitCode, out: out.join('\n'), err: errs.map(String).join('\n') };
}

/** The tenant-scope row of a key for one jurisdiction (NULL: the universal one). */
async function tenantRow(key: string, jurisdiction: string | null) {
  const r = await query<{ status: string; resolved_value: string | null }>(
    `SELECT status, resolved_value FROM policy_decisions
      WHERE tenant_id = $1 AND key = $2 AND entity_id IS NULL AND jurisdiction IS NOT DISTINCT FROM $3`,
    [mx.tenantId, key, jurisdiction]
  );
  return r.rows[0];
}

const entityRows = async (): Promise<number> =>
  Number(
    (
      await query<{ n: string }>(
        'SELECT count(*)::text AS n FROM policy_decisions WHERE tenant_id = $1 AND entity_id IS NOT NULL',
        [mx.tenantId]
      )
    ).rows[0].n
  );

beforeAll(async () => {
  mx = await crearInquilino('MNE-001-324 part 2 · writers by jurisdiction');
  us = await crearEntidadHermana(mx, 'Delaware sister');
  await query(
    `UPDATE legal_entities
        SET incorporation_country = 'US', accounting_standard = 'us_gaap', functional_currency = 'USD'
      WHERE id = $1`,
    [us.entityId]
  );
  reviewer = `it-${mx.userId.slice(0, 8)}@example.test`;
  await seedPolicies({ tenantId: mx.tenantId });
});

afterAll(async () => {
  await closeDatabase();
});

describe('migration 350: the uniqueness of a tenant answer includes its jurisdiction', () => {
  it('replaces the two indexes of 017 by their equivalents with the jurisdiction', async () => {
    const r = await query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'policy_decisions' ORDER BY indexname COLLATE "C"`
    );
    const names = r.rows.map((x) => x.indexname);
    expect(names).not.toContain('uq_policy_tenant_scope');
    expect(names).not.toContain('uq_policy_entity_scope');
    const def = (n: string) => r.rows.find((x) => x.indexname === n)?.indexdef ?? '';
    expect(def('uq_policy_tenant_jurisdiction_scope')).toMatch(
      /UNIQUE INDEX .* \(tenant_id, key, COALESCE\(jurisdiction, '--'::bpchar\)\) WHERE \(entity_id IS NULL\)/
    );
    expect(def('uq_policy_entity_jurisdiction_scope')).toMatch(
      /UNIQUE INDEX .* \(tenant_id, entity_id, key, COALESCE\(jurisdiction, '--'::bpchar\)\) WHERE \(entity_id IS NOT NULL\)/
    );
  });

  it('on a panel already in use, changes no row and no resolution, and a second run does nothing', async () => {
    // The database of the suite is migrated. The state before 350 is rebuilt
    // inside one transaction, which is rolled back: 017's two indexes back in
    // place of 350's, and a panel with every kind of row 017 allowed — seeded,
    // answered by the tenant, answered by one entity.
    const client = await getClient();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM policy_decisions WHERE jurisdiction IS NOT NULL');
      await client.query('DROP INDEX uq_policy_tenant_jurisdiction_scope');
      await client.query('DROP INDEX uq_policy_entity_jurisdiction_scope');
      await client.query(
        'CREATE UNIQUE INDEX uq_policy_tenant_scope ON policy_decisions (tenant_id, key) WHERE entity_id IS NULL'
      );
      await client.query(
        'CREATE UNIQUE INDEX uq_policy_entity_scope ON policy_decisions (tenant_id, entity_id, key) WHERE entity_id IS NOT NULL'
      );
      await client.query(
        `UPDATE policy_decisions SET status = 'resolved', resolved_value = default_value, resolved_by = 'test', resolved_at = NOW()
          WHERE tenant_id = $1 AND entity_id IS NULL AND key = ANY($2)`,
        [mx.tenantId, POLICY_CATALOG.slice(0, 40).map((s) => s.key)]
      );
      await client.query(
        `INSERT INTO policy_decisions (tenant_id, entity_id, key, category, question, impact, options, default_value,
                                       status, resolved_value, resolved_by, resolved_at, source)
         SELECT tenant_id, $2::uuid, key, category, question, impact, options, default_value,
                'resolved', 'directo_a_acumulados', 'test', NOW(), 'test'
           FROM policy_decisions WHERE tenant_id = $1 AND entity_id IS NULL AND key = $3`,
        [mx.tenantId, us.entityId, KEY]
      );

      const snapshot = async () =>
        (
          await client.query<{ h: string; n: string }>(
            `SELECT md5(string_agg(p::text, '|' ORDER BY p.id)) AS h, count(*)::text AS n FROM policy_decisions p`
          )
        ).rows[0];
      const resolutions = async () => {
        const out: string[] = [];
        for (const entityId of [mx.entityId, us.entityId]) {
          for (const spec of POLICY_CATALOG) {
            const p = await getPolicy({ tenantId: mx.tenantId, entityId }, spec.key, client);
            out.push(`${entityId}:${spec.key}=${p.value}/${p.link}`);
          }
        }
        return out;
      };

      const before = await snapshot();
      const readBefore = await resolutions();
      expect(Number(before.n)).toBeGreaterThan(POLICY_CATALOG.length);

      const sql = fs.readFileSync(MIGRATION, 'utf-8');
      await client.query(sql);
      expect(await snapshot()).toEqual(before);
      expect(await resolutions()).toEqual(readBefore);

      await client.query(sql);
      expect(await snapshot()).toEqual(before);
      const left = await client.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'policy_decisions' AND indexname LIKE 'uq_policy_%'
          ORDER BY indexname COLLATE "C"`
      );
      expect(left.rows.map((x) => x.indexname)).toEqual([
        'uq_policy_entity_jurisdiction_scope',
        'uq_policy_tenant_jurisdiction_scope',
      ]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('a tenant holds one universal answer and one per jurisdiction, and never two of the same', async () => {
    const key = 'politica_dos_jurisdicciones';
    const put = (jurisdiction: string | null) =>
      query(
        `INSERT INTO policy_decisions (tenant_id, entity_id, key, category, question, impact, options, default_value, jurisdiction, source)
         VALUES ($1, NULL, $2, 'contable', 'q', 'i', '[]'::jsonb, 'x', $3, 'test')`,
        [mx.tenantId, key, jurisdiction]
      );
    try {
      await put(null);
      await put('MX');
      await put('US');
      await expect(put('US')).rejects.toThrow(/duplicate key/i);
      await expect(put(null)).rejects.toThrow(/duplicate key/i);
    } finally {
      await query('DELETE FROM policy_decisions WHERE tenant_id = $1 AND key = $2', [mx.tenantId, key]);
    }
  });
});

describe('the acceptance: one tenant answers a key differently for its MX and its US entities', () => {
  it('each entity resolves its own answer through the tenant x jurisdiction link, with no entity row', async () => {
    // Each answer is the opposite of its jurisdiction's default, so only the
    // tenant x jurisdiction row can produce it.
    const m = await pending(['define', KEY, 'directo_a_acumulados', '--jurisdiction', 'MX', '--entity', mx.entityId]);
    expect(m.err).toBe('');
    expect(m.exitCode).toBe(0);
    const u = await pending(['define', KEY, 'dos_pasos_hasta_asamblea', '--jurisdiction', 'us', '--entity', us.entityId]);
    expect(u.err).toBe('');
    expect(u.exitCode).toBe(0);

    expect(await getPolicy({ tenantId: mx.tenantId, entityId: mx.entityId }, KEY)).toMatchObject({
      value: 'directo_a_acumulados', defined: true, link: 'tenant_jurisdiction', jurisdiction: 'MX',
    });
    expect(await getPolicy({ tenantId: mx.tenantId, entityId: us.entityId }, KEY)).toMatchObject({
      value: 'dos_pasos_hasta_asamblea', defined: true, link: 'tenant_jurisdiction', jurisdiction: 'US',
    });
    expect(await entityRows()).toBe(0);
    // The universal answer was not touched, and a tenant read still gets it.
    expect(await tenantRow(KEY, null)).toEqual({ status: 'pending', resolved_value: null });
    expect(await getPolicy({ tenantId: mx.tenantId }, KEY)).toMatchObject({
      value: 'dos_pasos_hasta_asamblea', defined: false, link: 'universal_default',
    });
  });

  it('refuses a jurisdiction that is not the entity it is previewed on, and one it does not know', async () => {
    const other = await pending(['define', KEY, 'directo_a_acumulados', '--jurisdiction', 'US', '--entity', mx.entityId]);
    expect(other.exitCode).toBe(2);
    expect(other.err).toMatch(/--jurisdiction US/);
    const unknown = await pending(['reopen', KEY, '--jurisdiction', 'CA', '--entity', mx.entityId]);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.err).toMatch(/CA/);
    expect(await tenantRow(KEY, 'US')).toEqual({ status: 'resolved', resolved_value: 'dos_pasos_hasta_asamblea' });
  });
});

describe('every writer acts on the one scope it names', () => {
  it('a tenant write with no jurisdiction moves only the universal row', async () => {
    await resolvePolicy({ tenantId: mx.tenantId }, KEY, 'dos_pasos_hasta_asamblea', 'test');
    expect(await tenantRow(KEY, null)).toEqual({ status: 'resolved', resolved_value: 'dos_pasos_hasta_asamblea' });
    expect(await tenantRow(KEY, 'MX')).toEqual({ status: 'resolved', resolved_value: 'directo_a_acumulados' });
    expect((await getPolicy({ tenantId: mx.tenantId, entityId: mx.entityId }, KEY)).value).toBe('directo_a_acumulados');
  });

  it('reopen and dismiss by jurisdiction move that row and no other', async () => {
    const r = await pending(['reopen', KEY, '--jurisdiction', 'US', '--entity', us.entityId]);
    expect(r.err).toBe('');
    expect(await tenantRow(KEY, 'US')).toEqual({ status: 'pending', resolved_value: null });
    expect(await tenantRow(KEY, 'MX')).toEqual({ status: 'resolved', resolved_value: 'directo_a_acumulados' });
    expect(await tenantRow(KEY, null)).toEqual({ status: 'resolved', resolved_value: 'dos_pasos_hasta_asamblea' });
    // Pending for the US: its entities read the default of their jurisdiction again.
    expect(await getPolicy({ tenantId: mx.tenantId, entityId: us.entityId }, KEY)).toMatchObject({
      value: 'directo_a_acumulados', defined: false, link: 'jurisdiction_default',
    });

    await dismissPolicy({ tenantId: mx.tenantId, jurisdiction: 'US' }, KEY, 'test');
    expect((await tenantRow(KEY, 'US')).status).toBe('dismissed');
    expect(await tenantRow(KEY, 'MX')).toEqual({ status: 'resolved', resolved_value: 'directo_a_acumulados' });
    expect(await entityRows()).toBe(0);
  });

  it('a reopen by jurisdiction starts from the universal answer, so the first write is the only change', async () => {
    const key = 'fuente_tipo_cambio';
    await resolvePolicy({ tenantId: mx.tenantId }, key, 'dof', 'test');
    // No US row yet: reopening for the US copies the universal answer, then reopens the copy.
    await reopenPolicy({ tenantId: mx.tenantId, jurisdiction: 'US' }, key, 'it@example.test');
    expect(await tenantRow(key, 'US')).toEqual({ status: 'pending', resolved_value: null });
    expect(await tenantRow(key, null)).toEqual({ status: 'resolved', resolved_value: 'dof' });
    await resolvePolicy({ tenantId: mx.tenantId, jurisdiction: 'US' }, key, 'manual', 'test');
    expect((await getPolicy({ tenantId: mx.tenantId, entityId: us.entityId }, key)).value).toBe('manual');
    expect((await getPolicy({ tenantId: mx.tenantId, entityId: mx.entityId }, key)).value).toBe('dof');
  });

  it("an entity's own row starts from the row it reads: the tenant x jurisdiction one", async () => {
    // The US row of KEY is dismissed (pending-free) and the universal one is
    // resolved. Reopen the US row: the US entity now reads a PENDING row,
    // while the universal one stays resolved. An answer of the entity must
    // copy what it reads, the pending US row, and then resolve it.
    await reopenPolicy({ tenantId: mx.tenantId, jurisdiction: 'US' }, KEY, 'it@example.test');
    await resolvePolicy({ tenantId: mx.tenantId, entityId: us.entityId }, KEY, 'dos_pasos_hasta_asamblea', 'test');
    expect(await getPolicy({ tenantId: mx.tenantId, entityId: us.entityId }, KEY)).toMatchObject({
      value: 'dos_pasos_hasta_asamblea', link: 'entity',
    });
    expect(await tenantRow(KEY, 'US')).toEqual({ status: 'pending', resolved_value: null });
    expect(await entityRows()).toBe(1);
  });
});
