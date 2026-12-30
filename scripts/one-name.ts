/**
 * The product has one name, Mnemosyne (MNE-001-1459).
 *
 *   npx tsx scripts/one-name.ts            the files git tracks: their paths and their bytes
 *   npx tsx scripts/one-name.ts <dir>...   every file under a folder: a build, an unpacked package
 *
 * It holds no other spelling and builds none: it states the rule of the right one. Whatever begins as the name does
 * and does not go on as it does is a misspelling, so a spelling nobody foresaw is refused too. Exit 1 with the list.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The name's first six letters and anything but its last three, or an acute accent on its o, written as one character or as two. */
const MISSPELLED = /mnem(?:os(?!yne)|(?:ó|o\u0301)s)[\p{L}\d_]*/giu;

/** Each misspelling of a text, as it is written there. */
export function misspellings(text: string): string[] {
  return [...text.matchAll(MISSPELLED)].map((match) => match[0]);
}

/** Decode marked UTF-16 before normalization. Keep the NUL fallback for unmarked ASCII. */
export function readable(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le');
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  return (bytes.includes(0) ? Buffer.from(bytes.filter((byte) => byte !== 0)) : bytes).toString('utf8');
}

export interface Misspelled {
  file: string;
  /** From 1; 0 is the path itself. */
  line: number;
  written: string;
}

/** What `files`, paths relative to `root`, misspell. A file that cannot be read is an error, never a clean file. */
export function misspelledIn(root: string, files: readonly string[]): Misspelled[] {
  return files.flatMap((file) => {
    const inPath = misspellings(file).map((written) => ({ file, line: 0, written }));
    const absolute = path.join(root, file);
    const kind = fs.lstatSync(absolute);
    const text = kind.isSymbolicLink() ? fs.readlinkSync(absolute) : readable(fs.readFileSync(absolute));
    if (misspellings(text).length === 0) return inPath;
    return [...inPath, ...text.split('\n').flatMap((line, index) => misspellings(line).map((written) => ({ file, line: index + 1, written })))];
  });
}

/** The files git tracks, minus the ones deleted and not yet committed. */
export function trackedFiles(root: string): string[] {
  const list = (...args: string[]): string[] =>
    execFileSync('git', ['ls-files', '-z', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  const deleted = new Set(list('--deleted'));
  return list().filter((file) => !deleted.has(file));
}

/** Every file under a folder, hidden ones included. */
export function filesUnder(root: string): string[] {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
}

function main(folders: string[]): number {
  const trees = folders.length === 0 ? [{ root: process.cwd(), files: trackedFiles(process.cwd()) }] : folders.map((root) => ({ root, files: filesUnder(root) }));
  let wrong = 0;
  for (const { root, files } of trees) {
    // An empty folder has nothing to be right about: it is the wrong folder.
    if (files.length === 0) throw new Error(`${root} has no files`);
    const found = misspelledIn(root, files);
    wrong += found.length;
    for (const { file, line, written } of found) console.error(line === 0 ? `${file}: the path says «${written}»` : `${file}:${line}: «${written}»`);
    console.log(`${root}: ${files.length} files, ${found.length} misspellings of Mnemosyne`);
  }
  return wrong === 0 ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
