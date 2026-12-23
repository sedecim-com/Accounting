import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { ensureBaseChart } from '../../src/services/accounting/chart-seed.js';
import { seedAccountRoles } from '../../src/services/xml-ingestion/account-roles-seed.js';
import {
  getPolicy,
  getPolicyNumber,
  resolvePolicy,
  seedPolicies,
  explainPolicy,
  listPolicies,
  policyWording,
} from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { anotherFirmRecords } from './helpers/another-firms-rates.js';

// ============================================================
// MNE-001-325 part 2a (J0.3, #123), against Postgres.
//
// `umbral_capitalizacion_mxn` is an amount in the legal currency of the
// entity's fiscal jurisdiction. A Mexican entity reads 20,000 MXN, as before;
// its Delaware sister reads 2,500 USD, the de minimis line of Treas. Reg.
// §1.263(a)-1(f)(1)(ii)(D) as Notice 2015-82 raised it. A number the firm
// answers is read in each entity's own currency. The classifier turns the
// dollar line into the pesos of a CFDI at the rate of the entity's source
// for the CFDI's date, and asks when there is none.
//
// The rates are synthetic and on days no other spec uses; `exchange_rates`
// is a table the whole run shares, so it is set aside and restored.
// ============================================================

apartarCatalogos('exchange_rates');

const KEY = 'umbral_capitalizacion_mxn';
const BILL = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf8');
const VENDOR_RFC = 'SIN060101AB1';
const svc = new PreRegistrationService();

let mx: Fixture; // a Mexican entity…
let us: Fixture; // …and its Delaware sister, in one tenant
let inbox: Fixture; // a US entity that keeps its books in pesos and receives CFDIs

/**
 * A USD/MXN rate a person set by hand for a day, as `fx rate set --source manual`
 * would: the source a US entity reads until the firm picks one (MNE-001-325 part 2c).
 */
const rate = (day: string, value: string) =>
  fijarTipo({ par: exigirPar('USD/MXN'), fecha: day, tasa: value, fuente: 'manual', creadoPor: inbox.userId });

/** The fixture bill (subtotal 8,000.00 MXN, a consulting service) dated `day`, through the inbox. */
async function receive(day: string): Promise<{ ok: true } | { ok: false; error: { code?: string; message: string } }> {
  enterTenant(inbox.tenantId);
  const uuid = uuidv4().toUpperCase();
  const up = await svc.processXMLUpload(
    inbox.entityId,
    BILL.replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid)
      .replace('Folio="2001"', `Folio="${uuid.slice(0, 8)}"`)
      .replace('Fecha="2026-08-20T10:00:00"', `Fecha="${day}T10:00:00"`),
    'manual_upload',
    inbox.userId
  );
  try {
    await svc.processToAccounting(up.preRegistration, inbox.userId);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e as { code?: string; message: string } };
  }
}

