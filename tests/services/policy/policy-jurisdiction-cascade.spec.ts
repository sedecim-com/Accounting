import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => {
  const query = vi.fn();
  // One client, whose statements land in the same list, in the order they ran.
  return { query, withTransaction: <T>(work: (client: unknown) => T): T => work({ query }) };
});

import {
  getPolicy,
  listPolicies,
  policyWording,
  defaultIn,
  resolvePolicy,
  dismissPolicy,
  reopenPolicy,
} from '../../../src/services/policy/policy-service.js';
import {
  POLICY_CATALOG,
  getPolicySpec,
  policyAppliesIn,
  specIn,
  type PolicySpec,
} from '../../../src/services/policy/pending-catalog.js';
import { policyTextKey, specWording } from '../../../src/services/policy/policy-text-key.js';
import { jurisdictionOf, sqlFiscalJurisdiction } from '../../../src/services/jurisdiction/jurisdiction.js';
import { query } from '../../../src/database/connection.js';

const mockQuery = query as unknown as Mock;

// ============================================================
// MNE-001-324 (J0.3 1/2, #123): the panel's catalog knows of jurisdictions
// and `getPolicy` resolves through five links:
//
//   entity > tenant x jurisdiction > tenant > jurisdiction default > universal default
//
// The database is mocked here: what these tests hold is the catalog, the
// order in which a returned row and the two code defaults are weighed, and
// that one policy read is still one query. The rows themselves, and the SQL
// that picks them, are held against Postgres in
// tests/integration/mne-001-324-policy-jurisdiction-cascade.int.spec.ts.
// ============================================================

const KEY = 'destino_del_resultado_del_ejercicio';

/** What the one query returns: the asked jurisdiction, and the chosen row or nulls. */
function answer(asked: string | null, row: Record<string, unknown> | null = null) {
  const empty = {
    id: null, key: null, category: null, question: null, impact: null, options: null,
    default_value: null, default_rationale: null, status: null, resolved_value: null,
    resolved_by: null, resolved_at: null, resolution_notes: null, priority: null,
    entity_id: null, jurisdiction: null,
  };
  const seeded = {
    id: 'p1', key: KEY, category: 'contable', question: 'seeded question', impact: 'seeded impact',
    options: [], default_value: 'dos_pasos_hasta_asamblea', default_rationale: 'seeded rationale',
    status: 'pending', resolved_value: null, resolved_by: null, resolved_at: null,
    resolution_notes: null, priority: 25, entity_id: null, jurisdiction: null,
  };
  return { rows: [{ ...(row ? { ...seeded, ...row } : empty), asked_jurisdiction: asked }], rowCount: 1 };
}

const sql = (): string => String(mockQuery.mock.calls[0][0]).replace(/\s+/g, ' ');

beforeEach(() => {
  mockQuery.mockReset();
});

