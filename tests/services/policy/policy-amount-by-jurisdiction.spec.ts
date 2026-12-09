import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
}));

import { getPolicy, getPolicyNumber } from '../../../src/services/policy/policy-service.js';
import { getPolicySpec, specIn, POLICY_CATALOG } from '../../../src/services/policy/pending-catalog.js';
import { policyOptionKey, specWording } from '../../../src/services/policy/policy-text-key.js';
import { JURISDICTIONS, jurisdictionOf } from '../../../src/services/jurisdiction/jurisdiction.js';
import { previewFor, type PreviewContext } from '../../../src/services/policy/policy-preview.js';
import { query } from '../../../src/database/connection.js';

const mockQuery = query as unknown as Mock;

// ============================================================
// MNE-001-325 part 2a (J0.3, #123): the capitalization threshold is an
// amount in the legal currency of the entity's fiscal jurisdiction. A
// Mexican entity reads 20,000 MXN as before; a United States entity reads
// 2,500 USD by default, the line of Treas. Reg. §1.263(a)-1(f)(1)(ii)(D) as
// Notice 2015-82 raised it (quoted in src/ai/docs/mnemosine.md). The
// database and the rates are mocked; the integration spec
// mne-001-325-capitalization-threshold-by-jurisdiction holds the same
// against Postgres.
// ============================================================

const KEY = 'umbral_capitalizacion_mxn';
const spec = () => getPolicySpec(KEY)!;

/** What getPolicy's one query returns: the asked jurisdiction and the chosen row, or nulls. */
function answer(asked: string | null, row: Record<string, unknown> | null = null, key = KEY) {
  const empty = {
    id: null, key: null, category: null, question: null, impact: null, options: null,
    default_value: null, default_rationale: null, status: null, resolved_value: null,
    resolved_by: null, resolved_at: null, resolution_notes: null, priority: null,
    entity_id: null, jurisdiction: null,
  };
  const seeded = {
    id: 'p1', key, category: 'contable', question: 'q', impact: 'i', options: [],
    default_value: '20000', default_rationale: 'r', status: 'pending', resolved_value: null,
    resolved_by: null, resolved_at: null, resolution_notes: null, priority: 10, entity_id: null, jurisdiction: null,
  };
  return { rows: [{ ...(row ? { ...seeded, ...row } : empty), asked_jurisdiction: asked }], rowCount: 1 };
}

beforeEach(() => {
  mockQuery.mockReset();
});

describe('characterization: a Mexican entity reads the threshold it read before', () => {
  it('the Mexican spec is the universal one: default 20000, options 5000 / 20000 / 50000', () => {
    expect(specIn(spec(), 'MX')).toBe(spec());
    expect(spec().defaultValue).toBe('20000');
    expect(spec().options.map((o) => o.value)).toEqual(['5000', '20000', '50000']);
  });

  it('with no row and with a seeded pending row, a Mexican entity reads 20000 from the universal default', async () => {
    for (const row of [null, {}]) {
      mockQuery.mockResolvedValueOnce(answer('MX', row));
      expect(await getPolicy({ tenantId: 't', entityId: 'e' }, KEY)).toMatchObject({
        value: '20000', defined: false, link: 'universal_default', jurisdiction: null,
      });
    }
  });

  it('an answer of the firm is read as written, whatever the entity', async () => {
    for (const asked of ['MX', 'US', null]) {
      mockQuery.mockResolvedValueOnce(answer(asked, { status: 'resolved', resolved_value: '30000' }));
      expect(await getPolicyNumber({ tenantId: 't', entityId: 'e' }, KEY)).toBe(30000);
    }
  });

  it('the Mexican option labels keep their keys', () => {
    const w = specWording(spec(), (k) => k, 'MX');
    expect(w.options.map((o) => o.label)).toEqual([
      'policy.capitalization_threshold_mxn.option.5000',
      'policy.capitalization_threshold_mxn.option.20000',
      'policy.capitalization_threshold_mxn.option.50000',
    ]);
  });
});

