import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { ensureBaseChart } from '../../src/services/accounting/chart-seed.js';
import { seedAccountRoles } from '../../src/services/xml-ingestion/account-roles-seed.js';
import { entityScope, olvidarAlcances } from '../../src/database/scope.js';
import { getPolicy, resolvePolicy, seedPolicies, listPolicies, policyWording } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { resolverUmbralesConPanel } from '../../src/ai/ingest-thresholds.js';
import { criteriosDeAnticipo, registrarPagoAnticipado } from '../../src/services/accruals/prepaid-service.js';
import { previsualizarCotejo } from '../../src/services/banking/match-service.js';
import { autoMatchUnreconciled } from '../../src/services/banking/matching.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';

// ============================================================
// MNE-001-325 part 2b (J0.3, #123), against Postgres.
//
// The other three amount keys of the panel are read in the legal currency of
// the entity's fiscal jurisdiction. No US law or standard states any of the
// three figures, so a United States entity's default asks a person: the
// deferral is offered on every multi-period expense (0), nothing posts
// without review (0), and a person confirms every pairing (preguntar). A
// Mexican entity reads 5,000 / 10,000 / 50,000 MXN, as before.
//
// The rates are synthetic and on days no other spec uses; `exchange_rates`
// is a global catalogue, so it is set aside and restored.
// ============================================================

apartarCatalogos('exchange_rates');

const PREPAID = 'umbral_anticipado_mxn';
const AUTO_POST = 'ingest_auto_post_max_monto';
const MATCH = 'cotejo_monto_maximo_auto';
const NO_FILE = '/nonexistent-mne-325-2b';
// The consulting fixture (subtotal 8,000.00 MXN), described as a yearly subscription so the deferral applies.
const BILL = fs
  .readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf8')
  .replace('Consultoria en procesos administrativos agosto 2026', 'Suscripcion anual de software 2026');
const VENDOR_RFC = 'SIN060101AB1';
const svc = new PreRegistrationService();

let mx: Fixture; // a Mexican entity…
let us: Fixture; // …and its Delaware sister, in one tenant
let inbox: Fixture; // a US entity that keeps its books in pesos and receives CFDIs

const ctxOf = (f: Fixture) => ({ tenantId: f.tenantId, entityId: f.entityId });

/**
 * A USD/MXN rate a person set by hand for a day, as `fx rate set --source manual`
 * would: the source a US entity reads until the firm picks one (MNE-001-325 part 2c).
 */
const rate = (day: string, value: string) =>
  query(
    `INSERT INTO exchange_rates (id, from_currency, to_currency, rate, effective_date, source, rate_type, created_by)
     VALUES ($1, 'USD', 'MXN', $2::numeric, $3::date, 'manual', 'spot', $4)`,
    [uuidv4(), value, day, inbox.userId]
  );

interface Received {
  ok: boolean;
  error?: { code?: string; message: string };
  /** The decisions the classifier left on the CFDI's trail. */
  decisions: string;
  warnings: string;
}

/** The bill dated `day`, through the inbox; what it posted or asked, and what it warned. */
async function receive(day: string): Promise<Received> {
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
  let ok = true;
  let error: Received['error'];
  try {
    await svc.processToAccounting(up.preRegistration, inbox.userId);
  } catch (e) {
    ok = false;
    error = e as { code?: string; message: string };
  }
  const [trail] = (
    await query<{ decisions: unknown }>(
      `SELECT decisions FROM cfdi_classifications WHERE entity_id = $1 AND upper(cfdi_uuid) = $2`,
      [inbox.entityId, uuid]
    )
  ).rows;
  const [pre] = (
    await query<{ validation_warnings: unknown }>(`SELECT validation_warnings FROM pre_registrations WHERE id = $1`, [
      up.preRegistration.id,
    ])
  ).rows;
  return { ok, error, decisions: JSON.stringify(trail?.decisions ?? []), warnings: JSON.stringify(pre?.validation_warnings ?? []) };
}

const accounts = new Map<string, string>();

