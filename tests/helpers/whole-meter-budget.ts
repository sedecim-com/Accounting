// ============================================================
// HOW LONG ONE PASS OF THE WHOLE LANGUAGE METER MAY TAKE IN A TEST (#1291)
//
// `measure()` of scripts/language-status.ts, or the same eight lane modules
// called one by one, reads the whole tree. Two specs pay it whole:
// tests/language/lanes-contract.spec.ts once in its setup, and
// tests/scripts/pipe-drain.spec.ts twice in its first test (the piped child,
// then the same figure in process). Alone it costs about 25 s (51.5 s for
// both passes of pipe-drain, load average ~3 on 4 cores).
//
// MEASURED UNDER LOAD, NOT GUESSED (MNE-001-1037). Two whole unit suites at
// once in one worktree, on 4 cores, load average 18 to 19, 18 Dec 2026:
//   · lanes-contract setup: 85.1 s and 85.8 s;
//   · pipe-drain's piped child: 73.4 s and 113.0 s;
//   · pipe-drain's first test, child plus in-process pass: 145.3 s and
//     187.9 s, the second past its old 180 s ceiling.
// Two more such pairs, load average up to 22: that first test took 139.6,
// 140.8, 182.5 and 190.6 s, so three of six loaded runs went past 180 s.
// The same night, under a heavier load, the setup went past its 120 s.
//
// The budget is twice the slowest single pass measured, 113 s, rounded up.
// It is a ceiling for a hang, not a speed target: a pass that needs more
// than this on a loaded machine is a defect worth a red run, and one that
// hangs still fails within minutes. A test that pays N passes gets N budgets.
// ============================================================
export const WHOLE_METER_MS = 240_000;
