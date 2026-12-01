import { describe, it, expect } from 'vitest';
import {
  JURISDICTIONS,
  fiscalYearStartMonth,
  type JurisdictionCode,
} from '../../../src/services/jurisdiction/jurisdiction.js';
import { AccountingError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-330 (J0.6, #123). Who decides the first month of the fiscal year.
//
// Mexico: the law. CFF art. 11 makes the fiscal year the calendar year, so a
// Mexican entity starts in January and any other month is refused, not
// ignored. The United States: the taxpayer. IRC §441 lets a fiscal year end on
// the last day of any month, so a US entity may start in July. Both packages
// keep the year-end adjustment period 13: the Anexo 24 closing balance reads
// it as month 13, and the year-end close sweeps the result there.
// ============================================================

/** The refusal `fn` throws, or a failure when it throws none. */
function refusal(fn: () => unknown): AccountingError {
  try {
    fn();
  } catch (e) {
    return e as AccountingError;
  }
  throw new Error('expected a refusal');
}

describe('the fiscal year rule of each package', () => {
  it('Mexico fixes January by CFF art. 11; the United States leaves it to the entity', () => {
    expect(JURISDICTIONS.MX.fiscalYear.fixedStart).toEqual({ month: 1, law: 'CFF art. 11' });
    expect(JURISDICTIONS.US.fiscalYear.fixedStart).toBeNull();
  });

  it('both keep the year-end adjustment period 13', () => {
    const codes: JurisdictionCode[] = ['MX', 'US'];
    for (const code of codes) expect(JURISDICTIONS[code].fiscalYear.adjustmentPeriod).toBe(true);
  });

  it('is frozen with the package', () => {
    expect(Object.isFrozen(JURISDICTIONS.MX.fiscalYear)).toBe(true);
    expect(Object.isFrozen(JURISDICTIONS.US.fiscalYear)).toBe(true);
  });
});

describe('fiscalYearStartMonth', () => {
  it('without a month, January for both', () => {
    expect(fiscalYearStartMonth('MX')).toBe(1);
    expect(fiscalYearStartMonth('MX', null)).toBe(1);
    expect(fiscalYearStartMonth('US')).toBe(1);
    expect(fiscalYearStartMonth('US', null)).toBe(1);
  });

  it('a US entity takes any month, July included', () => {
    expect(fiscalYearStartMonth('US', 7)).toBe(7);
    expect(fiscalYearStartMonth('US', 12)).toBe(12);
    expect(fiscalYearStartMonth('US', 1)).toBe(1);
  });

  it('a Mexican entity takes January', () => {
    expect(fiscalYearStartMonth('MX', 1)).toBe(1);
  });

  it('a Mexican entity starting in July is refused by key, naming the law, en then es', () => {
    const err = refusal(() => fiscalYearStartMonth('MX', 7));
    expect(err).toBeInstanceOf(AccountingError);
    expect(err.code).toBe('FISCAL_YEAR_START_FIXED_BY_LAW');
    expect(err.statusCode).toBe(422);
    expect(err.messageKey).toEqual({
      key: 'error.FISCAL_YEAR_START_FIXED_BY_LAW',
      params: { jurisdiction: 'MX', month: 7, fixed: 1, law: 'CFF art. 11' },
    });
    expect(err.localized('en')).toBe(
      'The fiscal year of an entity of MX starts in month 1, fixed by law (CFF art. 11); it cannot start in month 7.'
    );
    expect(err.localized('es')).toBe(
      'El ejercicio de una entidad de MX empieza en el mes 1, fijado por ley (CFF art. 11); no puede empezar en el mes 7.'
    );
  });

  it.each([0, 13, 6.5, Number.NaN])('month %s is not a month, for either jurisdiction, by key en then es', (month) => {
    for (const code of ['MX', 'US'] as const) {
      const err = refusal(() => fiscalYearStartMonth(code, month));
      expect(err.code).toBe('FISCAL_YEAR_START_INVALID');
      expect(err.messageKey).toEqual({ key: 'error.FISCAL_YEAR_START_INVALID', params: { month: String(month) } });
      expect(err.localized('en')).toBe(
        `The first month of a fiscal year is a whole number from 1 to 12; "${String(month)}" is not.`
      );
      expect(err.localized('es')).toBe(
        `El primer mes de un ejercicio es un número entero del 1 al 12; «${String(month)}» no lo es.`
      );
    }
  });
});
