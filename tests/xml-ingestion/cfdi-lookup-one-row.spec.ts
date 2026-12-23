import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));

import { query } from '../../src/database/connection.js';
import { findCfdiId, getCfdiByUuid, getClassificationTrail } from '../../src/services/xml-ingestion/cfdi-query-service.js';

/**
 * MNE-001-680, MNE-001-724 · the reader of a CFDI by UUID picks no row when it
 * is given two. The unique indexes of migration 420 do not let an entity hold
 * two, so the database's answer is written here by hand.
 */
const UPPER = 'A1B2C3D4-E5F6-4A7B-8C9D-E0F1A2B3C4D5';
const LOWER = UPPER.toLowerCase();
const answer = query as unknown as Mock;

beforeEach(() => answer.mockReset());

describe('a UUID the database answers with two rows', () => {
  it.each([
    ['the id of the mirror', findCfdiId],
    ['the CFDI', getCfdiByUuid],
    ['the trail of the classifier', getClassificationTrail],
  ] as const)('%s: refused by key, naming both, whatever the case typed', async (_what, read) => {
    for (const typed of [UPPER, LOWER]) {
      answer.mockResolvedValue({ rows: [{ id: '1', cfdi_uuid: UPPER }, { id: '2', cfdi_uuid: LOWER }] });
      await expect(read('entity', typed)).rejects.toMatchObject({
        statusCode: 409,
        messageKey: { key: 'cfdi.lookup.same_uuid_twice', params: { uuid: typed, count: 2, stored: `${UPPER}, ${LOWER}` } },
      });
    }
  });

  it('one row is the answer, and none is «not there»', async () => {
    answer.mockResolvedValueOnce({ rows: [{ id: '1', cfdi_uuid: UPPER }] });
    expect(await findCfdiId('entity', LOWER)).toBe('1');
    answer.mockResolvedValueOnce({ rows: [] });
    expect(await findCfdiId('entity', LOWER)).toBeUndefined();
  });
});
