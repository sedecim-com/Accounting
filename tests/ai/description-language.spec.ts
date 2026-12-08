// MNE-001-486 (#683): the language test the auto-post runs on a draft's
// descriptions. Pure and deterministic: no network, no model.
import { describe, it, expect } from 'vitest';
import {
  SPANISH_WORDS,
  NEUTRAL_WORDS,
  foldText,
  wordsOf,
  hasLetter,
  readsAsSpanish,
  findDescriptionProblem,
} from '../../src/ai/description-language.js';

describe('hasLetter: a Concepto with something to read', () => {
  it('"-", "", "   " and digits alone have no letter; any script has one', () => {
    for (const t of ['-', '', '   ', '2026', '12/01 - 31/01', '​']) expect(hasLetter(t), JSON.stringify(t)).toBe(false);
    for (const t of ['x', 'Ñ', 'é', 'Счет', '請求書']) expect(hasLetter(t), t).toBe(true);
  });
});

describe('readsAsSpanish: the rule and its verdicts', () => {
  // The verdict table of the plan, case by case.
  const posts: Array<[string, string?]> = [
    ['Honorarios contables de enero 2026'],
    ['Comision bancaria de enero'],
    ['COMISIÓN BANCARIA DE ENERO'],
    ['Comisiones bancarias de diciembre 2025'],
    ['Servicios Integrales B2001'],
    ['Consultoria agosto'],
    ['Compra de papelería en Office Norte', 'Office Norte SA de CV'],
    ['Renta de oficina, mes de marzo (folio A-1)'],
    ['Pago del IVA retenido al SAT'],
    ['Servicio de internet y telefonía'],
  ];
  const waits: Array<[string, string?]> = [
    ['Accounting fees for January 2026'],
    ['Office supplies'],
    ['Pago de invoice A-1'],
    ['Cloud hosting de AWS'],
    ['Telnorte', 'Telnorte SA de CV'],
    ['Compra de papelería en Office Norte', 'Papelería Ejemplo SA de CV'],
    ['Services de enero'],
    ['Materials'],
    ['2026'],
    ['A-1'],
  ];

  it.each(posts)('reads as Spanish: %s (issuer %s)', (text, issuer) => {
    expect(readsAsSpanish(text, issuer)).toBe(true);
  });

  it.each(waits)('does not read as Spanish: %s (issuer %s)', (text, issuer) => {
    expect(readsAsSpanish(text, issuer)).toBe(false);
  });

  it('the issuer name allows its words, never counts as the Spanish word', () => {
    expect(readsAsSpanish('Compra en Telnorte', 'Telnorte SA de CV')).toBe(true);
    expect(readsAsSpanish('Compra en Telnorte')).toBe(false);
    expect(readsAsSpanish('Telnorte Office', 'Telnorte Office SA')).toBe(false);
  });

  it('case, accents and digits do not change the verdict', () => {
    for (const t of ['honorarios contables de enero', 'HONORARIOS CONTABLES DE ENERO', 'Hönorários cóntables de énero 2026']) {
      expect(readsAsSpanish(t), t).toBe(true);
    }
    expect(readsAsSpanish('Pago 1234 de 5678 en 2026')).toBe(true);
  });

  it('a 500-character description is judged whole: one English word at the end makes it wait', () => {
    const base = 'Honorarios contables de enero, servicios de asesoria fiscal y nomina del mes. ';
    const long = base.repeat(Math.ceil(500 / base.length)).slice(0, 490);
    expect(long.length).toBe(490);
    expect(readsAsSpanish(long)).toBe(true);
    expect(readsAsSpanish(`${long} invoice`)).toBe(false);
  });
});

describe('the word lists', () => {
  it('are written folded, without repeats, and share no word', () => {
    for (const w of [...SPANISH_WORDS, ...NEUTRAL_WORDS]) {
      expect(foldText(w), w).toBe(w);
      expect(wordsOf(w), w).toEqual([w]);
    }
    expect([...SPANISH_WORDS].filter((w) => NEUTRAL_WORDS.has(w))).toEqual([]);
  });

  it('hold none of the English words a description in English is made of', () => {
    const english = ['a', 'no', 'me', 'he', 'has', 'son', 'once', 'sale', 'the', 'for', 'and', 'of', 'to', 'with',
      'fees', 'fee', 'invoice', 'accounting', 'january', 'office', 'supplies', 'services', 'service', 'rent', 'bank',
      'payment', 'cloud', 'hosting', 'online', 'email'];
    expect(english.filter((w) => SPANISH_WORDS.has(w) || NEUTRAL_WORDS.has(w))).toEqual([]);
  });
});

describe('findDescriptionProblem: every description a draft posts', () => {
  const lines = (...d: Array<string | undefined | null | number>) =>
    d.map((description, i) => ({ account_code: i ? '1110' : '6100', debit: i ? undefined : 1, credit: i ? 1 : undefined, description }));
  const MX = { mexicanBooks: true };
  const OTHER = { mexicanBooks: false };

  it('a Spanish entry with lines that post its description passes', () => {
    expect(findDescriptionProblem({ description: 'Honorarios contables de enero 2026', lines: lines(undefined, null) }, MX)).toBeNull();
  });

  it('names the entry, then the first line, 1-based', () => {
    expect(findDescriptionProblem({ description: 'Accounting fees', lines: lines('Office supplies') }, MX))
      .toEqual({ kind: 'not_spanish', line: null });
    expect(findDescriptionProblem({ description: 'Papelería de enero', lines: lines(undefined, 'Office supplies') }, MX))
      .toEqual({ kind: 'not_spanish', line: 2 });
  });

  it('no letter stops it on every entity; the language only on Mexican books', () => {
    for (const opts of [MX, OTHER]) {
      expect(findDescriptionProblem({ description: '-', lines: lines() }, opts)).toEqual({ kind: 'no_letter', line: null });
      expect(findDescriptionProblem({ description: 'Renta', lines: lines(undefined, '') }, opts)).toEqual({ kind: 'no_letter', line: 2 });
      expect(findDescriptionProblem({ description: 'Renta', lines: lines('   ') }, opts)).toEqual({ kind: 'no_letter', line: 1 });
    }
    expect(findDescriptionProblem({ description: 'Accounting fees for January 2026', lines: lines('Office supplies') }, OTHER)).toBeNull();
  });

  it('a description that is not a string, or a missing entry description, has no letter', () => {
    expect(findDescriptionProblem({ lines: lines() }, OTHER)).toEqual({ kind: 'no_letter', line: null });
    expect(findDescriptionProblem({ description: 'Renta', lines: lines(42) }, OTHER)).toEqual({ kind: 'no_letter', line: 1 });
  });

  it('the issuer name reaches every line', () => {
    const payload = { description: 'Compra de papelería', lines: lines('Compra en Office Norte') };
    expect(findDescriptionProblem(payload, { ...MX, issuerName: 'Office Norte SA de CV' })).toBeNull();
    expect(findDescriptionProblem(payload, MX)).toEqual({ kind: 'not_spanish', line: 1 });
  });
});
