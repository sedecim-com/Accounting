import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { filesUnder, misspelledIn, misspellings, readable, trackedFiles } from '../../scripts/one-name.js';

/**
 * THE PRODUCT HAS ONE NAME (MNE-001-1459), with no alias. A mention spelled another way (a branch opened before, a pasted
 * command) names a command, a variable or a database role that does not exist. Only the isolated Git test constructs a previous local path;
 * no runtime alias is needed: the rule is the right one. The wrong ones below are the right one with a letter
 * left out, so that this file, which is read like every other, has none.
 */
const ROOT = path.join(__dirname, '..', '..');
const NAME = 'Mnemosyne';
const without = (letter: number): string => NAME.slice(0, letter) + NAME.slice(letter + 1);
const [NO_Y, NO_N, NO_E] = [6, 7, 8].map(without) as [string, string, string];
const accented = (text: string, o: string): string => text.replace('o', o);

describe('the product has one name', () => {
  it('reads composed and decomposed accents in both UTF-16 byte orders', () => {
    for (const word of [NAME, accented(NAME, 'ó'), accented(NAME, 'o\u0301')]) {
      const le = Buffer.from('\ufeff' + word, 'utf16le');
      for (const bytes of [le, Buffer.from(le).swap16()]) {
        expect(readable(bytes)).toBe(word);
        expect(misspellings(readable(bytes)).length).toBe(word === NAME ? 0 : 1);
      }
    }
  });

  it('keeps local secrets out of Git across a checkout change', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ignore-'));
    try {
      const git = (...args: string[]) => execFileSync('git', ['-c', 'core.excludesFile=/dev/null', ...args], { cwd, encoding: 'utf8' });
      git('init', '-q');
      fs.copyFileSync(path.join(ROOT, '.gitignore'), path.join(cwd, '.gitignore'));
      git('add', '.gitignore');
      for (const name of [NAME.toLowerCase(), NAME.toLowerCase().replace('y', 'i')]) {
        fs.writeFileSync(path.join(cwd, `${name}.config.json`), '');
        for (const folder of [`.${name}`, `.${name}-vault`]) {
          fs.mkdirSync(path.join(cwd, folder));
          fs.writeFileSync(path.join(cwd, folder, 'local'), '');
        }
      }
      fs.writeFileSync(path.join(cwd, 'visible.txt'), '');
      expect(git('ls-files', '--others', '--exclude-standard').trim()).toBe('visible.txt');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('no path and no file of the tree spells it another way', () => {
    const files = trackedFiles(ROOT);
    expect(files.length).toBeGreaterThan(2000);
    expect(misspelledIn(ROOT, files)).toEqual([]);
  });

  it('the name is right in every form the tree uses', () => {
    expect(misspellings('Mnemosyne mnemosyne MNEMOSYNE_LANG mnemosyne_app MnemosyneConfig .mnemosyne-vault mnemonic mnem_upgrade_1')).toEqual([]);
  });

  it('any other ending is found, in any case, joined to other words and with an accent', () => {
    const others = [
      NO_Y, NO_N, NO_E, NO_E.toLowerCase(), `${NO_Y.toUpperCase()}_LANG`,
      accented(NO_N, '\u00f3'), accented(NO_N, 'o\u0301'), accented(NAME, '\u00f3'), accented(NAME, 'o\u0301'),
    ];
    expect(misspellings(others.join(' / '))).toEqual(others);
    expect(misspellings(`see ~/.${NO_E}/.env and @x/${NO_Y}-cli`)).toEqual([NO_E, NO_Y]);
  });

  describe('in a folder that git does not track, as a build is', () => {
    let folder: string;
    beforeAll(() => {
      folder = fs.mkdtempSync(path.join(os.tmpdir(), 'one-name-'));
      fs.mkdirSync(path.join(folder, '.hidden', NO_Y), { recursive: true });
      fs.writeFileSync(path.join(folder, '.hidden', NO_Y, 'empty'), '');
      fs.writeFileSync(path.join(folder, 'right.js'), 'const name = "Mnemosyne";\n');
      fs.writeFileSync(path.join(folder, 'wide.txt'), Buffer.from(`\ufeffone\n${NO_E}\n`, 'utf16le'));
      fs.symlinkSync(NO_N, path.join(folder, 'link'));
    });
    afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

    it('it reads hidden folders, paths, links and UTF-16, and says the line', () => {
      const found = misspelledIn(folder, filesUnder(folder).sort());
      expect(found).toEqual([
        { file: `.hidden/${NO_Y}/empty`, line: 0, written: NO_Y },
        { file: 'link', line: 1, written: NO_N },
        { file: 'wide.txt', line: 2, written: NO_E },
      ]);
    });

    it('a file that cannot be read stops it', () => {
      expect(() => misspelledIn(folder, ['absent.txt'])).toThrow(/ENOENT/);
    });
  });

  it('a text in UTF-8 is read as it is', () => {
    expect(readable(Buffer.from('depreciación', 'utf8'))).toBe('depreciación');
  });
});
