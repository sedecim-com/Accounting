import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// ============================================================
// `mnemosine pending --locale es-MX` COMES OUT ENTIRELY IN SPANISH
// (I10 · #152, MNE-001-091)
//
// Part 1/2 put the six fields and every option label of the 58 policies in
// `es` and `en`. This part makes the readers PAINT them: the listing, the
// explanation layer, the work board and `policy-preview.ts` ask the catalog
// by key, in the active language, and the figures go through the formatter.
//
// Every check runs the same walk in both languages, so a screen that still
// paints the spec's English prose (or a message that exists in one language
// only) fails here instead of in front of an accountant.
// ============================================================

vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(),
  enterTenant: vi.fn(),
  currentTenant: vi.fn(),
}));

vi.mock('../../src/ai/shadow-verdicts.js', () => ({ concordanciaSombra: vi.fn() }));

import { query } from '../../src/database/connection.js';
import { concordanciaSombra } from '../../src/ai/shadow-verdicts.js';
import { FLOOR_SOMBRA_ACUERDO, FLOOR_SOMBRA_DIAS, FLOOR_SOMBRA_VEREDICTOS } from '../../src/ai/floor.js';
import { renderBoard, renderExplanation, renderPolicies } from '../../src/cli/pending-command.js';
import { ambiguityQuestion } from '../../src/cli/policy-answer.js';
import { panelTranslator, previewText } from '../../src/i18n/panel-text.js';
import { formatMoney, formatNumber, formatPercent } from '../../src/i18n/format.js';
import { PREVIEWS } from '../../src/services/policy/policy-preview.js';
import { POLICY_CATALOG } from '../../src/services/policy/pending-catalog.js';
import { policyWording, type PolicyRow } from '../../src/services/policy/policy-service.js';
import { getPolicySpec } from '../../src/services/policy/pending-catalog.js';
import { resetLanguage, setLanguage, t } from '../../src/i18n/index.js';

const mockQuery = query as unknown as Mock;
const mockShadow = concordanciaSombra as unknown as Mock;
const plain = { dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s };

/** A seeded row built from the spec, the way `seedPolicies` writes it. */
function rowOf(spec: (typeof POLICY_CATALOG)[number]): PolicyRow {
  return {
    key: spec.key,
    category: spec.category,
    question: spec.question,
    impact: spec.impact,
    options: spec.options,
    default_value: spec.defaultValue,
    default_rationale: spec.defaultRationale,
    status: 'pending',
  } as unknown as PolicyRow;
}

beforeEach(() => mockQuery.mockReset());
afterEach(() => resetLanguage());

describe('the listing paints the catalog in the active language', () => {
  it('every policy: question, impact, rationale and options come out in Spanish under es', () => {
    for (const spec of POLICY_CATALOG) {
      const es = policyWording(rowOf(spec), panelTranslator('es'));
      const en = policyWording(rowOf(spec), panelTranslator('en'));
      expect(en.question, spec.key).toBe(spec.question);
      expect(es.question, spec.key).not.toBe(spec.question);
      expect(es.impact, spec.key).not.toBe(spec.impact);
      expect(es.defaultRationale, spec.key).not.toBe(spec.defaultRationale);
      // The VALUES never move: they are what `policy_decisions` stores.
      expect(es.options.map((o) => o.value)).toEqual(spec.options.map((o) => o.value));
    }
  });

  it('renderPolicies -v under es prints Spanish labels and none of the English prose', () => {
    setLanguage('es');
    const spec = POLICY_CATALOG[0];
    const text = renderPolicies([rowOf(spec)], plain, { verbose: true }).join(' ').replace(/\s+/g, ' ');
    expect(text).toContain('impacto:');
    expect(text).toContain('operando con:');
    expect(text).toContain('por qué lo pregunto:');
    expect(text).not.toContain('operating with');
    expect(text).not.toContain(spec.question.replace(/\s+/g, ' '));
  });

  it('the same screen under en is unchanged English', () => {
    setLanguage('en');
    const spec = POLICY_CATALOG[0];
    const text = renderPolicies([rowOf(spec)], plain, { verbose: true }).join(' ').replace(/\s+/g, ' ');
    expect(text).toContain('operating with');
    expect(text).toContain('impact:');
    expect(text).toContain(spec.question.replace(/\s+/g, ' ').slice(0, 40));
  });

  it('the explanation layer and the preview header follow the language', () => {
    setLanguage('es');
    const key = POLICY_CATALOG.find((s) => s.whyAsking && s.whatIDo && s.ifSkipped)!.key;
    const text = renderExplanation(key, plain, ['  · una línea']).join('\n');
    expect(text).toContain('por qué lo pregunto:');
    expect(text).toContain('qué hago con tu respuesta:');
    expect(text).toContain('si lo omites:');
    expect(text).toContain('en tus datos:');
  });

  it('reading the wording never touches the row: the state is byte-identical', () => {
    const row = rowOf(POLICY_CATALOG[0]);
    const before = JSON.stringify(row);
    Object.freeze(row);
    policyWording(row, panelTranslator('es'));
    renderPolicies([row], plain, { verbose: true });
    expect(JSON.stringify(row)).toBe(before);
  });
});

