/** The spellings of a UUID that Postgres reads: either case, braces around it, a hyphen after any group of four digits or none. */
const SPELLED_UUID = /^(\{?)([0-9a-f]{4}(?:-?[0-9a-f]{4}){7})(\}?)$/i;

/**
 * The id a text spells, written as Postgres writes it, or null when it spells none.
 *
 * MNE-001-1403 · `users.accessible_entities` is JSON with no foreign key, so it keeps
 * whatever spelling a tool wrote. Whoever compares an entity of that list, of a token or
 * of a request goes through here: what `user show` recognises is what the API lets in,
 * and what `user access remove` takes away.
 */
export function spelledEntityId(text: string): string | null {
  const [, open, digits, close] = SPELLED_UUID.exec(text) ?? [];
  if (digits === undefined || (open === '') !== (close === '')) return null;
  return digits.toLowerCase().replaceAll('-', '').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** That id, or the value as it came when it spells none: such a one is only equal to itself. */
export const canonicalEntityId = <T>(id: T): T | string => (typeof id === 'string' ? (spelledEntityId(id) ?? id) : id);

/**
 * The canonical `id` in the spellings another tool writes: in either case, with braces or
 * none, hyphenated as Postgres does, every four digits or not at all. Twelve, each of `id`.
 */
export function usualSpellings(id: string): string[] {
  const digits = id.replaceAll('-', '');
  return [id, digits, digits.replace(/(.{4})(?=.)/g, '$1-')].flatMap((s) => [s, s.toUpperCase()]).flatMap((s) => [s, `{${s}}`]);
}

/** The entities a list names, in its order and each once: what `user show` prints is what `user list` counts. */
export const distinctEntityIds = <T>(ids: readonly T[]): Array<T | string> => [...new Set(ids.map((id) => canonicalEntityId(id)))];
