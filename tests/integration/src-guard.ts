import { beforeAll, afterAll, expect } from 'vitest';
import * as path from 'node:path';
import { fingerprintSrc, srcChanges, explainSrcChanges, type SrcFingerprint } from './helpers/src-fingerprint.js';

/**
 * THE GUARD OF src/ (MNE-001-1182, #1291).
 *
 * A `setupFiles` entry of the integration suite, like the catalog guard next
 * to it: it runs inside each spec file, fingerprints src/ before the file's
 * first hook and again after its last one, and fails that file's run naming
 * every file under src/ that ended different.
 *
 * No spec writes into src/ today: plan-conducta-mutacion and s4a-ataque put
 * their mutants in a copy of the tree. This is what keeps it that way. The
 * spec that writes a mutant into src/ and leaves it is the one that goes red,
 * not the suite that happens to run beside it in the same worktree.
 *
 * What it cannot tell apart: a file a person edits while the spec file runs.
 * The message says so; in CI nobody does.
 */

const TREE = path.resolve(__dirname, '..', '..');

let atStart: SrcFingerprint | null = null;
let specFile = 'this spec file';

beforeAll(() => {
  specFile = path.relative(TREE, expect.getState().testPath ?? specFile);
  atStart = fingerprintSrc(TREE);
});

afterAll(() => {
  if (!atStart) return;
  const changes = srcChanges(atStart, fingerprintSrc(TREE, atStart));
  atStart = null;
  if (changes.length > 0) throw new Error(explainSrcChanges(specFile, changes));
});
