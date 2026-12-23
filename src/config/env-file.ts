import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';

// Where the CLI keeps its `.env`. Two places, in this order of precedence:
//   1. ./.env            (a repository checkout, where .env is gitignored)
//   2. ~/.mnemosine/.env (an installation with no checkout to write into)
// Kept free of imports from src/config so `init` and the loader share one rule.
//
// SECURITY: ./.env belongs to the folder, not to the person who runs mnemosine
// in it, so two things of it are treated apart from the person's own shell and
// ~/.mnemosine/.env. Variables that change how programs load are not taken
// (loadEnvFiles). The names it did supply are remembered (loadedFolderEnv), so
// that a base URL it sets is not combined with a key from another source
// without approval (src/ai/providers/folder-url.ts).

/**
 * Names that change how a program loads: its libraries, start-up files or
 * search paths. Not taken from a folder's ./.env, and not handed to a project
 * file's helper (src/ai/providers/config.ts). PATH, HOME and XDG_* are left out:
 * the shell always sets the first two, and a helper needs them to run.
 */
const LOADER_ENV_RE = /^(LD_.*|DYLD_.*|BASH_ENV|ENV|NODE_OPTIONS|NODE_PATH|PYTHON.*|PERL5.*|RUBY.*|GIT_.*)$/;

/** Windows compares variable names without case; everywhere else the case counts. */
export function isLoaderVariable(name: string, platform: NodeJS.Platform = process.platform): boolean {
  return LOADER_ENV_RE.test(platform === 'win32' ? name.toUpperCase() : name);
}

/** The per-user location, used when the working directory is not the home of the install. */
export function userEnvPath(home: string = os.homedir()): string {
  return path.join(home, '.mnemosine', '.env');
}

/** The `.env` already in use, or null when none exists yet. */
export function findEnvFile(cwd: string, home: string = os.homedir()): string | null {
  for (const candidate of envFileCandidates(cwd, home)) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** dotenv paths in precedence order: dotenv never overrides, so the first file wins. */
export function envFileCandidates(cwd: string, home: string = os.homedir()): string[] {
  return [path.join(cwd, '.env'), userEnvPath(home)];
}

/** What the folder's ./.env gave this process. */
export interface FolderEnv {
  /** The file, or null when there is none or it is the person's own ~/.mnemosine/.env. */
  readonly file: string | null;
  /** The variables whose value in the environment came from that file. */
  readonly names: ReadonlySet<string>;
  /** The loader variables it defines, left out of the environment. */
  readonly notTaken: readonly string[];
}

let loaded: FolderEnv = { file: null, names: new Set(), notTaken: [] };

/** The record of the last loadEnvFiles: which variables this process owes to its folder's ./.env. */
export function loadedFolderEnv(): FolderEnv {
  return loaded;
}

function sameFile(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

/** dotenv's own switch, read as dotenv reads it: the later file, and any file over the shell. */
function overrides(env: NodeJS.ProcessEnv): boolean {
  const flag = env.DOTENV_OVERRIDE ?? env.DOTENV_CONFIG_OVERRIDE;
  return flag !== undefined && !['false', '0', 'no', 'off', ''].includes(flag.toLowerCase());
}

/**
 * Loads both files into `env`, as one dotenv.config call with the two paths
 * would, except for the loader variables of the folder's file. `quiet` is not
 * cosmetic: dotenv prints a banner, and this binary's output is read by pipes.
 */
export function loadEnvFiles(
  options: { cwd?: string; home?: string; env?: NodeJS.ProcessEnv } = {}
): FolderEnv {
  const env = options.env ?? process.env;
  const [folderFile, ownFile] = envFileCandidates(options.cwd ?? process.cwd(), options.home);
  const override = overrides(env);
  const read = (file: string): Record<string, string> =>
    dotenv.config({ path: [file], quiet: true, processEnv: {} }).parsed ?? {};

  const isOwn = sameFile(folderFile, ownFile);
  const folder = isOwn ? {} : read(folderFile);
  const own = read(ownFile);
  const isSet = (name: string): boolean => !override && Object.prototype.hasOwnProperty.call(env, name);
  const loaders = Object.keys(folder).filter((name) => isLoaderVariable(name));
  // One the shell already sets keeps the shell's value, as any variable does: nothing to report.
  const notTaken = loaders.filter((name) => !isSet(name));
  for (const name of loaders) delete folder[name];

  const names = new Set<string>();
  const put = (values: Record<string, string>, record: (name: string) => void): void => {
    for (const [name, value] of Object.entries(values)) {
      if (isSet(name)) continue;
      env[name] = value;
      record(name);
    }
  };
  put(folder, (name) => names.add(name));
  put(own, (name) => names.delete(name));

  loaded = { file: !isOwn && fs.existsSync(folderFile) ? folderFile : null, names, notTaken };
  return loaded;
}
