/**
 * MNE-001-733 part b (#1369), src/services/policy: every refusal of an answer
 * to the panel (`pending define`) is a key of the catalogue.
 */
import { beforeEach, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));
vi.mock('../../../src/ai/shadow-verdicts.js', () => ({ concordanciaSombra: vi.fn() }));
vi.mock('../../../src/services/jurisdiction/legal-parameters.js', () => ({ legalParameterAt: vi.fn() }));

import { concordanciaSombra } from '../../../src/ai/shadow-verdicts.js';
import { query } from '../../../src/database/connection.js';
import { legalParameterAt } from '../../../src/services/jurisdiction/legal-parameters.js';
import type { PolicySpec } from '../../../src/services/policy/pending-catalog.js';
import { changePolicyHint } from '../../../src/services/policy/policy-hint.js';
import { exigirPisoLegal, resolvePolicy } from '../../../src/services/policy/policy-service.js';
import { assertInDomain } from '../../../src/services/policy/answer-check.js';
import { refusal, said, textsByKey, type Said, type Site } from '../../helpers/texts-by-key.js';

beforeEach(() => {
  (query as unknown as Mock).mockReset().mockResolvedValue({ rowCount: 1, rows: [] });
});

const invalid = (act: () => unknown): Promise<Said> => refusal(act, 'VALIDATION_ERROR', 422);
/** A policy that is an amount between one and ten with two decimals. */
const amount = (change: Partial<NonNullable<PolicySpec['dominio']>>, value: string) => () =>
  assertInDomain(
    { key: 'some_policy', dominio: { tipo: 'numero', unidad: 'MXN', min: '1', decimales: 2, ...change } } as PolicySpec,
    value
  );
const floor = (sourceNote: string | null) => () => {
  (legalParameterAt as unknown as Mock).mockResolvedValue({ value: '15.0000', sourceNote });
  return exigirPisoLegal('dias_aguinaldo', '10', '2026-12-20');
};
const answer = (key: string, value: string) => () => resolvePolicy({ tenantId: 't-1', entityId: 'e-1' }, key, value, 'someone@test');
const evidence = (agreement: string | null) => () => {
  (concordanciaSombra as unknown as Mock).mockResolvedValue({
    veredictos: 3, decididos: 3, acuerdos: 3, corregidos: 0, tasa_acuerdo: agreement, dias_con_veredictos: 2,
  });
  return answer('ingest_auto_post', 'on')();
};

const SITES: readonly Site[] = [
  ['an amount that is a word', () => invalid(amount({}, 'plenty'))],
  ['an amount that is not finite', () => invalid(amount({}, 'Infinity'))],
  ['an amount with three decimals', () => invalid(amount({}, '2.125'))],
  ['an amount under the bound', () => invalid(amount({}, '0.50'))],
  ['an amount over the ceiling, with its reason', () => invalid(amount({ max: '10', porQueElTope: 'The ceiling is ours.' }, '11'))],
  ['an amount over a ceiling with no reason', () => invalid(amount({ max: '10' }, '11'))],
  ['a vacation premium typed as a percentage', () => invalid(answer('prima_vacacional_pct', '25'))],
  ['how to change an answer', () => Promise.resolve(said(changePolicyHint('some_policy')))],
  ['a value under the floor of the law, with its source', () => invalid(floor('LFT art. 87.'))],
  ['a value under the floor of the law, with no source', () => invalid(floor(null))],
  ['a blank answer', () => invalid(answer('capitalization_threshold_mxn', '   '))],
  ['auto-posting without its evidence', () => invalid(evidence('0.500'))],
  ['auto-posting with no agreement measured', () => invalid(evidence(null))],
];

textsByKey('MNE-001-733', '../../fixtures/policy/policy-texts-es.json', SITES);
