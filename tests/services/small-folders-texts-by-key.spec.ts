/**
 * MNE-001-733 part b (#1369), src/services/webhooks, idempotency, blockchain
 * and audit: what they tell a person is a key of the catalogue, and what only a
 * developer reads is English prose.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(),
  currentTenant: vi.fn(() => undefined),
  withTenant: vi.fn((_tenant: string, act: () => unknown) => act()),
  withTransaction: vi.fn((act: (client: unknown) => unknown) => act({ query })),
}));
vi.mock('../../src/services/webhooks/webhook-service.js', () => ({ deliverWebhook: vi.fn() }));
vi.mock('../../src/services/reporting/report-service.js', () => ({ getPeriodMovementByAccountType: vi.fn(async () => []) }));
vi.mock('../../src/database/scope.js', () => ({ requireByIdInScope: vi.fn(async () => ({ id: 'p-1' })), tenantScope: vi.fn() }));

import { judgeLanguage } from '../../scripts/language/extract.js';
import { query } from '../../src/database/connection.js';
import { tenantDe } from '../../src/services/audit/audit-log.js';
import { bitcoinAnchorService } from '../../src/services/blockchain/bitcoin-anchor.js';
import { blockchainOrchestrator } from '../../src/services/blockchain/orchestrator.js';
import { mirarLlave } from '../../src/services/idempotency/idempotency-store.js';
import { barrerEntregasVencidas, type OpcionesBarrido } from '../../src/services/webhooks/barrido-entregas.js';
import { deliverWebhook } from '../../src/services/webhooks/webhook-service.js';
import { refusal, said, textsByKey, type Said, type Site } from '../helpers/texts-by-key.js';

const mockQuery = query as unknown as Mock;
const mockDeliver = deliverWebhook as unknown as Mock;
beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
  mockDeliver.mockReset().mockResolvedValue(undefined);
});

/** What the database answers, by a fragment of the statement; the first match wins. */
const answers = (...pairs: ReadonlyArray<readonly [fragment: string, rows: unknown[]]>) =>
  mockQuery.mockImplementation(async (sql: string) => ({
    rows: pairs.find(([fragment]) => sql.includes(fragment))?.[1] ?? [], rowCount: 1,
  }));

/** The one line the sweep traces for one due delivery. */
async function traced(options: OpcionesBarrido, delivery: Record<string, unknown>, outcome?: Record<string, unknown>): Promise<Said> {
  const due = { id: 'd-1', webhook_id: 'w-1', event: 'invoice.created', attempt_count: 1, payload: {}, retry_config: null, ...delivery };
  answers(['COUNT(', [{ n: '0' }]], ['SELECT d.* FROM webhook_deliveries', outcome ? [outcome] : []], ['webhook_deliveries', [due]]);
  const lines: Array<Parameters<NonNullable<OpcionesBarrido['traza']>>[0]> = [];
  await barrerEntregasVencidas({ tenantId: 't-1', traza: (l) => lines.push(l), ...options });
  expect(lines).toHaveLength(1);
  return said(lines[0]);
}

const SITES: readonly Site[] = [
  ['a rehearsed delivery', () => traced({ marchaSeca: true }, {})],
  ['a rehearsed delivery on its last attempt', () => traced({ marchaSeca: true }, { attempt_count: 50 })],
  ['a delivery that could not be processed', () => {
    mockDeliver.mockRejectedValueOnce(new Error('connection lost'));
    return traced({}, {});
  }],
  ['a delivery that arrived', () => traced({}, {}, { status: 'success', attempt_count: 2 })],
  ['a delivery to try again', () => traced({}, {}, { status: 'pending', attempt_count: 2 })],
  ['a delivery that ran out of attempts', () => traced({}, {}, { status: 'failed', attempt_count: 5 })],
  ['a delivery whose row is gone', () => traced({}, {})],
  ['a key used with another payload', () => {
    answers(['idempotency_keys', [{ payload_hash: 'other', resultado: {} }]]);
    return refusal(() => mirarLlave({ tenantId: 't-1' }, { scope: 'bill.pay', clave: 'K-1', payloadHash: 'mine' }), 'RESOURCE_ALREADY_EXISTS', 409);
  }],
  ['a rounding stored as zero', () => {
    answers(['disclosure_config', [{ minimum_aggregation_count: 5, round_to_nearest: '0.00' }]]);
    return refusal(
      () => blockchainOrchestrator.publishAggregates({ tenantId: 't-1', entityId: 'e-1', periodId: 'p-1' } as never),
      'VALIDATION_ERROR', 422
    );
  }],
];

textsByKey('MNE-001-733', '../fixtures/services/small-folders-texts-es.json', SITES);

describe('MNE-001-733 · what no person reads is English prose', () => {
  const english = (text: string) => expect(judgeLanguage(text).spanish, text).toBe(false);

  it('the audit row with no tenant', async () => {
    const error = await tenantDe({ query: async () => ({ rows: [] }) } as never, 'e-1').catch((e: unknown) => e as Error);
    english((error as Error).message);
    expect((error as Error).message).toContain('e-1');
  });

  it('the seal of a period with entries not yet attested', async () => {
    answers(['FROM journal_entries', [{ id: '1', entry_hash: '0xa' }, { id: '2', entry_hash: null }]]);
    const error = await blockchainOrchestrator
      .commitPeriod({ tenantId: 't-1', entityId: 'e-1', periodId: 'p-1' } as never)
      .catch((e: unknown) => e as Error);
    english((error as Error).message);
    expect((error as Error).message).toContain('2 posted entries and 1 not attested');
  });

  it('the verification note of a simulated anchor', async () => {
    answers(['bitcoin_anchor_entries', [{ bitcoin_txid: 'made-up', merkle_proof: '[]', is_simulated: true }]]);
    const proof = await bitcoinAnchorService.getBitcoinProof('0xa');
    english(proof!.verificationCode);
    expect(proof).toMatchObject({ isSimulated: true, explorerUrl: null });
  });
});
