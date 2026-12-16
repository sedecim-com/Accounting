import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, getClient, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { createVendor } from '../../src/services/ap/vendor-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { answerHeldDecision } from '../../src/services/xml-ingestion/decision-answers.js';

// ============================================================
// Decision review #1508 · A MERCHANDISE PURCHASE BELOW THE CAPITALIZATION
// THRESHOLD NO LONGER POSTS TO ADMINISTRATIVE EXPENSES, through the door.
//
// LISR art. 76 fr. XIV (perpetual inventory control), art. 39 (cost of goods
// sold deducted in the year of the sale), Anexo 24 código agrupador 501.
//
// Measured on develop f89ea9a4: a received CFDI of 5,000.00 + 800.00 =
// 5,800.00 PUE from a vendor created with `supplies_merchandise`, its line
// coded to 6100, posts DR 6100 5,000.00 under perpetuos and under directo.
// Now, under perpetuos it is held on `gasto_vs_activo` offering `inventario`,
// and answered it posts DR 1140 5,000.00; under directo it posts DR 5100
// 5,000.00, and the bill's own line says 5100. A vendor left unmarked posts
// 6100 as before. Migration 380 gives `costo_ventas` to every entity that
// exists, on its 5100. Synthetic data only.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '..', 'golden', 'cfdi', 'pue-recibido.xml'), 'utf-8');
const MIGRATION = path.resolve('src/database/migrations/380_a_vendor_can_supply_merchandise_and_cost_of_sales_has_a_role.sql');

/** The golden received PUE CFDI as a purchase of merchandise, 5,000.00 + 800.00 = 5,800.00, from `rfc`. */
function merchandise(rfc: string): { xml: string; uuid: string } {
  const uuid = uuidv4().toUpperCase();
  const xml = GOLDEN.replace('SubTotal="3500.00" Total="4060.00"', 'SubTotal="5000.00" Total="5800.00"')
    .replace('ValorUnitario="3500.00" Importe="3500.00"', 'ValorUnitario="5000.00" Importe="5000.00"')
    .replace('ClaveProdServ="76111501"', 'ClaveProdServ="50202306"')
    .replace(/Descripcion="[^"]*"/, 'Descripcion="Refrescos surtidos para reventa, 200 cajas"')
    .replace('TotalImpuestosTrasladados="560.00"', 'TotalImpuestosTrasladados="800.00"')
    .replace('Base="3500.00"', 'Base="5000.00"')
    .replace('Importe="560.00"', 'Importe="800.00"')
    .replace('LIM040404LM8', rfc)
    .replace('Folio="101"', `Folio="${uuid.slice(0, 8)}"`)
    .replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuid}"`);
  return { xml, uuid };
}

const MARKED = 'DIS050505DS1';
const UNMARKED = 'PAP060606PA2';

/** An entity on `lleva_inventarios`, with one vendor marked as a merchandise supplier and one left as default. */
async function entity(name: string, inventory: 'perpetuos' | 'directo'): Promise<Fixture> {
  const f = await crearInquilino(name);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'lleva_inventarios', inventory, 'issue-1508@test');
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

/** Uploads the CFDI, ready, with its line coded to 6100 as an inbox codes it, and runs it to accounting. */
async function upload(f: Fixture, rfc: string): Promise<{ id: string; uuid: string }> {
  const { xml, uuid } = merchandise(rfc);
  const up = await service.processXMLUpload(f.entityId, xml, 'api', f.userId);
  const id = up.preRegistration.id as string;
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId, f.cuentas['6100']]
  );
  return { id, uuid };
}

async function run(f: Fixture, id: string): Promise<{ bill?: Record<string, unknown> }> {
  const row = await query<Record<string, unknown>>(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId]);
  return service.processToAccounting(row.rows[0], f.userId, { permitirProveedorNuevo: false });
}

/** The posted entry of the bill a pre-registration became, as `code debit/credit`. */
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

async function billLineAccounts(f: Fixture, uuid: string): Promise<string[]> {
  const { rows } = await query<{ code: string }>(
    `SELECT a.code FROM bills b JOIN bill_lines bl ON bl.bill_id = b.id JOIN accounts a ON a.id = bl.account_id
      WHERE b.entity_id = $1 AND b.cfdi_uuid = $2 ORDER BY bl.line_number`,
    [f.entityId, uuid]
  );
  return rows.map((r) => r.code);
}

