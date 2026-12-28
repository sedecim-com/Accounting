import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import { approvalMaterial, isApproved, recordApprovals } from './project-approvals.js';

// Where the CLI keeps its `.env`. Two places, in this order of precedence:
//   1. ./.env            (a repository checkout, where .env is gitignored)
//   2. ~/.mnemosyne/.env (an installation with no checkout to write into)
// Imports nothing that reads the configuration, so `init` and the loader share one rule.
//
// SECURITY: ./.env belongs to the folder, not to the person who runs mnemosyne
// in it. It is taken when the folder is the installation the running program
// lives in, or when the person approved that file with its content
// (`mnemosyne config approve`, project-approvals.ts); otherwise nothing of it is
// read into the environment. Even then two things of it are treated apart from
// the person's own shell and ~/.mnemosyne/.env. Variables that change how
// programs load are not taken (loadEnvFiles). The names it did supply are
// remembered (loadedFolderEnv), so that a base URL it sets is not combined with
// a key from another source without approval (src/ai/providers/folder-url.ts).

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
  return path.join(home, '.mnemosyne', '.env');
}

/** Legacy per-user location (~/.mnemosine/.env) read as fallback. */
export function legacyUserEnvPath(home: string = os.homedir()): string {
  return path.join(home, '.mnemosine', '.env');
}

/** dotenv paths in precedence order: dotenv never overrides, so the first file wins. */
export function envFileCandidates(cwd: string, home: string = os.homedir()): string[] {
  return [path.join(cwd, '.env'), userEnvPath(home), legacyUserEnvPath(home)];
}

// ─── Which ./.env is taken ───

/**
 * The checkout or package this module runs from: two folders above src/config
 * and above dist/config. What a folder says of itself (a package.json with this
 * name, a copy of the tree) counts for nothing: the code that runs is elsewhere.
 */
const INSTALLATION = path.resolve(__dirname, '../..');

export interface EnvFileOptions {
  /** Default os.homedir(). */
  home?: string;
  /** Injectable in tests; default the installation the running code lives in. */
  installation?: string;
}

/**
 * `own` is the person's ~/.mnemosyne/.env; `installation` and `approved` are the
 * two a folder's file is taken for; `unapproved` is one that is not taken.
 */
export type EnvFileStanding = 'absent' | 'own' | 'installation' | 'approved' | 'unapproved';

export function isInstallation(dir: string, installation: string = INSTALLATION): boolean {
  return sameFile(dir, installation);
}

const materialOf = (file: string, content: Buffer): string =>
  approvalMaterial('env-file', file, crypto.createHash('sha256').update(content).digest('hex'), '');

/**
 * lstat: a link that leads nowhere is a file of the folder, not an absent one.
 * In a folder this account may not enter (a job started from /root by another
 * user) nobody can say, and the answer is no: the program loads its settings at
 * import and has to start there. Writing to it fails by itself.
 */
