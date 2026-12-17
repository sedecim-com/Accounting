import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { getPolicy, listPending, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { createVendor } from '../../src/services/ap/vendor-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { renderPolicies } from '../../src/cli/pending-command.js';

// ============================================================
// Decision review #1508 · lleva_inventarios DEFAULTS TO PERPETUAL AND
// OFFERS THE PERIODIC METHOD, through the door and on the panel.
//
// LISR art. 76 fr. XIV (perpetual inventory control); RLISR art. 83 with RMF
// 2026 rule 3.3.3.2 (the periodic variation and who may use it); CFF art. 55
// fr. IV (presumptive assessment without inventory control).
//
// Measured on PR #1550's head 401a9ad3: on a new MX entity nobody answered,
// the panel ran on `directo` with two options and the rationale «Asked case
// by case while undefined», and a merchandise CFDI of 25,000.00 + 4,000.00
// (over the 20,000.00 threshold) was held on `gasto_vs_activo` offering only
// `activo_fijo | gasto`. Now the panel runs on `perpetuos`, lists three
// options and names LISR art. 76 fr. XIV, and the same CFDI offers
// `inventario`. Under `periodico` a vendor marked as a merchandise supplier
// posts DR 5100 5,000.00. Synthetic data only.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '..', 'golden', 'cfdi', 'pue-recibido.xml'), 'utf-8');
const plain = { dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s };

/** The golden received PUE CFDI as a purchase of merchandise, `subtotal` + 16 % VAT, from `rfc`. */
function merchandise(rfc: string, subtotal: string, vat: string, total: string): { xml: string; uuid: string } {
  const uuid = uuidv4().toUpperCase();
  const xml = GOLDEN.replace('SubTotal="3500.00" Total="4060.00"', `SubTotal="${subtotal}" Total="${total}"`)
    .replace('ValorUnitario="3500.00" Importe="3500.00"', `ValorUnitario="${subtotal}" Importe="${subtotal}"`)
    .replace('ClaveProdServ="76111501"', 'ClaveProdServ="50202306"')
    .replace(/Descripcion="[^"]*"/, 'Descripcion="Refrescos surtidos para reventa, 200 cajas"')
    .replace('TotalImpuestosTrasladados="560.00"', `TotalImpuestosTrasladados="${vat}"`)
    .replace('Base="3500.00"', `Base="${subtotal}"`)
    .replace('Importe="560.00"', `Importe="${vat}"`)
    .replace('LIM040404LM8', rfc)
    .replace('Folio="101"', `Folio="${uuid.slice(0, 8)}"`)
    .replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuid}"`);
  return { xml, uuid };
}

const MARKED = 'DIS050505DS1';
const UNMARKED = 'PAP060606PA2';

async function entity(name: string): Promise<Fixture> {
  const f = await crearInquilino(name);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  for (const [rfc, company, suppliesMerchandise] of [
    [MARKED, 'Distribuidora de Abarrotes del Norte SA de CV', true],
    [UNMARKED, 'Papeleria Central SA de CV', false],
  ] as const) {
    await createVendor({
      entity_id: f.entityId, company_name: company, created_by: f.userId, tax_id: rfc, tax_id_type: 'rfc',
      currency_code: 'MXN', supplies_merchandise: suppliesMerchandise,
    });
  }
  return f;
}

/** Uploads the CFDI, ready, with its line coded to 6100 as an inbox codes it. */
async function upload(f: Fixture, cfdi: { xml: string; uuid: string }): Promise<{ id: string; uuid: string }> {
  const up = await service.processXMLUpload(f.entityId, cfdi.xml, 'api', f.userId);
  const id = up.preRegistration.id as string;
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId, f.cuentas['6100']]
  );
  return { id, uuid: cfdi.uuid };
}

async function run(f: Fixture, id: string): Promise<{ bill?: Record<string, unknown> }> {
  const row = await query<Record<string, unknown>>(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId]);
  return service.processToAccounting(row.rows[0], f.userId, { permitirProveedorNuevo: false });
}

