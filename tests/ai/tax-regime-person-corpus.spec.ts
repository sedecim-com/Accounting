import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REGIME_PERSON_TYPES, imssRegistrationCheckDigit } from '../../src/services/entity/fiscal-identity.js';
import { SAT_CATALOGS } from '../../src/services/xml-ingestion/sat-catalogs.js';

// MNE-001-1041 (#1340) · Which c_RegimenFiscal code applies to a persona física
// or moral, and what the IMSS says of the registration's check digit, enter the
// corpus from the official texts; the table entity edit judges with is the
// corpus's, code by code, so neither can change without the other.

const docs = path.resolve(__dirname, '../../src/ai/docs');

function section(): string {
  const manual = fs.readFileSync(path.join(docs, 'mexico-cfdi.md'), 'utf8');
  const start = manual.indexOf("## The issuer's regime and the type of its RFC; the IMSS employer registration (MNE-001-1041, #1340)");
  expect(start, 'mexico-cfdi.md has the section').toBeGreaterThanOrEqual(0);
  const next = manual.indexOf('\n## ', start + 3);
  return manual.slice(start, next === -1 ? undefined : next);
}

describe('c_RegimenFiscal by type of person, in the corpus (MNE-001-1041)', () => {
  it('names the SAT and IMSS documents, their hashes and the day they were read', () => {
    const s = section();
    expect(s).toMatch(/read on 2026-12-18/);
    expect(s).toContain('catCFDI_V_4_20261204.xls');
    expect(s).toContain('f3a5a8c2758890414ab71720957f433f5619c3029b3ba6907535916bda02bf76');
    expect(s).toContain('MatrizDeErrores_CFDI_v40_20260325.xls');
    expect(s).toContain('bdc350035c7ed720af5be15509e01d0bda7c12cec4ad9797b0c34f889c1140a7');
    expect(s).toContain('www.imss.gob.mx/sites/all/statics/sua/dispmag/EstructuraMovimientosAfiliatorios.pdf');
    expect(s).toContain('ded4f19ece047daeaa0ba43f1561cded73b5f1412eabeb4ac452bf1995818131');
  });

  it('quotes the length rule and the PAC error', () => {
    const s = section();
    expect(s).toContain('este campo debe contener una longitud de 13 posiciones, si se trata de personas morales debe contener una longitud de 12 posiciones');
    expect(s).toContain('CFDI40141');
  });

  it('the table entity edit judges with is the catalog the corpus quotes, code by code', () => {
    const quoted = new Map<string, { fisica: boolean; moral: boolean }>();
    for (const m of section().matchAll(/\b(6\d\d) [^;.]*? (Sí|No)\/(Sí|No)[;.]/g)) {
      quoted.set(m[1], { fisica: m[2] === 'Sí', moral: m[3] === 'Sí' });
    }
    expect(quoted.size).toBe(19);
    expect(Object.fromEntries(quoted)).toEqual(REGIME_PERSON_TYPES);
  });

  it('every typed code is one the catalog carries, and the four the sheet omits are named with the owner decision', () => {
    const accepted = Object.keys(SAT_CATALOGS.REGIMEN_FISCAL);
    for (const code of Object.keys(REGIME_PERSON_TYPES)) expect(accepted).toContain(code);
    const untyped = accepted.filter((c) => !(c in REGIME_PERSON_TYPES));
    expect(untyped).toEqual(['609', '628', '629', '630']);
    expect(section()).toContain('also enumerates 609, 628, 629 and 630');
    expect(section()).toContain('The owner decided on 21 Dec 2026 (#1340) that capture follows the sheet in force');
  });

  it('says the check digit is a digit, that no official text says how it is computed, and where the rule was read', () => {
    const s = section();
    expect(s).toContain('«DÍGITO VERIFICADOR DEL R. P.», type N, position 11');
    expect(s).toMatch(/NOT FOUND in any official text reached on 2026-12-18[^\n]*HOW the check digit is computed/);
    expect(s).toContain("`payroll.md`, «THE EMPLOYER REGISTRATION'S CHECK DIGIT»");
  });
});

describe("the IMSS registration's check digit, in the corpus (MNE-001-1041)", () => {
  function bullet(): string {
    const manual = fs.readFileSync(path.join(docs, 'payroll.md'), 'utf8');
    const line = manual.split('\n').find((l) => l.startsWith("- THE EMPLOYER REGISTRATION'S CHECK DIGIT (#1340, MNE-001-1041)."));
    expect(line, 'payroll.md has the bullet').toBeDefined();
    return line!;
  }

  it('names the SUA installers on www.imss.gob.mx, their hashes, the routines and the day they were read', () => {
    const b = bullet();
    expect(b).toContain('read on 2026-12-21');
    expect(b).toContain('https://www.imss.gob.mx/sites/all/statics/pdf/sua/VersionSUA371.exe');
    expect(b).toContain('ed4f9fb7dab0226e22ac35e5ca98dcc30e3fdfe4185ed2ad0332d710d331ebeb');
    expect(b).toContain('https://www.imss.gob.mx/sites/all/statics/pdf/sua/InstaladorSUA353.exe');
    expect(b).toContain('0e14d0082aee17e6d3e9822213fec8dd49790627683a2b07839ca644e8a8d575');
    expect(b).toContain('`BasRutinas.Proc_47_0`');
    expect(b).toContain('`BasRutinas.Proc_48_0`');
    expect(b).toContain('«El dígito verificador del Registro Patronal no coincide»');
  });

  it('every worked example the manual gives computes to the digit it states, with the code entity edit judges with', () => {
    const worked = [...bullet().matchAll(/\b([A-Z0-9]\d{10}) → [\d ]+ → (?:[\d+]+ = )?\d+ → (\d)\b/g)];
    expect(worked.map((m) => m[1])).toEqual(['Y5412345109', '12345678903']);
    for (const [, registration, digit] of worked) {
      expect(imssRegistrationCheckDigit(registration)).toBe(Number(digit));
      expect(registration[10]).toBe(digit);
    }
  });

  it("says the SAT guide's example does not check, and the digit it would have", () => {
    const b = bullet();
    expect(b).toContain('B5510768108, does NOT check: its sum is 30, so its digit would be 0 (B5510768100)');
    expect(imssRegistrationCheckDigit('B5510768108')).toBe(0);
  });
});
