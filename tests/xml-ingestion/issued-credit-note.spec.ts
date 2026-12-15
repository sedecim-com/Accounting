import { describe, it, expect } from 'vitest';
import { issuedCreditNoteRefusal, type RelatedInvoice } from '../../src/services/xml-ingestion/issued-credit-note.js';
import type { CfdiFacts } from '../../src/services/xml-ingestion/cfdi-facts.js';
import { t } from '../../src/i18n/index.js';

// MNE-001-897 (#1074): the rule of an issued credit note that `cfdi post` registers, as a pure
// function. The issue's case: a PPD invoice of 1,160.00 (VAT 160.00) and a note of 116.00
// (VAT 16.00) to the same customer: 116.00 × 160.00 / 1,160.00 = 16.00.

const CUSTOMER = 'SIN060101AB1';
const NOTE_UUID = 'A1B2C3D4-0000-4000-8000-000000000897';

function note(over: Partial<CfdiFacts> = {}): CfdiFacts {
  return {
    uuid: NOTE_UUID, tipo: 'E', direction: 'emitido', emisorRfc: 'XAXX010101000', receptorRfc: CUSTOMER,
    emisorNombre: 'Demo Corp MX', fecha: new Date('2026-08-25T12:00:00Z'),
    pagadoEnEfectivo: false, moneda: 'MXN', tipoCambio: 1, esMonedaExtranjera: false,
    subtotal: 100, descuento: 0, total: 116,
    ivaTrasladado16: 16, ivaTrasladado8: 0, ivaTasaCero: 0, importeExento: 0, iepsTrasladado: 0,
    isrRetenido: 0, ivaRetenido: 0, impuestosLocalesTrasladados: 0, impuestosLocalesRetenidos: 0,
    complementos: [], docsRelacionados: [], relations: [{ tipoRelacion: '01', uuids: ['F7C0E1A3'] }],
    esAnticipo: false, clavesProdServ: [], conceptosDescripcion: '',
    ...over,
  };
}

function invoice(over: Partial<RelatedInvoice> = {}): RelatedInvoice {
  return {
    id: 'inv-1', invoiceNumber: 'INV-2026-00001', cfdiUuid: 'F7C0E1A3', status: 'sent', currency: 'MXN',
    customerRfc: CUSTOMER, posted: true, taxAmount: '160.0000', totalAmount: '1160.0000',
    ...over,
  };
}

describe('issuedCreditNoteRefusal: each reason waits for a person and says why', () => {
  const said = (n: CfdiFacts, invoices: RelatedInvoice[]): [string, string] => {
    const r = issuedCreditNoteRefusal(n, invoices);
    expect(r).not.toBeNull();
    return [r!.key, t(r!.key, r!.params)];
  };

  it('a note of 01 or 03 on one live invoice of its customer, in that invoice\'s currency, posts', () => {
    expect(issuedCreditNoteRefusal(note(), [invoice()])).toBeNull();
    expect(issuedCreditNoteRefusal(note({ relations: [{ tipoRelacion: '03', uuids: ['F7C0E1A3'] }] }), [invoice({ status: 'paid' })])).toBeNull();
    // The bound is the invoice's total, inclusive; the customer's RFC is compared trimmed and in any case.
    expect(issuedCreditNoteRefusal(note({ subtotal: 1000, total: 1160, ivaTrasladado16: 160 }), [invoice({ customerRfc: ' sin060101ab1 ' })])).toBeNull();
    // MNE-001-955 part 2: a USD note on its USD invoice posts, at the invoice's rate (postCreditNoteEntry).
    expect(issuedCreditNoteRefusal(note({ moneda: 'USD', esMonedaExtranjera: true, tipoCambio: 18.5 }), [invoice({ currency: 'USD' })])).toBeNull();
  });

  it.each<[string, Partial<CfdiFacts>, Partial<RelatedInvoice> | null, RegExp]>([
    ['not_credit_note', { relations: [{ tipoRelacion: '07', uuids: ['F7C0E1A3'] }] }, {}, /TipoRelacion 07/],
    ['not_credit_note', { relations: [{ tipoRelacion: '01', uuids: ['X'] }, { tipoRelacion: '04', uuids: ['Y'] }] }, {}, /TipoRelacion 01, 04/],
    ['not_credit_note', { tipo: 'I' }, {}, /type I/],
    ['other_taxes', { iepsTrasladado: 8 }, {}, /IEPS/],
    ['other_taxes', { ivaRetenido: 10.67 }, {}, /withholding/],
    ['related_invoices', {}, null, /names 0/],
    // MNE-001-955 part 2: the note posts in its invoice's currency, whichever the books keep.
    ['other_currency', {}, { currency: 'USD' }, /is in MXN and invoice INV-2026-00001 is in USD/],
    ['other_currency', { moneda: 'USD', esMonedaExtranjera: true }, {}, /is in USD and invoice INV-2026-00001 is in MXN/],
    ['other_customer', {}, { customerRfc: 'GAL150623QK8' }, /issued to SIN060101AB1.*RFC GAL150623QK8/],
    ['invoice_not_posted', {}, { posted: false, status: 'draft' }, /"draft"/],
    ['exceeds_invoice', { subtotal: 1100, total: 1276, ivaTrasladado16: 176 }, {}, /1276\.00.*1160\.00/],
    ['vat_out_of_proportion', { subtotal: 116, ivaTrasladado16: 0 }, {}, /0\.00 of VAT.*16\.00/],
    ['vat_out_of_proportion', {}, { taxAmount: '0.0000' }, /16\.00 of VAT.*would carry 0\.00/],
  ])('%s', (reason, over, inv, text) => {
    const [key, message] = said(note(over), inv === null ? [] : [invoice(inv)]);
    expect(key).toBe(`credit_note.issued.refusal.${reason}`);
    expect(message).toMatch(text);
    expect(message).toContain(NOTE_UUID);
  });

  it('two invoices are named by count, and no relation at all is said as «-»', () => {
    expect(said(note(), [invoice(), invoice({ id: 'inv-2', invoiceNumber: 'INV-2026-00002' })])[1]).toMatch(/names 2/);
    expect(said(note({ relations: [] }), [invoice()])[1]).toMatch(/TipoRelacion -\./);
  });

  it('a cent of rounding in the VAT still posts; two cents do not', () => {
    expect(issuedCreditNoteRefusal(note({ ivaTrasladado16: 16.01, total: 116.01, subtotal: 100 }), [invoice()])).toBeNull();
    expect(issuedCreditNoteRefusal(note({ ivaTrasladado16: 16.03, total: 116.03, subtotal: 100 }), [invoice()])?.key)
      .toBe('credit_note.issued.refusal.vat_out_of_proportion');
  });
});
