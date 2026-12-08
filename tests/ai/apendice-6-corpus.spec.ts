import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// MNE-001-525 (#673), part 1 · The corpus describes both procedures of the
// Anexo 20 guide's Apéndice 6, from the SAT document and the day it was read,
// before any leaf applies an advance under procedure B (AGENTS.md invariant 6).

const docs = path.resolve(__dirname, '../../src/ai/docs');
const read = (name: string): string => fs.readFileSync(path.join(docs, name), 'utf8');

function section(): string {
  const manual = read('mexico-cfdi.md');
  const start = manual.indexOf('## Advances received: Anexo 20 guide, Apéndice 6');
  expect(start, 'mexico-cfdi.md has the Apéndice 6 section').toBeGreaterThanOrEqual(0);
  const next = manual.indexOf('\n## ', start + 3);
  return manual.slice(start, next === -1 ? undefined : next);
}

describe('Apéndice 6 of the Anexo 20 guide in the corpus (MNE-001-525)', () => {
  it('names the SAT document, its revision, where it was fetched and the day it was read', () => {
    const s = section();
    expect(s).toContain('Anexo 20 Guía de llenado de los comprobantes fiscales digitales por Internet');
    expect(s).toMatch(/revision 3 of 16 January 2026/);
    expect(s).toContain('omawww.sat.gob.mx/tramitesyservicios/Paginas/documentos/Anexo_20_Guia_de_llenado_CFDI.pdf');
    expect(s).toContain('70e0c92df44b4f36975e4a0a5b1f0609f83c62deb029eda440fe4df6e2265a25');
    expect(s).toMatch(/read on 2026-12-08/);
  });

  it('describes procedure A and procedure B with the documents each issues', () => {
    const s = section();
    expect(s).toContain('A. Facturación aplicando anticipo con CFDI de egreso');
    expect(s).toContain('B. Facturación aplicando anticipo con remanente de la contraprestación');
    // A: the egreso that cancels the advance.
    expect(s).toMatch(/FormaPago[^\n]*30[^\n]*Aplicación de anticipo/);
    // B: the remainder invoice carries the advance as a discount and a legend.
    expect(s).toContain('CFDI por remanente de un anticipo');
    expect(s).toMatch(/Descuento[^\n]*monto del anticipo/);
    // The guide leaves the choice to the issuer.
    expect(s).toContain('también puede optar por aplicar el procedimiento');
  });

  it('gives each procedure its entry, and says what the system does today under B', () => {
    const s = section();
    expect(s).toMatch(/receipt apply/);
    expect(s).toMatch(/DR 2150 1,000\.00 \/ CR revenue 1,000\.00/);
    expect(s).toMatch(/revenue 5,000\.00, 2120 800\.00 and 2150 at 0/);
    expect(s).toMatch(/stale-unapplied-cash/);
  });

  it('receivables.md points to the section where it names the two procedures', () => {
    expect(read('receivables.md')).toMatch(/both procedures[^\n]*`mexico-cfdi\.md`/);
  });
});
