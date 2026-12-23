/**
 * MNE-001-733 part b (#1369), src/services/integrations: what the stamping
 * providers refuse is a key of the catalogue. No network: the transport of the
 * adapter is a function of this file, and its credentials are made up.
 */
import { vi } from 'vitest';

const { stored } = vi.hoisted(() => ({ stored: { credentials: null as Record<string, unknown> | null } }));
vi.mock('../../src/services/integrations/base/registry.js', () => ({
  integrationRegistry: {
    loadCredentials: vi.fn(async () => stored.credentials),
    saveCredentials: vi.fn(async () => undefined),
    getCredentialInfo: vi.fn(async () => null),
    register: vi.fn(),
  },
}));

import { config } from '../../src/config/index.js';
import { assertPuedeTimbrar } from '../../src/services/integrations/mexico/pac/simulacion.js';
import {
  SovosReachcoreAdapter, type SovosCredentials,
} from '../../src/services/integrations/mexico/pac/sovos-reachcore-adapter.js';
import { refusal, said, textsByKey, type Said, type Site } from '../helpers/texts-by-key.js';

const CTX = { tenantId: 't-1', userId: 'u-1' };
const KEY = { apiKey: 'made-up', environment: 'uat' };
const UNSET = 'SOVOS_API_KEY_MNE_733_UNSET';
const OTHER_NAME = 'MY_STAMPING_KEY';

const adapter = (status: number, body: string) => new SovosReachcoreAdapter(async () => ({ status, body }));
const failed = (code: string, message: string) =>
  `<Error><Code>InvalidRequest</Code>${message}<InnerErrors><Error><Code>${code}</Code></Error></InnerErrors></Error>`;
const MESSAGE = '<Message>Bad structure</Message>';

const configure = (change: Record<string, unknown>) =>
  refusal(() => adapter(200, '').configure({ ...KEY, ...change } as SovosCredentials, CTX), 'INVALID_CONFIG', 422);
const stamp = (code: string, status: number, body: string, credentials: typeof stored.credentials = KEY, xml = '<c/>') => {
  stored.credentials = credentials;
  return refusal(() => adapter(status, `<Answer>${body}</Answer>`).stamp(xml, CTX), code, 422);
};
const cancel = (body: string) => {
  stored.credentials = KEY;
  const request = { uuid: 'UUID-1', rfcEmisor: 'AAA010101AAA', reason: '02' } as const;
  return refusal(() => adapter(200, `<Answer>${body}</Answer>`).cancel(request, CTX), 'PAC_ERROR', 422);
};
const health = async (status: number, credentials: typeof stored.credentials): Promise<Said> => {
  stored.credentials = credentials;
  return said((await adapter(status, '').healthCheck(CTX)).error);
};
const simulated = (env: string) => {
  const before = config.env;
  Object.assign(config, { env });
  return refusal(() => assertPuedeTimbrar('finkok', true), 'PAC_SIMULADO', 422).finally(() => { Object.assign(config, { env: before }); });
};

const SITES: readonly Site[] = [
  ['a simulated provider in production', () => simulated('production')],
  ['a simulated provider elsewhere', () => simulated('development')],
  ['a configuration with no key', () => configure({ apiKey: undefined })],
  ['a configuration with an unknown environment', () => configure({ environment: 'prod' })],
  ['a configuration whose variable is empty', () => configure({ apiKey: undefined, apiKeyEnv: UNSET })],
  ['a configuration whose variable has another name', () => configure({ apiKey: undefined, apiKeyEnv: OTHER_NAME })],
  ['a stored variable with another name', () => stamp('PAC_NOT_CONFIGURED', 200, '', { apiKeyEnv: OTHER_NAME, environment: 'uat' })],
  ['a rejection that is bare text', () => stamp('PAC_ERROR', 200, '<Error>Closed for the night</Error>')],
  ['a rejection with its code', () => stamp('PAC_ERROR', 200, failed('203', MESSAGE))],
  ['a rejection with no message', () => stamp('PAC_ERROR', 200, failed('203', ''))],
  ['a key the provider refuses', () => stamp('PAC_AUTH', 200, failed('101', MESSAGE))],
  ['a document already stamped', () => stamp('PAC_YA_TIMBRADO', 200, failed('311', MESSAGE))],
  ['an answer with no stamp', () => stamp('PAC_RESPUESTA_ILEGIBLE', 200, '<Nothing/>')],
  ['an envelope over the limit', () => stamp('PAC_PETICION_GRANDE', 200, '', KEY, 'x'.repeat(10 * 1024 * 1024))],
  ['a tenant with no configuration', () => stamp('PAC_NOT_CONFIGURED', 200, '', null)],
  ['a stored variable that is empty', () => stamp('PAC_NOT_CONFIGURED', 200, '', { apiKeyEnv: UNSET, environment: 'uat' })],
  ['a stored configuration with no key', () => stamp('PAC_NOT_CONFIGURED', 200, '', { environment: 'uat' })],
  ['reason 01 with no replacement', () =>
    refusal(() => adapter(200, '').cancel({ uuid: 'UUID-1', rfcEmisor: 'AAA010101AAA', reason: '01' }, CTX), 'VALIDATION_FAILED', 422)],
  ['a cancellation refused', () => cancel(`<Error>${MESSAGE}</Error>`)],
  ['a balance that cannot be read', () => {
    stored.credentials = KEY;
    return refusal(() => adapter(503, '').getRemainingStamps(CTX), 'PAC_ERROR', 422);
  }],
  ['a connection test with a refused key', () => health(401, KEY)],
  ['a connection test with no configuration', () => health(200, null)],
];

textsByKey('MNE-001-733', '../fixtures/integrations/pac-texts-es.json', SITES);
