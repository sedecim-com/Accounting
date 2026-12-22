import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockClient = { query: vi.fn() };
vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(async (fn: (c: unknown) => unknown) => fn(mockClient)),
}));

import {
  createEntity,
  updateEntityTaxProfile,
  validateEntityTaxProfile,
} from '../../../src/services/entity/entity-service.js';
import { findingsOf } from '../../../src/services/entity/fiscal-identity-census.js';
import { imssRegistrationCheckDigit, imssRegistrationProblem } from '../../../src/services/entity/fiscal-identity.js';
import { ValidationError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-1041 (#1340). The payroll CFDI states the entity's RegimenFiscal and
// RegistroPatronal; a PAC refuses a regime that does not apply to the issuer's
// type of person (CFDI40141), and the IMSS a registration whose check digit is
// wrong. The rules and their sources: src/ai/docs/mexico-cfdi.md and, for the
// digit's computation, src/ai/docs/payroll.md.
//
// SAT test RFCs: EKU9003173C9 (12, moral) and CACX7605101P8 (13, física).
// ============================================================

const MORAL = 'EKU9003173C9';
const FISICA = 'CACX7605101P8';
const TENANT = 'tttttttt-tttt-tttt-tttt-tttttttttttt';
const AUDIT = { userId: 'uuuuuuuu-uuuu-uuuu-uuuu-uuuuuuuuuuuu', tenantId: TENANT, reason: 'constancia' };

function refusal(fn: () => unknown): ValidationError | null {
  try {
    fn();
    return null;
  } catch (e) {
    return e as ValidationError;
  }
}

beforeEach(() => mockClient.query.mockReset());

describe('the regime against the type of RFC', () => {
  it('refuses a regime of a persona física on a 12-character RFC, by key, naming what applies, en and es', () => {
    const err = refusal(() => validateEntityTaxProfile({ taxRegime: '612' }, MORAL));
    expect(err).toBeInstanceOf(ValidationError);
    expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.entity.tax_regime_person_mismatch');
    expect(err?.message).toContain('The tax regime 612 does not apply to the RFC EKU9003173C9');
    expect(err?.message).toContain('12 characters is a persona moral');
    expect(err?.message).toContain('601, 603, 610, 620, 622, 623, 624, 626');
    expect(err?.localized('es')).toContain('El régimen fiscal 612 no corresponde al RFC EKU9003173C9');
    expect(err?.localized('es')).toContain('es de persona moral');
  });

  it('refuses a regime of a persona moral on a 13-character RFC', () => {
    const err = refusal(() => validateEntityTaxProfile({ taxRegime: '601' }, FISICA));
    expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.entity.tax_regime_person_mismatch');
    expect(err?.message).toContain('13 characters is a persona física');
    expect(err?.message).toContain('605, 606, 607, 608, 610, 611, 612, 614, 615, 616, 621, 625, 626');
  });

  it('takes a regime that applies to the RFC, and 610 and 626 on either', () => {
    expect(validateEntityTaxProfile({ taxRegime: '601' }, MORAL)).toEqual({ tax_regime: '601' });
    expect(validateEntityTaxProfile({ taxRegime: '612' }, FISICA)).toEqual({ tax_regime: '612' });
    for (const rfc of [MORAL, FISICA]) {
      expect(validateEntityTaxProfile({ taxRegime: '626' }, rfc)).toEqual({ tax_regime: '626' });
      expect(validateEntityTaxProfile({ taxRegime: '610' }, rfc)).toEqual({ tax_regime: '610' });
    }
  });

  it('does not judge what the catalog does not type: a generic RFC or no RFC', () => {
    expect(validateEntityTaxProfile({ taxRegime: '601' }, 'XAXX010101000')).toEqual({ tax_regime: '601' });
    expect(validateEntityTaxProfile({ taxRegime: '612' }, 'XEXX010101000')).toEqual({ tax_regime: '612' });
    expect(validateEntityTaxProfile({ taxRegime: '612' }, '12-3456789')).toEqual({ tax_regime: '612' });
    expect(validateEntityTaxProfile({ taxRegime: '612' })).toEqual({ tax_regime: '612' });
  });

  // Owner's decision of 21 Dec 2026 (#1340): capture follows the sheet in force.
  it.each([
    ['609', 'Consolidación'],
    ['628', 'Hidrocarburos'],
    ['629', 'De los Regímenes Fiscales Preferentes y de las Empresas Multinacionales'],
    ['630', 'Enajenación de acciones en bolsa de valores'],
  ])('refuses %s, which catCFDI.xsd enumerates but the sheet in force does not list, by key, en and es', (code, name) => {
    for (const rfc of [MORAL, FISICA, undefined]) {
      const err = refusal(() => validateEntityTaxProfile({ taxRegime: code }, rfc));
      expect(err).toBeInstanceOf(ValidationError);
      expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.entity.tax_regime_not_in_force');
      expect(err?.message).toContain(`The tax regime ${code} (${name}) is not in the c_RegimenFiscal sheet in force`);
      expect(err?.localized('es')).toContain(`El régimen fiscal ${code} (${name}) no está en la hoja vigente de c_RegimenFiscal`);
    }
  });

  it('entity edit refuses a code outside the sheet before opening a transaction, and entity create before any write', async () => {
    await expect(updateEntityTaxProfile('entity-1', TENANT, { taxRegime: '628' }, AUDIT)).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.entity.tax_regime_not_in_force' },
    });
    await expect(createEntity({ name: 'Acme SA', taxId: MORAL, country: 'MX', taxRegime: '630' })).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.entity.tax_regime_not_in_force' },
    });
    expect(mockClient.query).not.toHaveBeenCalled();
  });

  it('entity edit reads the stored RFC on the locked row and refuses before any UPDATE', async () => {
    mockClient.query.mockImplementation(async (sql: string) => {
      if (/FOR UPDATE/.test(sql)) return { rows: [{ tax_id: MORAL, tax_regime: null, tax_postal_code: '01000' }] };
      return { rows: [], rowCount: 1 };
    });
    await expect(updateEntityTaxProfile('entity-1', TENANT, { taxRegime: '612' }, AUDIT)).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.entity.tax_regime_person_mismatch' },
    });
    const sqls = (mockClient.query.mock.calls as Array<[string]>).map((c) => c[0]);
    expect(sqls.some((s) => /SELECT tax_id, tax_regime/.test(s))).toBe(true);
    expect(sqls.some((s) => /UPDATE legal_entities/.test(s))).toBe(false);
    expect(sqls.some((s) => /audit_log/.test(s))).toBe(false);
  });

  it('entity edit writes a fitting regime, and the RFC stays out of the audited old values', async () => {
    mockClient.query.mockImplementation(async (sql: string) => {
      if (/FOR UPDATE/.test(sql)) return { rows: [{ tax_id: MORAL, tax_regime: null, tax_postal_code: '01000' }] };
      return { rows: [], rowCount: 1 };
    });
    const p = await updateEntityTaxProfile('entity-1', TENANT, { taxRegime: '601' }, AUDIT);
    expect(p).toEqual({ tax_regime: '601', tax_regime_name: 'General de Ley Personas Morales', tax_postal_code: '01000' });
    const audit = (mockClient.query.mock.calls as Array<[string, unknown[]]>).find((c) => /INSERT INTO audit_log/.test(c[0]))!;
    expect(JSON.stringify(audit[1])).not.toContain(MORAL);
  });

  it('entity create refuses the mismatch before touching the database', async () => {
    await expect(
      createEntity({ name: 'Acme SA', taxId: MORAL, country: 'MX', taxRegime: '612' })
    ).rejects.toMatchObject({ messageKey: { key: 'error.VALIDATION_ERROR.entity.tax_regime_person_mismatch' } });
    expect(mockClient.query).not.toHaveBeenCalled();
  });
});

