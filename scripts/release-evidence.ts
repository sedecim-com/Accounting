/**
 * Prints what was checked on one commit, for the release pull request and the
 * release notes (MNE-001-973, #1080).
 *
 *   npm run release:evidence                         the evidence of HEAD
 *   npm run release:evidence -- <commit> --build     and the built-binary gate, run here
 *
 * Exit code: 0 when no piece is failed or missing, 1 when one is, 2 on a bad
 * argument. Open plan packages and open Must tasks are listed and do not count
 * as failures: releasing with them is the owner's decision.
 *
 * WHAT IT READS, and where from:
 *   - CI, over GitHub's REST API with `gh api`: the check runs of the commit.
 *     Only GitHub Actions' own count; anybody's app can post a check with the
 *     same name.
 *   - this checkout: the plan board, `npm audit --omit=dev` and, with --build,
 *     scripts/verify.sh --only build. A local run speaks for a commit only when
 *     HEAD is that commit and nothing is modified, so otherwise they are missing.
 *   - git: the version, the backlog and what the manual says of the Anexo 24
 *     file names, as they are in the commit.
 *
 * A PIECE THAT COULD NOT BE READ IS MISSING, NEVER FINE. No network, a job that
 * was skipped or is still running, a gate that did not run: each is printed as
 * missing, with its reason and the command that would fill it. What no machine
 * here can check is listed as the owner's.
 *
 * READ-ONLY: it changes no tracked file and writes nothing to GitHub. The plan
 * board creates and drops its own ephemeral databases, as plan:status always
 * does. --build is a flag because that gate replaces dist/, which git ignores.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { exitWhenDrained } from './lib/exit-when-drained.js';

const ROOT = path.resolve(__dirname, '..');
export const MONTH_SPEC = 'tests/integration/mvp-month-end-to-end.int.spec.ts';
const BACKLOG = 'docs/backlog/PRD-001';
/** Where the SAT texts that name the Anexo 24 files are quoted, and the sentence that says what they leave open. */
export const ANEXO24_MANUAL = 'src/ai/docs/mexico-cfdi.md';
export const ANEXO24_FINDING = 'NOT SETTLED: the name of the XML inside the ZIP.';

/** A value, or the reason there is none. There is no third case to forget. */
export type Reading<T> = { ok: true; value: T } | { ok: false; why: string };

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  app: { slug: string } | null;
}

export interface PlanPackage {
  id: string;
  green: number;
  total: number;
  /** What is not green, each with its reason. Empty when the package is closed. */
  red: string[];
}

export interface Inputs {
  commit: string;
  version: string;
  repository: string;
  measuredOn: string;
  checks: Reading<CheckRun[]>;
  /** Whether the commit holds the month's spec: without it, a green CI job says nothing about it. */
  monthSpec: boolean;
  /** Whether the commit's manual still says that the SAT document names the ZIP and not the XML inside (MNE-001-1190). */
  anexo24Names: boolean;
  plan: Reading<PlanPackage[]>;
  build: Reading<{ passed: boolean }>;
  audit: Reading<{ name: string; severity: string }[]>;
  openMust: Reading<string[]>;
}

export type State = 'passed' | 'open' | 'failed' | 'missing';

export interface Piece {
  name: string;
  state: State;
  seen: string;
  /** The CI run, or the local command whose output this is. */
  evidence: string;
}

/** The pieces CI answers for: the job by its name in ci.yml, and how to run the same thing here. */
export const CI_PIECES = [
  {
    name: 'Plan gate (required packages and floor)',
    job: 'Estado del plan',
    command: 'scripts/verify.sh --only plan',
  },
  {
    name: "The month's spec",
    job: 'Integración contra Postgres',
    spec: MONTH_SPEC,
    command: `npx vitest run --config vitest.integration.config.ts ${MONTH_SPEC}`,
  },
  { name: 'Restore rehearsal', job: 'Ensayo de restauración', command: 'scripts/verify.sh --only restore' },
  { name: 'Tenant isolation', job: 'Aislamiento por inquilino', command: 'scripts/verify-isolation.sh' },
] as const;

const PLAN = 'npm run plan:status';
const BUILD = 'scripts/verify.sh --only build';
const AUDIT = 'npm audit --omit=dev';

/** Conclusions that say the job ran and did not pass. The rest, but success, say it did not run to the end. */
const FAILED = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);

/**
 * One CI job on the commit. The same job may have run more than once (a push
 * and a pull request): all of them have to have passed.
 */
