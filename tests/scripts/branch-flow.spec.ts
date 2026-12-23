/**
 * ADR-0008 fixes the flow feature → develop → release → main, with hotfix/* as
 * the one other origin of a pull request to release or main. Any other origin
 * is refused by scripts/branch-flow.sh, which the CI job
 * «Branch flow» runs on every pull request. These tests feed it synthetic
 * pull_request events (the same variables the job passes through `env:`) and
 * check that ci.yml still wires it that way.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'branch-flow.sh');
const CI = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
const REPO = 'sedecim-com/Accounting';

interface SyntheticEvent {
  base: string;
  head: string;
  headRepo?: string;
}

function judge(event: SyntheticEvent) {
  const r = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      BASE_REF: event.base,
      HEAD_REF: event.head,
      BASE_REPO: REPO,
      HEAD_REPO: event.headRepo ?? REPO,
    },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe('scripts/branch-flow.sh judges a pull request by ADR-0008', () => {
  it.each([
    { base: 'release', head: 'develop' },
    { base: 'main', head: 'release' },
    { base: 'develop', head: 'claude/issue-1365-251' },
    { base: 'develop', head: 'release' },
    { base: 'main', head: 'hotfix/cfdi-total' },
    { base: 'release', head: 'hotfix/cfdi-total' },
    { base: 'develop', head: 'hotfix/cfdi-total' },
  ])('lets $head → $base through', (event) => {
    expect(judge(event).status).toBe(0);
  });

  it.each([
    { base: 'release', head: 'claude/issue-1365-251' },
    { base: 'release', head: 'main' },
    { base: 'release', head: 'claude/hotfix/cfdi-total' },
    { base: 'main', head: 'develop' },
    { base: 'main', head: 'claude/issue-1365-251' },
    { base: 'main', head: 'hotfix' },
    { base: 'main', head: 'hotfix/' },
    { base: 'main', head: 'hotfixes/cfdi-total' },
  ])('refuses $head → $base and cites ADR-0008', (event) => {
    const r = judge(event);
    expect(r.status).toBe(1);
    expect(r.out).toContain('ADR-0008');
    expect(r.out).toContain('docs/adr/0008-develop-release-branches.md');
    expect(r.out).toContain(event.head);
  });

  it('refuses a fork whose branch is merely named develop, release or hotfix/*', () => {
    expect(judge({ base: 'release', head: 'develop', headRepo: 'someone/Accounting' }).status).toBe(1);
    expect(judge({ base: 'main', head: 'release', headRepo: 'someone/Accounting' }).status).toBe(1);
    expect(judge({ base: 'main', head: 'hotfix/cfdi-total', headRepo: 'someone/Accounting' }).status).toBe(1);
  });

  it('fails closed outside a pull_request event', () => {
    const r = judge({ base: '', head: '' });
    expect(r.status).toBe(2);
  });
});

describe('ci.yml runs the branch-flow check on every pull request', () => {
  const job = CI.match(/^ {2}branch-flow:\n((?: {4}.*\n|\s*\n)+)/m)?.[1] ?? '';

  it('declares the job, on pull_request only, running the script', () => {
    expect(job).toContain('name: Branch flow');
    expect(job).toContain("if: github.event_name == 'pull_request'");
    expect(job).toMatch(/^\s+- run: bash scripts\/branch-flow\.sh$/m);
  });

  it('passes the refs through env:, never interpolated into the shell line', () => {
    expect(job).toContain('BASE_REF: ${{ github.event.pull_request.base.ref }}');
    expect(job).toContain('HEAD_REF: ${{ github.event.pull_request.head.ref }}');
    expect(job).toContain('BASE_REPO: ${{ github.event.pull_request.base.repo.full_name }}');
    expect(job).toContain('HEAD_REPO: ${{ github.event.pull_request.head.repo.full_name }}');
    expect(job).not.toMatch(/run: .*\$\{\{/);
  });
});
