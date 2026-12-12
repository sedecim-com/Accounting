import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { answerHeldDecision } from '../../src/services/xml-ingestion/decision-answers.js';
import { getClassificationTrail } from '../../src/services/xml-ingestion/cfdi-query-service.js';

// ============================================================
// MNE-001-1001 (#1073) · AN ANSWER THAT MOVES THE EXPENSE TO AN ASSET POSTS ON
// THE ACCOUNT OF ITS ROLE.
//
// Measured before, on develop 13f085c8: a received CFDI of 25,000.00 + 4,000.00
// = 29,000.00 PUE, over the capitalization threshold, is held on
// `gasto_vs_activo`. A person answers `activo_fijo` (or `inventario`) with
// `bill inbox answer`, and `bill inbox run` still refuses it: the posting plan
// opens the role into the document's lines, coded to the vendor's expense
// account (6100), so the debit would land on 6100 and not on 1210 (or 1140).
// MNE-001-906 held it rather than post it there.
//
// Now a line coded to an expense account takes the account of the answered
// role, in the entry and in the bill's own line, which is what a credit note
// on that bill reads. A line coded to any other account that is not the
// role's still holds the CFDI, as before (the MNE-001-906 spec). Synthetic
// data only.
// ============================================================

const service = new PreRegistrationService();
const read = (...file: string[]) => fs.readFileSync(path.resolve(__dirname, '..', ...file), 'utf-8');
const GOLDEN = read('golden', 'cfdi', 'pue-recibido.xml');
const NOTE = read('golden', 'cfdi', 'nota-credito-ppd.xml');

/** The golden received cleaning service, at 25,000.00 + 4,000.00 = 29,000.00: over the 20,000 threshold. */
function large(): string {
  return GOLDEN.replace('SubTotal="3500.00" Total="4060.00"', 'SubTotal="25000.00" Total="29000.00"')
    .replace('ValorUnitario="3500.00" Importe="3500.00"', 'ValorUnitario="25000.00" Importe="25000.00"')
    .replace('TotalImpuestosTrasladados="560.00"', 'TotalImpuestosTrasladados="4000.00"')
    .replace('Base="3500.00"', 'Base="25000.00"')
    .replace('Importe="560.00"', 'Importe="4000.00"')
    .replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuidv4().toUpperCase()}"`);
}

let f: Fixture;

/** Uploads the CFDI of a vendor already in the catalog, ready, with 6100 as its default account. */
async function upload(xml: string): Promise<{ id: string; uuid: string }> {
  const up = await service.processXMLUpload(f.entityId, xml, 'api', f.userId);
  const id = up.preRegistration.id as string;
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId, f.cuentas['6100']]
  );
  return { id, uuid: /UUID="([^"]+)"/.exec(xml)![1] };
}

/** `bill inbox run <id>`, as its service: the row read fresh and run to accounting. */
async function run(id: string): Promise<{ bill?: Record<string, unknown> }> {
  const row = await query<Record<string, unknown>>(
    `SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId]
  );
  return service.processToAccounting(row.rows[0], f.userId, { permitirProveedorNuevo: false });
}

/** Held on `gasto_vs_activo`, then answered for this CFDI alone. */
async function answered(answer: string): Promise<{ id: string; uuid: string }> {
  const doc = await upload(large());
  await expect(run(doc.id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
  await answerHeldDecision(f.entityId, doc.id, { decision: 'gasto_vs_activo', answer }, f.userId);
  return doc;
}

/** The lines of the posted entries with this reference or source bill, as `code debit/credit`. */
async function linesOf(sql: string, param: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM journal_entries je
       JOIN journal_entry_lines l ON l.journal_entry_id = je.id
       JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND ${sql}
      ORDER BY a.code COLLATE "C"`,
    [f.entityId, param]
  );
  return rows.map((r) => r.line);
}

