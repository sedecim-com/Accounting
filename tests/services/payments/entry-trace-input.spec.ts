import { describe, it, expect } from 'vitest';
import { normalizeEntryTrace, type EntryTraceInput } from '../../../src/services/payments/entry-trace-service.js';
import { ValidationError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-595 (#612) · what `entry trace record` checks before it reads the
// ledger: the method's fields, the c_Banco code, the beneficiary and their
// RFC, the XSD's lengths. Every party is synthetic.
// ============================================================

const TO_ACCOUNT = '014180000000002228';

const transfer = (over: Partial<EntryTraceInput> = {}): EntryTraceInput => ({
  bankAccountId: 'ba-1',
  method: 'transfer',
  toAccount: TO_ACCOUNT,
  toBank: '014',
  beneficiary: 'Equipos Sinteticos SA de CV',
  beneficiaryRfc: 'ESI010101AB1',
  ...over,
});

const keyOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    return (err as ValidationError).messageKey?.key ?? (err as Error).message;
  }
  return undefined;
};

const NONE = {
  payerAccount: null, payerBank: null, payerForeignBank: null, toOwnAccountId: null, satMethod: null,
  currency: null, exchangeRate: null, foreignAmount: null,
};

describe('normalizeEntryTrace (MNE-001-595)', () => {
  it('a transfer keeps its account, bank, beneficiary and RFC, trimmed, and the RFC upper-cased', () => {
    expect(normalizeEntryTrace(transfer({ toAccount: ` ${TO_ACCOUNT} `, beneficiary: ' Equipos Sinteticos SA de CV ', beneficiaryRfc: 'esi010101ab1' })))
      .toEqual({
        bankAccountId: 'ba-1', method: 'transfer', checkNumber: null, toAccount: TO_ACCOUNT, toBank: '014',
        toForeignBank: null, beneficiary: 'Equipos Sinteticos SA de CV', beneficiaryRfc: 'ESI010101AB1', ...NONE,
      });
  });

  it('a cheque keeps only its number', () => {
    expect(normalizeEntryTrace({ bankAccountId: 'ba-1', method: 'check', checkNumber: '000123', beneficiary: 'Equipos Sinteticos SA de CV', beneficiaryRfc: 'ESI010101AB1' }))
      .toMatchObject({ method: 'check', checkNumber: '000123', toAccount: null, toBank: null, toForeignBank: null });
  });

  it('a foreign destination bank is kept by its name', () => {
    expect(normalizeEntryTrace(transfer({ toBank: undefined, toForeignBank: 'Bank of Nowhere' })))
      .toMatchObject({ toBank: null, toForeignBank: 'Bank of Nowhere' });
  });

  it.each([
    ['an unknown method', { method: 'cash' as never }, 'entry.trace.method'],
    ['a transfer with no destination account', { toAccount: undefined }, 'entry.trace.transfer_fields'],
    ['a transfer with no destination bank', { toBank: undefined }, 'entry.trace.transfer_fields'],
    ['a transfer with a cheque number', { checkNumber: '000123' }, 'entry.trace.transfer_fields'],
    ['a cheque with a destination', { method: 'check' as const, checkNumber: '000123' }, 'entry.trace.check_fields'],
    ['a cheque with no number', { method: 'check' as const, toAccount: undefined, toBank: undefined }, 'entry.trace.check_fields'],
    ['no beneficiary', { beneficiary: '  ' }, 'entry.trace.beneficiary_required'],
    ['an RFC without the shape of one', { beneficiaryRfc: 'ESI0101' }, 'entry.trace.rfc_invalid'],
    ['a beneficiary past the 300 characters of Benef', { beneficiary: 'x'.repeat(301) }, 'payment.trace.too_long'],
    ['an account past the 50 characters of CtaDest', { toAccount: '1'.repeat(51) }, 'payment.trace.too_long'],
  ])('%s is refused', (_name, over, key) => {
    expect(keyOf(() => normalizeEntryTrace(transfer(over)))).toBe(key);
  });

  it('a cheque number past the 20 characters of Cheque/@Num is refused', () => {
    const numbered = (checkNumber: string) => normalizeEntryTrace({
      bankAccountId: 'ba-1', method: 'check', checkNumber, beneficiary: 'Equipos Sinteticos SA de CV', beneficiaryRfc: 'ESI010101AB1',
    });
    expect(keyOf(() => numbered('1'.repeat(21)))).toBe('payment.trace.too_long');
    // Characters, as the schema counts them: this digit is two UTF-16 units.
    expect(numbered(`${'1'.repeat(19)}\u{1D7DA}`).checkNumber).toHaveLength(21);
  });

  it('the capture rules of a payment apply: an off-list code, and a national with a foreign bank', () => {
    expect(keyOf(() => normalizeEntryTrace(transfer({ toBank: '003' })))).toBe('error.VALIDATION_ERROR.payment.destination_bank_off_list');
    expect(keyOf(() => normalizeEntryTrace(transfer({ toBank: '999', toForeignBank: 'Bank of Nowhere' })))).toBe('error.VALIDATION_ERROR.payment.destination_bank_both');
  });
});

