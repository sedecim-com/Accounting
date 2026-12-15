/**
 * MNE-001-955 (#1066), part 2 of 3 · A customer credit note in a foreign
 * currency posts at its invoice's rate; the ones that have no such rate, or
 * whose VAT a collection already caused, are refused by catalogue key, and
 * `cfdi post` waits on a note whose currency is not its invoice's. Each text
 * names what to do, in English and in Spanish.
 */
import { describe, expect, it } from 'vitest';
import { t, type MessageParams, type TranslationKey } from '../../../src/i18n/index.js';

type Row = readonly [TranslationKey, MessageParams, string, string];

const NOTE = { note: 'CN-2026-00007', currency: 'USD', functional: 'MXN' };

const ROWS: readonly Row[] = [
  ['error.FX_CREDIT_NOTE_NOT_WIRED.no_invoice', NOTE,
    "Credit note CN-2026-00007 is in USD and names no invoice. A note in a currency other than the books' (MXN) posts at the rate of the invoice it credits, and this one has none: nothing was posted. Create it again with --invoice <the invoice it credits>.",
    'La nota de crédito CN-2026-00007 está en USD y no nombra factura. Una nota en una moneda distinta de la de los libros (MXN) se contabiliza al tipo de cambio de la factura que acredita, y ésta no tiene: no se contabilizó nada. Créala de nuevo con --invoice <la factura que acredita>.'],
  ['error.FX_CREDIT_NOTE_NOT_WIRED.advance', NOTE,
    "Credit note CN-2026-00007 applies an advance in USD. The advance it debits keeps the rate it was collected at, not its invoice's, and an advance note in a currency other than the books' (MXN) is not posted yet: nothing was posted.",
    'La nota de crédito CN-2026-00007 aplica un anticipo en USD. El anticipo que carga conserva el tipo de cambio al que se cobró, no el de su factura, y una nota de anticipo en una moneda distinta de la de los libros (MXN) todavía no se contabiliza: no se contabilizó nada.'],
  ['error.FX_CREDIT_NOTE_NOT_WIRED.invoice_rate', { ...NOTE, invoice: 'INV-9', rate: '1.0000000000' },
    'Credit note CN-2026-00007 is in USD and credits invoice INV-9, which carries no rate of its own (1.0000000000): it was never posted converted, so there is no rate to post the note at. Nothing was posted; issue the invoice first.',
    'La nota de crédito CN-2026-00007 está en USD y acredita la factura INV-9, que no trae tipo de cambio propio (1.0000000000): nunca se contabilizó convertida, así que no hay tipo al cual contabilizar la nota. No se contabilizó nada; emite primero la factura.'],
  ['error.FX_CREDIT_NOTE_NOT_WIRED.vat_caused', { ...NOTE, invoice: 'INV-9', vat: '280.00', parked: '140.00' },
    "Credit note CN-2026-00007 gives back 280.00 MXN of VAT at the rate of invoice INV-9, and only 140.00 MXN of it is still parked, uncollected: the rest was caused by a collection at that day's rate, or is held with cash on account. Which rate gives VAT already caused back in USD is not decided yet, so the note is not posted: nothing was posted.",
    'La nota de crédito CN-2026-00007 devuelve 280.00 MXN de IVA al tipo de cambio de la factura INV-9, y sólo 140.00 MXN siguen aparcados, sin cobrar: el resto lo causó un cobro al tipo de su día, o lo retiene efectivo a cuenta. A qué tipo se devuelve en USD un IVA ya causado no está decidido, así que la nota no se contabiliza: no se contabilizó nada.'],
  ['credit_note.issued.refusal.other_currency', { note: 'A1B2', currency: 'USD', invoice: 'INV-9', invoiceCurrency: 'MXN' },
    "Credit note A1B2 is in USD and invoice INV-9 is in MXN. A credit note posts in its invoice's currency, at its invoice's rate; this one waits for a person.",
    'La nota de crédito A1B2 está en USD y la factura INV-9 está en MXN. Una nota de crédito se contabiliza en la moneda de su factura, al tipo de cambio de ésta; ésta espera a una persona.'],
];

describe('MNE-001-955 part 2 · the refusals of a credit note in another currency, by key', () => {
  it.each(ROWS)('%s in en', (key, params, english) => {
    expect(t(key, params, 'en')).toBe(english);
  });

  it.each(ROWS)('%s in es', (key, params, _english, spanish) => {
    expect(t(key, params, 'es')).toBe(spanish);
  });
});
