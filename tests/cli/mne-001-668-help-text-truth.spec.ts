import { afterEach, describe, expect, it } from 'vitest';
import type { Command } from 'commander';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import type { Language } from '../../src/i18n/index.js';
import { flat, node } from './helpers/help-by-key.js';

// ============================================================
// MNE-001-668 (#618): TWO HELP SCREENS SAY WHAT THE SYSTEM DOES TODAY
//
// `diot check --help` told the reader that no engine computes the month's VAT
// return and to tie the DIOT out by hand "until `filing preview` exists", a
// command the tree does not have. `filing workpaper generate --form iva`
// computes that IVA from the same paid facts the DIOT is built from. And the
// first example of `bank reconciliation post` called it the only leaf of its
// family that moves the ledger, while `reopen` reverses what it posts.
//
// The help is rendered the way `--help` renders it (`outputHelp`, so the
// `addHelpText('after', …)` listeners run), in both languages. What "moves the
// ledger" means is read from each leaf's declared writes (`declareRisk`), not
// from prose, so the example stays tied to the registry.
// ============================================================

afterEach(() => resetLanguage());

/** What `<path> --help` writes, in this language. */
function renderedHelp(path: string, language: Language): string {
  setLanguage(language);
  const cmd = node(path);
  const saved = { ...cmd.configureOutput() };
  const chunks: string[] = [];
  cmd.configureOutput({ writeOut: (s: string) => { chunks.push(s); } });
  try {
    cmd.outputHelp();
  } finally {
    cmd.configureOutput(saved);
  }
  return chunks.join('');
}

/**
 * The invocations a help text quotes between backquotes that start with one of
 * these words (`mnemosine`, or a top-level family such as `bank`), each
 * resolved against the shipped tree: every word before the first flag or
 * placeholder is a subcommand, every `--flag` an option of the leaf. Returns
 * what does not resolve, so a test can expect it empty.
 */
function unresolved(help: string, starts: readonly string[]): string[] {
  const misses: string[] = [];
  for (const [, quoted] of help.matchAll(/`([^`\n]+)`/g)) {
    const words = quoted.trim().split(/\s+/);
    if (!starts.includes(words[0])) continue;
    if (words[0] === 'mnemosine') words.shift();
    const path: string[] = [];
    while (words.length > 0 && !/^[-<[]/.test(words[0])) path.push(words.shift()!);
    let leaf: Command;
    try {
      leaf = node(path.join(' '));
    } catch {
      misses.push(quoted);
      continue;
    }
    const longs = new Set(leaf.options.map((o) => o.long));
    for (const w of words) if (w.startsWith('--') && !longs.has(w)) misses.push(`${quoted}: ${w}`);
  }
  return misses;
}

/** A leaf's declared writes name journal entries, and not as "NEVER journal_entries". */
const movesTheLedger = (cmd: Command): boolean =>
  /(?<!NEVER )journal_entries\b/.test(riskOf(cmd)?.writes ?? '');

describe('diot check --help names the command that computes the month IVA (#618)', () => {
  it.each<Language>(['en', 'es'])('in %s it points to filing workpaper generate --form iva', (language) => {
    const help = flat(renderedHelp('diot check', language));
    expect(help).toContain('filing workpaper generate --form iva');
    expect(help).not.toContain('filing preview');
  });

  it('in English it no longer says that no engine exists, nor to tie it out by hand', () => {
    const help = flat(renderedHelp('diot check', 'en'));
    expect(help).not.toMatch(/no engine/i);
    expect(help).not.toMatch(/by hand/i);
  });

  it('in Spanish it is Spanish, and does not send the reader to do it by hand', () => {
    const help = flat(renderedHelp('diot check', 'es'));
    expect(help).toContain('Lo que esto NO verifica');
    expect(help).not.toContain('What this does NOT check');
    expect(help).not.toMatch(/ningún motor|a mano/i);
  });

  it.each<Language>(['en', 'es'])('in %s every command it quotes exists, with its flags', (language) => {
    const help = renderedHelp('diot check', language);
    expect(help).toContain('`mnemosine filing workpaper generate');
    expect(unresolved(help, ['mnemosine'])).toEqual([]);
  });
});

describe('the example of bank reconciliation post does not claim to be the only leaf that posts (#618)', () => {
  const leaves = node('bank reconciliation').commands as Command[];

  it('more than one leaf of bank reconciliation declares that it writes journal entries', () => {
    expect(leaves.filter(movesTheLedger).map((c) => c.name()).sort()).toEqual(['post', 'reopen']);
  });

  it('its help makes no "only leaf" claim, and names every other leaf that moves the ledger', () => {
    const help = flat(renderedHelp('bank reconciliation post', 'en'));
    expect(help).not.toMatch(/only leaf/i);
    for (const other of leaves.filter(movesTheLedger).filter((c) => c.name() !== 'post')) {
      expect(help).toContain(`\`bank reconciliation ${other.name()}\``);
    }
  });

  it('every bank command its help quotes exists', () => {
    const help = renderedHelp('bank reconciliation post', 'en');
    expect(help).toContain('`bank fee post`');
    expect(unresolved(help, ['mnemosine', 'bank'])).toEqual([]);
  });
});
