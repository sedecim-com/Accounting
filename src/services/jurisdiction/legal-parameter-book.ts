import Decimal from 'decimal.js';
import { query, withTransaction } from '../../database/connection.js';
import { AppError, ValidationError } from '../../utils/errors.js';
import { isRealCalendarDate } from '../../utils/calendar-date.js';
import { isLegalFigure } from './legal-parameters.js';
import type { JurisdictionCode } from './jurisdiction.js';

// ============================================================
// MNE-001-328 (#123) · THE BOOK OF THE LAW: WHAT IS LOADED, AND HOW A ROW ENTERS
//
// `legal-parameter list` and `legal-parameter import` (docs/jurisdicciones.md
// §3.4). The table is a timeline (migration 080): a row rules from its date
// until the next row of its key, so the end of a validity is the day before the
// next row, and is computed, never stored.
//
// AN OVERLAP WITHOUT `EXCLUDE`. The design's `EXCLUDE … daterange &&` was left
// out by 080 on purpose (the migrating role cannot create `btree_gist`). In a
// timeline an overlap is one of two things, and the import refuses both with
// nothing written:
//   · a second value on a date that already has one (the unique index of 080
//     would refuse it too, without saying which value is loaded);
//   · a row strictly between two loaded rows of its key: it would cut a
//     validity the law already closed with the later row.
// A row after the last one is the next version of the law, and a row before the
// first one extends its history: both are the normal act. The same row again is
// skipped as already loaded, so an import can be run twice.
// ============================================================

const JURISDICTIONS: readonly JurisdictionCode[] = ['MX', 'US'];
/**
 * `vat.withholding.freight_rate`: lower case, dotted, at most 80 (the column). The last word
 * may be a US state's two capitals, as in `suta.wage_base.TX` (MNE-001-1116).
 */
const KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*\.([a-z0-9_]+|[A-Z]{2})$/;
const KEY_MAX = 80;
/** `rate`, `MXN`, `UMA`, `days`: a word, at most 24 (the column). */
const UNIT_RE = /^[A-Za-z][A-Za-z0-9_]{0,23}$/;
const FIELDS = new Set(['jurisdiction', 'key', 'effective_from', 'value', 'unit', 'source_note']);

/** One row of an import file, as it will be written. */
export interface LegalParameterRow {
  jurisdiction: JurisdictionCode;
  key: string;
  effectiveFrom: string;
  /** The figure as written, or null for a repeal (080). */
  value: string | null;
  unit: string;
  sourceNote: string | null;
}

/** A row already in the table, as the judge needs it. */
export interface LoadedLegalParameter {
  jurisdiction: string;
  key: string;
  effectiveFrom: string;
  value: string | null;
  unit: string;
}

type RowRule =
  | 'file_not_list' | 'file_empty' | 'row_not_object' | 'unknown_field'
  | 'jurisdiction' | 'key' | 'effective_from' | 'value' | 'unit' | 'source_note' | 'source';

const refuse = (rule: RowRule, params: Record<string, string | number> = {}): ValidationError =>
  new ValidationError({ key: `error.VALIDATION_ERROR.legal_parameter.${rule}`, params });

/** The URL of `--source`, trimmed; an http(s) URL with a host, or the keyed refusal. */
export function officialSource(url: string): string {
  const text = url.trim();
  let parsed: URL | null = null;
  try {
    parsed = new URL(text);
  } catch {
    parsed = null;
  }
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.hostname === '') {
    throw refuse('source', { value: text });
  }
  return text;
}

