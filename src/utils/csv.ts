// ============================================================
// CSV (RFC 4180)
//
// Shared by the report endpoints that offer ?format=csv and by the terminal's
// --format csv and tsv (src/cli/kernel/output.ts), which quotes and guards a
// field through `csvField` with its own delimiter. Deliberately small:
// no streaming, no schema inference, no dependency. Rows are already in memory
// by the time a handler calls this, and a report's row count is bounded by the
// chart of accounts, not by the ledger.
//
// It also READS (MNE-001-1183): `parseCsv` is the one reader of the files a
// person hands to an import (`entry import`, `customer import`, `vendor
// import`, `asset import`), so a line break inside a quoted cell is read once and well.
// ============================================================

import { ValidationError } from './errors.js';

/**
 * Leading characters a spreadsheet reads as the start of a formula when the
 * file is opened: OWASP's CSV-injection set, `=` `+` `-` `@` plus TAB and CR.
 */
const FORMULA_LEAD = /^[=+\-@\t\r]/;

/**
 * A plain decimal literal, optional sign, optional exponent; also as a person
 * writes it, with thousands separators or a percent sign.
 *
 * This is the exemption that makes the guard below usable in an accounting
 * export. Half the dangerous set is also how numbers legitimately begin:
 * `-21000.0000` comes out of Decimal.toFixed(4) on every credit-balance
 * account. A guard that fired on the leading character alone would turn every
 * negative amount into text and break the columns the report exists for.
 */
const NUMERIC_LITERAL = /^[+-]?(\d{1,3}(,\d{3})+(\.\d*)?|(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?)%?$/;

/**
 * Quote one field per RFC 4180 §2: wrap in double quotes when the value
 * contains a comma, a double quote, CR or LF, doubling any embedded quote.
 * Everything else goes out bare.
 *
 * null and undefined become the EMPTY field, not the strings 'null' and
 * 'undefined'. That is not cosmetic here: TrialBalanceRow declares
 * beginning_balance, which the trial-balance query does not select, so any
 * column that turns out to be absent must read as blank rather than as a word.
 *
 * A non-numeric field opening on a formula character is additionally prefixed
 * with an apostrophe and quoted. Account names are user input and these files
 * are opened in Excel, so an account called `=IMPORTXML(...)` would otherwise
 * execute on the reader's machine, not describe itself. The apostrophe is
 * OWASP's recommended prefix; the cost is that some spreadsheet apps show it
 * literally on import, which is a fair price for a value that was already
 * pretending to be a formula. Anything that parses as a number is exempt --
 * see NUMERIC_LITERAL -- so the debit, credit and balance columns are
 * untouched.
 */
export function csvField(value: unknown, delimiter: ',' | '\t' = ','): string {
  if (value === null || value === undefined) return '';
  const text = String(value);

  if (FORMULA_LEAD.test(text) && !NUMERIC_LITERAL.test(text)) {
    return `"'${text.replace(/"/g, '""')}"`;
  }

  return text.includes(delimiter) || /["\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Serialize `rows` to CSV, emitting `columns` in the given order as both the
 * header and the projection. Passing the columns explicitly (rather than
 * reading Object.keys off the first row) keeps the header stable when a row
 * happens to be missing a key, and keeps the column order a decision of the
 * caller instead of an accident of insertion order.
 *
 * CRLF terminators, including a trailing one, per RFC 4180 §2.
 */
export function toCsv<T>(
  columns: readonly (keyof T & string)[],
  rows: readonly T[]
): string {
  const lines = [columns.map((c) => csvField(c)).join(',')];
  for (const row of rows) {
    lines.push(columns.map((column) => csvField(row[column])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

/** One row of a CSV file that is not blank. */
export interface CsvRow {
  /**
   * The row a spreadsheet shows, from 1 and with the header in it: a line
   * break inside a cell does not add one, a blank line does.
   */
  row: number;
  /** Trimmed, and as many as the row carries: a short row is refused by the caller, who knows its columns. */
  cells: string[];
}

/** The separator of the file: the one its first row with text carries more often outside quotes. */
function delimiterOf(text: string): ',' | ';' {
  let quoted = false;
  let semicolons = 0;
  let commas = 0;
  for (const c of text.trimStart()) {
    if (c === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (c === '\n') break;
    else if (c === ';') semicolons++;
    else if (c === ',') commas++;
  }
  return semicolons > commas ? ';' : ',';
}

/** A cell as its writer held it: trimmed, and without the apostrophe `csvField` puts before a formula. */
function cellText(raw: string): string {
  const text = raw.trim();
  const inner = text.slice(1);
  return text.startsWith("'") && FORMULA_LEAD.test(inner) && !NUMERIC_LITERAL.test(inner) ? inner : text;
}

/**
 * Reads a CSV file per RFC 4180: a quoted cell keeps its separators and its
 * line breaks, and `""` inside it is one quote. It takes the byte order mark a
 * spreadsheet writes, LF or CRLF, and a comma or a semicolon as separator
 * (a spreadsheet in Spanish writes the second). Rows with no text are left out.
 *
 * A quote that never closes is refused, naming its row: read on, it would
 * swallow the rest of the file into one cell.
 */
export function parseCsv(content: string): CsvRow[] {
  const text = content.replace(/^\uFEFF/, '');
  const delimiter = delimiterOf(text);
  const rows: CsvRow[] = [];
  let row = 1;
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  const endRow = (): void => {
    cells.push(cellText(cell));
    if (cells.some((c) => c !== '')) rows.push({ row, cells });
    row += 1;
    cells = [];
    cell = '';
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && cell.trim() === '') quoted = true;
    else if (c === delimiter) {
      cells.push(cellText(cell));
      cell = '';
    } else if (c === '\n') endRow();
    else cell += c;
  }
  if (quoted) throw new ValidationError({ key: 'error.VALIDATION_ERROR.csv.quote_never_closes', params: { row } });
  if (cell !== '' || cells.length > 0) endRow();
  return rows;
}

/**
 * Build a Content-Disposition value for a CSV download.
 *
 * `stem` reaches us from the request (entity_id is a query parameter, and
 * requireEntityAccess never checks its shape), so everything outside a
 * conservative alphabet is dropped before it lands in a response header. A
 * value carrying a quote or a CRLF would otherwise let a caller write headers
 * of their own choosing.
 */
export function csvAttachment(stem: string): string {
  const safe = stem.replace(/[^A-Za-z0-9._-]/g, '') || 'export';
  return `attachment; filename="${safe}.csv"`;
}
