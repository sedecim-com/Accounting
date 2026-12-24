import { describe, it, expect } from 'vitest';

import { parseImportFile } from '../../../src/services/accounting/entry-import-service.js';
import { normalizarPayload } from '../../../src/services/accounting/batch-service.js';
import { toCsv } from '../../../src/utils/csv.js';

// MNE-001-1183 (#1297) · `entry import` reads a quoted cell with a line break,
// refuses a short row instead of skipping it, and what `entry export` wrote
// comes back with its reference and its entry type.

const COLUMNS = [
  'entry_number', 'entry_date', 'entry_type', 'status', 'description', 'reference', 'line_number', 'account_code',
  'account_name', 'debit_amount', 'credit_amount', 'line_description', 'currency', 'foreign_amount', 'exchange_rate',
] as const;
type Row = Partial<Record<(typeof COLUMNS)[number], string | number | null>>;
const exported = (over: Row = {}): Row[] => [
  { entry_number: 'JE-2026-00007', entry_date: '2026-08-10', entry_type: 'adjusting', status: 'posted', description: 'Rent\nof August', reference: 'F-77, second copy', line_number: 1, account_code: '6100', account_name: 'Rent', debit_amount: '100.0000', line_description: 'Floor 1\nFloor 2', ...over },
  { entry_number: 'JE-2026-00007', entry_date: '2026-08-10', entry_type: 'adjusting', status: 'posted', description: 'Rent\nof August', reference: 'F-77, second copy', line_number: 2, account_code: '1102', account_name: 'Bank', credit_amount: '100.0000', ...over },
];
const csv = (rows: Row[]) => toCsv(COLUMNS, rows);
const first = (text: string, layout = 'csv') => parseImportFile(layout, text).filas[0];

describe('MNE-001-1183 · the round trip of entry export', () => {
  it('csv: the line breaks, the reference and the entry type come back, and the status does not', () => {
    const batch = parseImportFile('csv', csv(exported()));
    expect(batch).toMatchObject({ validas: 1, invalidas: 0 });
    const payload = batch.filas[0].payload!;
    expect(payload).toMatchObject({
      entry_key: 'JE-2026-00007', date: '2026-08-10', description: 'Rent\nof August',
      reference: 'F-77, second copy', entry_type: 'adjusting',
    });
    expect(payload).not.toHaveProperty('status');
    expect((payload.lines as { description: string }[])[0].description).toBe('Floor 1\nFloor 2');
  });

  it('ndjson: the same two fields come back from its rows', () => {
    expect(first(exported().map((r) => JSON.stringify(r)).join('\n'), 'ndjson').payload).toMatchObject({
      reference: 'F-77, second copy', entry_type: 'adjusting',
    });
  });

  it('the batch hands both to the rules of a hand entry', () => {
    expect(normalizarPayload('ent-1', 'u-1', first(csv(exported())).payload)).toMatchObject({
      type: 'adjusting', reference: 'F-77, second copy',
    });
  });

  it('an empty reference is none', () => {
    expect(first(csv(exported({ reference: null }))).payload).not.toHaveProperty('reference');
  });
});

describe('MNE-001-1183 · a type in a file is a hand type or a refusal (MNE-001-643)', () => {
  it.each(['auto_invoice', 'payroll', 'closing', 'reversing', 'auto_depreciation'])(
    '%s is written by an engine: the row is refused, naming it',
    (entry_type) => {
      const row = first(csv(exported({ entry_type })));
      expect(row.parse_error).toContain(entry_type);
      expect(row.parseErrorText?.key).toBe('entry_import.row.type_not_manual');
    }
  );

  it('in an ndjson of entries too, under either name `entry create --file` takes', () => {
    const lines = [{ account: '6100', debit: '1' }, { account: '1102', credit: '1' }];
    for (const key of ['type', 'entry_type']) {
      expect(first(JSON.stringify({ date: '2026-08-10', lines, [key]: 'payroll' }), 'ndjson').parse_error).toContain('payroll');
      expect(normalizarPayload('ent-1', 'u-1', { date: '2026-08-10', lines, [key]: 'correction' }).type).toBe('correction');
    }
  });

  it('two lines of one entry that disagree are refused, not decided by the first', () => {
    const [a, b] = exported();
    expect(first(csv([a, { ...b, entry_type: 'standard' }])).parseErrorText?.key).toBe('entry_import.row.mixed_field');
    expect(first(csv([a, { ...b, reference: 'other' }])).parse_error).toContain('other');
  });
});

describe('MNE-001-1183 · the documented layout', () => {
  const HEADER = 'entry_key,entry_date,description,account_code,debit,credit';

  it('without those columns the payload is the one it was', () => {
    const batch = parseImportFile('csv', `${HEADER}\nK1,2026-08-10,Rent,6100,100.00,\nK1,2026-08-10,Rent,1102,,100.00\n`);
    const origin = { currency: null, foreign_amount: null, exchange_rate: null };
    expect(batch.filas).toEqual([{
      row_number: 1,
      parse_error: null,
      payload: {
        entry_key: 'K1', date: '2026-08-10', description: 'Rent',
        lines: [
          { account: '6100', debit: '100.00', credit: null, description: '', ...origin },
          { account: '1102', debit: null, credit: '100.00', description: '', ...origin },
        ],
      },
    }]);
    expect(normalizarPayload('ent-1', 'u-1', batch.filas[0].payload).type).toBeUndefined();
  });

  it('a byte order mark, semicolons and a line break in a cell', () => {
    const batch = parseImportFile('csv', `\uFEFF${HEADER.replaceAll(',', ';')}\r\nK1;2026-08-10;"Rent\r\nof August";6100;100.00;\r\nK1;2026-08-10;"Rent\r\nof August";1102;;100.00\r\n`);
    expect(batch.invalidas).toBe(0);
    expect(batch.filas[0].payload).toMatchObject({ description: 'Rent\r\nof August' });
  });

  it('a short row refuses its entry with the row of the file, and the other entries stay', () => {
    const batch = parseImportFile('csv', `${HEADER}\nK1,2026-08-10,Rent,6100,100.00,\nK1,2026-08-10,Rent\nK2,2026-08-10,Tea,6100,5.00,\nK2,2026-08-10,Tea,1102,,5.00`);
    expect(batch).toMatchObject({ validas: 1, invalidas: 1 });
    expect(batch.filas[0].parseErrorText).toEqual({ key: 'entry_import.row.cell_count', params: { row: 3, cells: 3, expected: 6 } });
    expect(batch.filas[0].parse_error).toContain('renglón 3');
  });

  it('a short row of an export is measured against its header', () => {
    const text = csv(exported()).replace(/,,,,\r\n$/, '\r\n');
    expect(first(text).parseErrorText).toMatchObject({ key: 'entry_import.row.cell_count', params: { expected: 15 } });
  });
});
