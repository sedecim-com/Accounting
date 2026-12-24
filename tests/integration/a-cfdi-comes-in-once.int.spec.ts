import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { query, withTransaction, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { listPaymentsAwaitingRep } from '../../src/services/accounting/rep-expected.js';
import { resolveInvoiceMetodoPago } from '../../src/services/accounting/iva-cash-basis.js';
import { billCfdiPaidInCash } from '../../src/services/ap/cash-deductibility.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { answerHeldDecision } from '../../src/services/xml-ingestion/decision-answers.js';
import { previewCfdiFiles } from '../../src/ai/ingest-service.js';

// ============================================================
// A CFDI comes in once, whichever letter case its UUID is written in.
//
// The two cases of a UUID name one document. What comes in is stored in upper
// case, as the SAT prints it; a row an earlier version stored in lower case
// stays as it is, and every reader pairs it with its document all the same.
// ============================================================

const XML = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const service = new PreRegistrationService();
type Row = Record<string, unknown>;

let f: Fixture;
let vendorId: string;
const rows = async <T extends Row = Row>(sql: string, params: unknown[]): Promise<T[]> => (await query<T>(sql, params)).rows;

const upper = (): string => randomUUID().toUpperCase();
/** One received CFDI, stamped with `uuid` as it is written here, under a folio of its own. */
const xmlOf = (uuid: string, number = randomUUID().slice(0, 8)): string =>
  XML.replace('11A1A1A1-0001-4A01-8A01-A1A1A1A1A001', uuid).replace(/ Folio="[^"]*"/, ` Folio="${number}"`);
const upload = (xml: string) => service.processXMLUpload(f.entityId, xml, 'api', f.userId);
const stored = (uuid: string) => rows<{ id: string; cfdi_uuid: string }>(
  `SELECT id, cfdi_uuid FROM xml_documents WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2)`, [f.entityId, uuid]);
const preview = (xml: string) =>
  previewCfdiFiles({
    files: ['one.xml'], entityId: f.entityId, readFile: () => xml,
    thresholds: { autoPost: false } as Parameters<typeof previewCfdiFiles>[0]['thresholds'],
  });

/** What an earlier version left: the same document, its UUID in the case its XML had. */
async function storedInLowerCase(uuid: string): Promise<void> {
  await query(`UPDATE xml_documents SET cfdi_uuid = lower(cfdi_uuid) WHERE entity_id = $1 AND cfdi_uuid = $2`, [f.entityId, uuid]);
}

beforeAll(async () => {
  f = await crearInquilino('A CFDI comes in once');
  vendorId = randomUUID();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, created_by)
     VALUES ($1, $2, 'V-0001', 'Limpieza Corporativa del Centro SA de CV', 'LIM040404LM8', 'rfc', $3)`,
    [vendorId, f.entityId, f.userId]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the mirror', () => {
  it('stores in upper case the UUID an XML brings in lower case', async () => {
    const uuid = upper();
    await upload(xmlOf(uuid.toLowerCase()));
    expect((await stored(uuid)).map((r) => r.cfdi_uuid)).toEqual([uuid]);
  });

  it.each([['lower', 'upper'], ['upper', 'lower']])('a CFDI that came in %s case is already here in %s case', async (first) => {
    const uuid = upper();
    const [one, other] = first === 'upper' ? [uuid, uuid.toLowerCase()] : [uuid.toLowerCase(), uuid];
    const { xmlDocument } = await upload(xmlOf(one));
    // Another file: other bytes, so only the UUID says it is the same document.
    const again = xmlOf(other);
    expect(await preview(again)).toMatchObject([{ verdict: 'duplicate', detail: `CFDI already registered (${String(xmlDocument.id)})` }]);
    await expect(upload(again)).rejects.toMatchObject({ existingId: xmlDocument.id });
    expect(await stored(uuid)).toHaveLength(1);
  });

  it('one an earlier version stored in lower case is already here, and its row stays as it was', async () => {
    const uuid = upper();
    const { xmlDocument } = await upload(xmlOf(uuid));
    await storedInLowerCase(uuid);
    await expect(upload(xmlOf(uuid))).rejects.toMatchObject({ existingId: xmlDocument.id });
    expect((await stored(uuid)).map((r) => r.cfdi_uuid)).toEqual([uuid.toLowerCase()]);
  });

  it('a UUID out of its official form, or a character XML does not allow, comes in by neither door', async () => {
    const uuid = upper();
    for (const [xml, key] of [
      [xmlOf(uuid.replace(/-/g, '')), 'error.VALIDATION_ERROR.cfdi.uuid_form'],
      [xmlOf(uuid, 'A&#27;1'), 'error.VALIDATION_ERROR.cfdi.forbidden_character'],
    ]) {
      expect((await preview(xml)).map((r) => r.verdict)).toEqual(['invalid']);
      await expect(upload(xml)).rejects.toMatchObject({ messageKey: { key } });
    }
    expect(await stored(uuid)).toEqual([]);
  });
});

describe('the trail of the classifier', () => {
  it('is one row per CFDI: what was answered under the other case is kept, and the posting closes it', async () => {
    const uuid = upper();
    const { xmlDocument, preRegistration } = await upload(xmlOf(uuid));
    await query(
      `INSERT INTO cfdi_classifications (tenant_id, entity_id, cfdi_uuid, tipo_comprobante, direction, case_id, facts, decisions, status)
       VALUES ($1, $2, $3, 'I', 'recibido', 'a_case', '{}'::jsonb, '[{"id": "kept", "answer": "yes"}]'::jsonb, 'pending')`,
      [f.tenantId, f.entityId, uuid.toLowerCase()]
    );
    await query(
      `UPDATE pre_registrations SET vendor_id = $2, status = 'ready', default_account_id = $3 WHERE id = $1`,
      [preRegistration.id, vendorId, f.cuentas['6100']]
    );
    const [ready] = await rows(`SELECT * FROM pre_registrations WHERE id = $1`, [preRegistration.id]);
    await service.processToAccounting(ready, f.userId);

    const trails = await rows<{ cfdi_uuid: string; status: string; decisions: Row[]; journal_entry_id: string | null }>(
      `SELECT cfdi_uuid, status, decisions, journal_entry_id FROM cfdi_classifications
        WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2)`, [f.entityId, uuid]);
    expect(trails).toHaveLength(1);
    expect(trails[0]).toMatchObject({ cfdi_uuid: uuid.toLowerCase(), status: 'posted' });
    expect(trails[0].decisions).toContainEqual({ id: 'kept', answer: 'yes' });
    expect(trails[0].journal_entry_id).not.toBeNull();
    expect((await stored(uuid)).map((r) => r.id)).toEqual([xmlDocument.id]);
  });

  it('a held CFDI reads the question its trail asks, in whichever case either was stored', async () => {
    const uuid = upper();
    const { preRegistration } = await upload(xmlOf(uuid));
    await query(
      `INSERT INTO cfdi_classifications (tenant_id, entity_id, cfdi_uuid, tipo_comprobante, direction, case_id, facts, decisions, status)
       VALUES ($1, $2, $3, 'I', 'recibido', 'a_case', '{}'::jsonb, '[{"id": "efectivo_no_deducible"}]'::jsonb, 'pending')`,
      [f.tenantId, f.entityId, uuid.toLowerCase()]
    );
    // The trail was found: it is the answer that is refused, not the question.
    await expect(answerHeldDecision(
      f.entityId, String(preRegistration.id), { decision: 'efectivo_no_deducible', answer: 'no_such_answer' }, f.userId
    )).rejects.toMatchObject({ messageKey: { key: 'error.CFDI_ANSWER_INVALID.unknown_option' } });
  });
});

describe('the readers that go from a document to its CFDI', () => {
  it('pair an invoice or a bill with the CFDI stored in the other case', async () => {
    const uuid = upper();
    const day = fechaEnPeriodo();
    await query(
      `INSERT INTO xml_documents (entity_id, document_type, cfdi_uuid, cfdi_version, cfdi_fecha, emisor_rfc, receptor_rfc,
         subtotal, total, metodo_pago, forma_pago, xml_content, xml_hash, import_source)
       VALUES ($1, 'cfdi_ingreso', $2, '4.0', $3, 'XAXX010101000', 'AAA010101AAA', 100, 116, 'PPD', '01', '<x/>', $4, 'api')`,
      [f.entityId, uuid.toLowerCase(), day, randomUUID()]
    );
    const [customer, invoice, payment] = [randomUUID(), randomUUID(), randomUUID()];
    await query(
      `INSERT INTO customers (id, entity_id, customer_number, company_name, created_by) VALUES ($1, $2, 'C-1', 'Cliente', $3)`,
      [customer, f.entityId, f.userId]
    );
    await query(
      `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount, amount_due, amount_paid,
         currency_code, invoice_date, due_date, status, cfdi_uuid, cfdi_status, created_by)
       VALUES ($1, $2, 'A-1', $3, 100, 16, 116, 0, 116, 'MXN', $4, $4, 'paid', $5, 'stamped', $6)`,
      [invoice, f.entityId, customer, day, uuid, f.userId]
    );
    await query(
      `INSERT INTO customer_payments (id, entity_id, payment_number, customer_id, payment_date, payment_amount, currency_code,
         payment_method, status, created_by)
       VALUES ($1, $2, 'P-1', $3, $4, 116, 'MXN', 'cash', 'completed', $5)`,
      [payment, f.entityId, customer, day, f.userId]
    );
    await query(
      `INSERT INTO payment_allocations (payment_id, invoice_id, amount_applied) VALUES ($1, $2, 116)`,
      [payment, invoice]
    );

    await withTransaction(async (client) => {
      const method = await resolveInvoiceMetodoPago(client, { id: invoice, entity_id: f.entityId, cfdi_uuid: uuid });
      expect(method.metodo).toBe('PPD');
      expect(await billCfdiPaidInCash(client, f.entityId, uuid, randomUUID())).toBe(true);
    });
    // PPD by its own CFDI, so its collection waits for a receipt of the SAT.
    const awaiting = await listPaymentsAwaitingRep(query, f.entityId);
    expect(JSON.stringify(awaiting)).toContain('P-1');
  });
});
