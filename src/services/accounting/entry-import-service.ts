import { v4 as uuidv4 } from 'uuid';
import { withTransaction } from '../../database/connection.js';
import { ValidationError, textIn, type KeyedText } from '../../utils/errors.js';
import { parseCsv } from '../../utils/csv.js';
import { MANUAL_ENTRY_TYPES } from './journal-entry-service.js';

// ============================================================
// F01 · ENTRY IMPORT — preparar el lote, jamás el mayor (045)
//
// Dos layouts REALES en el primer corte:
//   ndjson — una póliza por línea, la MISMA forma que `entry create
//            --file` (date, description?, reference?, lines[]).
//   csv    — una LÍNEA de póliza por renglón, agrupadas por clave:
//            entry_key,entry_date,description,account_code,debit,credit[,line_description
//            [,currency,foreign_amount,exchange_rate]] (MNE-001-864: the line's foreign origin)
//   Both also read what `entry export` writes (MNE-001-1025): its csv by
//   the names of its header, its ndjson rows grouped back into entries.
//   Its reference and entry_type come back too (MNE-001-1183); its status
//   does not: a batch is staged, and `batch check` and `batch post` decide.
//
// Los layouts propietarios (contpaqi, aspel, iif, sat-polizas) se
// RECHAZAN con mensaje: un parser de formato propietario sin fixtures
// reales es un generador de pólizas plausibles y falsas — cuando haya
// archivos de verdad, cada uno llega con su parser y sus pruebas.
//
// El parseo es TOLERANTE POR FILA y ESTRICTO EN EL REPORTE: la fila
// ilegible se queda en el lote con su parse_error; nada se descarta en
// silencio y el resumen dice cuántas no pasaron.
// ============================================================

export const IMPORT_LAYOUTS = ['csv', 'ndjson'] as const;
const LAYOUTS_PENDIENTES = ['contpaqi', 'aspel', 'iif', 'sat-polizas'];

export interface FilaImportada {
  row_number: number;
  payload: Record<string, unknown> | null;
  /** What the staging table stores: Spanish, as every stored row (rule 3 of docs/language.md), and `batch show` groups by it. */
  parse_error: string | null;
  /** The same defect by key (#1373), for a surface that prints it before it is stored. */
  parseErrorText?: KeyedText;
}

/** A row with its defect, if any: the text to store and the key it was written with. */
function importedRow(rowNumber: number, payload: Record<string, unknown> | null, defect: KeyedText | null): FilaImportada {
  const row = { row_number: rowNumber, payload, parse_error: defect && textIn(defect, 'es') };
  return defect ? { ...row, parseErrorText: defect } : row;
}

export interface LoteParseado {
  filas: FilaImportada[];
  validas: number;
  invalidas: number;
}

export function assertLayoutSoportado(layout: string): void {
  if ((IMPORT_LAYOUTS as readonly string[]).includes(layout)) return;
  if (LAYOUTS_PENDIENTES.includes(layout)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.entry_import.layout_pending',
      params: { layout, supported: IMPORT_LAYOUTS.join(', ') },
    });
  }
  throw new ValidationError({
    key: 'error.VALIDATION_ERROR.entry_import.layout_unknown',
    params: { layout, supported: IMPORT_LAYOUTS.join(', ') },
  });
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The entry type a staged entry declares, under the two names `entry create
 * --file` takes; undefined when it declares none.
 */
export function declaredType(p: Record<string, unknown>): unknown {
  const type = p.type ?? p.entry_type;
  return type === '' || type === null ? undefined : type;
}

function validarPoliza(p: Record<string, unknown>): KeyedText | null {
  // SECURITY: a file declares a type a person may type by hand, or is refused:
  // an engine's type is the engine's (MNE-001-643), and the type never exempts
  // the entry from anything (`source_type` does, and a batch sets its own).
  const type = declaredType(p);
  if (type !== undefined && !(MANUAL_ENTRY_TYPES as readonly unknown[]).includes(type)) {
    return { key: 'entry_import.row.type_not_manual', params: { type: typeof type === 'string' ? type : JSON.stringify(type), types: MANUAL_ENTRY_TYPES.join(', ') } };
  }
  if (typeof p.date !== 'string' || !DATE_RE.test(p.date)) return { key: 'entry_import.row.date_unreadable', params: { value: String(p.date) } };
  if (!Array.isArray(p.lines) || p.lines.length < 2) return { key: 'entry_import.row.two_lines' };
  for (const [i, l] of (p.lines as Record<string, unknown>[]).entries()) {
    if (!l.account || !String(l.account).trim()) return { key: 'entry_import.row.no_account', params: { line: i + 1 } };
    const d = l.debit != null && l.debit !== '';
    const c = l.credit != null && l.credit !== '';
    if (d === c) return { key: 'entry_import.row.one_side', params: { line: i + 1 } };
  }
  return null;
}

