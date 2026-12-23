/**
 * MNE-001-733 part b (#1369), src/services/fx: every refusal of a line in
 * another currency and of the exchange rates is a key of the catalogue.
 */
import { beforeEach, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => {
  const query = vi.fn();
  return { query, withTransaction: (fn: (client: unknown) => unknown) => fn({ query }) };
});
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));

import { query } from '../../../src/database/connection.js';
import { verificarOrigenFx } from '../../../src/services/fx/conversion.js';
import * as rates from '../../../src/services/fx/rate-service.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import { refusal, textsByKey, type Said, type Site } from '../../helpers/texts-by-key.js';

const mockQuery = query as unknown as Mock;
const mockPolicy = getPolicy as unknown as Mock;
beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
  mockPolicy.mockReset();
});

type Line = Parameters<typeof verificarOrigenFx>[0];
/** 100.00 dollars at 18.50 on the debit side of line 2; each site breaks one field. */
const line = (change: Partial<Line>): Line => ({
  debit_amount: '1850.00', credit_amount: null, currency_code: 'USD', foreign_debit: '100.00', exchange_rate: '18.50', ...change,
});
const incomplete = (change: Partial<Line>): Promise<Said> =>
  refusal(() => verificarOrigenFx(line(change), 'MXN', 2), 'FX_ORIGEN_INCOMPLETO', 422);
const invalid = (act: () => unknown): Promise<Said> => refusal(act, 'VALIDATION_ERROR', 422);
const PAIR = { de: 'USD', a: 'MXN' };
const set = (rate: string) => () =>
  rates.fijarTipo({ par: PAIR, tasa: rate, fecha: '2026-09-03', fuente: 'dof', creadoPor: 'u-1' });

const SITES: readonly Site[] = [
  ['an origin with no currency', () => incomplete({ currency_code: null })],
  ['a currency that is not a code', () => incomplete({ currency_code: 'usd' })],
  ['the functional currency as a foreign one', () => incomplete({ currency_code: 'MXN' })],
  ['no rate', () => incomplete({ exchange_rate: null })],
  ['no foreign amount', () => incomplete({ foreign_debit: null })],
  ['neither a rate nor a foreign amount', () => incomplete({ exchange_rate: null, foreign_debit: null })],
  ['a debit whose origin is a credit', () => incomplete({ foreign_debit: null, foreign_credit: '100.00' })],
  ['a credit whose origin is a debit', () => incomplete({ debit_amount: null, credit_amount: '1850.00' })],
  ['an origin on both sides', () => incomplete({ foreign_credit: '100.00' })],
  ['a foreign amount that is not positive', () => incomplete({ foreign_debit: '-1' })],
  ['a foreign amount too fine for its column', () => incomplete({ foreign_debit: '100.00001' })],
  ['a rate that is not positive', () => incomplete({ exchange_rate: '0' })],
  ['a rate too fine for its column', () => incomplete({ exchange_rate: '18.50000000001' })],
  ['no functional amount', () => incomplete({ debit_amount: null })],
  ['a conversion that does not foot', () =>
    refusal(() => verificarOrigenFx(line({ debit_amount: '1850.01' }), 'MXN', 2), 'FX_CONVERSION_NO_CASA', 422)],
  ['a pair that is not a pair', () => invalid(() => rates.exigirPar('dollars'))],
  ['a pair of one currency', () => invalid(() => rates.exigirPar('USD/USD'))],
  ['an unknown source', () => invalid(() => rates.exigirFuente('newspaper'))],
  ['an unknown type of rate', () => invalid(() => rates.exigirTipoDeTasa('yearly'))],
  ['a rate that is not a number', () => invalid(set('abc'))],
  ['a rate of zero', () => invalid(set('0'))],
  ['a rate with eleven decimals', () => invalid(set('18.50000000001'))],
  ['a rate already published', () => {
    mockQuery.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }));
    return refusal(set('18.50'), 'RESOURCE_ALREADY_EXISTS', 409);
  }],
  ['a pair two sources published', () => {
    mockQuery
      .mockRejectedValueOnce(Object.assign(new Error('ambiguous'), { code: 'FX001' }))
      .mockResolvedValueOnce({ rows: [{ source: 'dof' }, { source: 'fix' }] });
    return refusal(() => rates.verTipo('t-1', PAIR, '2026-09-03'), 'FX_AMBIGUOUS_SOURCE', 422);
  }],
  ['a policy this reader does not know', () => {
    mockPolicy.mockResolvedValue({ value: 'bce' });
    return refusal(() => rates.tipoParaConversion('t-1', 'e-1', '2026-09-03', PAIR), 'FX_POLITICA_DESCONOCIDA', 422);
  }],
  ['a day the source of the policy did not publish', () => {
    mockPolicy.mockResolvedValue({ value: 'dof' });
    return refusal(() => rates.tipoParaConversion('t-1', 'e-1', '2026-09-03', PAIR), 'FX_SIN_TIPO_DE_LA_FUENTE', 422);
  }],
];

textsByKey('MNE-001-733', '../../fixtures/fx/fx-texts-es.json', SITES);
