import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { getClassificationTrail } from '../../src/services/xml-ingestion/cfdi-query-service.js';

// ============================================================
// MNE-001-1058 (#123) · A MEXICAN ENTITY MEASURES A USD CFDI AGAINST ITS PESO THRESHOLDS
// IN PESOS, at the door that turns a received CFDI into a bill.
//
// Measured before, on develop 503fc3ac, with received_cfdi_exchange_rate = document_rate:
// a CFDI of USD 1,500.00 + 240.00 = 1,740.00 at 18.50 was posted by the inbox as an
// expense of 27,750.00 pesos without the asset question, because the classifier compared
// 1,500.00 with umbral_capitalizacion_mxn = 20,000.00 as if both were pesos.
//
// Hand figures (synthetic data; threshold 20,000.00 MXN, nobody answered it):
//   books in pesos, at the document rate 18.50:
//     USD 1,500.00 × 18.50 = 27,750.00 ≥ 20,000.00: held on gasto_vs_activo, nothing posted;
//     USD 1,000.00 × 18.50 = 18,500.00, VAT 160.00 × 18.50 = 2,960.00 (1135, as develop posts it), total 21,460.00: posted;
//     MXN 3,500.00 + 560.00 = 4,060.00: posted as before.
//   books in dollars (no conversion at the door), the entity's source (DOF) for the CFDI's day:
//     USD/MXN 20.00, so 20,000.00 MXN × 0.05 = 1,000.00 USD; USD 1,500.00 ≥ 1,000.00: held;
//     no rate published that day: held, naming the threshold and the missing MXN/USD rate.
// `exchange_rates` is a table the whole run shares, so it is set aside and restored.
// ============================================================

apartarCatalogos('exchange_rates');

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const VENDOR = 'LIM040404LM8';

/** The golden received service (transfer, PUE) in `currency` at `rate`, dated `day`: `subtotal` + `vat` = `total`. */
function cfdi(o: { currency?: string; rate?: string; subtotal: string; vat: string; total: string; day?: string }): string {
  const xml = GOLDEN.replace('SubTotal="3500.00" Total="4060.00"', `SubTotal="${o.subtotal}" Total="${o.total}"`)
    .replace('ValorUnitario="3500.00" Importe="3500.00"', `ValorUnitario="${o.subtotal}" Importe="${o.subtotal}"`)
    .replace('TotalImpuestosTrasladados="560.00"', `TotalImpuestosTrasladados="${o.vat}"`)
    .replace('Base="3500.00"', `Base="${o.subtotal}"`)
    .replace('Importe="560.00"', `Importe="${o.vat}"`)
    .replace(/2026-08-10T09:00:00/g, `${o.day ?? '2026-08-10'}T09:00:00`)
    .replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuidv4().toUpperCase()}"`);
  return o.currency ? xml.replace('Moneda="MXN"', `Moneda="${o.currency}" TipoCambio="${o.rate}"`) : xml;
}
const usd = (subtotal: string, vat: string, total: string, day?: string) => cfdi({ currency: 'USD', rate: '18.50', subtotal, vat, total, day });

let mxnBooks: Fixture; // books in MXN
let usdBooks: Fixture; // books in USD

async function upload(f: Fixture, xml: string): Promise<{ id: string; uuid: string }> {
  const up = await service.processXMLUpload(f.entityId, xml, 'api', f.userId);
  const id = up.preRegistration.id as string;
  await query(`UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`, [
    id, f.entityId, f.cuentas['6100'],
  ]);
  return { id, uuid: /UUID="([^"]+)"/.exec(xml)![1] };
}

/** `bill inbox run <id>`, as its service. */
async function run(f: Fixture, id: string): Promise<{ bill?: Record<string, unknown> }> {
  const row = await query<Record<string, unknown>>(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId]);
  return service.processToAccounting(row.rows[0], f.userId, { permitirProveedorNuevo: false });
}

