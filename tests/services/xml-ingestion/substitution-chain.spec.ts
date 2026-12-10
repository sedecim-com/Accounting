import { describe, it, expect } from 'vitest';
import { standingSubstitute, substitutedChain, type SubstitutionLink } from '../../../src/services/xml-ingestion/substitution-chain.js';

// MNE-001-1032 (#1073) · The two walks of a chain of nodes 04, over the issuer's links as the one query reads them.
const link = (uuid: string, names: string[], rejected = false): SubstitutionLink =>
  ({ uuid, names: names.map((n) => n.toLowerCase()), rejected });

describe('substitutedChain: back from a CFDI to every one it substitutes', () => {
  it('in A ← B ← C, C reaches B directly and A through B; a name in any case is the same CFDI', () => {
    const links = [link('B', ['a']), link('C', ['B'])];
    expect(substitutedChain('C', ['b'], links)).toEqual([{ uuid: 'b', through: [] }, { uuid: 'a', through: ['B'] }]);
  });

  it('a cycle, and a node naming the CFDI itself, end the walk: each UUID once', () => {
    const links = [link('A', ['c']), link('B', ['a']), link('C', ['b'])];
    expect(substitutedChain('C', ['B'], links)).toEqual([{ uuid: 'b', through: [] }, { uuid: 'a', through: ['B'] }]);
  });

  it('nothing named, nothing reached: the links of other chains are not followed', () => {
    expect(substitutedChain('C', [], [link('B', ['a'])])).toEqual([]);
  });
});

describe('standingSubstitute: forward from a CFDI to the nearest substitute nobody rejected', () => {
  it('the direct one when it stands; through a rejected one, the next; none when every one is rejected', () => {
    expect(standingSubstitute('A', [link('B', ['a']), link('C', ['b'])])).toEqual({ uuid: 'B', through: [] });
    expect(standingSubstitute('a', [link('B', ['A'], true), link('C', ['b'])])).toEqual({ uuid: 'C', through: ['B'] });
    expect(standingSubstitute('A', [link('B', ['a'], true), link('C', ['b'], true)])).toBeNull();
  });

  it('a cycle of rejected ones ends the walk', () => {
    expect(standingSubstitute('A', [link('B', ['a', 'c'], true), link('C', ['b'], true)])).toBeNull();
  });
});
