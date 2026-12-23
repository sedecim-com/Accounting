/**
 * The release evidence of scripts/release-evidence.ts (MNE-001-973): its format,
 * fixed with a synthetic run, and its one promise, that a piece nobody could
 * check never reads as fine. No network, no database: the readers hand over
 * plain data and these tests hand over the same.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ANEXO24_FINDING,
  ANEXO24_MANUAL,
  assess,
  CI_PIECES,
  exitCodeOf,
  MONTH_SPEC,
  openMustTasks,
  parseAudit,
  render,
  type CheckRun,
  type Inputs,
  type Piece,
} from '../../scripts/release-evidence.js';

const ROOT = path.resolve(__dirname, '..', '..');
const COMMIT = 'a'.repeat(40);

const run = (name: string, over: Partial<CheckRun> = {}): CheckRun => ({
  name,
  status: 'completed',
  conclusion: 'success',
  html_url: `https://github.com/x/y/actions/runs/1/job/${name.length}`,
  app: { slug: 'github-actions' },
  ...over,
});
const allGreen = (): CheckRun[] => CI_PIECES.map((p) => run(p.job));

/** A run where everything this script can check is fine. */
const clean = (over: Partial<Inputs> = {}): Inputs => ({
  commit: COMMIT,
  version: '1.0.0-rc.1',
  repository: 'x/y',
  measuredOn: '2026-12-22',
  checks: { ok: true, value: allGreen() },
  monthSpec: true,
  anexo24Names: true,
  plan: { ok: true, value: [{ id: 'E1.1', green: 9, total: 9, red: [] }] },
  build: { ok: true, value: { passed: true } },
  audit: { ok: true, value: [] },
  openMust: { ok: true, value: [] },
  ...over,
});

const pieceOf = (inputs: Inputs, name: string): Piece => {
  const piece = assess(inputs).find((p) => p.name.startsWith(name));
  if (!piece) throw new Error(`no piece called ${name}`);
  return piece;
};

describe('the report of a synthetic candidate', () => {
  it('names the red packages, what failed, what is missing and what is the owner’s', () => {
    const report = render(
      clean({
        checks: {
          ok: true,
          value: allGreen().map((c) =>
            c.name === 'Ensayo de restauración' ? { ...c, conclusion: 'failure' } : c
          ),
        },
        plan: {
          ok: true,
          value: [
            { id: 'E1.1', green: 9, total: 9, red: [] },
            { id: 'E4.2', green: 5, total: 6, red: ['One query layer for the reports'] },
          ],
        },
        build: { ok: false, why: 'the gate was skipped: psql is not installed' },
        audit: { ok: true, value: [{ name: 'node-forge', severity: 'low' }] },
        openMust: { ok: true, value: ['MNE-001-963', 'MNE-001-975'] },
      })
    );
    expect(report).toBe(`## Release evidence: 1.0.0-rc.1 at \`${COMMIT}\`

Read on 2026-12-22 with \`scripts/release-evidence.ts\`.

| Piece | State | What was seen | Evidence |
|---|---|---|---|
| Plan board (plan:status) | **open** | 1 of 2 packages green; red: E4.2 | \`npm run plan:status\` |
| Plan gate (required packages and floor) | **passed** | «Estado del plan» passed | [CI run](https://github.com/x/y/actions/runs/1/job/15) |
| The month's spec | **passed** | «Integración contra Postgres» passed | [CI run](https://github.com/x/y/actions/runs/1/job/27) |
| Restore rehearsal | **failed** | «Ensayo de restauración» ended in failure | [CI run](https://github.com/x/y/actions/runs/1/job/22) |
| Tenant isolation | **passed** | «Aislamiento por inquilino» passed | [CI run](https://github.com/x/y/actions/runs/1/job/25) |
| Built binary (MNE-001-970) | **missing** | the gate was skipped: psql is not installed | \`scripts/verify.sh --only build\` |
| Production dependencies | **failed** | 1 vulnerable: node-forge (low) | \`npm audit --omit=dev\` |
| Anexo 24 file names (MNE-001-1190) | **passed** | read against the SAT technical document: it names the ZIP, and does not name the XML inside, which keeps the name of the ZIP with .XML | [manual](https://github.com/x/y/blob/${COMMIT}/src/ai/docs/mexico-cfdi.md) |
| Must tasks of the backlog | **open** | 2 open, listed below | [backlog](https://github.com/x/y/blob/${COMMIT}/docs/backlog/PRD-001.md) |

### Red plan packages

- **E4.2**, 5 of 6 criteria green:
  - One query layer for the reports

### Open Must tasks

MNE-001-963, MNE-001-975

### The owner's (a cargo del dueño)

Not checked here, and not counted as done:

- [ ] The classifier eval with a real key. The CI job «Eval del clasificador» is green without a key, having measured nothing.
- [ ] A month of the owner's own data.

**Not complete:** 2 failed (Restore rehearsal; Production dependencies), 1 missing (Built binary (MNE-001-970)), 2 open (Plan board (plan:status); Must tasks of the backlog).
`);
  });

  it('says so when every piece passed, and still leaves the owner’s two unticked', () => {
    const report = render(clean());
    expect(assess(clean()).map((p) => p.state)).toEqual(Array(9).fill('passed'));
    expect(report).toContain('**Every piece above passed.**');
    expect(report.match(/^- \[ \] /gm)).toHaveLength(2);
    expect(report).not.toContain('- [x]');
  });
});

