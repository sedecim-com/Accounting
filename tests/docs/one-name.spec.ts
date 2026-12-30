import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { filesUnder, misspelledIn, misspellings, readable, trackedFiles } from '../../scripts/one-name.js';

/**
 * THE PRODUCT HAS ONE NAME (MNE-001-1459), with no alias. A mention spelled another way (a branch opened before, a pasted
 * command) names a command, a variable or a database role that does not exist. Neither this spec nor the script it runs
 * writes or builds an earlier spelling: the rule is the right one.
 */
const ROOT = path.join(__dirname, '..', '..');

describe('the product has one name', () => {
  it('no path and no file of the tree spells it another way', () => {
    const files = trackedFiles(ROOT);
    expect(files.length).toBeGreaterThan(2000);
    expect(misspelledIn(ROOT, files)).toEqual([]);
  });

  it('the name is right in every form the tree uses', () => {
    expect(misspellings('Mnemosyne mnemosyne MNEMOSYNE_LANG mnemosyne_app MnemosyneConfig .mnemosyne-vault mnemonic mnem_upgrade_1')).toEqual([]);
  });

  it('any other ending is found, in any case, joined to other words and with an accent', () => {
    const others = ['Mnemosina', 'Mnemósine', 'MNEMOSIN_LANG', 'mnemosyn', 'mnemosene'];
    expect(misspellings(others.join(' / '))).toEqual(others);
    expect(misspellings('see ~/.mnemosin/.env and @x/mnemosin-cli')).toEqual(['mnemosin', 'mnemosin']);
  });

  describe('in a folder that git does not track, as a build is', () => {
    let folder: string;
    beforeAll(() => {
      folder = fs.mkdtempSync(path.join(os.tmpdir(), 'one-name-'));
      fs.mkdirSync(path.join(folder, '.hidden', 'mnemosin'), { recursive: true });
      fs.writeFileSync(path.join(folder, '.hidden', 'mnemosin', 'empty'), '');
      fs.writeFileSync(path.join(folder, 'right.js'), 'const name = "Mnemosyne";\n');
      fs.writeFileSync(path.join(folder, 'wide.txt'), Buffer.from('\ufeffone\nMnemosina\n', 'utf16le'));
      fs.symlinkSync('mnemosene', path.join(folder, 'link'));
    });
    afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

    it('it reads hidden folders, paths, links and UTF-16, and says the line', () => {
      const found = misspelledIn(folder, filesUnder(folder).sort());
      expect(found).toEqual([
        { file: '.hidden/mnemosin/empty', line: 0, written: 'mnemosin' },
        { file: 'link', line: 1, written: 'mnemosene' },
        { file: 'wide.txt', line: 2, written: 'Mnemosina' },
      ]);
    });

    it('a file that cannot be read stops it', () => {
      expect(() => misspelledIn(folder, ['absent.txt'])).toThrow(/ENOENT/);
    });
  });

  it('a text in UTF-8 is read as it is', () => {
    expect(readable(Buffer.from('Mnemósine', 'utf8'))).toBe('Mnemósine');
  });
});
