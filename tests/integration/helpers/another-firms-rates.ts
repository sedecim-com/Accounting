import { randomUUID } from 'node:crypto';
import { clientePropio } from './catalogos-globales.js';
import { exigirPar, fijarTipo } from '../../../src/services/fx/rate-service.js';

/** Far from any rate a spec uses: a figure computed with it cannot pass for the firm's own. */
export const ANOTHER_FIRMS_RATE = '99.0000';

/**
 * Another firm of the installation records USD/MXN at 99 for these days, as
 * `fx rate set` would (MNE-001-656). Called in the set-up of a spec whose
 * figures come from the rates of its own firm, every figure of that spec also
 * says that a firm converts with what it recorded. Returns the other firm.
 */
export async function anotherFirmRecords(
  days: readonly string[],
  sources: readonly ('dof' | 'banco_mexico' | 'manual')[] = ['dof']
): Promise<{ tenantId: string; userId: string }> {
  const [tenantId, userId] = [randomUUID(), randomUUID()];
  const tag = tenantId.slice(0, 8);
  const client = await clientePropio();
  try {
    await client.query('INSERT INTO tenants (id, name, subdomain, schema_name) VALUES ($1, $2, $3, $4)', [
      tenantId, `Another firm ${tag}`, `another-${tag}`, `s_another_${tag}`,
    ]);
    await client.query(
      `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name) VALUES ($1, $2, $3, 'x', 'Another', 'Firm')`,
      [userId, tenantId, `another-${tag}@example.test`]
    );
  } finally {
    await client.end();
  }
  for (const day of days) {
    for (const source of sources) {
      await fijarTipo({ par: exigirPar('USD/MXN'), fecha: day, tasa: ANOTHER_FIRMS_RATE, fuente: source, creadoPor: userId });
    }
  }
  return { tenantId, userId };
}
