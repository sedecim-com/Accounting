import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { generate1099Nec } from '../../src/services/ap/form-1099-nec.js';
import { getVendorById, listVendors, setVendorTaxId } from '../../src/services/ap/vendor-service.js';
import { recordVendorW9 } from '../../src/services/ap/vendor-w9.js';
import { decrypt } from '../../src/utils/encryption.js';
import { ValidationError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-991 part 1 · #124 — a vendor keeps its Form W-9 and an individual's
// TIN, measured against Postgres (migration 354). Every TIN is synthetic: area
// 000 and the 999 prefix are obviously fake.
//
// Hand figures, 2026 (threshold USD 2,000 from migration 250; backup rate 24 %):
//   - contractor A, an individual with an SSN, paid 7,000.00 + 5,000.00 =
//     12,000.00. With no TIN on file (develop): draft, tin_missing,
//     12,000.00 x 0.24 = 2,880.00 of exposure. With her W-9: ready, no exposure.
//   - contractor B, a resident alien with an ITIN, paid 2,500.00: ready.
//   - contractor C, an LLC taxed as a partnership with an EIN, paid exactly
//     2,000.00 («$2,000 or more»): ready.
// ============================================================

const SSN = '000-11-4321';
const ITIN = '999-88-7777';
const EIN = '00-0000123';

let us: Fixture;
let mx: Fixture;
const ids: Record<string, string> = {};

async function vendor(fx: Fixture, n: string): Promise<void> {
  ids[n] = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, is_1099_vendor, currency_code, created_by)
     VALUES ($1, $2, $3, $4, true, 'USD', $5)`,
    [ids[n], fx.entityId, n, `Contractor ${n}`, fx.userId]
  );
}

async function pay(n: string, amount: string, date: string): Promise<void> {
  await query(
    `INSERT INTO vendor_payments (entity_id, payment_number, vendor_id, payment_amount, currency_code,
       payment_method, payment_date, status, created_by)
     VALUES ($1, $2, $3, $4, 'USD', 'ach', $5, 'completed', $6)`,
    [us.entityId, uuidv4().slice(0, 12), ids[n], amount, date, us.userId]
  );
}

const w9 = (tinType: string, tin: string, taxClassification = 'individual_sole_proprietor') => ({
  tinType, tin, receivedOn: '2026-01-15', taxClassification,
});

beforeAll(async () => {
  us = await crearInquilino('MNE-001-991 W-9', { pais: 'US' });
  mx = await crearEntidadHermana(us, 'MNE-001-991 Mexican sister');
  await vendor(us, 'A');
  await vendor(us, 'B');
  await vendor(us, 'C');
  await vendor(mx, 'MX');
  await pay('A', '7000.00', '2026-02-10');
  await pay('A', '5000.00', '2026-09-15');
  await pay('B', '2500.00', '2026-05-01');
  await pay('C', '2000.00', '2026-06-30');
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('MNE-001-991 · the W-9 and an individual TIN', () => {
  it('before the W-9: the contractor is draft, tin_missing, with 2,880.00 of backup exposure', async () => {
    const r = await generate1099Nec(us.tenantId, us.entityId, 2026);
    expect(r.generated.find((g) => g.vendorId === ids.A)).toMatchObject({
      totalPaid: '12000.0000', status: 'draft', tinStatus: 'missing',
      backupWithholding: { rate: '0.2400', amount: '2880.0000' },
    });
  });

  it('records the W-9 of an individual with an SSN: encrypted, four digits shown, tax_id left empty', async () => {
    const r = await recordVendorW9(ids.A, entityScope(us.tenantId, us.entityId), w9('ssn', '000114321'), { userId: us.userId });
    expect(r.vendor).toMatchObject({ tax_id: null, tax_id_type: 'ssn', tin_last4: '4321', w9_tax_classification: 'individual_sole_proprietor' });
    expect(r.vendor).not.toHaveProperty('tin_encrypted');

    const row = (await query<{ tin_encrypted: string; w9_received_on: string }>(
      `SELECT tin_encrypted, to_char(w9_received_on, 'YYYY-MM-DD') AS w9_received_on FROM vendors WHERE id = $1`, [ids.A]
    )).rows[0];
    expect(row.tin_encrypted).not.toContain(SSN);
    expect(decrypt(row.tin_encrypted)).toBe(SSN);
    expect(row.w9_received_on).toBe('2026-01-15');

    const audit = (await query<{ v: string }>(
      `SELECT new_values::text AS v FROM audit_log WHERE entity_id = $1 ORDER BY timestamp DESC LIMIT 1`, [ids.A]
    )).rows[0].v;
    expect(audit).toContain('4321');
    expect(audit).not.toContain(SSN);
    expect(audit).not.toContain('000114321');
  });

  it('records an ITIN and an EIN; the EIN keeps its home in tax_id', async () => {
    const scope = entityScope(us.tenantId, us.entityId);
    await recordVendorW9(ids.B, scope, w9('itin', ITIN), { userId: us.userId });
    const c = await recordVendorW9(ids.C, scope, { ...w9('ein', '000000123', 'llc_p'), exemptPayeeCode: null }, { userId: us.userId });
    expect(c.vendor).toMatchObject({ tax_id: EIN, tax_id_type: 'ein', tin_last4: null, w9_tax_classification: 'llc_p' });
  });

  it('after the W-9: the three contractors are ready, with no exposure and no full TIN in the filing', async () => {
    const r = await generate1099Nec(us.tenantId, us.entityId, 2026);
    const by = (n: string) => r.generated.find((g) => g.vendorId === ids[n]);
    expect(by('A')).toMatchObject({ totalPaid: '12000.0000', status: 'ready', tinStatus: 'valid', hasTin: true, backupWithholding: null });
    expect(by('B')).toMatchObject({ totalPaid: '2500.0000', status: 'ready', tinStatus: 'valid', backupWithholding: null });
    expect(by('C')).toMatchObject({ totalPaid: '2000.0000', status: 'ready', tinStatus: 'valid', backupWithholding: null });

    const rows = await query<{ vendor_id: string; status: string; data: string }>(
      `SELECT vendor_id, status, data::text AS data FROM tax_form_filings
        WHERE entity_id = $1 AND form_type = '1099_nec' AND tax_year = 2026`, [us.entityId]
    );
    const data = (n: string) => JSON.parse(rows.rows.find((x) => x.vendor_id === ids[n])!.data) as {
      recipient: { tin_last4: string; tin_type: string };
    };
    expect(data('A').recipient).toMatchObject({ tin_last4: '4321', tin_type: 'ssn' });
    expect(data('B').recipient).toMatchObject({ tin_last4: '7777', tin_type: 'itin' });
    expect(data('C').recipient).toMatchObject({ tin_last4: '0123', tin_type: 'ein' });
    for (const x of rows.rows) {
      expect(x.data).not.toContain(SSN);
      expect(x.data).not.toContain(ITIN);
    }
  });

  it('no reader hands out the encrypted number, and the vendor is not listed as missing its tax id', async () => {
    const scope = entityScope(us.tenantId, us.entityId);
    for (const includeBankSecrets of [false, true]) {
      const v = await getVendorById(ids.A, scope, { includeBankSecrets });
      expect(v).not.toHaveProperty('tin_encrypted');
      expect(v).toMatchObject({ tin_last4: '4321' });
      const page = await listVendors(us.entityId, { includeBankSecrets });
      expect(page.rows.every((row) => !('tin_encrypted' in row))).toBe(true);
    }
    const missing = await listVendors(us.entityId, { missingTaxId: true });
    expect(missing.rows.map((row) => row.id)).not.toContain(ids.A);
  });

  it('the database refuses an SSN written in clear, whoever writes it', async () => {
    await expect(query(`UPDATE vendors SET tax_id = $2, tax_id_type = 'ssn' WHERE id = $1`, [ids.C, SSN]))
      .rejects.toThrow(/vendors_individual_tin_encrypted/);
  });

  it('a Mexican entity cannot record a W-9, and its vendor row is unchanged', async () => {
    const before = (await query<{ t: string }>(`SELECT v::text AS t FROM vendors v WHERE id = $1`, [ids.MX])).rows[0].t;
    let err: ValidationError | undefined;
    try {
      await recordVendorW9(ids.MX, entityScope(mx.tenantId, mx.entityId), w9('ssn', SSN), { userId: mx.userId });
    } catch (e) {
      err = e as ValidationError;
    }
    expect(err?.messageKey?.key).toBe('error.VALIDATION_ERROR.vendor.w9_entity_not_us');
    const after = (await query<{ t: string }>(`SELECT v::text AS t FROM vendors v WHERE id = $1`, [ids.MX])).rows[0].t;
    expect(after).toBe(before);
  });

  it('a vendor of another entity is not found through this entity', async () => {
    await expect(recordVendorW9(ids.MX, entityScope(us.tenantId, us.entityId), w9('ssn', SSN), { userId: us.userId }))
      .rejects.toThrow(/not found/i);
  });

  it('correcting the tax id of an ITIN vendor to an EIN drops the encrypted number', async () => {
    await setVendorTaxId(ids.B, entityScope(us.tenantId, us.entityId), { taxId: '00-0000456', taxIdType: 'ein' },
      { userId: us.userId, reason: 'New W-9 with the EIN of the business' });
    const row = (await query<{ tin_encrypted: string | null; tin_last4: string | null; tax_id: string }>(
      `SELECT tin_encrypted, tin_last4, tax_id FROM vendors WHERE id = $1`, [ids.B]
    )).rows[0];
    expect(row).toEqual({ tin_encrypted: null, tin_last4: null, tax_id: '00-0000456' });
  });
});
