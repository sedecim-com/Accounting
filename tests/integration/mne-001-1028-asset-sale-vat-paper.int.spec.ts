import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { restoreDisposedAsset } from '../../src/services/assets/asset-restore.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import { buildIvaWorkpaper, type IvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';

/**
 * MNE-001-1028 (#1069), part 2 · THE IVA WORKPAPER COUNTS THE VAT OF AN ASSET SOLD WITH ITS CFDI.
 *
 * Part 1 credits the VAT of the sale to 2120 in the disposal's own entry, and
 * closes the CFDI as that sale: no invoice is born. The paper built its
 * charged side from invoices and collections only, so the VAT sat in 2120 and
 * not in the boxes, and the tie-out named the gap only as an «aviso».
 *
 * A PUE sale is paid when it is made (LIVA arts. 1o.-B, 11): its VAT counts in
 * the month its entry credits 2120. The sale of a fixed asset is left out of
 * the proportion of art. 5o. fr. V (art. 5o.-C fr. II).
 *
 * THE FIGURES, BY HAND. A van of 300,000.00 at 10 months = 30,000.00 a month;
 * January to August posted = 240,000.00; book value 60,000.00. Sold on
 * 2026-09-15 with a CFDI PUE: 180,000.00 + 16 % = 28,800.00 → 208,800.00.
 *
 *   DR 1111 208,800.00 · DR 1290 240,000.00
 *   CR 1230 300,000.00 · CR 2120 28,800.00 · CR 4330 120,000.00   (448,800.00 each side)
 *
 * September also sells a service at 16 % (80,000.00 + 12,800.00), an exempt
 * one (20,000.00), and pays a purchase of 10,000.00 + 1,600.00.
 *
 *   charged 16 %:  80,000.00 + 180,000.00 = 260,000.00, VAT 12,800.00 + 28,800.00 = 41,600.00
 *   exempt:        20,000.00
 *   2120 in September: credit 41,600.00, so the tie-out is exact.
 *   proportion (art. 5o.-C fr. II, the van out): 80,000.00 / 100,000.00 = 0.800000
 *     → creditable 1,600.00 × 0.8 = 1,280.00
 *     (with the van in it would read 260,000 / 280,000 = 0.928571 → 1,485.71).
 *
 * Restored on 2026-10-10: the mirror debits 2120 28,800.00 in October, so
 * October counts −180,000.00 / −28,800.00 at 16 %, and September keeps what it counted.
 * That is asset_sale_restore_iva = restore_month (decision review #1507); the
 * default, keep_caused, and the other answer have their own spec,
 * decision-review-1507-asset-restore-iva.int.spec.ts.
 */

const SOLD = 'Sold to a synthetic buyer';
const OWN_RFC = 'XAXX010101000';
const BUYER_RFC = 'SIN060101AB1';
const svc = new PreRegistrationService();
let f: Fixture;
let van: { id: string; asset_number: string };
let sale: string;
let saleEntry: string;
let customerId: string;
let vendorId: string;

/** The CFDI the entity issues for the van: 180,000.00 + 28,800.00 of VAT, PUE. */
function cfdiOfSale(uuid: string): string {
  const vat = '<cfdi:Traslados><cfdi:Traslado Base="180000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="28800.00"/></cfdi:Traslados>';
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" ' +
    `Serie="AF" Folio="${uuid.slice(0, 8)}" Fecha="2026-09-15T10:00:00" FormaPago="03" MetodoPago="PUE" ` +
    'TipoDeComprobante="I" Moneda="MXN" SubTotal="180000.00" Total="208800.00" LugarExpedicion="06600">' +
    `<cfdi:Emisor Rfc="${OWN_RFC}" Nombre="Synthetic seller SA" RegimenFiscal="601"/>` +
    `<cfdi:Receptor Rfc="${BUYER_RFC}" Nombre="Synthetic buyer SA" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>` +
    '<cfdi:Conceptos><cfdi:Concepto ClaveProdServ="25101500" ClaveUnidad="H87" Unidad="Pieza" Descripcion="Camioneta usada sintetica" ' +
    `Cantidad="1" ValorUnitario="180000.00" Importe="180000.00" ObjetoImp="02"><cfdi:Impuestos>${vat}</cfdi:Impuestos></cfdi:Concepto></cfdi:Conceptos>` +
    `<cfdi:Impuestos TotalImpuestosTrasladados="28800.00">${vat}</cfdi:Impuestos>` +
    `<cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="2026-09-15T10:05:00" ` +
    'RfcProvCertif="SAT970701NN3" SelloCFD="selloCFD" NoCertificadoSAT="30001000000500000001" SelloSAT="selloSAT"/></cfdi:Complemento>' +
    '</cfdi:Comprobante>';
}

/** A PUE service invoice of September: at 16 %, or exempt. */
async function serviceSale(price: string, rate: string | null): Promise<void> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: '2026-09-20', due_date: '2026-09-20', currency_code: 'MXN', cfdi_metodo_pago: 'PUE',
    lines: [{
      revenue_account_id: f.cuentas['4100'], description: 'Synthetic service', quantity: '1', unit_price: price,
      tax_rate: rate, tax_code: rate === null ? 'exento' : null,
    }],
    created_by: f.userId,
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
}