async function offered(f: Fixture, uuid: string): Promise<string[] | undefined> {
  const held = await query<{ decisions: Array<{ id: string; options: Array<{ value: string }> }> }>(
    `SELECT decisions FROM cfdi_classifications WHERE entity_id = $1 AND cfdi_uuid = $2`, [f.entityId, uuid]
  );
  return held.rows[0]?.decisions.find((d) => d.id === 'gasto_vs_activo')?.options.map((o) => o.value);
}

async function entryOf(f: Fixture, id: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM journal_entries je
       JOIN journal_entry_lines l ON l.journal_entry_id = je.id
       JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted'
        AND je.id = (SELECT journal_entry_id FROM pre_registrations WHERE id = $2::uuid AND entity_id = $1)
      ORDER BY a.code COLLATE "C"`,
    [f.entityId, id]
  );
  return rows.map((r) => r.line);
}

let fresh: Fixture;
let periodic: Fixture;

beforeAll(async () => {
  fresh = await entity('Issue 1508 inventory default');
  periodic = await entity('Issue 1508 periodic');
  await resolvePolicy({ tenantId: periodic.tenantId, entityId: periodic.entityId }, 'lleva_inventarios', 'periodico', 'issue-1508@test');
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('a new MX entity nobody answered lleva_inventarios for', () => {
  it('runs on perpetuos, and the panel lists three options and a rationale naming LISR art. 76 fr. XIV', async () => {
    const scope = { tenantId: fresh.tenantId, entityId: fresh.entityId };
    const read = await getPolicy(scope, 'lleva_inventarios');
    expect(read).toMatchObject({ value: 'perpetuos', defined: false });

    const row = (await listPending(scope)).find((p) => p.key === 'lleva_inventarios')!;
    expect(row.default_value).toBe('perpetuos');
    const text = renderPolicies([row], plain, { verbose: true }).join('\n');
    const options = [...text.matchAll(/^ {5}· (\w+) — /gm)].map((m) => m[1]);
    expect(options).toEqual(['perpetuos', 'periodico', 'directo']);
    expect(text).toMatch(/LISR art\. 76 fr\. XIV/);
    expect(text).not.toMatch(/case by case|caso por caso/i);
  }, 60_000);

  it('a merchandise CFDI of 25,000.00, over the threshold, is held offering inventario', async () => {
    const doc = await upload(fresh, merchandise(UNMARKED, '25000.00', '4000.00', '29000.00'));
    await expect(run(fresh, doc.id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    expect(await offered(fresh, doc.uuid)).toEqual(['activo_fijo', 'gasto', 'inventario']);
  }, 120_000);

  it('a vendor marked as a merchandise supplier is held at 5,000.00 too, and nothing is posted', async () => {
    const doc = await upload(fresh, merchandise(MARKED, '5000.00', '800.00', '5800.00'));
    await expect(run(fresh, doc.id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    expect(await offered(fresh, doc.uuid)).toEqual(['activo_fijo', 'gasto', 'inventario']);
    expect(await entryOf(fresh, doc.id)).toEqual([]);
  }, 120_000);
});

describe('lleva_inventarios = periodico', () => {
  it('a vendor marked as a merchandise supplier posts DR 5100 5,000.00 as a purchase of the year, with no question', async () => {
    const doc = await upload(periodic, merchandise(MARKED, '5000.00', '800.00', '5800.00'));
    expect((await run(periodic, doc.id)).bill).toBeDefined();
    expect(await entryOf(periodic, doc.id)).toEqual(['1135 800.00/0.00', '2110 0.00/5800.00', '5100 5000.00/0.00']);
  }, 120_000);

  it('an unmarked vendor over the threshold is asked without inventario', async () => {
    const doc = await upload(periodic, merchandise(UNMARKED, '25000.00', '4000.00', '29000.00'));
    await expect(run(periodic, doc.id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    expect(await offered(periodic, doc.uuid)).toEqual(['activo_fijo', 'gasto']);
  }, 120_000);
});
