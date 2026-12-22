import { describe, expect, it } from 'vitest';
import { judgeLanguage } from '../../scripts/language/extract.js';
import { AppError, textIn, type KeyedText } from '../../src/utils/errors.js';

/** The two languages of one text: the English is what `message` and the machine formats carry. */
export interface Said {
  readonly en: string;
  readonly es: string;
}

/** One place that speaks: its name, and how to make it say its text. */
export type Site = readonly [name: string, act: () => Promise<Said>];

/** What a service hands to its surface: a key, prose, or several of them in a row. */
export function said(text: string | KeyedText | ReadonlyArray<string | KeyedText> | null | undefined): Said {
  const parts = Array.isArray(text) ? (text as ReadonlyArray<string | KeyedText>) : [text as string | KeyedText];
  if (parts.some((part) => part === null || part === undefined)) throw new Error('the site said nothing');
  return { en: parts.map((p) => textIn(p, 'en')).join(' '), es: parts.map((p) => textIn(p, 'es')).join(' ') };
}

/** The refusal of `act`, with its code and its status checked: neither changes with the text. */
export async function refusal(act: () => unknown, code: string, statusCode: number): Promise<Said> {
  const error = await Promise.resolve().then(act).then(() => undefined, (e: unknown) => e);
  if (!(error instanceof AppError)) throw new Error(`expected a refusal, got ${String(error)}`);
  expect(error).toMatchObject({ statusCode, code });
  return { en: error.message, es: error.localized('es') };
}

/**
 * Two checks over the same sites. The Spanish of each one is compared with
 * `fixture`, recorded by the same spec on the code before the change, so the
 * twin is what the site printed, byte for byte. The English is another text,
 * and reads as English once the names a reader types are taken out.
 */
export function textsByKey(task: string, fixture: string, sites: readonly Site[]): void {
  describe(`${task} · the Spanish is what each site printed before`, () => {
    it('matches the texts recorded on the base', async () => {
      const texts: Record<string, string> = {};
      for (const [name, act] of sites) texts[name] = (await act()).es;
      await expect(`${JSON.stringify(texts, null, 2)}\n`).toMatchFileSnapshot(fixture);
    });
  });
  describe(`${task} · the English comes from the catalogue`, () => {
    it.each(sites)('%s', async (_name, act) => {
      const { en, es } = await act();
      expect(en).not.toBe(es);
      expect(judgeLanguage(en.replace(/`[^`]*`/g, '').replace(/\S*[/_]\S*/g, '')).spanish, en).toBe(false);
    });
  });
}
