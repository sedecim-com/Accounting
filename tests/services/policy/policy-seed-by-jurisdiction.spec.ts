import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
}));

import * as policyService from '../../../src/services/policy/policy-service.js';
import { listPolicies, resolvePolicy, seedPolicies } from '../../../src/services/policy/policy-service.js';
import { POLICY_CATALOG, getPolicySpec, policyAppliesIn } from '../../../src/services/policy/pending-catalog.js';
import { query } from '../../../src/database/connection.js';

const mockQuery = query as unknown as Mock;

// ============================================================
// MNE-001-325 (J0.3 2/2, #123): a key that does not apply in a jurisdiction
// is not seeded, listed or asked there, and `pending explain` says which of
// the five links of MNE-001-324 answers and why.
//
// The database is mocked: these tests hold the classification, the one
// statement the seed is, the listing filter and the explanation's reading of
// the rows. The rows themselves are held against Postgres in
// tests/integration/mne-001-325-policy-seed-by-jurisdiction.int.spec.ts.
// ============================================================

const sqlOf = (i: number): string => String(mockQuery.mock.calls[i][0]).replace(/\s+/g, ' ');
const mexicoOnly = (): string[] => POLICY_CATALOG.filter((s) => !policyAppliesIn(s, 'US')).map((s) => s.key);
const unitedStatesOnly = (): string[] => POLICY_CATALOG.filter((s) => !policyAppliesIn(s, 'MX')).map((s) => s.key);

beforeEach(() => {
  mockQuery.mockReset();
});

describe('the reclassification of the catalog', () => {
  it('a US entity is asked none of the REP keys, and no other key that names Mexican law', () => {
    const mx = mexicoOnly();
    const rep = POLICY_CATALOG.map((s) => s.key).filter((k) => k.startsWith('rep_'));
    expect(rep).toHaveLength(8);
    for (const k of rep) expect(mx).toContain(k);
    for (const k of [
      'diot_tercero_sin_rfc', 'anexo24_niveles_a_presentar', 'efirma_max_accesos_diarios', 'tratamiento_ieps',
      'politica_restaurantes', 'dias_aguinaldo', 'prima_vacacional_pct', 'provision_ptu_mensual',
      'imss_old_age_band_edge', 'isn_estado_que_causa', 'withholding_accounts_layout', 'census_cfdi_types',
    ]) {
      expect(mx).toContain(k);
    }
  });

  it('the keys every company needs stay universal: the amounts, the year result, how a received CFDI is booked', () => {
    for (const k of [
      'destino_del_resultado_del_ejercicio', 'zona_horaria', 'segregacion_de_funciones', 'ingest_auto_post',
      'ingest_auto_post_max_monto', 'umbral_capitalizacion_mxn', 'umbral_anticipado_mxn', 'cotejo_monto_maximo_auto',
      'catalogo_entidad_no_mexicana', 'devengo_vacaciones', 'fuente_tipo_cambio', 'base_depreciacion',
      'lineas_factura_desde', 'cfdi_periodo_cerrado', 'received_cfdi_exchange_rate',
      'fx_payment_through_other_currency_account',
    ]) {
      const spec = getPolicySpec(k);
      expect(spec && policyAppliesIn(spec, 'US'), k).toBe(true);
    }
  });

  it('89 keys are Mexican only, 63 universal, and three are of the United States only (MNE-001-979, MNE-001-977, MNE-001-981)', () => {
    expect(POLICY_CATALOG).toHaveLength(155);
    expect(mexicoOnly()).toHaveLength(89);
    expect(unitedStatesOnly()).toEqual(['us_federal_deposit_schedule', 'us_supplemental_wage_method', 'us_futa_credit_reduction_accrual']);
  });

  it('docs/jurisdicciones.md §3.3 classifies the same keys the catalog does, each once', () => {
    const doc = fs.readFileSync(path.join(process.cwd(), 'docs/jurisdicciones.md'), 'utf8');
    const from = doc.indexOf('**Reclasificación de las 155 claves.**');
    expect(from).toBeGreaterThan(0);
    const table = doc.slice(from, doc.indexOf('\n\n', doc.indexOf('\n|', from)));
    const groups = new Map<string, string[]>();
    for (const row of table.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| Grupo') && !l.startsWith('|--'))) {
      const [group, keys] = row.split(' | ');
      const name = group.replace(/^\| /, '');
      groups.set(name, [...(groups.get(name) ?? []), ...[...keys.matchAll(/`([a-z0-9_]+)`/g)].map((m) => m[1])]);
    }
    const mx = groups.get('Sólo México') ?? [];
    const us = groups.get('Sólo Estados Unidos') ?? [];
    const universal = [...groups.entries()].filter(([g]) => g.startsWith('Universal')).flatMap(([, ks]) => ks);
    expect([...mx].sort()).toEqual(mexicoOnly().sort());
    expect([...us].sort()).toEqual(unitedStatesOnly().sort());
    const all = [...mx, ...us, ...universal];
    expect(new Set(all).size).toBe(all.length);
    expect([...all].sort()).toEqual(POLICY_CATALOG.map((s) => s.key).sort());
  });
});

