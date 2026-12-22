import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';

// ============================================================
// MNE-001-1056 (#124) · THE INBOX OF A UNITED STATES ENTITY PUTS A CFDI'S VAT
// INTO THE COST OF ITS LINES
//
// Since MNE-001-988 an entity of the United States is born without the role
// iva_acreditable, and the inbox held every received CFDI with VAT there
// («Missing accounts for roles: iva_acreditable»). Its purchase tax is cost
// (IRS Pub. 334, «Sales tax»), as `bill approve` already posts it. Hand figures:
//
//   · the fixture of 8,000.00 + 1,280.00, PPD or PUE: DR 6100 9,280.00 ·
//     CR 2110 9,280.00, on an entity born of the United States and on one
//     declared of it later that still has the role (1130);
//   · 8,000.00 with its 1,280.00 and 2,000.00 not subject to VAT: DR 6100
//     9,280.00 · DR 6100 2,000.00 · CR 2110 11,280.00 (by amount it would be
//     9,024.00 and 2,256.00);
//   · the note of 2,000.00 + 320.00 on such a bill: DR 2110 2,320.00 · CR 6100
//     2,320.00, its VAT out of the cost the bill put it in;
//   · a Mexican entity: the 1,280.00 still waits in 1135.
// Every party is synthetic.
// ============================================================

// MNE-001-325: an entity off Mexican books reads its capitalization line in dollars; the peso CFDI
// is judged at a USD/MXN rate of its day, set by hand here. `exchange_rates` is global: set aside.
apartarCatalogos('exchange_rates');

const cfdi = (...file: string[]) => fs.readFileSync(path.join(__dirname, '..', ...file), 'utf8');
const BILL = cfdi('fixtures', 'cfdi', 'factura-consultoria-2001.xml');
const NOTE = cfdi('golden', 'cfdi', 'nota-credito-ppd.xml');
const VENDOR_RFC = 'SIN060101AB1';
const svc = new PreRegistrationService();
type Method = 'PPD' | 'PUE';
type Edit = (xml: string) => string;
interface Books { f: Fixture; vendorId: string }

let born: Books;
let moved: Books;
let mexican: Books;

const rows = async <T extends Record<string, unknown>>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;

async function books(name: string, options?: Parameters<typeof crearInquilino>[1]): Promise<Books> {
  const f = await crearInquilino(name, options);
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  const [{ email }] = await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]);
  await seedPolicies(ctx);
  await resolvePolicy(ctx, 'lineas_factura_desde', 'conceptos_cfdi', email);
  const vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-1056', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4, $5)`,
    [vendorId, f.entityId, VENDOR_RFC, f.userId, f.cuentas['6100']]
  );
  return { f, vendorId };
}

/** Two concepts: the fixture's 8,000.00 with its own 1,280.00 of VAT, and 2,000.00 not subject to VAT. */
const withUntaxedConcept: Edit = (xml) => xml
  .replace('SubTotal="8000.00" Total="9280.00"', 'SubTotal="10000.00" Total="11280.00"')
  .replace(
    'ObjetoImp="02"/>',
    'ObjetoImp="02"><cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="8000.00" Impuesto="002" TipoFactor="Tasa" ' +
      'TasaOCuota="0.160000" Importe="1280.00"/></cfdi:Traslados></cfdi:Impuestos></cfdi:Concepto>' +
      '<cfdi:Concepto ClaveProdServ="80101500" ClaveUnidad="E48" Unidad="Servicio" Descripcion="Servicio no objeto" ' +
      'Cantidad="1" ValorUnitario="2000.00" Importe="2000.00" ObjetoImp="01"/>'
  );

/** The fixture bill under a fresh UUID, uploaded and posted from the inbox. */
async function inbox({ f }: Books, method: Method, edit: Edit = (x) => x): Promise<{ id: string; uuid: string }> {
  enterTenant(f.tenantId);
  const uuid = uuidv4().toUpperCase();
  const up = await svc.processXMLUpload(
    f.entityId,
    edit(BILL.replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid).replace('Folio="2001"', `Folio="${uuid.slice(0, 8)}"`)
      .replace('MetodoPago="PPD"', `MetodoPago="${method}"`)),
    'manual_upload', f.userId
  );
  return { id: ((await svc.processToAccounting(up.preRegistration, f.userId)).bill as { id: string }).id, uuid };
}

/** The golden note of 2,000.00 + 320.00 from the bill's vendor, naming `billUuid`, posted from the inbox: its entry's lines. */
async function note({ f }: Books, billUuid: string): Promise<string[]> {
  enterTenant(f.tenantId);
  const uuid = uuidv4().toUpperCase();
  const up = await svc.processXMLUpload(
    f.entityId,
    NOTE.replace('55E5E5E5-0005-4E05-8E05-E5E5E5E5E005', uuid).replace('22B2B2B2-0002-4B02-8B02-B2B2B2B2B002', billUuid)
      .replace('CON850101AB3', VENDOR_RFC).replace('Folio="501"', `Folio="${uuid.slice(0, 8)}"`).replaceAll('2026-08-20', '2026-09-10'),
    'manual_upload', f.userId
  );
  await svc.processToAccounting(up.preRegistration, f.userId);
  const [entry] = await rows<{ id: string }>(
    `SELECT id FROM journal_entries WHERE entity_id = $1 AND reference = $2 AND status = 'posted'`, [f.entityId, uuid]
  );
  return linesOf(f, entry.id);
}

