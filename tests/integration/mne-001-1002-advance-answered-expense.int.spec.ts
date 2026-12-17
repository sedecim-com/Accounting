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
// MNE-001-1002 (#1318) · AN ADVANCE ANSWERED «gasto» POSTS AS AN EXPENSE.
//
// Measured before, on develop a6c52a5f: a received CFDI with the advance key
// (84111506), 1,000.00 + 160.00 = 1,160.00, waits on `anticipo_o_gasto`.
// Answered `anticipo` it posts DR 1150 · DR 1130 · CR 2110; answered `gasto`
// (the service was already received) `bill inbox run` keeps it held with
// `answer_not_followed`, since the advance case has no expense line to put
// the answer on, and no entry is ever posted.
//
// Now that answer takes the CFDI to the expense case its payment method names
// (PUE or PPD): the expense to the account of the `gasto` role (6100) and its
// IVA parked until it is paid (1135), as any other expense. Synthetic data only.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');

/** The golden received service with the advance-payment key, scaled to `subtotal` + 16 %. */
function advance(subtotal: string, vat: string, total: string, method: 'PUE' | 'PPD' = 'PUE'): string {
  return GOLDEN.replace('FormaPago="03" MetodoPago="PUE"', method === 'PPD' ? 'FormaPago="99" MetodoPago="PPD"' : 'FormaPago="03" MetodoPago="PUE"')
    .replace('ClaveProdServ="76111501"', 'ClaveProdServ="84111506"')
    .replace('SubTotal="3500.00" Total="4060.00"', `SubTotal="${subtotal}" Total="${total}"`)
    .replace('ValorUnitario="3500.00" Importe="3500.00"', `ValorUnitario="${subtotal}" Importe="${subtotal}"`)
    .replace('TotalImpuestosTrasladados="560.00"', `TotalImpuestosTrasladados="${vat}"`)
    .replace('Base="3500.00"', `Base="${subtotal}"`)
    .replace('Importe="560.00"', `Importe="${vat}"`)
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

/** `bill inbox run <id>`, as its service. */
async function run(id: string): Promise<{ bill?: Record<string, unknown> }> {
  const row = await query<Record<string, unknown>>(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId]);
  return service.processToAccounting(row.rows[0], f.userId, { permitirProveedorNuevo: false });
}

/** The entry of the bill a pre-registration became, as `code debit/credit`; [] while it has none. */
async function entryOf(id: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM pre_registrations pr
       JOIN journal_entry_lines l ON l.journal_entry_id = pr.journal_entry_id
       JOIN accounts a ON a.id = l.account_id
      WHERE pr.id = $1 AND pr.entity_id = $2 ORDER BY a.code`,
    [id, f.entityId]
  );
  return rows.map((r) => r.line);
}

interface TrailDecision { id: string; answer?: string }

/** Held on `anticipo_o_gasto`, then answered `gasto`. */
async function answeredExpense(xml: string): Promise<{ id: string; uuid: string }> {
  const doc = await upload(xml);
  const held = await run(doc.id).catch((e: Error) => e);
  expect((held as Error).message).toContain('anticipo_o_gasto = anticipo | gasto');
  await answerHeldDecision(f.entityId, doc.id, { decision: 'anticipo_o_gasto', answer: 'gasto' }, f.userId);
  return doc;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1002 advance answered expense');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'lleva_inventarios', 'directo', 'mne-001-1002@test');
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1002', 'Limpieza Corporativa del Centro SA de CV', 'LIM040404LM8', 'rfc', 'MXN', $3)`,
    [uuidv4(), f.entityId, f.userId]
  );
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('anticipo_o_gasto answered «gasto»: the service already received enters as an expense', () => {
  it('PUE, 1,000.00 + 160.00: the run posts DR 6100 · DR 1135 · CR 2110, nothing to 1150, and the CFDI stops waiting', async () => {
    const doc = await answeredExpense(advance('1000.00', '160.00', '1160.00'));

    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual(['1135 160.00/0.00', '2110 0.00/1160.00', '6100 1000.00/0.00']);
    const bill = await query<{ subtotal: string; tax_amount: string; total_amount: string }>(
      `SELECT subtotal::numeric(19,2)::text, tax_amount::numeric(19,2)::text, total_amount::numeric(19,2)::text
         FROM bills WHERE entity_id = $1 AND cfdi_uuid = $2`,
      [f.entityId, doc.uuid]
    );
    expect(bill.rows).toEqual([{ subtotal: '1000.00', tax_amount: '160.00', total_amount: '1160.00' }]);
    const trail = await getClassificationTrail(f.entityId, doc.uuid);
    expect(trail.status).toBe('posted');
    expect((trail.decisions as TrailDecision[]).find((d) => d.id === 'anticipo_o_gasto')).toMatchObject({ answer: 'gasto' });
  }, 120_000);

  it('PPD, 2,500.00 + 400.00: the expense case of a PPD, its IVA pending crediting until the REP', async () => {
    const doc = await answeredExpense(advance('2500.00', '400.00', '2900.00', 'PPD'));

    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual(['1135 400.00/0.00', '2110 0.00/2900.00', '6100 2500.00/0.00']);
  }, 120_000);

  it('as any expense, it is asked what any expense is asked: 25,000.00 + 4,000.00 then waits on gasto_vs_activo', async () => {
    const doc = await answeredExpense(advance('25000.00', '4000.00', '29000.00'));

    const held = await run(doc.id).catch((e: Error) => e);
    expect(held).toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    expect((held as Error).message).toContain('Requires a decision: gasto_vs_activo');
    expect(await entryOf(doc.id)).toEqual([]);

    await answerHeldDecision(f.entityId, doc.id, { decision: 'gasto_vs_activo', answer: 'gasto' }, f.userId);
    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual(['1135 4000.00/0.00', '2110 0.00/29000.00', '6100 25000.00/0.00']);
  }, 120_000);
});
