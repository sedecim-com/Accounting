import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
}));

import { getPolicy, getPolicyAmount } from '../../../src/services/policy/policy-service.js';
import { getPolicySpec, specIn, POLICY_CATALOG } from '../../../src/services/policy/pending-catalog.js';
import { specWording } from '../../../src/services/policy/policy-text-key.js';
import { previewFor, type PreviewContext } from '../../../src/services/policy/policy-preview.js';
import { resolverUmbralesConPanel } from '../../../src/ai/ingest-thresholds.js';
import { evaluarAutoPost } from '../../../src/ai/ingest-service.js';
import type { IngestThresholds } from '../../../src/ai/providers/config.js';
import { techoDeMontoAuto } from '../../../src/services/banking/matching.js';
import { combineMatchGates } from '../../../src/services/banking/match-service.js';
import { query } from '../../../src/database/connection.js';

const mockQuery = query as unknown as Mock;

// ============================================================
// MNE-001-325 part 2b (J0.3, #123): the other three amount keys of the
// panel are read in the legal currency of the entity's fiscal jurisdiction.
// No US law or standard states any of the three figures, so no dollar figure
// enters: the United States default is the option that asks a person
// (ADR-0006), and the firm types its own amount in USD. Mexican entities read
// what they read before. The database is mocked; the integration spec
// mne-001-325-amount-keys-by-jurisdiction holds the same against Postgres.
// ============================================================

const PREPAID = 'umbral_anticipado_mxn';
const AUTO_POST = 'ingest_auto_post_max_monto';
const MATCH = 'cotejo_monto_maximo_auto';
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
    id: 'p1', key, category: 'operativa', question: 'q', impact: 'i', options: [],
    default_value: spec(key).defaultValue, default_rationale: 'r', status: 'pending', resolved_value: null,
    resolved_by: null, resolved_at: null, resolution_notes: null, priority: 10, entity_id: null, jurisdiction: null,
  };
  return { rows: [{ ...(row ? { ...seeded, ...row } : empty), asked_jurisdiction: asked }], rowCount: 1 };
}

beforeEach(() => {
  mockQuery.mockReset();
});

describe('characterization: a Mexican entity reads what it read before', () => {
  it.each([
    [PREPAID, '5000', ['0', '5000', '20000']],
    [AUTO_POST, '10000', ['5000', '10000', '50000']],
    [MATCH, '50000', ['10000', '50000', '0']],
  ])('%s: the Mexican spec is the universal one, default %s', async (key, value, options) => {
    expect(specIn(spec(key), 'MX')).toBe(spec(key));
    expect(spec(key).options.map((o) => o.value)).toEqual(options);
    mockQuery.mockResolvedValueOnce(answer('MX', key, {}));
    expect(await getPolicy(ctx, key)).toMatchObject({ value, defined: false, link: 'universal_default', currency: 'MXN' });
  });

  it('the Mexican labels name the peso, never a bare «$»', () => {
    for (const key of [PREPAID, AUTO_POST, MATCH]) {
      const s = spec(key);
      const texts = [...s.options.map((o) => o.label), s.ifSkipped ?? '', s.whatIDo ?? ''];
      expect(texts.filter((t) => t.includes('$')), key).toEqual([]);
    }
    expect(spec(AUTO_POST).options.map((o) => o.label)).toEqual([
      '5,000 MXN — minor expenses only', '10,000 MXN', '50,000 MXN',
    ]);
  });

  it('an answer of the firm is read as written, in the currency of the entity’s jurisdiction', async () => {
    mockQuery.mockResolvedValueOnce(answer('MX', PREPAID, { status: 'resolved', resolved_value: '8000' }));
    expect(await getPolicyAmount(ctx, PREPAID)).toEqual({ amount: 8000, currency: 'MXN' });
    mockQuery.mockResolvedValueOnce(answer('US', PREPAID, { status: 'resolved', resolved_value: '800' }));
    expect(await getPolicyAmount(ctx, PREPAID)).toEqual({ amount: 800, currency: 'USD' });
  });
});

