import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// EVERY PRODUCTION DEPENDENCY HAS AN IMPORTER, OR SAYS WHY IT IS DECLARED
// (MNE-001-663, #606).
//
// `soap`, `bullmq` and `kysely` sat in `dependencies` with nothing importing
// them. They were not free: Dependabot moved them every week, and `soap` alone
// brought `axios` and `follow-redirects` into the production tree, the second
// with three high advisories (#585). A package the product does not load is a
// supply-chain cost with no return, and a false line in the stack.
//
// So each package under `dependencies` must be imported by some file under
// src/ (a `from`, `export … from`, side-effect `import`, `import()` or
// `require()` of the package or one of its subpaths), or carry an entry in
// EXCEPTIONS below saying what it is declared for. The list is kept honest
// from both ends: an entry for a package that is no longer declared, or that
// has an importer now, fails as well.
//
// A require whose specifier is built at runtime does not show here; the
// `build` gate (scripts/smoke-dist.sh) starts the built binary for that.
// ============================================================

const ROOT = join(__dirname, '..', '..');

/** Declared without an importer under src/, and why. Keep it short. */
const EXCEPTIONS: Readonly<Record<string, string>> = {
  '@types/node-forge':
    'Types for node-forge, which src/ imports; the compiler reads them and nothing imports them by name.',
};

const SOURCE = /\.(ts|tsx|js|mjs|cjs)$/;

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(full));
    else if (SOURCE.test(e.name)) out.push(full);
  }
  return out;
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** A load of `pkg` or `pkg/<subpath>`, in any of the forms the compiler or Node resolves. */
const loads = (pkg: string): RegExp =>
  new RegExp(
    String.raw`(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)(['"])` +
      escape(pkg) +
      String.raw`(?:/[^'"]*)?\1`,
    'm'
  );

const declared = Object.keys(
  (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')) as { dependencies?: Record<string, string> })
    .dependencies ?? {}
).sort();
const texts = sources(join(ROOT, 'src')).map((f) => readFileSync(f, 'utf-8'));
const imported = (pkg: string): boolean => {
  const re = loads(pkg);
  return texts.some((t) => re.test(t));
};

describe('production dependencies', () => {
  it('reads a non-empty dependencies list and a non-empty src/ tree', () => {
    expect(declared.length).toBeGreaterThan(10);
    expect(texts.length).toBeGreaterThan(100);
  });

  it('each one is imported under src/ or listed as an exception with its reason', () => {
    const orphans = declared.filter((pkg) => !imported(pkg) && !(pkg in EXCEPTIONS));
    expect(orphans).toEqual([]);
  });

  it('each exception is still declared, still has no importer, and says why', () => {
    for (const [pkg, why] of Object.entries(EXCEPTIONS)) {
      expect(declared, `${pkg} is listed as an exception but no longer declared`).toContain(pkg);
      expect(imported(pkg), `${pkg} is listed as an exception but src/ imports it`).toBe(false);
      expect(why.trim().length, `${pkg} needs a reason`).toBeGreaterThan(20);
    }
  });

  it('the matcher sees every form of load and nothing else', () => {
    const re = (src: string): boolean => loads('soap').test(src);
    expect(re("import soap from 'soap';")).toBe(true);
    expect(re('import { createClientAsync } from "soap";')).toBe(true);
    expect(re("export { Client } from 'soap/lib/client';")).toBe(true);
    expect(re("import 'soap';")).toBe(true);
    expect(re("const m = await import('soap');")).toBe(true);
    expect(re("const m = require( 'soap' );")).toBe(true);
    expect(re("import x from 'soap-extra';")).toBe(false);
    expect(re("import x from '@scope/soap';")).toBe(false);
    expect(re('// a soap envelope, http://schemas.xmlsoap.org/soap/envelope/')).toBe(false);
  });
});