/** A purchase of 10,000.00 + 1,600.00, paid whole on 2026-09-22. */
async function paidPurchase(): Promise<void> {
  const id = uuidv4();
  await query(
    `INSERT INTO bills (cfdi_uuid, id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount,
       total_amount, amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, terms)
     VALUES (upper(gen_random_uuid()::text), $1,$2,$3,$4,$3,'10000.00','1600.00','11600.00','11600.00',0,'MXN','2026-09-22','2026-09-22','draft',$5,'PUE')`,
    [id, f.entityId, `BILL-${id.slice(0, 8)}`, vendorId, f.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price,
       line_amount, tax_amount, total_amount, tax_rate, tipo_factor)
     VALUES ($1,$2,1,$3,'Synthetic supply',1,'10000.00','10000.00','1600.00','11600.00','16.00','tasa')`,
    [uuidv4(), id, f.cuentas['6100']]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  await recordVendorPayment(
    {
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '11600.00', paymentDate: '2026-09-22',
      paymentMethod: 'spei', applications: [{ documentId: id, amountApplied: '11600.00' }],
    },
    f.userId
  );
}

const paper = (month: number): Promise<IvaWorkpaper> => buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month });
const codes = (p: IvaWorkpaper): string[] => p.findings.map((h) => h.codigo);
const vanLine = (p: IvaWorkpaper) => p.contributions.charged.find((c) => c.documentId === van.id);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1028 part 2 IVA paper');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-1028B', 'Synthetic customer SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1028B', 'Synthetic vendor SA', 'PSI010101AA1', 'rfc', 'MXN', $3)`,
    [vendorId, f.entityId, f.userId]
  );
  const transport = await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Transporte'`, [f.entityId]
  );
  van = await crearActivo(
    f.entityId,
    {
      asset_name: 'Synthetic van sold with its CFDI', category_id: transport.rows[0].id, acquisition_date: '2026-01-08',
      acquisition_cost: '300000.00', useful_life_months: 10, contabilizacion: 'ya_contabilizado',
    },
    f.userId
  );
  for (const m of [1, 2, 3, 4, 5, 6, 7, 8]) await runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);
  sale = uuidv4().toUpperCase();
  await svc.processXMLUpload(f.entityId, cfdiOfSale(sale), 'manual_upload', f.userId);

  const d = await disposeAsset(f.entityId, van.asset_number, '2026-09-15', SOLD, f.userId, { cfdi: sale, proceedsAccount: '1111' });
  expect(d).toMatchObject({ accumulated: '240000.00', proceeds: '180000.00', vat: '28800.00', gain_loss: '120000.00' });
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  await approveDraft(
    { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1028b', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: OWN_RFC },
    d.draft_id, { userId: f.userId, email }
  );
  saleEntry = (await query<{ id: string }>(
    'SELECT journal_entry_id AS id FROM ai_drafts WHERE id = $1 AND entity_id = $2', [d.draft_id, f.entityId]
  )).rows[0].id;
  await serviceSale('80000.00', '16');
  await serviceSale('20000.00', null);
  await paidPurchase();
}, 300_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the IVA workpaper counts the VAT of an asset sold with its CFDI', () => {
  it('September: 28,800.00 at 16 % is in the charged box, and the tie-out against 2120 is exact', async () => {
    const p = await paper(9);
    expect(p.ledger.iva_trasladado).toBe('-41600.0000');
    expect(p.figures.charged.tasa16).toEqual({ base: '260000.0000', iva: '41600.0000' });
    expect(p.figures.charged.exento.base).toBe('20000.0000');
    expect(codes(p)).not.toContain('IVA-WP-CHARGED-VS-LEDGER');
    expect(vanLine(p)).toMatchObject({
      documentKind: 'asset_sale', documentNumber: `${van.asset_number} (CFDI ${sale})`, entryIds: [saleEntry],
      breakdown: { tasa16: { base: '180000.0000', iva: '28800.0000' } }, notSubject: '0.0000',
    });
  }, 120_000);

  it('September: the sale of the van is left out of the proportion (LIVA art. 5o.-C fr. II)', async () => {
    const p = await paper(9);
    expect(p.figures.proration).toMatchObject({
      method: 'monthly', taxedActs: '80000.0000', totalActs: '100000.0000', factor: '0.800000', paid: '1600.0000', creditable: '1280.0000',
    });
  }, 120_000);

  it('restored in October: October takes the 28,800.00 out, exact against 2120, and September keeps it', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'asset_sale_restore_iva', 'restore_month', 'it@example.test');
    const r = await restoreDisposedAsset(f.entityId, van.asset_number, 'The buyer backed out', f.userId, { date: '2026-10-10' });
    expect(r).toMatchObject({ status: 'active', cfdi: sale });
    const mirror = (await query<{ id: string }>(
      'SELECT reversed_by_entry_id AS id FROM journal_entries WHERE id = $1 AND entity_id = $2', [saleEntry, f.entityId]
    )).rows[0].id;

    const october = await paper(10);
    expect(october.ledger.iva_trasladado).toBe('28800.0000');
    expect(october.figures.charged.tasa16).toEqual({ base: '-180000.0000', iva: '-28800.0000' });
    expect(codes(october)).not.toContain('IVA-WP-CHARGED-VS-LEDGER');
    expect(vanLine(october)).toMatchObject({ documentKind: 'asset_sale', entryIds: [mirror] });

    const september = await paper(9);
    expect(september.figures.charged.tasa16).toEqual({ base: '260000.0000', iva: '41600.0000' });
    expect(codes(september)).not.toContain('IVA-WP-CHARGED-VS-LEDGER');
  }, 120_000);
});