let perpetual: Fixture;
let direct: Fixture;

beforeAll(async () => {
  perpetual = await entity('Issue 1508 perpetual', 'perpetuos');
  direct = await entity('Issue 1508 direct', 'directo');
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('lleva_inventarios = perpetuos, a vendor marked as a merchandise supplier', () => {
  it('5,000.00 is held offering inventario and, answered, debits 1140 5,000.00, not 6100', async () => {
    const doc = await upload(perpetual, MARKED);
    await expect(run(perpetual, doc.id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    const held = await query<{ decisions: Array<{ id: string; options: Array<{ value: string }> }> }>(
      `SELECT decisions FROM cfdi_classifications WHERE entity_id = $1 AND cfdi_uuid = $2`, [perpetual.entityId, doc.uuid]
    );
    const asked = held.rows[0].decisions.find((d) => d.id === 'gasto_vs_activo');
    expect(asked?.options.map((o) => o.value)).toEqual(['activo_fijo', 'gasto', 'inventario']);

    await answerHeldDecision(perpetual.entityId, doc.id, { decision: 'gasto_vs_activo', answer: 'inventario' }, perpetual.userId);
    expect((await run(perpetual, doc.id)).bill).toBeDefined();
    expect(await entryOf(perpetual, doc.id)).toEqual(['1135 800.00/0.00', '1140 5000.00/0.00', '2110 0.00/5800.00']);
    expect(await billLineAccounts(perpetual, doc.uuid)).toEqual(['1140']);
  }, 120_000);

  it('the unmarked vendor posts 6100 with no question, as before', async () => {
    const doc = await upload(perpetual, UNMARKED);
    expect((await run(perpetual, doc.id)).bill).toBeDefined();
    expect(await entryOf(perpetual, doc.id)).toEqual(['1135 800.00/0.00', '2110 0.00/5800.00', '6100 5000.00/0.00']);
  }, 120_000);
});

describe('lleva_inventarios = directo, a vendor marked as a merchandise supplier', () => {
  it('the same CFDI debits 5100 5,000.00, in the entry and in the bill line', async () => {
    const doc = await upload(direct, MARKED);
    expect((await run(direct, doc.id)).bill).toBeDefined();
    expect(await entryOf(direct, doc.id)).toEqual(['1135 800.00/0.00', '2110 0.00/5800.00', '5100 5000.00/0.00']);
    expect(await billLineAccounts(direct, doc.uuid)).toEqual(['5100']);
  }, 120_000);

  it('the unmarked vendor posts 6100, as before', async () => {
    const doc = await upload(direct, UNMARKED);
    expect((await run(direct, doc.id)).bill).toBeDefined();
    expect(await entryOf(direct, doc.id)).toEqual(['1135 800.00/0.00', '2110 0.00/5800.00', '6100 5000.00/0.00']);
  }, 120_000);
});

describe('migration 380 maps costo_ventas on the 5100 of every entity that exists', () => {
  it('a second run inserts nothing, and an entity whose 5100 is gone gets no row', async () => {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      // The row the seed of today wrote is what 380 must write on an entity seeded before.
      await client.query(`DELETE FROM account_roles WHERE entity_id = ANY($1::uuid[]) AND role = 'costo_ventas'`, [
        [perpetual.entityId, direct.entityId],
      ]);
      await client.query(`UPDATE accounts SET code = '5199' WHERE entity_id = $1 AND code = '5100'`, [direct.entityId]);
      const read = async (entityId: string) =>
        (await client.query<{ code: string }>(
          `SELECT a.code FROM account_roles ar JOIN accounts a ON a.id = ar.account_id
            WHERE ar.entity_id = $1 AND ar.role = 'costo_ventas' AND ar.qualifier IS NULL`,
          [entityId]
        )).rows.map((r) => r.code);

      const sql = fs.readFileSync(MIGRATION, 'utf-8');
      await client.query(sql);
      expect(await read(perpetual.entityId)).toEqual(['5100']);
      expect(await read(direct.entityId)).toEqual([]);
      await client.query(sql);
      expect(await read(perpetual.entityId)).toEqual(['5100']);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }, 60_000);
});
