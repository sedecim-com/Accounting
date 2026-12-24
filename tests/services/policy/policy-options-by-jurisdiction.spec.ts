import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => {
  const query = vi.fn();
  // One client, whose statements land in the same list, in the order they ran.
  return { query, withTransaction: <T>(work: (client: unknown) => T): T => work({ query }) };
});

import { getPolicy, resolvePolicy } from '../../../src/services/policy/policy-service.js';
import { getPolicySpec, specIn } from '../../../src/services/policy/pending-catalog.js';
import { specWording } from '../../../src/services/policy/policy-text-key.js';
import { FUENTE_DE_LA_POLITICA, tipoParaConversion } from '../../../src/services/fx/rate-service.js';
import { resolverTipoCambio } from '../../../src/services/accounting/moneda-origen.js';
import { query } from '../../../src/database/connection.js';

const mockQuery = query as unknown as Mock;

// ============================================================
// MNE-001-325 part 2c (J0.3, #123): the options a United States entity is
// offered for `base_depreciacion`, `convencion_primer_mes` and
// `fuente_tipo_cambio`, and the reader of each. A Mexican entity reads, and
// is offered, exactly what it was before. The IRS names no single exchange
// rate source («use the one that most properly reflects your income»,
// quoted in src/ai/docs/mnemosine.md), so a United States entity converts
// with the rates a person set by hand until the firm picks a source, and it
// may pick the Federal Reserve's. The database is mocked; the integration
// spec mne-001-325-options-by-jurisdiction holds the same against Postgres.
// ============================================================

const BASIS = 'base_depreciacion';
const CONVENTION = 'convencion_primer_mes';
const SOURCE = 'fuente_tipo_cambio';
const spec = (key: string) => getPolicySpec(key)!;
const ctx = { tenantId: 't', entityId: 'e' };

/** What getPolicy's one query returns: the asked jurisdiction and the chosen row, or nulls. */
function answer(asked: string | null, key: string, row: Record<string, unknown> | null = null) {
  const empty = {
    id: null, key: null, category: null, question: null, impact: null, options: null,
    default_value: null, default_rationale: null, status: null, resolved_value: null,
    resolved_by: null, resolved_at: null, resolution_notes: null, priority: null,
    entity_id: null, jurisdiction: null,
  };
  const seeded = {
    id: 'p1', key, category: 'contable', question: 'q', impact: 'i', options: [],
    default_value: spec(key).defaultValue, default_rationale: 'r', status: 'pending', resolved_value: null,
    resolved_by: null, resolved_at: null, resolution_notes: null, priority: 25, entity_id: null, jurisdiction: null,
  };
  return { rows: [{ ...(row ? { ...seeded, ...row } : empty), asked_jurisdiction: asked }], rowCount: 1 };
}

beforeEach(() => {
  mockQuery.mockReset();
});

describe('characterization: a Mexican entity reads and is offered what it was before', () => {
  it.each([
    [BASIS, 'vida_util_nif', ['vida_util_nif', 'tasa_lisr']],
    [CONVENTION, 'mes_completo', ['mes_completo', 'proporcional_dias']],
    [SOURCE, 'dof', ['dof', 'fix_banxico', 'manual']],
  ])('%s: the Mexican spec is the universal one, default %s', async (key, value, options) => {
    expect(specIn(spec(key), 'MX')).toBe(spec(key));
    expect(spec(key).defaultValue).toBe(value);
    expect(spec(key).options.map((o) => o.value)).toEqual(options);
    const universal = specWording(spec(key), (k) => k);
    expect(specWording(spec(key), (k) => k, 'MX')).toEqual(universal);
    mockQuery.mockResolvedValueOnce(answer('MX', key, {}));
    expect(await getPolicy(ctx, key)).toMatchObject({ value, defined: false, link: 'universal_default' });
  });

  it('the readers map the three Mexican sources as before', () => {
    expect(FUENTE_DE_LA_POLITICA).toMatchObject({ dof: 'dof', fix_banxico: 'banco_mexico', manual: 'manual' });
  });
});