describe('seedPolicies: the keys of the seed jurisdictions, in one statement', () => {
  it('one INSERT over the catalog, filtered by the jurisdictions read in the same statement', async () => {
    mockQuery.mockResolvedValue({ rows: [], rowCount: 47 });
    const r = await seedPolicies({ tenantId: 't1' });
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(r.inserted).toBe(47);
    const s = sqlOf(0);
    expect(s).toContain('jsonb_to_recordset($3::jsonb)');
    expect(s).toContain('FROM legal_entities');
    expect(s).toMatch(/ON CONFLICT DO NOTHING$/);
    const [tenant, entity, catalog, jurisdiction] = mockQuery.mock.calls[0][1] as [string, null, string, null];
    expect([tenant, entity, jurisdiction]).toEqual(['t1', null, null]);
    const rows = JSON.parse(catalog) as Array<{ key: string; not_in: string[]; default_value: string }>;
    expect(rows).toHaveLength(155);
    expect(rows.find((x) => x.key === 'us_federal_deposit_schedule')?.not_in).toEqual(['MX']);
    expect(rows.find((x) => x.key === 'us_supplemental_wage_method')?.not_in).toEqual(['MX']);
    expect(rows.find((x) => x.key === 'rep_ventana_dias')?.not_in).toEqual(['US']);
    expect(rows.find((x) => x.key === 'zona_horaria')?.not_in).toEqual([]);
    expect(rows.find((x) => x.key === 'zona_horaria')?.default_value).toBe('America/Mexico_City');
  });

  it('passes the entity and a given jurisdiction to the same statement', async () => {
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    await seedPolicies({ tenantId: 't1', entityId: 'e1' });
    await seedPolicies({ tenantId: 't1', jurisdiction: 'US' });
    expect(mockQuery).toHaveBeenCalledTimes(2);
    const p = (i: number) => mockQuery.mock.calls[i][1] as unknown[];
    expect([p(0)[0], p(0)[1], p(0)[3]]).toEqual(['t1', 'e1', null]);
    expect([p(1)[0], p(1)[1], p(1)[3]]).toEqual(['t1', null, 'US']);
  });
});