/** The bank account of `f` in `currency`, opened once on a ledger account of its own. */
async function bankAccount(f: Fixture, currency: string): Promise<string> {
  const known = accounts.get(`${f.entityId}/${currency}`);
  if (known) return known;
  const id = uuidv4();
  const gl = (
    await query<{ id: string }>(
      `SELECT a.id FROM accounts a
        WHERE a.entity_id = $1 AND a.account_type = 'asset'
          AND NOT EXISTS (SELECT 1 FROM bank_accounts b WHERE b.gl_account_id = a.id)
        ORDER BY a.code COLLATE "C" LIMIT 1`,
      [f.entityId]
    )
  ).rows[0].id;
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, is_active)
     VALUES ($1, $2, $3, 'Banco de prueba', $4, $5, true)`,
    [id, f.entityId, `Operativa ${currency}`, gl, currency]
  );
  accounts.set(`${f.entityId}/${currency}`, id);
  return id;
}

/** A line on `f`'s account in `currency`, with an open invoice of the same amount two days before: 0.90. */
async function nearDatePair(f: Fixture, currency: string, amount: string): Promise<{ account: string; tx: string }> {
  const account = await bankAccount(f, currency);
  const customer = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, created_by)
     VALUES ($1, $2, $3, 'Cliente prueba', $4)`,
    [customer, f.entityId, `C-${customer.slice(0, 8)}`, f.userId]
  );
  const invoice = uuidv4();
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount,
      total_amount, currency_code, invoice_date, due_date, status, amount_paid, amount_due,
      description, created_by)
     VALUES ($1, $2, $3, $4, $5, '0', $5, $6, '2026-04-08'::date, '2026-04-08'::date, 'sent', 0, $5,
             'Servicios abril', $7)`,
    [invoice, f.entityId, `F-${invoice.slice(0, 8)}`, customer, amount, currency, f.userId]
  );
  const tx = uuidv4();
  await query(
    `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched)
     VALUES ($1, $2, '2026-04-10'::date, $3::numeric, 'credit', 'Deposito customer', false)`,
    [tx, account, amount]
  );
  return { account, tx };
}

beforeAll(async () => {
  olvidarAlcances();
  mx = await crearInquilino('MNE-001-325 2b · a Mexican entity and its US sister');
  us = await crearEntidadHermana(mx, 'Delaware sister');
  await query(
    `UPDATE legal_entities SET incorporation_country = 'US', accounting_standard = 'us_gaap', functional_currency = 'USD'
      WHERE id = $1 AND tenant_id = $2`,
    [us.entityId, us.tenantId]
  );
  await seedPolicies({ tenantId: mx.tenantId });

  inbox = await crearInquilino('MNE-001-325 2b · a US inbox in pesos', { pais: 'US', moneda: 'MXN' });
  const [{ email }] = (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [inbox.userId])).rows;
  await seedPolicies(ctxOf(inbox));
  await resolvePolicy(ctxOf(inbox), 'lineas_factura_desde', 'conceptos_cfdi', email);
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
     VALUES ($1, $2, 'V-325B', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4, $5)`,
    [uuidv4(), inbox.entityId, VENDOR_RFC, inbox.userId, inbox.cuentas['6100']]
  );
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('each entity reads the three amounts in its own legal currency', () => {
  it.each([
    [PREPAID, '5000', '0'],
    [AUTO_POST, '10000', '0'],
    [MATCH, '50000', 'preguntar'],
  ])('%s with nobody answering: %s MXN in Mexico, %s for the United States', async (key, mxValue, usValue) => {
    expect(await getPolicy(ctxOf(mx), key)).toMatchObject({ value: mxValue, link: 'universal_default', currency: 'MXN' });
    expect(await getPolicy(ctxOf(us), key)).toMatchObject({
      value: usValue, link: 'jurisdiction_default', jurisdiction: 'US', currency: 'USD',
    });
  });

  it('the panel offers the Mexican entity peso figures and the US entity no dollar figure', async () => {
    const optionsOf = async (entityId: string, key: string) => {
      const row = (await listPolicies({ tenantId: mx.tenantId, entityId })).find((r) => r.key === key)!;
      return policyWording(row).options;
    };
    expect((await optionsOf(mx.entityId, AUTO_POST)).map((o) => o.label)).toEqual([
      '5,000 MXN — minor expenses only', '10,000 MXN', '50,000 MXN',
    ]);
    expect((await optionsOf(us.entityId, AUTO_POST)).map((o) => o.value)).toEqual(['0']);
    expect((await optionsOf(us.entityId, PREPAID)).map((o) => o.value)).toEqual(['0']);
    expect((await optionsOf(us.entityId, MATCH)).map((o) => o.value)).toEqual(['preguntar', '0']);
  });
});

describe('the auto-post cap', () => {
  it('Mexico keeps the code’s 10,000; the United States reads 0 USD: every invoice goes to review', async () => {
    const m = await resolverUmbralesConPanel({}, ctxOf(mx), NO_FILE);
    expect([m.maxAmount, m.maxAmountCurrency]).toEqual([10000, 'MXN']);
    const u = await resolverUmbralesConPanel({ maxAmount: 5000 }, ctxOf(us), NO_FILE);
    expect([u.maxAmount, u.maxAmountCurrency]).toEqual([0, 'USD']);
  });
});

describe('prepaid create reads the threshold in the entity’s currency', () => {
  it('a US answer of 1,000 stops a 600.00 schedule and names dollars', async () => {
    expect(await criteriosDeAnticipo(us.tenantId, us.entityId)).toMatchObject({ umbral: '0.0000', thresholdCurrency: 'USD' });
    await resolvePolicy(ctxOf(us), PREPAID, '1000', 'it');
    await expect(
      registrarPagoAnticipado({
        entityId: us.entityId, descripcion: 'Software license', importe: '600.00',
        inicio: '2026-05-01', fin: '2027-04-30', origen: 'manual', createdBy: us.userId,
      })
    ).rejects.toThrow(/600\.00 queda por debajo del umbral de 1000\.00 USD/);
    expect(await criteriosDeAnticipo(mx.tenantId, mx.entityId)).toMatchObject({ umbral: '5000.0000', thresholdCurrency: 'MXN' });
  });
});