describe('the key is an amount in the legal currency of the jurisdiction', () => {
  it('declares it, and each jurisdiction states its legal currency once', () => {
    expect(spec().denomination).toBe('legal_currency');
    expect(JURISDICTIONS.MX.legalCurrency).toBe('MXN');
    expect(JURISDICTIONS.US.legalCurrency).toBe('USD');
    expect(jurisdictionOf({ incorporation_country: 'US' }).legalCurrency).toBe('USD');
    expect(jurisdictionOf({}).legalCurrency).toBe('MXN');
  });

  it('the capitalization threshold is denominated (the other three since part 2b: policy-amount-keys-by-jurisdiction)', () => {
    expect(POLICY_CATALOG.filter((s) => s.denomination).map((s) => s.key)).toContain(KEY);
  });

  it('the United States default is 2500, the de minimis line without an applicable financial statement', () => {
    const us = specIn(spec(), 'US');
    expect(us.defaultValue).toBe('2500');
    expect(us.options.map((o) => o.value)).toEqual(['2500', '5000']);
    expect(us.defaultRationale).toContain('1.263(a)-1(f)(1)(ii)(D)');
    expect(us.defaultRationale).toContain('Notice 2015-82');
  });

  it('getPolicy names the currency it read the amount in: the asked jurisdiction’s, MXN without one', async () => {
    mockQuery.mockResolvedValueOnce(answer('US'));
    expect(await getPolicy({ tenantId: 't', entityId: 'e' }, KEY)).toMatchObject({
      value: '2500', defined: false, link: 'jurisdiction_default', jurisdiction: 'US', currency: 'USD',
    });
    mockQuery.mockResolvedValueOnce(answer('US', { status: 'resolved', resolved_value: '30000' }));
    expect(await getPolicy({ tenantId: 't', entityId: 'e' }, KEY)).toMatchObject({ value: '30000', currency: 'USD' });
    mockQuery.mockResolvedValueOnce(answer('MX'));
    expect((await getPolicy({ tenantId: 't', entityId: 'e' }, KEY)).currency).toBe('MXN');
    mockQuery.mockResolvedValueOnce(answer(null));
    expect((await getPolicy({ tenantId: 't' }, KEY)).currency).toBe('MXN');
  });

  it('a key that is not an amount carries no currency', async () => {
    mockQuery.mockResolvedValueOnce(answer('US', null, 'destino_del_resultado_del_ejercicio'));
    const p = await getPolicy({ tenantId: 't', entityId: 'e' }, 'destino_del_resultado_del_ejercicio');
    expect(p).not.toHaveProperty('currency');
  });

  it('a stored value that is not a number falls back to the default of the entity’s jurisdiction', async () => {
    mockQuery.mockResolvedValueOnce(answer('US', { status: 'resolved', resolved_value: 'n/a' }));
    expect(await getPolicyNumber({ tenantId: 't', entityId: 'e' }, KEY)).toBe(2500);
    mockQuery.mockResolvedValueOnce(answer('MX', { status: 'resolved', resolved_value: 'n/a' }));
    expect(await getPolicyNumber({ tenantId: 't', entityId: 'e' }, KEY)).toBe(20000);
  });

  it('the United States options are worded under their own keys', () => {
    expect(policyOptionKey('capitalization_threshold_mxn', '2500', 'US')).toBe(
      'policy.capitalization_threshold_mxn.us.option.2500',
    );
    const w = specWording(spec(), (k) => k, 'US');
    expect(w.options).toEqual([
      { value: '2500', label: 'policy.capitalization_threshold_mxn.us.option.2500' },
      { value: '5000', label: 'policy.capitalization_threshold_mxn.us.option.5000' },
    ]);
    expect(w.defaultRationale).toBe('policy.capitalization_threshold_mxn.us.rationale');
    expect(w.question).toBe('policy.capitalization_threshold_mxn.question');
  });
});

describe('the preview probes the options of the jurisdiction, against CFDIs in its currency', () => {
  const text: PreviewContext['text'] = {
    t: (key, params) => `${key} ${JSON.stringify(params ?? {})}`,
    money: (amount, currency) => `${amount} ${currency}`,
    number: (v) => String(v),
    percent: (r) => `${Math.round(r * 100)}%`,
  };
  const subtotals = (...xs: string[]) => ({ rows: xs.map((x) => ({ subtotal: x, total: x })), rowCount: xs.length });

  it('a Mexican entity: every CFDI, the three Mexican options, as before', async () => {
    mockQuery.mockResolvedValueOnce(subtotals('8000', '30000'));
    const lines = await previewFor(KEY, { entityId: 'e', tenantId: 't', currency: 'MXN', text, jurisdiction: 'MX' });
    expect(mockQuery.mock.calls[0][1]).toEqual(['e', null]);
    expect(lines.slice(1).map((l) => /"threshold":"([^"]+)"/.exec(l)?.[1])).toEqual(['5000 MXN', '20000 MXN', '50000 MXN']);
  });

  it('a United States entity: only the CFDIs in dollars, against 2,500 and 5,000 USD', async () => {
    mockQuery.mockResolvedValueOnce(subtotals('3000', '1000'));
    const lines = await previewFor(KEY, { entityId: 'e', tenantId: 't', currency: 'MXN', text, jurisdiction: 'US' });
    expect(mockQuery.mock.calls[0][1]).toEqual(['e', 'USD']);
    expect(lines.slice(1).map((l) => /"threshold":"([^"]+)","asked":(\d)/.exec(l)?.slice(1))).toEqual([
      ['2500 USD', '1'],
      ['5000 USD', '0'],
    ]);
  });
});
