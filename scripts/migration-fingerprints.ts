/**
 * A merged migration does not change without somebody seeing it (#1822).
 *
 *   npx tsx scripts/migration-fingerprints.ts                    the same as --check
 *   npx tsx scripts/migration-fingerprints.ts --check            exit 1 and one line per difference
 *   npx tsx scripts/migration-fingerprints.ts --add              record the migrations that have no line yet
 *   npx tsx scripts/migration-fingerprints.ts --accept <file>…   record the new text of a file that changed
 *
 * `npm run migrate` skips a file by its NAME: `public.migrations` holds
 * nothing else. A database that applied a migration keeps the text it ran, so
 * editing the file afterwards changes every database created later and none
 * created before, and nothing tells the two apart. AGENTS.md reserves that
 * edit to an explicit human approval. Five merged PRs edited a migration that
 * was already merged (#10, #51, #136, #186 and #1740, the last one with the
 * owner's written authorization), and no check could tell any of them from a
 * PR that adds a migration.
 *
 * `docs/migration-fingerprints.txt` holds the SHA-256 of every migration as
 * it was merged, and `tests/database/migration-fingerprints.spec.ts` compares
 * it with the tree in every unit run. That spec is the gate; `--check` here
 * says the same thing outside vitest. The file is in the format of
 * `sha256sum`, so the standard tool reads it too (docs/migraciones.md).
 *
 * WHY TWO WAYS TO WRITE, AND NOT ONE `--write`. A single command that
 * regenerates the file makes the red disappear whatever caused it, and then
 * the file records what the tree says instead of what was merged. `--add`
 * only adds lines, so the PR that brings a migration shows one new line and
 * nothing else. `--accept` names the file it rewrites, so an approved edit of
 * an applied migration is a deliberate act that shows as one changed line in
 * the diff, next to the migration it belongs to.
 *
 * WHAT IT DOES NOT DO. It does not know which databases applied the earlier
 * text: that is the second task of #1822, which needs a column in
 * `public.migrations`. And it cannot stop somebody from running `--accept`
 * without approval; it makes them leave a line that says they did.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { exitWhenDrained } from './lib/exit-when-drained.js';

const ROOT = path.resolve(__dirname, '..');
export const MIGRATIONS_DIR = path.join(ROOT, 'src', 'database', 'migrations');
export const RECORD_PATH = path.join(ROOT, 'docs', 'migration-fingerprints.txt');
const SHOWN = path.relative(ROOT, RECORD_PATH);
const SELF = 'npx tsx scripts/migration-fingerprints.ts';

/** The head of the published file. `sha256sum -c` skips lines that start with #. */
const HEAD = [
  '# SHA-256 of every merged migration under src/database/migrations/, with CRLF read as LF.',
  `# A new migration gets its line from: ${SELF} --add`,
  '# A recorded line changes only with the explicit approval AGENTS.md asks for before an',
  '# applied migration is edited. See docs/migraciones.md.',
];
/** One migration per line, as `sha256sum` prints it: the fingerprint, two spaces, the file name. */
const LINE = /^([0-9a-f]{64}) {2}(\S+\.sql)$/;

/** File name of a migration, to the SHA-256 of its text in hexadecimal. */
export type Fingerprints = Record<string, string>;

export interface Differences {
  /** Recorded, still in the tree, and no longer the text that was recorded. */
  changed: string[];
  /** Recorded, and no file by that name is left: deleted or renamed. */
  missing: string[];
  /** In the tree with no line: a new migration, or one whose name changed. */
  unrecorded: string[];
}

/**
 * CRLF counts as LF, so a checkout that converts line endings reads the same
 * fingerprint. Nothing else is normalized: a space at the end of a line is a
 * change, because the file is no longer what was merged. The bytes are hashed
 * as they are, never decoded: two files that differ only in a byte that is not
 * valid UTF-8 would decode to the same text.
 */
export function fingerprintOf(content: Buffer | string): string {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const hash = createHash('sha256');
  let from = 0;
  for (let at = bytes.indexOf('\r\n'); at !== -1; at = bytes.indexOf('\r\n', from)) {
    hash.update(bytes.subarray(from, at));
    from = at + 1;
  }
  return hash.update(bytes.subarray(from)).digest('hex');
}

/** The migrations of a directory, chosen and ordered as `runMigrations` does. */
export function readTree(dir: string = MIGRATIONS_DIR): Fingerprints {
  const tree: Fingerprints = {};
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    tree[name] = fingerprintOf(fs.readFileSync(path.join(dir, name)));
  }
  return tree;
}

/**
 * What the published file says. A line it cannot read is an error, never a
 * line it skips. CRLF is read as LF here too: a checkout that converts the
 * migrations converts this file with them.
 */
