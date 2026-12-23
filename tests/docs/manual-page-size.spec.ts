import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { checkPageSizes, manualSizes, SERVED_IN_PARTS } from '../../scripts/corpus-manifiesto.js';
import { DOC_PART_MAX_CHARS, docPartCount, type DocTopic } from '../../src/ai/tools/docs-tools.js';

/**
 * MNE-001-1087 (#1313): a manual that outgrows one page of read_docs is named,
 * with its size, by `corpus-manifiesto.ts --check`, which runs in
 * scripts/verify.sh and in CI. On 1 December 2026 two merges in one afternoon
 * took mnemosine.md over the page, and the red test named neither.
 */
describe('the page of read_docs and the size of each manual', () => {
  const { cap, sizes } = manualSizes();

  it('reads the same cap and the same manuals the tool serves', () => {
    expect(cap).toBe(DOC_PART_MAX_CHARS);
    const onePage = Object.keys(sizes).filter((m) => docPartCount(m.replace(/\.md$/, '') as DocTopic) === 1);
    expect(onePage.sort()).toEqual(Object.keys(sizes).filter((m) => sizes[m] <= cap).sort());
  });

  it('a manual over the page is named with its size and the cap, as mnemosine.md was at 20,347', () => {
    const { over, near } = checkPageSizes({ ...sizes, 'mnemosine.md': 20347 }, cap);
    expect(over).toHaveLength(1);
    expect(over[0]).toContain('mnemosine.md');
    expect(over[0]).toContain('20347');
    expect(over[0]).toContain('20000');
    expect(near.join()).not.toContain('mnemosine.md');
  });

  it('the edge: exactly the cap still fits and is warned about; one more character does not', () => {
    expect(checkPageSizes({ 'a.md': 20000 }, 20000)).toEqual({ over: [], near: [expect.stringContaining('a.md')] });
    expect(checkPageSizes({ 'a.md': 20001 }, 20000).over).toHaveLength(1);
  });

  it('it warns from 90 % of the page, and says nothing below', () => {
    expect(checkPageSizes({ 'a.md': 18000 }, 20000).near[0]).toMatch(/a\.md.*18000.*2000/);
    expect(checkPageSizes({ 'a.md': 17999 }, 20000)).toEqual({ over: [], near: [] });
  });

  it('the manuals already served in parts are not judged, and each one exists', () => {
    expect(checkPageSizes({ 'cli-reference.md': 700000 }, 20000)).toEqual({ over: [], near: [] });
    for (const m of SERVED_IN_PARTS) expect(sizes, m).toHaveProperty([m]);
  });

  it('on the tree, no manual outgrew its page', () => {
    expect(checkPageSizes(sizes, cap).over).toEqual([]);
  });

  it('--check runs it: the size is judged in the same command as the seals', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'corpus-manifiesto.ts'), 'utf-8');
    const main = source.slice(source.indexOf('function main('));
    expect(main).toMatch(/checkPageSizes\(sizes, cap\)/);
  });
});