describe('PolicySpec.jurisdictions: the catalog declares what differs by country', () => {
  it('the year result goes straight to retained earnings in the United States, by default', () => {
    const spec = getPolicySpec(KEY) as PolicySpec;
    expect(spec.defaultValue).toBe('dos_pasos_hasta_asamblea');
    expect(spec.jurisdictions?.US?.defaultValue).toBe('directo_a_acumulados');
    expect(specIn(spec, 'US').defaultValue).toBe('directo_a_acumulados');
    expect(specIn(spec, 'MX').defaultValue).toBe('dos_pasos_hasta_asamblea');
    // Without a jurisdiction the spec is the universal one, the same object.
    expect(specIn(spec, null)).toBe(spec);
  });

  it('a jurisdiction default is one of the options of its key', () => {
    for (const spec of POLICY_CATALOG) {
      for (const [code, override] of Object.entries(spec.jurisdictions ?? {})) {
        if (override.defaultValue === undefined || spec.dominio) continue;
        expect(
          specIn(spec, code).options.map((o) => o.value),
          `${spec.key} in ${code} defaults to a value it does not offer`,
        ).toContain(override.defaultValue);
      }
    }
  });

  it('no key changes its default for a Mexican entity', () => {
    // The rule of this task: an existing entity resolves what it resolved
    // unless a jurisdiction default says otherwise, in the open. Mexico is the
    // jurisdiction every existing book was kept in, so a Mexican default that
    // differs from the universal one must be added to this list by name.
    const movedOnPurpose: string[] = [];
    const moved = POLICY_CATALOG.filter((spec) => specIn(spec, 'MX').defaultValue !== spec.defaultValue)
      .map((spec) => spec.key);
    expect(moved).toEqual(movedOnPurpose);
    expect(POLICY_CATALOG.length).toBeGreaterThanOrEqual(108);
  });

  it('a key applies everywhere unless its override says it does not', () => {
    const spec = getPolicySpec(KEY) as PolicySpec;
    expect(policyAppliesIn(spec, 'US')).toBe(true);
    expect(policyAppliesIn(spec, 'MX')).toBe(true);
    const mexicanOnly: PolicySpec = { ...spec, jurisdictions: { US: { applies: false } } };
    expect(policyAppliesIn(mexicanOnly, 'US')).toBe(false);
    expect(policyAppliesIn(mexicanOnly, 'MX')).toBe(true);
    // A read without a jurisdiction is the tenant's, and the tenant sees every key.
    expect(policyAppliesIn(mexicanOnly, null)).toBe(true);
  });

  it('the text of an override lives under its own key, and only the overridden fields move', () => {
    const spec = getPolicySpec(KEY) as PolicySpec;
    expect(policyTextKey(spec.textKey, 'rationale', 'US')).toBe('policy.year_result_destination.us.rationale');
    const echo = (key: string): string => key;
    const us = specWording(spec, echo, 'US');
    expect(us.defaultRationale).toBe('policy.year_result_destination.us.rationale');
    expect(us.whatIDo).toBe('policy.year_result_destination.us.what');
    expect(us.ifSkipped).toBe('policy.year_result_destination.us.if_skipped');
    // The question is the same question in both countries.
    expect(us.question).toBe('policy.year_result_destination.question');
    const mx = specWording(spec, echo, 'MX');
    expect(mx.defaultRationale).toBe('policy.year_result_destination.rationale');
    expect(specWording(spec, echo)).toEqual(mx);
  });

  it('the English wording of a US read is the override, not the Mexican rationale', () => {
    const row = { key: KEY, question: '', impact: '', options: [], default_rationale: null };
    const us = policyWording({ ...row, asked_jurisdiction: 'US' });
    expect(us.defaultRationale).toMatch(/retained earnings/i);
    expect(us.defaultRationale).not.toMatch(/LGSM/);
    expect(policyWording(row).defaultRationale).toMatch(/LGSM/);
  });
});

describe('the fiscal jurisdiction, in SQL, for the query that resolves a policy', () => {
  it('refuses an alias that is not an identifier', () => {
    expect(() => sqlFiscalJurisdiction('le; DROP TABLE x')).toThrow(/alias/i);
  });

  it('names the same two codes jurisdictionOf does', () => {
    const fragment = sqlFiscalJurisdiction('le');
    expect(fragment).toContain("'US'");
    expect(fragment).toContain("'MX'");
    expect(jurisdictionOf({ incorporation_country: 'usa' }).fiscal).toBe('US');
    expect(fragment).toContain("'USA'");
  });
});