export function parseRecorded(text: string): Fingerprints {
  const recorded: Fingerprints = {};
  text.split(/\r?\n/).forEach((line, index) => {
    if (line === '' || line.startsWith('#')) return;
    const match = LINE.exec(line);
    if (!match) throw new Error(`${SHOWN}:${index + 1} is not «<sha256>  <file>.sql»: ${line}`);
    if (match[2] in recorded) throw new Error(`${SHOWN}:${index + 1} records ${match[2]} twice`);
    recorded[match[2]] = match[1];
  });
  return recorded;
}

export function readRecorded(file: string = RECORD_PATH): Fingerprints {
  return parseRecorded(fs.readFileSync(file, 'utf8'));
}

export function compareFingerprints(recorded: Fingerprints, tree: Fingerprints): Differences {
  const names = Object.keys(recorded).sort();
  return {
    changed: names.filter((name) => name in tree && tree[name] !== recorded[name]),
    missing: names.filter((name) => !(name in tree)),
    unrecorded: Object.keys(tree).sort().filter((name) => !(name in recorded)),
  };
}

/** One sentence per file, each with the way out. Empty when the tree is what was recorded. */
export function explain(differences: Differences): string[] {
  return [
    ...differences.changed.map(
      (name) =>
        `${name} is not the text that was merged. An applied migration is not edited: add a new ` +
        `migration that corrects it. If the owner approved this edit, record it in the same PR with \`${SELF} --accept ${name}\`.`
    ),
    ...differences.missing.map(
      (name) =>
        `${name} was merged and is no longer in the tree. A database that applied it still lists it by ` +
        `that name: restore the file. If the owner approved removing or renaming it, record it with \`${SELF} --accept ${name}\`.`
    ),
    ...differences.unrecorded.map(
      (name) => `${name} has no fingerprint yet. Record it in the PR that adds it with \`${SELF} --add\`.`
    ),
  ];
}

/** What `--add` writes: every recorded line as it was, plus the files that had none. */
export function withAdded(recorded: Fingerprints, tree: Fingerprints): Fingerprints {
  const next: Fingerprints = { ...recorded };
  for (const name of compareFingerprints(recorded, tree).unrecorded) next[name] = tree[name];
  return next;
}

/**
 * What `--accept` writes: the lines of the files named take what the tree
 * holds, and a named file that is gone loses its line. Every other line stays,
 * also one that differs from the tree, so accepting one file never hides
 * another.
 */
export function withAccepted(recorded: Fingerprints, tree: Fingerprints, names: readonly string[]): Fingerprints {
  const unknown = names.filter((name) => !(name in recorded));
  if (unknown.length > 0) {
    throw new Error(`not recorded, so there is nothing to accept: ${unknown.join(', ')}. A new migration is recorded with --add.`);
  }
  const next: Fingerprints = { ...recorded };
  for (const name of names) {
    if (name in tree) next[name] = tree[name];
    else delete next[name];
  }
  return next;
}

/**
 * The published file: one migration per line, in the order the runner applies
 * them, in the format of `sha256sum`. A PR that adds a migration adds one line
 * and touches no other, which a JSON object cannot promise: its last entry
 * gains a comma when another follows it.
 */
export function renderFingerprints(fingerprints: Fingerprints): string {
  const lines = Object.keys(fingerprints).sort().map((name) => `${fingerprints[name]}  ${name}`);
  return `${[...HEAD, ...lines].join('\n')}\n`;
}

export function main(args: readonly string[]): number {
  const tree = readTree();
  const recorded = fs.existsSync(RECORD_PATH) ? readRecorded() : {};

  if (args.includes('--add')) {
    const next = withAdded(recorded, tree);
    const added = Object.keys(next).length - Object.keys(recorded).length;
    fs.writeFileSync(RECORD_PATH, renderFingerprints(next));
    process.stdout.write(`${SHOWN}: ${added} line(s) added.\n`);
    return report(compareFingerprints(next, tree));
  }

  const accept = args.indexOf('--accept');
  if (accept !== -1) {
    const names = args.slice(accept + 1).filter((arg) => !arg.startsWith('--'));
    if (names.length === 0) {
      process.stderr.write('--accept needs the file name of each migration whose new text is approved.\n');
      return 2;
    }
    let next: Fingerprints;
    try {
      next = withAccepted(recorded, tree, names);
    } catch (error) {
      process.stderr.write(`${SHOWN}: ${(error as Error).message}\n`);
      return 2;
    }
    fs.writeFileSync(RECORD_PATH, renderFingerprints(next));
    process.stdout.write(`${SHOWN}: recorded the new text of ${names.join(', ')}. Say who approved it in the PR.\n`);
    return report(compareFingerprints(next, tree));
  }

  return report(compareFingerprints(recorded, tree));
}

function report(differences: Differences): number {
  const lines = explain(differences);
  if (lines.length === 0) {
    process.stdout.write(`${SHOWN} matches the migrations in the tree.\n`);
    return 0;
  }
  process.stderr.write(`${lines.map((line) => `  ${line}\n`).join('')}`);
  return 1;
}

if (require.main === module) {
  exitWhenDrained(main(process.argv.slice(2)));
}