export function parseNdjson(contenido: string): LoteParseado {
  const filas: FilaImportada[] = [];
  const lineas = contenido.split(/\r?\n/);
  let n = 0;
  for (const cruda of lineas) {
    const linea = cruda.trim();
    if (linea === '') continue;
    n += 1;
    try {
      const payload = JSON.parse(linea) as Record<string, unknown>;
      filas.push(importedRow(n, payload, validarPoliza(payload)));
    } catch (err) {
      filas.push(importedRow(n, null, { key: 'entry_import.row.json_unreadable', params: { reason: (err as Error).message } }));
    }
  }
  // MNE-001-1025: `entry export --format ndjson` writes one object per LINE;
  // a file made only of those is grouped back into its entries, like the csv.
  const isExportRow = (p: Record<string, unknown> | null) => p !== null && 'entry_number' in p && 'account_code' in p && !('lines' in p);
  if (filas.length > 0 && filas.every((f) => isExportRow(f.payload))) {
    return groupLines(filas.map((f) => ({ cells: rowByName(f.payload as Record<string, unknown>) })));
  }
  return resumen(filas);
}

/** The positional csv layout: entry_key,entry_date,description,account_code,debit,credit[,line_description[,currency,foreign_amount,exchange_rate]]. */
const POSITIONAL_COLUMNS = [
  'entry_key', 'entry_date', 'description', 'account_code', 'debit', 'credit',
  'line_description', 'currency', 'foreign_amount', 'exchange_rate',
];
/** The names `entry export` writes that the positional layout calls otherwise. */
const EXPORT_NAMES: Record<string, string> = { entry_number: 'entry_key', debit_amount: 'debit', credit_amount: 'credit' };

/** A row of `entry export`, by the names of the positional layout; a JSON null is an empty cell. */
function rowByName(row: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(row).map(([k, v]) => [EXPORT_NAMES[k] ?? k, v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v)])
  );
}

/** One entry LINE by the names of the positional layout, with the defect of its row, if any. */
interface LineRecord {
  cells: Record<string, string>;
  defect?: KeyedText;
}

/** The cells a row of the documented layout cannot go without: up to `credit`. */
const POSITIONAL_MINIMUM = 6;

export function parseCsvEntradas(contenido: string): LoteParseado {
  const [header, ...rest] = parseCsv(contenido);
  if (!header) return groupLines([]);
  // MNE-001-1025: the header `entry export` writes is read by NAME. Any other
  // header, or none, keeps the positional reading of the documented layout.
  const byName = header.cells[0] === 'entry_number';
  const columns = byName ? header.cells.map((c) => EXPORT_NAMES[c] ?? c) : POSITIONAL_COLUMNS;
  const rows = byName || /^entry_key/i.test(header.cells[0]) ? rest : [header, ...rest];
  const expected = byName ? columns.length : POSITIONAL_MINIMUM;
  return groupLines(
    rows.map(({ row, cells }) => {
      // A row cut short is refused with its number: skipped, as it was, the
      // entry lost a line and only its unbalanced total said so. Text beyond
      // the header is a comma nobody quoted, and every cell after it is shifted.
      const wrong = cells.length < expected || (byName && cells.slice(expected).some((c) => c !== ''));
      return {
        cells: Object.fromEntries(columns.map((c, i) => [c, cells[i] ?? ''])),
        ...(wrong ? { defect: { key: 'entry_import.row.cell_count', params: { row, cells: cells.length, expected } } } : {}),
      };
    })
  );
}

/** What the whole entry says once and `entry export` repeats on each of its lines (MNE-001-1183). */
const ENTRY_FIELDS = ['reference', 'entry_type'] as const;

