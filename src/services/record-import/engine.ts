import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import type { EntityScope } from '../../database/scope.js';
import type { TranslationKey } from '../../i18n/index.js';
import { isRealCalendarDate } from '../../utils/calendar-date.js';
import { parseCsv, type CsvRow } from '../../utils/csv.js';
import { NotFoundError, ValidationError, reasonOf, textIn, type KeyedText } from '../../utils/errors.js';
import { archiveSourceFile, sourceFileOf, type SourceFileKind } from '../accounting/source-file-archive.js';
import type { RegisterTie } from '../assets/asset-reconcile.js';
import {
  classedTaxId,
  normalizeTaxId,
  taxIdTypeForCountry,
  TAX_ID_TYPES,
  type TaxIdType,
  VENDOR_TAX_ID_TYPES,
  type VendorTaxIdType,
} from '../ap/vendor-service.js';
import { RFC_GENERICO_EXTRANJERO, RFC_GENERICO_NACIONAL } from '../sat/diot/rfc.js';

// ============================================================
// MNE-001-1267 (#1327) · RECORDS CREATED FROM A CSV FILE
//
// The engine behind `customer import`, `vendor import` and `asset import`.
// What a kind of record says for itself is its `RecordImport`: its columns,
// how a row becomes the input of its create function, and how two records are
// the same one. The engine keeps the rules every load shares:
//
// 1. THE FILE IS READ WHOLE BEFORE ANYTHING IS WRITTEN. Every defect comes
//    out in one refusal, each with its row and its column, and with one
//    defect nothing is created.
// 2. ALL ROWS OR NONE. The rows are created in one transaction, by the same
//    create function the command of one record calls, on the client of that
//    transaction. No INSERT is copied here.
// 3. THE REHEARSAL IS THE LOAD. `dryRun` runs the same transaction and rolls
//    it back by throwing, so it cannot promise what the load then refuses.
// 4. A SECOND LOAD ADDS NOTHING. No index of the database makes a tax id
//    unique, so an advisory lock per entity makes two loads wait for each
//    other, and the second one finds what the first one created.
// 5. THE FILE IS KEPT WITH WHAT IT CREATED (MNE-001-1270), in the same
//    transaction and once per file, under the SHA-256 its audit rows carry. A
//    load that adds none keeps nothing: no audit row would name that file.
//    A file with a datum that is only stored encrypted is not kept either
//    (`notKept`, MNE-001-1368); its fingerprint still is, in the audit rows.
// ============================================================

/** Where a record came from, for its audit row: the file's fingerprint and the row a spreadsheet shows. */
export interface RecordSource {
  sha256: string;
  row: number;
}

/** The names a record's audit row gives its source. `source_sha256` is the one the migration loads use (371). */
export const auditedSource = (source: RecordSource): Record<string, unknown> => ({
  source_sha256: source.sha256,
  source_row: source.row,
});

export interface ImportColumn {
  /** The name of the header. */
  name: string;
  /** Other headers it answers to, as `headerKey` spells them. */
  aliases: readonly string[];
  /** What the services call the datum in `error.field`. */
  field: string;
  /** The width of the column that stores it. */
  maxLength?: number;
}

/** How a record is recognised: by any of its keys, or by its name when nothing identifies it. */
export interface RecordIdentity {
  /** What identifies it in the world, as `column:value`: its tax id, or its foreign one. Never a generic RFC. */
  keys: readonly string[];
  /** True when it carries a tax id at all, a generic one included. */
  hasTaxId: boolean;
  name: string;
}

export interface StoredRecord extends RecordIdentity {
  id: string;
  number: string;
}