describe('the work board and the prompts follow the language', () => {
  const board = {
    totalWork: 2,
    items: [{ kind: 'draft' as const, count: 2, summary: t('pending.board.draft', { count: 2 }, 'es'), command: 'mnemosine review' }],
  };

  it('es: header, plural and empty board', () => {
    setLanguage('es');
    expect(renderBoard(board, 'Acme', plain)[0]).toBe('Acme: 2 cosas por resolver');
    expect(renderBoard({ items: [], totalWork: 0 }, 'Acme', plain)[0]).toBe('Acme: Nada pendiente. Estás al corriente.');
    expect(t('pending.define.remaining', { count: 1 })).toBe('1 definición sigue pendiente.');
    expect(t('pending.define.remaining', { count: 3 })).toBe('3 definiciones siguen pendientes.');
  });

  it('en: the same board reads as before', () => {
    setLanguage('en');
    expect(renderBoard(board, 'Acme', plain)[0]).toBe('Acme: 2 things to resolve');
    expect(t('pending.define.remaining', { count: 1 })).toBe('1 definition still pending.');
  });

  it('the ambiguity question is asked in the active language', () => {
    const a = { kind: 'ambiguous', typed: '1', byPosition: '0.25', byValue: '1' } as never;
    setLanguage('es');
    expect(ambiguityQuestion(a)).toContain('Escribe p para la opción 1');
    setLanguage('en');
    expect(ambiguityQuestion(a)).toContain('Type p for option 1');
  });
});

