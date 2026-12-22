/**
 * The delivery history is judged on `release` and `main` too (MNE-001-965).
 *
 * Work lands on `develop` and reaches `main` inside two promotion merges
 * (ADR-0008). The first-parent line of `main` is then the old `main` plus those
 * merges, so `--check` went green there without having looked at one PR of the
 * version. Each case builds a synthetic repository with the three branches and
 * runs the real script in it: what is under test is the walk over git, and a
 * mocked walk would prove nothing.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isPromotion } from '../../scripts/historial-estado.js';

const ROOT = path.resolve(__dirname, '..', '..');
const TSX = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const scratches: string[] = [];
afterEach(() => {
  for (const dir of scratches.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const row = (pr: number): string => `| [#${pr}](https://github.com/sedecim-com/Accounting/pull/${pr}) | x |`;

class SyntheticRepo {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-promotions-'));
  /** Long past the grace period, and one day apart so the order is never a tie. */
  private day = Date.parse('2026-01-01T12:00:00Z');

  constructor() {
    scratches.push(this.dir);
    for (const rel of ['scripts/historial-estado.ts', 'scripts/lib/exit-when-drained.ts']) {
      fs.mkdirSync(path.dirname(path.join(this.dir, rel)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, rel), path.join(this.dir, rel));
    }
    fs.mkdirSync(path.join(this.dir, 'docs'));
    this.git('init', '--quiet', '--initial-branch=main');
    this.commit('The baseline, straight to main');
    this.commit('Work from before the branches (#1)');
    this.git('branch', 'develop');
    this.git('branch', 'release');
  }

  git(...args: string[]): string {
    const at = new Date(this.day).toISOString();
    const identity = { GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@example.com', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@example.com' };
    return execFileSync('git', args, {
      cwd: this.dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: this.dir,
        GIT_CONFIG_NOSYSTEM: '1',
        ...identity,
        GIT_AUTHOR_DATE: at,
        GIT_COMMITTER_DATE: at,
      },
    });
  }

  commit(subject: string): void {
    this.day += 86_400_000;
    this.git('commit', '--quiet', '--allow-empty', '-m', subject);
  }

  /** Merges `head` into `base` with a merge commit, as a promotion is merged. */
  merge(base: string, head: string, subject: string): void {
    this.day += 86_400_000;
    this.git('checkout', '--quiet', base);
    this.git('merge', '--quiet', '--no-ff', '-m', subject, head);
  }

  /** Writes the document with these rows and its census, then checks it. */
  check(rows: number[]): { status: number | null; stdout: string; stderr: string } {
    const doc = path.join(this.dir, 'docs', 'HISTORY.md');
    fs.writeFileSync(
      doc,
      `<!-- HISTORIAL-GENERADO:INICIO -->\n<!-- HISTORIAL-GENERADO:FIN -->\n${rows.map(row).join('\n')}\n`
    );
    expect(this.run().status).toBe(0);
    return this.run('--check');
  }

  private run(...args: string[]): { status: number | null; stdout: string; stderr: string } {
    return spawnSync(process.execPath, [TSX, path.join(this.dir, 'scripts', 'historial-estado.ts'), ...args], {
      cwd: this.dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
  }
}

/** #2 lands on develop, #3 promotes it to release and #4 promotes release to main. */
function promoted(): SyntheticRepo {
  const repo = new SyntheticRepo();
  repo.git('checkout', '--quiet', 'develop');
  repo.commit('A piece of the version (#2)');
  repo.merge('release', 'develop', 'Merge pull request #3 from sedecim-com/develop');
  repo.merge('main', 'release', 'Merge pull request #4 from sedecim-com/release');
  return repo;
}

describe('historial-estado --check over the three branches', { timeout: 120_000 }, () => {
  it('goes red on main for a PR promoted without its row, and names it', () => {
    const r = promoted().check([1, 3, 4]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^ {2}#2 /m);
    expect(r.stderr).not.toMatch(/^ {2}#[134] /m);
  });

  it('goes green on main once the PR has its row', () => {
    const repo = promoted();
    const r = repo.check([1, 2, 3, 4]);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    // The one direct commit is the baseline: no line is counted twice.
    expect(fs.readFileSync(path.join(repo.dir, 'docs', 'HISTORY.md'), 'utf8')).toContain('**1** commits directos');
  });

  it('asks a row for each promotion PR as well', () => {
    const r = promoted().check([1, 2]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^ {2}#3 /m);
    expect(r.stderr).toMatch(/^ {2}#4 /m);
  });

  it('looks from release too, one promotion away from develop', () => {
    const repo = promoted();
    repo.git('checkout', '--quiet', 'release');
    const r = repo.check([1, 3]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^ {2}#2 /m);
  });

  it('judges a promotion PR on the merge GitHub makes for its own CI run', () => {
    const repo = new SyntheticRepo();
    repo.git('checkout', '--quiet', 'develop');
    repo.commit('A piece of the version (#2)');
    repo.merge('release', 'develop', 'Merge 1b47d1c into 5fbb272');
    const r = repo.check([1]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^ {2}#2 /m);
  });

  it('leaves the commits of a work PR alone when it entered with a merge commit', () => {
    const repo = new SyntheticRepo();
    repo.git('checkout', '--quiet', '-b', 'claude/work', 'develop');
    repo.commit('Half of the work');
    repo.commit('A fix that names another PR (#99)');
    repo.merge('develop', 'claude/work', 'Merge pull request #2 from sedecim-com/claude/work');
    const r = repo.check([1, 2]);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});

describe('isPromotion', () => {
  it('goes by the head branch when the subject names it', () => {
    expect(isPromotion('Merge pull request #3 from sedecim-com/develop', null)).toBe(true);
    expect(isPromotion('Merge pull request #4 from sedecim-com/release', null)).toBe(true);
    expect(isPromotion('Merge pull request #5 from sedecim-com/claude/develop', 7)).toBe(false);
  });

  it('goes by the second parent when no head is named', () => {
    expect(isPromotion('Release 1.0.0 (#4)', 3)).toBe(true);
    expect(isPromotion('Merge 1b47d1c into 5fbb272', null)).toBe(false);
  });
});

describe('what the document says about where work lands', () => {
  it('names develop in its generated block', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'HISTORY.md'), 'utf8');
    const block = doc.slice(doc.indexOf('HISTORIAL-GENERADO:INICIO'), doc.indexOf('HISTORIAL-GENERADO:FIN'));
    expect(block).toContain('fusionado a `develop`');
  });
});