/** Rows of one entry LINE each, by column name, grouped into entries by their key in first-seen order. */
function groupLines(records: LineRecord[]): LoteParseado {
  const groups = new Map<string, { first: Record<string, string>; lines: Record<string, unknown>[]; errores: KeyedText[] }>();
  for (const { cells: r, defect } of records) {
    const key = r.entry_key;
    if (!groups.has(key)) groups.set(key, { first: r, lines: [], errores: [] });
    const g = groups.get(key)!;
    if (defect) {
      g.errores.push(defect);
      continue;
    }
    if (g.first.entry_date !== r.entry_date) {
      g.errores.push({ key: 'entry_import.row.mixed_dates', params: { entry: key, first: g.first.entry_date, other: r.entry_date } });
    }
    for (const field of ENTRY_FIELDS) {
      const [first, other] = [g.first[field] ?? '', r[field] ?? ''];
      if (first !== other) g.errores.push({ key: 'entry_import.row.mixed_field', params: { entry: key, field, first, other } });
    }
    g.lines.push({
      account: r.account_code,
      debit: r.debit || null,
      credit: r.credit || null,
      description: r.line_description ?? '',
      // An empty cell is no origin: the line is in the currency of the books.
      currency: r.currency || null,
      foreign_amount: r.foreign_amount || null,
      exchange_rate: r.exchange_rate || null,
    });
  }

  const filas: FilaImportada[] = [...groups].map(([key, g], i) => {
    const payload: Record<string, unknown> = { entry_key: key, date: g.first.entry_date, description: g.first.description };
    for (const field of ENTRY_FIELDS) if (g.first[field]) payload[field] = g.first[field];
    payload.lines = g.lines;
    return importedRow(i + 1, payload, g.errores[0] ?? validarPoliza(payload));
  });
  return resumen(filas);
}

function resumen(filas: FilaImportada[]): LoteParseado {
  const invalidas = filas.filter((f) => f.parse_error !== null).length;
  return { filas, validas: filas.length - invalidas, invalidas };
}

export function parseImportFile(layout: string, contenido: string): LoteParseado {
  assertLayoutSoportado(layout);
  return layout === 'ndjson' ? parseNdjson(contenido) : parseCsvEntradas(contenido);
}

export interface LoteImportado {
  batchId: string;
  validas: number;
  invalidas: number;
}

export async function stageEntryImport(
  ctx: { tenantId: string; entityId: string },
  entrada: { layout: string; fileName: string; fileHash: string; lote: LoteParseado },
  createdBy: string
): Promise<LoteImportado> {
  if (entrada.lote.filas.length === 0) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.entry_import.nothing_readable' });
  }
  const batchId = uuidv4();
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO journal_entry_import_batches (
        id, tenant_id, entity_id, layout, file_name, file_hash,
        rows_total, rows_invalid, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        batchId, ctx.tenantId, ctx.entityId, entrada.layout, entrada.fileName,
        entrada.fileHash, entrada.lote.filas.length, entrada.lote.invalidas, createdBy,
      ]
    );
    // NOTE: every row in ONE statement, not one per row (MNE-001-771): a
    // file of N rows used to cost N round trips. `unnest` of parallel arrays
    // keeps six bind parameters whatever N is (a multi-row VALUES hits the
    // 65,535-parameter limit near 10,900 rows). The payload travels as text
    // and is cast to jsonb per row, the same conversion the column made on
    // each single insert, so what Postgres refused then it refuses now and the
    // whole stage rolls back.
    const rows = entrada.lote.filas;
    await client.query(
      `INSERT INTO journal_entry_import_rows (id, tenant_id, batch_id, row_number, payload, parse_error)
       SELECT r.id, $1, $2, r.row_number, r.payload::jsonb, r.parse_error
         FROM unnest($3::uuid[], $4::int[], $5::text[], $6::text[]) AS r(id, row_number, payload, parse_error)`,
      [
        ctx.tenantId, batchId,
        rows.map(() => uuidv4()),
        rows.map((r) => r.row_number),
        rows.map((r) => JSON.stringify(r.payload ?? {})),
        rows.map((r) => r.parse_error),
      ]
    );
  });
  return { batchId, validas: entrada.lote.validas, invalidas: entrada.lote.invalidas };
}
