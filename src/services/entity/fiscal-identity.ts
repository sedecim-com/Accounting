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
//   is computed is in no official text reached on 2026-12-18, so it is NOT
//   computed here: only that it is a digit.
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
 * What is wrong with a registration already normalized (upper case, no
 * spaces or hyphens): `shape` when it is not 11 letters and digits,
 * `check_digit` when its eleventh is not a digit, null when neither.
 */
export function imssRegistrationProblem(registration: string): 'shape' | 'check_digit' | null {
  if (!/^[A-Z0-9]{11}$/.test(registration)) return 'shape';
  if (!/\d$/.test(registration)) return 'check_digit';
  return null;
}