describe('policy-preview.ts: wording by key, figures by the formatter', () => {
  // Built per call: the edge binds the text to the language active right then.
  const ctx = () => ({ entityId: 'e', tenantId: 't', currency: 'MXN', text: previewText() });
  const invoices = (subtotals: number[]) => ({
    rows: subtotals.map((s) => ({ subtotal: String(s), total: String(s) })),
  });

  it('threshold preview: plural, percentage and money in es and en', async () => {
    mockQuery.mockResolvedValue(invoices([100, 6000, 30000, 60000]));
    setLanguage('es');
    const es = await PREVIEWS.umbral_capitalizacion_mxn(ctx());
    expect(es[0]).toBe('De tus 4 facturas recibidas:');
    expect(es[1]).toContain('con MXN 5,000 → te preguntaría 3 veces (75%)');
    mockQuery.mockResolvedValue(invoices([60000]));
    const one = await PREVIEWS.umbral_capitalizacion_mxn(ctx());
    expect(one[0]).toBe('De tu 1 factura recibida:');
    expect(one[3]).toContain('te preguntaría 1 vez (100%)');

    mockQuery.mockResolvedValue(invoices([100, 6000, 30000, 60000]));
    setLanguage('en');
    const en = await PREVIEWS.umbral_capitalizacion_mxn(ctx());
    expect(en[0]).toBe('Of your 4 received invoices:');
    expect(en[1]).toContain('I would ask you 3 times (75%)');
  });

  // MNE-001-326: the rate and the deductible share come from legal_parameters, row by row, on each
  // CFDI's date (one query); the preview no longer holds 8.5 % of its own.
  const restaurants = (r: Partial<Record<'unrated' | 'first_unrated', string>>) => ({
    rows: [{ n: '1', total: '2000', deductible: '170.0000', min_rate: '0.0850', max_rate: '0.0850', unrated: '0', first_unrated: null, ...r }],
  });

  it('restaurants preview uses the formatter for every amount, in both languages', async () => {
    mockQuery.mockResolvedValue(restaurants({}));
    setLanguage('es');
    const es = await PREVIEWS.politica_restaurantes(ctx());
    expect(es).toEqual([
      '1 factura de restaurante por MXN 2,000:',
      '  · deducible (8.5%): MXN 170',
      '  · no deducible: MXN 1,830',
    ]);
    setLanguage('en');
    expect((await PREVIEWS.politica_restaurantes(ctx()))[0]).toBe('1 restaurant invoice for MXN 2,000:');
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/legal_parameters/);
    expect(params).toEqual(['e', 'income_tax.restaurant_deductible_rate']);
  });

  it('restaurants preview: two rates in the history are both shown; a CFDI with no rate in force refuses by key', async () => {
    // 2,000.00 at 8.5 % + 1,000.00 at 4 % (a synthetic reform): 170.00 + 40.00 = 210.00 deductible, 2,790.00 not.
    mockQuery.mockResolvedValue({
      rows: [{ n: '2', total: '3000', deductible: '210.0000', min_rate: '0.0400', max_rate: '0.0850', unrated: '0', first_unrated: null }],
    });
    setLanguage('en');
    expect(await PREVIEWS.politica_restaurantes(ctx())).toEqual([
      '2 restaurant invoices for MXN 3,000:',
      '  · deductible (4%–8.5%): MXN 210',
      '  · non-deductible: MXN 2,790',
    ]);
    // The aggregate, then the reader asked why: no row on that date, and none at all.
    mockQuery
      .mockResolvedValueOnce(restaurants({ unrated: '1', first_unrated: '2013-06-01' }))
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ effectiveFrom: null }] });
    await expect(PREVIEWS.politica_restaurantes(ctx())).rejects.toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE',
      messageKey: { params: { key: 'income_tax.restaurant_deductible_rate', date: '2013-06-01', gap: 'never_loaded' } },
    });
  });

  it('the shadow line reads the floors from the code constants, in both languages', async () => {
    mockQuery.mockResolvedValue({ rows: [{ status: 'approved', n: '12' }] });
    mockShadow.mockResolvedValue({
      veredictos: 5, dias_con_veredictos: 1, decididos: 3, corregidos: 0, tasa_acuerdo: '0.900',
    });
    setLanguage('en');
    const en = await PREVIEWS.ingest_auto_post(ctx());
    expect(en[0]).toBe('Of the 12 drafts I have proposed so far:');
    expect(en.at(-1)).toContain(
      `requires at least ${FLOOR_SOMBRA_DIAS} days, ${FLOOR_SOMBRA_VEREDICTOS} decided and ${FLOOR_SOMBRA_ACUERDO.toFixed(2)} agreement`
    );
    setLanguage('es');
    const es = await PREVIEWS.ingest_auto_post(ctx());
    expect(es[0]).toBe('De los 12 borradores que he propuesto hasta ahora:');
    expect(es.at(-1)).toContain('sombra: 5 veredictos en 1 día');
    expect(es.at(-1)).toContain('3 decididos por una persona, acuerdo 0.90');
    mockShadow.mockResolvedValue({
      veredictos: 1, dias_con_veredictos: 1, decididos: 1, corregidos: 0, tasa_acuerdo: null,
    });
    expect((await PREVIEWS.ingest_auto_post(ctx())).at(-1)).toContain('1 decidido por una persona, acuerdo —');
  });

  it('the track record reads the shadow floor constant, not a literal 10', async () => {
    mockShadow.mockResolvedValue({ veredictos: 0, dias_con_veredictos: 0, decididos: 0, corregidos: 0, tasa_acuerdo: null });
    setLanguage('en');
    mockQuery.mockResolvedValue({ rows: [{ status: 'approved', n: String(FLOOR_SOMBRA_VEREDICTOS - 1) }] });
    expect((await PREVIEWS.ingest_auto_post(ctx()))[2]).toBe(t('policy_preview.auto_post.too_few'));
    mockQuery.mockResolvedValue({ rows: [{ status: 'approved', n: String(FLOOR_SOMBRA_VEREDICTOS) }] });
    expect((await PREVIEWS.ingest_auto_post(ctx()))[2]).toBe(t('policy_preview.auto_post.track_record'));
  });

  it('the probed thresholds and caps are the catalog options, so a new option gets its line', async () => {
    setLanguage('en');
    const values = (key: string) => getPolicySpec(key)!.options.map((o) => Number(o.value));
    mockQuery.mockResolvedValue(invoices([100, 6000, 30000, 60000]));
    const lines = async (fn: keyof typeof PREVIEWS) => (await PREVIEWS[fn](ctx())).length;
    const before = { threshold: await lines('umbral_capitalizacion_mxn'), cap: await lines('ingest_auto_post_max_monto') };
    const thresholdSpec = getPolicySpec('umbral_capitalizacion_mxn')!;
    const capSpec = getPolicySpec('ingest_auto_post_max_monto')!;
    expect(before.threshold).toBe(1 + values('umbral_capitalizacion_mxn').length);
    expect(before.cap).toBe(4 + values('ingest_auto_post_max_monto').length);
    thresholdSpec.options.push({ value: '100000', label: 'probe' });
    capSpec.options.push({ value: '100000', label: 'probe' });
    try {
      expect(await lines('umbral_capitalizacion_mxn')).toBe(before.threshold + 1);
      expect(await lines('ingest_auto_post_max_monto')).toBe(before.cap + 1);
    } finally {
      thresholdSpec.options.pop();
      capSpec.options.pop();
    }
  });
});