describe('the IMSS registration ends in its check digit', () => {
  // The rule is IMSS's own SUA validator's (src/ai/docs/payroll.md): the first
  // character, a letter as two digits (A=10 … Z=35) or a digit as itself, then
  // positions 2 to 10; Luhn from the right (×2, ×1, …, a product over 9 less 9);
  // the digit is (10 − sum mod 10) mod 10. Synthetic numbers, worked by hand:
  //   Y5412345109  S = 34 541234510  → 6+4+1+4+2+2+6+4+1+1+0 = 31 → 9
  //   A1234567895  S = 10 123456789  → 2+0+2+2+6+4+1+6+5+8+9 = 45 → 5
  //   12345678903  S = 1 234567890   → 1+4+3+8+5+3+7+7+9+0   = 47 → 3
  //   B5510768100  S = 11 551076810  → 2+1+1+5+2+0+5+6+7+1+0 = 30 → 0
  // The last is the SAT filling guide's example B5510768108 with the digit the
  // rule gives: the guide's own 8 does not check.
  it.each([
    ['Y5412345109', 9],
    ['A1234567895', 5],
    ['12345678903', 3],
    ['B5510768100', 0],
  ])('computes the digit of %s: %i', (registration, digit) => {
    expect(imssRegistrationCheckDigit(registration)).toBe(digit);
  });

  it('takes a registration whose 11th character is the digit, a letter or a digit first, and normalizes it', () => {
    for (const ok of ['Y5412345109', 'A1234567895', '12345678903', 'B5510768100']) {
      expect(validateEntityTaxProfile({ imssRegistration: ok })).toEqual({ imss_registro_patronal: ok });
    }
    expect(validateEntityTaxProfile({ imssRegistration: 'y54-12345-10-9' })).toEqual({ imss_registro_patronal: 'Y5412345109' });
  });

  it('refuses a digit that does not check, by key, en and es, without naming the digit it should be', () => {
    for (const bad of ['Y5412345108', 'B5510768108', '12345678904', 'a12-34567-89-0']) {
      const err = refusal(() => validateEntityTaxProfile({ imssRegistration: bad }));
      expect(err).toBeInstanceOf(ValidationError);
      expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.entity.imss_registration_check_digit');
      expect(err?.message).toContain(`"${bad}" does not end in its check digit`);
      expect(err?.message).toContain('does not match');
      expect(err?.localized('es')).toContain(`«${bad}» no termina en su dígito verificador`);
      expect(err?.localized('es')).toContain('no coincide');
    }
    // A typo is not "fixed" into another employer's number: the refusal never offers a digit.
    const err = refusal(() => validateEntityTaxProfile({ imssRegistration: 'B5510768108' }));
    expect(err?.message).not.toMatch(/B5510768100|should be \d|debe ser \d/);
  });

  it('exactly one of the ten digits checks after the same ten characters', () => {
    for (const body of ['Y541234510', 'B551076810', '1234567890', 'Z991000110']) {
      const taken = [...'0123456789'].filter((d) => imssRegistrationProblem(body + d) === null);
      expect(taken).toHaveLength(1);
    }
  });

  it('refuses an 11th character that is not a digit, by key, en and es', () => {
    for (const bad of ['Y541234510A', 'y54-12345-10-x']) {
      const err = refusal(() => validateEntityTaxProfile({ imssRegistration: bad }));
      expect(err).toBeInstanceOf(ValidationError);
      expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.entity.imss_registration_check_digit');
      expect(err?.message).toContain(`"${bad}" does not end in its check digit`);
      expect(err?.localized('es')).toContain(`«${bad}» no termina en su dígito verificador`);
    }
  });

  it('keeps the shape refusal for a registration that is not a letter or digit and ten digits', () => {
    for (const bad of ['Y54123451', 'ABCDEFGHIJ0', 'Y54123A5109', 'Ñ5412345109']) {
      const err = refusal(() => validateEntityTaxProfile({ imssRegistration: bad }));
      expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.entity.imss_registration_invalid');
      expect(err?.message).toContain('is not a letter or a digit followed by ten digits');
      expect(err?.localized('es')).toContain('no es una letra o un dígito seguidos de diez dígitos');
    }
  });
});