function fromCi(piece: (typeof CI_PIECES)[number], checks: Reading<CheckRun[]>): Piece {
  const { name, job, command } = piece;
  const missing = (seen: string, evidence = `\`${command}\``): Piece => ({ name, state: 'missing', seen, evidence });
  if (!checks.ok) return missing('CI could not be read (reason below)');

  const runs = checks.value.filter((c) => c.name === job && c.app?.slug === 'github-actions');
  if (runs.length === 0) return missing(`the CI job «${job}» has no run on this commit`);
  const link = (run: CheckRun): string => `[CI run](${run.html_url})`;

  const failed = runs.find((c) => FAILED.has(c.conclusion ?? ''));
  if (failed) return { name, state: 'failed', seen: `«${job}» ended in ${failed.conclusion}`, evidence: link(failed) };
  const unfinished = runs.find((c) => c.status !== 'completed' || c.conclusion !== 'success');
  if (unfinished) {
    const how = unfinished.status === 'completed' ? `ended as ${unfinished.conclusion}` : `is ${unfinished.status}`;
    return missing(`«${job}» ${how}, so it proves nothing yet`, link(unfinished));
  }
  return { name, state: 'passed', seen: `«${job}» passed`, evidence: link(runs[0]) };
}

/** Every piece, in the order the report prints them. */
export function assess(inputs: Inputs): Piece[] {
  const local = (name: string, command: string, state: State, seen: string): Piece => ({
    name,
    state,
    seen,
    evidence: `\`${command}\``,
  });
  const ci = CI_PIECES.map((piece) =>
    'spec' in piece && !inputs.monthSpec
      ? local(piece.name, piece.command, 'missing', `the commit has no ${MONTH_SPEC}`)
      : fromCi(piece, inputs.checks)
  );

  const { plan, build, audit, openMust } = inputs;
  const board = ((): Piece => {
    const name = 'Plan board (plan:status)';
    if (!plan.ok) return local(name, PLAN, 'missing', plan.why);
    // An empty board has no red package, and it has not judged anything either.
    if (plan.value.length === 0) return local(name, PLAN, 'missing', 'the board evaluated no package');
    const red = plan.value.filter((p) => p.red.length > 0);
    const closed = `${plan.value.length - red.length} of ${plan.value.length} packages green`;
    return red.length === 0
      ? local(name, PLAN, 'passed', closed)
      : local(name, PLAN, 'open', `${closed}; red: ${red.map((p) => p.id).join(', ')}`);
  })();
  const binary = ((): Piece => {
    const name = 'Built binary (MNE-001-970)';
    if (!build.ok) return local(name, BUILD, 'missing', build.why);
    return build.value.passed
      ? local(name, BUILD, 'passed', 'built clean, and the binary started on a database of its own')
      : local(name, BUILD, 'failed', 'the gate failed; its log is in .agent-logs/build.log');
  })();
  const dependencies = ((): Piece => {
    const name = 'Production dependencies';
    if (!audit.ok) return local(name, AUDIT, 'missing', audit.why);
    return audit.value.length === 0
      ? local(name, AUDIT, 'passed', 'no known vulnerability')
      : local(
          name,
          AUDIT,
          'failed',
          `${audit.value.length} vulnerable: ${audit.value.map((v) => `${v.name} (${v.severity})`).join(', ')}`
        );
  })();
  const anexo24 = ((): Piece => {
    const name = 'Anexo 24 file names (MNE-001-1190)';
    const evidence = `[manual](https://github.com/${inputs.repository}/blob/${inputs.commit}/${ANEXO24_MANUAL})`;
    return inputs.anexo24Names
      ? {
          name,
          state: 'passed',
          seen: 'read against the SAT technical document: it names the ZIP, and does not name the XML inside, which keeps the name of the ZIP with .XML',
          evidence,
        }
      : { name, state: 'missing', seen: 'the manual of this commit does not say what the SAT document names', evidence };
  })();
  const must = ((): Piece => {
    const name = 'Must tasks of the backlog';
    const evidence = `[backlog](https://github.com/${inputs.repository}/blob/${inputs.commit}/${BACKLOG}.md)`;
    if (!openMust.ok) return { name, state: 'missing', seen: openMust.why, evidence };
    return openMust.value.length === 0
      ? { name, state: 'passed', seen: 'none open', evidence }
      : { name, state: 'open', seen: `${openMust.value.length} open, listed below`, evidence };
  })();

  return [board, ...ci, binary, dependencies, anexo24, must];
}

