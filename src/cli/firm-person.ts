import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { currentTenant } from '../database/connection.js';
import { personGrants, portfolioCallerOf, type PortfolioCaller } from '../services/portfolio/portfolio-service.js';
import { usageError } from './kernel/index.js';

/** The person at the terminal, and the entities of the firm they were granted. */
export interface FirmPerson {
  email: string;
  permissions: string[];
  caller: PortfolioCaller;
}

/**
 * Who asks, and over which entities, for a command that reads several clients
 * at once (MNE-001-1264, MNE-001-1265). A request to the API brings both in
 * its token; the terminal has none, so the person is the one of the session or
 * of `--user`, and their grants are read from the database.
 */
export async function firmPerson(opts: { tenant?: string; user?: string }): Promise<FirmPerson> {
  bootstrapTenant(opts.tenant);
  const tenantId = currentTenant();
  if (!tenantId) throw usageError({ key: 'cli.firm.unknown' });
  const { userId, email } = await resolveReviewer(tenantId, opts.user);
  const { entities, permissions } = await personGrants(tenantId, userId);
  return { email, permissions, caller: portfolioCallerOf({ user: { tenant_id: tenantId, entities } }) };
}
