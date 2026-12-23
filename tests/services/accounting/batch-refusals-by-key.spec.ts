/**
 * #1373, part 1: the refusals of an imported batch (`batch-service.ts`) and of
 * the file it comes from (`entry-import-service.ts`) are catalogue keys.
 *
 * Each site is driven here with synthetic ids. What it prints in Spanish is
 * compared with `tests/fixtures/accounting/batch-refusals-es.json`, recorded by
 * this same spec on the code before the change, so the Spanish twin is what the
 * site printed, byte for byte. A stored `parse_error` stays in Spanish.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));
vi.mock('../../../src/services/accounting/journal-entry-service.js', () => ({
  checkDraftDocument: vi.fn(),
  resolveDraftLines: vi.fn(),
}));
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));

import { judgeLanguage } from '../../../scripts/language/extract.js';
import { query, withTransaction } from '../../../src/database/connection.js';
import {
  checkBatch,
  listBatches,
  normalizarPayload,
  postBatch,
  reverseBatch,
  type HallazgoDeFila,
} from '../../../src/services/accounting/batch-service.js';
import {
  parseCsvEntradas,
  parseImportFile,
  parseNdjson,
  stageEntryImport,
  type FilaImportada,
} from '../../../src/services/accounting/entry-import-service.js';
import { checkDraftDocument } from '../../../src/services/accounting/journal-entry-service.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import { AppError, textIn } from '../../../src/utils/errors.js';

const CTX = { tenantId: 'ten-1', entityId: 'ent-1' };
const BATCH = 'batch-1';
const REVERSAL = { reason: 'wrong month', asOf: '2026-08-31' };
const LINES = [{ account: '6100', debit: '1' }, { account: '1110', credit: '1' }];

/** What the database answers, by a fragment of the statement; the header can change status inside the transaction. */
interface World {
  status: string;
  statusInside?: string;
  createdBy?: string;
  rows?: Array<{ payload?: unknown; parse_error?: string | null }>;
  entries?: Array<{ entry_number: string; reversed_by_entry_id: string | null }>;
}

function world(w: World): void {
  const answer = (inside: boolean) => (sql: string) => {
    if (sql.includes('importer.id AS importer_id')) {
      const status = inside ? (w.statusInside ?? w.status) : w.status;
      return Promise.resolve({ rows: [{ id: BATCH, status, created_by: w.createdBy ?? 'u-importer', importer_id: null }] });
    }
    if (sql.includes('SELECT je.*')) return Promise.resolve({ rows: w.entries ?? [] });
    if (sql.includes('SELECT id, row_number, payload')) {
      return Promise.resolve({
        rows: (w.rows ?? []).map((r, i) => ({ id: `row-${i + 1}`, row_number: i + 1, payload: r.payload ?? null, parse_error: r.parse_error ?? null })),
      });
    }
    return Promise.resolve({ rows: [], rowCount: 1 });
  };
  (query as unknown as Mock).mockImplementation(answer(false));
  (withTransaction as unknown as Mock).mockImplementation((fn: (c: unknown) => unknown) => fn({ query: vi.fn(answer(true)) }));
}

/** The text of one thing the user reads, in both languages. */
interface Read {
  en: string;
  es: string;
}

async function refused(act: () => unknown): Promise<Read> {
  try {
    await act();
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    return { en: e.message, es: e.localized('es') };
  }
  throw new Error('it did not refuse');
}

/** The first reason of the first row a report refuses. */
function reasonOf(findings: readonly HallazgoDeFila[]): Read {
  const f = findings.find((x) => !x.ok) as HallazgoDeFila;
  const text = (f.errorTexts ?? f.errores)[0];
  return { en: f.errores[0], es: textIn(text, 'es') };
}

/** The defect of the first unreadable row of a file. */
function defectOf(rows: readonly FilaImportada[]): Read {
  const f = rows.find((x) => x.parse_error !== null) as FilaImportada;
  const text = f.parseErrorText ?? (f.parse_error as string);
  return { en: textIn(text, 'en'), es: textIn(text, 'es') };
}

const payload = (over: Record<string, unknown>) => () => normalizarPayload('ent-1', 'u-1', { date: '2026-08-20', lines: LINES, ...over });
const line = (over: Record<string, unknown>) => payload({ lines: [{ ...LINES[0], ...over }, LINES[1]] });
const GOOD = { payload: { date: '2026-08-20', lines: LINES } };

