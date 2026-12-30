import fs from 'node:fs';
import path from 'node:path';
import type { Router } from 'express';
import ts from 'typescript';
import { MONTAJES_FUERA_DE_V1, MONTAJES_V1 } from '../../../src/api/rest/montajes.js';

// ============================================================
// THE ROUTES AS THEY ARE WRITTEN.
//
// The risk census walks the mounted Express stack, which knows the chain and
// not what a handler's body does. What a handler throws or reads is only in
// its source, so this reads the source and names each route by the paths it is
// mounted at. A route written in a form it cannot read is an error, never a
// route that goes uncounted.
// ============================================================

const ROUTES_DIR = path.resolve(__dirname, '../../../src/api/rest/routes');
const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete']);

export interface WrittenRoute {
  file: string;
  source: ts.SourceFile;
  method: string;
  /** Every path the route answers at: a router can be mounted more than once. */
  paths: string[];
  /** The middlewares and the handler, as written. */
  chain: ts.Expression[];
}

export function* walk(node: ts.Node): Generator<ts.Node> {
  yield node;
  for (const child of node.getChildren()) yield* walk(child);
}

export const parse = (file: string, text: string): ts.SourceFile =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);

/** The `router.<verb>(path, ...chain)` calls of one source file, at the given mount prefixes. */
export function routesOf(source: ts.SourceFile, prefixes: readonly string[]): WrittenRoute[] {
  const found: WrittenRoute[] = [];
  for (const node of walk(source)) {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) continue;
    if (node.expression.expression.getText() !== 'router') continue;
    const method = node.expression.name.text;
    // A guard of the whole router is not a route; one that read the query string would be a parameter of all of them.
    if (method === 'use' && !/\bquery\b/.test(node.getText())) continue;
    const [route, ...chain] = node.arguments;
    if (!VERBS.has(method) || !route || !ts.isStringLiteral(route)) {
      throw new Error(`${source.fileName}: router.${method}(${route?.getText() ?? ''}) is a form this reader does not know`);
    }
    const paths = prefixes.map((p) => `${p}${route.text === '/' ? '' : route.text}`);
    found.push({ file: source.fileName, source, method, paths, chain });
  }
  return found;
}

/** Every route of src/api/rest/routes, by asking each file which mounted router it exports. */
export async function writtenRoutes(): Promise<WrittenRoute[]> {
  const mounts: Array<readonly [string, Router]> = [
    ...MONTAJES_V1.map(([suffix, router]) => [`/v1${suffix}`, router] as const),
    ...MONTAJES_FUERA_DE_V1,
  ];
  const all: WrittenRoute[] = [];
  for (const file of fs.readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.ts'))) {
    const module = (await import(path.join(ROUTES_DIR, file))) as { default?: Router };
    const prefixes = mounts.filter(([, router]) => router === module.default).map(([prefix]) => prefix);
    if (prefixes.length === 0) throw new Error(`${file} exports no mounted router`);
    all.push(...routesOf(parse(file, fs.readFileSync(path.join(ROUTES_DIR, file), 'utf8')), prefixes));
  }
  return all;
}
