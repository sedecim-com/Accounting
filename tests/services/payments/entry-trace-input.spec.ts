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

describe('normalizeEntryTrace (MNE-001-595)', () => {
  it('a transfer keeps its account, bank, beneficiary and RFC, trimmed, and the RFC upper-cased', () => {
    expect(normalizeEntryTrace(transfer({ toAccount: ` ${TO_ACCOUNT} `, beneficiary: ' Equipos Sinteticos SA de CV ', beneficiaryRfc: 'esi010101ab1' })))
      .toEqual({
        bankAccountId: 'ba-1', method: 'transfer', checkNumber: null, toAccount: TO_ACCOUNT, toBank: '014',
        toForeignBank: null, beneficiary: 'Equipos Sinteticos SA de CV', beneficiaryRfc: 'ESI010101AB1',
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
    expect(keyOf(() => normalizeEntryTrace({
      bankAccountId: 'ba-1', method: 'check', checkNumber: '1'.repeat(21), beneficiary: 'Equipos Sinteticos SA de CV', beneficiaryRfc: 'ESI010101AB1',
    }))).toBe('payment.trace.too_long');
  });

  it('the capture rules of a payment apply: an off-list code, and a national with a foreign bank', () => {
    expect(keyOf(() => normalizeEntryTrace(transfer({ toBank: '003' })))).toBe('error.VALIDATION_ERROR.payment.destination_bank_off_list');
    expect(keyOf(() => normalizeEntryTrace(transfer({ toBank: '999', toForeignBank: 'Bank of Nowhere' })))).toBe('error.VALIDATION_ERROR.payment.destination_bank_both');
  });
});