const SITES: Record<string, () => Promise<Read>> = {
  // a stored row that is not the JSON of an entry
  'payload.amount': () => refused(line({ debit: true })),
  'payload.field of a line': () => refused(line({ description: 7 })),
  'payload.field of the entry': () => refused(payload({ reference: 7 })),
  'payload.not an entry': () => refused(() => normalizarPayload('ent-1', 'u-1', 'text')),
  'payload.date': () => refused(payload({ date: 20260820 })),
  'payload.lines': () => refused(payload({ lines: 'none' })),
  'payload.line': () => refused(payload({ lines: [LINES[0], null] })),
  'payload.account': () => refused(line({ account: null })),
  // the filters and the dates
  'list.kind': () => refused(() => listBatches(CTX, { kind: 'recurring' })),
  'list.status': () => refused(() => listBatches(CTX, { status: 'running' })),
  'list.since': () => refused(() => listBatches(CTX, { since: '1/8/2026' })),
  'reverse.as-of': () => refused(() => reverseBatch(CTX, BATCH, 'u-1', { reason: 'wrong month', asOf: '31/7/2026' })),
  'reverse.no reason': () => refused(() => reverseBatch(CTX, BATCH, 'u-1', { reason: ' ' })),
  // the status an act asks for
  'check.twice': () => (world({ status: 'checked' }), refused(() => checkBatch(CTX, BATCH, 'u-1'))),
  'check.moved meanwhile': () => (world({ status: 'staged', statusInside: 'posted' }), refused(() => checkBatch(CTX, BATCH, 'u-1'))),
  'post.twice': () => (world({ status: 'posted' }), refused(() => postBatch(CTX, BATCH, 'u-1'))),
  'post.partial of a posted batch': () => (world({ status: 'posted' }), refused(() => postBatch(CTX, BATCH, 'u-1', { partial: true }))),
  'post.moved meanwhile': () => (world({ status: 'checked', statusInside: 'posted' }), refused(() => postBatch(CTX, BATCH, 'u-1'))),
  'reverse.not posted': () => (world({ status: 'checked' }), refused(() => reverseBatch(CTX, BATCH, 'u-1', REVERSAL))),
  // the rows and the entries
  'post.rows no longer valid': () => (
    world({ status: 'checked', rows: [GOOD, { payload: 'text' }, { payload: 'text' }] }),
    refused(() => postBatch(CTX, BATCH, 'u-1'))
  ),
  'reverse.no entry in the ledger': () => (world({ status: 'posted' }), refused(() => reverseBatch(CTX, BATCH, 'u-1', REVERSAL))),
  'reverse.already whole': () => (
    world({ status: 'posted', entries: [{ entry_number: 'JE-1', reversed_by_entry_id: 'je-9' }] }),
    refused(() => reverseBatch(CTX, BATCH, 'u-1', REVERSAL))
  ),
  'reverse.one entry outside': () => (
    world({ status: 'posted', entries: [{ entry_number: 'JE-1', reversed_by_entry_id: 'je-9' }, { entry_number: 'JE-2', reversed_by_entry_id: null }] }),
    refused(() => reverseBatch(CTX, BATCH, 'u-1', REVERSAL))
  ),
  'reverse.two entries outside': () => (
    world({
      status: 'posted',
      entries: [
        { entry_number: 'JE-1', reversed_by_entry_id: 'je-8' },
        { entry_number: 'JE-2', reversed_by_entry_id: 'je-9' },
        { entry_number: 'JE-3', reversed_by_entry_id: null },
      ],
    }),
    refused(() => reverseBatch(CTX, BATCH, 'u-1', REVERSAL))
  ),
  // segregation of duties names the act
  'post.by its importer': () => {
    (getPolicy as unknown as Mock).mockResolvedValue({ value: 'exigir' });
    world({ status: 'checked', createdBy: 'u-1' });
    return refused(() => postBatch(CTX, BATCH, 'u-1'));
  },
  // the report of `batch check`
  'check.a row that is not an entry': async () => {
    world({ status: 'staged', rows: [{ payload: 'text' }] });
    return reasonOf((await checkBatch(CTX, BATCH, 'u-1')).filas);
  },
  'check.strict': async () => {
    world({ status: 'staged', rows: [GOOD] });
    return reasonOf((await checkBatch(CTX, BATCH, 'u-1', { strict: true })).filas);
  },
  // the file of `entry import`
  'import.layout pending': () => refused(() => parseImportFile('contpaqi', '')),
  'import.layout unknown': () => refused(() => parseImportFile('xml', '')),
  'import.nothing readable': () =>
    refused(() => stageEntryImport(CTX, { layout: 'csv', fileName: 'a.csv', fileHash: 'h', lote: parseCsvEntradas('') }, 'u-1')),
  'import.date': async () => defectOf(parseNdjson(JSON.stringify({ date: 'yesterday', lines: LINES })).filas),
  'import.one line': async () => defectOf(parseNdjson(JSON.stringify({ date: '2026-08-20', lines: [LINES[0]] })).filas),
  'import.no account': async () => defectOf(parseNdjson(JSON.stringify({ date: '2026-08-20', lines: [LINES[0], { credit: '1' }] })).filas),
  'import.two sides': async () =>
    defectOf(parseNdjson(JSON.stringify({ date: '2026-08-20', lines: [{ account: '6100', debit: '1', credit: '1' }, LINES[1]] })).filas),
  'import.mixed dates': async () => defectOf(parseCsvEntradas('P1,2026-08-20,x,6100,1,\nP1,2026-08-21,x,1110,,1').filas),
};