/** The entry of the bill a pre-registration became, as `code debit/credit`. */
async function entryOf(f: Fixture, id: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM pre_registrations pr
       JOIN journal_entry_lines l ON l.journal_entry_id = pr.journal_entry_id
       JOIN accounts a ON a.id = l.account_id
      WHERE pr.id = $1 AND pr.entity_id = $2 ORDER BY a.code COLLATE "C"`,
    [id, f.entityId]
  );
  return rows.map((r) => r.line);
}

const entries = async (f: Fixture) =>
  (await query<{ n: string }>(`SELECT count(*)::text AS n FROM journal_entries WHERE entity_id = $1`, [f.entityId])).rows[0].n;

/** Runs a CFDI that must wait; returns the refusal's message and the context of its gasto_vs_activo question. */
async function held(f: Fixture, xml: string): Promise<{ message: string; context: string }> {
  const doc = await upload(f, xml);
  const before = await entries(f);
  const refusal = (await run(f, doc.id).catch((e: unknown) => e)) as Error & { code?: string };
  expect(refusal).toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
  expect(await entries(f)).toBe(before);
  const question = ((await getClassificationTrail(f.entityId, doc.uuid)).decisions as Array<{ id: string; context: string }>)
    .find((d) => d.id === 'gasto_vs_activo');
  return { message: refusal.message, context: question?.context ?? '' };
}

async function vendorFor(f: Fixture, currency: string) {
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1058', 'Limpieza Corporativa del Centro SA de CV', $3, 'rfc', $4, $5)`,
    [uuidv4(), f.entityId, VENDOR, currency, f.userId]
  );
}

beforeAll(async () => {
  mxnBooks = await crearInquilino('MNE-001-1058 books in pesos');
  await seedPolicies({ tenantId: mxnBooks.tenantId, entityId: mxnBooks.entityId });
  await vendorFor(mxnBooks, 'MXN');
  await resolvePolicy(
    { tenantId: mxnBooks.tenantId, entityId: mxnBooks.entityId }, 'received_cfdi_exchange_rate', 'document_rate', 'mne-1058@example.invalid', 'MNE-001-1058'
  );

  usdBooks = await crearInquilino('MNE-001-1058 books in dollars', { moneda: 'USD' });
  await seedPolicies({ tenantId: usdBooks.tenantId, entityId: usdBooks.entityId });
  await vendorFor(usdBooks, 'USD');
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('books in pesos: a USD CFDI is measured at the rate the door posts it at', () => {
  it('USD 1,500.00 at 18.50 is 27,750.00 pesos, above 20,000.00: held on gasto_vs_activo, and the question says both figures', async () => {
    const h = await held(mxnBooks, usd('1500.00', '240.00', '1740.00'));
    expect(h.message).toContain('gasto_vs_activo');
    expect(h.context).toContain('1,500.00 USD = 27,750.00 MXN at 18.5 (received_cfdi_exchange_rate = document_rate)');
  }, 120_000);

  it('USD 1,000.00 at 18.50 is 18,500.00 pesos, under the threshold: posted as an expense, converted', async () => {
    const doc = await upload(mxnBooks, usd('1000.00', '160.00', '1160.00'));
    expect((await run(mxnBooks, doc.id)).bill).toBeDefined();
    expect(await entryOf(mxnBooks, doc.id)).toEqual(['1135 2960.00/0.00', '2110 0.00/21460.00', '6100 18500.00/0.00']);
  }, 120_000);

  it('a CFDI in pesos posts as before', async () => {
    const doc = await upload(mxnBooks, cfdi({ subtotal: '3500.00', vat: '560.00', total: '4060.00' }));
    expect((await run(mxnBooks, doc.id)).bill).toBeDefined();
    expect(await entryOf(mxnBooks, doc.id)).toEqual(['1135 560.00/0.00', '2110 0.00/4060.00', '6100 3500.00/0.00']);
  }, 120_000);
});

describe('books in dollars: the peso threshold is turned into dollars at the rate of the entity’s source', () => {
  it('at a DOF rate of 20.00 the threshold is 1,000.00 USD: a USD 1,500.00 CFDI is held on gasto_vs_activo', async () => {
    await query(
      `INSERT INTO exchange_rates (id, from_currency, to_currency, rate, effective_date, source, rate_type, created_by)
       VALUES ($1, 'USD', 'MXN', 20.0000, '2026-09-21'::date, 'dof', 'spot', $2)`,
      [uuidv4(), usdBooks.userId]
    );
    const h = await held(usdBooks, usd('1500.00', '240.00', '1740.00', '2026-09-21'));
    expect(h.message).toContain('gasto_vs_activo');
  }, 120_000);

  it('with no rate that day it cannot compare: held, naming the threshold and the missing rate', async () => {
    const h = await held(usdBooks, usd('1500.00', '240.00', '1740.00', '2026-09-22'));
    expect(h.message).toMatch(/gasto_vs_activo.*umbral_capitalizacion_mxn is 20000 MXN .*no MXN\/USD rate/s);
  }, 120_000);
});