describe('a United States entity is offered its own options', () => {
  it.each([
    [BASIS, 'depreciation_basis', ['vida_util_nif', 'tasa_lisr'], ['question', 'impact', 'rationale']],
    [CONVENTION, 'first_month_convention', ['mes_completo', 'proporcional_dias'], ['impact', 'rationale', 'if_skipped']],
    [SOURCE, 'exchange_rate_source', ['manual', 'fed'], ['rationale', 'why', 'if_skipped']],
  ])('%s: options and texts under policy.%s.us.*', (key, textKey, options, fields) => {
    const us = specIn(spec(key), 'US');
    expect(us.options.map((o) => o.value)).toEqual(options);
    const w = specWording(spec(key), (k) => k, 'US');
    expect(w.options).toEqual(options.map((v) => ({ value: v, label: `policy.${textKey}.us.option.${v}` })));
    const read = { question: w.question, impact: w.impact, rationale: w.defaultRationale, why: w.whyAsking, if_skipped: w.ifSkipped };
    for (const field of fields) expect(read[field as keyof typeof read]).toBe(`policy.${textKey}.us.${field}`);
  });

  it('no United States text names a Mexican law, publication or rate', () => {
    for (const key of [BASIS, CONVENTION, SOURCE]) {
      const us = spec(key).jurisdictions!.US!;
      const texts = [us.question, us.impact, us.defaultRationale, us.whyAsking, us.whatIDo, us.ifSkipped, ...(us.options ?? []).map((o) => o.label)];
      expect(texts.filter((t) => t && /LISR|NIF|DOF|Banxico|CFF|SAT/.test(t)), key).toEqual([]);
    }
  });

  it('the basis and the convention keep their defaults; the rate source asks a person for the rate', async () => {
    mockQuery.mockResolvedValueOnce(answer('US', BASIS, {}));
    expect(await getPolicy(ctx, BASIS)).toMatchObject({ value: 'vida_util_nif', defined: false, link: 'universal_default' });
    mockQuery.mockResolvedValueOnce(answer('US', CONVENTION, {}));
    expect(await getPolicy(ctx, CONVENTION)).toMatchObject({ value: 'mes_completo', defined: false, link: 'universal_default' });
    mockQuery.mockResolvedValueOnce(answer('US', SOURCE, {}));
    expect(await getPolicy(ctx, SOURCE)).toMatchObject({ value: 'manual', defined: false, link: 'jurisdiction_default', jurisdiction: 'US' });
  });

  it('an answer of the firm wins over the United States default', async () => {
    mockQuery.mockResolvedValueOnce(answer('US', SOURCE, { status: 'resolved', resolved_value: 'fed' }));
    expect(await getPolicy(ctx, SOURCE)).toMatchObject({ value: 'fed', defined: true });
  });
});

