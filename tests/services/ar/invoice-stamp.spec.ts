import { describe, it, expect } from 'vitest';
import { methodToStamp, requireIssuedAndPosted, type InvoiceToStamp } from '../../../src/services/ar/invoice-stamp.js';
import { ConflictError } from '../../../src/utils/errors.js';
import { t } from '../../../src/i18n/index.js';

// ============================================================
// MNE-001-1335 (#1531) · WHICH INVOICES ARE STAMPED, WITHOUT A DATABASE
// ============================================================

const posted: InvoiceToStamp = {
  id: 'inv-1', invoice_number: 'INV-1', status: 'sent', cfdi_uuid: null, cfdi_status: null, stamped_at: null,
  cfdi_metodo_pago: null,
  entry_id: 'je-1', entry_source: 'invoice',
};
const refusal = (over: Partial<InvoiceToStamp>) => {
  try {
    requireIssuedAndPosted({ ...posted, ...over });
  } catch (e) {
    expect(e).toBeInstanceOf(ConflictError);
    return (e as ConflictError).messageKey!;
  }
  return null;
};

it.each(['sent', 'viewed', 'partially_paid', 'paid', 'overdue'])('an invoice that is %s, with its entry, is stamped', (status) => {
  expect(refusal({ status })).toBeNull();
});

describe('the others are refused with their state and what follows', () => {
  it.each<[string, Partial<InvoiceToStamp>, string, string]>([
    ['a draft', { status: 'draft', entry_id: null, entry_source: null }, 'stamp_draft', 'invoice issue INV-1'],
    ['a void one', { status: 'void' }, 'stamp_void', 'invoice create'],
    ['a cancelled one', { status: 'cancelled' }, 'stamp_void', 'invoice create'],
    ['one with no entry that stands', { entry_id: null, entry_source: null }, 'stamp_not_posted', 'invoice issue INV-1'],
    ['one of the opening balance', { entry_source: 'opening_balance' }, 'stamp_opening', 'INV-1'],
  ])('%s', (_name, over, key, next) => {
    const said = refusal(over)!;
    expect(said.key).toBe(`ar.invoice.cfdi.${key}`);
    for (const lang of ['en', 'es'] as const) expect(t(said.key, said.params ?? {}, lang)).toContain(next);
  });
});

it('the CFDI states the method of the invoice, and PPD when it says none', () => {
  expect((['PUE', 'PPD', null] as const).map((m) => methodToStamp({ cfdi_metodo_pago: m }))).toEqual(['PUE', 'PPD', 'PPD']);
});
