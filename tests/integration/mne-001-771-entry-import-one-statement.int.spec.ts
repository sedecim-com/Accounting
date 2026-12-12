import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, withTenant, withTransaction } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import {
  parseImportFile,
  stageEntryImport,
  type LoteParseado,
} from '../../src/services/accounting/entry-import-service.js';

// ============================================================
// MNE-001-771 (#592) · `entry import` stages the rows of a file in ONE
// statement, and what it stores is what the per-row insert stored.
//
// By hand: a csv of 3,000 lines grouped two by two is 1,500 entries, so 1,500
// rows. Before, the stage ran BEGIN, the tenant, the header, 1,500 row inserts
// and COMMIT = 1,504 statements; now BEGIN, tenant, header, rows, COMMIT = 5.
// ============================================================

let f: Fixture;
const ctx = () => ({ tenantId: f.tenantId, entityId: f.entityId });

/** The insert of `develop` 101b722c, one statement per row: the reference the new statement must match. */
async function stagePerRow(parsed: LoteParseado): Promise<string> {
  const batchId = uuidv4();
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO journal_entry_import_batches (
        id, tenant_id, entity_id, layout, file_name, file_hash, rows_total, rows_invalid, created_by
      ) VALUES ($1, $2, $3, 'csv', 'ref', 'ref', $4, $5, $6)`,
      [batchId, f.tenantId, f.entityId, parsed.filas.length, parsed.invalidas, f.userId]
    );
    for (const row of parsed.filas) {
      await client.query(
        `INSERT INTO journal_entry_import_rows (id, tenant_id, batch_id, row_number, payload, parse_error)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [uuidv4(), f.tenantId, batchId, row.row_number, JSON.stringify(row.payload ?? {}), row.parse_error]
      );
    }
  });
  return batchId;
}

interface Stored { row_number: number; tenant_id: string; payload: unknown; parse_error: string | null }
const stored = async (batchId: string): Promise<Stored[]> =>
  (
    await query<Stored>(
      `SELECT row_number, tenant_id, payload, parse_error
         FROM journal_entry_import_rows WHERE batch_id = $1 ORDER BY row_number`,
      [batchId]
    )
  ).rows;

const ENTRIES = 1500;
function bigCsv(): string {
  const lines = ['entry_key,entry_date,description,account_code,debit,credit,line_description'];
  for (let i = 1; i <= ENTRIES; i += 1) {
    const amount = `${i}.25`;
    // Every 13th entry mixes two dates and every 17th has both sides on one line: they stay with their error.
    const day = i % 13 === 0 ? '2026-08-21' : '2026-08-20';
    const debitSide = i % 17 === 0 ? amount : '';
    lines.push(`K${i},2026-08-20,Entrada ${i} ñandú,6100,${amount},${debitSide},cargo`);
    lines.push(`K${i},${day},Entrada ${i} ñandú,1110,,${amount},abono`);
  }
  return lines.join('\n');
}

const AWKWARD_NDJSON = [
  JSON.stringify({
    date: '2026-08-20',
    description: 'Quotes "double", \'single\', a backslash \\ and \\\\ two, {braces}, [brackets], commas, NULL',
    reference: 'Ref, "x"',
    lines: [
      { account: '6100', debit: '10.00', description: 'línea con acentos y ü' },
      { account: '1110', credit: '10.00', description: '' },
    ],
  }),
  'not json at all, {"broken": ',
  JSON.stringify({ date: '2026-13-40', lines: [] }),
  JSON.stringify({ date: '2026-08-20', lines: [{ account: '6100', debit: '1' }, { account: '1110', credit: '1' }], extra: { nested: [1, 2.5, null, true] } }),
].join('\n');

beforeAll(async () => {
  f = await crearInquilino('MNE-001-771 entry import in one statement');
});

afterAll(async () => {
  await closeDatabase();
});

