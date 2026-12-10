import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { ingestCfdiFiles } from '../../src/ai/ingest-service.js';
import { approveDraft, canonicalDraftHash, createDraft, getDraft, type Reviewer } from '../../src/ai/draft-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import type { AgentContext } from '../../src/ai/context.js';

// ============================================================
// MNE-001-1016 (#1073) · THE APPROVAL OF A DRAFT BOUND TO AN ISSUED CFDI IN
// ANOTHER CURRENCY IS REFUSED, NAMING THE CURRENCY, ITS RATE AND THE BOOKS'.
//
// Measured before, on develop e9813df2: an issued CFDI in USD at 18.50,
// 1,000.00 + 160.00 of IVA = 1,160.00, PPD, approved as a draft written with
// the CFDI's own figures, posted DR 1120 1,160.00 / CR 4100 1,000.00 /
// CR 2125 160.00 as pesos, and the customer invoice was born in USD at 18.50
// over that entry. The sale is worth 18,500.00 + 2,960.00 = 21,460.00 pesos
// (NIF B-15): the books held 1,160.00. `cfdi post` already refused it; the
// received side refuses since MNE-001-894. Now the shared core,
// registerIssuedInvoice, refuses it by key before it writes: the approval rolls
// back whole and the draft stays pending, until a task posts it converted.
// Figures by hand. Synthetic data only: the entity is the generic RFC
// XAXX010101000 and the customer a made-up RFC.
// ============================================================

const FIXTURE = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf8');
const FIXTURE_UUID = 'F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80';
const OWN_RFC = 'XAXX010101000';
const CUSTOMER_RFC = 'SIN060101AB1';
const KEY = 'error.ISSUED_CFDI_FOREIGN_CURRENCY';

/** A string replacement that fails when the fixture no longer has the text. */
function swap(xml: string, from: string | RegExp, to: string): string {
  expect(xml).toMatch(from);
  return xml.replace(from, to);
}

/**
 * The fixture issued by the entity to the customer as a PPD sale of 1,000.00 + 160.00 (16 %) = 1,160.00, in
 * `currency`: USD at 18.50 by default; `USD, no rate` carries no TipoCambio; MXN as the fixture states it.
 */
function sale(currency: 'USD' | 'USD, no rate' | 'MXN' = 'USD'): { xml: string; uuid: string } {
  const uuid = uuidv4().toUpperCase();
  let xml = swap(FIXTURE, FIXTURE_UUID, uuid);
  xml = swap(xml, `<cfdi:Emisor Rfc="${CUSTOMER_RFC}"`, `<cfdi:Emisor Rfc="${OWN_RFC}"`);
  xml = swap(xml, `<cfdi:Receptor Rfc="${OWN_RFC}"`, `<cfdi:Receptor Rfc="${CUSTOMER_RFC}"`);
  xml = swap(xml, 'SubTotal="8000.00" Total="9280.00"', 'SubTotal="1000.00" Total="1160.00"');
  xml = swap(xml, 'ValorUnitario="8000.00" Importe="8000.00"', 'ValorUnitario="1000.00" Importe="1000.00"');
  xml = swap(xml, /<cfdi:Impuestos TotalImpuestosTrasladados[\s\S]*?<\/cfdi:Impuestos>/,
    '<cfdi:Impuestos TotalImpuestosTrasladados="160.00"><cfdi:Traslados><cfdi:Traslado Base="1000.00" Impuesto="002" ' +
      'TipoFactor="Tasa" TasaOCuota="0.160000" Importe="160.00"/></cfdi:Traslados></cfdi:Impuestos>');
  if (currency !== 'MXN') xml = swap(xml, 'Moneda="MXN"', currency === 'USD' ? 'Moneda="USD" TipoCambio="18.50"' : 'Moneda="USD"');
  return { xml, uuid };
}

/** The entry an accountant approves for the sale, in the CFDI's own figures. */
const SALE_LINES = [
  { account_code: '1120', debit: 1160 },
  { account_code: '4100', credit: 1000, description: 'Consultoria agosto' },
  { account_code: '2125', credit: 160 },
];

let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
let dir: string;

