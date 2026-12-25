import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import {
  compareFingerprints,
  explain,
  fingerprintOf,
  parseRecorded,
  readRecorded,
  readTree,
  RECORD_PATH,
  renderFingerprints,
  withAccepted,
  withAdded,
  type Fingerprints,
} from '../../scripts/migration-fingerprints.js';

/**
 * Three fingerprints written out LITERALLY, for the reason HISTORICOS is in
 * migration-numbering.spec.ts: a record regenerated from the tree agrees with
 * the tree whatever the tree says, so every comparison below would pass after
 * somebody rewrote a migration and the record with it. These three do not come
 * from the record. They are the schema everything else stands on, the
 * isolation between tenants, and the ledger nobody can rewrite. An approved
 * edit of one of them changes this list too, in the same diff.
 */
const WRITTEN_OUT: Fingerprints = {
  '001_core_schema.sql': '9631cd4f93822776e87baa08131101d36b0018c2d084946e0a4b4fe89f32efb0',
  '014_rls_tenant_isolation.sql': 'e7c8cf92c942ebb0992bbe5235f370814fce038870b7716f6c3dd0e36a9495a5',
  '041_el_mayor_inviolable.sql': '37d08f0a4fab91063442d10f87fa5e8e1437221cc2c6b980bf5be05c5fbc3775',
};

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);

describe('a merged migration does not change without somebody seeing it (#1822)', () => {
  it('every migration in the tree is the text that was recorded', () => {
    // The gate. An empty list is the only green: each sentence names a file
    // and says what to do about it, so the red needs no second command.
    expect(explain(compareFingerprints(readRecorded(), readTree()))).toEqual([]);
  });

  it('the record still says what was written out here for three of them', () => {
    const recorded = readRecorded();
    for (const [name, fingerprint] of Object.entries(WRITTEN_OUT)) {
      expect(recorded[name], name).toBe(fingerprint);
    }
  });

  it('the published file is in the form --add writes, so adding a migration adds one line', () => {
    const published = fs.readFileSync(RECORD_PATH, 'utf8').replace(/\r\n/g, '\n');
    expect(published).toBe(renderFingerprints(readRecorded()));
  });
});

