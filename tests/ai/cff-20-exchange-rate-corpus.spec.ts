import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// MNE-001-1164 (#1295) · The third and fourth paragraphs of CFF art. 20, the
// rate a tax in a foreign currency is converted at, enter the corpus from the
// Cámara de Diputados with the day they were read, before the panel key that
// cites them: the corpus carried only the first paragraph, and the code
// comment that cited the third said it had been read outside the corpus.

const docs = path.resolve(__dirname, '../../src/ai/docs');
const read = (name: string): string => fs.readFileSync(path.join(docs, name), 'utf8');

function section(): string {
  const manual = read('mexico-cfdi.md');
  const start = manual.indexOf('## CFF art. 20: the exchange rate a tax in a foreign currency is converted at');
  expect(start, 'mexico-cfdi.md has the section').toBeGreaterThanOrEqual(0);
  const next = manual.indexOf('\n## ', start + 3);
  return manual.slice(start, next === -1 ? undefined : next);
}

describe('CFF art. 20, third and fourth paragraphs, in the corpus (MNE-001-1164)', () => {
  it('names the source, its last reform, its hash and the day it was read', () => {
    const s = section();
    expect(s).toContain('https://www.diputados.gob.mx/LeyesBiblio/pdf/CFF.pdf');
    expect(s).toContain('Última Reforma DOF 09-04-2026');
    expect(s).toContain('be7427b20d3552775ab42018f8f87578078770095bf8cf46322c25e36ee3aa7d');
    expect(s).toMatch(/read on 2026-12-17/);
    // The same file the bookkeeping duties cite: one CFF, one hash.
    expect(read('accounting.md')).toContain('be7427b20d3552775ab42018f8f87578078770095bf8cf46322c25e36ee3aa7d');
  });

  it('quotes the third paragraph whole: the rate the currency was acquired at, else the one Banco de México publishes', () => {
    const s = section();
    expect(s).toContain(
      '«Para determinar las contribuciones y sus accesorios se considerará el tipo de cambio a que se haya adquirido la moneda extranjera de que se trate y no habiendo adquisición, se estará al tipo de cambio que el Banco de México publique en el Diario Oficial de la Federación el día anterior a aquél en que se causen las contribuciones.'
    );
    expect(s).toContain(
      'Los días en que el Banco de México no publique dicho tipo de cambio se aplicará el último tipo de cambio publicado con anterioridad al día en que se causen las contribuciones.»'
    );
  });

  it('quotes the fourth paragraph whole: the credit of a tax paid in a foreign currency follows the third', () => {
    expect(section()).toContain(
      '«Cuando las disposiciones fiscales permitan el acreditamiento de impuestos o de cantidades equivalentes a éstos, pagados en moneda extranjera, se considerará el tipo de cambio que corresponda conforme a lo señalado en el párrafo anterior, referido a la fecha en que se causó el impuesto que se traslada o en su defecto cuando se pague.»'
    );
  });

  it('says what the text does not settle: a collection is not an acquisition the paragraph names', () => {
    expect(section()).toMatch(/Never present the bank's rate on a collection as what the paragraph orders/);
  });
});