/** The CFDI ingested with no model, then an AI draft of it; returns the approval to run. */
async function drafted(xml: string, uuid: string): Promise<{ preId: string; draftId: string; approve: () => Promise<unknown> }> {
  const file = path.join(dir, `${uuid}.xml`);
  fs.writeFileSync(file, xml);
  const report = await ingestCfdiFiles({
    ctx, reviewer, files: [file], session: null, capture: { drafts: [] },
    thresholds: { autoPost: false, minConfidence: 0.95, maxAmount: 10000 },
  });
  const pre = await query<{ id: string }>(
    `SELECT p.id FROM pre_registrations p JOIN xml_documents x ON x.id = p.xml_document_id
      WHERE p.entity_id = $1 AND x.cfdi_uuid = $2`,
    [f.entityId, uuid]
  );
  expect(pre.rows, report.results[0].detail).toHaveLength(1);
  const { id: draftId } = await createDraft(ctx, {
    confidence: 0.9, reasoning: 'Issued sale', model: 'fake-model', preRegistrationId: pre.rows[0].id,
    payload: { entry_date: '2026-08-20', description: 'Venta B2001', lines: SALE_LINES },
  });
  const draft = await getDraft(ctx, draftId);
  return {
    preId: pre.rows[0].id,
    draftId,
    approve: () => approveDraft(ctx, draftId, reviewer, undefined, canonicalDraftHash(draft!.payload, draft!.origin)),
  };
}

/** Everything a posted sale would leave behind: documents, ledger, folios and closed pre-registrations. */
const written = async () => (await query<Record<string, string>>(
  `SELECT (SELECT count(*) FROM invoices WHERE entity_id = $1)::text AS invoices,
          (SELECT count(*) FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id WHERE i.entity_id = $1)::text AS invoice_lines,
          (SELECT count(*) FROM journal_entries WHERE entity_id = $1)::text AS entries,
          (SELECT count(*) FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id WHERE je.entity_id = $1)::text AS entry_lines,
          (SELECT COALESCE(sum(ab.debit_total), 0) FROM account_balances ab JOIN accounts a ON a.id = ab.account_id WHERE a.entity_id = $1)::text AS debits,
          (SELECT count(*) FROM pre_registrations WHERE entity_id = $1 AND result_id IS NOT NULL)::text AS closed,
          (SELECT COALESCE(sum(value), 0) FROM entity_sequences WHERE entity_id = $1 AND name LIKE 'invoice_%')::text AS folios`,
  [f.entityId])).rows[0];

