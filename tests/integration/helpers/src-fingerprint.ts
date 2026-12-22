import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

// ============================================================
// THE FINGERPRINT OF src/, FOR THE GUARD THAT NO SPEC LEAVES IT CHANGED
// (MNE-001-1182, #1291)
//
// Two specs used to prove their criteria bite by writing mutants into src/
// and restoring them afterwards. Two integration suites running at once in
// one worktree then imported each other's mutants, and a run killed before
// its `finally` left them there. Both specs now mutate a throwaway copy of
// the tree (helpers/tree-copy.ts); tests/integration/src-guard.ts takes this
// fingerprint before and after every spec file so that the next spec that
// writes into src/ fails its own run, naming the file, instead of leaving a
// mutant behind for someone else to find.
//
// The fingerprint is a content hash per file. The stat (size and mtime) is
// kept beside it only so that the second fingerprint can skip hashing the
// files that nobody touched: a file whose stat moved is hashed again, and it
// counts as changed only if its text did.
// ============================================================

interface Entry {
  readonly stat: string;
  readonly hash: string;
}

/** Every regular file under `<tree>/src`, keyed by its path from the tree. */
export type SrcFingerprint = ReadonlyMap<string, Entry>;

const statOf = (s: fs.Stats): string => `${s.size}:${s.mtimeMs}`;
const hashOf = (abs: string): string => crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex');

/**
 * Fingerprints `<tree>/src`. With `previous`, a file whose stat did not move
 * keeps its earlier hash instead of being read again.
 */
export function fingerprintSrc(tree: string, previous?: SrcFingerprint): SrcFingerprint {
  const src = path.join(tree, 'src');
  const out = new Map<string, Entry>();
  for (const name of fs.readdirSync(src, { recursive: true, encoding: 'utf-8' })) {
    const abs = path.join(src, name);
    let s: fs.Stats;
    try {
      s = fs.lstatSync(abs);
    } catch {
      continue; // deleted between the listing and the stat
    }
    if (!s.isFile()) continue;
    const rel = path.relative(tree, abs).split(path.sep).join('/');
    const stat = statOf(s);
    const before = previous?.get(rel);
    out.set(rel, { stat, hash: before?.stat === stat ? before.hash : hashOf(abs) });
  }
  return out;
}

/** Each file under src/ whose text differs between two fingerprints, sorted. */
export function srcChanges(before: SrcFingerprint, after: SrcFingerprint): string[] {
  const changes: string[] = [];
  for (const [rel, entry] of before) {
    const now = after.get(rel);
    if (now === undefined) changes.push(`${rel} (deleted)`);
    else if (now.hash !== entry.hash) changes.push(`${rel} (changed)`);
  }
  for (const rel of after.keys()) {
    if (!before.has(rel)) changes.push(`${rel} (added)`);
  }
  return changes.sort();
}

export function explainSrcChanges(specFile: string, changes: readonly string[]): string {
  return [
    `${specFile} ended with ${changes.length} file(s) under src/ different from when it started:`,
    ...changes.map((c) => `  · ${c}`),
    'An integration spec must leave src/ as it found it: a suite running at the same time in this',
    'worktree imports whatever is there. Put mutants in a copy of the tree',
    '(tests/integration/helpers/tree-copy.ts) and start the child from the copy.',
    'If you edited one of these files yourself while this spec file ran, run it again.',
  ].join('\n');
}
