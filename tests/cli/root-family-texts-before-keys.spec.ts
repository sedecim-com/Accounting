import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { resetLanguage, t, type MessageParams, type TranslationKey } from '../../src/i18n/index.js';

// MNE-001-810 (#1360): THE ENGLISH OF BEFORE IS A FIXTURE, not a copy typed here. Each row of
// tests/fixtures/cli/root-english-before-keys.json was read from the source of develop at 3ef664e8: `site` is the
// expression as the code wrote it and `en` is what it gave with the parameters of the row, without the line breaks,
// marks and colours the code still adds. The key has to give the same, byte for byte. A Spanish reader read that same
// English, so the Spanish is new; the screens are driven in root-family-run-time-by-key.spec.ts.

interface Before { key: TranslationKey; params: MessageParams; site: string; en: string }
const BEFORE = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../fixtures/cli/root-english-before-keys.json'), 'utf8')
) as Record<string, Before[]>;
afterEach(() => resetLanguage());

describe('MNE-001-810: the English of before, by key', () => {
  const rows = BEFORE['MNE-001-810'];

  it('every key gives, byte for byte, the English its site wrote', () => {
    for (const { key, params, en } of rows) expect(t(key, params, 'en'), key).toBe(en);
  });

  it('the Spanish is another text and carries every value', () => {
    for (const { key, params, en } of rows) {
      const spanish = t(key, params, 'es');
      expect(spanish, key).not.toBe(en);
      for (const value of Object.values(params).map(String)) expect(spanish, `${key}: ${value}`).toContain(value);
    }
  });

  it('the fixture covers every key of the block', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/i18n/en.ts'), 'utf8');
    const block = source.slice(source.indexOf('family root, part 5 (MNE-001-810'), source.indexOf('end of I8b · root, part 5'));
    const covered = new Set<string>(rows.map((row) => row.key));
    expect([...block.matchAll(/^ {2}'([^']+)':/gm)].map((m) => m[1]).filter((key) => !covered.has(key))).toEqual([]);
  });
});