export interface RecordImport<Input> {
  /** Names the lock and the audit rows (`audit_log.entity_type`). */
  kind: 'customer' | 'vendor' | 'asset';
  auditedAs: 'customers' | 'vendor' | 'fixed_assets';
  /** The kind its file is kept under (`migration_source_files`). */
  keptAs: SourceFileKind;
  columns: readonly ImportColumn[];
  /** The file needs one of these columns. */
  anyOf: readonly string[];
  /** What the refusal of a repeated row and the warning of a shared name say, for a kind no tax id identifies. */
  texts?: { repeated: TranslationKey; sameName: TranslationKey };
  /** A header this kind refuses for a reason of its own; the whole file is refused with it. */
  refusedHeader?: (key: string, header: string) => KeyedText | null;
  read(row: RowReader, ctx: ImportContext): Promise<Input>;
  identity(input: Input): RecordIdentity;
  /** True when the row carries a datum that is only stored encrypted: its file is not kept, or the datum would be there in clear. */
  notKept?(input: Input): boolean;
  stored(client: pg.PoolClient, entityId: string): Promise<StoredRecord[]>;
  create(client: pg.PoolClient, input: Input, source: RecordSource, ctx: ImportContext): Promise<{ id: string; number: string }>;
  /**
   * MNE-001-1269 · Compares the records with the ledger once they are all
   * created, in the load's own transaction: `created` of them are new. What
   * it throws undoes the load, and the rehearsal too.
   */
  tie?(client: pg.PoolClient, ctx: ImportContext, created: number): Promise<RegisterTie>;
}

export interface ImportContext {
  scope: EntityScope;
  /** The entity's country: it says which tax id a row carries when the row does not. */
  country?: string | null;
  userId: string;
}

export interface ImportedRecord {
  row: number;
  status: 'would_create' | 'created' | 'already_there';
  /** Empty in a rehearsal: the number is drawn when the record is created. */
  number: string;
  name: string;
  /** The number of a stored record with this name that nothing else says is the same one: the reader decides. */
  same_name_as: string;
}

export interface RecordImportResult {
  source_sha256: string;
  dry_run: boolean;
  rows: number;
  created: number;
  already_there: number;
  /** Each control account, for a kind that has them (`RecordImport.tie`). */
  register_tie?: RegisterTie;
  records: ImportedRecord[];
}

interface Defect {
  row: number;
  column: string;
  reason: string | KeyedText;
}

/** How many defects a refusal prints; its `details` carry all of them. */
const PRINTED_DEFECTS = 50;

function refuse(defects: readonly Defect[], rows: number): never {
  const items = defects.slice(0, PRINTED_DEFECTS).map(({ row, column, reason }) => ({
    key: 'record_import.defect' as const,
    params: { row, column },
    lists: { reason: { join: '', items: [reason] } },
  }));
  throw new ValidationError(
    {
      key: 'error.VALIDATION_ERROR.record_import.refused',
      params: { rows, defects: defects.length, more: defects.length - items.length },
      lists: { list: { join: '\n', items } },
    },
    undefined,
    { defects: defects.map((d) => ({ ...d, reason: textIn(d.reason, 'en') })) }
  );
}