describe('the fingerprint', () => {
  it('is the SHA-256 of the bytes', () => {
    // The published test vector for "abc" (FIPS 180-2, appendix B.1).
    expect(fingerprintOf('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(fingerprintOf(Buffer.from('abc'))).toBe(fingerprintOf('abc'));
  });

  it('reads CRLF as LF, and nothing else as the same text', () => {
    const merged = 'ALTER TABLE t ADD COLUMN c INT;\n-- done\n';
    expect(fingerprintOf(merged.replace(/\n/g, '\r\n'))).toBe(fingerprintOf(merged));
    expect(fingerprintOf('a\r\n\r\nb\r\n')).toBe(fingerprintOf('a\n\nb\n'));
    expect(fingerprintOf(merged.replace('INT', 'int'))).not.toBe(fingerprintOf(merged));
    expect(fingerprintOf(`${merged} `)).not.toBe(fingerprintOf(merged));
    // A carriage return that is not a line ending is content, not a line ending.
    expect(fingerprintOf('a\rb')).not.toBe(fingerprintOf('ab'));
    expect(fingerprintOf('a\rb')).not.toBe(fingerprintOf('a\nb'));
    // Two bytes that are not valid UTF-8 would decode to the same character.
    expect(fingerprintOf(Buffer.from([0x61, 0xff]))).not.toBe(fingerprintOf(Buffer.from([0x61, 0xfe])));
  });
});

describe('what the comparison names', () => {
  const recorded: Fingerprints = { '001_a.sql': A, '002_b.sql': B };

  it('nothing, when the tree is what was recorded', () => {
    expect(compareFingerprints(recorded, { ...recorded })).toEqual({ changed: [], missing: [], unrecorded: [] });
    expect(explain(compareFingerprints(recorded, { ...recorded }))).toEqual([]);
  });

  it('a recorded migration whose text changed, with both ways out', () => {
    const differences = compareFingerprints(recorded, { '001_a.sql': A, '002_b.sql': C });
    expect(differences).toEqual({ changed: ['002_b.sql'], missing: [], unrecorded: [] });
    const [sentence, ...rest] = explain(differences);
    expect(rest).toEqual([]);
    expect(sentence).toMatch(/^002_b\.sql is not the text that was merged/);
    expect(sentence).toMatch(/add a new migration/);
    expect(sentence).toMatch(/--accept 002_b\.sql/);
  });

  it('a recorded migration that was deleted', () => {
    const differences = compareFingerprints(recorded, { '001_a.sql': A });
    expect(differences).toEqual({ changed: [], missing: ['002_b.sql'], unrecorded: [] });
    expect(explain(differences)).toEqual([expect.stringMatching(/^002_b\.sql was merged and is no longer in the tree/)]);
  });

  it('a recorded migration that was renamed: the old name is missing and the new one has no line', () => {
    const differences = compareFingerprints(recorded, { '001_a.sql': A, '002_c.sql': B });
    expect(differences).toEqual({ changed: [], missing: ['002_b.sql'], unrecorded: ['002_c.sql'] });
  });

  it('a new migration, with the command that records it', () => {
    const differences = compareFingerprints(recorded, { ...recorded, '003_c.sql': C });
    expect(differences).toEqual({ changed: [], missing: [], unrecorded: ['003_c.sql'] });
    expect(explain(differences)).toEqual([expect.stringMatching(/^003_c\.sql has no fingerprint yet.*--add/)]);
  });
});

describe('--add', () => {
  const recorded: Fingerprints = { '001_a.sql': A, '002_b.sql': B };

  it('records the new migration and leaves every recorded line as it was', () => {
    const next = withAdded(recorded, { ...recorded, '003_c.sql': C });
    expect(next).toEqual({ '001_a.sql': A, '002_b.sql': B, '003_c.sql': C });
    // One line more and no line different: what a reviewer sees in the PR
    // that brings a migration is that migration and nothing else.
    const before = renderFingerprints(recorded).split('\n');
    const after = renderFingerprints(next).split('\n');
    expect(after.filter((line) => !before.includes(line))).toEqual([`${C}  003_c.sql`]);
    expect(before.filter((line) => !after.includes(line))).toEqual([]);
  });

  it('does not forgive an edited migration: its line stays, and the comparison still names it', () => {
    const tree = { '001_a.sql': C, '002_b.sql': B, '003_c.sql': C };
    const next = withAdded(recorded, tree);
    expect(next['001_a.sql']).toBe(A);
    expect(compareFingerprints(next, tree).changed).toEqual(['001_a.sql']);
  });

  it('does not drop the line of a migration that is gone', () => {
    const next = withAdded(recorded, { '001_a.sql': A });
    expect(next).toEqual(recorded);
  });
});

describe('--accept', () => {
  const recorded: Fingerprints = { '001_a.sql': A, '002_b.sql': B, '003_c.sql': C };

  it('rewrites the line of the file named and of no other', () => {
    const tree = { '001_a.sql': B, '002_b.sql': A, '003_c.sql': C };
    const next = withAccepted(recorded, tree, ['002_b.sql']);
    expect(next).toEqual({ '001_a.sql': A, '002_b.sql': A, '003_c.sql': C });
    expect(compareFingerprints(next, tree).changed).toEqual(['001_a.sql']);
  });

  it('drops the line of a named file that is gone', () => {
    const next = withAccepted(recorded, { '001_a.sql': A, '003_c.sql': C }, ['002_b.sql']);
    expect(next).toEqual({ '001_a.sql': A, '003_c.sql': C });
  });

  it('refuses a name that was never recorded: that is what --add is for', () => {
    expect(() => withAccepted(recorded, { ...recorded, '004_d.sql': A }, ['004_d.sql'])).toThrow(
      /not recorded.*004_d\.sql.*--add/
    );
  });
});

describe('the published file', () => {
  it('is in the format of sha256sum, under a head the tool skips, in the order the runner applies', () => {
    const fingerprints = { '010_b.sql': B, '002_a.sql': A };
    const lines = renderFingerprints(fingerprints).trimEnd().split('\n');
    expect(lines.slice(-2)).toEqual([`${A}  002_a.sql`, `${B}  010_b.sql`]);
    expect(lines.slice(0, -2).every((line) => line.startsWith('#'))).toBe(true);
    expect(parseRecorded(renderFingerprints(fingerprints))).toEqual(fingerprints);
    // A checkout that converts line endings converts this file too.
    expect(parseRecorded(renderFingerprints(fingerprints).replace(/\n/g, '\r\n'))).toEqual(fingerprints);
  });

  it('refuses a line it cannot read, by its number, instead of skipping it', () => {
    // A skipped line would be a migration nobody is watching any more.
    expect(() => parseRecorded(`# head\n${A}  001_a.sql\n${B} 002_b.sql\n`)).toThrow(/:3 is not/);
    expect(() => parseRecorded(`${A.slice(1)}  001_a.sql\n`)).toThrow(/:1 is not/);
    expect(() => parseRecorded(`${A}  001_a.txt\n`)).toThrow(/:1 is not/);
  });

  it('refuses the same migration recorded twice', () => {
    expect(() => parseRecorded(`${A}  001_a.sql\n${B}  001_a.sql\n`)).toThrow(/:2 records 001_a\.sql twice/);
  });
});