describe('previewText: words and separators follow the SAME language', () => {
  it('each explicit language agrees with its own formatter, whatever the active one is', () => {
    setLanguage('en');
    const es = previewText('es');
    expect(es.t('policy_preview.inventory.none')).toBe(t('policy_preview.inventory.none', {}, 'es'));
    expect(es.money(12345, 'MXN')).toBe(formatMoney('12345.0000', { currency: 'MXN', fractionDigits: 0, locale: 'es-MX' }));
    expect(es.number(1234.5, { minimumFractionDigits: 1 })).toBe(formatNumber(1234.5, { minimumFractionDigits: 1, locale: 'es-MX' }));
    setLanguage('es');
    const en = previewText('en');
    expect(en.t('policy_preview.inventory.none')).toBe(t('policy_preview.inventory.none', {}, 'en'));
    expect(en.money(12345, 'MXN')).toBe(formatMoney('12345.0000', { currency: 'MXN', fractionDigits: 0, locale: 'en-US' }));
    expect(en.percent(0.085, { maximumFractionDigits: 1 })).toBe(formatPercent(0.085, { maximumFractionDigits: 1, locale: 'en-US' }));
  });

  it('percentages come from the formatter: no space before the sign, same as the catalog prose', () => {
    for (const language of ['es', 'en'] as const) {
      const text = previewText(language);
      expect(text.percent(0.75)).toBe('75%');
      expect(text.percent(0.085, { maximumFractionDigits: 1 })).toBe('8.5%');
    }
  });
});
