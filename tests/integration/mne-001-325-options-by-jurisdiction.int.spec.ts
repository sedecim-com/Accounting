import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { olvidarAlcances } from '../../src/database/scope.js';
import { getPolicy, resolvePolicy, seedPolicies, listPolicies, policyWording, explainPolicy } from '../../src/services/policy/policy-service.js';
import { getPolicySpec } from '../../src/services/policy/pending-catalog.js';
import { resolverTipoCambio } from '../../src/services/accounting/moneda-origen.js';
import { tipoParaConversion } from '../../src/services/fx/rate-service.js';
import { criteriosDeLaCorrida } from '../../src/services/assets/depreciation.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';

// ============================================================
// MNE-001-325 part 2c (J0.3, #123), against Postgres.
//
// A United States entity is offered its own options for the depreciation
// basis, the first-month convention and the exchange-rate source. The IRS
// makes no rate source binding, so until the firm picks one a US entity
// converts only with a rate a person set by hand (`manual`), and it may pick
// the Federal Reserve's (`fed`). A Mexican entity of the same tenant reads,
// and is offered, exactly what it was before.
//
// The rates are synthetic and on days no other spec uses; `exchange_rates`
// is a table the whole run shares, so it is set aside and restored.
// ============================================================

apartarCatalogos('exchange_rates');

const BASIS = 'base_depreciacion';
const CONVENTION = 'convencion_primer_mes';
const SOURCE = 'fuente_tipo_cambio';
const DAY = '2026-06-17';

let mx: Fixture; // a Mexican entity…
let us: Fixture; // …and its Delaware sister, in one tenant
let email: string;

const ctxOf = (f: Fixture) => ({ tenantId: f.tenantId, entityId: f.entityId });

/** A MXN/USD rate of one source for DAY, as `fx rate set` would store it. */
const rate = (source: string, value: string) =>
  query(
    `INSERT INTO exchange_rates (id, from_currency, to_currency, rate, effective_date, source, rate_type, created_by)
     VALUES ($1, 'MXN', 'USD', $2::numeric, $3::date, $4, 'spot', $5)`,
    [uuidv4(), value, DAY, source, mx.userId]
  );

/** The rate `fuente_tipo_cambio` gives `f` for DAY, read inside a transaction as a payment reads it. */
const inTransaction = (f: Fixture) =>
  withTransaction((client) => resolverTipoCambio(client, ctxOf(f), { de: 'MXN', a: 'USD', fecha: DAY }));

const optionsOf = async (f: Fixture, key: string) => {
  const row = (await listPolicies(ctxOf(f))).find((r) => r.key === key)!;
  return policyWording(row).options.map((o) => o.value);
};

beforeAll(async () => {
  olvidarAlcances();
  mx = await crearInquilino('MNE-001-325 2c · a Mexican entity and its US sister');
  us = await crearEntidadHermana(mx, 'Delaware sister');
  await query(
    `UPDATE legal_entities SET incorporation_country = 'US', accounting_standard = 'us_gaap', functional_currency = 'USD'
      WHERE id = $1 AND tenant_id = $2`,
    [us.entityId, us.tenantId]
  );
  await seedPolicies({ tenantId: mx.tenantId });
  email = (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [mx.userId])).rows[0].email;
  enterTenant(mx.tenantId);
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a Mexican entity reads and is offered what it was before', () => {
  it.each([
    [BASIS, 'vida_util_nif'],
    [CONVENTION, 'mes_completo'],
    [SOURCE, 'dof'],
  ])('%s: %s from the universal default, and the universal options', async (key, value) => {
    expect(await getPolicy(ctxOf(mx), key)).toMatchObject({ value, defined: false, link: 'universal_default' });
    expect(await optionsOf(mx, key)).toEqual(getPolicySpec(key)!.options.map((o) => o.value));
  });

  it('the depreciation run reads the same two criteria', async () => {
    expect(await criteriosDeLaCorrida(mx.tenantId, mx.entityId)).toMatchObject({ base: 'vida_util_nif', convencion: 'mes_completo' });
  });
});

describe('a United States entity is offered its own options', () => {
  it('the basis and the convention: the same values and defaults, its own wording', async () => {
    expect(await optionsOf(us, BASIS)).toEqual(['vida_util_nif', 'tasa_lisr']);
    expect(await optionsOf(us, CONVENTION)).toEqual(['mes_completo', 'proporcional_dias']);
    const row = (await listPolicies(ctxOf(us))).find((r) => r.key === BASIS)!;
    expect(policyWording(row).options.map((o) => o.label).join(' ')).toContain('MACRS');
    expect(policyWording(row).options.map((o) => o.label).join(' ')).not.toContain('LISR');
    expect(await criteriosDeLaCorrida(us.tenantId, us.entityId)).toMatchObject({ base: 'vida_util_nif', convencion: 'mes_completo' });
  });

  it('the rate source: manual or fed, and manual while nobody answers', async () => {
    expect(await optionsOf(us, SOURCE)).toEqual(['manual', 'fed']);
    expect(await getPolicy(ctxOf(us), SOURCE)).toMatchObject({ value: 'manual', defined: false, link: 'jurisdiction_default' });
    const why = await explainPolicy(ctxOf(us), SOURCE);
    expect(why).toMatchObject({ jurisdiction: 'US', effective: { value: 'manual', link: 'jurisdiction_default' } });
  });
});

describe('the readers of the rate source, each entity with its own default', () => {
  it('with only a DOF rate for the day, the Mexican entity converts and the US one stops, naming manual', async () => {
    await rate('dof', '0.0550000000');
    expect(await inTransaction(mx)).toEqual({ tasa: '0.0550000000', fuente: 'dof', fecha: DAY });
    await expect(inTransaction(us)).rejects.toMatchObject({ code: 'FX_RATE_MISSING' });
    await expect(inTransaction(us)).rejects.toThrow(/manual/);
  });

  it('a rate a person set by hand converts for the US entity; the Mexican one keeps the DOF', async () => {
    await rate('manual', '0.0552000000');
    expect(await inTransaction(us)).toEqual({ tasa: '0.0552000000', fuente: 'manual', fecha: DAY });
    expect(await inTransaction(mx)).toMatchObject({ fuente: 'dof' });
  });

  it('answered fed, both readers of the US entity take the Federal Reserve rate of the day', async () => {
    await rate('fed', '0.0548000000');
    await resolvePolicy(ctxOf(us), SOURCE, 'fed', email);
    expect(await inTransaction(us)).toEqual({ tasa: '0.0548000000', fuente: 'fed', fecha: DAY });
    expect(await tipoParaConversion(us.tenantId, us.entityId, DAY, { de: 'MXN', a: 'USD' })).toMatchObject({
      tasa: '0.0548000000', fuente: 'fed', politica: 'fed',
    });
    expect(await inTransaction(mx)).toMatchObject({ fuente: 'dof' });
    // MNE-001-1083: an option of its own jurisdiction is not annotated as one the catalogue lacks.
    const { rows } = await query<{ resolution_notes: string | null }>(
      `SELECT resolution_notes FROM policy_decisions WHERE tenant_id = $1 AND entity_id = $2 AND key = $3`,
      [us.tenantId, us.entityId, SOURCE]
    );
    expect(rows[0].resolution_notes).toBeNull();
  });
});