describe('the four amount keys are in the legal currency; the United States default asks', () => {
  it('all four amount keys are denominated, and no other', () => {
    expect(POLICY_CATALOG.filter((s) => s.denomination === 'legal_currency').map((s) => s.key).sort()).toEqual(
      [MATCH, AUTO_POST, PREPAID, 'umbral_capitalizacion_mxn'].sort(),
    );
  });

  it.each([
    [PREPAID, '0', ['0']],
    [AUTO_POST, '0', ['0']],
    [MATCH, 'preguntar', ['preguntar', '0']],
  ])('%s: a United States entity reads %s, and is offered no dollar figure', async (key, value, options) => {
    const us = specIn(spec(key), 'US');
    expect(us.defaultValue).toBe(value);
    expect(us.options.map((o) => o.value)).toEqual(options);
    mockQuery.mockResolvedValueOnce(answer('US', key, {}));
    expect(await getPolicy(ctx, key)).toMatchObject({
      value, defined: false, link: 'jurisdiction_default', jurisdiction: 'US', currency: 'USD',
    });
  });

  it.each([
    [PREPAID, 'prepaid_threshold_mxn', ['0']],
    [AUTO_POST, 'ingest_auto_post_max_amount', ['0']],
    [MATCH, 'match_max_auto_amount', ['preguntar', '0']],
  ])('%s: the United States texts and options are worded under their own keys', (key, textKey, options) => {
    const w = specWording(spec(key), (k) => k, 'US');
    expect(w.defaultRationale).toBe(`policy.${textKey}.us.rationale`);
    expect(w.ifSkipped).toBe(`policy.${textKey}.us.if_skipped`);
    expect(w.options).toEqual(options.map((v) => ({ value: v, label: `policy.${textKey}.us.option.${v}` })));
  });
});

describe('the auto-post cap (src/ai/ingest-thresholds.ts)', () => {
  const NO_FILE = '/nonexistent-mne-325-2b';
  const panel = (asked: string, cap: Record<string, unknown> | null) => {
    mockQuery.mockImplementation((_sql: string, params: unknown[]) =>
      Promise.resolve(answer(asked, String(params[1]), params[1] === AUTO_POST ? cap : null)),
    );
  };

  it('a Mexican entity with no answer keeps the code’s 10,000, from the omission, as before', async () => {
    panel('MX', {});
    const r = await resolverUmbralesConPanel({}, ctx, NO_FILE);
    expect(r.maxAmount).toBe(10000);
    expect(r.fuentes?.maxAmount).toBe('omision');
    // MNE-001-1058: the cap says it is in pesos, so a CFDI in another currency is not measured as pesos.
    expect(r.maxAmountCurrency).toBe('MXN');
  });

  it('a United States entity with no answer reads its jurisdiction’s 0: nothing posts without review', async () => {
    panel('US', {});
    const r = await resolverUmbralesConPanel({}, ctx, NO_FILE);
    expect(r.maxAmount).toBe(0);
    expect(r.fuentes?.maxAmount).toBe('omision');
    expect(r.maxAmountCurrency).toBe('USD');
    // A flag may tighten, never loosen what the jurisdiction default holds.
    expect((await resolverUmbralesConPanel({ maxAmount: 5000 }, ctx, NO_FILE)).maxAmount).toBe(0);
  });

  it('a United States answer of 3,000 is a cap in dollars', async () => {
    panel('US', { status: 'resolved', resolved_value: '3000' });
    const r = await resolverUmbralesConPanel({}, ctx, NO_FILE);
    expect([r.maxAmount, r.maxAmountCurrency, r.fuentes?.maxAmount]).toEqual([3000, 'USD', 'politica']);
  });

  const gate = (currency: string, functional: string, thresholds: Partial<IngestThresholds>) =>
    evaluarAutoPost({
      monedaFuncional: functional,
      upload: {
        autoProcessed: false,
        xmlDocument: { total: '1200.00', moneda: currency },
        preRegistration: { vendor_id: 'v1', vendor_match_confidence: '0.99' },
      },
      drafts: [{ draftId: 'd1', confidence: 0.99, totalDebits: '1200.00', totalCredits: '1200.00' }],
      suspicion: [],
      thresholds: { autoPost: true, minConfidence: 0.9, maxAmount: 3000, ...thresholds },
      // MNE-001-486: the stored row, with a description that passes on any books.
      storedDraft: { payload: { entry_date: '2026-01-15', description: 'Honorarios de enero', lines: [] } },
      books: { country: 'MX', accountingStandard: 'mx_nif' },
    });

  it('a CFDI in the currency of a dollar cap is compared with it; an MXN cap compares any CFDI as before', () => {
    expect(gate('USD', 'USD', { maxAmountCurrency: 'USD' }).procede).toBe(true);
    expect(gate('MXN', 'MXN', {}).procede).toBe(true);
  });

  it('MNE-001-1058: books in USD, a USD CFDI of 1,200.00 against a 3,000 peso cap goes to review, not posted as if 1,200 were pesos', () => {
    const v = gate('USD', 'USD', { maxAmountCurrency: 'MXN' });
    expect(v).toMatchObject({ procede: false, integridad: false, motivo: 'the cap is in MXN and the CFDI in USD; manual review' });
    expect(gate('MXN', 'MXN', { maxAmountCurrency: 'MXN' }).procede).toBe(true);
  });

  it('a CFDI in another currency than a dollar cap goes to review, and says why', () => {
    const v = gate('MXN', 'MXN', { maxAmountCurrency: 'USD' });
    expect(v).toMatchObject({ procede: false, integridad: false });
    expect(v.motivo).toContain('USD');
    expect(v.motivo).toContain('MXN');
  });
});