const stateOf = async (preId: string, draftId: string) => ({
  pre: (await query<Record<string, unknown>>(
    `SELECT status, result_id FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [preId, f.entityId])).rows[0],
  draft: (await getDraft(ctx, draftId))!.status,
});

/** The entry of the invoice born for a CFDI, as `DR|CR code amount`, and the invoice's currency and rate. */
async function postedSale(uuid: string): Promise<{ invoice: string; lines: string[] }> {
  const inv = (await query<{ invoice: string; entry: string }>(
    `SELECT i.currency_code || ' ' || trim(trailing '.' from trim(trailing '0' from i.exchange_rate::text)) AS invoice,
            i.journal_entry_id AS entry
       FROM invoices i WHERE i.entity_id = $1 AND i.cfdi_uuid = $2`,
    [f.entityId, uuid]
  )).rows[0];
  const lines = await query<{ line: string }>(
    `SELECT (CASE WHEN l.debit_amount IS NULL THEN 'CR ' ELSE 'DR ' END) || a.code || ' ' ||
            to_char(COALESCE(l.debit_amount, l.credit_amount), 'FM9999990.00') AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 ORDER BY a.code COLLATE "C"`,
    [inv.entry]
  );
  return { invoice: inv.invoice, lines: lines.rows.map((l) => l.line) };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1016 issued CFDI in USD');
  ctx = {
    entityId: f.entityId, entityName: 'MNE-001-1016', tenantId: f.tenantId, currency: 'MXN',
    country: 'MX', accountingStandard: 'mx_nif', taxId: OWN_RFC,
  };
  reviewer = { userId: f.userId, email: (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId])).rows[0].email };
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-1016-'));
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'C-1016', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4)`,
    [uuidv4(), f.entityId, CUSTOMER_RFC, f.userId]
  );
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('an issued CFDI of USD 1,000.00 + 160.00 at 18.50, PPD: the approval of its draft is refused', () => {
  it('by key, naming USD, 18.5 and MXN; rolled back whole: no invoice, no entry, no folio, and the draft stays pending', async () => {
    const { xml, uuid } = sale();
    const d = await drafted(xml, uuid);
    const before = await written();

    const refusal = (await d.approve().catch((e: unknown) => e)) as Error;
    expect(refusal).toMatchObject({
      code: 'ISSUED_CFDI_FOREIGN_CURRENCY',
      messageKey: { key: KEY, params: { uuid, currency: 'USD', rate: '18.5', stated: 'yes', functional: 'MXN' } },
    });
    expect(refusal.message).toMatch(
      new RegExp(`^CFDI ${uuid} is a sale in USD at an exchange rate of 18\\.5, and the books are kept in MXN\\. .*nothing was posted, and the CFDI stays open`)
    );
    expect(await written()).toEqual(before);
    expect(await stateOf(d.preId, d.draftId)).toEqual({ pre: { status: 'draft', result_id: null }, draft: 'pending_review' });
  }, 120_000);

  it('one that carries no TipoCambio is told it states none, never «an exchange rate of 1»', async () => {
    const { xml, uuid } = sale('USD, no rate');
    const d = await drafted(xml, uuid);
    const before = await written();

    const refusal = (await d.approve().catch((e: unknown) => e)) as Error;
    expect(refusal).toMatchObject({ messageKey: { key: KEY, params: { currency: 'USD', stated: 'no', functional: 'MXN' } } });
    expect(refusal.message).toMatch(new RegExp(`^CFDI ${uuid} is a sale in USD that states no exchange rate \\(TipoCambio\\), and the books are kept in MXN\\.`));
    expect(refusal.message).not.toMatch(/exchange rate of 1\b/);
    expect(await written()).toEqual(before);
    expect((await stateOf(d.preId, d.draftId)).draft).toBe('pending_review');
  }, 120_000);

  it('the comparison is with the books\' currency, not with MXN: a sale in MXN on books kept in USD is refused too', async () => {
    const { xml, uuid } = sale('MXN');
    const d = await drafted(xml, uuid);
    const before = await written();
    await query(`UPDATE legal_entities SET functional_currency = 'USD' WHERE id = $1`, [f.entityId]);
    try {
      const refusal = (await d.approve().catch((e: unknown) => e)) as Error;
      expect(refusal).toMatchObject({ messageKey: { key: KEY, params: { currency: 'MXN', functional: 'USD' } } });
      expect(refusal.message).toMatch(/is a sale in MXN .*and the books are kept in USD\./);
    } finally {
      await query(`UPDATE legal_entities SET functional_currency = 'MXN' WHERE id = $1`, [f.entityId]);
    }
    expect(await written()).toEqual(before);
    expect((await stateOf(d.preId, d.draftId)).draft).toBe('pending_review');
  }, 120_000);

  it('`cfdi post` still refuses it on its own check, before the core; the same sale in pesos is approved as before', async () => {
    const { xml, uuid } = sale();
    await drafted(xml, uuid);
    // The hand door refuses a draft in review first: the draft is rejected so the currency is what is measured.
    await query(`UPDATE ai_drafts SET status = 'rejected' WHERE entity_id = $1 AND status = 'pending_review'`, [f.entityId]);
    const before = await written();
    await expect(
      new PreRegistrationService().postIssuedCfdiByHand({ entityId: f.entityId, cfdiUuid: uuid, userId: f.userId })
    ).rejects.toThrow(/it is in USD, and this path does not convert currencies/);
    expect(await written()).toEqual(before);

    const mxn = sale('MXN');
    await (await drafted(mxn.xml, mxn.uuid)).approve();
    expect(await postedSale(mxn.uuid)).toEqual({
      invoice: 'MXN 1',
      lines: ['DR 1120 1160.00', 'CR 2125 160.00', 'CR 4100 1000.00'],
    });
  }, 120_000);
});