/** The rows of an import file, or the keyed refusal of the first that is wrong. No query. */
export function parseLegalParameterRows(raw: unknown): LegalParameterRow[] {
  if (!Array.isArray(raw)) throw refuse('file_not_list');
  if (raw.length === 0) throw refuse('file_empty');
  return raw.map((item: unknown, i): LegalParameterRow => {
    const row = i + 1;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw refuse('row_not_object', { row });
    const o = item as Record<string, unknown>;
    const unknown = Object.keys(o).find((f) => !FIELDS.has(f));
    if (unknown !== undefined) throw refuse('unknown_field', { row, field: unknown });
    const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v) ?? '');

    const jurisdiction = JURISDICTIONS.find((j) => j === o.jurisdiction);
    if (!jurisdiction) throw refuse('jurisdiction', { row, value: text(o.jurisdiction) });
    if (typeof o.key !== 'string' || o.key.length > KEY_MAX || !KEY_RE.test(o.key)) throw refuse('key', { row, value: text(o.key) });
    if (typeof o.effective_from !== 'string' || !isRealCalendarDate(o.effective_from)) {
      throw refuse('effective_from', { row, value: text(o.effective_from) });
    }
    // A string, never a JSON number: the house keeps figures as text (080), and
    // a number has already passed through a float on its way here.
    if (o.value !== null && (typeof o.value !== 'string' || !isLegalFigure(o.value))) throw refuse('value', { row, value: text(o.value) });
    if (typeof o.unit !== 'string' || !UNIT_RE.test(o.unit)) throw refuse('unit', { row, value: text(o.unit) });
    if (o.source_note !== undefined && o.source_note !== null && typeof o.source_note !== 'string') throw refuse('source_note', { row });
    return {
      jurisdiction, key: o.key, effectiveFrom: o.effective_from, value: o.value, unit: o.unit,
      sourceNote: typeof o.source_note === 'string' && o.source_note.trim() !== '' ? o.source_note : null,
    };
  });
}

type Overlap = 'same_date' | 'inside' | 'duplicate_in_file';

function overlap(r: LegalParameterRow, row: number, kind: Overlap, extra: { loaded?: string; from?: string; until?: string; first?: number }): AppError {
  return new AppError(409, 'LEGAL_PARAMETER_OVERLAP', {
    key: 'error.LEGAL_PARAMETER_OVERLAP',
    params: {
      row, jurisdiction: r.jurisdiction, key: r.key, date: r.effectiveFrom, overlap: kind,
      loaded: extra.loaded ?? '', from: extra.from ?? '', until: extra.until ?? '', first: extra.first ?? 0,
    },
  });
}

const sameFigure = (a: LoadedLegalParameter, b: LegalParameterRow): boolean =>
  a.unit === b.unit && (a.value === null || b.value === null ? a.value === b.value : new Decimal(a.value).equals(b.value));

/**
 * Which rows of the file enter and which are already loaded; an overlap refuses
 * the whole file (409). `loaded` is every row of the file's keys. No query.
 */
export function judgeImport(
  rows: readonly LegalParameterRow[],
  loaded: readonly LoadedLegalParameter[]
): { toInsert: LegalParameterRow[]; alreadyLoaded: LegalParameterRow[] } {
  const timelines = new Map<string, LoadedLegalParameter[]>();
  for (const l of loaded) {
    const id = `${l.jurisdiction}|${l.key}`;
    timelines.set(id, [...(timelines.get(id) ?? []), l]);
  }
  const seen = new Map<string, number>();
  const toInsert: LegalParameterRow[] = [];
  const alreadyLoaded: LegalParameterRow[] = [];
  rows.forEach((r, i) => {
    const row = i + 1;
    const id = `${r.jurisdiction}|${r.key}`;
    const first = seen.get(`${id}|${r.effectiveFrom}`);
    if (first !== undefined) throw overlap(r, row, 'duplicate_in_file', { first });
    seen.set(`${id}|${r.effectiveFrom}`, row);

    const timeline = timelines.get(id) ?? [];
    const same = timeline.find((l) => l.effectiveFrom === r.effectiveFrom);
    if (same) {
      if (!sameFigure(same, r)) throw overlap(r, row, 'same_date', { loaded: `${same.value ?? 'null'} ${same.unit}` });
      alreadyLoaded.push(r);
      return;
    }
    const before = timeline.filter((l) => l.effectiveFrom < r.effectiveFrom).map((l) => l.effectiveFrom).sort().pop();
    const after = timeline.filter((l) => l.effectiveFrom > r.effectiveFrom).map((l) => l.effectiveFrom).sort()[0];
    if (before !== undefined && after !== undefined) throw overlap(r, row, 'inside', { from: before, until: after });
    toInsert.push(r);
  });
  return { toInsert, alreadyLoaded };
}

