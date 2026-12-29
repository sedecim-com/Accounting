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

// Required status contexts from the branch rules, not all jobs in ci.yml.
const requiredCiChecks = [
  'Tipos',
  'Pruebas unitarias',
  'Integración contra Postgres',
  'Aislamiento por inquilino',
  'Estado del plan',
  'Lint',
  'Commit subjects',
  'Branch flow',
  'Ensayo de restauración',
];

const contributionGuides = ['CONTRIBUTING.md', 'docs/wiki/Como-contribuir.md'];
const prose = (path: string): string => read(path).split(/\n\s*\n/)
  .map((paragraph) => paragraph.replace(/\s+/g, ' ')).join('\n');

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

  it.each(contributionGuides)('%s describes synthetic-only testing and the transition guard', (path) => {
    const guide = prose(path);
    expect(guide).toMatch(/sólo (?:se trabaja con|usa) datos y credenciales sintéticos/i);
    expect(guide).toMatch(/endurecer.*antes de usar datos o credenciales reales/i);
    expect(guide).not.toMatch(/lleva contabilidad de contribuyentes reales/i);
  });

  it.each(contributionGuides)('%s describes the exact-HEAD gates for both merge paths', (path) => {
    const guide = prose(path);
    expect(guide).toMatch(/A2.*valor por omisión/);
    expect(guide).toMatch(/fuera de las seis rutas.*auto-merge.*warden\/review.*HEAD exacto/i);
    expect(guide).toMatch(/sólo si el diff toca.*FUSION-HUMANA.*APPROVE.*@vic2099.*ese HEAD.*fusión manual.*sin auto-merge/i);
  });

  it('documents all nine blocking CI contexts separately from warden/review', () => {
    const wikiCi = read('docs/wiki/Pruebas-y-CI.md');
    const requiredSection = wikiCi.split(/^## /m).find((section) =>
      section.startsWith('Los nueve checks obligatorios de CI')) ?? '';
    const wikiChecks = [...requiredSection.matchAll(/^\| \*\*(.+?)\*\* \|.*\|$/gm)]
      .map((match) => match[1]);
    expect(wikiChecks.sort()).toEqual([...requiredCiChecks].sort());
    for (const path of ['docs/ROUTING.md', 'docs/PROCESS.md', ...contributionGuides, 'docs/wiki/Pruebas-y-CI.md']) {
      const guide = prose(path);
      expect(guide, path).toMatch(/(?:9|nueve) checks.*warden\/review/i);
      expect(guide, path).not.toMatch(/dejan pasar el botón|(?:nombra|sólo) \*\*cinco\*\*/i);
    }
    const contributing = prose('CONTRIBUTING.md');
    for (const check of requiredCiChecks) expect(contributing).toContain(`**${check}**`);
    expect(prose('docs/wiki/Como-contribuir.md'))
      .toMatch(/Para fusionar.*nueve checks.*warden\/review.*\[\[Pruebas-y-CI\]\]/);
  });
});

// The wiki is published outside the repository, so it links by URL. Those URLs
// must name the contribution branch: main still carries the previous policy.
describe('governance links in the contribution wiki pages', () => {
  const pages = ['docs/wiki/Como-contribuir.md', 'docs/wiki/Pruebas-y-CI.md'];
  const governance = [
    '.github/CODEOWNERS',
    '.github/workflows/ci.yml',
    'CONTRIBUTING.md',
    'docs/ROUTING.md',
  ];
  const links = pages.flatMap((page) => [...read(page).matchAll(
    /https:\/\/github\.com\/sedecim-com\/Accounting\/blob\/([^/\s)]+)\/([^\s)#]+)(?:#([^\s)]+))?/g,
  )].map(([url, ref, path, anchor]) => ({ page, url, ref, path, anchor })))
    .filter(({ path }) => governance.includes(path));
  const slug = (heading: string): string => heading.toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-');

  it('points every governance link at develop, with a target and anchor that exist', () => {
    expect([...new Set(links.map(({ path }) => path))].sort()).toEqual(governance);
    for (const { page, url, ref, path, anchor } of links) {
      expect(ref, `${page}: ${url}`).toBe('develop');
      expect(statSync(resolve(path)).isFile(), url).toBe(true);
      if (anchor) {
        const headings = [...read(path).matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1]));
        expect(headings, url).toContain(decodeURIComponent(anchor));
      }
    }
  });

  // CODEOWNERS and ROUTING contents are asserted above on these same files.
  it('links a workflow that declares all nine required checks', () => {
    const targets = links.filter(({ path }) => path.endsWith('ci.yml'));
    expect(targets.length).toBeGreaterThan(0);
    for (const { path } of targets) {
      const jobs = [...read(path).matchAll(/^ {4}name: (.+)$/gm)].map((m) => m[1].trim());
      expect(jobs).toEqual(expect.arrayContaining(requiredCiChecks));
    }
  });
});
