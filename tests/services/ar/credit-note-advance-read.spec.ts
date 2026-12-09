import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// MNE-001-624 (#101) · AN ANTICIPO NOTE'S OPEN ADVANCE IS SUMMED THROUGH REPORT-SERVICE
//
// `issueCreditNote` refuses an `anticipo` note whose base exceeds what the
// customer's advance invoices still hold in anticipo_clientes (MNE-001-515).
// That sum is read through report-service, on the issue's own transaction
// client, after the note and the customer are locked. Hand figures. The
// reader is spied, not replaced: its SQL still reaches the fake client, which
// answers each statement by the words that tell it apart; the pool is never
// asked, and the posting is stubbed to show the guard let the note through.
// ============================================================

vi.mock('../../../src/database/connection.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/database/connection.js')>();
  return { ...real, query: vi.fn(), withTransaction: vi.fn() };
});
vi.mock('../../../src/services/reporting/report-service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/services/reporting/report-service.js')>();
  return { ...real, queryOpenInvoicedAdvance: vi.fn(real.queryOpenInvoicedAdvance) };
});
vi.mock('../../../src/services/accounting/ar-ap-posting.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/services/accounting/ar-ap-posting.js')>();
  return { ...real, postCreditNoteEntry: vi.fn() };
});

import { query } from '../../../src/database/connection.js';
import { queryOpenInvoicedAdvance } from '../../../src/services/reporting/report-service.js';
import { postCreditNoteEntry } from '../../../src/services/accounting/ar-ap-posting.js';
import { issueCreditNote } from '../../../src/services/ar/credit-note-service.js';
import type { AppError } from '../../../src/utils/errors.js';

const ENTITY = 'c3d4e5f6-0000-4000-8000-000000000624';
const CUSTOMER = 'c3d4e5f6-0000-4000-8000-0000000c0624';
const pool = query as unknown as Mock;
const advance = queryOpenInvoicedAdvance as unknown as Mock;
const posting = postCreditNoteEntry as unknown as Mock;
const REACHED_POSTING = new Error('the guard let the note through to its posting');

const note = (subtotal: string) => ({
  id: 'cn-new', tenant_id: 'ten-1', entity_id: ENTITY, credit_note_number: 'CN-2026-00002', customer_id: CUSTOMER,
  invoice_id: 'inv-fin', type: 'anticipo', subtotal, tax_amount: '0.00', total_amount: subtotal,
  currency_code: 'MXN', status: 'draft', journal_entry_id: null,
});

/** A client that answers each statement by the first words that tell it apart, and nothing else. */
function clientAnswering(subtotal: string, open: string) {
  const answers: Array<[RegExp, unknown[]]> = [
    [/FROM credit_notes WHERE id = \$1 AND entity_id = \$2 FOR UPDATE/, [note(subtotal)]],
    [/SELECT functional_currency FROM legal_entities/, [{ functional_currency: 'MXN' }]],
    [/FROM customers WHERE id = \$1 AND entity_id = \$2 FOR UPDATE/, [{ customer_number: 'C-ADV-624', name: 'Cliente Anticipo SA' }]],
    [/ar\.role = 'anticipo_clientes'/, [{ open }]],
  ];
  return {
    query: vi.fn(async (sql: string) => {
      const hit = answers.find(([re]) => re.test(sql));
      if (!hit) throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
      return { rows: hit[1] };
    }),
  };
}

beforeEach(() => {
  pool.mockReset();
  advance.mockClear();
  posting.mockReset();
  posting.mockRejectedValue(REACHED_POSTING);
});

describe('issueCreditNote — the open invoiced advance, read through report-service', () => {
  // By hand: ADV's own entry credited 2150 by 1,000.00 and an earlier anticipo
  // note's entry debited it by 400.00, so 1,000.00 − 400.00 = 600.00 is open.
  const OPEN = '600.0000';

  it('refuses a note of 700.00 against 600.00 open, on the issue\'s client, and posts nothing', async () => {
    const client = clientAnswering('700.00', OPEN);

    const err = await issueCreditNote(ENTITY, 'cn-new', 'user-1', { client: client as never }).then(
      () => null,
      (e: AppError) => e
    );

    expect(err?.messageKey?.key).toBe('credit_note.advance.exceeds_invoiced_advance');
    expect(err?.messageKey?.params).toMatchObject({ requested: '700.00', available: '600.00' });
    expect(advance.mock.calls).toEqual([[ENTITY, CUSTOMER, client]]);
    // Note lock, functional currency, customer lock, the advance: one statement for the sum, as before the move.
    expect(client.query).toHaveBeenCalledTimes(4);
    expect(posting).not.toHaveBeenCalled();
    expect(pool).not.toHaveBeenCalled();
  });

  it('lets a note of exactly 600.00 through to its posting, after one read of the advance', async () => {
    const client = clientAnswering('600.00', OPEN);

    await expect(issueCreditNote(ENTITY, 'cn-new', 'user-1', { client: client as never })).rejects.toBe(REACHED_POSTING);

    expect(advance.mock.calls).toEqual([[ENTITY, CUSTOMER, client]]);
    expect(client.query).toHaveBeenCalledTimes(4);
    expect(posting).toHaveBeenCalledTimes(1);
    expect(pool).not.toHaveBeenCalled();
  });
});
