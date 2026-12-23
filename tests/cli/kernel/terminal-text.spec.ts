import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, type RenderOptions, type Row } from '../../../src/cli/kernel/output.js';
import { yesNoPrompt } from '../../../src/cli/kernel/confirmacion.js';
import { reportError } from '../../../src/cli/mnemosine.js';
import { ValidationError } from '../../../src/utils/errors.js';

// ============================================================
// What a command prints of a stored text is text: a terminal reads no code in
// it, whoever wrote it and whenever it was stored. The value itself does not
// change: json carries it whole, escaped.
// ============================================================

const ESC = '\u001b';
const NAME = `Proveedor${ESC}[2K\r\u009bA Uno\u202e\nDos`;
const ROWS: Row[] = [{ id: `v${ESC}-1`, name: NAME, total: '116.00' }];
/** Every C0, DEL and C1 code except the line feed that ends a line. */
const CODES = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/;

function printed(rows: Row[], opts: RenderOptions, isTTY = false): string {
  let text = '';
  const stream = { isTTY, write: (s: string) => { text += s; return true; } } as unknown as NodeJS.WriteStream;
  render(rows, { ...opts, stdout: stream, stderr: { ...stream, write: () => true } as unknown as NodeJS.WriteStream });
  return text;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('render: what each format prints of a stored text', () => {
  it('the table keeps one line per row, and its columns as wide as what it prints', () => {
    const lines = printed(ROWS, {}).trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('v -1  Proveedor [2K  A Uno Dos  116.00');
    expect(lines[1]).toBe(['────', '─'.repeat('Proveedor [2K  A Uno Dos'.length), '──────'].join('  '));
  });

  it.each([
    ['table', {}], ['md', { format: 'md' }], ['csv', { format: 'csv' }], ['tsv', { format: 'tsv' }],
    ['json', { json: true }], ['ndjson', { format: 'ndjson' }], ['quiet', { quiet: true }],
  ] as Array<[string, RenderOptions]>)('%s has no terminal code', (_format, opts) => {
    // A tab separates the columns of tsv.
    expect(printed(ROWS, opts).replace(/\t/g, ' ')).not.toMatch(CODES);
  });

  it('the text of a label is held to it too', () => {
    expect(printed(ROWS, { labelled: { name: (v) => `<${v}>` } })).toContain('<Proveedor [2K  A Uno Dos>');
  });

  it('json and ndjson carry the stored value, whole', () => {
    expect((JSON.parse(printed(ROWS, { json: true })) as { rows: Row[] }).rows).toEqual(ROWS);
    expect(JSON.parse(printed(ROWS, { format: 'ndjson' }))).toEqual(ROWS[0]);
  });

  it('csv keeps the line breaks and the invisible characters of the value', () => {
    expect(printed([{ name: 'one\ntwo\u200b' }], { format: 'csv' })).toBe('name\n"one\ntwo\u200b"\n');
  });

  it('the colours of the table itself stay', () => {
    expect(printed([{ id: '1' }], {}, true)).toContain(`${ESC}[1mid`);
  });
});

describe('the other two edges of the kernel', () => {
  it('a question quotes a stored text without its codes, and keeps its own lines', () => {
    expect(yesNoPrompt(`Post it?\nCFDI of ${NAME}`)).toMatch(/^Post it\?\nCFDI of Proveedor \[2K {2}A Uno\nDos /);
  });

  it('an error quotes a stored text without its codes', () => {
    let said = '';
    vi.spyOn(console, 'error').mockImplementation((s: unknown) => { said += `${String(s)}\n`; });
    reportError(new ValidationError(`Invalid CFDI: ${NAME}`));
    expect(said).toContain('Invalid CFDI: Proveedor [2K  A Uno\nDos');
    expect(said).not.toMatch(CODES);
  });
});
