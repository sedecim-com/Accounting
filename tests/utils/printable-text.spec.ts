import { describe, it, expect } from 'vitest';
import {
  INVISIBLE_UNICODE, forbiddenXmlCharacter, printable, printableJson, stripInvisible, terminalLines, terminalText,
  withoutControlCodes,
} from '../../src/utils/printable-text.js';
import { scanImportedText } from '../../src/ai/ingest-service.js';
import { scanSkillContent } from '../../src/ai/skills/trust-scanner.js';

// What a document's text may hold when it is read, and what of it is printed.

const ESC = '\u001b';
const TAG_A = '\u{E0041}';

describe('terminalText: a stored text printed on one line', () => {
  it.each([
    ['ESC', ESC], ['BEL', '\u0007'], ['backspace', '\b'], ['carriage return', '\r'], ['line feed', '\n'],
    ['tab', '\t'], ['DEL', '\u007f'], ['the one-character CSI', '\u009b'], ['line separator', '\u2028'],
  ])('%s becomes a space', (_name, ch) => {
    expect(terminalText(`a${ch}b`)).toBe('a b');
  });

  it.each([['right-to-left override', '\u202e'], ['zero-width space', '\u200b'], ['a tag character', TAG_A]])(
    '%s is not printed', (_name, ch) => expect(terminalText(`a${ch}b`)).toBe('ab')
  );

  it('what a person reads stays as it is', () => {
    const text = 'Ñandú & Compañía, S.A. de C.V. «100 %» — 日本 🧾';
    expect(terminalText(text)).toBe(text);
  });
});

describe('terminalLines and withoutControlCodes: a text of several lines', () => {
  it('the line breaks stay and the other codes do not', () => {
    expect(terminalLines(`one\r\ntwo\tx${ESC}[2K\nthree\rfour`)).toBe('one\r\ntwo\tx [2K\nthree four');
  });

  it('a data file keeps its invisible characters: they are part of the value', () => {
    expect(withoutControlCodes(`a\u200bb${ESC}c`)).toBe('a\u200bb c');
  });
});

describe('printable: every text of a record', () => {
  it('reaches the nested ones, and leaves numbers, dates and nulls as they are; the record itself does not change', () => {
    const at = new Date('2026-12-01T00:00:00Z');
    const row = { description: `a${ESC}b`, at, amount: 1.5, none: null, lines: [{ description: 'c\u0007d' }] };
    expect(printable(row)).toEqual({ description: 'a b', at, amount: 1.5, none: null, lines: [{ description: 'c d' }] });
    expect(row.description).toBe(`a${ESC}b`);
  });
});

describe('printableJson: the same JSON value, with every control character escaped', () => {
  it('DEL and the C1 codes are escaped too, and parse back to what they were', () => {
    const text = JSON.stringify({ v: 'a\u007f\u009bb' });
    expect(printableJson(text)).toBe('{"v":"a\\u007f\\u009bb"}');
    expect(JSON.parse(printableJson(text))).toEqual({ v: 'a\u007f\u009bb' });
  });
});

describe('forbiddenXmlCharacter: the first character XML 1.0 does not allow', () => {
  it.each([
    ['ESC', `<a b="x${ESC}y"/>`, 'U+001B'],
    ['NUL', '<a b="\u0000"/>', 'U+0000'],
    ['a decimal reference', '<a b="x&#27;y"/>', 'U+001B'],
    ['a hexadecimal reference', '<a b="x&#x1b;y"/>', 'U+001B'],
    ['a reference with leading zeros', '<a b="x&#0007;y"/>', 'U+0007'],
    ['U+FFFE', '<a b="\ufffe"/>', 'U+FFFE'],
  ])('%s', (_what, xml, code) => {
    expect(forbiddenXmlCharacter(xml)).toBe(code);
  });

  it.each([
    ['tab, line feed and carriage return', '<a\tb="1"\r\n/>'],
    ['their references', '<a b="x&#9;&#10;&#xD;y"/>'],
    ['accents and their references', '<a b="Cr\u00e9dito &#233; &amp;"/>'],
    ['a character outside the basic plane', '<a b="🧾"/>'],
  ])('none in %s', (_what, xml) => {
    expect(forbiddenXmlCharacter(xml)).toBeNull();
  });
});

describe('invisible characters have one definition', () => {
  // One of each range, plus the ends.
  const CHARACTERS = [
    '\u00ad', '\u180e', '\u200b', '\u200f', '\u202a', '\u202e', '\u2060', '\u2064', '\u2066', '\u2069', '\ufeff',
    '\u{E0000}', '\u{E007F}',
  ];

  it.each(CHARACTERS.map((c) => [`U+${c.codePointAt(0)!.toString(16).toUpperCase()}`, c]))(
    '%s is reported by the scanner of imported text and by the one of skills', (_name, ch) => {
      expect(INVISIBLE_UNICODE.test(`a${ch}b`)).toBe(true);
      expect(stripInvisible(`a${ch}b`)).toBe('ab');
      const imported = scanImportedText(`a${ch}b`);
      expect(imported.reasons).toEqual(['invisible Unicode characters']);
      expect(imported.sanitized).toBe('ab');
      expect(scanSkillContent(`a${ch}b`).threats.map((t) => t.kind)).toEqual(['hidden_unicode']);
    }
  );

  it('the scanner of imported text names control codes and hands the model a text without them', () => {
    const scan = scanImportedText(`Renta${ESC}[1A de oficina\nmarzo`);
    expect(scan.reasons).toEqual(['control characters']);
    expect(scan.sanitized).toBe('Renta [1A de oficina\nmarzo');
  });
});
