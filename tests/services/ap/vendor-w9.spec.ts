import { describe, it, expect } from 'vitest';
import { checkW9 } from '../../../src/services/ap/vendor-w9.js';
import { ValidationError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-991 part 1 · #124 — the shape of a Form W-9, before anything is
// written. Every TIN here is synthetic: area 000 and the 999 prefix are
// obviously fake, and no real person's number is used.
//
// Source of the shapes: Instructions for Forms 1099-MISC and 1099-NEC
// (Rev. December 2026), «Recipient's TIN»: «SSNs, ITINs, and ATINs should be in
// the XXX-XX-XXXX format. EINs should be in the XX-XXXXXXX format.» Read on
// irs.gov on 2026-12-01.
// ============================================================

const TODAY = new Date('2026-12-01T12:00:00Z');
const base = { receivedOn: '2026-03-02', taxClassification: 'individual_sole_proprietor' };

function keyOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ValidationError);
    return (e as ValidationError).messageKey?.key;
  }
  return undefined;
}

describe('checkW9 · the TIN by its type', () => {
  it('writes an SSN given without hyphens as XXX-XX-XXXX and keeps its last four', () => {
    const w9 = checkW9({ ...base, tinType: 'ssn', tin: '000114321' }, TODAY);
    expect(w9).toMatchObject({ tinType: 'ssn', tin: '000-11-4321', last4: '4321', exemptPayeeCode: null });
  });

  it('takes an ITIN in the same shape as an SSN', () => {
    const w9 = checkW9({ ...base, tinType: 'ITIN', tin: ' 999-88-7777 ' }, TODAY);
    expect(w9).toMatchObject({ tinType: 'itin', tin: '999-88-7777', last4: '7777' });
  });

  it('writes an EIN as XX-XXXXXXX', () => {
    const w9 = checkW9({ ...base, tinType: 'ein', tin: '000000123', taxClassification: 'llc_p' }, TODAY);
    expect(w9).toMatchObject({ tinType: 'ein', tin: '00-0000123', last4: '0123', taxClassification: 'llc_p' });
  });

  it('refuses a TIN that is not nine digits, and never echoes it back', () => {
    for (const [tinType, tin] of [['ssn', '000-11-432'], ['ssn', '00-0114321'], ['itin', '999887777A'], ['ein', '000-11-4321']]) {
      let err: ValidationError | undefined;
      try {
        checkW9({ ...base, tinType, tin }, TODAY);
      } catch (e) {
        err = e as ValidationError;
      }
      expect(err?.messageKey).toEqual({ key: 'error.VALIDATION_ERROR.vendor.w9_tin_malformed', params: { type: tinType } });
      expect(JSON.stringify(err?.messageKey)).not.toContain(tin);
    }
  });

  it('refuses a TIN type the W-9 does not have', () => {
    expect(keyOf(() => checkW9({ ...base, tinType: 'rfc', tin: '000114321' }, TODAY)))
      .toBe('error.VALIDATION_ERROR.vendor.w9_tin_type_unknown');
  });
});

describe('checkW9 · line 3a, line 4 and the date', () => {
  it('refuses a classification that is not one of the line 3a boxes', () => {
    expect(keyOf(() => checkW9({ ...base, tinType: 'ssn', tin: '000114321', taxClassification: 'llc' }, TODAY)))
      .toBe('error.VALIDATION_ERROR.vendor.w9_classification_unknown');
  });

  it('takes an exempt payee code from 1 to 13 and refuses 0 and 14', () => {
    expect(checkW9({ ...base, tinType: 'ein', tin: '000000123', taxClassification: 'c_corporation', exemptPayeeCode: 5 }, TODAY)
      .exemptPayeeCode).toBe(5);
    for (const code of [0, 14, 2.5]) {
      expect(keyOf(() => checkW9({ ...base, tinType: 'ein', tin: '000000123', exemptPayeeCode: code }, TODAY)))
        .toBe('error.VALIDATION_ERROR.vendor.w9_exempt_payee_code');
    }
  });

  it('refuses an impossible date and a date after today', () => {
    for (const receivedOn of ['2026-02-30', '2026-12-02', 'March 2']) {
      expect(keyOf(() => checkW9({ ...base, tinType: 'ssn', tin: '000114321', receivedOn }, TODAY)))
        .toBe('error.VALIDATION_ERROR.vendor.w9_received_on');
    }
    expect(checkW9({ ...base, tinType: 'ssn', tin: '000114321', receivedOn: '2026-12-01' }, TODAY).receivedOn).toBe('2026-12-01');
  });
});
