/** How a column keeps its list: as one, as a text with the JSON of one inside, or as anything else. */
export type StoredForm = 'list' | 'text' | 'unreadable';

/**
 * A jsonb column of `users` that should hold a list (roles, permissions,
 * entities), as it is kept. Another tool may have written the list as a text
 * with the JSON inside, or something that is no list at all: an object, a
 * number, a text that is no JSON, a text inside a text.
 *
 * SECURITY: not every check reads the same forms. The API reads the first two;
 * `assertEntityAdministrator` reads a list alone; the approval of unattended
 * use (unattended-grants.ts) asks Postgres (`?`, `?|`), which finds a text in a
 * list, and also the key of an object or a bare text. So whoever rewrites one
 * of these columns has to know its form (entity-access.ts): normalising it
 * opens checks that nobody asked to open (MNE-001-1403).
 */
export function readStoredList(value: unknown): { form: StoredForm; items: unknown[] } {
  if (Array.isArray(value)) return { form: 'list', items: value };
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) return { form: 'text', items: parsed };
    } catch {
      // Not JSON: unreadable, as below.
    }
  }
  return { form: 'unreadable', items: [] };
}

/**
 * The texts that list holds, in their order. Whoever reads those columns to
 * let a person into the API, or to show, count or take away on the terminal
 * goes through here, so both say the same (MNE-001-1403).
 */
export function textsOfStoredList(value: unknown): string[] {
  return readStoredList(value).items.filter((v): v is string => typeof v === 'string');
}
