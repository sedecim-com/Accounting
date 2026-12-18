import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fingerprintSrc, srcChanges, explainSrcChanges } from './helpers/src-fingerprint.js';

// ============================================================
// MNE-001-1182 (#1291): the fingerprint behind tests/integration/src-guard.ts,
// on a tree of its own. The guard itself runs around every spec file of this
// suite, this one included; here it is checked that it sees what it must.
// ============================================================

let tree = '';
const put = (rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true });
  fs.writeFileSync(path.join(tree, rel), text, 'utf-8');
};

beforeEach(() => {
  tree = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemosine-src-guard-'));
  put('src/a.ts', 'export const a = 1;\n');
  put('src/deep/b.ts', 'export const b = 2;\n');
  put('src/deep/c.sql', 'SELECT 1;\n');
  put('tests/t.spec.ts', 'outside src\n');
});
afterEach(() => fs.rmSync(tree, { recursive: true, force: true }));

describe('the fingerprint of src/ that the guard compares', () => {
  it('sees nothing when nothing under src/ changed, even a file rewritten with its own text', () => {
    const before = fingerprintSrc(tree);
    put('src/a.ts', 'export const a = 1;\n');
    put('tests/t.spec.ts', 'a file outside src/ is not its business\n');
    expect(srcChanges(before, fingerprintSrc(tree, before))).toEqual([]);
  });

  it('names a mutant left in place, a deleted file and an added one', () => {
    const before = fingerprintSrc(tree);
    put('src/deep/b.ts', 'export const b = -2;\n');
    fs.unlinkSync(path.join(tree, 'src/deep/c.sql'));
    put('src/new.ts', 'export {};\n');
    expect(srcChanges(before, fingerprintSrc(tree, before))).toEqual([
      'src/deep/b.ts (changed)',
      'src/deep/c.sql (deleted)',
      'src/new.ts (added)',
    ]);
  });

  it('sees a same-size mutant even when the stat is reused', () => {
    const before = fingerprintSrc(tree);
    put('src/a.ts', 'export const a = 7;\n');
    expect(srcChanges(before, fingerprintSrc(tree, before))).toEqual(['src/a.ts (changed)']);
  });

  it('says which spec file and how to fix it', () => {
    const text = explainSrcChanges('tests/integration/x.int.spec.ts', ['src/a.ts (changed)']);
    expect(text).toContain('tests/integration/x.int.spec.ts ended with 1 file(s) under src/');
    expect(text).toContain('· src/a.ts (changed)');
    expect(text).toContain('tests/integration/helpers/tree-copy.ts');
  });
});
