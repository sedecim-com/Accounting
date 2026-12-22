import type { Command, Option } from 'commander';
import { program } from '../../src/cli/mnemosine.js';
import { RETIRED_OPTION_PREFIX } from '../../src/cli/kernel/index.js';

// ============================================================
// Reads the commands a page of docs/wiki teaches and judges them against the
// shipped commander tree. Shared by the specs that hold the wiki to it:
// tests/docs/wiki-manual-commands.spec.ts and production-install-page.spec.ts.
// ============================================================

/** The lines inside the fenced blocks of a page, continuation lines joined. `at` is 1-based. */
export function fencedLines(markdown: string): { at: number; line: string }[] {
  const out: { at: number; line: string }[] = [];
  let fenced = false;
  let pending = '';
  let from = 0;
  markdown.split('\n').forEach((raw, n) => {
    if (/^\s*```/.test(raw)) {
      fenced = !fenced;
      return;
    }
    if (!fenced) return;
    if (!pending) from = n + 1;
    if (raw.trimEnd().endsWith('\\')) {
      pending += raw.trimEnd().slice(0, -1) + ' ';
      return;
    }
    out.push({ at: from, line: pending + raw });
    pending = '';
  });
  return out;
}

function tokenize(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

function subcommand(node: Command, name: string): Command | undefined {
  return (node.commands as Command[]).find((c) => c.name() === name || c.aliases().includes(name));
}

function declared(chain: Command[], flag: string): Option | undefined {
  for (const node of [...chain].reverse()) {
    const hit = (node.options as Option[]).find((o) => o.long === flag || o.short === flag);
    if (hit) return hit;
  }
  return undefined;
}

const SHELL_STOP = new Set(['|', '>', '>>', '<', '&&', '||', ';', '2>&1']);
const PLACEHOLDER = /^<.*>?$|^algo$/;

/** Why the invocation does not parse against the tree, or null when it does. */
export function problemWith(line: string): string | null {
  const tokens = tokenize(line);
  const start = tokens.findIndex((t) => t === 'mnemosine');
  let rest = tokens.slice(start + 1);
  if (rest[0] === '--') rest = rest.slice(1);
  const stop = rest.findIndex((t) => SHELL_STOP.has(t) || t.startsWith('#'));
  if (stop >= 0) rest = rest.slice(0, stop);

  const chain: Command[] = [program];
  let positional = false;
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    const node = chain[chain.length - 1];
    if (token.startsWith('-') && token !== '-') {
      const flag = token.split('=')[0];
      const option = declared(chain, flag);
      if (!option) return `unknown option ${flag} on "${node.name()}"`;
      if (option.description.startsWith(RETIRED_OPTION_PREFIX)) return `retired option ${flag} on "${node.name()}"`;
      const takesValue = option.required || (option.optional && rest[i + 1] && !rest[i + 1].startsWith('-'));
      if (takesValue && !token.includes('=')) i++;
      continue;
    }
    if (positional) continue;
    const next = subcommand(node, token);
    if (next) {
      chain.push(next);
      continue;
    }
    if (PLACEHOLDER.test(token)) {
      // A placeholder stands for a positional; the flags after it still count.
      positional = true;
      continue;
    }
    if (node.commands.length > 0) return `"${token}" is not a subcommand of "${node.name()}"`;
    positional = true;
  }
  return null;
}
