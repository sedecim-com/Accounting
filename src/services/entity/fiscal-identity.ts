import { ValidationError } from '../../utils/errors.js';
import { isRealCalendarDate } from '../../utils/calendar-date.js';
import { RFC_GENERICO_EXTRANJERO, RFC_GENERICO_NACIONAL } from '../sat/diot/rfc.js';

// ============================================================
// THE ENTITY'S REGIME AGAINST ITS RFC, AND ITS EMPLOYER REGISTRATION
// (#1340, MNE-001-1041)
//
// The payroll CFDI states the entity's RegimenFiscal and RegistroPatronal
// (MNE-001-278), and until now nothing checked either beyond its catalog or
// its width. Both rules, with their sources quoted, are in the corpus:
// `src/ai/docs/mexico-cfdi.md`, «The issuer's regime and the type of its
// RFC; the IMSS employer registration». Never widen them from memory.
//
//   REGIME. The SAT's c_RegimenFiscal sheet (catCFDI_V_4_20261204.xls) says,
//   code by code, whether it applies to a natural person, a legal person or
//   both, and the Anexo 20 guide makes an issuer's RFC 13 characters for a
//   natural person and 12 for a legal one. A PAC refuses the mismatch
//   (CFDI40141).
//
//   REGISTRATION. The IMSS batch-file structure gives the registration ten
//   letters or digits and an eleventh, numeric, check digit. How that digit
//   is computed is in no published text; it is the rule of IMSS's own SUA
//   validator, read on 2026-12-21 from the installers on www.imss.gob.mx and
//   quoted in `src/ai/docs/payroll.md` (MNE-001-1041). SUA's other check,
//   positions 9 and 10 in a list of modalities, is NOT applied: the owner
//   asked for the digit only.
// ============================================================

export type PersonType = 'fisica' | 'moral';

/**
 * CONTRACT: the c_RegimenFiscal sheet's two columns of person type, as read.
 * Its keys are also the codes in force: 609, 628, 629 and 630 are enumerated
 * by catCFDI.xsd but absent from the sheet, and capture refuses them by the
 * owner's decision of 21 Dec 2026 (#1340). Stored rows are not rewritten.
 */
export const REGIME_PERSON_TYPES: Readonly<Record<string, Readonly<Record<PersonType, boolean>>>> = {
  '601': { fisica: false, moral: true },
  '603': { fisica: false, moral: true },
  '605': { fisica: true, moral: false },
  '606': { fisica: true, moral: false },
  '607': { fisica: true, moral: false },
  '608': { fisica: true, moral: false },
  '610': { fisica: true, moral: true },
  '611': { fisica: true, moral: false },
  '612': { fisica: true, moral: false },
  '614': { fisica: true, moral: false },
  '615': { fisica: true, moral: false },
  '616': { fisica: true, moral: false },
  '620': { fisica: false, moral: true },
  '621': { fisica: true, moral: false },
  '622': { fisica: false, moral: true },
  '623': { fisica: false, moral: true },
  '624': { fisica: false, moral: true },
  '625': { fisica: true, moral: false },
  '626': { fisica: true, moral: true },
};

const RFC_SHAPE = /^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/;

/**
 * 12 characters: a legal person; 13: a natural one (the Anexo 20 guide on
 * the issuer's Rfc). Null when the value is no RFC (an EIN, nothing) or a generic one, which is no
 * taxpayer's own and says nothing of a person.
 */
export function rfcPersonType(taxId: string | null | undefined): PersonType | null {
  const rfc = (taxId ?? '').trim().toUpperCase();
  if (!RFC_SHAPE.test(rfc) || rfc === RFC_GENERICO_NACIONAL || rfc === RFC_GENERICO_EXTRANJERO) return null;
  return rfc.length === 12 ? 'moral' : 'fisica';
}

/**
 * The day a company was incorporated, as typed (MNE-001-348). Refused by key:
 * what is not a day of the calendar, and any day for a Mexican natural person,
 * who is not incorporated (LGSM art. 8o.-A and CFF art. 11 speak of companies).
 * The RFC only says which person it is: the day is never read off its digits.
 */
export function parseIncorporationDate(value: string, taxId: string | null | undefined): string {
  const day = value.trim();
  if (rfcPersonType(taxId) === 'fisica') {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.entity.incorporation_date_natural_person', params: { taxId: String(taxId).trim().toUpperCase() } },
      'incorporated_on'
    );
  }
  if (!isRealCalendarDate(day)) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.entity.incorporation_date_unreadable', params: { value } },
      'incorporated_on'
    );
  }
  return day;
}

/** True when the sheet in force lists the code. */
export function regimeInForce(regime: string): boolean {
  return REGIME_PERSON_TYPES[regime] !== undefined;
}

/** The person the regime does not apply to, or null when it fits or cannot be judged. */
export function regimePersonMismatch(regime: string, taxId: string | null | undefined): PersonType | null {
  const person = rfcPersonType(taxId);
  const applies = REGIME_PERSON_TYPES[regime];
  if (person === null || applies === undefined) return null;
  return applies[person] ? null : person;
}

/** The regimes the catalog gives to a person, for the refusal to name. */
export function regimesFor(person: PersonType): string[] {
  return Object.keys(REGIME_PERSON_TYPES).filter((code) => REGIME_PERSON_TYPES[code][person]);
}

/**
 * The check digit of a normalized registration, from its first ten
 * characters (a letter or a digit, then nine digits), as SUA computes it:
 * a first letter becomes its two-digit value (A=10 … Z=35), a first digit
 * stays; positions 2 to 10 follow; Luhn from the right, the rightmost digit
 * doubled, a product over 9 less 9; the digit is (10 − sum mod 10) mod 10.
 * NaN when the first ten are not of that shape.
 */
export function imssRegistrationCheckDigit(registration: string): number {
  if (!/^[A-Z0-9]\d{9}/.test(registration)) return Number.NaN;
  const first = registration[0];
  const digits = (/[A-Z]/.test(first) ? String(first.charCodeAt(0) - 55) : first) + registration.slice(1, 10);
  let sum = 0;
  for (let i = digits.length - 1, double = true; i >= 0; i--, double = !double) {
    const product = Number(digits[i]) * (double ? 2 : 1);
    sum += product > 9 ? product - 9 : product;
  }
  return (10 - (sum % 10)) % 10;
}

/**
 * What is wrong with a registration already normalized (upper case, no
 * spaces or hyphens): `shape` when it is not a letter or digit and nine
 * digits plus an eleventh character, `check_digit` when that eleventh is not
 * the check digit, null when neither.
 */
export function imssRegistrationProblem(registration: string): 'shape' | 'check_digit' | null {
  if (!/^[A-Z0-9]\d{9}[A-Z0-9]$/.test(registration)) return 'shape';
  if (registration[10] !== String(imssRegistrationCheckDigit(registration))) return 'check_digit';
  return null;
}
