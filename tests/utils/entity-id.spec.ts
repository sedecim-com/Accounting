import { describe, expect, it } from 'vitest';
import { canonicalEntityId, distinctEntityIds, spelledEntityId, usualSpellings } from '../../src/utils/entity-id.js';

// MNE-001-1403 (#1306): one rule says which entity a stored, signed or typed id names.
describe('the entity an id spells', () => {
  const id = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  const bare = id.replaceAll('-', '');

  it('every spelling Postgres reads is the same id', () => {
    for (const text of [id, id.toUpperCase(), `{${id}}`, bare, `{${bare.toUpperCase()}}`, '0a1b-2c3d-4e5f-4a6b-8c7d-9e0f-1a2b-3c4d']) {
      expect(spelledEntityId(text)).toBe(id);
      expect(canonicalEntityId(text)).toBe(id);
    }
  });

  it('the usual spellings of an id are twelve, and each of them is that id and no other', () => {
    const usual = usualSpellings(id);
    expect(new Set(usual).size).toBe(12);
    expect(usual).toEqual(expect.arrayContaining([id, id.toUpperCase(), `{${id}}`, bare, `{${bare.toUpperCase()}}`, '0a1b-2c3d-4e5f-4a6b-8c7d-9e0f-1a2b-3c4d']));
    expect(usual.map((text) => spelledEntityId(text))).toEqual(usual.map(() => id));
  });

  it('any other text spells none and stays as it came', () => {
    for (const text of ['', 'Alfa', id.slice(1), `${id}0`, `{${id}`, `${id}}`, `${id}-`, id.replace('-', '--'), `0-${bare.slice(1)}`, ` ${id}`]) {
      expect(spelledEntityId(text)).toBeNull();
      expect(canonicalEntityId(text)).toBe(text);
    }
    expect(canonicalEntityId(undefined)).toBeUndefined();
    expect(canonicalEntityId(7)).toBe(7);
  });

  it('a list names each entity once, in its order, and a text that spells none is only itself', () => {
    const second = id.replace('0a1b', 'ffff');
    expect(distinctEntityIds([id.toUpperCase(), second, `{${id}}`, 'Alfa', bare, 'alfa', 'Alfa'])).toEqual([id, second, 'Alfa', 'alfa']);
    expect(distinctEntityIds([])).toEqual([]);
  });
});
