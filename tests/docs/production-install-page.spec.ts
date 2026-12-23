import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fencedLines, problemWith } from '../helpers/cli-invocations.js';

// ============================================================
// MNE-001-968 and MNE-001-971 (#1080) · the production install page and the
// upgrade page name only what exists.
//
// A firm installs a tagged version on its own machine, and later upgrades it,
// by following docs/wiki/Production-install.md and Production-upgrade.md, with
// nobody from the project beside it. A step naming a command, a flag, a variable
// or a script that is gone stops it halfway through, with a database already
// created or already stopped. This spec does NOT run the pages:
// scripts/smoke-dist.sh starts the built binary, as development roles and
// without NODE_ENV=production. It holds, on both languages of each page:
//   1. every command line parses against the shipped commander tree;
//   2. every variable is one .env.example documents, or one the page assigns,
//      and its blocks use no shell variable they never set;
//   3. every npm script, script file, link and vault backend it names exists;
//   4. the steps keep the order the installation, or the upgrade, depends on;
//   5. the Spanish twin carries the same blocks, byte for byte.
// Of the install page also, that the extensions it creates are the ones the
// migrations need, because mnemosine_owner cannot create them; and of the
// upgrade page, that what it reads from .env is what the install page wrote.
// ============================================================

const ROOT = path.resolve(__dirname, '../..');
const WIKI = path.join(ROOT, 'docs/wiki');
const INSTALL = ['Production-install.md', 'Production-install.es.md'] as const;
const UPGRADE = ['Production-upgrade.md', 'Production-upgrade.es.md'] as const;
const PAGES = [...INSTALL, ...UPGRADE] as const;
const BINARY = /\bdist\/cli\/mnemosine\.js\s+(.*)$/;

const readRepo = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
const readPage = (page: string): string => readRepo(`docs/wiki/${page}`);
const blocks = (markdown: string): string[] => markdown.match(/^```[\s\S]*?^```$/gm) ?? [];
const unique = (found: Iterable<string>): string[] => [...new Set(found)].sort();

/** The commands of the built binary the page names, in a block or in a sentence, as `mnemosine …`. */
function invocations(markdown: string): { at: number; line: string }[] {
  const sentences = markdown.split('\n').flatMap((text, n) =>
    [...text.matchAll(/`(node dist[^`]+)`/g)].map((m) => ({ at: n + 1, line: m[1] }))
  );
  return [...fencedLines(markdown), ...sentences].flatMap(({ at, line }) => {
    const typed = BINARY.exec(line)?.[1];
    // The `)` that closes a $(command substitution) is the shell's, not an argument.
    return typed ? [{ at, line: `mnemosine ${typed.replace(/\)"?\s*$/, '')}` }] : [];
  });
}

function brokenCommands(markdown: string): string[] {
  return invocations(markdown).flatMap(({ at, line }) => {
    const problem = problemWith(line);
    return problem ? [`line ${at}: ${problem}: ${line}`] : [];
  });
}

const DOCUMENTED = new Set([...readRepo('.env.example').matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));

/** The heredoc that writes .env, which is what the program will read. */
function envFileOf(markdown: string): string[] {
  const heredoc = /cat > \.env <<EOF\n([\s\S]*?)\nEOF/.exec(markdown);
  return heredoc ? [...heredoc[1].matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]) : [];
}

