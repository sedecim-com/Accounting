import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
}));

import { parseNdjson, stageEntryImport } from '../../../src/services/accounting/entry-import-service.js';
import { withTransaction } from '../../../src/database/connection.js';

// ============================================================
// MNE-001-771 (#592) · `entry import` stages the rows of a file in ONE
// statement, not one per row.
//
// By hand: a file of 3,000 entries used to cost 1 header insert + 3,000 row
// inserts = 3,001 statements inside the transaction. Now it is 1 + 1 = 2,
// whatever the size of the file.
// ============================================================

const clientQuery = vi.fn();
const mockTx = withTransaction as unknown as Mock;

beforeEach(() => {
  clientQuery.mockReset();
  clientQuery.mockResolvedValue({ rows: [], rowCount: 0 });
  mockTx.mockReset();
  mockTx.mockImplementation((fn: (c: { query: unknown }) => unknown) => fn({ query: clientQuery }));
});

const ROWS = 3000;

/** Every seventh line is not JSON and every eleventh entry is one-sided: both stay in the batch with their error. */
function file(): string {
  const lines: string[] = [];
  for (let i = 1; i <= ROWS; i += 1) {
    if (i % 7 === 0) lines.push(`not json ${i}`);
    else if (i % 11 === 0) lines.push(JSON.stringify({ date: '2026-08-20', lines: [{ account: '6100', debit: '1.00' }] }));
    else
      lines.push(
        JSON.stringify({
          date: '2026-08-20',
          description: `Entry "${i}", with \\ and {braces}`,
          lines: [{ account: '6100', debit: `${i}.00` }, { account: '1110', credit: `${i}.00` }],
        })
      );
  }
  return lines.join('\n');
}

describe('MNE-001-771 · stageEntryImport writes the rows in one statement', () => {
  it(`a file of ${ROWS} rows costs 2 statements in the transaction: the header and the rows`, async () => {
    const parsed = parseNdjson(file());
    expect(parsed.filas).toHaveLength(ROWS);

    const r = await stageEntryImport(
      { tenantId: 't-1', entityId: 'e-1' },
      { layout: 'ndjson', fileName: 'big.ndjson', fileHash: 'h', lote: parsed },
      'user-1'
    );

    expect(mockTx).toHaveBeenCalledTimes(1);
    expect(clientQuery).toHaveBeenCalledTimes(2);
    expect(String(clientQuery.mock.calls[0][0])).toMatch(/INSERT INTO journal_entry_import_batches/);
    const [sql, params] = clientQuery.mock.calls[1] as [string, unknown[]];
    expect(sql).toMatch(/INSERT INTO journal_entry_import_rows/);
    expect(sql).toMatch(/unnest\(/);
    expect(params).toHaveLength(6);

    // The same content as the per-row insert, in the parser's order.
    const [tenant, batch, ids, numbers, payloads, errors] = params as [string, string, string[], number[], string[], (string | null)[]];
    expect(tenant).toBe('t-1');
    expect(batch).toBe(r.batchId);
    expect(new Set(ids).size).toBe(ROWS);
    expect(numbers).toEqual(Array.from({ length: ROWS }, (_, i) => i + 1));
    expect(payloads).toEqual(parsed.filas.map((f) => JSON.stringify(f.payload ?? {})));
    expect(errors).toEqual(parsed.filas.map((f) => f.parse_error));
    expect(errors.filter((e) => e === null)).toHaveLength(parsed.validas);
    expect(r).toEqual({ batchId: r.batchId, validas: parsed.validas, invalidas: parsed.invalidas });
  });

  it('a file of 1 row costs the same 2 statements', async () => {
    const parsed = parseNdjson('{"date":"2026-08-20","lines":[{"account":"6100","debit":"1"},{"account":"1110","credit":"1"}]}');
    await stageEntryImport({ tenantId: 't-1', entityId: 'e-1' }, { layout: 'ndjson', fileName: 'one.ndjson', fileHash: 'h', lote: parsed }, 'user-1');
    expect(clientQuery).toHaveBeenCalledTimes(2);
  });

  it('an empty file is refused before any statement, as before', async () => {
    await expect(
      stageEntryImport({ tenantId: 't-1', entityId: 'e-1' }, { layout: 'ndjson', fileName: 'e', fileHash: 'h', lote: parseNdjson('') }, 'u')
    ).rejects.toThrow(/nada que preparar/);
    expect(mockTx).not.toHaveBeenCalled();
  });
});
