import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fencedLines, problemWith } from '../helpers/cli-invocations.js';

// ============================================================
// MNE-001-968 (#1080) · the production install page names only what exists.
//
// A firm installs a tagged version on its own machine by following
// docs/wiki/Production-install.md, with nobody from the project beside it. A
// step naming a command, a flag, a variable or a script that is gone stops it
// halfway through, with a database already created. This spec does NOT run the
// page: scripts/smoke-dist.sh starts the built binary, as development roles and
// without NODE_ENV=production. It holds, on both languages of the page:
//   1. every command line parses against the shipped commander tree;
//   2. every variable is one .env.example documents, or one the page assigns;
//   3. every npm script, script file, link and vault backend it names exists;
//   4. the extensions it creates are the ones the migrations need, because
//      mnemosine_owner cannot create them;
//   5. the steps keep the order the installation depends on;
//   6. the Spanish twin carries the same blocks, byte for byte.
// ============================================================

const ROOT = path.resolve(__dirname, '../..');
const WIKI = path.join(ROOT, 'docs/wiki');
const PAGES = ['Production-install.md', 'Production-install.es.md'] as const;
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

/**
 * Variables the page names that .env.example does not document: all those it
 * writes to .env, and those of its prose that its own shell blocks never set.
 */
function unknownVariables(markdown: string): string[] {
  const code = blocks(markdown).join('\n');
  const prose = markdown.replace(/^```[\s\S]*?^```$/gm, '');
  const shell = new Set([...code.matchAll(/^\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));
  const named = [...prose.matchAll(/`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)(?:=[^`]*)?`/g)].map((m) => m[1]);
  return unique([
    ...envFileOf(markdown).filter((name) => !DOCUMENTED.has(name)),
    ...named.filter((name) => !DOCUMENTED.has(name) && !shell.has(name)),
  ]);
}

describe.each(PAGES)('docs/wiki/%s', (page) => {
  it('every command parses against the shipped command tree', () => {
    const text = readPage(page);
    expect(invocations(text).length).toBeGreaterThan(8);
    expect(brokenCommands(text)).toEqual([]);
  });

  it('every variable it names is in .env.example, and .env gets the ones production needs', () => {
    const text = readPage(page);
    expect(unknownVariables(text)).toEqual([]);
    expect(envFileOf(text)).toEqual(
      expect.arrayContaining(['NODE_ENV', 'DATABASE_URL', 'MIGRATION_DATABASE_URL', 'JWT_SECRET', 'ENCRYPTION_KEY'])
    );
    expect(text).toMatch(/^NODE_ENV=production$/m);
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
    const code = blocks(readPage(page)).join('\n');
    const steps = [
      'git switch --detach', 'npm ci', 'npm run build', 'CREATE DATABASE', 'CREATE EXTENSION',
      'scripts/provision-roles.sql', 'ENCRYPTION_KEY=', 'npm run migrate', 'mnemosine.js tenant create',
      'mnemosine.js init', 'mnemosine.js doctor', 'mnemosine.js backup create', 'crontab -',
    ];
    const at = steps.map((step) => code.indexOf(step));
    expect(steps.filter((_, i) => at[i] < 0)).toEqual([]);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });
});

describe('the production install page as a pair', () => {
  it('the Spanish twin carries the same blocks', () => {
    const [english, spanish] = PAGES.map((page) => blocks(readPage(page)));
    expect(spanish).toEqual(english);
  });

  it('is linked from the README, its twin, the wiki home and the sidebar', () => {
    expect(readRepo('README.md')).toContain('(docs/wiki/Production-install.md)');
    expect(readRepo('README.es.md')).toContain('(docs/wiki/Production-install.es.md)');
    for (const page of ['Home.md', '_Sidebar.md']) expect(readPage(page)).toContain('[[Production-install]]');
  });

  it('catches a command and a variable that do not exist, so the guard is not vacuous', () => {
    const wrong = [
      '```bash', 'ID=$(node dist/cli/mnemosine.js tenant list --quiet)', 'node dist/cli/mnemosine.js strongbox open',
      'node dist/cli/mnemosine.js doctor --strict', 'cat > .env <<EOF', 'JWT_SECRETS=x', 'EOF', '```',
      'Set `VAULT_KEYS`, not `ID`. Then `node dist/cli/mnemosine.js doctor --again`.',
    ].join('\n');
    expect(brokenCommands(wrong)).toEqual([
      expect.stringContaining('"strongbox" is not a subcommand'),
      expect.stringContaining('unknown option --strict'),
      expect.stringContaining('unknown option --again'),
    ]);
    expect(unknownVariables(wrong)).toEqual(['JWT_SECRETS', 'VAULT_KEYS']);
  });
});
