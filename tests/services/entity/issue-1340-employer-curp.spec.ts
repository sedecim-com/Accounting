import { describe, it, expect } from 'vitest';
import { assertCurpFitsRfc, validateEntityTaxProfile } from '../../../src/services/entity/entity-service.js';
import { readEntityIdentifiers } from '../../../src/cli/entity-command.js';
import { ValidationError } from '../../../src/utils/errors.js';

// ============================================================
// #1340, MNE-001-1229 · THE CURP OF AN EMPLOYER THAT IS A NATURAL PERSON
//
// The payroll CFDI needs it (NOM6) and the entity had no place for it. It is
// read from a file, as an employee's; its shape is the one the SAT's type
// schema gives t_CURP; and only an entity with an RFC of 13 characters has
// one. No message repeats the value. Synthetic CURP; SAT test RFCs.
// ============================================================

const CURP = 'CACX760510MQTSHC01';
const NATURAL = 'CACX7605101P8';
const LEGAL = 'EKU9003173C9';

function refused(run: () => unknown): ValidationError {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(ValidationError);
    return e as ValidationError;
  }
  throw new Error('nothing was refused');
}

describe('#1340 · the CURP of the entity', () => {
  it('is taken in upper case, with its outer spaces dropped, for a natural person', () => {
    expect(validateEntityTaxProfile({ curp: ` ${CURP.toLowerCase()} ` }, NATURAL)).toEqual({ curp: CURP });
  });

  it.each(['CACX760510MQTSHC0', 'CACX761310MQTSHC01', 'CACX760510MZZSHC01', '', 'CACX760510MQTSHC01|'])(
    'is refused by key when it is not a CURP (%s), and the message does not repeat it',
    (bad) => {
      const err = refused(() => validateEntityTaxProfile({ curp: bad }, NATURAL));
      expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.entity.curp_invalid');
      if (bad !== '') expect(err.message + err.localized('es')).not.toContain(bad);
    }
  );

  it.each([LEGAL, '12-3456789', null, 'XAXX010101000'])('is refused by key for %s, which is not a natural person', (taxId) => {
    const err = refused(() => assertCurpFitsRfc(taxId));
    expect(err.messageKey?.key).toBe('error.VALIDATION_ERROR.entity.curp_not_natural_person');
    expect(err.localized('es')).toContain('persona física');
  });

  it('the file carries "curp" and nothing else', () => {
    expect(readEntityIdentifiers(JSON.stringify({ curp: CURP }))).toEqual({ curp: CURP });
    for (const raw of ['{', '[]', 'null', '{}', JSON.stringify({ curp: CURP, rfc: NATURAL }), JSON.stringify({ curp: 7 })]) {
      expect(() => readEntityIdentifiers(raw)).toThrow();
    }
  });
});
