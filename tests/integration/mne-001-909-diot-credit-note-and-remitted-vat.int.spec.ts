import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedBill } from './helpers/seeded-bill.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { recordFiledReturn } from '../../src/services/fiscal/filed-returns.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { construirDiot, SERIALIZADOR_SAT } from '../../src/services/sat/diot/index.js';

// ============================================================
// MNE-001-909 AND MNE-001-791 · ONE SUPPLIER WITH VAT REMITTED THE MONTH
// BEFORE AND A CREDIT NOTE IN THIS ONE. Synthetic; every figure by hand.
//
// January: fees of 10,000.00 + 1,600.00 less 1,000.00 of ISR and 1,066.67 of
// VAT withheld, paid and remitted. February: a bill of 1,000.00 + 160.00 from
// the same supplier and a note for the whole of it. The acts of February are
// 1,000.00 (field 12) and the note goes in field 13, so the 1,066.67 has acts
// to stand beside: field 22 = 160.00 − 160.00 + 1,066.67. Read after the
// notes the acts would be zero and the 1,066.67 in no field.
// ============================================================

const NOTE = fs.readFileSync(path.join(__dirname, '..', 'golden', 'cfdi', 'nota-credito-ppd.xml'), 'utf8');
const RFC = 'SIN060101AB1';
let f: Fixture;
const vendorId = uuidv4();

beforeAll(async () => {
  f = await crearInquilino('MNE-001-909 with a credit note');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id, tipo_tercero, tipo_operacion)
     VALUES ($1, $2, 'V-909', 'Synthetic Fees Vendor', $3, 'rfc', 'MXN', $4, $5, '04', '03')`,
    [vendorId, f.entityId, RFC, f.userId, f.cuentas['6100']]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the DIOT of a month with both', () => {
  it('declares the remitted VAT beside the acts before the note, as the return credits it', async () => {
    const fees = await seedBill(f, {
      vendorId, method: 'PPD', vatCode: '1135', date: '2026-01-08', subtotal: '10000.00', vat: '1600.00', withheld: { isr: '1000.00', vat: '1066.67' },
    });
    await recordVendorPayment({
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '9533.33', paymentDate: '2026-01-20', paymentMethod: 'spei',
      applications: [{ documentId: fees.id, amountApplied: '9533.33' }],
    }, f.userId);
    await recordFiledReturn(entityScope(f.tenantId, f.entityId), {
      obligation: 'withholdings', period: '2026-01', filedOn: '2026-02-17', acknowledgementNumber: 'OP-SYN-01',
      amountPayable: '2067.00', withheldVatPayable: '1067.00', amountPaid: '2067.00', paidOn: '2026-02-17',
    });
    const bill = await seedBill(f, { vendorId, method: 'PUE', vatCode: '1130', date: '2026-02-05' });
    const svc = new PreRegistrationService();
    const up = await svc.processXMLUpload(f.entityId, NOTE
      .replace('55E5E5E5-0005-4E05-8E05-E5E5E5E5E005', uuidv4().toUpperCase()).replace('22B2B2B2-0002-4B02-8B02-B2B2B2B2B002', bill.uuid)
      .replace('CON850101AB3', RFC).replaceAll('2026-08-20', '2026-02-10')
      .replaceAll('2320.00', '1160.00').replaceAll('2000.00', '1000.00').replaceAll('320.00', '160.00'), 'manual_upload', f.userId);
    await svc.processToAccounting(up.preRegistration, f.userId);

    const d = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 2 });
    expect(d.hallazgos.map((h) => h.codigo).filter((c) => c.startsWith('DIOT-WITHHELD') || c.startsWith('DIOT-RETURNS'))).toEqual(['DIOT-WITHHELD-VAT-CREDITED']);
    const [record] = SERIALIZADOR_SAT.serializar(d).split('\r\n').map((l) => l.split('|'));
    expect([record[11], record[12], record[21]]).toEqual(['1000', '1000', '1067']);
    expect(d.totales.ivaAcreditablePagado).toBe('1066.6700');
    expect((await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 2 })).figures.creditable.tasa16.iva).toBe('1066.6700');
  }, 240_000);
});
