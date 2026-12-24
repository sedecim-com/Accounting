// ============================================================
// WHICH CHARACTERS A TEXT MAY HOLD, AND WHICH OF THEM ARE PRINTED
//
// The names and descriptions of a document were written by someone else. Three
// questions about their characters were answered in several files, each with
// its own list; they are answered here once:
//
//   - which characters are INVISIBLE (the scanner of imported text and the one
//     of skills report the same ones);
//   - which characters XML 1.0 does not allow, so a file that has them is not
//     a CFDI;
//   - what a terminal is given of a stored text: the text, and no code.
//
// The stored value never changes: only what is printed of it.
// ============================================================

/**
 * Characters that take no room on the screen, or that change the order of the
 * ones around them:
 *   - U+00AD soft hyphen, U+180E Mongolian vowel separator;
 *   - U+200B–200F zero-width characters and direction marks;
 *   - U+202A–202E and U+2066–2069, direction embeddings, overrides and isolates;
 *   - U+2060–2064 word joiner and invisible operators, U+FEFF;
 *   - U+E0000–E007F, tag characters: outside the basic plane, so the class
 *     needs the `u` flag.
 */
const INVISIBLE_CLASS =
  '[\\u00AD\\u180E\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF\\u{E0000}-\\u{E007F}]';
export const INVISIBLE_UNICODE = new RegExp(INVISIBLE_CLASS, 'u');
const INVISIBLE_UNICODE_ALL = new RegExp(INVISIBLE_CLASS, 'gu');

export const stripInvisible = (text: string): string => text.replace(INVISIBLE_UNICODE_ALL, '');

/** Every control code (under U+0020, and U+007F to U+009F) and the two Unicode line separators. */
const CONTROL_ALL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;
/** The same, except a tab and a line break; a carriage return counts only as part of one. */
const CONTROL_BUT_LINES_ALL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]|\r(?!\n)/g;
const CONTROL_BUT_LINES = new RegExp(CONTROL_BUT_LINES_ALL.source);
/** Char production of XML 1.0 (§2.2), negated. Lone surrogates never get here: UTF-8 has none. */
const NOT_XML_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;
const HIGH_CONTROLS = /[\u007F-\u009F]/g;
const CHARACTER_REFERENCE = /&#(?:x([0-9a-f]+)|([0-9]+));/gi;

/** True when `text` has a control character that is not a tab or a line break. */
export const hasControlCodes = (text: string): boolean => CONTROL_BUT_LINES.test(text);

/** `text` with a space for every control code; its tabs and line breaks stay. */
export const withoutControlCodes = (text: string): string => text.replace(CONTROL_BUT_LINES_ALL, ' ');

/** A stored text for the terminal, on ONE line: every control character is a space, and invisible ones go. */
export const terminalText = (text: string): string => stripInvisible(text.replace(CONTROL_ALL, ' '));

/** A stored text for the terminal that may take several lines. */
export const terminalLines = (text: string): string => stripInvisible(withoutControlCodes(text));

/** A copy of `value` with every text in it as `terminalText` gives it. Dates, numbers and nulls stay. */
export function printable<T>(value: T): T {
  if (typeof value === 'string') return terminalText(value) as T;
  if (Array.isArray(value)) return value.map((item) => printable<unknown>(item)) as T;
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, printable<unknown>(item)])) as T;
  }
  return value;
}

/**
 * JSON text with U+007F to U+009F escaped too: JSON.stringify escapes only
 * the codes under U+0020. The value it parses to is the same.
 */
export const printableJson = (json: string): string =>
  json.replace(HIGH_CONTROLS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const named = (code: number): string => `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;

/**
 * The first character of an XML document that XML 1.0 does not allow, written
 * as it is or as a numeric reference (`&#27;`), by its name (`U+001B`); null
 * when it has none. fast-xml-parser reports neither.
 *
 * NOTE: a reference is counted wherever it is written, a comment or a CDATA
 * section included, where XML would read it as plain text. No CFDI has one.
 */
export function forbiddenXmlCharacter(xml: string): string | null {
  const written = NOT_XML_CHAR.exec(xml);
  if (written) return named(written[0].charCodeAt(0));
  for (const [, hex, decimal] of xml.matchAll(CHARACTER_REFERENCE)) {
    const code = hex === undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex, 16);
    const allowed =
      code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) && !NOT_XML_CHAR.test(String.fromCodePoint(code));
    if (!allowed) return named(code);
  }
  return null;
}
