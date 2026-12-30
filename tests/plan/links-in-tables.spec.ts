import { describe, expect, it } from 'vitest';
import { CRITERIOS, conFuenteMutada, crudoDe } from '../../src/plan/criterios.js';
import { linksInTables } from '../../src/plan/criteria/shared.js';

const HEAD = '| Date | Record |\n|---|---|\n';
const LINK = '[F03](https://example.test/F03.md)';
const ROW = `| 2026-09-01 | ${LINK} |\n`;
const TABLE = HEAD + ROW;
const cell = (content: string) => `${HEAD}| 2026-09-01 | ${content} |\n`;

describe('linksInTables: the links that a reader can follow', () => {
  it.each([
    ['a plain table', TABLE],
    ['with CRLF line ends', ('```bash\nls\n```\n\n' + TABLE).replace(/\n/g, '\r\n')],
    ['after a block of code that ends', '```bash\nls\n```\n\n' + TABLE],
    ['after a longer fence with a shorter one inside', '````\n```\n````\n' + TABLE],
    ['after a fence of tildes with one of backticks inside', '~~~\n```\n~~~\n' + TABLE],
    ['after a fence that a longer one ends', '```\nls\n  `````  \n' + TABLE],
    ['after a comment on its own line', '```\nls\n```\n<!-- end -->\n' + TABLE],
    ['after a comment of several lines', '<!-- one\n\n```\ntwo -->\n' + TABLE],
    ['after a paragraph, a list and a quote that ended', 'text\n\n- a | b\n\n> quote\n\n' + TABLE],
    ['beside a code span', cell(`the \`b\` of ${LINK}`)],
    ['between brackets and marks of emphasis', cell(`(**${LINK}**), and more`)],
  ])('%s', (_what, page) => {
    expect(linksInTables(page)).toEqual({ links: new Set(['https://example.test/F03.md']), refused: null });
  });

  it('a page without tables has none, and nothing to refuse', () => {
    expect(linksInTables(`# Title\n\n${LINK}\n`)).toEqual({ links: new Set(), refused: null });
  });

  // The number is the line that the message has to name.
  it.each([
    // Fences.
    ['a comment follows the closing fence', 3, '```\nls\n``` <!-- end -->\n\n' + TABLE],
    ['a word follows the closing fence', 3, '```\nls\n``` end\n\n' + TABLE],
    ['a comment follows it and another block comes later', 3, '```\n\n``` <!-- end -->\n' + TABLE + '\n```\n```\n'],
    ['a comment comes before the closing fence', 1, '```\nls\n<!-- end -->```\n\n' + TABLE],
    ['the table is in a block of code that ends', 1, '    ```\n' + TABLE + '```\n'],
    ['nobody closes the block of code', 1, '```\n\n' + TABLE],
    ['nobody closes the block of tildes', 1, '~~~\n\n' + TABLE],
    ['backticks do not close tildes', 1, '~~~\nls\n```\n\n' + TABLE],
    ['a shorter fence does not close a longer one', 1, '````\nls\n```\n\n' + TABLE],
    ['an indented fence does not close the block', 3, '```\nls\n    ```\n\n' + TABLE],
    ['the fence is in a list', 1, '- ```\n\n' + TABLE],
    ['the fence is inside an item of a list', 3, '- item\n\n  ```\n' + TABLE + '  ```\n'],
    ['the fence is in a quote', 1, '> ```\n> ls\n\n' + TABLE],
    ['the fence opens between two rows', 3, HEAD + '```\n' + ROW],
    // Comments and raw HTML.
    ['a comment splits the text and the address', 3, cell(LINK.replace('](', ']<!-- note -->('))],
    ['a comment splits the address', 3, cell(LINK.replace('F03.md', 'F03<!-- note -->.md'))],
    ['a comment splits the bracket', 3, cell('<!-- note -->' + LINK)],
    ['a comment splits the line of dashes', 2, TABLE.replace('---|---', '---|-<!-- note -->--')],
    ['the row is in a comment', 3, HEAD + '<!-- ' + ROW + ' -->'],
    ['nobody closes the comment', 1, '<!-- \n' + TABLE],
    ['a comment that is already closed', 1, '<!-->\n' + TABLE],
    ['a comment that a browser closes earlier', 1, '<!-- a --!> <div hidden> -->\n' + TABLE],
    ['raw HTML follows the comment', 2, '<!-- a\n--> <div hidden>\n\n' + TABLE],
    ['a comment opens after a word', 1, 'word <!-- a\n\nb -->\n' + TABLE],
    ['the table is in a <pre>', 1, '<pre>\n\n' + TABLE + '</pre>\n'],
    ['the table is in a <details>', 1, '<details>\n\n' + TABLE + '\n</details>\n'],
    ['the table touches raw HTML', 1, '<div>\n' + TABLE],
    ['a tag opens inside a paragraph', 1, 'word <details>\n\n' + TABLE],
    ['the link is the attribute of a tag', 3, cell(`<i title="${LINK}">x</i>`)],
    // The table.
    ['the table is indented as code', 1, TABLE.replace(/^/gm, '    ')],
    ['the table is indented with a tab', 1, TABLE.replace(/^/gm, '\t')],
    ['the table is in a quote', 1, TABLE.replace(/^(?=.)/gm, '> ')],
    ['the table is in a list', 1, '- ' + TABLE.replace(/\n(?=.)/g, '\n  ')],
    ['the table touches the paragraph of a quote', 2, '> quote\n' + TABLE],
    ['the header lost its line of dashes', 2, TABLE.replace('|---|---|\n', '')],
    ['the line of dashes has other columns', 1, TABLE.replace('|---|---|', '|---|')],
    ['the rows are apart from their header', 4, HEAD + '\n' + ROW],
    ['the link is beyond the last column', 3, HEAD + `| 2026-09-01 | F03 | ${LINK} |\n`],
    ['a row lost its bar', 3, HEAD + ROW.replace('| ', '')],
    ['an escaped bar joins two cells', 3, HEAD + `| 2026-09-01 \\| ${LINK} |\n`],
    ['the page starts with metadata', 1, '---\na: |\n\n' + TABLE + '---\n'],
    // The link.
    ['the link lost its opening bracket', 3, cell(LINK.replace('[', ''))],
    ['the link lost its closing bracket', 3, cell(LINK.replace(']', ''))],
    ['the bracket is escaped', 3, cell('\\' + LINK)],
    ['the link has no text', 3, cell(LINK.replace('F03]', ' ]'))],
    ['the link is an image', 3, cell('!' + LINK)],
    ['the link is a code span', 3, cell('`' + LINK + '`')],
    ['a code span of two marks holds the link', 3, cell('``' + LINK + '``')],
    ['two code spans have the link between their marks', 3, cell('`a' + LINK + 'b`')],
    ['the link is by reference', 3, cell('[F03][f03]') + '\n[f03]: https://example.test/F03.md\n'],
    ['a longer address takes the link', 3, cell('https://example.test/' + LINK)],
    ['the link is a formula', 3, cell('$`' + LINK + '`$')],
  ])('refuses the page when %s', (_what, line, page) => {
    const read = linksInTables(page);
    expect([...read.links]).toEqual([]);
    expect(read.refused).toMatch(new RegExp(`^line ${line}: \\S`));
  });
});

