import * as path from 'node:path';
import * as ts from 'typescript';
import { existe, fuentes, leer, RAIZ, routersBeforeAuth, rutaDe, tableHasEntity, TENANT_TABLE_ROUTES } from './shared.js';

// ============================================================
// THE BY-ID ROUTE SCANNER (MNE-001-283).
//
// `scanWriteRoutes` asks whether a route that writes hands its validated
// entity to the call it makes. This one asks the other half, of every route
// whose path carries an id, the reads included: does the SQL that finds the
// row carry the entity? The entity of such a route is the ROW's, so naming it
// in the route proves nothing until the statement that reads the row by its id
// is bounded by it.
//
// So the walk follows the id. It starts at `req.params.<x>` in the handler and
// looks at the FIRST call that takes it to the database, going into the
// functions of the repository the id is handed to:
//
//   · `requireByIdInScope`, `findByIdInScope`: bounded, by construction;
//   · a `query(…)`: bounded when its SQL filters by `entity_id`, or splices one
//     of the scope fragments: the generic one of `scope.ts`, or the payroll
//     path of a run, which holds no `entity_id`. The tenant column alone
//     does not count: it is the wider axis.
//
// The first one and not all of them: once a bounded read answered for the id,
// a later statement by the same id (the lines of an entry, the re-read after a
// write) reaches nothing the first one did not allow.
//
// In the handler, the call must also RECEIVE `req.entityId`. A call this walk
// cannot follow is reported, never absolved.
//
// Every file is read through the seam, so the mutants reach it.
// ============================================================

/** What the first database call that takes the id does with it. */
type Verdict = { kind: 'scoped' } | { kind: 'unscoped'; why: string } | { kind: 'none' };
const NONE: Verdict = { kind: 'none' };
const SCOPED: Verdict = { kind: 'scoped' };

/** How a function names the id: a parameter, or a property of one. */
type Names = ReadonlySet<string>;

const SCOPED_READS = new Set(['requireByIdInScope', 'findByIdInScope']);
const SCOPE_FRAGMENT = /\b(?:condicionDeAlcance|alcanceDeCorrida|corridaEnEntidad|periodoEnEntidad|reciboEnEntidad)\b/;
const ENTITY_FILTER = /\bentity_id\s*(?:=|IN\b)|=\s*(?:\w+\.)?entity_id\b/i;
const MAX_DEPTH = 6;

type Body = ts.Node;
interface Fn {
  file: string;
  params: readonly ts.ParameterDeclaration[];
  body: Body;
}

function* walk(n: ts.Node): Generator<ts.Node> {
  yield n;
  for (const child of n.getChildren()) yield* walk(child);
}

const isFunction = (n: ts.Node | undefined): n is ts.ArrowFunction | ts.FunctionExpression =>
  n !== undefined && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));

/** One parsed file: its functions, its methods and where its imports come from. */
interface Module {
  sf: ts.SourceFile;
  functions: Map<string, Fn>;
  methods: Map<string, Fn>;
  imports: Map<string, { file: string; name: string }>;
}

class Tree {
  private readonly modules = new Map<string, Module | null>();

  /** `rel` is repository-relative; a file that does not exist is null. */
  module(rel: string): Module | null {
    const known = this.modules.get(rel);
    if (known !== undefined) return known;
    const parsed = existe(rel) ? this.parse(rel) : null;
    this.modules.set(rel, parsed);
    return parsed;
  }