describe('MNE-001-771 · the rows stored are those of the per-row insert', () => {
  it.each([
    ['csv', bigCsv()],
    ['ndjson', AWKWARD_NDJSON],
  ] as const)('%s: same row numbers, payloads, errors and tenant, in the same order', async (layout, content) => {
    const parsed = parseImportFile(layout, content);
    const { batchId } = await withTenant(f.tenantId, () =>
      stageEntryImport(ctx(), { layout, fileName: `f.${layout}`, fileHash: uuidv4(), lote: parsed }, f.userId)
    );
    const reference = await stagePerRow(parsed);

    const rows = await stored(batchId);
    expect(rows).toEqual(await stored(reference));
    expect(rows).toEqual(
      parsed.filas.map((row) => ({
        row_number: row.row_number,
        tenant_id: f.tenantId,
        payload: JSON.parse(JSON.stringify(row.payload ?? {})) as unknown,
        parse_error: row.parse_error,
      }))
    );
    expect(rows.filter((r) => r.parse_error === null)).toHaveLength(parsed.validas);
    if (layout === 'csv') {
      expect(rows).toHaveLength(ENTRIES);
      expect(parsed.invalidas).toBeGreaterThan(0);
    }
  });
});

describe('MNE-001-771 · the statement count against Postgres', () => {
  const count = async (content: string): Promise<{ total: number; rowInserts: number }> => {
    const parsed = parseImportFile('csv', content);
    const spy = vi.spyOn(pg.Client.prototype, 'query');
    let sql: string[];
    try {
      await withTenant(f.tenantId, () =>
        stageEntryImport(ctx(), { layout: 'csv', fileName: 'c.csv', fileHash: uuidv4(), lote: parsed }, f.userId)
      );
    } finally {
      // Read before restoring: restoring clears the recorded calls.
      sql = spy.mock.calls.map((c) => (typeof c[0] === 'string' ? c[0] : String((c[0] as { text?: string }).text)));
      spy.mockRestore();
    }
    return { total: sql.length, rowInserts: sql.filter((s) => s.includes('INSERT INTO journal_entry_import_rows')).length };
  };

  it(`${ENTRIES} entries: BEGIN, tenant, header, rows, COMMIT = 5 statements`, async () => {
    expect(await count(bigCsv())).toEqual({ total: 5, rowInserts: 1 });
  });

  it('one entry costs the same 5', async () => {
    expect(await count('K1,2026-08-20,One,6100,1.00,\nK1,2026-08-20,One,1110,,1.00')).toEqual({ total: 5, rowInserts: 1 });
  });
});

describe('MNE-001-771 · still one transaction', () => {
  it('a payload Postgres refuses rolls back the whole stage: no header, no row', async () => {
    const parsed = parseImportFile(
      'ndjson',
      '{"date":"2026-08-20","lines":[{"account":"6100","debit":"1"},{"account":"1110","credit":"1"}]}\n' +
        '{"date":"2026-08-20","description":"nul \\u0000 inside","lines":[{"account":"6100","debit":"1"},{"account":"1110","credit":"1"}]}'
    );
    const before = await query<{ n: string }>(
      'SELECT count(*) AS n FROM journal_entry_import_batches WHERE tenant_id = $1', [f.tenantId]
    );
    await expect(
      withTenant(f.tenantId, () =>
        stageEntryImport(ctx(), { layout: 'ndjson', fileName: 'nul.ndjson', fileHash: 'nul', lote: parsed }, f.userId)
      )
    ).rejects.toThrow(/\\u0000|unicode|0x00/i);
    const after = await query<{ n: string }>(
      'SELECT count(*) AS n FROM journal_entry_import_batches WHERE tenant_id = $1', [f.tenantId]
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
    expect(
      (await query('SELECT 1 FROM journal_entry_import_batches WHERE tenant_id = $1 AND file_hash = $2', [f.tenantId, 'nul'])).rowCount
    ).toBe(0);
  });
});