describe('normalizeEntryTrace, the other movements (MNE-001-1285)', () => {
  const party = { beneficiary: 'Cliente Sintetico SA de CV', beneficiaryRfc: 'CSI010101AB2' };
  const base = { bankAccountId: 'ba-1', method: 'transfer' as const };

  it('the payer of a transfer needs their bank, and their account only when it is known', () => {
    expect(normalizeEntryTrace({ ...base, payerBank: '072', ...party })).toMatchObject({ payerBank: '072', payerAccount: null });
    expect(normalizeEntryTrace({ ...base, payerForeignBank: 'Synthetic Bank NA', payerAccount: '99', ...party }))
      .toMatchObject({ payerForeignBank: 'Synthetic Bank NA', payerAccount: '99' });
  });

  it('between own accounts the other party may be left out: the entity is read when it is recorded', () => {
    expect(normalizeEntryTrace({ ...base, toOwnAccountId: 'ba-2' })).toMatchObject({ toOwnAccountId: 'ba-2', beneficiary: null, beneficiaryRfc: null });
  });

  it('a currency goes upper-cased, and its amounts without the zeros they add', () => {
    expect(normalizeEntryTrace(transfer({ currency: 'usd', exchangeRate: '18.50', foreignAmount: '500.00' })))
      .toMatchObject({ currency: 'USD', exchangeRate: '18.5', foreignAmount: '500' });
  });

  it.each<[string, EntryTraceInput, string]>([
    ['a payer and a destination', transfer({ payerBank: '072' }), 'entry.trace.transfer_fields'],
    ['a payer with an account and no bank', { ...base, payerAccount: '99', ...party }, 'entry.trace.transfer_fields'],
    ['our other account and a third party', transfer({ toOwnAccountId: 'ba-2' }), 'entry.trace.transfer_fields'],
    ['a cheque received with no account', { ...base, method: 'check', checkNumber: '1', payerBank: '072', ...party }, 'entry.trace.check_fields'],
    ['a payer bank off c_Banco', { ...base, payerBank: '003', ...party }, 'error.VALIDATION_ERROR.payment.payer_bank_off_list'],
    ['another means with no code', { ...base, method: 'other', ...party }, 'entry.trace.other_fields'],
    ['another means with an account', { ...base, method: 'other', satMethod: '99', toAccount: '1', ...party }, 'entry.trace.other_fields'],
    ['a code with a transfer', transfer({ satMethod: '99' }), 'entry.trace.other_fields'],
    ['the code of a check', { ...base, method: 'other', satMethod: '02', ...party }, 'entry.trace.sat_method'],
    ['a code off c_MetPagos', { ...base, method: 'other', satMethod: '28', ...party }, 'entry.trace.sat_method'],
    ['another means with no other party', { ...base, method: 'other', satMethod: '99' }, 'entry.trace.beneficiary_required'],
    ['between own accounts, a malformed RFC', { ...base, toOwnAccountId: 'ba-2', beneficiaryRfc: 'ESI0101' }, 'entry.trace.rfc_invalid'],
    ['a currency with no rate', transfer({ currency: 'USD', foreignAmount: '500' }), 'entry.trace.currency_fields'],
    ['pesos with a rate', transfer({ currency: 'MXN', exchangeRate: '1', foreignAmount: '500' }), 'entry.trace.currency_fields'],
    ['a currency off c_Moneda', transfer({ currency: 'ZZZ', exchangeRate: '1', foreignAmount: '500' }), 'entry.trace.currency_off_list'],
    ['a rate of zero', transfer({ currency: 'USD', exchangeRate: '0', foreignAmount: '500' }), 'entry.trace.not_a_number'],
    ['an amount past the cent', transfer({ currency: 'USD', exchangeRate: '18.5', foreignAmount: '500.001' }), 'entry.trace.not_a_number'],
    ['an amount in words', transfer({ currency: 'USD', exchangeRate: '18.5', foreignAmount: '1e3' }), 'entry.trace.not_a_number'],
  ])('%s is refused', (_name, input, key) => {
    expect(keyOf(() => normalizeEntryTrace(input))).toBe(key);
  });
});