describe('what could not be checked never reads as fine', () => {
  const why = 'no network';

  it('with no network every CI piece is missing, with the reason and the command to run', () => {
    const inputs = clean({ checks: { ok: false, why } });
    for (const { name, command } of CI_PIECES) {
      const piece = pieceOf(inputs, name);
      expect(piece.state).toBe('missing');
      expect(piece.evidence).toContain(command);
    }
    expect(render(inputs)).toContain(`\nCI could not be read: ${why}\n`);
    expect(exitCodeOf(assess(inputs))).toBe(1);
  });

  it('nor does a local piece that did not run', () => {
    const nothing = { ok: false, why } as const;
    const states = assess(clean({ plan: nothing, build: nothing, audit: nothing, openMust: nothing }));
    expect(states.filter((p) => p.state === 'missing')).toHaveLength(4);
    expect(pieceOf(clean({ plan: { ok: true, value: [] } }), 'Plan board').state).toBe('missing');
  });

  it.each([
    ['no run at all', []],
    ['still running', [run('Aislamiento por inquilino', { status: 'in_progress', conclusion: null })]],
    ['skipped', [run('Aislamiento por inquilino', { conclusion: 'skipped' })]],
    ['cancelled', [run('Aislamiento por inquilino', { conclusion: 'cancelled' })]],
    ['posted by another app', [run('Aislamiento por inquilino', { app: { slug: 'someone-else' } })]],
  ])('nor does a CI job that was: %s', (_case, value) => {
    expect(pieceOf(clean({ checks: { ok: true, value } }), 'Tenant isolation').state).toBe('missing');
  });

  it('one failed run of a job outweighs a green one', () => {
    const value = [run('Aislamiento por inquilino'), run('Aislamiento por inquilino', { conclusion: 'timed_out' })];
    expect(pieceOf(clean({ checks: { ok: true, value } }), 'Tenant isolation').state).toBe('failed');
  });

  it('a green integration job says nothing of a month spec the commit does not hold', () => {
    expect(pieceOf(clean({ monthSpec: false }), "The month's spec").state).toBe('missing');
  });

  it('nor do the Anexo 24 names, in a commit whose manual does not say what the SAT document names', () => {
    const inputs = clean({ anexo24Names: false });
    expect(pieceOf(inputs, 'Anexo 24 file names').state).toBe('missing');
    expect(exitCodeOf(assess(inputs))).toBe(1);
  });

  it('open packages and open tasks do not fail the command; a failed gate does', () => {
    const open = clean({ openMust: { ok: true, value: ['MNE-001-963'] } });
    expect(exitCodeOf(assess(open))).toBe(0);
    expect(exitCodeOf(assess(clean({ build: { ok: true, value: { passed: false } } })))).toBe(1);
  });
});

describe('the readers', () => {
  it('an audit that could not reach the registry is not a clean audit', () => {
    expect(parseAudit('{"message":"request to https://registry.npmjs.org failed","error":{}}')).toEqual({
      ok: false,
      why: 'npm audit did not finish: request to https://registry.npmjs.org failed',
    });
    expect(parseAudit('').ok).toBe(false);
    expect(parseAudit('{"vulnerabilities":{},"metadata":{"vulnerabilities":{"total":0}}}')).toEqual({ ok: true, value: [] });
  });

  it('lists the open Must tasks, decisions included, and nothing else', () => {
    const tasks = [
      { id: 'A', priority: 'Must', status: 'open' },
      { id: 'B', priority: 'Must', status: 'done' },
      { id: 'C', priority: 'Should', status: 'open' },
      { id: 'D', priority: 'Must', status: 'open', type: 'decision' },
    ];
    expect(openMustTasks(JSON.stringify({ tasks }))).toEqual(['A', 'D']);
  });
});

describe('what the script counts on in the repository', () => {
  it('each job it asks CI for is a job of ci.yml, by that name', () => {
    const ci = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    for (const { job } of CI_PIECES) expect(ci).toContain(`\n    name: ${job}\n`);
  });

  it('the manual says what the SAT document leaves unnamed, in the words the script looks for', () => {
    expect(fs.readFileSync(path.join(ROOT, ANEXO24_MANUAL), 'utf8')).toContain(ANEXO24_FINDING);
  });

  it('the month’s spec is where it says', () => {
    expect(fs.existsSync(path.join(ROOT, MONTH_SPEC))).toBe(true);
  });
});