beforeAll(async () => {
  mx = await crearInquilino('MNE-001-325 2a · a Mexican entity and its US sister');
  us = await crearEntidadHermana(mx, 'Delaware sister');
  await query(
    `UPDATE legal_entities SET incorporation_country = 'US', accounting_standard = 'us_gaap', functional_currency = 'USD'
      WHERE id = $1 AND tenant_id = $2`,
    [us.entityId, us.tenantId]
  );
  await seedPolicies({ tenantId: mx.tenantId });

  inbox = await crearInquilino('MNE-001-325 2a · a US inbox in pesos', { pais: 'US', moneda: 'MXN' });
  const ctx = { tenantId: inbox.tenantId, entityId: inbox.entityId };
  const [{ email }] = (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [inbox.userId])).rows;
  await seedPolicies(ctx);
  await resolvePolicy(ctx, 'lineas_factura_desde', 'conceptos_cfdi', email);
  // MNE-001-988: a US entity is born without the creditable-tax role (its purchase tax is cost of
  // the bill's lines), and the inbox still routes a CFDI's VAT to it and holds the CFDI without it
  // (the 742 spec). This one gets the 1136 and the role an entity seeded before 988 has, so its
  // CFDIs post and the threshold is what is judged here.
  await withTransaction((client) => ensureBaseChart(client, inbox.entityId, inbox.userId, { incorporation_country: 'CA' }));
  await seedAccountRoles(inbox.entityId, inbox.tenantId, inbox.userId, { esMexicana: false });
  // A CFDI names its receiver by RFC; the fixture gives a US entity an EIN.
  await query(`UPDATE legal_entities SET tax_id = 'XAXX010101000', tax_id_type = 'rfc' WHERE id = $1 AND tenant_id = $2`, [
    inbox.entityId,
    inbox.tenantId,
  ]);
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-325', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4, $5)`,
    [uuidv4(), inbox.entityId, VENDOR_RFC, inbox.userId, inbox.cuentas['6100']]
  );
  // Another firm recorded its own rate by hand for the three days (MNE-001-656).
  await anotherFirmRecords(['2026-10-13', '2026-10-14', '2026-10-15'], ['manual']);
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('each entity reads the threshold in its own legal currency', () => {
  it('with nobody answering: 20,000 MXN in Mexico, 2,500 USD in the United States', async () => {
    expect(await getPolicy({ tenantId: mx.tenantId, entityId: mx.entityId }, KEY)).toMatchObject({
      value: '20000', defined: false, link: 'universal_default', currency: 'MXN',
    });
    expect(await getPolicy({ tenantId: us.tenantId, entityId: us.entityId }, KEY)).toMatchObject({
      value: '2500', defined: false, link: 'jurisdiction_default', jurisdiction: 'US', currency: 'USD',
    });
    expect(await getPolicyNumber({ tenantId: us.tenantId, entityId: us.entityId }, KEY)).toBe(2500);
  });

  it('the panel offers each entity the options of its jurisdiction, in its currency', async () => {
    const optionsOf = async (entityId: string) => {
      const row = (await listPolicies({ tenantId: mx.tenantId, entityId })).find((r) => r.key === KEY)!;
      return { default: row.default_value, options: policyWording(row).options };
    };
    const m = await optionsOf(mx.entityId);
    expect(m.default).toBe('20000');
    expect(m.options.map((o) => o.label)).toEqual([
      '5,000 MXN — conservative, capitalizes almost all equipment',
      '20,000 MXN — common in Mexican SMEs',
      '50,000 MXN — only significant investments',
    ]);
    const u = await optionsOf(us.entityId);
    expect(u.default).toBe('2500');
    expect(u.options.map((o) => o.value)).toEqual(['2500', '5000']);
    expect(u.options.map((o) => o.label).join(' | ')).toMatch(/^2,500 USD .*\| 5,000 USD /);
  });

  it('a number the firm answers once is read in each entity’s currency', async () => {
    await resolvePolicy({ tenantId: mx.tenantId }, KEY, '30000', 'it');
    expect(await getPolicy({ tenantId: mx.tenantId, entityId: mx.entityId }, KEY)).toMatchObject({
      value: '30000', link: 'tenant', currency: 'MXN',
    });
    expect(await getPolicy({ tenantId: us.tenantId, entityId: us.entityId }, KEY)).toMatchObject({
      value: '30000', link: 'tenant', currency: 'USD',
    });
    // The country's default is still there, below the answer, for `pending explain` to show.
    const e = await explainPolicy({ tenantId: us.tenantId, entityId: us.entityId }, KEY);
    expect(e.links.find((l) => l.link === 'jurisdiction_default')).toMatchObject({ value: '2500' });
  });
});

describe('the classifier compares the dollar line with a peso CFDI at the rate of its day', () => {
  it('at 18.25 the line is 45,625.00 pesos: a bill of 8,000.00 posts without asking', async () => {
    await rate('2026-10-13', '18.2500');
    expect(await receive('2026-10-13')).toEqual({ ok: true });
  }, 120_000);

  it('at 3.00 the line is 7,500.00 pesos: the same bill asks whether it is an asset', async () => {
    await rate('2026-10-14', '3.0000');
    const r = await receive('2026-10-14');
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.error.code).toBe('CFDI_REQUIERE_DECISION');
    expect(r.ok ? '' : r.error.message).toMatch(/gasto_vs_activo/);
  }, 120_000);

  it('with no rate for the day it cannot compare, so it asks, and says which rate is missing', async () => {
    const r = await receive('2026-10-15');
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.error.message).toMatch(/gasto_vs_activo.*umbral_capitalizacion_mxn is 2500 USD .*no USD\/MXN rate/s);
    const [trail] = (
      await query<{ decisions: unknown }>(
        `SELECT decisions FROM cfdi_classifications WHERE entity_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [inbox.entityId]
      )
    ).rows;
    expect(JSON.stringify(trail.decisions)).toMatch(/gasto_vs_activo/);
  }, 120_000);
});
