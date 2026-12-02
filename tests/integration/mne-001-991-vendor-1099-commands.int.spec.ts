import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { recordVendorW9 } from '../../src/services/ap/vendor-w9.js';
import {
  generate1099NecForUsPayer,
  list1099NecFilings,
  mark1099NecFiled,
} from '../../src/services/ap/form-1099-nec-filings.js';
import type { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-991 part 2 · #124 — the doors of the 1099-NEC, measured against
// Postgres: generate for a US payer, list what was generated, mark filed.
// Every TIN is synthetic (area 000, EIN prefix 00).
//
// Hand figures, tax year 2026 (threshold USD 2,000.00, migration 250, read in
// the Instructions for Forms 1099-MISC and 1099-NEC, Rev. 12-2026: «Enter
// nonemployee compensation (NEC) of $2,000 or more»; backup rate 24 %):
//   Contractor D, four bills paid by ACH:
//     2026-01-20    450.00  ->   450.00
//     2026-03-05    625.50  -> 1,075.50
//     2026-06-12    880.25  -> 1,955.75   still 44.25 under the threshold
//     2026-09-30    312.40  -> 2,268.15   crosses it: box 1a 2,268.15
//   left out: 500.00 by credit card on 2026-04-01 (Form 1099-K) and 300.00
//   paid on 2027-01-05 (next year). With no TIN: draft,
//   2,268.15 x 0.24 = 544.356 -> 544.36 of backup exposure.
//   Contractor E: 1,200.00 + 799.99 = 1,999.99, 0.01 under: no form.
//   Contractor F, an LLC with an EIN on its W-9, 2,500.00: ready.
//   Contractor G, no TIN, 3,000.00: draft, 3,000.00 x 0.24 = 720.00.
//   After D is filed, a late 2026-12-15 payment of 100.00: the filed form is
//   locked, stored 2,268.15 against 2,368.15 recomputed.
// ============================================================

const SSN = '000-22-5555';
const AFTER_YEAR_END = new Date('2027-01-20T12:00:00Z');

let us: Fixture;
let mx: Fixture;
const ids: Record<string, string> = {};
const scope = () => entityScope(us.tenantId, us.entityId);

async function vendor(fx: Fixture, n: string): Promise<void> {
  ids[n] = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, is_1099_vendor, currency_code, created_by)
     VALUES ($1, $2, $3, $4, true, 'USD', $5)`,
    [ids[n], fx.entityId, `VND-991-${n}`, `Contractor ${n}`, fx.userId]
  );
}

async function pay(n: string, amount: string, date: string, method = 'ach'): Promise<void> {
  await query(
    `INSERT INTO vendor_payments (entity_id, payment_number, vendor_id, payment_amount, currency_code,
       payment_method, payment_date, status, created_by)
     VALUES ($1, $2, $3, $4, 'USD', $5, $6, 'completed', $7)`,
    [us.entityId, uuidv4().slice(0, 12), ids[n], amount, method, date, us.userId]
  );
}

async function refusal(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    return e as AppError;
  }
  throw new Error('expected a refusal');
}

const filingRow = async (n: string) =>
  (await query<{ t: string }>(
    `SELECT f::text AS t FROM tax_form_filings f WHERE vendor_id = $1 AND form_type = '1099_nec' AND tax_year = 2026`,
    [ids[n]]
  )).rows[0]?.t;

beforeAll(async () => {
  us = await crearInquilino('MNE-001-991 1099 commands', { pais: 'US' });
  mx = await crearEntidadHermana(us, 'MNE-001-991 1099 Mexican sister');
  for (const n of ['D', 'E', 'F', 'G']) await vendor(us, n);
  await vendor(mx, 'MX');
  await pay('D', '450.00', '2026-01-20');
  await pay('D', '625.50', '2026-03-05');
  await pay('D', '880.25', '2026-06-12');
  await pay('D', '312.40', '2026-09-30');
  await pay('D', '500.00', '2026-04-01', 'credit_card');
  await pay('D', '300.00', '2027-01-05');
  await pay('E', '1200.00', '2026-02-01');
  await pay('E', '799.99', '2026-07-01');
  await pay('F', '2500.00', '2026-05-15');
  await pay('G', '3000.00', '2026-08-20');
  await recordVendorW9(ids.F, scope(), {
    tinType: 'ein', tin: '00-0000789', receivedOn: '2026-01-10', taxClassification: 'llc_p',
  }, { userId: us.userId });
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('MNE-001-991 part 2 · generate, list and mark filed', () => {
  it('generates the year: D crosses the threshold on its fourth bill, E stays 0.01 under', async () => {
    const r = await generate1099NecForUsPayer(scope(), 2026);
    expect(r.threshold).toBe('2000.0000');
    const by = (n: string) => r.generated.find((g) => g.vendorId === ids[n]);
    expect(by('D')).toMatchObject({
      totalPaid: '2268.1500', status: 'draft', tinStatus: 'missing',
      backupWithholding: { rate: '0.2400', amount: '544.3600' },
    });
    expect(by('E')).toBeUndefined();
    expect(by('F')).toMatchObject({ totalPaid: '2500.0000', status: 'ready', tinStatus: 'valid' });
    expect(by('G')).toMatchObject({ totalPaid: '3000.0000', status: 'draft', backupWithholding: { amount: '720.0000' } });
  });

  it('lists the forms of the year by vendor number, box 1a at the cent, never a full TIN', async () => {
    const rows = await list1099NecFilings(scope(), 2026);
    expect(rows.map((r) => r.vendorNumber)).toEqual(['VND-991-D', 'VND-991-F', 'VND-991-G']);
    expect(rows[0]).toMatchObject({
      vendorId: ids.D, status: 'draft', box1a: '2268.15', tinStatus: 'missing', tinLast4: null,
      backupWithholding: '544.36', filedOn: null, receiptId: null,
    });
    expect(rows[1]).toMatchObject({ status: 'ready', box1a: '2500.00', tinType: 'ein', tinLast4: '0789', backupWithholding: null });
    expect(await list1099NecFilings(scope(), 2025)).toEqual([]);
  });

  it('refuses to mark filed a draft, a date inside the tax year, and a date after today; the row is unchanged', async () => {
    const before = await filingRow('D');
    const draft = await refusal(mark1099NecFiled(scope(), 2026, ids.D, { filedOn: '2027-01-20' }, { userId: us.userId }, AFTER_YEAR_END));
    expect(draft.messageKey?.key).toBe('error.VALIDATION_ERROR.vendor.form_1099_not_ready');
    const early = await refusal(mark1099NecFiled(scope(), 2026, ids.F, { filedOn: '2026-12-31' }, { userId: us.userId }, AFTER_YEAR_END));
    expect(early.messageKey?.key).toBe('error.VALIDATION_ERROR.vendor.form_1099_filed_on');
    const future = await refusal(mark1099NecFiled(scope(), 2026, ids.F, { filedOn: '2027-01-21' }, { userId: us.userId }, AFTER_YEAR_END));
    expect(future.messageKey?.key).toBe('error.VALIDATION_ERROR.vendor.form_1099_filed_on');
    const none = await refusal(mark1099NecFiled(scope(), 2026, ids.E, { filedOn: '2027-01-20' }, { userId: us.userId }, AFTER_YEAR_END));
    expect(none.statusCode).toBe(404);
    expect(await filingRow('D')).toBe(before);
  });

  it('with her W-9 D is ready, and --all-ready marks D and F filed with the receipt, leaving G as a draft', async () => {
    await recordVendorW9(ids.D, scope(), {
      tinType: 'ssn', tin: SSN, receivedOn: '2026-11-02', taxClassification: 'individual_sole_proprietor',
    }, { userId: us.userId });
    await generate1099NecForUsPayer(scope(), 2026);

    const r = await mark1099NecFiled(scope(), 2026, null, { filedOn: '2027-01-20', receiptId: '1099-SYN-0001' },
      { userId: us.userId, reason: 'Filed through IRIS' }, AFTER_YEAR_END);
    expect(r.marked.map((m) => m.vendorNumber)).toEqual(['VND-991-D', 'VND-991-F']);
    expect(r.leftDraft).toBe(1);

    const rows = await list1099NecFilings(scope(), 2026);
    expect(rows[0]).toMatchObject({ status: 'filed', tinType: 'ssn', tinLast4: '5555', filedOn: '2027-01-20', receiptId: '1099-SYN-0001' });
    expect(rows[2]).toMatchObject({ vendorNumber: 'VND-991-G', status: 'draft' });
    expect(JSON.stringify(rows)).not.toContain(SSN);

    const audit = (await query<{ v: string; reason: string }>(
      `SELECT new_values::text AS v, reason FROM audit_log WHERE entity_id = $1 AND entity_type = 'tax_form_filings'`,
      [rows[0].id]
    )).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].v).toContain('"status": "filed"');
    expect(audit[0].reason).toBe('Filed through IRIS');
    expect(audit[0].v).not.toContain(SSN);
  });

  it('refuses to mark twice, and with nothing ready --all-ready says so', async () => {
    const again = await refusal(mark1099NecFiled(scope(), 2026, ids.D, { filedOn: '2027-01-20' }, { userId: us.userId }, AFTER_YEAR_END));
    expect(again.messageKey?.key).toBe('error.VALIDATION_ERROR.vendor.form_1099_already_filed');
    const nothing = await refusal(mark1099NecFiled(scope(), 2026, null, { filedOn: '2027-01-20' }, { userId: us.userId }, AFTER_YEAR_END));
    expect(nothing.messageKey?.key).toBe('error.VALIDATION_ERROR.vendor.form_1099_nothing_ready');
  });

  it('a payment recorded after filing leaves the filed form as filed and shows the difference', async () => {
    const before = await filingRow('D');
    await pay('D', '100.00', '2026-12-15');
    const r = await generate1099NecForUsPayer(scope(), 2026);
    expect(r.locked.find((l) => l.vendorId === ids.D)).toEqual({
      vendorId: ids.D, status: 'filed', storedTotal: '2268.1500', currentTotal: '2368.1500', changed: true,
    });
    expect(await filingRow('D')).toBe(before);
  });

  it('refuses a year after the current one, and a Mexican entity in all three doors', async () => {
    const later = await refusal(generate1099NecForUsPayer(scope(), 2027, new Date('2026-12-02T12:00:00Z')));
    expect(later.messageKey?.key).toBe('error.VALIDATION_ERROR.vendor.form_1099_year');
    const mxScope = entityScope(mx.tenantId, mx.entityId);
    for (const door of [
      () => generate1099NecForUsPayer(mxScope, 2026),
      () => list1099NecFilings(mxScope, 2026),
      () => mark1099NecFiled(mxScope, 2026, ids.MX, { filedOn: '2027-01-20' }, { userId: mx.userId }, AFTER_YEAR_END),
    ]) {
      expect((await refusal(door())).messageKey?.key).toBe('error.VALIDATION_ERROR.vendor.form_1099_entity_not_us');
    }
    const n = (await query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM tax_form_filings WHERE entity_id = $1`, [mx.entityId])).rows[0].n;
    expect(n).toBe('0');
  });

  it('another tenant cannot reach the entity: 404, nothing listed or written', async () => {
    const other = await crearInquilino('MNE-001-991 1099 other tenant', { pais: 'US' });
    const foreign = entityScope(other.tenantId, us.entityId);
    expect((await refusal(list1099NecFilings(foreign, 2026))).statusCode).toBe(404);
    expect((await refusal(mark1099NecFiled(foreign, 2026, null, { filedOn: '2027-01-20' }, { userId: other.userId }, AFTER_YEAR_END))).statusCode).toBe(404);
  });
});
