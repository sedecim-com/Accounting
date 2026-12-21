import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../src/services/ar/opening-invoices.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/ar/opening-invoices.js')>()),
  writeOpeningInvoices: vi.fn(async (_c: unknown, _e: string, _u: string, _j: string, invoices: { drafts: unknown[] }) => invoices.drafts.length),
}));
vi.mock('../../src/services/ap/opening-bills.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/ap/opening-bills.js')>()),
  writeOpeningBills: vi.fn(async (_c: unknown, _e: string, _u: string, _j: string, bills: { drafts: unknown[] }) =>
    bills.drafts.length),
}));
// MNE-001-1216: the seal of the year an opening closes has its own spec.
vi.mock('../../src/services/accounting/opening-prior-year.js', () => ({ sealYearOfOpening: vi.fn() }));

import type pg from 'pg';
import {
  documentsOnPostNotices,
  keepDraftOpeningDocuments,
  nothingWrittenAtLoad,
  writeDraftOpeningDocuments,
} from '../../src/services/accounting/opening-draft-documents.js';
import { writeOpeningInvoices, type OpeningInvoiceDraft } from '../../src/services/ar/opening-invoices.js';
import { writeOpeningBills, type OpeningBillDraft } from '../../src/services/ap/opening-bills.js';
import { ConflictError } from '../../src/utils/errors.js';
import { sealYearOfOpening } from '../../src/services/accounting/opening-prior-year.js';

// ============================================================
// Decision review #1510 · the documents of a draft opening wait for `entry post`
// ============================================================

const mockWriteInvoices = writeOpeningInvoices as unknown as Mock;
const mockWriteBills = writeOpeningBills as unknown as Mock;

const invoice = (number: string) => ({ number, accountCode: '105-001' }) as unknown as OpeningInvoiceDraft;
const bill = (number: string) => ({ vendorInvoiceNumber: number, accountCode: '201-001' }) as unknown as OpeningBillDraft;
const finding = { regla: 'APE-CXC-SIN-ROL', severidad: 'aviso' as const, mensaje: 'x' };

function client(rows: unknown[] = [], rowCount = 1) {
  const q = vi.fn(async () => ({ rows, rowCount }));
  return { c: { query: q } as unknown as pg.PoolClient, q };
}

beforeEach(() => vi.clearAllMocks());

describe('nothingWrittenAtLoad', () => {
  it('empties every list but the findings, whatever the plan calls them', () => {
    expect(nothingWrittenAtLoad({ drafts: [bill('F-1')], voids: ['b-1'], findings: [finding] })).toEqual({
      drafts: [], voids: [], findings: [finding],
    });
    expect(nothingWrittenAtLoad({ drafts: [invoice('A-1')], findings: [] })).toEqual({ drafts: [], findings: [] });
  });
});

describe('documentsOnPostNotices', () => {
  it('one notice per side that has documents, by key, on the account of its first document', () => {
    expect(documentsOnPostNotices({ drafts: [invoice('A-1'), invoice('A-2')] }, { drafts: [bill('F-1')] })).toEqual([
      expect.objectContaining({
        regla: 'APE-CXC-BORRADOR', severidad: 'aviso', numCta: '105-001',
        messageKey: { key: 'migration.opening.receivables_on_post', params: { count: 2 } },
      }),
      expect.objectContaining({
        regla: 'APE-CXP-BORRADOR', severidad: 'aviso', numCta: '201-001',
        messageKey: { key: 'migration.opening.payables_on_post', params: { count: 1 } },
      }),
    ]);
  });

  it('says nothing when neither side has a document', () => {
    expect(documentsOnPostNotices({ drafts: [] }, { drafts: [] })).toEqual([]);
  });
});

describe('keepDraftOpeningDocuments', () => {
  it('writes the plan without its findings on the draft opening of this entity, guarded', async () => {
    const { c, q } = client();
    await keepDraftOpeningDocuments(c, 'ent-1', 'je-1', {
      ar: { drafts: [invoice('A-1')], findings: [finding], voids: [] },
      ap: { drafts: [], findings: [], voids: ['b-9'] },
    });
    expect(q).toHaveBeenCalledTimes(1);
    const [sql, params] = q.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain("status = 'draft' AND source_type = 'opening_balance'");
    expect(params.slice(0, 2)).toEqual(['je-1', 'ent-1']);
    expect(JSON.parse(params[2] as string)).toEqual({
      ar: { drafts: [{ number: 'A-1', accountCode: '105-001' }], voids: [] },
      ap: { drafts: [], voids: ['b-9'] },
    });
  });

  it('keeps nothing, and asks nothing, when there is no document to write or void', async () => {
    const { c, q } = client();
    await keepDraftOpeningDocuments(c, 'ent-1', 'je-1', {
      ar: { drafts: [], findings: [finding], voids: [] },
      ap: { drafts: [], findings: [], voids: [] },
    });
    expect(q).not.toHaveBeenCalled();
  });

  it('refuses when the row is no longer a draft opening of this entity', async () => {
    const { c } = client([], 0);
    await expect(
      keepDraftOpeningDocuments(c, 'ent-1', 'je-1', {
        ar: { drafts: [invoice('A-1')], findings: [], voids: [] },
        ap: { drafts: [], findings: [], voids: [] },
      })
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe('writeDraftOpeningDocuments', () => {
  const opening = { id: 'je-1', entity_id: 'ent-1', source_type: 'opening_balance' };

  it('any other entry reads nothing and writes nothing', async () => {
    const { c, q } = client();
    expect(await writeDraftOpeningDocuments(c, { ...opening, source_type: 'manual' }, 'user-2')).toBe(0);
    expect(q).not.toHaveBeenCalled();
    expect(mockWriteInvoices).not.toHaveBeenCalled();
    expect(sealYearOfOpening).not.toHaveBeenCalled();
  });

  it('MNE-001-1216: a posted opening seals the year it closes, in the post transaction, before its documents', async () => {
    const { c } = client([{ opening_documents: null }]);
    await writeDraftOpeningDocuments(c, opening, 'user-2');
    expect(sealYearOfOpening).toHaveBeenCalledWith(c, 'ent-1', 'je-1', 'user-2');
  });

  it('an opening with nothing kept writes nothing', async () => {
    const { c } = client([{ opening_documents: null }]);
    expect(await writeDraftOpeningDocuments(c, opening, 'user-2')).toBe(0);
    expect(mockWriteInvoices).not.toHaveBeenCalled();
    expect(mockWriteBills).not.toHaveBeenCalled();
  });

  it('writes the kept invoices and bills hanging from the opening, as the poster, in its transaction', async () => {
    const kept = { ar: { drafts: [invoice('A-1')], voids: [] }, ap: { drafts: [bill('F-1'), bill('F-2')], voids: [] } };
    const { c, q } = client([{ opening_documents: kept }]);
    expect(await writeDraftOpeningDocuments(c, opening, 'user-2')).toBe(3);
    expect(q.mock.calls[0]).toEqual([expect.stringContaining('SELECT opening_documents'), ['je-1', 'ent-1']]);
    expect(mockWriteInvoices).toHaveBeenCalledWith(c, 'ent-1', 'user-2', 'je-1', kept.ar);
    expect(mockWriteBills).toHaveBeenCalledWith(c, 'ent-1', 'user-2', 'je-1', kept.ap);
  });
});