function isThere(file: string): boolean {
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

/**
 * What `file` is to this person and, when that was decided by its content, the
 * content: whoever goes on to use it uses the bytes that were judged, never a
 * second reading. A store of approvals that does not parse approves nothing.
 */
export function envFileStanding(
  file: string,
  options: EnvFileOptions = {}
): { standing: EnvFileStanding; content: Buffer | null } {
  if (!isThere(file)) return { standing: 'absent', content: null };
  if (sameFile(file, userEnvPath(options.home)) || sameFile(file, legacyUserEnvPath(options.home))) {
    return { standing: 'own', content: null };
  }
  if (isInstallation(path.dirname(file), options.installation)) return { standing: 'installation', content: null };
  try {
    if (!fs.statSync(file).isFile()) return { standing: 'unapproved', content: null };
    const content = fs.readFileSync(file);
    return { standing: isApproved(materialOf(file, content), options.home) ? 'approved' : 'unapproved', content };
  } catch {
    return { standing: 'unapproved', content: null };
  }
}

/** Records the approval of `file` with exactly this content, in place of any other content of it. */
export function approveEnvFile(file: string, content: Buffer, home?: string): string {
  return recordApprovals([{ material: materialOf(file, content), kind: 'env-file', file }], home);
}

/** The variables a content defines, as dotenv reads them. */
export function envVariables(content: Buffer | string): Record<string, string> {
  return dotenv.parse(content);
}

/** The variables of the folder's ./.env when it is a file that is taken, or null. */
export function takenFolderEnv(cwd: string, options: EnvFileOptions = {}): Record<string, string> | null {
  const file = envFileCandidates(cwd, options.home)[0];
  const { standing, content } = envFileStanding(file, options);
  if (standing === 'absent' || standing === 'unapproved') return null;
  return content ? envVariables(content) : readEnv(file);
}

/** The `.env` in use: ./.env when it is taken, else the person's own; null when neither exists. */
export function findEnvFile(cwd: string, options: EnvFileOptions = {}): string | null {
  const [folderFile, ownFile, legacyOwnFile] = envFileCandidates(cwd, options.home);
  const { standing } = envFileStanding(folderFile, options);
  if (standing !== 'absent' && standing !== 'unapproved') return folderFile;
  if (fs.existsSync(ownFile)) return ownFile;
  return fs.existsSync(legacyOwnFile) ? legacyOwnFile : null;
}

/**
 * Writes what `change` makes of a .env, 0600 when it creates it. A ./.env that
 * was approved, or that this writing creates, stays approved with its new
 * content: the person's own hand wrote it. One that is not approved is neither
 * read nor written, and the answer is false.
 */
export function writeEnvFile(file: string, change: (content: string) => string, options: EnvFileOptions = {}): boolean {
  const { standing, content } = envFileStanding(file, options);
  if (standing === 'unapproved') return false;
  const before = standing === 'absent' ? '' : (content ?? fs.readFileSync(file)).toString('utf-8');
  const after = Buffer.from(change(before), 'utf-8');
  // `wx`: what appeared since it was found absent is not this writing's to keep.
  fs.writeFileSync(file, after, { mode: 0o600, flag: standing === 'absent' ? 'wx' : 'w' });
  if (envFileStanding(file, options).standing === 'unapproved') approveEnvFile(file, after, options.home);
  return true;
}

// ─── Loading ───

/** What the folder's ./.env gave this process. */
export interface FolderEnv {
  /** The file, or null when there is none, it is the person's own ~/.mnemosyne/.env, or it was not taken. */
  readonly file: string | null;
  /** The ./.env that exists and was not taken, for want of approval. */
  readonly unapproved?: string | null;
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
    // native: on a disk that ignores case, the two spellings are one file.
    return fs.realpathSync.native(a) === fs.realpathSync.native(b);
  } catch {
    return false;
  }
}

/** dotenv's own switch, read as dotenv reads it: the later file, and any file over the shell. */
function overrides(env: NodeJS.ProcessEnv): boolean {
  const flag = env.DOTENV_OVERRIDE ?? env.DOTENV_CONFIG_OVERRIDE;
  return flag !== undefined && !['false', '0', 'no', 'off', ''].includes(flag.toLowerCase());
}

/** One file through dotenv. `quiet` is not cosmetic: dotenv prints a banner, and this binary's output is read by pipes. */
function readEnv(file: string): Record<string, string> {
  return dotenv.config({ path: [file], quiet: true, processEnv: {} }).parsed ?? {};
}

/**
 * Loads both files into `env`, as one dotenv.config call with the two paths
 * would, except for a folder's file that is not taken and for the loader
 * variables of one that is.
 */
export function loadEnvFiles(
  options: EnvFileOptions & { cwd?: string; env?: NodeJS.ProcessEnv } = {}
): FolderEnv {
  const env = options.env ?? process.env;
  const [folderFile, ownFile, legacyOwnFile] = envFileCandidates(options.cwd ?? process.cwd(), options.home);
  const override = overrides(env);

  const { standing, content } = envFileStanding(folderFile, options);
  const folder =
    standing === 'installation' ? readEnv(folderFile) : standing === 'approved' && content ? envVariables(content) : {};
  const own = readEnv(ownFile);
  const legacyOwn = readEnv(legacyOwnFile);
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
  put(legacyOwn, (name) => names.delete(name));

  loaded = {
    file: standing === 'installation' || standing === 'approved' ? folderFile : null,
    unapproved: standing === 'unapproved' ? folderFile : null,
    names,
    notTaken,
  };
  return loaded;
}
