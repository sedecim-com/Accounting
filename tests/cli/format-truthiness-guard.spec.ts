import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ts from 'typescript';

// ============================================================
// MNE-001-676 (#780) · `opts.format` is never tested for truth alone.
//
// `withOutput` declares `--format` with a default of 'table', so
// `opts.format` is never undefined: `if (opts.json || opts.output ||
// opts.format)` always takes the machine branch, and the text written for
// a person below it never prints. Five leaves carried that test until this
// tranche; `receipt show` (MNE-001-549) was the sixth.
//
// The scan reads the syntax tree, not the text, so a comment that quotes
// the old shape (as `ap-command.ts` does) is not a finding. The one truth
// test allowed is `opts.format && <a comparison of opts.format>`, the
// `receipt show` shape, because the comparison is what decides.
// ============================================================

const SRC_CLI = path.join(__dirname, '..', '..', 'src', 'cli');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) return sources(full);
    return d.name.endsWith('.ts') && !d.name.endsWith('.d.ts') ? [full] : [];
  });
}

const isOptsFormat = (n: ts.Node): boolean => {
  const e = skipParens(n);
  return ts.isPropertyAccessExpression(e) && e.name.text === 'format' && ts.isIdentifier(e.expression) && e.expression.text === 'opts';
};

function skipParens(n: ts.Node): ts.Node {
  let e = n;
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  return e;
}

const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
]);

const comparesFormat = (n: ts.Node): boolean => {
  const e = skipParens(n);
  return ts.isBinaryExpression(e) && COMPARISONS.has(e.operatorToken.kind) && (isOptsFormat(e.left) || isOptsFormat(e.right));
};

/** Whether this `opts.format` is read only as true or false. */
function testedForTruth(node: ts.Node): boolean {
  let child: ts.Node = node;
  let parent = node.parent;
  while (parent && ts.isParenthesizedExpression(parent)) {
    child = parent;
    parent = parent.parent;
  }
  if (!parent) return false;
  if (ts.isPrefixUnaryExpression(parent)) return parent.operator === ts.SyntaxKind.ExclamationToken;
  if (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) return parent.expression === child;
  if (ts.isConditionalExpression(parent)) return parent.condition === child;
  if (ts.isBinaryExpression(parent)) {
    const op = parent.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) return !(parent.left === child && comparesFormat(parent.right));
    return op === ts.SyntaxKind.BarBarToken;
  }
  return false;
}

function findings(file: string): string[] {
  const text = fs.readFileSync(file, 'utf-8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (isOptsFormat(n) && ts.isPropertyAccessExpression(n) && testedForTruth(n)) {
      const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
      out.push(`${path.relative(path.join(SRC_CLI, '..', '..'), file)}:${line + 1}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const check = (code: string): string[] => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmt-guard-'));
  const file = path.join(dir, 'probe.ts');
  fs.writeFileSync(file, code);
  try {
    return findings(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe('the guard itself', () => {
  it('flags the truth tests that left the text for a person dead', () => {
    expect(check('if (opts.json || opts.output || opts.format) {}')).toHaveLength(1);
    expect(check('if (opts.format) {}')).toHaveLength(1);
    expect(check('const x = !opts.format;')).toHaveLength(1);
    expect(check('const x = opts.format ? 1 : 2;')).toHaveLength(1);
    expect(check('const x = opts.format && render();')).toHaveLength(1);
  });

  it('lets a comparison, a default or a plain read through', () => {
    expect(check("if (opts.json || (opts.format && opts.format !== 'table')) {}")).toEqual([]);
    expect(check("if ((opts.format ?? 'table') === 'table') {}")).toEqual([]);
    expect(check("const f = opts.json ? 'json' : (opts.format ?? 'table');")).toEqual([]);
    expect(check('call({ value: opts.format });')).toEqual([]);
    expect(check('// if (opts.json || opts.output || opts.format)')).toEqual([]);
  });
});

describe('src/cli', () => {
  it('tests no opts.format for truth alone', () => {
    expect(sources(SRC_CLI).flatMap(findings)).toEqual([]);
  });
});