describe('the census names what entity edit would refuse', () => {
  it('a stored mismatch, and a stored registration that is malformed, ends in a letter or in a digit that does not check', () => {
    expect(findingsOf({ tax_id: MORAL, tax_regime: '612', imss_registro_patronal: 'Y541234510A' })).toEqual([
      { code: 'regime_person_mismatch', regime: '612', person: 'moral' },
      { code: 'imss_registration_check_digit', registration: 'Y541234510A' },
    ]);
    expect(findingsOf({ tax_id: FISICA, tax_regime: '601', imss_registro_patronal: 'B0000000000X' })).toEqual([
      { code: 'regime_person_mismatch', regime: '601', person: 'fisica' },
      { code: 'imss_registration_shape', registration: 'B0000000000X' },
    ]);
    expect(findingsOf({ tax_id: MORAL, tax_regime: '601', imss_registro_patronal: 'B5510768108' })).toEqual([
      { code: 'imss_registration_check_digit', registration: 'B5510768108' },
    ]);
  });

  it('a stored code the sheet in force does not list, whatever the RFC', () => {
    for (const code of ['609', '628', '629', '630']) {
      expect(findingsOf({ tax_id: MORAL, tax_regime: code, imss_registro_patronal: null })).toEqual([
        { code: 'regime_not_in_force', regime: code },
      ]);
    }
  });

  it('nothing for data the checks take, or for data not captured', () => {
    expect(findingsOf({ tax_id: MORAL, tax_regime: '601', imss_registro_patronal: 'Y5412345109' })).toEqual([]);
    expect(findingsOf({ tax_id: FISICA, tax_regime: null, imss_registro_patronal: null })).toEqual([]);
    expect(findingsOf({ tax_id: 'XAXX010101000', tax_regime: '601', imss_registro_patronal: null })).toEqual([]);
  });
});