describe('the readers of fuente_tipo_cambio understand the Federal Reserve option', () => {
  it('fed reads the rows stored with source fed, in the one map both resolvers share', () => {
    expect(FUENTE_DE_LA_POLITICA.fed).toBe('fed');
  });

  it('tipoParaConversion (by the pool) reads the fed rate of the day', async () => {
    mockQuery
      .mockResolvedValueOnce(answer('US', SOURCE, { status: 'resolved', resolved_value: 'fed' }))
      .mockResolvedValueOnce({ rows: [{ rate: '0.0548000000' }], rowCount: 1 });
    const r = await tipoParaConversion('t', 'e', '2026-07-08', { de: 'MXN', a: 'USD' });
    expect(r).toMatchObject({ tasa: '0.0548000000', fuente: 'fed', politica: 'fed' });
    expect(mockQuery.mock.calls[1][1]).toEqual(['t', 'MXN', 'USD', '2026-07-08', 'fed']);
  });

  it('resolverTipoCambio (in the caller’s transaction) reads the fed rate of the day', async () => {
    const client = { query: vi.fn() };
    client.query
      .mockResolvedValueOnce(answer('US', SOURCE, { status: 'resolved', resolved_value: 'fed' }))
      .mockResolvedValueOnce({ rows: [{ rate: '0.0548000000' }], rowCount: 1 });
    const r = await resolverTipoCambio(client as never, ctx, { de: 'MXN', a: 'USD', fecha: '2026-07-08' });
    expect(r).toEqual({ tasa: '0.0548000000', fuente: 'fed', fecha: '2026-07-08' });
    expect(client.query.mock.calls[1][1]).toEqual(['t', 'MXN', 'USD', '2026-07-08', 'fed']);
  });

  it('with no answer a United States entity reads only the rates a person set by hand', async () => {
    const client = { query: vi.fn() };
    client.query
      .mockResolvedValueOnce(answer('US', SOURCE, {}))
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });
    await expect(resolverTipoCambio(client as never, ctx, { de: 'MXN', a: 'USD', fecha: '2026-07-08' })).rejects.toMatchObject({
      code: 'FX_RATE_MISSING',
    });
    expect(client.query.mock.calls[1][1]).toEqual(['t', 'MXN', 'USD', '2026-07-08', 'manual']);
  });
});

// MNE-001-1083 (#1354): the write compared an answer with the universal options
// only, so an option of the entity's own jurisdiction was annotated as one the
// catalogue does not have. MNE-001-1276 made the annotation a refusal.
describe('an answer is compared with the options of the jurisdiction that decides', () => {
  /** Answers the derived jurisdiction, and one written row to every other statement. */
  function database(asked: string | null): void {
    mockQuery.mockImplementation(async (sql: string) =>
      /^\s*SELECT COALESCE/.test(sql) ? { rows: [{ asked_jurisdiction: asked }], rowCount: 1 } : { rows: [], rowCount: 1 });
  }
  /** The note the UPDATE files, or undefined when nothing was written. */
  const filedNote = (): unknown =>
    (mockQuery.mock.calls as [string, unknown[]][]).find(([sql]) => sql.includes('UPDATE policy_decisions'))?.[1][2];

  it('fed on a United States entity is an answer of the catalogue: no note', async () => {
    database('US');
    await resolvePolicy(ctx, SOURCE, 'fed', 'u@x');
    expect(filedNote()).toBeNull();
  });

  it('so is fed on the tenant row of the United States, whose jurisdiction is given and not asked for', async () => {
    database(null);
    await resolvePolicy({ tenantId: 't', jurisdiction: 'US' }, SOURCE, 'fed', 'u@x');
    expect(filedNote()).toBeNull();
    expect(mockQuery.mock.calls.some(([sql]) => /^\s*SELECT COALESCE/.test(String(sql)))).toBe(false);
  });

  it.each([
    ['MX', 'fed'],
    ['US', 'dof'],
  ])('an option of another jurisdiction is refused and nothing is written: %s answers %s', async (asked, value) => {
    database(asked);
    await expect(resolvePolicy(ctx, SOURCE, value, 'u@x')).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.policy.not_an_option', params: { code: asked } },
    });
    expect(filedNote()).toBeUndefined();
  });

  it('a Mexican entity answers its options as before', async () => {
    database('MX');
    await resolvePolicy(ctx, SOURCE, 'fix_banxico', 'u@x');
    expect(filedNote()).toBeNull();
  });

  it('a key no jurisdiction offers other options for costs no extra read', async () => {
    database('MX');
    await resolvePolicy(ctx, 'flujo_efectivo_metodo', 'directo', 'u@x');
    expect(filedNote()).toBeNull();
    expect(mockQuery.mock.calls.some(([sql]) => /^\s*SELECT COALESCE/.test(String(sql)))).toBe(false);
  });
});
