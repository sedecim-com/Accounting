/**
 * MNE-001-955 (#1295), part 3 of 3 · Cash a collection in another currency
 * leaves on account stays in that currency at the collection's rate, and its
 * application converts. What still refuses does so by catalogue key, naming
 * what to do, in English and in Spanish.
 */
import { describe, expect, it } from 'vitest';
import { t, type MessageParams, type TranslationKey } from '../../../src/i18n/index.js';

type Row = readonly [TranslationKey, MessageParams, string, string];

const ROWS: readonly Row[] = [
  ['error.FX_AR_ON_ACCOUNT_NOT_WIRED.bank_amount', { currency: 'USD', amount: '100.00' },
    "The receipt in USD leaves 100.00 USD on the customer's account and goes through a bank account kept in another currency (--bank-amount). Whether the cash left on account takes the bank's rate or the published one is not decided yet, so nothing was recorded: apply the whole receipt to invoices in USD, or record it without --bank-amount into an account in USD.",
    'El cobro en USD deja 100.00 USD a cuenta del cliente y pasa por una cuenta bancaria llevada en otra moneda (--bank-amount). Si el saldo a cuenta toma el tipo del banco o el publicado no está decidido, así que no se registró nada: aplica el cobro completo a facturas en USD, o regístralo sin --bank-amount en una cuenta en USD.'],
  ['error.FX_AR_ON_ACCOUNT_NOT_WIRED.advance_vat', { currency: 'USD', amount: '100.00', vat: '13.79' },
    "The receipt in USD leaves 100.00 USD on the customer's account as an advance that causes 13.79 USD of VAT when collected (LIVA art. 1-B). An advance's VAT in another currency, and its cancellation when the advance is applied, are not posted yet, so nothing was recorded: apply the whole receipt to invoices in USD.",
    'El cobro en USD deja 100.00 USD a cuenta del cliente como anticipo que causa 13.79 USD de IVA al cobrarse (LIVA art. 1-B). El IVA de un anticipo en otra moneda, y su cancelación al aplicar el anticipo, todavía no se contabilizan, así que no se registró nada: aplica el cobro completo a facturas en USD.'],
  ['error.FX_AR_ON_ACCOUNT_NOT_WIRED.withholding', { currency: 'USD', amount: '90.00' },
    'Applying 90.00 USD of cash on account in USD with a customer withholding is not posted yet: the withholding would have to be converted too. Nothing was written; apply the cash without the withholding.',
    'Aplicar 90.00 USD de saldo a cuenta en USD con una retención del cliente todavía no se contabiliza: la retención también tendría que convertirse. No se escribió nada; aplica el efectivo sin la retención.'],
];

describe('MNE-001-955 part 3 · the refusals of cash on account in another currency, by key', () => {
  it.each(ROWS)('%s in en', (key, params, english) => {
    expect(t(key, params, 'en')).toBe(english);
  });

  it.each(ROWS)('%s in es', (key, params, _english, spanish) => {
    expect(t(key, params, 'es')).toBe(spanish);
  });
});
