import { entityRungOf } from '../services/jurisdiction/jurisdiction.js';
import type { AgentContext } from './context.js';
import { resolveLanguage, type AgentLanguage } from './providers/config.js';

/** How an instruction to the model names the language to write in. */
export const LANGUAGE_LINE: Readonly<Record<AgentLanguage, string>> = {
  es: 'Always respond in Spanish',
  en: 'Always respond in English',
};

/** The language of an agent session: the person's own choice, else its entity's (#655). */
export function sessionLanguage(ctx: Pick<AgentContext, 'entityName' | 'country' | 'language'>): AgentLanguage {
  return resolveLanguage(entityRungOf(ctx));
}
