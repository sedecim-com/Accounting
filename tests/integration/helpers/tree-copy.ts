import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// ============================================================
// A THROWAWAY COPY OF THE WORKING TREE, FOR MUTANTS THAT A CHILD RUNS
// (MNE-001-1049, #1291)
//
// Some specs prove that a criterion bites by breaking the code it guards and
// running a child process (`tsx src/plan/conducta.ts`, `scripts/mutantes.ts`)
// against the broken code. The child imports modules from disk, so the mutant
// has to be on disk. Writing it into src/ of the worktree had two costs,
// both measured: any suite running at the same time in the same worktree
// imported the mutant and failed, and a run killed before its `finally`
// left the mutant in src/.
//
// The copy holds every file git sees in the tree (tracked, or untracked and
// not ignored), so a child started from it runs the code the tree has, plus
// the one mutant. node_modules, .git and the .env files are linked back,
// not copied: they are big, or secret, and the child only reads them.
// Nothing here ever writes under the tree it copies.
// ============================================================

const LINKED = new Set(['node_modules', '.git']);
const isEnvFile = (name: string): boolean => name.startsWith('.env') && name !== '.env.example';

export interface TreeCopy {
  /** Root of the copy. Start children here (script path and cwd). */
  readonly root: string;
  /** Replaces the text of `rel` inside the copy. */
  write(rel: string, text: string): void;
  /** Puts back every file written since the copy was made or last restored. */
  restore(): void;
  /** Deletes the copy. */
  remove(): void;
}

export function copyTree(tree: string): TreeCopy {
  const listed = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: tree,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (listed.status !== 0) {
    throw new Error(`git ls-files failed in ${tree}: ${(listed.stderr ?? '').trim()}`);
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemosine-tree-copy-'));
  for (const rel of listed.stdout.split('\0')) {
    if (rel === '') continue;
    const from = path.join(tree, rel);
    // Deleted in the worktree but still in the index: the tree does not have it.
    if (!fs.existsSync(from) || !fs.statSync(from).isFile()) continue;
    const to = path.join(root, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  for (const name of fs.readdirSync(tree)) {
    if (LINKED.has(name) || isEnvFile(name)) fs.symlinkSync(path.join(tree, name), path.join(root, name));
  }

  const saved = new Map<string, string>();
  return {
    root,
    write(rel, text) {
      const abs = path.join(root, rel);
      if (!saved.has(rel)) saved.set(rel, fs.readFileSync(abs, 'utf-8'));
      fs.writeFileSync(abs, text, 'utf-8');
    },
    restore() {
      for (const [rel, text] of saved) fs.writeFileSync(path.join(root, rel), text, 'utf-8');
      saved.clear();
    },
    remove() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
