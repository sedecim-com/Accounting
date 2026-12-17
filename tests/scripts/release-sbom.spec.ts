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
    expect(CODE).toMatch(/- uses: actions\/upload-artifact@v\d+\n/);
    const upload = CODE.slice(CODE.indexOf('actions/upload-artifact'));
    expect(upload).toMatch(/^\s+path: sbom\.cdx\.json$/m);
    expect(upload).toMatch(/^\s+if-no-files-found: error$/m);
    expect(upload).toMatch(/^\s+name: sbom-\$\{\{ github\.ref_name \}\}$/m);
  });

  it('never swallows its own failure', () => {
    expect(CODE).not.toMatch(/\|\|\s*true|continue-on-error/);
  });
});
