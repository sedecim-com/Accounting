/**
 * Each version tag publishes a CycloneDX SBOM as an artifact of its workflow
 * run (MNE-001-258, decided in #338 as MNE-001-257). The workflow cannot run
 * here, so these tests hold its shape: what triggers it, what it may do, what
 * it generates and what it uploads. The Node major is read from ci.yml, never
 * copied, so the SBOM describes the tree CI tested. The generator is fetched
 * by npx, so its version is pinned exactly: a range would let a tag publish
 * whatever the registry served that day.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const WORKFLOW_PATH = '.github/workflows/release-sbom.yml';
const exists = fs.existsSync(path.join(ROOT, WORKFLOW_PATH));
const WF = exists ? read(WORKFLOW_PATH) : '';
/** YAML comments say why; the assertions judge only what runs. */
const CODE = WF.replace(/^[ \t]*#.*$/gm, '');

/**
 * A reference that names a released version of an action: its major (`v7`), the
 * exact version (`v7.0.2`) or the commit of one (40 hexadecimal digits). A
 * branch, `latest`, a half-written version or a cut hash is none of them.
 */
const RELEASED_REF = /^(?:v[1-9]\d*(?:\.\d+\.\d+)?|[0-9a-f]{40})$/;
/** The references of every step that uses `actions/upload-artifact`, that action and no other. */
const uploadRefs = (code: string): string[] =>
  [...code.matchAll(/^\s+- uses: actions\/upload-artifact@(\S*)(?: +#.*)?$/gm)].map((m) => m[1]);

describe('the release SBOM workflow', () => {
  it('exists as its own workflow file', () => {
    expect(exists).toBe(true);
  });

  it('runs on a pushed v* tag and on nothing else', () => {
    expect(CODE).toMatch(/^on:\n {2}push:\n {4}tags:\n {6}- 'v\*'\n\n/m);
    expect(CODE).not.toMatch(/pull_request|branches:|workflow_dispatch|schedule:/);
  });

  it('holds a read-only token', () => {
    expect(CODE).toMatch(/^permissions:\n {2}contents: read\n\n/m);
    expect(CODE).not.toMatch(/: write\b/);
  });

  it('installs the locked tree on the Node major CI uses', () => {
    const ciNode = read('.github/workflows/ci.yml').match(/NODE_VERSION: '(\d+)'/)?.[1];
    expect(ciNode).toMatch(/^\d+$/);
    expect(CODE).toContain(`NODE_VERSION: '${ciNode}'`);
    expect(CODE).toContain('node-version: ${{ env.NODE_VERSION }}');
    expect(CODE).toMatch(/^\s+- run: npm ci$/m);
  });

  it('generates a CycloneDX SBOM after npm ci, with a generator pinned to an exact version', () => {
    const generate = CODE.match(/^\s+- run: (npx --yes @cyclonedx\/cyclonedx-npm@(\S+) .*)$/m);
    expect(generate?.[2]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(generate?.[1]).toContain('--output-file sbom.cdx.json');
    expect(generate?.[1]).toMatch(/--spec-version \d+\.\d+/);
    expect(CODE.indexOf(generate?.[1] ?? '\0')).toBeGreaterThan(CODE.indexOf('- run: npm ci'));
  });

  it('uploads that file as an artifact, and fails when it is missing', () => {
    const refs = uploadRefs(CODE);
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatch(RELEASED_REF);
    const upload = CODE.slice(CODE.indexOf('actions/upload-artifact'));
    expect(upload).toMatch(/^\s+path: sbom\.cdx\.json$/m);
    expect(upload).toMatch(/^\s+if-no-files-found: error$/m);
    expect(upload).toMatch(/^\s+name: sbom-\$\{\{ github\.ref_name \}\}$/m);
  });

  it.each(['v7', 'v7.0.2', 'v12.10.0', '0123456789abcdef0123456789abcdef01234567'])('takes %s as a released version of the upload action', (ref) => {
    for (const line of [`      - uses: actions/upload-artifact@${ref}`, `      - uses: actions/upload-artifact@${ref} # v7.0.2`]) {
      expect(uploadRefs(`steps:\n${line}\n        with:\n`)).toEqual([ref]);
    }
    expect(ref).toMatch(RELEASED_REF);
  });

  it.each(['', 'main', 'latest', 'v', 'v0', '7.0.2', 'v7.', 'v7.0', 'v7.0.2.1', 'v7.0.2-beta', 'v7x', '0123456', 'v7.0.2;'])(
    'refuses «%s», which names no released version',
    (ref) => {
      expect(ref).not.toMatch(RELEASED_REF);
    }
  );

  it.each(['other/upload-artifact@v7', 'actions/upload-artifact-fork@v7', 'actions/download-artifact@v7'])('does not take %s for the upload action', (action) => {
    expect(uploadRefs(`steps:\n      - uses: ${action}\n`)).toEqual([]);
  });

  it('never swallows its own failure', () => {
    expect(CODE).not.toMatch(/\|\|\s*true|continue-on-error/);
  });
});
