/**
 * The texts a jsonb column of `users` holds (roles, permissions, entities), in
 * their order. Another tool may have written the list as a text with the JSON
 * inside, or left something in it that is no text: whoever reads those columns
 * goes through here, so what the API lets a person do is what the terminal
 * shows, counts and takes away (MNE-001-1403).
 */
export function textsOfStoredList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  }
  return [];
}