beforeEach(() => {
  (getPolicy as unknown as Mock).mockReset().mockResolvedValue({ value: 'off' });
  (checkDraftDocument as unknown as Mock).mockReset().mockResolvedValue({ isValid: true, errors: [], warnings: ['Large amount'] });
});

describe('#1373 · the Spanish twin prints what each site printed before', () => {
  it('every site, byte for byte', async () => {
    const printed: Record<string, string> = {};
    for (const [site, drive] of Object.entries(SITES)) printed[site] = (await drive()).es;
    await expect(`${JSON.stringify(printed, null, 2)}\n`).toMatchFileSnapshot('../../fixtures/accounting/batch-refusals-es.json');
  });
});

describe('#1373 · the English is the source', () => {
  it.each(Object.keys(SITES))('%s is not Spanish', async (site) => {
    const { en, es } = await SITES[site]();
    expect(en).not.toBe(es);
    expect(judgeLanguage(en).spanish).toBe(false);
  });

  it('a batch posted twice is refused in English, from the catalogue', async () => {
    world({ status: 'posted' });
    const err = (await postBatch(CTX, BATCH, 'u-1').catch((e: unknown) => e)) as AppError;
    expect(err).toMatchObject({ statusCode: 409, code: 'RESOURCE_ALREADY_EXISTS', messageKey: { key: 'error.RESOURCE_ALREADY_EXISTS.batch.status' } });
    expect(err.message).toBe(
      "Batch batch-1 is 'posted' and this act requires 'checked': posting without checking is exactly what this flow exists to prevent. " +
        'Run `batch check` first, or use --partial. The flow of a batch is staged → checked → posted.'
    );
  });

  it('the reversal by its importer keeps its English and gains its Spanish', async () => {
    (getPolicy as unknown as Mock).mockResolvedValue({ value: 'exigir' });
    world({ status: 'posted', createdBy: 'u-1' });
    const { en, es } = await refused(() => reverseBatch(CTX, BATCH, 'u-1', REVERSAL));
    expect(en).toBe(
      'The reversal of batch batch-1: the segregation-of-duties policy requires that whoever applies it is not whoever prepared it. ' +
        'Have another user apply it, or adjust the policy segregacion_de_funciones with mnemosine pending.'
    );
    expect(es).toMatch(/^La reversa del lote batch-1: la política de segregación de funciones exige/);
  });
});

describe('#1373 · what is stored stays as written', () => {
  it('an unreadable row is stored in Spanish, with its key beside it', () => {
    const [row] = parseNdjson('{oops').filas;
    expect(row.parse_error).toMatch(/^JSON ilegible: /);
    expect(row.parseErrorText).toMatchObject({ key: 'entry_import.row.json_unreadable' });
    // A readable row carries nothing new.
    expect(Object.keys(parseNdjson(JSON.stringify({ date: '2026-08-20', lines: LINES })).filas[0])).toEqual(['row_number', 'payload', 'parse_error']);
  });

  it('a stored defect is repeated as it was stored', async () => {
    world({ status: 'staged', rows: [{ parse_error: 'fecha ilegible "ayer"' }] });
    const [row] = (await checkBatch(CTX, BATCH, 'u-1')).filas;
    expect(row.errores).toEqual(['fecha ilegible "ayer"']);
  });
});