describe('the inbox offers the deferral against a dollar line at the rate of the CFDI’s day', () => {
  // Bill: subtotal 8,000.00 MXN. Capitalization: 2,500 USD by default.
  it('unanswered (0 USD): the deferral is offered on the 8,000.00 bill, and no rate is missing', async () => {
    await rate('2026-10-20', '18.2500');
    const r = await receive('2026-10-20');
    expect(r.ok).toBe(true);
    expect(r.decisions).toMatch(/gasto_vs_anticipado/);
    expect(r.warnings).not.toMatch(/umbral_anticipado_mxn/);
  }, 120_000);

  it('answered 1,000 USD, at 18.25 the line is 18,250.00 pesos: the bill posts without the deferral', async () => {
    await resolvePolicy(ctxOf(inbox), PREPAID, '1000', 'it');
    await rate('2026-10-21', '18.2500');
    const r = await receive('2026-10-21');
    expect(r.ok).toBe(true);
    expect(r.decisions).not.toMatch(/gasto_vs_anticipado/);
  }, 120_000);

  it('at 5.00 the line is 5,000.00 pesos: the deferral is offered, the asset question is not (12,500.00)', async () => {
    await rate('2026-10-22', '5.0000');
    const r = await receive('2026-10-22');
    expect(r.ok).toBe(true);
    expect(r.decisions).toMatch(/gasto_vs_anticipado/);
    expect(r.decisions).not.toMatch(/gasto_vs_activo/);
  }, 120_000);

  it('with no rate for the day it asks both, and says which rate is missing for each', async () => {
    const r = await receive('2026-10-23');
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('CFDI_REQUIERE_DECISION');
    expect(r.decisions).toMatch(/gasto_vs_anticipado/);
    // The refusal carries the reason, where the person reads the question.
    expect(r.error?.message).toMatch(/umbral_anticipado_mxn is 1000 USD .*no USD\/MXN rate/);
    expect(r.error?.message).toMatch(/umbral_capitalizacion_mxn is 2500 USD .*no USD\/MXN rate/);
  }, 120_000);
});

describe('the pairing ceiling', () => {
  it('Mexico: 50,000 MXN measure a peso line as before; a dollar line waits for the day’s rate (MNE-001-1082)', async () => {
    const scope = entityScope(mx.tenantId, mx.entityId);
    // Each pair has an amount of its own: two open invoices of one amount are ambiguous to the engine.
    // No DOF rate is set for the line's day, so the ceiling cannot be said in dollars
    // (mne-001-1082-ceiling-in-account-currency converts it on a day that has one).
    for (const [currency, amount, applies, reason] of [
      ['MXN', '700.0000', true, null],
      ['USD', '710.0000', false, 'no-exchange-rate'],
    ] as const) {
      const { tx } = await nearDatePair(mx, currency, amount);
      const [p] = await previsualizarCotejo(scope, { txId: tx });
      expect([currency, p.aplicable, p.motivo]).toEqual([currency, applies, reason]);
    }
  });

  it('United States, unanswered: a person confirms every match', async () => {
    const { tx } = await nearDatePair(us, 'USD', '720.0000');
    const [p] = await previsualizarCotejo(entityScope(us.tenantId, us.entityId), { txId: tx });
    expect([p.propuesta?.confianza, p.aplicable, p.motivo]).toEqual([0.9, false, 'monto-sobre-piso']);
  });

  it('United States, 1,000 USD: a 730 dollar line pairs; a 740 peso line with no rate for its day is left for a person', async () => {
    await resolvePolicy(ctxOf(us), MATCH, '1000', 'it');
    const scope = entityScope(us.tenantId, us.entityId);
    const usdLine = await nearDatePair(us, 'USD', '730.0000');
    expect((await previsualizarCotejo(scope, { txId: usdLine.tx }))[0]).toMatchObject({ aplicable: true, motivo: null });
    const mxnLine = await nearDatePair(us, 'MXN', '740.0000');
    expect((await previsualizarCotejo(scope, { txId: mxnLine.tx }))[0]).toMatchObject({ aplicable: false, motivo: 'no-exchange-rate' });
    // The REST route reads the same ceiling the same way.
    expect((await autoMatchUnreconciled(mxnLine.account, { scope })).matched).toBe(0);
    // The dollar account holds this 730 and the 720 the previous case left: both under 1,000 USD.
    expect((await autoMatchUnreconciled(usdLine.account, { scope })).matched).toBe(2);
  });
});
