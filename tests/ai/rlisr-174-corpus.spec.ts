import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// MNE-001-783 (#1308) · The text of RLISR art. 174, the optional procedure for
// the ISR of an aguinaldo, a PTU or a Sunday or vacation premium, enters the
// corpus from the Cámara de Diputados with the day it was read, so that
// MNE-001-784 writes its arithmetic from the text and not from memory.

const docs = path.resolve(__dirname, '../../src/ai/docs');
const read = (name: string): string => fs.readFileSync(path.join(docs, name), 'utf8');

function section(): string {
  const manual = read('payroll.md');
  const start = manual.indexOf('## RLISR art. 174: the optional ISR procedure for an annual bonus, PTU or premium');
  expect(start, 'payroll.md has the section').toBeGreaterThanOrEqual(0);
  const next = manual.indexOf('\n## ', start + 3);
  return manual.slice(start, next === -1 ? undefined : next);
}

describe('RLISR art. 174 in the corpus (MNE-001-783)', () => {
  it('names the source, its last reform, its hash and the day it was read', () => {
    const s = section();
    expect(s).toContain('https://www.diputados.gob.mx/LeyesBiblio/regley/Reg_LISR_060516.pdf');
    expect(s).toContain('Última Reforma DOF 06-05-2016');
    expect(s).toContain('0538fd2fa3da9705370350b1e25a1656cc681d2c489545334079e1b35360d6e3');
    expect(s).toMatch(/read on 2026-12-17/);
  });

  it('quotes the article whole: the payments it covers and its five fractions', () => {
    const s = section();
    expect(s).toContain(
      'Tratándose de las remuneraciones por concepto de gratificación anual, participación de utilidades, primas dominicales y vacacionales a que se refiere el artículo 96 de la Ley'
    );
    expect(s).toContain('La remuneración de que se trate se dividirá entre 365 y el resultado se multiplicará por 30.4;');
    expect(s).toContain('se le aplicará el procedimiento establecido en el artículo 96 de la Ley;');
    expect(s).toContain('calculando este último sin considerar las demás remuneraciones mencionadas en este artículo;');
    expect(s).toContain('sin deducción alguna, la tasa a que se refiere la fracción siguiente');
    expect(s).toContain('El cociente se multiplicará por cien y el producto se expresará en por ciento.');
  });

  it('says what the system does and that the arithmetic is MNE-001-784', () => {
    const s = section();
    expect(s).toMatch(/regulation_optional_procedure/);
    expect(s).toMatch(/MNE-001-784/);
    expect(read('payroll.md')).not.toMatch(/the text of that procedure is not in the corpus/);
  });
});