/** A header as it is compared: no case, no accents, one underscore for anything that is not a letter or a digit. */
export function headerKey(header: string): string {
  return header
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

/** One row of the file, by column. A read that fails is a defect of its column, and the row goes on being read. */
export class RowReader {
  readonly defects: Defect[] = [];

  constructor(
    readonly row: number,
    private readonly cells: ReadonlyMap<string, string>,
    private readonly columns: readonly ImportColumn[],
    private readonly headers: ReadonlyMap<string, string>
  ) {}

  /** The cell on one line, or null when it is empty or the file has no such column. */
  text(name: string): string | null {
    const value = this.cells.get(name) ?? '';
    const max = this.columns.find((c) => c.name === name)?.maxLength;
    if (max !== undefined && value.length > max) {
      this.defect(name, { key: 'record_import.too_long', params: { length: value.length, max } });
    }
    return value === '' ? null : value;
  }

  /** yes or no, in either language; an empty cell is no. */
  yesNo(name: string): boolean {
    const value = this.text(name);
    if (value === null || /^(no|n)$/i.test(value)) return false;
    if (/^(yes|y|si|sí|s)$/i.test(value)) return true;
    this.defect(name, { key: 'record_import.not_yes_no', params: { value } });
    return false;
  }

  /** Three letters, upper-cased; null when empty, and the create function takes the entity's own. */
  currency(name: string): string | null {
    const value = this.text(name);
    if (value === null || /^[A-Za-z]{3}$/.test(value)) return value?.toUpperCase() ?? null;
    this.defect(name, { key: 'record_import.currency_invalid', params: { value } });
    return null;
  }

  /** A day written YYYY-MM-DD, that exists. Any other order is refused: 03/04 is two different days. */
  date(name: string): string | null {
    const value = this.text(name);
    if (value === null || (/^\d{4}-\d{2}-\d{2}$/.test(value) && isRealCalendarDate(value))) return value;
    this.defect(name, { key: 'record_import.date_invalid', params: { value } });
    return null;
  }

  /**
   * An amount of zero or more, as a decimal string: 120000, 120000.00 or
   * 120,000.00, with or without its currency sign. The decimal comma is refused,
   * and so is 120.000, which half the world reads as 120 thousand.
   */
  amount(name: string): string | null {
    const value = this.text(name);
    if (value === null) return null;
    const bare = value.replace(/^\$ ?/, '');
    if (/^(\d+|[1-9]\d{0,2}(,\d{3})+)(\.\d+)?$/.test(bare) && !/^\d{1,3}\.\d{3}$/.test(bare)) return bare.replaceAll(',', '');
    this.defect(name, { key: 'record_import.amount_invalid', params: { value } });
    return null;
  }

  wholeNumber(name: string): number | undefined {
    const value = this.text(name);
    if (value === null) return undefined;
    if (/^\d{1,4}$/.test(value)) return Number(value);
    this.defect(name, { key: 'record_import.not_whole', params: { value } });
    return undefined;
  }

  /**
   * The tax id under the rule of its country, by `normalizeTaxId`, the one rule
   * of the terminal. Nine digits in a row take their class from the row and never
   * from the country (`classedTaxId`, MNE-001-1368). `types` is what the kind takes.
   */
  async taxId(
    country: string | null | undefined,
    types: readonly string[] = TAX_ID_TYPES
  ): Promise<{ taxId: string; taxIdType: VendorTaxIdType } | null> {
    const raw = this.text('tax_id');
    const stated = this.text('tax_id_type')?.toLowerCase() ?? null;
    if (raw === null) {
      if (stated !== null) this.defect('tax_id_type', { key: 'record_import.tax_id_type_alone' });
      return null;
    }
    const type = stated ?? taxIdTypeForCountry(country);
    if (stated !== null && !(VENDOR_TAX_ID_TYPES as readonly string[]).includes(stated)) {
      this.defect('tax_id_type', { key: 'record_import.tax_id_type_unknown', params: { value: stated, types: types.join(', ') } });
      return null;
    }
    const classed = await this.attempt('tax_id', () => classedTaxId(raw, stated));
    if (classed !== null) return classed ?? null;
    if (type === undefined) {
      this.defect('tax_id_type', { key: 'record_import.tax_id_type_needed', params: { types: types.join(', ') } });
      return null;
    }
    return (await this.attempt('tax_id', () => normalizeTaxId(raw, type as TaxIdType))) ?? null;
  }

  /** Runs a rule of the services: what it refuses is a defect of the column it names, or of `name`. */
  async attempt<T>(name: string, rule: () => T | Promise<T>): Promise<T | undefined> {
    try {
      return await rule();
    } catch (err) {
      if (!(err instanceof ValidationError || err instanceof NotFoundError)) throw err;
      this.refused(err, name);
      return undefined;
    }
  }

  /** A refusal of the services, as a defect of the column whose datum it names, or of `name`. */
  refused(err: ValidationError | NotFoundError, name = ''): void {
    this.defect(this.columns.find((c) => c.field === err.field)?.name ?? name, reasonOf(err));
  }

  defect(name: string, reason: string | KeyedText): void {
    this.defects.push({ row: this.row, column: this.headers.get(name) ?? name, reason });
  }
}

/** The bytes as text. A file that is not UTF-8 is refused: read anyway, every ñ and accent would be stored broken. */
function decode(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.record_import.not_utf8' });
  }
}

