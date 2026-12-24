import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, query, withTenant } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { createProcessingRule, deleteProcessingRule } from '../../src/services/xml-ingestion/processing-rules.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

/**
 * An exchange rate and a rule of the inbox decide figures and accounts, so capturing one, or deleting a
 * rule, leaves its row in the audit log in the same transaction, whichever door it came through.
 */

apartarCatalogos('exchange_rates');

let f: Fixture;
const inFirm = <T>(fn: () => Promise<T>): Promise<T> => withTenant(f.tenantId, fn);
const audited = async (entityId: string) =>
  (await inFirm(() => query<Record<string, unknown>>(
    `SELECT action, entity_type, user_id, tenant_id, legal_entity_id, old_values, new_values
       FROM audit_log WHERE entity_id = $1 ORDER BY timestamp, action`,
    [entityId]
  ))).rows;

const RULE = {
  rule_name: 'Rent', rule_type: 'account_mapping', conditions: { issuer_rfc: 'SIN060101AB1' },
  actions: { require_approval: true },
};

beforeAll(async () => { f = await crearInquilino('audit-rows'); });
afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('the audit rows of a rate and of a rule', () => {
  it('a captured rate says who captured it and what it says', async () => {
    const rate = await inFirm(() => fijarTipo({
      par: exigirPar('USD/MXN'), fecha: '2026-08-14', tasa: '18.4231', fuente: 'dof', creadoPor: f.userId,
    }));
    expect(Object.keys(rate)).not.toContain('tenant_id');
    expect(await audited(rate.id)).toMatchObject([{
      action: 'create', entity_type: 'exchange_rates', user_id: f.userId, tenant_id: f.tenantId, legal_entity_id: null,
      new_values: { from_currency: 'USD', to_currency: 'MXN', rate: '18.4231000000', effective_date: '2026-08-14', source: 'dof' },
    }]);
  });

  it('a rate refused as repeated leaves no row', async () => {
    const before = (await inFirm(() => query(`SELECT 1 FROM audit_log WHERE entity_type = 'exchange_rates'`))).rows.length;
    await expect(inFirm(() => fijarTipo({
      par: exigirPar('USD/MXN'), fecha: '2026-08-14', tasa: '18.5', fuente: 'dof', creadoPor: f.userId,
    }))).rejects.toMatchObject({ statusCode: 409 });
    expect((await inFirm(() => query(`SELECT 1 FROM audit_log WHERE entity_type = 'exchange_rates'`))).rows).toHaveLength(before);
  });

  it('a rule created and deleted leaves both rows, and the second keeps the whole rule', async () => {
    const rule = await inFirm(() => createProcessingRule(f.entityId, f.userId, RULE as never));
    const id = String(rule.id);
    await inFirm(() => deleteProcessingRule(f.entityId, f.userId, id));
    expect(await audited(id)).toMatchObject([
      { action: 'create', entity_type: 'processing_rules', legal_entity_id: f.entityId, new_values: { rule_name: 'Rent' } },
      { action: 'delete', user_id: f.userId, legal_entity_id: f.entityId, old_values: { rule_name: 'Rent', conditions: RULE.conditions } },
    ]);
  });

  it('a rule of another entity is not found, and nothing is written', async () => {
    const id = '6f1c2a34-0000-4000-8000-000000000002';
    await expect(inFirm(() => deleteProcessingRule(f.entityId, f.userId, id))).rejects.toMatchObject({ statusCode: 404 });
    expect(await audited(id)).toEqual([]);
  });
});
