/**
 * MNE-001-1151 (#1066) · `payment trace record --bank` refuses to link a bank
 * account kept in another currency to a foreign-currency payment: linking
 * writes no figure, so it never rewrites the entry. The refusal is a catalogue
 * key that names the way out, `payment reverse` and `payment create
 * --bank-amount`, in English and in Spanish.
 */
import { describe, expect, it } from 'vitest';
import { t, type MessageParams, type TranslationKey } from '../../../src/i18n/index.js';

type Row = readonly [TranslationKey, MessageParams, string, string];

const ROWS: readonly Row[] = [
  ['error.FX_BANK_CURRENCY_MISMATCH.trace',
    { payment: 'VPMT-7', currency: 'USD', bankCurrency: 'MXN', account: 'Operativa BBVA' },
    'VPMT-7 is in USD, and its entry moved the bank in USD at the payment\'s rate; "Operativa BBVA" is kept in MXN. Linking it would not rewrite the entry, so the ledger would keep USD in an account kept in MXN. Nothing was written. To book what the bank moved, reverse the payment with `mnemosine payment reverse VPMT-7` and record it again through "Operativa BBVA" with `mnemosine payment create ... --bank-amount` (fx_payment_through_other_currency_account = bank_amount).',
    'VPMT-7 está en USD, y su asiento movió el banco en USD al tipo del pago; «Operativa BBVA» se lleva en MXN. Ligarla no reescribe el asiento, así que el mayor guardaría USD en una cuenta en MXN. No se escribió nada. Para registrar lo que movió el banco, revierte el pago con `mnemosine payment reverse VPMT-7` y regístralo de nuevo por «Operativa BBVA» con `mnemosine payment create ... --bank-amount` (fx_payment_through_other_currency_account = bank_amount).'],
];

describe('MNE-001-1151 · linking an account in another currency to a foreign payment is refused by key', () => {
  it.each(ROWS)('%s in en', (key, params, english) => {
    expect(t(key, params, 'en')).toBe(english);
  });

  it.each(ROWS)('%s in es', (key, params, _english, spanish) => {
    expect(t(key, params, 'es')).toBe(spanish);
  });
});
