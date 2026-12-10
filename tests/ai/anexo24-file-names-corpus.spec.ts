import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// MNE-001-905 (#608) · The names of the Anexo 24 files and their ZIP enter the
// corpus with their source and the day they were read, before the code drops
// its «NO VERIFICADO» marks.

const docs = path.resolve(__dirname, '../../src/ai/docs');

function section(): string {
  const manual = fs.readFileSync(path.join(docs, 'mexico-cfdi.md'), 'utf8');
  const start = manual.indexOf('## Electronic accounting files: names and the ZIP (Anexo 24)');
  expect(start, 'mexico-cfdi.md has the section').toBeGreaterThanOrEqual(0);
  const next = manual.indexOf('\n## ', start + 3);
  return manual.slice(start, next === -1 ? undefined : next);
}

describe('the Anexo 24 file names in the corpus (MNE-001-905)', () => {
  it('names the two SAT sources, their hashes and the day they were read', () => {
    const s = section();
    expect(s).toContain('https://www.gob.mx/sat/acciones-y-programas/contabilidad_electronica_preguntas_buzon');
    expect(s).toContain('Anexo_24_RMF2026-13012026.pdf');
    expect(s).toContain('689d323d0a5fe517c69abf05c246b054445febb865b2da185cbb9079bcc166e2');
    expect(s).toMatch(/read on 2026-12-09/);
  });

  it('quotes question 5 with every key, and the ZIP per file', () => {
    const s = section();
    expect(s).toContain('deben nombrarse: RFC Ejercicio Periodo Clave Extensión');
    for (const key of ['CT', 'BN', 'BC', 'PL', 'XC', 'XF']) expect(s).toContain(`Caracteres ${key} que identifican`);
    expect(s).toContain('Caracteres zip que identifican un archivo comprimido');
    expect(s).toContain('se deberá aplicar a cada archivo la compresión en formato .zip');
  });

  it('says what the text leaves open and what the system does', () => {
    const s = section();
    expect(s).toMatch(/NOT SETTLED[^\n]*inside the ZIP/);
    expect(s).toMatch(/-o[^\n]*\.zip/);
    expect(s).toMatch(/sat_zip_name/);
  });
});
