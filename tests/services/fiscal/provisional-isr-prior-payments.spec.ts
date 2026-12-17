import { describe, it, expect } from 'vitest';
import { priorProvisionalFrom } from '../../../src/services/fiscal/provisional-isr-prior-payments.js';
import type { ProvisionalPaymentFiled } from '../../../src/services/fiscal/filed-returns.js';
import { textIn } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-912 · the provisional payments already made, from the returns of
// the year in force: the payment each one determined (LISR art. 14 fr. III),
// a month that records less paid named, and a person's figure with its
// reason winning. Read from Postgres in
// tests/integration/mne-001-912-isr-provisional-record.int.spec.ts.
// ============================================================

const filed = (period: string, ack: string, amountPayable: string, amountPaid: string): ProvisionalPaymentFiled => ({
  acknowledgementNumber: ack, period, filedOn: `${period}-17`, amountPayable, amountPaid,
});

/** January determined and paid 12,000.00; February 0.00 (withholdings covered it); March 3,500.00, unpaid. */
const YEAR = [
  filed('2026-01', 'OP-SYN-ISR0101', '12000.00', '12000.00'),
  filed('2026-02', 'OP-SYN-ISR0201', '0.00', '0.00'),
  filed('2026-03', 'OP-SYN-ISR0301', '3500.00', '0.00'),
];

describe('priorProvisionalFrom', () => {
  it('sums the payment each return determined, oldest first, and lists the returns that determined one', () => {
    const p = priorProvisionalFrom(YEAR, 2026, null);
    expect(p).toMatchObject({ origin: 'filed_returns', reason: null, value: '15500.0000', proposed: '15500.00' });
    expect(p.returns).toEqual([
      { acknowledgementNumber: 'OP-SYN-ISR0101', period: '2026-01', amount: '12000.00' },
      { acknowledgementNumber: 'OP-SYN-ISR0301', period: '2026-03', amount: '3500.00' },
    ]);
  });

  it('names a month that records less paid than its return determined, and still subtracts it', () => {
    const p = priorProvisionalFrom(YEAR, 2026, null);
    expect(p.findings.map((h) => [h.codigo, h.severidad])).toEqual([['ISR-WP-PRIOR-PROVISIONAL-UNPAID', 'aviso']]);
    expect(textIn(p.findings[0].mensaje, 'en')).toContain('OP-SYN-ISR0301 of 2026-03 determined 3500.00, and its month records 0.00 paid');
    expect(textIn(p.findings[0].mensaje, 'es')).toContain('OP-SYN-ISR0301 de 2026-03 determinó 3500.00');
  });

  it('nothing filed is zero, with no finding', () => {
    expect(priorProvisionalFrom([], 2026, null)).toEqual({
      origin: 'filed_returns', reason: null, value: '0.0000', proposed: '0.00', returns: [], findings: [],
    });
  });

  it('a person\'s figure wins with its reason, says what the record gave, and leaves the record\'s findings out', () => {
    const p = priorProvisionalFrom(YEAR, 2026, { value: '15000.4000', reason: 'filed before the system' });
    expect(p).toMatchObject({ origin: 'override', reason: 'filed before the system', value: '15000.4000', proposed: '15500.00' });
    expect(p.findings.map((h) => h.codigo)).toEqual(['ISR-WP-PRIOR-PROVISIONAL-OVERRIDE']);
    expect(textIn(p.findings[0].mensaje, 'en')).toBe(
      'The provisional payments already made in 2026 were captured by a person: 15000.40, with the reason «filed before the system». ' +
        'The returns recorded with `filing record --form isr` gave 15500.00 (OP-SYN-ISR0101, OP-SYN-ISR0301).');
    expect(textIn(priorProvisionalFrom([], 2026, { value: '0', reason: 'x' }).findings[0].mensaje, 'en')).toContain('gave 0.00 (—)');
  });
});
