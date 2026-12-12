import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../src/services/accounting/posting.js', () => ({
  createJournalEntry: vi.fn(async () => ({ id: 'je-1' })),
}));

import type pg from 'pg';
import { postCreditNoteEntry } from '../../src/services/accounting/ar-ap-posting.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { AppError } from '../../src/utils/errors.js';

const mockCreate = createJournalEntry as unknown as Mock;

const ENTITY = 'e0000000-0000-0000-0000-000000000001';
const USER = 'u0000000-0000-0000-0000-000000000001';

// ============================================================
// MNE-001-955 (#1066), part 2 of 3 · A CUSTOMER CREDIT NOTE IN A FOREIGN
// CURRENCY POSTS AT ITS INVOICE'S RATE, OR IS REFUSED BY KEY.
//
// The integration spec (mne-001-955-fx-credit-note.int.spec.ts) proves it on
// Postgres; this one runs the same figures through a client that answers by
// SQL shape, so the unit coverage of ar-ap-posting.ts sees every branch.
// Accounts come back as `acct:<role>`. Invoice of USD 1,000.00 + 160.00 born
// at 17.50 unless a case says otherwise.
// ============================================================

interface FakeState {
  /** The linked invoice as `creditNoteFx` reads it; undefined: not found. */
  invoice?: { invoice_number: string; rate: string | null; posted: boolean };
  /** The invoice's MetodoPago, through its terms. */
  terms: 'PUE' | 'PPD';
  /** What 2125 still holds of the invoice, and what its collections already took from it. */
  parked: string;
  released: string;
  /** Receipts whose unapply kept the invoice's VAT on account (MNE-001-593). */
  kept: boolean;
}

let state: FakeState;

function fakeClient(): pg.PoolClient {
  const query = async (text: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number }> => {
    const sql = String(text).replace(/\s+/g, ' ');
    const p = params ?? [];
    if (/^UPDATE credit_notes/.test(sql.trim())) return { rows: [], rowCount: 1 };
    if (sql.includes('SELECT functional_currency FROM legal_entities')) return { rows: [{ functional_currency: 'MXN' }] };
    if (sql.includes('SELECT tenant_id FROM legal_entities')) return { rows: [{ tenant_id: 't-1' }] };
    if (sql.includes('FROM legal_entities')) return { rows: [{ incorporation_country: 'MX', accounting_standard: 'mx_nif' }] };
    if (sql.includes('exchange_rate::text AS rate')) return { rows: state.invoice ? [state.invoice] : [] };
    if (sql.includes('FROM invoices WHERE id')) {
      return { rows: [{ id: p[0], invoice_number: 'INV-1', cfdi_uuid: null, terms: state.terms, memo: null }] };
    }
    if (sql.includes('FROM policy_decisions')) return { rows: [] };
    if (sql.includes('AS marked')) {
      return { rows: state.kept && p[2] !== true ? [{ payment_id: 'pay-9', payment_number: 'PMT-9', marked: '16.0000' }] : [] };
    }
    if (sql.includes('AS kept')) return { rows: [{ invoice_id: p[1], amount: '1160.0000', plain: '1160.0000', released: '280.0000', kept: '280.0000' }] };
    if (sql.includes('AS parked')) return { rows: [{ parked: state.parked }] };
    if (sql.includes('AS released')) {
      return { rows: [{ released: state.released, unknown: '0', notes: '0', tax: '160', total: '1160' }] };
    }
    if (sql.includes('FROM account_roles')) {
      return { rows: ((p[1] ?? []) as string[]).map((role) => ({ role, account_id: `acct:${role}` })) };
    }
    return { rows: [] };
  };
  return { query } as unknown as pg.PoolClient;
}

type Note = Parameters<typeof postCreditNoteEntry>[1];
const note = (over: Partial<Note> = {}): Note =>
  ({
    id: 'cn-1', entity_id: ENTITY, credit_note_number: 'CN-1', type: 'descuento', invoice_id: 'inv-1',
    subtotal: '100.0000', tax_amount: '16.0000', total_amount: '116.0000', currency_code: 'USD',
    credit_date: '2026-06-20', journal_entry_id: null, ...over,
  }) as Note;

/** Each line as `account DR|CR amount` and, when it keeps one, `USD foreign @ rate`. */
function lines(): string[] {
  const posted = mockCreate.mock.calls[0][4] as Array<Record<string, string | null | undefined>>;
  return posted.map((l) =>
    `${l.account_id} ${l.debit_amount ? `DR ${l.debit_amount}` : `CR ${l.credit_amount}`}` +
    (l.currency_code ? ` ${l.currency_code} ${l.foreign_debit ?? l.foreign_credit} @ ${l.exchange_rate}` : ''));
}

