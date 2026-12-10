import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';

import { query, getClient, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import {
  PreRegistrationService, registrarFacturaDeBorradorAprobado, type ApprovedLine,
} from '../../src/services/xml-ingestion/pre-registration-service.js';
import { applyVendorPayment, recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';

// ============================================================
// MNE-001-1055 (#1075) · THE CAP OF WHAT A PAYMENT RELEASES FROM 1135 NETS THE
// EARLIER PAYMENTS, FOR EVERY BILL, NOT ONLY A SPLIT MEAL.
//
// The bill here is not a split meal: a received PPD CFDI of 10,000.00 +
// 1,600.00 approved through the draft door (`mnemosine review`) under
// `cfdi_tolerancia_cuadre` = 1.00, with the entry DR 6100 10,001.00 · DR 1135
// 1,599.00 · CR 2110 11,600.00: every figure within the tolerance, so it posts,
// and the header keeps the CFDI's 1,600.00 while 1135 holds 1,599.00.
//
// Measured on develop 0e9a95ca: each payment releases the pro rata of the
// header capped by what the bill parked, and that cap (`ivaStillParked`) does
// not net earlier payments, so the second half releases 800.00 again and the
// bill's 1135 ends at -1.00; the DIOT, which caps the cumulatives, credits
// 799.00 that month, and the IVA paper 800.00.
//
// Hand figures (written before the code). The cap is what the bill parked less
// the cumulative target of the payments before (the DIOT's rule, hechos.ts):
//   A · halves 5,800.00 + 5,800.00 (Sep, Oct)
//       800.00; then target 1,600.00 - 800.00 = 800.00, cap 1,599.00 - 800.00 = 799.00
//   B · one payment on account applied 5,800.00 + 5,800.00 (`payment apply`, Nov): 800.00, 799.00
//   C · 1,000.00 + 160.00 approved with 159.99 (default-size gap, 0.01), Jul,
//       400.00 + 400.00 + 360.00: 160 x 400 / 1,160 = 55.1724 -> 55.17;
//       110.3448 -> 110.34, less 55.17 = 55.17; 160.00 - 110.34 = 49.66,
//       cap 159.99 - 110.34 = 49.65
//   D · like A (Aug): 5,800.00 paid (800.00), then 5,000.00 applied closing
//       short (`--mode residual`): 1,600 x 10,800 / 11,600 = 1,489.6552 ->
//       1,489.66, less 800.00 = 689.66 released; the written-off VAT is
//       800 x 1,600 / 11,600 = 110.3448 -> 110.34 capped by what is left,
//       1,599.00 - 800.00 - 689.66 = 109.34
// Each bill's 1135 ends at 0.00; 1130 = 1,599.00 + 1,599.00 + 159.99 +
// 1,489.66 = 4,847.65. October's IVA paper credits 799.00, as the DIOT does.
// ============================================================

const svc = new PreRegistrationService();
const OWN_RFC = 'XAXX010101000';

let f: Fixture;

/** A received PPD CFDI of one concept at 16 %, issued by `rfc` on `date`. */
function cfdi(rfc: string, date: string, subtotal: string, vat: string): string {
  const total = (Number(subtotal) + Number(vat)).toFixed(2);
  const uuid = uuidv4().toUpperCase();
  const transfer = `<cfdi:Traslado Base="${subtotal}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${vat}"/>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Serie="N" Folio="${uuid.slice(0, 6)}" Fecha="${date}T10:00:00" FormaPago="99" MetodoPago="PPD" TipoDeComprobante="I" Moneda="MXN" SubTotal="${subtotal}" Total="${total}" LugarExpedicion="06600">
  <cfdi:Emisor Rfc="${rfc}" Nombre="Synthetic Services SA" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="${OWN_RFC}" Nombre="Demo Corp MX" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos><cfdi:Concepto ClaveProdServ="80101500" ClaveUnidad="E48" Descripcion="Consulting services" Cantidad="1" ValorUnitario="${subtotal}" Importe="${subtotal}" ObjetoImp="02"><cfdi:Impuestos><cfdi:Traslados>${transfer}</cfdi:Traslados></cfdi:Impuestos></cfdi:Concepto></cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="${vat}"><cfdi:Traslados>${transfer}</cfdi:Traslados></cfdi:Impuestos>
  <cfdi:Complemento>
    <tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="${date}T10:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001000000500000001" SelloSAT="s"/>
  </cfdi:Complemento>
</cfdi:Comprobante>`;
}

/** A vendor of its own per scenario, so each month's DIOT row is one bill's. */
async function vendor(rfc: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code,
       created_by, tipo_tercero, tipo_operacion, default_expense_account_id)
     VALUES ($1, $2, $3, 'Synthetic Services SA', $4, 'rfc', 'MXN', $5, '04', '85', $6)`,
    [id, f.entityId, `V-${rfc.slice(0, 3)}`, rfc, f.userId, f.cuentas['6100']]
  );
  return id;
}

/**
 * The act `mnemosine review` runs when a person approves the draft of a
 * received CFDI (approveDraft, draft-service.ts): the bill is born from the
 * XML, the approved entry posts with the bill as its source, and the bill is
 * linked to it, in one transaction.
 */
async function approve(xml: string, date: string, lines: ApprovedLine[]): Promise<string> {
  const up = await svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const accountIdByCode = new Map(Object.entries(f.cuentas));
    const bill = await registrarFacturaDeBorradorAprobado(client, {
      tenantId: f.tenantId, entityId: f.entityId, preRegistrationId: String(up.preRegistration.id),
      approvedLines: lines, approvedDescription: 'Approved draft', accountIdByCode, userId: f.userId,
    });
    const entry = await createJournalEntry(
      f.entityId, new Date(`${date}T00:00:00`), JournalEntryType.STANDARD, 'Approved draft',
      lines.map((l) => ({
        account_id: accountIdByCode.get(l.account_code)!,
        debit_amount: l.debit !== undefined ? Number(l.debit).toFixed(2) : null,
        credit_amount: l.credit !== undefined ? Number(l.credit).toFixed(2) : null,
        description: 'Approved draft',
      })),
      f.userId,
      { sourceType: 'bill', sourceId: bill.billId, autoPost: true, client }
    );
    await bill.close(entry.id);
    await client.query('COMMIT');
    return bill.billId;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/** 10,000.00 + 1,600.00 approved with 1,599.00 in 1135, the gap moved to the expense. */
const SHORT_BY_ONE: ApprovedLine[] = [
  { account_code: '6100', debit: 10001 },
  { account_code: '1135', debit: 1599 },
  { account_code: '2110', credit: 11600 },
];

async function pay(vendorId: string, billId: string | null, amount: string, date: string): Promise<string> {
  const r = await recordVendorPayment(
    { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: date, paymentMethod: 'spei',
      ...(billId ? { applications: [{ documentId: billId, amountApplied: amount }] } : { applications: [], onAccount: true }) },
    f.userId
  );
  return r.paymentId;
}

/** What each application of the bill stored as released, in the order written. */
const releases = async (billId: string): Promise<string[]> =>
  (await query<{ v: string }>(
    `SELECT iva_reclass_amount::numeric(19,2)::text AS v FROM payment_applications
      WHERE bill_id = $1 AND unapplied_at IS NULL ORDER BY created_at, id`,
    [billId]
  )).rows.map((r) => r.v);

/** Net debit of one account over the bill's entry and the entries of its payments. */
const moved = async (code: string, billId: string): Promise<string> =>
  (await query<{ v: string }>(
    `SELECT COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)), 0)::numeric(19,2)::text AS v
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id
       JOIN accounts a ON a.id = jel.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code = $2
        AND je.source_id IN (SELECT $3::uuid UNION SELECT payment_id FROM payment_applications WHERE bill_id = $3)`,
    [f.entityId, code, billId]
  )).rows[0].v;

const bills: Record<'A' | 'B' | 'C' | 'D', string> = { A: '', B: '', C: '', D: '' };
let writtenOff = '';
type Diot = Awaited<ReturnType<typeof construirDiot>>;
type Paper = Awaited<ReturnType<typeof buildIvaWorkpaper>>;
let diotOct: Diot;
let paperOct: Paper;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1055 release cap nets payments');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'cfdi_tolerancia_cuadre', '1.00', f.userId, 'test');

  const a = await vendor('NTA010101AA1');
  bills.A = await approve(cfdi('NTA010101AA1', '2026-09-05', '10000.00', '1600.00'), '2026-09-05', SHORT_BY_ONE);
  await pay(a, bills.A, '5800.00', '2026-09-20');
  await pay(a, bills.A, '5800.00', '2026-10-20');

  const b = await vendor('NTB010101AA1');
  bills.B = await approve(cfdi('NTB010101AA1', '2026-11-03', '10000.00', '1600.00'), '2026-11-03', SHORT_BY_ONE);
  const onAccount = await pay(b, null, '11600.00', '2026-11-04');
  await applyVendorPayment(f.entityId, onAccount, [{ documentId: bills.B, amountApplied: '5800.00' }], f.userId, { date: '2026-11-05' });
  await applyVendorPayment(f.entityId, onAccount, [{ documentId: bills.B, amountApplied: '5800.00' }], f.userId, { date: '2026-11-20' });

  const c = await vendor('NTC010101AA1');
  bills.C = await approve(cfdi('NTC010101AA1', '2026-07-01', '1000.00', '160.00'), '2026-07-01', [
    { account_code: '6100', debit: 1000.01 },
    { account_code: '1135', debit: 159.99 },
    { account_code: '2110', credit: 1160 },
  ]);
  await pay(c, bills.C, '400.00', '2026-07-02');
  await pay(c, bills.C, '400.00', '2026-07-03');
  await pay(c, bills.C, '360.00', '2026-07-04');

  const d = await vendor('NTD010101AA1');
  bills.D = await approve(cfdi('NTD010101AA1', '2026-08-05', '10000.00', '1600.00'), '2026-08-05', SHORT_BY_ONE);
  await pay(d, bills.D, '5800.00', '2026-08-06');
  const rest = await pay(d, null, '5000.00', '2026-08-07');
  writtenOff = (await applyVendorPayment(
    f.entityId, rest, [{ documentId: bills.D, amountApplied: '5000.00' }], f.userId,
    { date: '2026-08-08', modo: 'residual', shortPayReason: 'Balance waived by the vendor' }
  )).ivaNoAcreditable;

  diotOct = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 10 });
  paperOct = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 10 });
}, 300_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a bill that parked less than its header releases, in all, what it parked', () => {
  it('A · two payments of half: 800.00, then 799.00, and the bill\'s 1135 ends at 0.00', async () => {
    expect(await releases(bills.A)).toEqual(['800.00', '799.00']);
    expect(await moved('1135', bills.A)).toBe('0.00');
    expect(await moved('1130', bills.A)).toBe('1599.00');
  });

  it('B · cash on account applied in two events (`payment apply`): 800.00, then 799.00', async () => {
    expect(await releases(bills.B)).toEqual(['800.00', '799.00']);
    expect(await moved('1135', bills.B)).toBe('0.00');
  });

  it('C · a gap of one cent, paid in three: 55.17, 55.17 and 49.65', async () => {
    expect(await releases(bills.C)).toEqual(['55.17', '55.17', '49.65']);
    expect(await moved('1135', bills.C)).toBe('0.00');
  });

  it('D · a short payment after a half: 689.66 released and 109.34 written off, what is left', async () => {
    expect(await releases(bills.D)).toEqual(['800.00', '689.66']);
    expect(writtenOff).toBe('109.34');
    expect(await moved('1135', bills.D)).toBe('0.00');
  });

  it('the entity: 1130 holds 4,847.65 and 1135 nothing', async () => {
    const { rows } = await query<{ code: string; balance: string }>(
      `SELECT a.code, SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::numeric(19,2)::text AS balance
         FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
        WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code IN ('1130', '1135')
        GROUP BY a.code ORDER BY a.code`,
      [f.entityId]
    );
    expect(rows).toEqual([{ code: '1130', balance: '4847.65' }, { code: '1135', balance: '0.00' }]);
  });
});

describe('the IVA paper and the DIOT credit the same figure', () => {
  it('October: the DIOT credits 799.00 for A, and the paper 799.00, tied to 1130', () => {
    const doc = diotOct.renglones.flatMap((r) => r.documentos).find((d) => d.billId === bills.A)!;
    expect(doc.ivaPagado).toBe('799.0000');
    expect(paperOct.figures.creditable.tasa16.iva).toBe('799.0000');
    expect(paperOct.ledger.iva_acreditable).toBe('799.0000');
    expect(paperOct.findings.map((h) => h.codigo)).not.toContain('IVA-WP-CREDITABLE-VS-LEDGER');
  });
});
