import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { declaredSha, sourceSha } from '../../scripts/language/lanes/docs.js';
import { fencedLines, problemWith } from '../helpers/cli-invocations.js';

// ============================================================
// MNE-001-967 (#1080) · the release notes name only what exists.
//
// docs/releases/X.Y.Z.md is the body of the GitHub release, and the first
// thing a firm reads: with nobody from the project beside it, a task, a command
// or a page that is not there leaves it without an answer. It is English, with
// a Spanish twin. This spec holds, for every version:
//   1. every task and issue the notes name is in the backlog;
//   2. the twin carries the hash of its source, and the same tasks, issues and
//      commands;
//   3. every link works from the release page, where a relative one is dead;
//   4. no progress figure is written by hand: the notes point to plan:status.
// And for the version of package.json alone, because the notes of an older one
// describe a tree that is gone: its commands parse, and the files it links to
// at its own tag exist.
//
// MNE-001-963 · «La lista de cada corte» of docs/RUNBOOK.md, followed by hand
// at every cut with nobody running it in CI: what it names exists, its steps
// keep the order a cut depends on, and the two promotions are merge commits.
// ============================================================

const ROOT = path.resolve(__dirname, '../..');
const DIR = path.join(ROOT, 'docs/releases');
const REPOSITORY = 'https://github.com/sedecim-com/Accounting';
const VERSION = '1.0.0';

const readRepo = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
const unique = <T>(found: Iterable<T>): T[] => [...new Set(found)].sort();
const files = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => f.endsWith('.md')) : [];
const sources = files.filter((f) => !f.endsWith('.es.md'));

interface Task {
  id: string;
  issue?: number;
  priority?: string;
}
const { tasks } = JSON.parse(readRepo('docs/backlog/PRD-001.json')) as { tasks: Task[] };
const TASK = new Map(tasks.map((t) => [t.id, t]));
const ISSUES = new Set(tasks.map((t) => t.issue));

