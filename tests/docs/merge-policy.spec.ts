import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(resolve(path), 'utf8');
const rules = read('.github/CODEOWNERS').split('\n')
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'))
  .map((line) => line.split(/\s+/));

const reservedPaths = [
  '/AGENTS.md',
  '/.github/CODEOWNERS',
  '/.github/workflows/',
  '/docs/ROUTING.md',
  '/src/services/fiscal-credentials/',
  '/src/services/vault/',
];

describe('experimental merge policy', () => {
  it('reserves exactly six existing root paths, each owned only by vic2099', () => {
    expect(rules.map(([path]) => path).sort()).toEqual([...reservedPaths].sort());
    for (const [path, ...owners] of rules) {
      expect(owners, path).toEqual(['@vic2099']);
      const stat = statSync(resolve(`.${path}`));
      expect(path.endsWith('/') ? stat.isDirectory() : stat.isFile(), path).toBe(true);
    }
  });

  it('limits this policy to testing and requires tightening it before real data or credentials', () => {
    const routing = read('docs/ROUTING.md');
    expect(routing).toMatch(/etapa de pruebas.*`lifecycle: experimental`/i);
    expect(routing).toMatch(/endurecer.*antes de usar datos o credenciales reales/i);
  });

  it('defaults to A2 and does not require owner approval for D3 or D4 by difficulty alone', () => {
    const routing = read('docs/ROUTING.md');
    expect(routing).toMatch(/^\| \*\*A2 .*valor por omisión/im);
    for (const difficulty of ['D3', 'D4']) {
      const row = routing.split('\n').find((line) => line.startsWith(`| **${difficulty}**`));
      expect(row?.split('|').at(-2)?.trim()).toBe('Según las rutas del PR');
    }
  });

  it('requires exact-HEAD CI and warden review, and marks only reserved changes for owner merge', () => {
    const routing = read('docs/ROUTING.md');
    expect(routing).toMatch(/Auto-merge.*fuera de las rutas reservadas.*CI.*warden\/review.*HEAD exacto/);
    expect(routing).toMatch(/Aprobación y fusión humana.*Sólo si.*ruta reservada.*APPROVE.*@vic2099/);
    expect(routing).toMatch(/FUSION-HUMANA.*ruta reservada.*warden\/review.*pending.*APPROVE.*@vic2099/);
    expect([...routing.matchAll(/^- `(\/\S+)`$/gm)].map((match) => match[1]).sort())
      .toEqual([...reservedPaths].sort());
    for (const doc of ['docs/PROCESS.md', 'CONTRIBUTING.md']) {
      expect(read(doc)).toContain('FUSION-HUMANA');
      expect(read(doc)).not.toMatch(/riesgos? reservados?|D1–D2\s*\/\s*A1–A2|D3–D4\s*\/\s*A3/);
    }
  });
});
