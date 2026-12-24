import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => {
  const query = vi.fn();
  // One client, whose statements land in the same list, in the order they ran.
  return { query, withTransaction: <T>(work: (client: unknown) => T): T => work({ query }) };
});

import { query } from '../../../src/database/connection.js';
import { explainPolicy, getPolicy, getPolicyNumber, resolvePolicy } from '../../../src/services/policy/policy-service.js';
import { POLICY_CATALOG, getPolicySpec, specIn } from '../../../src/services/policy/pending-catalog.js';
import { currentOption, whyNotAnAnswer, whyUnreadable } from '../../../src/services/policy/answer-check.js';
import { isUnknownPolicyValue } from '../../../src/services/policy/policy-hint.js';
import { AppError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-1276 (#1520): the panel keeps only answers of the key, and a reader
// that finds one it does not know stops and names it.
//
// `resolvePolicy` used to file any text with a note, and each reader decided
// what to do with it: some refused, others read an option of their own choice.
// The check is one, `assertAnswer`, on the write and on the read.
// ============================================================

const mockQuery = query as unknown as Mock;
const ctx = { tenantId: 't', entityId: 'e' };

/** One panel row for the reads, and one written row to every other statement. */
const stored = (row: Record<string, unknown>, asked = 'MX') =>
  mockQuery.mockResolvedValue({ rows: [{ asked_jurisdiction: asked, ...row }], rowCount: 1 });
const answered = (value: string, asked = 'MX') => stored({ status: 'resolved', resolved_value: value, default_value: 'x' }, asked);
const written = () => mockQuery.mock.calls.some(([sql]) => /UPDATE|INSERT/.test(String(sql)));

beforeEach(() => mockQuery.mockReset());

/** The keys that are not a closed list, each class as the catalogue declares it. */
const NUMBERS = [
  'cfdi_tolerancia_cuadre', 'cotejo_monto_maximo_auto', 'cotejo_umbral_confianza', 'dias_aguinaldo',
  'efirma_max_accesos_diarios', 'ingest_auto_post_max_monto', 'prima_vacacional_pct', 'rep_tolerancia_importe',
  'rep_ventana_dias', 'umbral_anticipado_mxn', 'umbral_capitalizacion_mxn',
];
const TYPED = ['vacation_days_schedule', 'zona_horaria'];

describe('the catalogue says which class each key is', () => {
  it('eleven numbers, two typed values, and every other key a closed list', () => {
    expect(POLICY_CATALOG.filter((s) => s.dominio).map((s) => s.key).sort()).toEqual(NUMBERS);
    expect(POLICY_CATALOG.filter((s) => s.typedAs).map((s) => s.key).sort()).toEqual(TYPED);
    expect(POLICY_CATALOG.filter((s) => s.dominio && s.typedAs)).toEqual([]);
  });

  it('every default and every option of every key reads, in each jurisdiction, and so does each retired option', () => {
    for (const spec of POLICY_CATALOG) {
      for (const code of [null, 'MX', 'US'] as const) {
        const { options, defaultValue } = specIn(spec, code);
        expect(whyNotAnAnswer(spec.key, defaultValue, code), `${spec.key} ${code} ${defaultValue}`).toBeNull();
        // The schedule's bare option asks for its days after a colon: the parser says so.
        if (spec.typedAs === 'vacation_schedule') continue;
        for (const o of options) expect(whyNotAnAnswer(spec.key, o.value, code), `${spec.key} ${o.value}`).toBeNull();
      }
      for (const r of spec.retiredOptions ?? []) {
        expect(whyNotAnAnswer(spec.key, currentOption(spec, r.retired), 'MX'), `${spec.key} ${r.retired}`).toBeNull();
      }
    }
  });
});

describe('the write: what is not an answer is refused and nothing is stored', () => {
  it('a closed list: with the options in the text', async () => {
    answered('x');
    const refusal = await resolvePolicy(ctx, 'apertura_modo_de_carga', 'algo-raro', 'u@x').catch((e: unknown) => e as AppError);
    expect(refusal).toMatchObject({ code: 'VALIDATION_ERROR', messageKey: { key: 'error.VALIDATION_ERROR.policy.not_an_option' } });
    for (const o of getPolicySpec('apertura_modo_de_carga')!.options) {
      expect((refusal as AppError).localized('en')).toContain(o.value);
      expect((refusal as AppError).localized('es')).toContain(o.value);
    }
    expect(written()).toBe(false);
  });

  it.each([
    ['umbral_capitalizacion_mxn', 'veinte mil'],
    ['umbral_anticipado_mxn', '-1'],
    ['rep_ventana_dias', 'dos semanas'],
    ['cotejo_umbral_confianza', '98'],
    ['efirma_max_accesos_diarios', '0'],
    ['zona_horaria', 'America/Mexico'],
    ['vacation_days_schedule', 'firm_table'],
  ])('a key with a value of its own is refused by its own rule, never as «not an option»: %s = %s', async (key, value) => {
    answered('x');
    const refusal = await resolvePolicy(ctx, key, value, 'u@x').catch((e: unknown) => e as AppError);
    expect(refusal).toBeInstanceOf(AppError);
    expect((refusal as AppError).messageKey?.key).not.toBe('error.VALIDATION_ERROR.policy.not_an_option');
    expect(written()).toBe(false);
  });

  it.each([
    ['umbral_capitalizacion_mxn', '7350.55'],
    ['ingest_auto_post_max_monto', '1234'],
    ['rep_ventana_dias', '9'],
    ['cotejo_umbral_confianza', '0.97'],
    ['zona_horaria', 'America/Chihuahua'],
  ])('and a value inside it, on no list, is filed as before: %s = %s', async (key, value) => {
    answered('x');
    await resolvePolicy(ctx, key, value, 'u@x');
    const update = (mockQuery.mock.calls as [string, unknown[]][]).find(([sql]) => sql.includes('UPDATE policy_decisions'));
    expect(update?.[1].slice(0, 3)).toEqual([value, 'u@x', null]);
  });
});

describe('the read: a stored answer nobody can read stops, whoever asks', () => {
  it.each([
    ['apertura_modo_de_carga', 'algo-raro'],
    ['cierre_recierre_de_periodo_reabierto', 'incrementales'],
    ['umbral_capitalizacion_mxn', 'n/a'],
    ['zona_horaria', 'Mexico'],
    ['ingest_auto_post', ''],
  ])('%s = %j', async (key, value) => {
    answered(value);
    const refusal = await getPolicy(ctx, key).catch((e: unknown) => e as AppError);
    expect(isUnknownPolicyValue(refusal)).toBe(true);
    for (const language of ['en', 'es'] as const) {
      const text = (refusal as AppError).localized(language);
      expect(text).toContain(key);
      expect(text).toContain(`"${value}"`);
      expect(text).toContain(`mnemosine pending reopen ${key}`);
      expect(text).toContain(`mnemosine pending define ${key}`);
    }
    expect(mockQuery.mock.calls.every(([sql]) => !/UPDATE|INSERT|DELETE/.test(String(sql)))).toBe(true);
  });

  it('it names the options of the jurisdiction the read was for', async () => {
    answered('dof', 'US');
    await expect(getPolicy(ctx, 'fuente_tipo_cambio')).rejects.toThrow(/for a United States entity: manual \| fed\./);
    answered('fed', 'MX');
    await expect(getPolicy(ctx, 'fuente_tipo_cambio')).rejects.toThrow(/for a Mexican entity: dof \| fix_banxico \| manual\./);
    answered('fed', 'US');
    expect((await getPolicy(ctx, 'fuente_tipo_cambio')).value).toBe('fed');
  });

  it('a number is not turned into its default either', async () => {
    answered('veinte');
    await expect(getPolicyNumber(ctx, 'rep_ventana_dias')).rejects.toMatchObject({ code: 'POLICY_VALUE_UNKNOWN' });
  });

  it('a stored default of an older catalogue is said to be the default, not the firm’s answer', async () => {
    stored({ status: 'pending', resolved_value: null, default_value: 'opcion_vieja' });
    await expect(getPolicy(ctx, 'apertura_modo_de_carga')).rejects.toThrow(/^The stored default of the policy/);
  });

  it('a retired option is read as the one that replaced it, and a key the catalogue no longer has is not judged', async () => {
    const spec = POLICY_CATALOG.find((s) => s.retiredOptions?.length)!;
    const [{ retired, readAs }] = spec.retiredOptions!;
    answered(retired);
    expect((await getPolicy(ctx, spec.key)).value).toBe(readAs);
    answered('tolerancia');
    expect((await getPolicy(ctx, 'severidad_resultado_sin_barrer')).value).toBe('bloquear_cierre');
    answered('whatever');
    expect((await getPolicy(ctx, 'a_key_of_another_time')).value).toBe('whatever');
  });

  it('explainPolicy shows the value and says why no reader takes it', async () => {
    answered('algo-raro');
    const e = await explainPolicy(ctx, 'apertura_modo_de_carga');
    expect(e.effective.value).toBe('algo-raro');
    expect(e.unreadable?.messageKey?.key).toBe('error.VALIDATION_ERROR.policy.not_an_option');
  });

  it('the listings choose the value as getPolicy does: a dismissed row runs on its default', () => {
    const row = { key: 'apertura_modo_de_carga', default_value: 'algo-raro', resolved_value: 'borrador', asked_jurisdiction: 'MX' };
    expect(whyUnreadable({ ...row, status: 'resolved' })).toBeNull();
    expect(whyUnreadable({ ...row, status: 'dismissed' })?.message).toContain('algo-raro');
  });
});
