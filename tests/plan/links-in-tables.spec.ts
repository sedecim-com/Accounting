import { describe, expect, it } from 'vitest';
import { linksInTables } from '../../src/plan/criteria/shared.js';

const HEAD = '| Date | Record |\n|---|---|\n';
const ROW = '| 2026-09-01 | [F03](https://example.test/F03.md) |\n';
const found = (page: string) => [...linksInTables(page)];

describe('linksInTables: the links that a reader can follow', () => {
  it.each([
    ['a plain table', HEAD + ROW],
    ['after a block of code that ends', '```bash\nls\n```\n\n' + HEAD + ROW],
    ['after a longer fence with a shorter one inside', '````\n```\n````\n' + HEAD + ROW],
    ['after raw HTML and an empty line', '<details>\n\n' + HEAD + ROW],
    ['after a <pre> that ends on its line', '<pre>x</pre>\n' + HEAD + ROW],
    ['after a comment that ends', '<!-- note -->\n' + HEAD + ROW],
    ['beside a code span', HEAD + '| `a` | the `b` of [F03](https://example.test/F03.md) |\n'],
  ])('%s', (_what, page) => {
    expect(found(page)).toEqual(['https://example.test/F03.md']);
  });

  it.each([
    ['the row lost its opening bracket', HEAD + ROW.replace('[', '')],
    ['the row lost its closing bracket', HEAD + ROW.replace(']', '')],
    ['the bracket is escaped', HEAD + ROW.replace('[', '\\[')],
    ['the link has no text', HEAD + ROW.replace('F03]', ' ]')],
    ['it is an image', HEAD + ROW.replace('[', '![')],
    ['it is a code span', HEAD + '| 2026-09-01 | `[F03](https://example.test/F03.md)` |\n'],
    ['it is the attribute of a tag', HEAD + '| 2026-09-01 | <i title="[F03](https://example.test/F03.md)">x</i> |\n'],
    ['the table is in a block of code', '```\n' + HEAD + ROW + '```\n'],
    ['the table is in a block of tildes', '~~~\n' + HEAD + ROW + '~~~\n'],
    ['a block of code that nobody closes', '```\n\n' + HEAD + ROW],
    ['the fence opens between two rows', HEAD + '```\n' + ROW],
    ['the table is in a <pre>', '<pre>\n\n' + HEAD + ROW + '</pre>\n'],
    ['the table touches raw HTML', '<div>\n' + HEAD + ROW],
    ['the row is in a comment', HEAD + '<!-- ' + ROW + ' -->'],
    ['a comment that nobody closes', '<!-- \n' + HEAD + ROW],
    ['the table is indented as code', (HEAD + ROW).replace(/^/gm, '    ')],
    ['the header lost its line of dashes', HEAD.split('\n')[0] + '\n' + ROW],
    ['the line of dashes has other columns', '| Date | Record |\n|---|\n' + ROW],
    ['the link is beyond the last column', HEAD + '| 2026-09-01 | F03 | [F03](https://example.test/F03.md) |\n'],
    ['the rows are apart from their header', HEAD + '\n' + ROW],
  ])('not when %s', (_what, page) => {
    expect(found(page)).toEqual([]);
  });
});