describe('getPolicy: five links, one query', () => {
  it('reads the entity jurisdiction and the row in ONE round trip', async () => {
    mockQuery.mockResolvedValue(answer('US'));
    await getPolicy({ tenantId: 't1', entityId: 'e1' }, KEY);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(sql()).toContain('FROM legal_entities ent');
    expect(sql()).toContain('ent.id = $3::uuid AND ent.tenant_id = $1');
    expect(mockQuery.mock.calls[0][1]).toEqual(['t1', KEY, 'e1', null]);
  });

  it('link 5, the universal default: a Mexican entity with no row', async () => {
    mockQuery.mockResolvedValue(answer('MX'));
    const p = await getPolicy({ tenantId: 't1', entityId: 'e1' }, KEY);
    expect(p).toMatchObject({
      value: 'dos_pasos_hasta_asamblea', defined: false, link: 'universal_default', jurisdiction: null,
    });
  });

  it('link 4, the jurisdiction default: a US entity with no row', async () => {
    mockQuery.mockResolvedValue(answer('US'));
    const p = await getPolicy({ tenantId: 't1', entityId: 'e1' }, KEY);
    expect(p).toMatchObject({
      value: 'directo_a_acumulados', defined: false, link: 'jurisdiction_default', jurisdiction: 'US',
    });
    expect(p.rationale).toMatch(/retained earnings/i);
  });

  it('link 4 also over a seeded row nobody answered: its default is a copy of the universal one', async () => {
    mockQuery.mockResolvedValue(answer('US', {}));
    const p = await getPolicy({ tenantId: 't1', entityId: 'e1' }, KEY);
    expect(p).toMatchObject({ value: 'directo_a_acumulados', defined: false, link: 'jurisdiction_default' });
    // The same seeded row, read for a Mexican entity, answers what it answered.
    mockQuery.mockResolvedValue(answer('MX', {}));
    const mx = await getPolicy({ tenantId: 't1', entityId: 'e2' }, KEY);
    expect(mx).toMatchObject({ value: 'dos_pasos_hasta_asamblea', defined: false, link: 'universal_default' });
  });

  it('link 3, the tenant: an answer of the firm beats the default of the country', async () => {
    mockQuery.mockResolvedValue(
      answer('US', { status: 'resolved', resolved_value: 'dos_pasos_hasta_asamblea' }),
    );
    const p = await getPolicy({ tenantId: 't1', entityId: 'e1' }, KEY);
    expect(p).toMatchObject({ value: 'dos_pasos_hasta_asamblea', defined: true, link: 'tenant', jurisdiction: null });
  });

  it('link 2, tenant x jurisdiction', async () => {
    mockQuery.mockResolvedValue(
      answer('US', { status: 'resolved', resolved_value: 'dos_pasos_hasta_asamblea', jurisdiction: 'US' }),
    );
    const p = await getPolicy({ tenantId: 't1', entityId: 'e1' }, KEY);
    expect(p).toMatchObject({ defined: true, link: 'tenant_jurisdiction', jurisdiction: 'US' });
  });

  it('link 1, the entity', async () => {
    mockQuery.mockResolvedValue(
      answer('US', { status: 'resolved', resolved_value: 'dos_pasos_hasta_asamblea', entity_id: 'e1' }),
    );
    const p = await getPolicy({ tenantId: 't1', entityId: 'e1' }, KEY);
    expect(p).toMatchObject({ defined: true, link: 'entity' });
  });

  it('a tenant read, with no entity and no jurisdiction, stays universal', async () => {
    mockQuery.mockResolvedValue(answer(null));
    const p = await getPolicy({ tenantId: 't1' }, KEY);
    expect(p).toMatchObject({ value: 'dos_pasos_hasta_asamblea', link: 'universal_default', jurisdiction: null });
  });

  it('a key the catalog does not have and no row has still throws', async () => {
    mockQuery.mockResolvedValue(answer('US'));
    await expect(getPolicy({ tenantId: 't1', entityId: 'e1' }, 'no_such_key')).rejects.toThrow(/does not exist/);
  });
});

describe('the listing shows the default the books run on', () => {
  it('defaultIn: the jurisdiction default wins over the seeded copy, and only where one is declared', () => {
    expect(defaultIn(KEY, 'dos_pasos_hasta_asamblea', 'US')).toBe('directo_a_acumulados');
    expect(defaultIn(KEY, 'dos_pasos_hasta_asamblea', 'MX')).toBe('dos_pasos_hasta_asamblea');
    expect(defaultIn(KEY, 'dos_pasos_hasta_asamblea', null)).toBe('dos_pasos_hasta_asamblea');
    // A seeded default from an older catalog keeps governing a key with no override.
    expect(defaultIn('cotejo_umbral_confianza', '12345', 'US')).toBe('12345');
    expect(defaultIn('retired_key', null, 'US')).toBeNull();
  });

  it('listPolicies reads the jurisdiction in the same query and paints the US default', async () => {
    mockQuery.mockResolvedValue({
      rows: [{ ...answer('US', {}).rows[0] }],
      rowCount: 1,
    });
    const rows = await listPolicies({ tenantId: 't1', entityId: 'e1' });
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(sql()).toContain('FROM legal_entities ent');
    expect(rows[0].default_value).toBe('directo_a_acumulados');
    expect(rows[0].asked_jurisdiction).toBe('US');
  });
});

