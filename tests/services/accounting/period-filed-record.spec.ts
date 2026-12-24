import { describe, it, expect } from 'vitest';
import { complementaryMayBeDue, type FiledReturnOfPeriod } from '../../../src/services/accounting/period-filed-record.js';

// MNE-001-748 (#1405) · an obligation left without effect (RMF 2.8.3.3 fr. II) is not filed, so a correction of the
// books owes no complementary return for it. All data is synthetic.
const row = (return_type: string, change: Partial<FiledReturnOfPeriod> = {}): FiledReturnOfPeriod => ({
  obligation: 'iva_monthly', period: '2026-07', state: null, return_type, filed_on: '2026-08-14', acknowledgement: 'OP-SYN', ...change,
});
const due = (...filed_returns: FiledReturnOfPeriod[]) => complementaryMayBeDue({ filed_returns, anexo24_files: [], closing_packs: [] });

describe('complementaryMayBeDue', () => {
  it('reads the last return of each obligation: one left without effect is not filed until it is filed again', () => {
    expect(due()).toBe(false);
    expect(due(row('original'))).toBe(true);
    expect(due(row('original'), row('no_effect'))).toBe(false);
    expect(due(row('original'), row('no_effect'), row('amended'))).toBe(true);
    expect(due(row('original', { obligation: 'diot' }), row('original'), row('no_effect'))).toBe(true);
    expect(due(row('original', { obligation: 'state_payroll_tax', state: 'JAL' }), row('original'), row('no_effect'))).toBe(true);
  });
});