describe('audit-record-per-closed-flow reads the index as a reader does', () => {
  const INDEX = 'docs/historical-documents.md';
  const criterion = CRITERIOS.find((c) => c.id === 'audit-record-per-closed-flow')!;
  const evaluate = (from: string, to: string) => {
    const page = crudoDe(INDEX);
    expect(page).toContain(from);
    return conFuenteMutada({ [INDEX]: page.replace(from, () => to) }, () => criterion.evaluar());
  };
  const END_OF_FENCE = '```\n\nA comment in the code';

  it('passes with the page as it is, and with a comment on a line of its own', async () => {
    expect((await criterion.evaluar()).estado).toBe('ok');
    expect((await evaluate(END_OF_FENCE, '```\n<!-- end -->\n\nA comment in the code')).estado).toBe('ok');
  });

  it('fails, and names the line, with a comment beside the fence or inside a link', async () => {
    const line = (text: string) => crudoDe(INDEX).split(text)[0].split('\n').length;
    const fence = await evaluate(END_OF_FENCE, '``` <!-- end -->\n\nA comment in the code');
    expect(fence.estado).toBe('falla');
    expect(fence.detalle).toContain(`${INDEX}, line ${line(END_OF_FENCE)}:`);
    const link = await evaluate('| [F03](', '| [F03]<!-- note -->(');
    expect(link.estado).toBe('falla');
    expect(link.detalle).toContain(`${INDEX}, line ${line('| [F03](')}:`);
  });
});