// MNE-001-324 part 2: the writers name one scope, the tenant x jurisdiction
// one included, and a write costs the round trips it cost before.
describe('the writers by jurisdiction', () => {
  const sqlOf = (i: number): string => String(mockQuery.mock.calls[i][0]).replace(/\s+/g, ' ');
  const KEY2 = 'fuente_tipo_cambio';

  it('a tenant x jurisdiction answer: one copy of the universal row, then one guarded UPDATE of that row only', async () => {
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
    await resolvePolicy({ tenantId: 't1', jurisdiction: 'US' }, KEY2, 'manual', 'u');
    // MNE-001-1342: the last statement of every writer is the row of its history.
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(sqlOf(2)).toMatch(/^INSERT INTO policy_decision_history /);
    expect(mockQuery.mock.calls[2][1]).toEqual(['t1', null, 'US', KEY2, 'answered', 'manual', 'u', null]);
    expect(sqlOf(0)).toMatch(/^INSERT INTO policy_decisions .*jurisdiction.* SELECT .* WHERE tenant_id = \$1 AND key = \$2 AND entity_id IS NULL AND jurisdiction IS NULL ON CONFLICT DO NOTHING$/);
    expect(mockQuery.mock.calls[0][1]).toEqual(['t1', KEY2, 'US']);
    expect(sqlOf(1)).toContain('AND (entity_id IS NOT NULL OR jurisdiction IS NOT DISTINCT FROM $7)');
    expect(mockQuery.mock.calls[1][1]).toEqual(['manual', 'u', null, 't1', KEY2, null, 'US']);
  });

  it('a universal tenant answer copies nothing and leaves every jurisdiction row out of its UPDATE', async () => {
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
    await resolvePolicy({ tenantId: 't1' }, KEY2, 'dof', 'u');
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(sqlOf(1)).toMatch(/^INSERT INTO policy_decision_history /);
    expect(sqlOf(0)).toContain('AND (entity_id IS NOT NULL OR jurisdiction IS NOT DISTINCT FROM $7)');
    expect(mockQuery.mock.calls[0][1]).toEqual(['dof', 'u', null, 't1', KEY2, null, null]);
  });

  it("an entity answer copies the row the entity reads, its jurisdiction's first, in the same statement", async () => {
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
    await resolvePolicy({ tenantId: 't1', entityId: 'e1' }, KEY2, 'dof', 'u');
    // MNE-001-1083: the first read says whose options the answer is compared with.
    expect(mockQuery).toHaveBeenCalledTimes(4);
    expect(mockQuery.mock.calls[3][1]).toEqual(['t1', 'e1', null, KEY2, 'answered', 'dof', 'u', null]);
    expect(sqlOf(0)).toMatch(/^SELECT COALESCE\(NULL::text, .* AS asked_jurisdiction$/);
    expect(sqlOf(1)).toContain('FROM legal_entities ent');
    expect(sqlOf(1)).toContain('ORDER BY jurisdiction IS NULL ASC LIMIT 1');
    expect(mockQuery.mock.calls[1][1]).toEqual(['t1', KEY2, 'e1', null]);
  });

  it('dismiss and reopen take the same scope, and their history says the default that governs from then on', async () => {
    mockQuery.mockResolvedValue({ rows: [{ default_value: 'dof', asked_jurisdiction: 'MX' }], rowCount: 1 });
    await dismissPolicy({ tenantId: 't1', jurisdiction: 'MX' }, KEY2, 'u');
    expect(sqlOf(1)).toContain('AND (entity_id IS NOT NULL OR jurisdiction IS NOT DISTINCT FROM $6)');
    expect(mockQuery.mock.calls[1][1]).toEqual(['u', null, 't1', KEY2, null, 'MX']);
    expect(mockQuery.mock.lastCall![1]).toEqual(['t1', null, 'MX', KEY2, 'dismissed', 'dof', 'u', null]);
    mockQuery.mockClear();
    await reopenPolicy({ tenantId: 't1', jurisdiction: 'MX' }, KEY2, 'it@example.test');
    expect(sqlOf(1)).toContain('AND (entity_id IS NOT NULL OR jurisdiction IS NOT DISTINCT FROM $4)');
    expect(mockQuery.mock.calls[1][1]).toEqual(['t1', KEY2, null, 'MX']);
    expect(mockQuery.mock.lastCall![1]).toEqual(['t1', null, 'MX', KEY2, 'reopened', 'dof', 'it@example.test', null]);
  });

  it('the refusal names the scope it looked in', async () => {
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    await expect(resolvePolicy({ tenantId: 't1', jurisdiction: 'US' }, KEY2, 'manual', 'u')).rejects.toThrow(/jurisdiction US/);
  });
});