/** The entry of the bill a pre-registration became; [] while it has none. */
const entryOf = (id: string) =>
  linesOf(`je.id = (SELECT journal_entry_id FROM pre_registrations WHERE id = $2::uuid AND entity_id = $1)`, id);

/** The accounts of the bill's own lines, which a credit note's `bill_accounts` reverses. */
async function billLineAccounts(uuid: string): Promise<string[]> {
  const { rows } = await query<{ code: string }>(
    `SELECT a.code FROM bills b JOIN bill_lines bl ON bl.bill_id = b.id JOIN accounts a ON a.id = bl.account_id
      WHERE b.entity_id = $1 AND b.cfdi_uuid = $2 ORDER BY bl.line_number`,
    [f.entityId, uuid]
  );
  return rows.map((r) => r.code);
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1001 answered role account');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  // Only a firm on perpetual inventories is offered `inventario` (cfdi-classifier.ts).
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'lleva_inventarios', 'perpetuos', 'mne-001-1001@test');
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1001', 'Limpieza Corporativa del Centro SA de CV', 'LIM040404LM8', 'rfc', 'MXN', $3)`,
    [uuidv4(), f.entityId, f.userId]
  );
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('a line coded to an expense account takes the account of the answered role', () => {
  it('«activo_fijo»: the run posts 25,000.00 to 1210, not to the 6100 its line is coded to, and the CFDI stops waiting', async () => {
    const doc = await answered('activo_fijo');

    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual(['1135 4000.00/0.00', '1210 25000.00/0.00', '2110 0.00/29000.00']);
    // The bill's line says where the entry put it, not the expense coding the answer overrode.
    expect(await billLineAccounts(doc.uuid)).toEqual(['1210']);
    const trail = await getClassificationTrail(f.entityId, doc.uuid);
    expect(trail.status).toBe('posted');
    const pre = await query<{ status: string }>(`SELECT status FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [doc.id, f.entityId]);
    expect(pre.rows[0].status).toBe('completed');
  }, 120_000);

  it('«inventario»: the run posts 25,000.00 to 1140', async () => {
    const doc = await answered('inventario');

    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual(['1135 4000.00/0.00', '1140 25000.00/0.00', '2110 0.00/29000.00']);
    expect(await billLineAccounts(doc.uuid)).toEqual(['1140']);
  }, 120_000);

  it('«gasto» keeps the line\'s own coding: 6100', async () => {
    const doc = await answered('gasto');

    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual(['1135 4000.00/0.00', '2110 0.00/29000.00', '6100 25000.00/0.00']);
    expect(await billLineAccounts(doc.uuid)).toEqual(['6100']);
  }, 120_000);

  it('a credit note on the capitalized bill waits for a person: it would lower an asset, not 6100', async () => {
    const doc = await answered('activo_fijo');
    await run(doc.id);
    const uuid = uuidv4().toUpperCase();
    const up = await service.processXMLUpload(
      f.entityId,
      NOTE.replace('55E5E5E5-0005-4E05-8E05-E5E5E5E5E005', uuid).replace('22B2B2B2-0002-4B02-8B02-B2B2B2B2B002', doc.uuid)
        .replace('CON850101AB3', 'LIM040404LM8').replace('Folio="501"', `Folio="${uuid.slice(0, 8)}"`),
      'manual_upload',
      f.userId
    );

    // The note reads the bill's lines (`received_credit_note_cost = bill_accounts`, the default). Left on
    // 6100, they would have posted CR 6100 2,000.00 against an asset that sits in 1210.
    await expect(service.processToAccounting(up.preRegistration, f.userId)).rejects.toMatchObject({
      code: 'CFDI_REQUIERE_DECISION',
      messageKey: { key: 'credit_note.received.refusal.capitalised_line', params: { role: 'activo_fijo', note: uuid } },
    });
    expect(await linesOf('je.reference = $2', uuid)).toEqual([]);
  }, 120_000);
});
