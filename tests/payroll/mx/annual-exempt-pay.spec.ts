import { afterEach, describe, expect, it } from 'vitest';
import { exemptPayLines, parseExemptPayYear } from '../../../src/cli/annual-exempt-pay-command.js';
import { riskOf } from '../../../src/cli/kernel/risk.js';
import { resetLanguage } from '../../../src/i18n/index.js';
import { benefitQuotient, exemptPayFactor, treatmentOf } from '../../../src/services/payroll/mx/annual-exempt-pay.js';
import { expectSpanishHelp, node } from '../../cli/helpers/help-by-key.js';

// MNE-001-944 (#1422) · the arithmetic of RMF rule 3.3.1.29 and LISR art. 28
// fr. XXX, with the example of the SAT's 2019 minute (150 of 650, 159 of 689).

afterEach(() => resetLanguage());

describe('benefitQuotient', () => {
  it('the example of the SAT gives 0.2307 in both years', () => {
    expect([benefitQuotient(150, 650), benefitQuotient(159, 689)]).toEqual(['0.2307', '0.2307']);
  });

  it('is cut at the fourth decimal, never rounded, and is null when nothing was paid', () => {
    expect(benefitQuotient('19999.99', 100000)).toBe('0.1999');
    expect(benefitQuotient(0, 100)).toBe('0.0000');
    expect(benefitQuotient(0, 0)).toBeNull();
  });
});

describe('exemptPayFactor', () => {
  it.each([
    ['0.2307', '0.2307', '0.47'],
    ['0.2308', '0.2307', '0.47'],
    ['0.2306', '0.2307', '0.53'],
    ['0.0000', '0.0000', '0.47'],
    ['0.2307', null, '0.53'],
    [null, '0.2307', '0.53'],
    [null, null, '0.53'],
  ])('%s against %s gives %s', (quotient, previous, factor) => {
    expect(exemptPayFactor(quotient, previous)).toBe(factor);
  });
});

describe('treatmentOf', () => {
  it.each([
    ['001', 'pay'], ['019', 'pay'], ['028', 'pay'], ['002', 'benefit'], ['020', 'benefit'], ['014', 'benefit'], ['003', 'profit_sharing'],
    ['046', 'assimilated'], ['050', 'travel_expenses'], [null, 'no_key'], ['constructor', 'benefit'],
  ])('%s is %s', (key, treatment) => {
    expect(treatmentOf(key)).toBe(treatment);
  });
});

describe('mnemosine annual exempt-pay calculate', () => {
  it('is a read the agent may call, with its help in Spanish', () => {
    expect(riskOf(node('annual exempt-pay calculate'))).toMatchObject({ risk: 'lectura', agentAllowed: true });
    expectSpanishHelp('annual exempt-pay calculate', 'help.annual.exempt_pay.calculate.description');
  });

  it.each([undefined, '26', '2013', '2201', '2026.5'])('refuses --year %s', (year) => {
    expect(() => parseExemptPayYear(year)).toThrow(/^--year ".*" is not valid/);
  });

  it('a quotient that is not known is printed empty, not as zero', () => {
    const lines = exemptPayLines({
      year: 2026, has_pay: false, lines: [], opening: null, exempt: '0.00', counted: '0.00', quotient: null, previous_quotient: null,
      factor: '0.53', non_deductible: '0.00', findings: [],
    });
    expect(lines.map((l) => [l.line, l.value])).toEqual([
      ['total', null], ['benefit_quotient', null], ['previous_benefit_quotient', null], ['factor', '0.53'], ['non_deductible', '0.00'], ['findings', null],
    ]);
  });
});
