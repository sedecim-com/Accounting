import { defaultUrlTransform } from 'react-markdown';

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const OBSIDIAN_NOTE_PREFIX = 'obsidian-note://';
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;

/**
 * SECURITY: Sanitizes URLs rendered from Markdown (Obsidian KB notes, user text).
 *
 * Allows:
 * - Internal Obsidian wikilink targets (`obsidian-note://...`), which are handled
 *   by the link renderer as safe internal SPA navigation buttons (never raw `<a href>`).
 * - In-page anchors (`#section`).
 * - Safe relative paths (`/path`, `./path`, `../path`) while rejecting protocol-relative (`//evil.test`).
 * - Absolute URLs whose protocol is strictly `http:`, `https:`, or `mailto:`.
 *
 * Blocks `javascript:`, `vbscript:`, `data:`, `file:`, `blob:`, mixed-case or
 * control-char-obfuscated schemes, returning `''` (empty string).
 */
export function sanitizeMarkdownUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string') return '';
  const cleaned = rawUrl.replace(CONTROL_CHARS_RE, '').trim();
  if (!cleaned) return '';

  if (cleaned.startsWith(OBSIDIAN_NOTE_PREFIX)) {
    const encodedTarget = cleaned.slice(OBSIDIAN_NOTE_PREFIX.length);
    return encodedTarget.length > 0 ? cleaned : '';
  }

  if (cleaned.startsWith('#')) {
    return cleaned;
  }

  // Reject protocol-relative URLs (e.g. //evil.example/payload)
  if (cleaned.startsWith('//')) {
    return '';
  }

  // Allow safe relative paths (/foo, ./foo, ../foo)
  if (cleaned.startsWith('/') || cleaned.startsWith('./') || cleaned.startsWith('../')) {
    return cleaned;
  }

  // Run react-markdown's built-in sanitizer first, then verify the parsed protocol strictly
  const transformed = defaultUrlTransform(cleaned);
  if (!transformed) return '';

  try {
    const parsed = new URL(transformed);
    if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      return '';
    }
    return transformed;
  } catch {
    // Reject anything with a colon before the first slash/query/hash (obfuscated schemes)
    const firstDelim = cleaned.search(/[/?#]/);
    const prefix = firstDelim === -1 ? cleaned : cleaned.slice(0, firstDelim);
    if (prefix.includes(':')) {
      return '';
    }
    return transformed;
  }
}

export function isSafeRelativeHref(href: string | undefined): boolean {
  if (!href) return false;
  const cleaned = href.replace(CONTROL_CHARS_RE, '').trim();
  if (!cleaned || cleaned.startsWith('//')) return false;
  return cleaned.startsWith('/') || cleaned.startsWith('./') || cleaned.startsWith('../');
}

export function isSafeExternalHref(href: string | undefined): boolean {
  if (!href) return false;
  const sanitized = sanitizeMarkdownUrl(href);
  if (!sanitized || sanitized.startsWith(OBSIDIAN_NOTE_PREFIX) || sanitized.startsWith('#')) {
    return false;
  }
  try {
    const parsed = new URL(sanitized);
    return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}