const tasksIn = (text: string): string[] => unique([...text.matchAll(/MNE-\d{3}-\d{3,}/g)].map((m) => m[0]));
const issuesIn = (text: string): number[] =>
  unique([...text.matchAll(/(?:#|\/issues\/|\/pull\/)(\d+)\b/g)].map((m) => Number(m[1])));

/** The tasks and issues a text names that the backlog does not hold. */
const unknownTo = (text: string): string[] => [
  ...tasksIn(text).filter((id) => !TASK.has(id)),
  ...issuesIn(text).filter((n) => !ISSUES.has(n)).map((n) => `#${n}`),
];

/** GitHub's anchor of a heading. */
const anchor = (heading: string): string =>
  heading.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s/g, '-');

function deadLinks(text: string): string[] {
  const anchors = [...text.matchAll(/^#+ (.+)$/gm)].map((m) => `#${anchor(m[1])}`);
  const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  return links.filter((to) => (to.startsWith('#') ? !anchors.includes(to) : !to.startsWith('https://')));
}

/** Every command the notes teach, in a sentence or in a block. */
const commandsIn = (text: string): string[] =>
  unique([
    ...[...text.matchAll(/`(mnemosine [^`]+)`/g)].map((m) => m[1]),
    ...fencedLines(text).flatMap(({ line }) => (/^\s*mnemosine /.test(line) ? [line.trim()] : [])),
  ]);

const PROGRESS = /\d+ (?:of|de) (?:the |los |las )?\d+|\d+ (?:tasks|issues|criteria|packages|tareas|criterios|paquetes)\b/gi;

describe('the release notes', () => {
  it(`has the notes of ${VERSION}`, () => {
    expect(sources).toContain(`${VERSION}.md`);
  });

  it('the checks of this spec see what they are for', () => {
    expect(unknownTo('MNE-001-638, MNE-001-9999, #1080 and /issues/999999')).toEqual(['MNE-001-9999', '#999999']);
    expect(deadLinks('## Before you go\n[a](#before-you-go) [b](#gone) [c](../x.md) [d](https://x)')).toEqual(['#gone', '../x.md']);
    expect('11 of 16 packages'.match(PROGRESS)).not.toBeNull();
  });

  it.each(files)('%s names only tasks and issues of the backlog', (file) => {
    const text = fs.readFileSync(path.join(DIR, file), 'utf8');
    expect(tasksIn(text).length).toBeGreaterThan(0);
    expect(unknownTo(text)).toEqual([]);
  });

  it.each(files)('%s links to nothing that is dead on the release page', (file) => {
    expect(deadLinks(fs.readFileSync(path.join(DIR, file), 'utf8'))).toEqual([]);
  });

  it.each(files)('%s writes no progress figure, and says which command gives them', (file) => {
    const text = fs.readFileSync(path.join(DIR, file), 'utf8');
    expect(text.match(PROGRESS) ?? []).toEqual([]);
    expect(text).toContain('`npm run plan:status`');
  });

  it.each(sources)('the Spanish twin of %s is up to date and says the same', (file) => {
    const twin = fs.readFileSync(path.join(DIR, file.replace(/\.md$/, '.es.md')), 'utf8');
    const text = fs.readFileSync(path.join(DIR, file), 'utf8');
    expect(declaredSha(twin)).toBe(sourceSha(path.join(DIR, file)));
    expect(tasksIn(twin)).toEqual(tasksIn(text));
    expect(issuesIn(twin)).toEqual(issuesIn(text));
    expect(commandsIn(twin)).toEqual(commandsIn(text));
    expect(fencedLines(twin).map((l) => l.line)).toEqual(fencedLines(text).map((l) => l.line));
  });
});

const current = (JSON.parse(readRepo('package.json')) as { version: string }).version.replace(/-.*$/, '');

describe.each(files.filter((f) => f.replace(/(\.es)?\.md$/, '') === current))('%s, the version of this tree', (file) => {
  const text = fs.readFileSync(path.join(DIR, file), 'utf8');

  it('every command parses against the shipped command tree', () => {
    const commands = commandsIn(text);
    expect(commands.length).toBeGreaterThan(10);
    expect(commands.flatMap((line) => (problemWith(line) ? [`${problemWith(line)}: ${line}`] : []))).toEqual([]);
  });

  it('every file it links to is linked at its own tag, and exists', () => {
    const blobs = [...text.matchAll(/https:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[^)\s]+/g)].map((m) => m[0]);
    const base = `${REPOSITORY}/blob/v${current}/`;
    expect(blobs.length).toBeGreaterThan(3);
    expect(blobs.filter((to) => !to.startsWith(base) || !fs.existsSync(path.join(ROOT, to.slice(base.length))))).toEqual([]);
  });

  it('every npm script and script file it names exists', () => {
    const { scripts } = JSON.parse(readRepo('package.json')) as { scripts: Record<string, string> };
    const npm = unique([...text.matchAll(/npm run ([a-z][\w:-]*)/g)].map((m) => m[1]));
    expect(npm.filter((name) => !(name in scripts))).toEqual([]);
    const named = unique([...text.matchAll(/\b(scripts\/[\w./-]*\w)/g)].map((m) => m[1]));
    expect(named).toContain('scripts/provision-roles.sql');
    expect(named.filter((name) => !fs.existsSync(path.join(ROOT, name)))).toEqual([]);
  });

  it('the tasks it lists as mandatory are Must in the backlog', () => {
    const rows = [...text.matchAll(/^\| (MNE-\d{3}-\d{3,}) \| \d/gm)].map((m) => m[1]);
    expect(rows).toContain('MNE-001-638');
    expect(rows.filter((id) => TASK.get(id)?.priority !== 'Must')).toEqual([]);
  });

  it('it names the dated maintenance the release was cut with', () => {
    expect(tasksIn(text)).toEqual(expect.arrayContaining(['MNE-001-425', 'MNE-001-450', 'MNE-001-637', 'MNE-001-638']));
  });
});

describe('docs/RUNBOOK.md, the list of every cut', () => {
  const runbook = readRepo('docs/RUNBOOK.md');
  const from = runbook.indexOf('### La lista de cada corte');
  const list = from < 0 ? '' : runbook.slice(from, runbook.indexOf('\n## ', from));
  const commands = fencedLines(list).map((l) => l.line);

  it('is numbered from 1, with nothing skipped', () => {
    const steps = [...list.matchAll(/^\*\*(\d+)\. /gm)].map((m) => Number(m[1]));
    expect(steps.length).toBeGreaterThan(5);
    expect(steps).toEqual(steps.map((_, i) => i + 1));
  });

  it('checks the candidate and rules on it before the tag, and publishes after it', () => {
    const order = [
      'SHA=$(git rev-parse origin/develop)',
      'npm run -s release:evidence -- "$SHA" --build',
      'La pasada de seguridad y el dictamen (MNE-001-975)',
      'compare/release...develop',
      'compare/main...release',
      'npx vitest run tests/supply/package-version.spec.ts\ngit push origin "v$VERSION"',
      'gh release create "v$VERSION" --verify-tag',
      'git rev-list --count "origin/main..$SHA"\ngh api',
    ];
    const at = order.map((step) => list.indexOf(step));
    expect(order.filter((_, i) => at[i] < 0)).toEqual([]);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it('has the owner merge both promotions with a merge commit, never squash or rebase', () => {
    expect(list).toMatch(/el owner lo fusiona con «Create a merge commit»\*\*, nunca con squash ni con rebase/);
    expect(list).toMatch(/el owner lo fusiona con commit de fusión/);
    expect(commands.filter((line) => /squash|rebase|--force|reset --hard/.test(line))).toEqual([]);
  });

  it('names every script, spec and workflow as it is in the tree', () => {
    const { scripts } = JSON.parse(readRepo('package.json')) as { scripts: Record<string, string> };
    const npm = unique([...list.matchAll(/npm run (?:-s )?([a-z][\w:-]*)/g)].map((m) => m[1]));
    expect(npm).toEqual(['release:evidence']);
    expect(npm.filter((name) => !(name in scripts))).toEqual([]);
    const named = [
      ...[...list.matchAll(/\b((?:scripts|tests)\/[\w./-]*\w)/g)].map((m) => m[1]),
      ...[...list.matchAll(/workflows\/([\w-]+\.yml)/g)].map((m) => `.github/workflows/${m[1]}`),
      ...[...list.matchAll(/\]\(((?!https:)[^)#]+)\)/g)].map((m) => path.join('docs', m[1])),
    ];
    expect(named).toContain('.github/workflows/release-sbom.yml');
    expect(named.filter((file) => !fs.existsSync(path.join(ROOT, file)))).toEqual([]);
  });
});