  private parse(rel: string): Module {
    const sf = ts.createSourceFile(rel, leer(rutaDe(rel)), ts.ScriptTarget.Latest, true);
    const m: Module = { sf, functions: new Map(), methods: new Map(), imports: new Map() };
    const add = (name: string, f: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression): void => {
      if (f.body) m.functions.set(name, { file: rel, params: f.parameters, body: f.body });
    };
    for (const st of sf.statements) {
      if (ts.isFunctionDeclaration(st) && st.name) add(st.name.text, st);
      if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && isFunction(d.initializer)) add(d.name.text, d.initializer);
        }
      }
      if (ts.isClassDeclaration(st)) {
        for (const member of st.members) {
          if (ts.isMethodDeclaration(member) && member.body && ts.isIdentifier(member.name)) {
            m.methods.set(member.name.text, { file: rel, params: member.parameters, body: member.body });
          }
        }
      }
      const source = (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) ? st.moduleSpecifier : undefined;
      if (!source || !ts.isStringLiteral(source) || !source.text.startsWith('.')) continue;
      const file = path.posix.join(path.posix.dirname(rel), source.text).replace(/\.js$/, '.ts');
      const named = ts.isImportDeclaration(st) ? st.importClause?.namedBindings : (st as ts.ExportDeclaration).exportClause;
      if (named && (ts.isNamedImports(named) || ts.isNamedExports(named))) {
        for (const e of named.elements) m.imports.set(e.name.text, { file, name: (e.propertyName ?? e.name).text });
      }
    }
    return m;
  }

  /** The function a name means in `rel`, through imports and re-exports. */
  function(rel: string, name: string, hops = 0): Fn | null {
    const m = this.module(rel);
    if (!m || hops > MAX_DEPTH) return null;
    const own = m.functions.get(name);
    if (own) return own;
    const from = m.imports.get(name);
    return from ? this.function(from.file, from.name, hops + 1) : null;
  }

  /** A method by name: of this file's own classes, or of the classes it imports. */
  method(rel: string, name: string): Fn | null {
    const m = this.module(rel);
    if (!m) return null;
    const own = m.methods.get(name);
    if (own) return own;
    for (const { file } of m.imports.values()) {
      const theirs = this.module(file)?.methods.get(name);
      if (theirs) return theirs;
    }
    return null;
  }
}

/** Does this node carry the id, under any of the names it has here? */
function mentions(n: ts.Node, names: Names): boolean {
  for (const x of walk(n)) {
    if (ts.isPropertyAccessExpression(x) && names.has(x.getText())) return true;
    if (ts.isIdentifier(x) && names.has(x.text)) {
      // `other.id` is not the local `id`, and `{ id: x }` names a key.
      if (ts.isPropertyAccessExpression(x.parent) && x.parent.name === x) continue;
      if (ts.isPropertyAssignment(x.parent) && x.parent.name === x) continue;
      return true;
    }
  }
  return false;
}

/** Every `const x = …` of a body, to follow a value one name back. */
function bindings(body: Body): Map<string, ts.Expression> {
  const bound = new Map<string, ts.Expression>();
  for (const x of walk(body)) {
    if (ts.isVariableDeclaration(x) && ts.isIdentifier(x.name) && x.initializer) bound.set(x.name.text, x.initializer);
  }
  return bound;
}

