import { describe, expect, it } from 'vitest';
import { ValidationError } from '../../../src/utils/errors.js';
import { wagesRecognitionOf } from '../../../src/services/payroll/common/gl-posting-service.js';
import { getPolicySpec } from '../../../src/services/policy/pending-catalog.js';
import { MX_BUCKET_MAP, US_BUCKET_MAP } from '../../../src/services/payroll/common/payroll-account-mapping-seed.js';

// MNE-001-941 (#1330): the reader of payroll_wages_recognition, its panel key and its buckets.
describe('payroll_wages_recognition', () => {
  it('is in the panel, universal, with accrue_at_period_end as its default and NIF D-3 as its reason', () => {
    const spec = getPolicySpec('payroll_wages_recognition');
    expect(spec?.defaultValue).toBe('accrue_at_period_end');
    expect(spec?.options.map((o) => o.value)).toEqual(['accrue_at_period_end', 'on_payment_date']);
    expect(spec?.jurisdictions).toBeUndefined();
    expect(spec?.defaultRationale).toContain('NIF D-3');
  });

  it('reads both answers', () => {
    expect(wagesRecognitionOf('accrue_at_period_end')).toBe('accrue_at_period_end');
    expect(wagesRecognitionOf('on_payment_date')).toBe('on_payment_date');
  });

  it('refuses an answer it does not know by key, instead of applying the default as the firm\'s', () => {
    let err: unknown;
    try {
      wagesRecognitionOf('at_payment');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ValidationError);
    expect(err).toMatchObject({
      statusCode: 422,
      field: 'payroll_wages_recognition',
      messageKey: { key: 'error.VALIDATION_ERROR.payroll.policy.payroll_wages_recognition' },
    });
    expect((err as ValidationError).message).toBe(
      'The policy payroll_wages_recognition is set to "at_payment" and this engine only understands ' +
        'accrue_at_period_end, on_payment_date. None is chosen for you: that answer decides on which date a pay ' +
        "run's wages are expensed and whether its net is owed in wages payable. Correct it with " +
        '`mnemosine pending define payroll_wages_recognition <accrue_at_period_end|on_payment_date>`.'
    );
    expect((err as ValidationError).localized('es')).toContain('La política payroll_wages_recognition vale "at_payment"');
  });

  it('the seed maps wages payable in both countries, and the ISN buckets in Mexico', () => {
    expect(MX_BUCKET_MAP).toMatchObject({ wages_payable: '2160', isn_expense: '6119', isn_payable: '2137' });
    expect(US_BUCKET_MAP.wages_payable).toBe('2160');
    expect(US_BUCKET_MAP).not.toHaveProperty('isn_expense');
  });
});
