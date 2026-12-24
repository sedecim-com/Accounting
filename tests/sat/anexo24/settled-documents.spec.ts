import { describe, it, expect } from 'vitest';
import {
  cfdisByLine, namesDocument, paymentSideOf, settledBy, type SettledDocument, type VoucherLine,
} from '../../../src/services/sat/anexo24/settled-documents.js';
import type { Comprobante } from '../../../src/services/sat/anexo24/polizas-xml.js';

// ============================================================
// MNE-001-1284 (#1532) · which documents an entry of a payment settles, and
// which of its lines carries each one. The descriptions are the ones the
// postings write. Every number is synthetic.
// ============================================================

const doc = (number: string, entry: string | null, over: Partial<SettledDocument> = {}): SettledDocument => ({
  document_id: `id-${number}`, entry_id: entry, number, cfdi_uuid: `uuid-${number}`, total: '116.0000',
  currency_code: 'MXN', contraparte_rfc: 'CCC030303CC3', tipo_cambio: '1', ...over,
});
const node = (uuid: string): Comprobante => ({ clase: 'nacional', uuid, rfc: 'CCC030303CC3', montoTotal: '116.00' });
const line = (description: string | null, account_id = 'a'): VoucherLine => ({ description, account_id });

describe('paymentSideOf', () => {
  it.each([
    ['vendor_payment', 'vendor'], ['vendor_application', 'vendor'], ['vendor_unapplication', 'vendor'], ['bank_check_clearing', 'vendor'],
    ['customer_payment', 'customer'], ['receipt_application', 'customer'], ['receipt_unapplication', 'customer'],
    ['customer_cheque_cashing', 'customer'], ['bill', null], ['bank_fee', null], [null, null],
  ])('%s is of the side %s', (source, side) => {
    expect(paymentSideOf(source)).toBe(side);
  });
});

describe('namesDocument matches the whole number and only after its noun', () => {
  it.each([
    ['AP settlement PMT-1 - Bill BILL-11', 'BILL-11', true],
    ['AP settlement PMT-1 - Bill BILL-111', 'BILL-11', false],
    ['AP settlement PMT-1 - Bill BILL-11-A', 'BILL-11', false],
    ['AR reopened A.7 (unapply PMT-1)', 'A.7', true],
    ['AR reopened AB7 (unapply PMT-1)', 'A.7', false],
    ['IVA now in 2120 (PPD collection) - Invoice INV-7, net of the credit notes', 'INV-7', true],
    ['Payment made INV-7', 'INV-7', false],
    [null, 'INV-7', false],
  ])('%s · %s: %s', (text, number, expected) => {
    expect(namesDocument(text, number)).toBe(expected);
  });
});

describe('settledBy', () => {
  const all = [doc('B-1', 'je-pay'), doc('B-2', 'je-apply'), doc('B-3', 'je-apply'), doc('B-3', 'je-apply')];

  it('the entry that applied has its own documents, each once', () => {
    expect(settledBy(all, 'je-pay', ['AP settlement PMT-1']).map((d) => d.number)).toEqual(['B-1']);
    expect(settledBy(all, 'je-apply', []).map((d) => d.number)).toEqual(['B-2', 'B-3']);
  });

  it('a later event has the ones its lines name, and none when they name none', () => {
    expect(settledBy(all, 'je-undo', ['AP reopened B-2 (unapply PMT-1)', null]).map((d) => d.number)).toEqual(['B-2']);
    expect(settledBy(all, 'je-other', ['Back on account PMT-1'])).toEqual([]);
  });

  it('two documents with one number are two', () => {
    expect(settledBy([doc('7', 'je'), doc('7', 'je', { document_id: 'other' })], 'je', [])).toHaveLength(2);
  });
});

describe('cfdisByLine', () => {
  const [rep, one, two] = [node('rep'), node('one'), node('two')];
  const settled = new Map([['B-1', one], ['B-2', two]]);

  it('a line that names a document carries it and the REP; the others carry them all', () => {
    expect(cfdisByLine([line('AP settlement PMT-1'), line('IVA - Bill B-1'), line('IVA - Bill B-2'), line(null)], [rep, one, two], settled, new Set(), 0))
      .toEqual([[rep, one, two], [rep, one], [rep, two], [rep, one, two]]);
  });

  it('the money left on account carries the REP alone', () => {
    expect(cfdisByLine([line('AP settlement PMT-1'), line('On-account advance PMT-1', 'advance')], [rep, one, two], settled, new Set(['advance']), 0))
      .toEqual([[rep, one, two], [rep]]);
  });

  it('a CFDI no line took goes to the fallback line, so none leaves the file', () => {
    expect(cfdisByLine([line('IVA - Bill B-1'), line('IVA - Bill B-1')], [rep, one, two], settled, new Set(), 1))
      .toEqual([[rep, one], [rep, one, two]]);
  });

  it('with no settled document every line carries the voucher\'s own CFDI, and with none, none', () => {
    expect(cfdisByLine([line('x'), line('y')], [rep], new Map(), new Set(), 0)).toEqual([[rep], [rep]]);
    expect(cfdisByLine([line('x')], [], new Map(), new Set(), 0)).toEqual([[]]);
  });
});
