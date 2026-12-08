/**
 * MNE-001-955 (#1066), part 1 of 3 · A foreign-currency payment through a bank
 * account kept in another currency is refused or booked at what the bank moved,
 * as the panel key fx_payment_through_other_currency_account says. Each refusal
 * is a catalogue key that names what to do, in English and in Spanish.
 * MNE-001-1150: the same key governs a customer receipt, through `receipt record --bank-amount`.
 */
import { describe, expect, it } from 'vitest';
import { t, type MessageParams, type TranslationKey } from '../../../src/i18n/index.js';

type Row = readonly [TranslationKey, MessageParams, string, string];

const ROWS: readonly Row[] = [
  ['error.FX_BANK_CURRENCY_MISMATCH.refused', { payment: 'VPMT-7', currency: 'USD', bankCurrency: 'MXN' },
    'VPMT-7 is in USD but its bank account is kept in MXN. The bank converted the money at its own rate, which this payment does not carry, and the firm answers refuse to fx_payment_through_other_currency_account. Nothing was recorded. Record it against a USD bank account or, to book what the bank moved, answer `mnemosine pending define fx_payment_through_other_currency_account bank_amount` and give the amount with --bank-amount.',
    'VPMT-7 está en USD, pero su cuenta bancaria se lleva en MXN. El banco convirtió el dinero a su propio tipo de cambio, que este pago no trae, y el despacho contesta refuse a fx_payment_through_other_currency_account. No se registró nada. Regístralo contra una cuenta bancaria en USD o, para registrar lo que movió el banco, contesta `mnemosine pending define fx_payment_through_other_currency_account bank_amount` y da el importe con --bank-amount.'],
  ['error.FX_BANK_CURRENCY_MISMATCH.bank_amount_missing', { payment: 'VPMT-7', currency: 'USD', bankCurrency: 'MXN' },
    'VPMT-7 is in USD and its bank account is kept in MXN. The firm books such a payment at what the bank moved (fx_payment_through_other_currency_account = bank_amount), and none was given: state the MXN the bank took or paid with --bank-amount. Nothing was recorded.',
    'VPMT-7 está en USD y su cuenta bancaria se lleva en MXN. El despacho registra un pago así por lo que movió el banco (fx_payment_through_other_currency_account = bank_amount), y no se dio ninguno: indica con --bank-amount los MXN que tomó o pagó el banco. No se registró nada.'],
  ['error.FX_BANK_CURRENCY_MISMATCH.third_currency', { payment: 'VPMT-7', currency: 'USD', bankCurrency: 'EUR', functional: 'MXN' },
    'VPMT-7 is in USD and its bank account is kept in EUR, which is neither the payment\'s currency nor the books\' (MXN). --bank-amount takes the amount in MXN only: an amount in EUR would need a rate of its own. Nothing was recorded. Record it against a USD or an MXN bank account.',
    'VPMT-7 está en USD y su cuenta bancaria se lleva en EUR, que no es la moneda del pago ni la de los libros (MXN). --bank-amount sólo toma el importe en MXN: un importe en EUR necesitaría un tipo de cambio propio. No se registró nada. Regístralo contra una cuenta bancaria en USD o en MXN.'],
  ['error.FX_BANK_AMOUNT_NOT_APPLICABLE', { payment: 'VPMT-7', amount: '580.00', reason: 'functional' },
    'VPMT-7: --bank-amount 580.00 was given, but the payment is in the currency the books are kept in, so there is no conversion by the bank to book. Nothing was recorded; leave --bank-amount out.',
    'VPMT-7: se dio --bank-amount 580.00, pero el pago está en la moneda en que se llevan los libros, así que no hay conversión del banco que registrar. No se registró nada; omite --bank-amount.'],
  ['error.FX_BANK_AMOUNT_NOT_APPLICABLE', { payment: 'VPMT-7', amount: '18400.00', reason: 'same_currency' },
    'VPMT-7: --bank-amount 18400.00 was given, but its bank account is kept in the payment\'s own currency, so there is no conversion by the bank to book. Nothing was recorded; leave --bank-amount out.',
    'VPMT-7: se dio --bank-amount 18400.00, pero su cuenta bancaria se lleva en la misma moneda del pago, así que no hay conversión del banco que registrar. No se registró nada; omite --bank-amount.'],
  ['error.FX_BANK_AMOUNT_NOT_APPLICABLE', { payment: 'VPMT-7', amount: '18400.00', reason: 'no_account' },
    'VPMT-7: --bank-amount 18400.00 was given, but it names no bank account, so there is no conversion by the bank to book. Nothing was recorded; leave --bank-amount out.',
    'VPMT-7: se dio --bank-amount 18400.00, pero no nombra cuenta bancaria, así que no hay conversión del banco que registrar. No se registró nada; omite --bank-amount.'],
  ['error.VALIDATION_ERROR.payment.bank_amount_not_positive', { amount: '0' },
    'The amount the bank moved (--bank-amount) has to be greater than zero; "0" is not. Nothing was recorded.',
    'El importe que movió el banco (--bank-amount) tiene que ser mayor que cero; «0» no lo es. No se registró nada.'],
  ['help.payment.create.option.bank_amount', {},
    'what the bank took, in the currency of the bank account, when that is not the payment\'s: the gap against the bill\'s rate is realized FX (fx_payment_through_other_currency_account = bank_amount)',
    'lo que tomó el banco, en la moneda de la cuenta bancaria, cuando no es la del pago: la diferencia contra el tipo del gasto es fluctuación cambiaria realizada (fx_payment_through_other_currency_account = bank_amount)'],
  // MNE-001-1150 · the receipt twin.
  ['help.receipt.record.option.bank_amount', {},
    'what the bank credited, in the currency of the bank account, when that is not the receipt\'s: the gap against the invoice\'s rate is realized FX (fx_payment_through_other_currency_account = bank_amount)',
    'lo que abonó el banco, en la moneda de la cuenta bancaria, cuando no es la del cobro: la diferencia contra el tipo de la factura es fluctuación cambiaria realizada (fx_payment_through_other_currency_account = bank_amount)'],
];

describe('MNE-001-955 · the refusals and the flag of a payment through an account in another currency, by key', () => {
  it.each(ROWS)('%s in en', (key, params, english) => {
    expect(t(key, params, 'en')).toBe(english);
  });

  it.each(ROWS)('%s in es', (key, params, _english, spanish) => {
    expect(t(key, params, 'es')).toBe(spanish);
  });
});