describe('listPolicies: a key that does not apply where it is read is not listed', () => {
  const row = (key: string, asked: string | null) => ({
    id: key, key, category: 'fiscal', question: 'q', impact: 'i', options: [], default_value: '3',
    default_rationale: null, status: 'pending', resolved_value: null, resolved_by: null, resolved_at: null,
    resolution_notes: null, priority: 1, entity_id: null, jurisdiction: null, asked_jurisdiction: asked,
  });

  it('a US read drops rep_ventana_dias and keeps zona_horaria; a Mexican or tenant read keeps both', async () => {
    for (const [asked, expected] of [
      ['US', ['zona_horaria']],
      ['MX', ['rep_ventana_dias', 'zona_horaria']],
      [null, ['rep_ventana_dias', 'zona_horaria']],
    ] as const) {
      mockQuery.mockResolvedValueOnce({ rows: [row('rep_ventana_dias', asked), row('zona_horaria', asked)], rowCount: 2 });
      const rows = await listPolicies({ tenantId: 't1', entityId: 'e1' });
      expect(rows.map((r) => r.key)).toEqual(expected);
    }
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });

  it('a key the law answers is history: neither its question nor its old answer is listed, and no answer is taken (MNE-001-1351)', async () => {
    const answered = { ...row('isn_momento_de_causacion', 'MX'), status: 'resolved', resolved_value: 'devengo' };
    mockQuery.mockResolvedValueOnce({ rows: [answered, row('an_orphan_nobody_retired', 'MX')], rowCount: 2 });
    expect((await listPolicies({ tenantId: 't1', entityId: 'e1' })).map((r) => r.key)).toEqual(['an_orphan_nobody_retired']);
    mockQuery.mockClear();
    await expect(resolvePolicy({ tenantId: 't1' }, 'isn_momento_de_causacion', 'devengo', 'u')).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.policy.retired' },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('explainPolicy: the five links, what each holds and which one answers', () => {
  const KEY = 'destino_del_resultado_del_ejercicio';
  type Row = { entity_id: string | null; jurisdiction: string | null; status: string; resolved_value: string | null };
  const blank = {
    id: null, key: null, category: null, question: null, impact: null, options: null, default_value: null,
    default_rationale: null, status: null, resolved_value: null, resolved_by: null, resolved_at: null,
    resolution_notes: null, priority: null, entity_id: null, jurisdiction: null,
  };

  /** Answers the two queries of an explanation: `getPolicy`'s (one row, the first) and the scope's rows. */
  function panel(asked: string | null, rows: Row[]) {
    mockQuery.mockImplementation(async (sql: string) => {
      const full = rows.map((r) => ({
        ...blank, id: 'p', key: KEY, category: 'contable', question: 'q', impact: 'i', options: [],
        default_value: 'dos_pasos_hasta_asamblea', default_rationale: 'r', priority: 25, resolved_by: null,
        resolved_at: null, resolution_notes: null, ...r, asked_jurisdiction: asked,
      }));
      if (/LIMIT 1/.test(sql)) return { rows: [full[0] ?? { ...blank, asked_jurisdiction: asked }], rowCount: 1 };
      return { rows: full.length > 0 ? full : [{ ...blank, asked_jurisdiction: asked }], rowCount: full.length };
    });
  }
  const explain = (ctx: { tenantId: string; entityId?: string; jurisdiction?: 'MX' | 'US' }) =>
    (policyService as unknown as {
      explainPolicy: (c: typeof ctx, k: string) => Promise<{
        jurisdiction: string | null;
        applies: boolean;
        effective: { value: string; link: string };
        links: Array<{ link: string; state: string; value: string | null }>;
        shadowed: { by: string; answer: string } | null;
      }>;
    }).explainPolicy(ctx, KEY);

  it('a US entity with no row: link 4 answers, with the value of its jurisdiction', async () => {
    panel('US', []);
    const e = await explain({ tenantId: 't1', entityId: 'e1' });
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(e.jurisdiction).toBe('US');
    expect(e.applies).toBe(true);
    expect(e.effective).toMatchObject({ value: 'directo_a_acumulados', link: 'jurisdiction_default' });
    expect(e.links.map((l) => [l.link, l.state, l.value])).toEqual([
      ['entity', 'absent', null],
      ['tenant_jurisdiction', 'absent', null],
      ['tenant', 'absent', null],
      ['jurisdiction_default', 'declared', 'directo_a_acumulados'],
      ['universal_default', 'declared', 'dos_pasos_hasta_asamblea'],
    ]);
    expect(e.shadowed).toBeNull();
  });

  it('each answered link names itself, the most specific first', async () => {
    panel('US', [
      { entity_id: 'e1', jurisdiction: null, status: 'resolved', resolved_value: 'dos_pasos_hasta_asamblea' },
      { entity_id: null, jurisdiction: 'US', status: 'resolved', resolved_value: 'directo_a_acumulados' },
      { entity_id: null, jurisdiction: null, status: 'pending', resolved_value: null },
    ]);
    const e = await explain({ tenantId: 't1', entityId: 'e1' });
    expect(e.effective).toMatchObject({ value: 'dos_pasos_hasta_asamblea', link: 'entity' });
    expect(e.links.slice(0, 3).map((l) => [l.state, l.value])).toEqual([
      ['resolved', 'dos_pasos_hasta_asamblea'],
      ['resolved', 'directo_a_acumulados'],
      ['pending', null],
    ]);
  });

  it('a pending row in front hides the answer below it, and the explanation says so', async () => {
    panel('MX', [
      { entity_id: 'e1', jurisdiction: null, status: 'pending', resolved_value: null },
      { entity_id: null, jurisdiction: null, status: 'resolved', resolved_value: 'directo_a_acumulados' },
    ]);
    const e = await explain({ tenantId: 't1', entityId: 'e1' });
    expect(e.effective).toMatchObject({ value: 'dos_pasos_hasta_asamblea', link: 'universal_default' });
    expect(e.links[3]).toMatchObject({ link: 'jurisdiction_default', state: 'none', value: null });
    expect(e.shadowed).toEqual({ by: 'entity', answer: 'tenant' });
  });

  it('a tenant x jurisdiction scope has no entity link, and a tenant scope no jurisdiction', async () => {
    panel('MX', []);
    const j = await explain({ tenantId: 't1', jurisdiction: 'MX' });
    expect(j.links[0].state).toBe('out_of_scope');
    expect(j.links[1].state).toBe('absent');
    panel(null, []);
    const t = await explain({ tenantId: 't1' });
    expect(t.links.map((l) => l.state)).toEqual(['out_of_scope', 'out_of_scope', 'absent', 'out_of_scope', 'declared']);
    expect(t.effective.link).toBe('universal_default');
  });

  it('says when the key does not apply in the jurisdiction it was read for', async () => {
    mockQuery.mockImplementation(async () => ({ rows: [{ ...blank, asked_jurisdiction: 'US' }], rowCount: 1 }));
    const e = await (policyService as unknown as {
      explainPolicy: (c: object, k: string) => Promise<{ applies: boolean; effective: { value: string } }>;
    }).explainPolicy({ tenantId: 't1', entityId: 'e1' }, 'rep_ventana_dias');
    expect(e.applies).toBe(false);
    expect(e.effective.value).toBe('3');
  });
});

describe("the agent's panel leaves out what does not apply, as pending does", () => {
  const panelRow = (key: string, asked: string) => ({
    key, category: 'fiscal', question: 'q', impact: 'i', options: [], default_value: '3', default_rationale: null,
    status: 'pending', resolved_value: null, resolution_notes: null, entity_id: null, asked_jurisdiction: asked,
  });

  it('the whole panel of a US entity has no rep_*; a key asked for by name still answers', async () => {
    const tools = await import('../../../src/ai/tools/policy-tools.js');
    const readPanel = tools.leerPanel;
    const ctx = { tenantId: 't1', entityId: 'e1', entityName: 'Delaware' } as unknown as Parameters<typeof readPanel>[0];
    mockQuery.mockResolvedValueOnce({ rows: [panelRow('rep_ventana_dias', 'US'), panelRow('zona_horaria', 'US')] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect((await readPanel(ctx)).policies.map((p) => p.key)).toEqual(['zona_horaria']);
    mockQuery.mockResolvedValueOnce({ rows: [panelRow('rep_ventana_dias', 'US')] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect((await readPanel(ctx, ['rep_ventana_dias'])).policies.map((p) => p.key)).toEqual(['rep_ventana_dias']);
  });
});

describe('pending explain, for a script: the five links as rows', () => {
  it('marks the link that answers and the one that hides an answer, and says whether the key applies', async () => {
    const { cascadeRows } = await import('../../../src/cli/pending-command.js');
    const rows = cascadeRows({
      key: 'k', jurisdiction: 'MX', applies: true,
      effective: { key: 'k', value: 'b', defined: false, question: 'q', rationale: null, jurisdiction: null, link: 'universal_default' },
      unreadable: null,
      links: [
        { link: 'entity', state: 'pending', value: null },
        { link: 'tenant_jurisdiction', state: 'absent', value: null },
        { link: 'tenant', state: 'resolved', value: 'a' },
        { link: 'jurisdiction_default', state: 'none', value: null },
        { link: 'universal_default', state: 'declared', value: 'b' },
      ],
      shadowed: { by: 'entity', answer: 'tenant' },
    });
    expect(rows.map((r) => [r.n, r.link, r.state, r.value, r.answers, r.shadowed])).toEqual([
      [1, 'entity', 'pending', '', false, true],
      [2, 'tenant_jurisdiction', 'absent', '', false, false],
      [3, 'tenant', 'resolved', 'a', false, false],
      [4, 'jurisdiction_default', 'none', '', false, false],
      [5, 'universal_default', 'declared', 'b', true, false],
    ]);
    expect(rows.every((r) => r.applies === true && r.jurisdiction === 'MX')).toBe(true);
  });
});