/** One row of `legal-parameter list`: its validity runs from `effectiveFrom` to `effectiveUntil` (null: until replaced). */
export interface LegalParameterListRow {
  jurisdiction: string;
  key: string;
  value: string | null;
  unit: string;
  effectiveFrom: string;
  effectiveUntil: string | null;
  sourceUrl: string;
  sourceNote: string | null;
}

/**
 * The rows of the law, each with the day its validity ends; with `asOf`, only
 * the row of each key in force that day. `key` takes a key or a family
 * (`income_tax` lists every `income_tax.*`). One query.
 */
export async function listLegalParameters(filter: {
  jurisdiction?: JurisdictionCode;
  key?: string;
  asOf?: string;
}): Promise<LegalParameterListRow[]> {
  const r = await query<LegalParameterListRow>(
    `SELECT jurisdiction, key, value, unit, "effectiveFrom", "effectiveUntil", "sourceUrl", "sourceNote"
       FROM (SELECT jurisdiction::text AS jurisdiction, key, value, unit, effective_from,
                    lead(effective_from) OVER w AS next_from,
                    to_char(effective_from, 'YYYY-MM-DD') AS "effectiveFrom",
                    to_char(lead(effective_from) OVER w - 1, 'YYYY-MM-DD') AS "effectiveUntil",
                    source_url AS "sourceUrl", source_note AS "sourceNote"
               FROM legal_parameters
              WHERE ($1::char(2) IS NULL OR jurisdiction = $1::char(2))
                AND ($2::text IS NULL OR key = $2 OR left(key, length($2) + 1) = $2 || '.')
             WINDOW w AS (PARTITION BY jurisdiction, key ORDER BY effective_from)) t
      WHERE $3::date IS NULL OR (effective_from <= $3::date AND (next_from IS NULL OR next_from > $3::date))
      ORDER BY jurisdiction COLLATE "C", key COLLATE "C", effective_from`,
    [filter.jurisdiction ?? null, filter.key ?? null, filter.asOf ?? null]
  );
  return r.rows;
}

export interface LegalParameterImport {
  inserted: LegalParameterRow[];
  alreadyLoaded: LegalParameterRow[];
  sourceUrl: string;
  dryRun: boolean;
}

/**
 * Loads the rows of an import file with `sourceUrl` as the official source of
 * every one. In one transaction: an advisory lock (two imports do not judge the
 * same timeline at once), one read of the file's keys, the judge, one INSERT.
 * With `dryRun` the judge runs and nothing is written.
 */
export async function importLegalParameters(
  raw: unknown,
  opts: { sourceUrl: string; createdBy: string | null; dryRun: boolean }
): Promise<LegalParameterImport> {
  const sourceUrl = officialSource(opts.sourceUrl);
  const rows = parseLegalParameterRows(raw);
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('legal_parameters'))`);
    const loaded = await client.query<LoadedLegalParameter>(
      `SELECT jurisdiction::text AS jurisdiction, key, to_char(effective_from, 'YYYY-MM-DD') AS "effectiveFrom", value, unit
         FROM legal_parameters
        WHERE (jurisdiction, key) IN (SELECT * FROM unnest($1::char(2)[], $2::varchar[]))`,
      [rows.map((r) => r.jurisdiction), rows.map((r) => r.key)]
    );
    const { toInsert, alreadyLoaded } = judgeImport(rows, loaded.rows);
    if (!opts.dryRun && toInsert.length > 0) {
      // No ON CONFLICT: a row the judge let through and the index refuses is a
      // race the lock did not cover, and it fails loud.
      await client.query(
        `INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note, created_by)
         SELECT j, k, f, v, u, $6, n, $8::uuid
           FROM unnest($1::char(2)[], $2::varchar[], $3::date[], $4::text[], $5::varchar[], $7::text[]) AS t(j, k, f, v, u, n)`,
        [
          toInsert.map((r) => r.jurisdiction), toInsert.map((r) => r.key), toInsert.map((r) => r.effectiveFrom),
          toInsert.map((r) => r.value), toInsert.map((r) => r.unit), sourceUrl, toInsert.map((r) => r.sourceNote),
          opts.createdBy,
        ]
      );
    }
    return { inserted: toInsert, alreadyLoaded, sourceUrl, dryRun: opts.dryRun };
  });
}
