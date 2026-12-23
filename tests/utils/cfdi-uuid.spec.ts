import { describe, it, expect } from 'vitest';
import { canonicalCfdiUuid, isCfdiUuid } from '../../src/utils/cfdi-uuid.js';

// The UUID of a CFDI has one official form (Anexo 20, the pattern of
// cfdv40.xsd: 8-4-4-4-12 hexadecimal digits) and either letter case names the
// same document. The program keeps one spelling of it: upper case, as the SAT
// prints it and as the Anexo 24 files already carry it.

const UPPER = 'A1B2C3D4-E5F6-4A7B-8C9D-E0F1A2B3C4D5';

describe('isCfdiUuid: the official form, in either letter case', () => {
  it.each([UPPER, UPPER.toLowerCase(), 'a1B2c3D4-e5F6-4a7B-8c9D-e0F1a2B3c4D5'])('%s', (uuid) => {
    expect(isCfdiUuid(uuid)).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['a space around it', ` ${UPPER}`],
    ['a line break after it', `${UPPER}\n`],
    ['no hyphens', UPPER.replace(/-/g, '')],
    ['braces', `{${UPPER}}`],
    ['a letter that is not hexadecimal', UPPER.replace('A1', 'G1')],
    ['a digit short', UPPER.slice(0, -1)],
    ['a full-width digit', UPPER.replace('1', '\uFF11')],
  ])('not with %s', (_what, text) => {
    expect(isCfdiUuid(text)).toBe(false);
  });
});

describe('canonicalCfdiUuid: one spelling of one document', () => {
  it.each([UPPER, UPPER.toLowerCase(), `  ${UPPER.toLowerCase()} `])('%j reads %s', (text) => {
    expect(canonicalCfdiUuid(text)).toBe(UPPER);
  });

  it('a text that is not a UUID keeps its letters: only the spaces around it go', () => {
    expect(canonicalCfdiUuid(' Folio de prueba ')).toBe('Folio de prueba');
  });
});
