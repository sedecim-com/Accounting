import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { listEntriesWithLines } from '../../src/services/accounting/journal-entry-service.js';
import { parseImportFile, stageEntryImport } from '../../src/services/accounting/entry-import-service.js';
import { checkBatch, postBatch, showBatch } from '../../src/services/accounting/batch-service.js';
import { isEngineEntry } from '../../src/services/accounting/engine-origin.js';
import { setAccountGovernance } from '../../src/services/accounting/account-service.js';
import { render } from '../../src/cli/kernel/output.js';

/**
 * MNE-001-1183 (#1297) · the round trip of `entry export` through `entry import`
 * against the ledger, and the attack on it: a type typed into the file neither
 * makes the entry an engine's nor opens an account closed to hand entries.
 */

let f: Fixture;
const ctx = () => ({ tenantId: f.tenantId, entityId: f.entityId });
const HEADER = 'entry_number,entry_date,entry_type,status,description,reference,line_number,account_code,account_name,debit_amount,credit_amount,line_description';
const file = (type: string, code = '6120', key = 'K1') =>
  `${HEADER}\n${key},2026-08-10,${type},posted,"Rent\nof ${key}",F-77,1,${code},x,100.0000,,"Floor 1\nFloor 2"\n` +
  `${key},2026-08-10,${type},posted,"Rent\nof ${key}",F-77,2,1110,x,,100.0000,\n`;
const stage = async (csv: string) =>
  (await stageEntryImport(ctx(), { layout: 'csv', fileName: 'x.csv', fileHash: uuidv4(), lote: parseImportFile('csv', csv) }, f.userId)).batchId;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1183 round trip');
}, 120_000);
afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('MNE-001-1183 · what entry export writes, entry import posts back', () => {
  it('keeps the type, the reference and the line breaks, twice over', async () => {
    const first = await stage(file('adjusting'));
    expect((await checkBatch(ctx(), first, f.userId)).status).toBe('checked');
    expect((await showBatch(ctx(), first)).filas[0].entry_type).toBe('adjusting');
    await postBatch(ctx(), first, f.userId);

    let csv = '';
    render((await listEntriesWithLines(f.entityId, {})) as unknown as Record<string, unknown>[], {
      format: 'csv',
      stdout: { write: (s: string) => { csv += s; return true; }, isTTY: false } as unknown as NodeJS.WriteStream,
      stderr: { write: () => true, isTTY: false } as unknown as NodeJS.WriteStream,
    });
    const second = await stage(csv);
    expect((await checkBatch(ctx(), second, f.userId)).status).toBe('checked');
    await postBatch(ctx(), second, f.userId);

    const { rows } = await query<{ entry_type: string; reference: string; description: string; source_type: string; is_reversal: boolean; lines: string }>(
      `SELECT je.entry_type, je.reference, je.description, je.source_type, je.is_reversal,
              (SELECT l.description FROM journal_entry_lines l WHERE l.journal_entry_id = je.id AND l.line_number = 1) AS lines
         FROM journal_entries je WHERE je.entity_id = $1 ORDER BY je.entry_number COLLATE "C"`,
      [f.entityId]
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ entry_type: 'adjusting', reference: 'F-77', description: 'Rent\nof K1', lines: 'Floor 1\nFloor 2' });
      // The mark an engine leaves is the batch's, never the type of the file.
      expect(row.source_type).toBe('import_batch');
      expect(isEngineEntry(row as never)).toBe(false);
    }
  });
});

describe('MNE-001-1183 · the type of a file opens no door (MNE-001-643)', () => {
  it('an engine\'s type is refused at check, also when the staged row was edited by hand', async () => {
    const typed = await checkBatch(ctx(), await stage(file('auto_invoice', '6120', 'K2')), f.userId);
    expect(typed).toMatchObject({ status: 'staged', invalidas: 1 });
    expect(typed.filas[0].errores.join()).toContain('auto_invoice');

    const edited = await stage(file('standard', '6120', 'K3'));
    await query(
      `UPDATE journal_entry_import_rows SET payload = payload || '{"entry_type":"closing"}' WHERE batch_id = $1`,
      [edited]
    );
    const checked = await checkBatch(ctx(), edited, f.userId);
    expect(checked).toMatchObject({ status: 'staged', invalidas: 1 });
    expect(checked.filas[0].errores.join()).toContain('closing');
  });

  it('an account closed to hand entries stays closed to every type a file may say', async () => {
    await setAccountGovernance(f.cuentas['6120'], { allow_manual_entries: false }, f.userId, 'rule only');
    for (const [i, type] of ['standard', 'adjusting', 'correction'].entries()) {
      const checked = await checkBatch(ctx(), await stage(file(type, '6120', `C${i}`)), f.userId);
      expect(checked).toMatchObject({ status: 'staged', invalidas: 1 });
      expect(checked.filas[0].errores.join()).toContain('6120');
    }
  });
});
