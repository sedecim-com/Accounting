import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));

import { getPolicy, isAnswer, resolvePolicy, staleAnswer } from '../../../src/services/policy/policy-service.js';
import { POLICY_CATALOG, getPolicySpec } from '../../../src/services/policy/pending-catalog.js';
import { query } from '../../../src/database/connection.js';
import { textIn, ValidationError } from '../../../src/utils/errors.js';

/**
 * MNE-001-1307 · A key whose list the norm closed (it took an option away with a `refusal`) is answered with one of
 * its options and with nothing else, typed or stored. Every other key still files any text, with its note.
 */

const mockQuery = query as unknown as Mock;
const CTX = { tenantId: 't1', entityId: 'e1' };
const CLOSED = POLICY_CATALOG.filter((s) => s.retiredOptions?.some((o) => o.refusal));
const stored = (key: string, resolved_value: string | null, status = 'resolved') => {
  const spec = getPolicySpec(key)!;
  mockQuery.mockResolvedValue({ rowCount: 1, rows: [{ asked_jurisdiction: 'MX', key, status, resolved_value, default_value: spec.defaultValue, entity_id: 'e1', jurisdiction: null }] });
};
const refusal = async (key: string, value: string): Promise<ValidationError> => {
  const error = await resolvePolicy(CTX, key, value, 'it@example.test').then(() => null, (e: unknown) => e);
  expect(error, `${key} = ${JSON.stringify(value)}`).toBeInstanceOf(ValidationError);
  return error as ValidationError;
};

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rowCount: 1, rows: [] });
});

describe('a list the norm closed', () => {
  it('has a key to judge, and withheld_vat_credit_month is one', () => {
    expect(CLOSED.map((s) => s.key)).toContain('withheld_vat_credit_month');
  });

  it('refuses every text that is not an option, writes nothing, and says which ones are, in both languages', async () => {
    for (const { key, options, retiredOptions } of CLOSED) {
      for (const value of ['unknown', `${options[0].value} `, options[0].value.toUpperCase(), '0']) {
        const e = await refusal(key, value);
        expect(e.messageKey?.key).toBe('error.VALIDATION_ERROR.policy.not_an_option');
        for (const locale of ['en', 'es'] as const) for (const o of options) expect(textIn(e.messageKey!, locale)).toContain(o.value);
      }
      // A space beside the option the norm took away does not hide it: the refusal still cites the article.
      for (const { retired, refusal: text } of retiredOptions!) expect((await refusal(key, ` ${retired} `)).messageKey?.key).toBe(text);
    }
    expect(mockQuery).not.toHaveBeenCalled();
    await expect(resolvePolicy(CTX, 'withheld_vat_credit_month', 'after_remittance', 'it@example.test')).resolves.toEqual([]);
  });

  it('read back, such a text is not an answer: the default governs and what the row says is told apart; blank or pending too', async () => {
    const KEY = 'withheld_vat_credit_month';
    for (const [value, status] of [['payment_month ', 'resolved'], ['unknown', 'resolved'], ['', 'resolved'], ['unknown', 'pending'], ['payment_month', 'dismissed']]) {
      stored(KEY, value, status);
      expect(await getPolicy(CTX, KEY), `${status} ${JSON.stringify(value)}`).toMatchObject({ value: 'after_remittance', defined: false, retiredAnswer: value });
    }
    stored(KEY, 'payment_month');
    expect(await getPolicy(CTX, KEY)).toMatchObject({ value: 'after_remittance', defined: true, retiredAnswer: 'payment_month' });
    stored(KEY, 'after_remittance');
    expect([null, undefined].map((nothing) => staleAnswer(getPolicySpec(KEY), nothing))).toEqual([null, null]);
    const answered = await getPolicy(CTX, KEY);
    expect([answered.defined, answered.retiredAnswer]).toEqual([true, undefined]);
  });
});

describe('any other key', () => {
  it('still takes a text outside its options, files it with the note and reads it back as the answer', async () => {
    for (const [key, value] of [['umbral_capitalizacion_mxn', '7321'], ['zona_horaria', 'America/Monterrey'], ['fuente_tipo_cambio', 'otro']]) {
      mockQuery.mockResolvedValue({ rowCount: 1, rows: [] });
      await expect(resolvePolicy(CTX, key, value, 'it@example.test'), key).resolves.toEqual([]);
      expect((mockQuery.mock.lastCall as [string, unknown[]])[1].slice(0, 3)).toEqual([value, 'it@example.test', '[value outside the catalog]']);
      stored(key, value);
      expect(await getPolicy(CTX, key)).toMatchObject({ value, defined: true });
      expect([isAnswer(getPolicySpec(key), value), staleAnswer(getPolicySpec(key), value)]).toEqual([true, null]);
    }
    expect(staleAnswer(getPolicySpec('anexo24_niveles_a_presentar'), 'hasta_nivel_2')).toBe('hasta_nivel_2');
  });
});