/** The report, in Markdown: it is pasted into a pull request and into the release notes. */
export function render(inputs: Inputs): string {
  const pieces = assess(inputs);
  const cell = (text: string): string => text.replace(/\s+/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
  const named = (state: State): string[] => pieces.filter((p) => p.state === state).map((p) => p.name);
  const l: string[] = [
    `## Release evidence: ${inputs.version} at \`${inputs.commit}\``,
    '',
    `Read on ${inputs.measuredOn} with \`scripts/release-evidence.ts\`.`,
    '',
    '| Piece | State | What was seen | Evidence |',
    '|---|---|---|---|',
    ...pieces.map((p) => `| ${p.name} | **${p.state}** | ${cell(p.seen)} | ${p.evidence} |`),
    '',
  ];

  // Once, under the table: it is the same reason for every CI row.
  if (!inputs.checks.ok) l.push(`CI could not be read: ${cell(inputs.checks.why)}`, '');

  const red = inputs.plan.ok ? inputs.plan.value.filter((p) => p.red.length > 0) : [];
  if (red.length > 0) {
    l.push('### Red plan packages', '');
    for (const p of red) {
      l.push(`- **${p.id}**, ${p.green} of ${p.total} criteria green:`);
      for (const criterion of p.red) l.push(`  - ${criterion}`);
    }
    l.push('');
  }
  if (inputs.openMust.ok && inputs.openMust.value.length > 0) {
    l.push('### Open Must tasks', '', inputs.openMust.value.join(', '), '');
  }

  l.push(
    "### The owner's (a cargo del dueño)",
    '',
    'Not checked here, and not counted as done:',
    '',
    '- [ ] The classifier eval with a real key. The CI job «Eval del clasificador» is green without a key, having measured nothing.',
    "- [ ] A month of the owner's own data.",
    ''
  );

  const gaps = (['failed', 'missing', 'open'] as const)
    .filter((state) => named(state).length > 0)
    .map((state) => `${named(state).length} ${state} (${named(state).join('; ')})`);
  l.push(
    gaps.length === 0
      ? "**Every piece above passed.** The owner's two are still theirs to confirm."
      : `**Not complete:** ${gaps.join(', ')}.`
  );
  return `${l.join('\n')}\n`;
}

/** 1 when a piece failed or is missing: the evidence does not hold the release yet. */
export const exitCodeOf = (pieces: Piece[]): number =>
  pieces.some((p) => p.state === 'failed' || p.state === 'missing') ? 1 : 0;

// ---- Reading: everything below touches git, the network or the checkout ----

const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

/** A reader's value, or its error's first line as the reason. */
function attempt<T>(read: () => T): Reading<T> {
  try {
    return { ok: true, value: read() };
  } catch (error) {
    const { message, stderr } = error as Error & { stderr?: string | Buffer };
    const text = stderr?.toString().trim() || message;
    return { ok: false, why: text.split('\n')[0] };
  }
}

function readChecks(repository: string, commit: string): Reading<CheckRun[]> {
  return attempt(() => {
    const runs: CheckRun[] = [];
    for (let page = 1; ; page++) {
      const body = execFileSync(
        'gh',
        ['api', `repos/${repository}/commits/${commit}/check-runs?per_page=100&page=${page}`],
        { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      const batch = JSON.parse(body) as { total_count: number; check_runs: CheckRun[] };
      runs.push(...batch.check_runs);
      if (batch.check_runs.length === 0 || runs.length >= batch.total_count) return runs;
    }
  });
}

/** Why a local run would not speak for `commit`, or null when it does. */
function notThisTree(commit: string): string | null {
  const head = git('rev-parse', 'HEAD').trim();
  if (head !== commit) return `not run: this checkout is at ${head.slice(0, 10)}, not at the commit`;
  return git('status', '--porcelain').trim() === '' ? null : 'not run: this checkout has uncommitted changes';
}

async function readPlan(): Promise<Reading<PlanPackage[]>> {
  try {
    const { evaluar: evaluateBoard } = await import('../src/plan/status.js');
    const packages = await evaluateBoard();
    return {
      ok: true,
      value: packages.map((p) => {
        const red = p.evaluaciones.filter((e) => e.resultado.estado !== 'ok');
        return {
          id: p.id,
          green: p.evaluaciones.length - red.length,
          total: p.evaluaciones.length,
          red: red.map((e) =>
            e.resultado.estado === 'falla' ? e.criterio.enunciado : `${e.criterio.enunciado} (not evaluated: ${e.resultado.detalle})`
          ),
        };
      }),
    };
  } catch (error) {
    return { ok: false, why: `the board did not run: ${(error as Error).message.split('\n')[0]}` };
  }
}

function readBuild(): Reading<{ passed: boolean }> {
  const r = spawnSync('bash', ['scripts/verify.sh', '--only', 'build'], { cwd: ROOT, encoding: 'utf8' });
  // verify.sh exits 0 when it SKIPS a gate, so its line decides and not its code.
  const line = /^(ok|FAIL|SKIP) +build +(.*)$/m.exec(r.stdout ?? '');
  if (line === null) return { ok: false, why: `the gate did not run: ${(r.stderr ?? '').trim().split('\n')[0]}` };
  if (line[1] === 'SKIP') return { ok: false, why: `the gate was skipped: ${line[2]}` };
  return { ok: true, value: { passed: line[1] === 'ok' && r.status === 0 } };
}

/** npm's JSON answer. An audit that could not reach the registry has no count, and is not a clean one. */
export function parseAudit(stdout: string): Reading<{ name: string; severity: string }[]> {
  const read = attempt(() => JSON.parse(stdout) as {
    vulnerabilities?: Record<string, { severity: string }>;
    metadata?: { vulnerabilities?: { total?: number } };
    message?: string;
  });
  if (!read.ok) return { ok: false, why: 'npm audit gave no readable answer' };
  const { vulnerabilities, metadata, message } = read.value;
  if (vulnerabilities === undefined || typeof metadata?.vulnerabilities?.total !== 'number') {
    return { ok: false, why: `npm audit did not finish: ${message ?? 'no count in its answer'}` };
  }
  return { ok: true, value: Object.entries(vulnerabilities).map(([name, v]) => ({ name, severity: v.severity })) };
}

/**
 * The ids only: some of these tasks belong to issues whose content stays in the
 * private channel of SECURITY.md, and this text is pasted in public.
 */
export function openMustTasks(backlogJson: string): string[] {
  const { tasks } = JSON.parse(backlogJson) as { tasks: { id: string; priority: string; status: string }[] };
  return tasks.filter((t) => t.priority === 'Must' && t.status === 'open').map((t) => t.id);
}

async function main(argv: string[]): Promise<number> {
  const build = argv.includes('--build');
  const rest = argv.filter((a) => a !== '--build');
  const resolved = attempt(() => git('rev-parse', '--verify', '--quiet', '--end-of-options', `${rest[0] ?? 'HEAD'}^{commit}`).trim());
  if (rest.length > 1 || rest.some((a) => a.startsWith('-')) || !resolved.ok) {
    process.stderr.write(`Usage: npm run release:evidence -- [<commit>] [--build]\nNot a commit here: ${rest.join(' ') || 'HEAD'}\n`);
    return 2;
  }
  const commit = resolved.value;
  const { repository } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    repository: { url: string };
  };
  const slug = /github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/.exec(repository.url)?.[1] ?? '';
  const elsewhere = notThisTree(commit);
  const here = <T>(read: () => T): T | { ok: false; why: string } => (elsewhere === null ? read() : { ok: false, why: elsewhere });

  const manual = attempt(() => git('show', `${commit}:${ANEXO24_MANUAL}`));
  const inputs: Inputs = {
    commit,
    version: (JSON.parse(git('show', `${commit}:package.json`)) as { version: string }).version,
    repository: slug,
    measuredOn: new Date().toISOString().slice(0, 10),
    checks: readChecks(slug, commit),
    monthSpec: attempt(() => git('cat-file', '-e', `${commit}:${MONTH_SPEC}`)).ok,
    anexo24Names: manual.ok && manual.value.includes(ANEXO24_FINDING),
    plan: await here(readPlan),
    build: here(() => (build ? readBuild() : { ok: false, why: 'not run: --build runs it, and replaces dist/' })),
    audit: here(() =>
      parseAudit(spawnSync('npm', ['audit', '--omit=dev', '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 }).stdout ?? '')
    ),
    openMust: attempt(() => openMustTasks(git('show', `${commit}:${BACKLOG}.json`))),
  };
  process.stdout.write(render(inputs));
  return exitCodeOf(assess(inputs));
}

if (require.main === module) {
  void main(process.argv.slice(2))
    .catch((error: Error) => {
      process.stderr.write(`release-evidence: ${error.message}\n`);
      return 1;
    })
    .then((code) => {
      exitWhenDrained(code);
      // The board leaves database handles open: the process has to be ended,
      // and only once stdout has taken everything.
      process.stdout.write('', () => process.exit(code));
    });
}