/** Which column each cell of the header is; null for a trailing one with no name. Refuses the whole file otherwise. */
function readHeader<Input>(spec: RecordImport<Input>, header: CsvRow): (ImportColumn | null)[] {
  const known = (key: string) => spec.columns.find((c) => c.name === key || c.aliases.includes(key));
  const columns = header.cells.map((cell) => (cell === '' ? null : known(headerKey(cell)) ?? cell));
  const strangers = columns.filter((c) => typeof c === 'string');
  for (const cell of strangers) {
    const refusal = spec.refusedHeader?.(headerKey(cell), cell);
    if (refusal) throw new ValidationError(refusal);
  }
  const names = spec.columns.map((c) => c.name).join(', ');
  if (strangers.length > 0) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.record_import.unknown_columns',
      params: { columns: strangers.join(', '), count: strangers.length, known: names },
    });
  }
  const read = columns as (ImportColumn | null)[];
  const twice = read.find((c, i) => c !== null && read.indexOf(c) !== i);
  if (twice) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.record_import.column_twice', params: { column: twice.name } });
  }
  if (!read.some((c) => c !== null && spec.anyOf.includes(c.name))) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.record_import.column_missing',
      params: { columns: spec.anyOf.join(', '), known: names },
    });
  }
  return read;
}

interface ReadRecord<Input> {
  row: number;
  reader: RowReader;
  input: Input;
  identity: RecordIdentity;
}

/** The key two names are compared by: letter case ignored, one spelling of an accent. */
export const nameKey = (name: string): string => name.normalize('NFC').toLowerCase();

/** Reads and checks the whole file. No row reaches the database if one of them has a defect. */
export async function readRecords<Input>(
  spec: RecordImport<Input>,
  bytes: Buffer,
  ctx: ImportContext
): Promise<ReadRecord<Input>[]> {
  const [header, ...rows] = parseCsv(decode(bytes));
  if (!header || rows.length === 0) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.record_import.no_rows' });
  }
  const columns = readHeader(spec, header);
  const headers = new Map(columns.flatMap((c, i) => (c ? [[c.name, header.cells[i]] as const] : [])));

  const defects: Defect[] = [];
  const records: ReadRecord<Input>[] = [];
  const seen = new Map<string, number>();
  for (const { row, cells } of rows) {
    // A row of another width is not read: a missing cell or a comma nobody
    // quoted shifts the ones after it, and a phone would land in the e-mail.
    const extra = cells.findIndex((c, i) => i >= columns.length && c !== '');
    if (cells.length < columns.length || extra >= 0) {
      const at = extra >= 0 ? extra : cells.length;
      const column = header.cells[at] || String(at + 1);
      defects.push({ row, column, reason: { key: 'record_import.cell_count', params: { cells: cells.length, expected: columns.length } } });
      continue;
    }
    const nameless = columns.findIndex((c, i) => c === null && cells[i] !== '');
    if (nameless >= 0) {
      defects.push({ row, column: String(nameless + 1), reason: { key: 'record_import.nameless_column' } });
      continue;
    }
    // One line per cell: a line break in a name would travel to the CFDI.
    const values = new Map(columns.flatMap((c, i) => (c ? [[c.name, cells[i].replace(/\s+/g, ' ')] as const] : [])));
    const reader = new RowReader(row, values, spec.columns, headers);
    const input = await spec.read(reader, ctx);
    if (reader.defects.length > 0) {
      defects.push(...reader.defects);
      continue;
    }
    const identity = spec.identity(input);
    const keys = identity.keys.length > 0 ? identity.keys : [`name:${nameKey(identity.name)}`];
    const repeated = keys.find((k) => seen.has(k));
    if (repeated !== undefined) {
      const column = headers.get(repeated.split(':')[0]) ?? header.cells[0];
      defects.push({ row, column, reason: { key: spec.texts?.repeated ?? 'record_import.repeated', params: { first: seen.get(repeated)! } } });
      continue;
    }
    for (const key of keys) seen.set(key, row);
    records.push({ row, reader, input, identity });
  }
  if (defects.length > 0) refuse(defects, rows.length);
  return records;
}

/** The rehearsal: thrown to roll the transaction back, and caught to give its result. */
class Rehearsal extends Error {
  constructor(readonly result: RecordImportResult) {
    super('dry-run');
  }
}