/** The variables a block reads back from .env, as `sed -n 's#^NAME=…'`. */
const readFromEnvFile = (markdown: string): string[] =>
  [...blocks(markdown).join('\n').matchAll(/s#\^([A-Z][A-Z0-9_]*)=/g)].map((m) => m[1]);

/**
 * Variables the page names that .env.example does not document: all those it
 * writes to .env or reads from it, and those of its prose or its commands that
 * its own shell blocks never set.
 */
function unknownVariables(markdown: string): string[] {
  const code = blocks(markdown).join('\n');
  const prose = markdown.replace(/^```[\s\S]*?^```$/gm, '');
  const shell = new Set([...code.matchAll(/^\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));
  const named = [...prose.matchAll(/`"?\$?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)"?(?:=[^`]*)?`/g)].map((m) => m[1]);
  const used = [...code.matchAll(/\$([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]).filter((name) => name !== 'HOME');
  return unique([
    ...[...envFileOf(markdown), ...readFromEnvFile(markdown)].filter((name) => !DOCUMENTED.has(name)),
    ...named.filter((name) => !DOCUMENTED.has(name) && !shell.has(name)),
    ...used.filter((name) => !shell.has(name)),
  ]);
}

/** The page's commands, in the order the page gives them. */
function outOfOrder(page: string, steps: string[]): string[] {
  const code = blocks(readPage(page)).join('\n');
  let from = 0;
  return steps.filter((step) => {
    const at = code.indexOf(step, from);
    if (at >= 0) from = at + step.length;
    return at < 0;
  });
}

describe.each(PAGES)('docs/wiki/%s', (page) => {
  it('every command parses against the shipped command tree', () => {
    const text = readPage(page);
    expect(invocations(text).length).toBeGreaterThan(7);
    expect(brokenCommands(text)).toEqual([]);
  });

  it('every variable it names is in .env.example or set by the page itself', () => {
    expect(unknownVariables(readPage(page))).toEqual([]);
  });

  it('every npm script, script file and vault backend it names exists', () => {
    const text = readPage(page);
    const { scripts } = JSON.parse(readRepo('package.json')) as { scripts: Record<string, string> };
    const npm = unique([...text.matchAll(/npm run ([a-z][\w:-]*)/g)].map((m) => m[1]));
    expect(npm).toEqual(expect.arrayContaining(['build', 'migrate']));
    expect(npm.filter((name) => !(name in scripts))).toEqual([]);

    const files = unique([...text.matchAll(/\b((?:scripts|docs)\/[\w./-]*\w)/g)].map((m) => m[1]));
    expect(files).toContain('scripts/provision-roles.sql');
    expect(files.filter((file) => !fs.existsSync(path.join(ROOT, file)))).toEqual([]);

    const factory = readRepo('src/services/vault/index.ts');
    const backends = [...text.matchAll(/VAULT_BACKEND=([a-z-]+)/g)].map((m) => m[1]);
    expect(backends.filter((name) => !factory.includes(`case '${name}'`))).toEqual([]);
  });

  it('every wiki page it links to exists', () => {
    const links = [...readPage(page).matchAll(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(0);
    expect(links.filter((name) => !fs.existsSync(path.join(WIKI, `${name}.md`)))).toEqual([]);
  });
});

describe.each(INSTALL)('docs/wiki/%s, the installation', (page) => {
  it('.env gets the variables production needs', () => {
    const text = readPage(page);
    expect(envFileOf(text)).toEqual(
      expect.arrayContaining(['NODE_ENV', 'DATABASE_URL', 'MIGRATION_DATABASE_URL', 'JWT_SECRET', 'ENCRYPTION_KEY'])
    );
    expect(text).toMatch(/^NODE_ENV=production$/m);
  });

  it('creates, before the migrations, every extension they need', () => {
    const extensions = (sql: string): string[] =>
      unique([...sql.matchAll(/CREATE EXTENSION (?:IF NOT EXISTS )?"?([\w-]+)"?/g)].map((m) => m[1]));
    const migrations = path.join(ROOT, 'src/database/migrations');
    const needed = extensions(
      fs.readdirSync(migrations).map((file) => fs.readFileSync(path.join(migrations, file), 'utf8')).join('\n')
    );
    expect(needed.length).toBeGreaterThan(0);
    expect(extensions(blocks(readPage(page)).join('\n'))).toEqual(needed);
  });

  it('keeps the order an installation depends on', () => {
    expect(outOfOrder(page, [
      'git switch --detach', 'npm ci', 'npm run build', 'CREATE DATABASE', 'CREATE EXTENSION',
      'scripts/provision-roles.sql', 'ENCRYPTION_KEY=', 'npm run migrate', 'mnemosine.js tenant create',
      'mnemosine.js init', 'mnemosine.js doctor',
      // The key first (MNE-001-654): without it no backup is made, the nightly one included.
      'mnemosine.js vault key create', 'BACKUP_KEY_FILE=', 'mnemosine.js backup create', 'crontab -',
    ])).toEqual([]);
  });
});

describe.each(UPGRADE)('docs/wiki/%s, the upgrade', (page) => {
  it('keeps the order an upgrade depends on, and then the order of going back', () => {
    expect(outOfOrder(page, [
      'mnemosine.js backup create', 'mnemosine.js backup verify --restore', '| crontab -', 'pg_stat_activity',
      'mnemosine.js backup create', 'mnemosine.js backup verify --restore',
      'git switch --detach "$TAG"', 'npm ci', 'npm run build', 'mnemosine.js vault key create', 'BACKUP_KEY_FILE=',
      'npm run migrate', 'mnemosine.js doctor', 'mnemosine.js backup create', 'mnemosine.js backup verify --restore',
      'crontab ~/',
      'git switch --detach "$OLD_TAG"', 'npm ci', 'npm run build', 'mnemosine.js backup restore', 'REASSIGN OWNED',
      'scripts/provision-roles.sql', 'RENAME TO', 'npm run migrate', 'mnemosine.js doctor',
    ])).toEqual([]);
  });

  it('reads the two passwords from the .env the install page wrote', () => {
    const install = readPage('Production-install.md');
    const roles = [...blocks(readPage(page)).join('\n').matchAll(/s#\^([A-Z_]+=postgresql:\/\/\w+:)/g)].map((m) => m[1]);
    expect(roles).toHaveLength(2);
    expect(roles.filter((start) => !install.includes(`\n${start}$`))).toEqual([]);
  });

  it('no page restores a backup by hand: only the program opens it', () => {
    expect(blocks(readPage(page)).join('\n')).not.toContain('pg_restore');
  });

  it('is linked from the RUNBOOK', () => {
    expect(readRepo('docs/RUNBOOK.md')).toContain(`(wiki/${page})`);
  });
});

describe('the production pages as pairs', () => {
  it.each([INSTALL, UPGRADE])('%s and its Spanish twin carry the same blocks', (...pair) => {
    const [english, spanish] = pair.map((page) => blocks(readPage(page)));
    expect(spanish).toEqual(english);
  });

  it('the README, the wiki home and the sidebar link to them, and the install page to the upgrade', () => {
    expect(readRepo('README.md')).toContain('(docs/wiki/Production-install.md)');
    expect(readRepo('README.es.md')).toContain('(docs/wiki/Production-install.es.md)');
    for (const page of ['Home.md', '_Sidebar.md']) {
      expect(readPage(page)).toContain('[[Production-install]]');
      expect(readPage(page)).toContain('[[Production-upgrade]]');
    }
    expect(readPage('Production-install.md')).toContain('[[Production-upgrade]]');
    expect(readPage('Production-install.es.md')).toContain('[[Production-upgrade.es]]');
  });

  it('catches a command and a variable that do not exist, so the guard is not vacuous', () => {
    const wrong = [
      '```bash', 'ID=$(node dist/cli/mnemosine.js tenant list --quiet)', 'node dist/cli/mnemosine.js strongbox open',
      'node dist/cli/mnemosine.js doctor --strict', 'cat > .env <<EOF', 'JWT_SECRETS=x', 'EOF',
      "PW=$(sed -n 's#^OWNER_URL=##p' .env)", 'echo "$PW" "$OLDTAG"', '```',
      'Set `VAULT_KEYS`, not `ID`. Then `node dist/cli/mnemosine.js doctor --again`.',
    ].join('\n');
    expect(brokenCommands(wrong)).toEqual([
      expect.stringContaining('"strongbox" is not a subcommand'),
      expect.stringContaining('unknown option --strict'),
      expect.stringContaining('unknown option --again'),
    ]);
    expect(unknownVariables(wrong)).toEqual(['JWT_SECRETS', 'OLDTAG', 'OWNER_URL', 'VAULT_KEYS']);
  });
});
