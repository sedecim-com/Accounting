import { entityRungOf } from '../services/jurisdiction/jurisdiction.js';
import type { AgentContext } from './context.js';
import { resolveLanguage, type AgentLanguage } from './providers/config.js';

/** The language of an agent session: the person's own choice, else its entity's (#655). */
export function sessionLanguage(ctx: Pick<AgentContext, 'entityName' | 'country' | 'language'>): AgentLanguage {
  return resolveLanguage(entityRungOf(ctx));
}