/** The records of this file an earlier load of the same bytes created, by row, even if they were corrected since. */
async function loadedBefore(
  client: pg.PoolClient,
  scope: EntityScope,
  auditedAs: string,
  sha256: string
): Promise<Map<number, string>> {
  const { rows } = await client.query<{ id: string; row: number }>(
    `SELECT entity_id AS id, (new_values->>'source_row')::int AS row FROM audit_log
      WHERE legal_entity_id = $1 AND tenant_id = $2 AND entity_type = $3 AND action = 'create'
        AND new_values->>'source_sha256' = $4`,
    [scope.entityId, scope.tenantId, auditedAs, sha256]
  );
  return new Map(rows.map((r) => [r.row, r.id]));
}

/**
 * Creates the records of a CSV file, all of them or none, and leaves alone
 * the ones that are already there: they are neither changed nor created again.
 */
export async function importRecords<Input>(
  spec: RecordImport<Input>,
  file: Buffer,
  ctx: ImportContext,
  opts: { dryRun?: boolean } = {}
): Promise<RecordImportResult> {
  const dryRun = opts.dryRun === true;
  const source = sourceFileOf(file);
  const { bytes, sha256 } = source;
  const read = await readRecords(spec, bytes, ctx);

  try {
    return await withTransaction(async (client) => {
      const { entityId } = ctx.scope;
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${spec.kind}-import:${entityId}`]);
      const stored = await spec.stored(client, entityId);
      const byId = new Map(stored.map((s) => [s.id, s]));
      const byKey = new Map<string, StoredRecord>();
      const byName = new Map<string, StoredRecord[]>();
      for (const s of stored) {
        for (const key of s.keys) if (!byKey.has(key)) byKey.set(key, s);
        const name = nameKey(s.name);
        byName.set(name, [...(byName.get(name) ?? []), s]);
      }
      const before = await loadedBefore(client, ctx.scope, spec.auditedAs, sha256);

      const records: ImportedRecord[] = [];
      const defects: Defect[] = [];
      for (const { row, reader, input, identity } of read) {
        const namesakes = byName.get(nameKey(identity.name)) ?? [];
        const there =
          byId.get(before.get(row) ?? '') ??
          identity.keys.map((k) => byKey.get(k)).find((s) => s !== undefined) ??
          // With nothing that identifies it, the name does: against a record
          // that has nothing either, or against any when the row has no tax id.
          (identity.keys.length === 0
            ? namesakes.find((s) => !identity.hasTaxId || s.keys.length === 0)
            : undefined);
        if (there) {
          records.push({ row, status: 'already_there', number: there.number, name: there.name, same_name_as: '' });
          continue;
        }
        let created: { id: string; number: string };
        try {
          created = await spec.create(client, input, { sha256, row }, ctx);
        } catch (err) {
          // Only what the row can answer for: a conflict of numbers or a lost
          // connection is not a defect of the file.
          if (!(err instanceof ValidationError || err instanceof NotFoundError)) throw err;
          // The rows after it are tried too, so one refusal names them all.
          reader.refused(err);
          defects.push(...reader.defects);
          continue;
        }
        records.push({
          row,
          status: dryRun ? 'would_create' : 'created',
          number: dryRun ? '' : created.number,
          name: identity.name,
          same_name_as: namesakes[0]?.number ?? '',
        });
      }
      if (defects.length > 0) return refuse(defects, read.length);
      const already = records.filter((r) => r.status === 'already_there').length;
      const result: RecordImportResult = {
        source_sha256: sha256,
        dry_run: dryRun,
        rows: records.length,
        created: records.length - already,
        already_there: already,
        ...(spec.tie ? { register_tie: await spec.tie(client, ctx, records.length - already) } : {}),
        records,
      };
      if (result.created > 0 && !read.some((r) => spec.notKept?.(r.input))) await archiveSourceFile(client, ctx.scope, spec.keptAs, source, ctx.userId);
      if (dryRun) throw new Rehearsal(result);
      return result;
    });
  } catch (err) {
    if (err instanceof Rehearsal) return err.result;
    throw err;
  }
}

/** The key of a tax id, as `customer tax set` and `vendor tax set` compare it; none for the two generic RFCs, which identify nobody. */
export function taxIdKeys(taxId: string | null | undefined): string[] {
  const key = (taxId ?? '').toUpperCase().replace(/[\s-]/g, '');
  return key === '' || key === RFC_GENERICO_NACIONAL || key === RFC_GENERICO_EXTRANJERO ? [] : [`tax_id:${key}`];
}