describe('the auto-post cap preview probes the jurisdiction’s options, against CFDIs in its currency', () => {
  const text: PreviewContext['text'] = {
    t: (key, params) => `${key} ${JSON.stringify(params ?? {})}`,
    money: (amount, currency) => `${amount} ${currency}`,
    number: (v) => String(v),
    percent: (r) => `${Math.round(r * 100)}%`,
  };
  const totals = (...xs: string[]) => ({ rows: xs.map((x) => ({ subtotal: x, total: x })), rowCount: xs.length });
  const caps = (lines: string[]) =>
    lines.filter((l) => l.startsWith('policy_preview.amounts.cap')).map((l) => /"cap":"([^"]+)"/.exec(l)?.[1]);

  it('a Mexican entity: every CFDI, the three Mexican caps, as before', async () => {
    mockQuery.mockResolvedValueOnce(totals('800', '12000'));
    const lines = await previewFor(AUTO_POST, { entityId: 'e', tenantId: 't', currency: 'MXN', text, jurisdiction: 'MX' });
    expect(mockQuery.mock.calls[0][1]).toEqual(['e', null]);
    expect(caps(lines)).toEqual(['5000 MXN', '10000 MXN', '50000 MXN']);
  });

  it('a United States entity: only its dollar CFDIs, against the dollar option', async () => {
    mockQuery.mockResolvedValueOnce(totals('800'));
    const lines = await previewFor(AUTO_POST, { entityId: 'e', tenantId: 't', currency: 'MXN', text, jurisdiction: 'US' });
    expect(mockQuery.mock.calls[0][1]).toEqual(['e', 'USD']);
    expect(caps(lines)).toEqual(['0 USD']);
  });
});

describe('the pairing ceiling (src/services/banking)', () => {
  it('«preguntar» leaves every line for a person; «0» still means no amount gate', () => {
    expect(techoDeMontoAuto('preguntar')).toBe(0);
    expect(techoDeMontoAuto('0')).toBe(50000);
    expect(combineMatchGates({ threshold: '0.85', ceiling: 'preguntar' }, {}).maxAmount).toBe(0);
  });

  // MNE-001-1082: the ceiling arrives already in the line's currency
  // (`lineCeilingReader`, tests/services/banking/line-ceiling.spec.ts).
  it('a ceiling read for the line is the gate, and the gates name it', () => {
    const mxn = { amount: 10000, currency: 'MXN' };
    expect(combineMatchGates({ threshold: '0.85', ceiling: mxn }, {})).toEqual({ minConfidence: 0.85, maxAmount: 10000, ceiling: mxn });
    const noRate = { amount: 0, currency: 'MXN', missingRate: { from: 'USD', to: 'MXN', date: '2026-04-10' } };
    expect(combineMatchGates({ threshold: '0.85', ceiling: noRate }, {}).maxAmount).toBe(0);
  });

  it('a flag still only tightens a converted ceiling', () => {
    const usd = { amount: 2500, currency: 'USD', converted: { amount: 50000, currency: 'MXN', rate: '0.05', source: 'dof', date: '2026-04-10' } };
    expect(combineMatchGates({ threshold: '0.85', ceiling: usd }, { maxMonto: '1000' }).maxAmount).toBe(1000);
    expect(combineMatchGates({ threshold: '0.85', ceiling: usd }, { maxMonto: '9000' }).maxAmount).toBe(2500);
  });
});
