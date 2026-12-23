import { describe, it, expect } from 'vitest';
import { payerTraceOf } from '../../src/services/xml-ingestion/rep-linkage.js';
import type { PagoREP } from '../../src/services/xml-ingestion/cfdi-facts.js';
import { assertPayerTrace } from '../../src/services/payments/payment-service.js';
import { digitoVerificadorClabe } from '../../src/services/banking/bank-account-service.js';

/**
 * MNE-001-635 (#1394) · What the payment node of an issued REP says of the
 * customer's bank. Every CLABE is synthetic, with its check digit computed.
 */
const clabe = (first17: string) => `${first17}${digitoVerificadorClabe(first17)}`;
const BANAMEX = clabe('00218000987654321');
const FOREIGN = 'XEXX010101000';
const NATIONAL = 'BBB010101BB1';

const node = (o: Partial<PagoREP>): PagoREP => ({ formaDePagoP: '03', monto: 1160, docsRelacionados: [], ...o });

describe('payerTraceOf', () => {
  it.each<[string, Partial<PagoREP>, object]>([
    ['a CLABE gives its bank code and itself', { payerAccount: BANAMEX }, { payerBankCode: '002', payerAccount: BANAMEX }],
    ['separators aside, and whatever RFC names the bank', { payerAccount: ` ${BANAMEX.slice(0, 3)}-${BANAMEX.slice(3)} `, payerBankRfc: NATIONAL },
      { payerBankCode: '002', payerAccount: BANAMEX }],
    ['a cheque reads the same', { formaDePagoP: '02', payerAccount: BANAMEX }, { payerBankCode: '002', payerAccount: BANAMEX }],
    ['a foreign bank gives its name and the account as written', { payerBankRfc: FOREIGN, payerBankName: ' Bank  of Nowhere ', payerAccount: 'DE00-12345678' },
      { payerForeignBank: 'Bank of Nowhere', payerAccount: 'DE00-12345678' }],
    ['a foreign bank with no account gives its name alone', { payerBankRfc: FOREIGN, payerBankName: 'Bank of Nowhere' }, { payerForeignBank: 'Bank of Nowhere' }],
  ])('%s', (_case, given, expected) => {
    const trace = payerTraceOf(node(given));
    expect(trace).toEqual(expected);
    const method = given.formaDePagoP === '02' ? 'check' : 'spei';
    expect(() => assertPayerTrace({ paymentMethod: method, ...trace }, 'cliente')).not.toThrow();
  });

  it.each<[string, Partial<PagoREP>]>([
    ['nothing stated', {}],
    ['a bank named only by its RFC', { payerBankRfc: NATIONAL }],
    ['an account that is not a CLABE, with the bank named by its RFC', { payerBankRfc: NATIONAL, payerAccount: '12345678901' }],
    ['a CLABE whose check digit does not hold', { payerAccount: BANAMEX.slice(0, 17) + String((Number(BANAMEX[17]) + 1) % 10) }],
    ['a CLABE whose bank is off c_Banco', { payerAccount: clabe('00318000987654321') }],
    ['a CLABE on 999, the code of a foreign bank', { payerAccount: clabe('99918000987654321') }],
    ['a foreign bank with no name, even with a CLABE', { payerBankRfc: FOREIGN, payerAccount: BANAMEX }],
    ['a foreign bank whose name does not fit the receipt', { payerBankRfc: FOREIGN, payerBankName: 'B'.repeat(151) }],
    ['a card, whose node declares no bank', { formaDePagoP: '04', payerAccount: BANAMEX }],
    ['cash', { formaDePagoP: '01', payerAccount: BANAMEX }],
    ['no form', { formaDePagoP: undefined, payerAccount: BANAMEX }],
  ])('keeps nothing of %s', (_case, given) => {
    expect(payerTraceOf(node(given))).toEqual({});
  });
});