const unwrap = (n: ts.Expression): ts.Expression => {
  let e = n;
  while (ts.isAsExpression(e) || ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
  return e;
};

/** `list.push(…)`: the list, when it is a plain name. A dynamic UPDATE carries its values this way. */
function pushedInto(x: ts.Node): string | null {
  return ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && x.expression.name.text === 'push' &&
    ts.isIdentifier(x.expression.expression) ? x.expression.expression.text : null;
}

/** The names the id takes inside `body`: the given ones, a plain alias, or the list it is pushed into. */
function withAliases(body: Body, names: Names): Names {
  const all = new Set(names);
  for (const x of walk(body)) {
    const list = pushedInto(x);
    if (list !== null && (x as ts.CallExpression).arguments.some((a) => all.has(unwrap(a).getText()))) all.add(list);
    if (!ts.isVariableDeclaration(x) || !x.initializer) continue;
    const from = unwrap(x.initializer);
    if (ts.isIdentifier(x.name) && all.has(from.getText())) all.add(x.name.text);
    if (ts.isObjectBindingPattern(x.name)) {
      for (const el of x.name.elements) {
        if (all.has(`${from.getText()}.${(el.propertyName ?? el.name).getText()}`)) all.add(el.name.getText());
      }
    }
  }
  return all;
}

/** Is this SQL argument bounded by the entity? Comments of the SQL say nothing. */
function sqlIsScoped(sql: ts.Expression, bound: Map<string, ts.Expression>, hops = 0): boolean {
  for (const x of walk(sql)) {
    if (ts.isStringLiteralLike(x) || ts.isTemplateHead(x) || ts.isTemplateMiddle(x) || ts.isTemplateTail(x)) {
      if (ENTITY_FILTER.test(x.text.replace(/--[^\n]*/g, ''))) return true;
    }
    if (ts.isIdentifier(x)) {
      if (SCOPE_FRAGMENT.test(x.text)) return true;
      const init = bound.get(x.text);
      if (init !== undefined && hops < 3 && sqlIsScoped(init, bound, hops + 1)) return true;
    }
  }
  return false;
}

/** The names a callee gives to the id it is handed. */
function namesInCallee(call: ts.CallExpression, callee: Fn, names: Names): Names {
  const theirs = new Set<string>();
  call.arguments.forEach((arg, i) => {
    const param = callee.params[i];
    if (!param || !mentions(arg, names)) return;
    const obj = unwrap(arg);
    if (!ts.isObjectLiteralExpression(obj)) {
      if (ts.isIdentifier(param.name)) theirs.add(param.name.text);
      return;
    }
    for (const p of obj.properties) {
      if (!p.name || !mentions(ts.isPropertyAssignment(p) ? p.initializer : p, names)) continue;
      const key = p.name.getText();
      if (ts.isIdentifier(param.name)) theirs.add(`${param.name.text}.${key}`);
      else for (const el of param.name.elements) {
        if (ts.isBindingElement(el) && (el.propertyName ?? el.name).getText() === key) theirs.add(el.name.getText());
      }
    }
  });
  return theirs;
}

function verdictOf(call: ts.CallExpression, file: string, names: Names, bound: Map<string, ts.Expression>, tree: Tree, depth: number): Verdict {
  if (!call.arguments.some((a) => mentions(a, names))) return NONE;
  const isMember = ts.isPropertyAccessExpression(call.expression);
  const name = ts.isPropertyAccessExpression(call.expression)
    ? call.expression.name.text
    : ts.isIdentifier(call.expression) ? call.expression.text : '';
  if (SCOPED_READS.has(name)) return SCOPED;
  if (name === 'query') {
    return sqlIsScoped(call.arguments[0], bound)
      ? SCOPED
      : { kind: 'unscoped', why: `${file} reads the row by its id with no entity in the SQL` };
  }
  const callee = isMember ? tree.method(file, name) : tree.function(file, name);
  if (!callee) return NONE;
  if (depth >= MAX_DEPTH) return { kind: 'unscoped', why: `${file} ${name}() is too deep to follow` };
  const theirs = namesInCallee(call, callee, names);
  return theirs.size === 0 ? NONE : firstRead(callee, theirs, tree, depth + 1);
}

/** The first call of a body that takes the id to the database, and what it says. */
function firstRead(fn: Fn, given: Names, tree: Tree, depth: number): Verdict {
  const names = withAliases(fn.body, given);
  const bound = bindings(fn.body);
  for (const x of walk(fn.body)) {
    if (!ts.isCallExpression(x)) continue;
    const v = verdictOf(x, fn.file, names, bound, tree, depth);
    if (v.kind !== 'none') return v;
  }
  return NONE;
}

const isEntityOfRequest = (n: ts.Node): boolean => {
  for (const x of walk(n)) if (ts.isPropertyAccessExpression(x) && x.getText() === 'req.entityId') return true;
  return false;
};

export interface ByIdRouteScan {
  /** Routes with an id in their path that reach a row by it. */
  reviewed: number;
  findings: Array<{ route: string; issue: string }>;
}

export function scanByIdRoutes(): ByIdRouteScan {
  const tree = new Tree();
  const findings: ByIdRouteScan['findings'] = [];
  const public_ = routersBeforeAuth();
  let reviewed = 0;

  for (const abs of fuentes('src/api/rest/routes')) {
    const rel = path.relative(RAIZ, abs).split(path.sep).join('/');
    const base = path.basename(abs);
    // No session, so no entity to bound by: what they serve is public by design.
    if (public_.has(base)) continue;
    const m = tree.module(rel)!;

    for (const n of walk(m.sf)) {
      if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) continue;
      if (n.expression.expression.getText() !== 'router') continue;
      const [first] = n.arguments;
      if (!first || !ts.isStringLiteralLike(first)) continue;
      // A year or a provider in the path is a key the caller knows, not a row's id.
      const params = [...first.text.matchAll(/:(\w+)/g)].map((p) => p[1]).filter((p) => /(?:^|_)id$|Id$/.test(p));
      if (params.length === 0) continue;
      const route = `${base} ${n.expression.name.text.toUpperCase()} ${first.text}`;

      const table = TENANT_TABLE_ROUTES[route];
      if (table !== undefined) {
        if (tableHasEntity(table)) findings.push({ route, issue: `exempt as a tenant table, and «${table}» reaches an entity` });
        continue;
      }

      // `asyncHandler(fn)`, or a wrapper of the file that hands the handler
      // more than (req, res): what it adds carries the entity if it does.
      const last = n.arguments[n.arguments.length - 1];
      const wrapper = ts.isCallExpression(last) ? last : undefined;
      const handler = wrapper ? wrapper.arguments[wrapper.arguments.length - 1] : last;
      if (!isFunction(handler)) {
        findings.push({ route, issue: 'a handler this criterion cannot read' });
        continue;
      }
      const localCarries = (name: string, seen = new Set<string>()): boolean => {
        const f = m.functions.get(name);
        if (!f || seen.has(name)) return false;
        seen.add(name);
        if (isEntityOfRequest(f.body)) return true;
        for (const x of walk(f.body)) {
          if (ts.isCallExpression(x) && ts.isIdentifier(x.expression) && localCarries(x.expression.text, seen)) return true;
        }
        return false;
      };
      const extra = new Set<string>();
      if (wrapper && ts.isIdentifier(wrapper.expression) && localCarries(wrapper.expression.text)) {
        for (const p of handler.parameters.slice(2)) extra.add(p.name.getText());
      }

      const names = withAliases(handler.body, new Set(params.map((p) => `req.params.${p}`)));
      const bound = bindings(handler.body);
      for (const x of walk(handler.body)) {
        const list = pushedInto(x);
        if (list !== null && (x as ts.CallExpression).arguments.some(isEntityOfRequest)) extra.add(list);
      }
      const carries = (arg: ts.Node, hops = 0): boolean => {
        if (isEntityOfRequest(arg)) return true;
        for (const x of walk(arg)) {
          if (ts.isCallExpression(x) && ts.isIdentifier(x.expression) && localCarries(x.expression.text)) return true;
          if (!ts.isIdentifier(x)) continue;
          if (extra.has(x.text)) return true;
          const init = bound.get(x.text);
          if (init !== undefined && hops < 3 && carries(init, hops + 1)) return true;
        }
        return false;
      };

      let followed = false;
      const handedTo: string[] = [];
      for (const x of walk(handler.body)) {
        if (!ts.isCallExpression(x)) continue;
        if (x.arguments.some((a) => names.has(unwrap(a).getText()))) handedTo.push(x.expression.getText());
        const v = verdictOf(x, rel, names, bound, tree, 0);
        if (v.kind === 'none') continue;
        reviewed += 1;
        followed = true;
        const callee = x.expression.getText();
        if (v.kind === 'unscoped') findings.push({ route, issue: v.why });
        else if (!(ts.isIdentifier(x.expression) && localCarries(x.expression.text)) && !x.arguments.some((a) => carries(a))) {
          findings.push({ route, issue: `${callee}() does not receive the entity of the request` });
        }
        break;
      }
      // The id went somewhere and no statement was found: that is not an absolution.
      if (!followed && handedTo.length > 0) {
        findings.push({ route, issue: `this scan cannot follow the id into ${handedTo.join(', ')}` });
      }
    }
  }
  return { reviewed, findings };
}