async function refusal(n: Note): Promise<AppError> {
  const e = await postCreditNoteEntry(fakeClient(), n, USER).catch((x: unknown) => x);
  expect(e).toBeInstanceOf(AppError);
  expect(mockCreate).not.toHaveBeenCalled();
  return e as AppError;
}

beforeEach(() => {
  mockCreate.mockClear();
  state = {
    invoice: { invoice_number: 'INV-1', rate: '17.5000000000', posted: true },
    terms: 'PUE', parked: '2800.0000', released: '0', kept: false,
  };
});

describe('MNE-001-955 part 2 · a USD credit note posts at its invoice\'s rate', () => {
  it('on a PUE invoice: DR 4400 1,750.00, DR 2120 280.00, CR 1120 2,030.00, each with its dollars at 17.5', async () => {
    await postCreditNoteEntry(fakeClient(), note(), USER);
    expect(lines()).toEqual([
      'acct:devolucion_ventas DR 1750.0000 USD 100.0000 @ 17.5',
      'acct:iva_trasladado DR 280.0000 USD 16.0000 @ 17.5',
      'acct:cxc CR 2030.0000 USD 116.0000 @ 17.5',
    ]);
    expect(mockCreate.mock.calls[0][3]).toContain('USD 116.0000 @ 17.5 (the rate of invoice INV-1)');
  });

  it('on an uncollected PPD invoice the 280.00 leaves 2125', async () => {
    state.terms = 'PPD';
    await postCreditNoteEntry(fakeClient(), note(), USER);
    expect(lines()).toContain('acct:iva_trasladado_no_cobrado DR 280.0000 USD 16.0000 @ 17.5');
  });

  it('100.03 + 16.01 converts to 1,750.53 + 280.18 against 2,030.70: CR 4320 0.01, the cent key\'s default', async () => {
    await postCreditNoteEntry(fakeClient(), note({ subtotal: '100.0300', tax_amount: '16.0100', total_amount: '116.0400' }), USER);
    expect(lines()).toEqual([
      'acct:devolucion_ventas DR 1750.5300 USD 100.0300 @ 17.5',
      'acct:iva_trasladado DR 280.1800 USD 16.0100 @ 17.5',
      'acct:cxc CR 2030.7000 USD 116.0400 @ 17.5',
      'acct:utilidad_cambiaria CR 0.0100',
    ]);
  });

  it('a note in the books\' currency posts its figures as they are, with no origin', async () => {
    await postCreditNoteEntry(fakeClient(), note({ currency_code: 'MXN' }), USER);
    expect(lines()).toEqual([
      'acct:devolucion_ventas DR 100.0000', 'acct:iva_trasladado DR 16.0000', 'acct:cxc CR 116.0000',
    ]);
  });
});

describe('MNE-001-955 part 2 · what still refuses, by key, posting nothing', () => {
  it.each<[string, Partial<Note>, () => void]>([
    ['no_invoice', { invoice_id: null }, () => undefined],
    ['advance', { type: 'anticipo' }, () => undefined],
    ['invoice_rate', {}, () => { state.invoice = undefined; }],
    ['invoice_rate', {}, () => { state.invoice = { invoice_number: 'INV-1', rate: '1.0000000000', posted: true }; }],
    ['invoice_rate', {}, () => { state.invoice = { invoice_number: 'INV-1', rate: '17.5000000000', posted: false }; }],
  ])('%s', async (reason, over, arrange) => {
    arrange();
    const e = await refusal(note(over));
    expect(e.code).toBe('FX_CREDIT_NOTE_NOT_WIRED');
    expect(e.messageKey?.key).toBe(`error.FX_CREDIT_NOTE_NOT_WIRED.${reason}`);
  });

  it('vat_caused: 2125 keeps 140.00 of the invoice and the note gives back 280.00', async () => {
    state.terms = 'PPD';
    state.released = '2660.0000';
    const e = await refusal(note());
    expect(e.messageKey).toMatchObject({ key: 'error.FX_CREDIT_NOTE_NOT_WIRED.vat_caused', params: { vat: '280.00', parked: '140.00' } });
  });

  it('vat_caused: cash kept on account holds part of what is parked', async () => {
    state.terms = 'PPD';
    state.kept = true;
    const e = await refusal(note());
    expect(e.messageKey?.key).toBe('error.FX_CREDIT_NOTE_NOT_WIRED.vat_caused');
  });
});
