import { describe, expect, it } from 'vitest';
import { commandCitations, type CliNode } from '../../src/plan/criteria/e5-1.js';

// The heuristics behind `messages-cite-live-commands` (#300), on a toy tree:
// which `mnemosyne …` mentions are invocations to check and which are prose.
const node = (name: string, children: CliNode[] = [], args = 0, aliases: string[] = []): CliNode => ({
  name: () => name,
  aliases: () => aliases,
  commands: children,
  registeredArguments: Array.from({ length: args }),
});

const root = node('mnemosyne', [
  node('pending', [node('define', [], 2, ['definir']), node('reopen', [], 1)], 0, ['pendientes']),
  node('review'),
  node('close'),
]);

const scan = (code: string) => commandCitations('x.ts', code, root);

describe('commandCitations', () => {
  it('flags a verb a live menu does not have', () => {
    expect(scan("const m = 'run `mnemosyne pending " + "resolve x`';").dead).toEqual([
      'mnemosyne pending resolve',
    ]);
  });

  it('accepts live paths, their aliases and their arguments', () => {
    const r = scan("const m = '`mnemosyne pending define x 1` or `mnemosyne pendientes definir x`';");
    expect(r).toEqual({ live: 2, dead: [] });
  });

  it('flags an extra word after an argument-less leaf only when it is shaped like a command', () => {
    expect(scan("const m = 'Recházalo con `mnemosyne review " + "reject abc`';").dead).toEqual([
      'mnemosyne review reject',
    ]);
    expect(scan("const m = 'mnemosyne close the month first';").dead).toEqual([]);
  });

  it('flags an unknown family in backticks or with a flag, and leaves prose alone', () => {
    expect(scan("const m = 'Cárgalo con mnemosyne inpc import --file <f>';").dead).toEqual(['mnemosyne inpc']);
    expect(scan("const m = 'mnemosyne does not transmit to the SAT';").dead).toEqual([]);
  });

  it('leaves alone a citation that declares itself absent', () => {
    expect(scan("const m = '`mnemosyne inpc import`, que todavía no existe, es el comando';").dead).toEqual([]);
  });

  it('reads template literals and ignores comments', () => {
    const code = [
      '// `mnemosyne pending ' + 'resolve x` in a comment is history',
      'const k = 1;',
      "const m = `${k} \\`mnemosyne review " + "reject ${k}\\``;",
    ].join('\n');
    expect(scan(code).dead).toEqual(['mnemosyne review reject']);
  });
});
