/**
 * The version has one rule (MNE-001-966): the SemVer in package.json, which
 * `mnemosine --version` prints and a `v*` tag repeats. docs/RUNBOOK.md,
 * «Liberar una versión», says what candidates and versions are called and who
 * changes the number.
 *
 * The tag half only bites where the tags are: CI clones without them, so the
 * runbook asks for this spec on the tagged commit before the tag is pushed. The
 * synthetic repository below keeps that half checkable on every run.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');

interface Manifest {
  version: string;
  license?: string;
  private?: boolean;
  repository?: { type: string; url: string };
}
const PACKAGE = JSON.parse(read('package.json')) as Manifest;
const LOCK = JSON.parse(read('package-lock.json')) as Manifest & { packages: Record<string, Manifest> };

/** The expression semver.org publishes. */
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/** The `v*` tags on HEAD of `dir` that do not name `version`. */
function wrongTags(dir: string, version: string): string[] {
  return execFileSync('git', ['tag', '--points-at', 'HEAD', '--list', 'v*'], { cwd: dir, encoding: 'utf8' })
    .split('\n')
    .filter((tag) => tag !== '' && tag !== `v${version}`);
}

const scratches: string[] = [];
afterEach(() => {
  for (const dir of scratches.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function taggedRepo(...tags: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'package-version-'));
  scratches.push(dir);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.com', ...args], { cwd: dir });
  git('init', '--quiet');
  git('commit', '--quiet', '--allow-empty', '-m', 'x');
  for (const tag of tags) git('tag', tag);
  return dir;
}

describe('the version of the package', () => {
  it('is a valid SemVer, the same in the lock', () => {
    expect(PACKAGE.version).toMatch(SEMVER);
    expect(LOCK.version).toBe(PACKAGE.version);
    expect(LOCK.packages[''].version).toBe(PACKAGE.version);
  });

  it('equals the v* tag HEAD carries, when it carries one', () => {
    expect(wrongTags(ROOT, PACKAGE.version)).toEqual([]);
  });

  it('would catch a tag that says something else', () => {
    expect(wrongTags(taggedRepo('v1.0.0'), '1.0.0')).toEqual([]);
    expect(wrongTags(taggedRepo('nightly'), '1.0.0')).toEqual([]);
    expect(wrongTags(taggedRepo('v1.0.0'), '1.0.0-rc.1')).toEqual(['v1.0.0']);
    expect(wrongTags(taggedRepo('v1.0.0-rc.1', 'v1.0.0'), '1.0.0')).toEqual(['v1.0.0-rc.1']);
  });

  it('is what `mnemosine --version` prints', { timeout: 60_000 }, () => {
    const r = spawnSync(
      process.execPath,
      [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'src', 'cli', 'mnemosine.ts'), '--version'],
      { encoding: 'utf8', timeout: 55_000 }
    );
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(PACKAGE.version);
  });
});

describe('what the package declares about itself', () => {
  it('carries the license of LICENSE, in the lock too', () => {
    expect(read('LICENSE')).toMatch(/Apache License\s+Version 2\.0/);
    expect(PACKAGE.license).toBe('Apache-2.0');
    expect(LOCK.packages[''].license).toBe('Apache-2.0');
  });

  it('names its repository and cannot be published to npm by accident', () => {
    expect(PACKAGE.repository).toEqual({ type: 'git', url: 'git+https://github.com/sedecim-com/Accounting.git' });
    expect(PACKAGE.private).toBe(true);
  });
});

describe('docs/RUNBOOK.md, «Liberar una versión»', () => {
  const section = read('docs/RUNBOOK.md').split(/^## /m).find((s) => s.startsWith('Liberar una versión')) ?? '';

  it('names the candidates, the version, and the pull request that changes the number', () => {
    expect(section).toContain('1.0.0-rc.N');
    expect(section).toContain('`v1.0.0`, sobre `main`');
    expect(section).toContain('PR propio contra `develop`');
    expect(section).toContain('npm version 1.0.0-rc.1 --no-git-tag-version');
  });
});
