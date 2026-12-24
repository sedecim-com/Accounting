import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { generarCatalogoCuentas } from '../../src/services/sat/anexo24/index.js';
import { generarBalanza, verificarBalanza } from '../../src/services/sat/anexo24/balanza-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { textIn } from '../../src/utils/errors.js';

/**
 * MNE-001-1281 · With `omitir_y_avisar` the catalogue leaves out the
 * ungrouped account that has nothing to declare, and refuses the one that
 * has: RMF 2026 rule 2.8.1.5 fr. I wants the same account number in the
 * catalogue and in the balance of the period.
 *
 * Two ungrouped accounts: 9901 takes 5,000.00 in June and carries them into
 * July; 9902 never moves. In May both are at zero.
 */

const MAY = 5;
const JULY = 7;

let f: Fixture;

async function account(code: string, parent: string | null, groupingCode: string | null): Promise<void> {
  const r = await query<{ id: string }>(
    `INSERT INTO accounts (code, name, account_type, normal_balance, currency_code, entity_id, parent_id,
                           codigo_agrupador_sat, created_by)
     VALUES ($1, 'Ungrouped case', 'asset', 'debit', 'MXN', $2, $3, $4, $5) RETURNING id`,
    [code, f.entityId, parent === null ? null : f.cuentas[parent], groupingCode, f.userId]
  );
  f.cuentas[code] = r.rows[0].id;
}

const catalogue = (month: number) =>
  generarCatalogoCuentas(
    { tenantId: f.tenantId, entityId: f.entityId },
    { entityId: f.entityId, anio: 2026, mes: month, userId: f.userId }
  );

const blocked = (r: Awaited<ReturnType<typeof catalogue>>) =>
  r.hallazgos.filter((h) => h.severidad === 'bloquea').map((h) => h.numCta);

beforeAll(async () => {
  f = await crearInquilino('Ungrouped accounts');
  await seedPolicies({ tenantId: f.tenantId });
  await resolvePolicy({ tenantId: f.tenantId }, 'anexo24_cuenta_sin_agrupador', 'omitir_y_avisar', f.userId);
  await query(`UPDATE accounts SET codigo_agrupador_sat = '102.01' WHERE entity_id = $1`, [f.entityId]);
  await account('9901', null, null);
  await account('9902', null, null);
  await createJournalEntry(
    f.entityId,
    fechaEnPeriodo(6, 10),
    JournalEntryType.STANDARD,
    'June sale',
    [
      { account_id: f.cuentas['9901'], debit_amount: '5000.0000', credit_amount: null, description: 'June sale' },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '5000.0000', description: 'June sale' },
    ],
    f.userId,
    { autoPost: true }
  );
}, 120_000);

beforeEach(async () => {
  await query(`UPDATE accounts SET parent_id = NULL WHERE entity_id = $1 AND code IN ('9901', '9902')`, [f.entityId]);
});

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('omitir_y_avisar', () => {
  it('blocks the account that carries 5,000.00 into July, and leaves out the one at zero', async () => {
    const r = await catalogue(JULY);
    expect(r.puedeEntregarse).toBe(false);
    expect(r.xml).toBeNull();
    expect(r.artefacto).toBeNull();
    expect(blocked(r)).toEqual(['9901']);
    const finding = r.hallazgos.find((h) => h.numCta === '9901');
    expect(finding?.messageKey).toBeDefined();
    for (const lang of ['en', 'es'] as const) {
      const text = textIn(finding!.messageKey!, lang);
      expect(text).toContain('account map set 9901 --scheme sat-agrupador');
      expect(text).toContain('2.8.1.5');
    }
    expect(r.omitidas.map((o) => o.code)).toEqual(['9902']);
    expect(r.hallazgos.find((h) => h.regla === 'CAT-SIN-AGRUPADOR-OMITIDAS')?.mensaje).toContain('9902');
  });

  it('with both at zero the file comes out, and the balance of the month names neither', async () => {
    const r = await catalogue(MAY);
    expect(r.puedeEntregarse).toBe(true);
    expect(r.xml).not.toContain('NumCta="990');
    expect(r.omitidas.map((o) => o.code).sort()).toEqual(['9901', '9902']);

    const balance = await generarBalanza(f.entityId, { periodo: '2026-05' });
    expect(balance.xml).not.toContain('NumCta="990');
    expect(balance.xml).toContain('NumCta="4100"');
  });

  it('the balance of July still names the account with the figure, and is refused for it', async () => {
    const r = await verificarBalanza(f.entityId, { periodo: '2026-07' });
    const missing = r.hallazgos.filter((h) => h.check === 'cuentas-en-catalogo' && h.severity === 'blocking');
    expect(missing.map((h) => h.referencia)).toEqual(['9901']);
  });

  it('an account at zero with a filed account under it blocks too', async () => {
    await account('9902-01', '9902', '102.01');
    const r = await catalogue(MAY);
    expect(blocked(r)).toEqual(['9902']);
    expect(r.omitidas.map((o) => o.code)).toEqual(['9901']);
    await query(`UPDATE accounts SET parent_id = NULL WHERE entity_id = $1 AND code = '9902-01'`, [f.entityId]);
  });
});
