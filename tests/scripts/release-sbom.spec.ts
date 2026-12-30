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
interface Step { uses?: string; with: Record<string, string> }
/** A value as YAML reads it: without its quotes, or without the comment after it. */
const scalar = (text: string): string => {
  const quoted = /^(['"])(.*?)\1(?:\s+#.*)?$/.exec(text.trim());
  return quoted ? quoted[2] : text.trim().replace(/(?:^|\s+)#.*$/, '');
};
/**
 * The items of the block lists of a workflow, each with its own `uses` and its own
 * inputs, in whatever order its keys come. A list item is what starts with a dash,
 * and its keys are the lines that begin where its first key does.
 */
function stepsOf(code: string): Step[] {
  const steps: Step[] = [];
  let at = -1;
  let inputs = -1;
  let key = '';
  for (const line of code.split('\n')) {
    if (line.trim() === '') continue;
    const [, indent, dash] = /^( *)(- +)?/.exec(line) as RegExpExecArray;
    const column = indent.length + (dash?.length ?? 0);
    if (dash && (at === -1 || column <= at)) {
      steps.push({ with: {} });
      at = column;
    } else if (column < at) {
      at = -1;
    }
    if (at === -1) continue;
    const [, name, value] = /^(['"]?[\w-]+['"]?) *:(?: +(.*))?$/.exec(line.slice(column)) ?? [];
    if (name === undefined) continue;
    const step = steps[steps.length - 1];
    if (column === at) {
      key = scalar(name);
      inputs = -1;
      if (key === 'uses') step.uses = scalar(value ?? '');
    } else if (key === 'with') {
      if (inputs === -1) inputs = column;
      if (column === inputs) step.with[scalar(name)] = scalar(value ?? '');
    }
  }
  return steps;
}
const UPLOAD = 'actions/upload-artifact@';
/** Every step that uses `actions/upload-artifact`, that action and no other. */
const uploadsOf = (code: string): Step[] => stepsOf(code).filter((step) => step.uses?.startsWith(UPLOAD));
const refOf = (step: Step): string => (step.uses ?? '').slice(UPLOAD.length);
/** What this workflow must do with the file: one upload, of a released version, with its three inputs in that same step. */
function expectOneUpload(code: string): void {
  const uploads = uploadsOf(code);
  expect(uploads).toHaveLength(1);
  // Nor written in a form this reader does not know, such as `{ uses: … }`.
  expect(code.split('upload-artifact')).toHaveLength(2);
  expect(refOf(uploads[0])).toMatch(RELEASED_REF);
  expect(uploads[0].with).toMatchObject({ name: 'sbom-${{ github.ref_name }}', path: 'sbom.cdx.json', 'if-no-files-found': 'error' });
}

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
    expectOneUpload(CODE);
  });

  it.each(['v7', 'v7.0.2', 'v12.10.0', '0123456789abcdef0123456789abcdef01234567'])('takes %s as a released version of the upload action', (ref) => {
    for (const written of [`${UPLOAD}${ref}`, `${UPLOAD}${ref} # v7.0.2`, `'${UPLOAD}${ref}'`, `"${UPLOAD}${ref}" # v7.0.2`]) {
      expect(uploadsOf(`steps:\n      - uses: ${written}\n        with:\n`).map(refOf), written).toEqual([ref]);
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
    expect(uploadsOf(`steps:\n      - uses: ${action}\n`)).toEqual([]);
  });

  describe('the upload is counted by what its step uses, not by which key comes first', () => {
    const upload = `      - uses: ${UPLOAD}v7\n        with:\n          name: sbom-\${{ github.ref_name }}\n          path: sbom.cdx.json\n          if-no-files-found: error\n`;
    const named = (ref: string, inputs = '          name: copy\n          path: copy.json\n'): string =>
      `      - name: Copy\n        if: always()\n        with:\n${inputs}        uses: ${UPLOAD}${ref}\n`;
    /** A workflow of these cases alone: how the real one is written is not theirs to ask. */
    const withUploads = (...steps: string[]): string =>
      `jobs:\n  sbom:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v7\n      - run: npm ci\n${steps.join('')}`;
    /** The right one, in the three ways to write the same step. */
    const spelled: Array<[string, string]> = [
      ['as the first key', upload],
      ['with a name before it', upload.replace('      - uses:', '      - name: Upload the SBOM\n        uses:')],
      ['between quotes', upload.replace(`${UPLOAD}v7`, `'${UPLOAD}v7.0.2'`)],
    ];
    const its = '          name: sbom-${{ github.ref_name }}\n          path: sbom.cdx.json\n          if-no-files-found: error\n';

    it('one, named, with an exact version and its inputs before `uses`: right', () => {
      expectOneUpload(withUploads(named('v7.0.2', its)));
    });

    describe.each(spelled)('its action %s', (_how, step) => {
      it('alone: right', () => {
        expectOneUpload(withUploads(step));
      });

      it.each(['v7', 'v7.0.2', 'main'])('and a second one, named, at %s: refused', (ref) => {
        const code = withUploads(step, named(ref));
        expect(uploadsOf(code).map(refOf)).toEqual([refOf(uploadsOf(step)[0]), ref]);
        expect(() => expectOneUpload(code)).toThrow(/length/);
      });
    });

    it('one at a branch, and one written as `{ uses: … }` beside the right one: refused', () => {
      const atABranch = withUploads(named('main', its));
      const inBraces = withUploads(upload, `      - { uses: ${UPLOAD}main }\n`);
      expect(() => expectOneUpload(atABranch)).toThrow(/match/);
      expect(() => expectOneUpload(inBraces)).toThrow(/length/);
    });

    it('the inputs of another step do not stand for its own', () => {
      const other = `      - uses: actions/download-artifact@v7\n        with:\n${its}`;
      const after = withUploads(named('v7'), other);
      const before = withUploads(other, `      - uses: ${UPLOAD}v7\n`);
      expect(() => expectOneUpload(after)).toThrow(/match object/);
      expect(() => expectOneUpload(before)).toThrow(/match object/);
    });

    it('reads every step of the workflow there is, in its order', () => {
      expect(stepsOf(CODE).filter((step) => step.uses).map((step) => step.uses?.split('@')[0])).toEqual([
        'actions/checkout', 'actions/setup-node', 'actions/upload-artifact',
      ]);
    });
  });

  it('never swallows its own failure', () => {
    expect(CODE).not.toMatch(/\|\|\s*true|continue-on-error/);
  });
});
