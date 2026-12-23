// ============================================================
// THE LOCALE TAGS: which ones exist, and how each may be spelled.
//
// Apart from the resolver (`src/i18n/locale.ts`, which re-exports them)
// because `src/services` judges a tag too (`legal_entities.language`, #651)
// and must not reach the language catalog: a service that could resolve a
// language would only ever know the PROCESS's (E4.2
// `report-labels-come-from-the-catalog`). Nothing here reads a flag, a file or
// the environment.
// ============================================================

/**
 * The locales this system speaks. TWO for now (owner decision D12, 2026-09-07):
 * not a technical limit but the refusal to publish a language nobody maintains.
 * A third is one row here and one more catalog file.
 */
export const LOCALES = ['es-MX', 'en-US'] as const;

export type Locale = (typeof LOCALES)[number];

/**
 * The spellings that are accepted, and those that are NOT.
 *
 * `es` and `en` are in because they are already written in today's
 * configuration files (the schema's `language` key is `'en' | 'es'`) and in the
 * `MNEMOSINE_LANG` of shell profiles.
 *
 * `es-ES` and `pt-BR` are NOT, not even falling to their language. Whoever
 * writes `es-ES` also expects the Spanish format (thousands with a point, the
 * euro), and here the format is set by the entity's jurisdiction: taking it
 * silently as `es-MX` would confirm an expectation the formatter will not meet.
 */
const CANONICAL_BY_TAG = new Map<string, Locale>([
  ['es', 'es-MX'],
  ['es-mx', 'es-MX'],
  ['en', 'en-US'],
  ['en-us', 'en-US'],
]);

/**
 * The ONLY validation of a locale in the tree: the canonical spelling, or
 * `null` when the tag is not one this system speaks.
 *
 * That it is the only one matters: the schema of `mnemosine.config.json` leaves
 * `locale` a free string on purpose, so the alias table and the case folding
 * are not repeated there. Two tables drift apart.
 */
export function normalizeLocale(raw: string | null | undefined): Locale | null {
  if (typeof raw !== 'string') return null;
  const tag = raw.trim().toLowerCase();
  if (tag === '') return null;
  return CANONICAL_BY_TAG.get(tag) ?? null;
}