/** The lines of a posted entry as `code debit/credit`, ordered by account code, then debit, then credit. */
const linesOf = async (f: Fixture, entryId: string) => (await rows<{ lines: string[] }>(
  `SELECT array_agg(a.code || ' ' || COALESCE(l.debit_amount, 0)::text || '/' || COALESCE(l.credit_amount, 0)::text
                    ORDER BY a.code COLLATE "C", COALESCE(l.debit_amount, 0), COALESCE(l.credit_amount, 0)) AS lines
     FROM journal_entry_lines l
     JOIN accounts a ON a.id = l.account_id
     JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status = 'posted'
    WHERE je.entity_id = $1 AND je.id = $2`,
  [f.entityId, entryId]
))[0].lines;

const billEntry = async ({ f }: Books, billId: string) => linesOf(
  f, (await rows<{ journal_entry_id: string }>(`SELECT journal_entry_id FROM bills WHERE id = $1 AND entity_id = $2`, [billId, f.entityId]))[0].journal_entry_id
);

beforeAll(async () => {
  born = await books('MNE-001-1056 born of the United States', { pais: 'US', moneda: 'MXN' });
  // NOTE: the fixture gives a US entity an EIN; a CFDI names its receiver by RFC.
  await query(`UPDATE legal_entities SET tax_id = 'XAXX010101000', tax_id_type = 'rfc' WHERE id = $1 AND tenant_id = $2`, [born.f.entityId, born.f.tenantId]);
  moved = await books('MNE-001-1056 declared of the United States');
  await query(
    `UPDATE legal_entities SET incorporation_country = 'US', accounting_standard = 'us_gaap' WHERE id = $1 AND tenant_id = $2`,
    [moved.f.entityId, moved.f.tenantId]
  );
  mexican = await books('MNE-001-1056 Mexico');
  await query(
    `INSERT INTO exchange_rates (id, from_currency, to_currency, rate, effective_date, source, rate_type, created_by)
     VALUES ($1, 'USD', 'MXN', 17.5, '2026-08-20', 'manual', 'spot', $2) ON CONFLICT DO NOTHING`,
    [uuidv4(), born.f.userId]
  );
}, 300_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('an entity born of the United States, with no creditable-tax role', () => {
  it.each<Method>(['PPD', 'PUE'])('a received %s posts 9,280.00 to 6100 and nothing to a tax account', async (method) => {
    expect(born.f.roles.iva_acreditable).toBeUndefined();
    const bill = await inbox(born, method);
    expect(await billEntry(born, bill.id)).toEqual(['2110 0/9280.0000', '6100 9280.0000/0']);
  }, 120_000);

  it('a concept not subject to VAT takes none of it: 9,280.00 and 2,000.00, not 9,024.00 and 2,256.00', async () => {
    const bill = await inbox(born, 'PPD', withUntaxedConcept);
    expect(await billEntry(born, bill.id)).toEqual(['2110 0/11280.0000', '6100 2000.0000/0', '6100 9280.0000/0']);
  }, 120_000);

  it('the note of 2,000.00 + 320.00 takes its VAT back out of the cost: DR 2110 2,320.00 · CR 6100 2,320.00', async () => {
    const bill = await inbox(born, 'PPD');
    expect(await note(born, bill.uuid)).toEqual(['2110 2320.0000/0', '6100 0/2320.0000']);
  }, 120_000);
});

describe('an entity declared of the United States that still has the role (1130)', () => {
  it('a received PPD goes into the cost too, and its payment moves no VAT', async () => {
    expect(moved.f.roles.iva_acreditable).toBeTruthy();
    const bill = await inbox(moved, 'PPD');
    expect(await billEntry(moved, bill.id)).toEqual(['2110 0/9280.0000', '6100 9280.0000/0']);
    const paid = await recordVendorPayment(
      { entityId: moved.f.entityId, counterpartyId: moved.vendorId, paymentAmount: '9280.00', paymentDate: '2026-08-31', paymentMethod: 'spei',
        applications: [{ documentId: bill.id, amountApplied: '9280.00', discountAmount: '0' }] },
      moved.f.userId
    );
    expect(await linesOf(moved.f, paid.journalEntry!.id)).toEqual(['1111 0/9280.0000', '2110 9280.0000/0']);
  }, 120_000);

  it('the note on that bill leaves where the bill put the VAT: CR 6100 2,320.00, not CR 1130 320.00', async () => {
    const bill = await inbox(moved, 'PUE');
    expect(await note(moved, bill.uuid)).toEqual(['2110 2320.0000/0', '6100 0/2320.0000']);
  }, 120_000);
});

describe('a Mexican entity comes out identical', () => {
  it('a received PPD parks its 1,280.00 in 1135', async () => {
    const bill = await inbox(mexican, 'PPD');
    expect(await billEntry(mexican, bill.id)).toEqual(['1135 1280.0000/0', '2110 0/9280.0000', '6100 8000.0000/0']);
  }, 120_000);
});
