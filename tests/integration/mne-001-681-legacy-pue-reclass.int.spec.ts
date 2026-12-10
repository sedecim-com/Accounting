import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope, type EntityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedBill } from './helpers/seeded-bill.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import {
  censusUnpaidLegacyPue, reclasificarIvaPpd, type HallazgoIvaPpd,
} from '../../src/services/accounting/iva-ppd-reclass.js';
import { applyVendorPayment, recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { recordFiledReturn } from '../../src/services/fiscal/filed-returns.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import type { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-681 (#854) · A LEGACY RECEIVED PUE, UNPAID IN A MONTH WITH NO FILED
// RETURN, HAS ITS EARLY VAT MOVED FROM 1130 TO 1135
//
// Every bill is a received CFDI of 1,160.00 (1,000.00 + 160.00) dated
// 2026-03-12. `seedBill` writes it as the doors did before MNE-001-492: its
// entry debits the VAT to 1130 against vendors.
//
//   unpaid   · legacy PUE, unpaid; paid in full on 2026-04-08 after the reclass
//   partial  · legacy PUE, 580.00 paid on 2026-03-20; 580.00 on 2026-04-08 after
//   applied  · the same, its second 580.00 applied on 2026-04-08 from a payment on account
//   modern   · a PUE posted from its CFDI by today's door: VAT on 1135
//   filed    · legacy PUE of 2026-05-12, May's VAT return kept as filed
// ============================================================

const FIXTURE = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-limpieza-1001.xml'), 'utf8');
type Diot = Awaited<ReturnType<typeof construirDiot>>;

let f: Fixture;
let scope: EntityScope;
let vendorId: string;
const bills: Record<string, { id: string; entryId: string }> = {};
let dryRun: HallazgoIvaPpd[];

const pay = (billId: string, amount: string, date: string) => recordVendorPayment(
  {
    entityId: f.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: date, paymentMethod: 'spei',
    applications: [{ documentId: billId, amountApplied: amount }],
  },
  f.userId
);

/** What an entry moved in 1130 and 1135, as `code debit/credit`. */
async function vatLines(entryId: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 AND a.code IN ('1130', '1135') ORDER BY a.code`,
    [entryId]
  );
  return rows.map((r) => r.line);
}

/** The posted reclass entries of a bill's entry. */
async function reclassesOf(billEntryId: string): Promise<Array<{ id: string; entry_date: string }>> {
  const { rows } = await query<{ id: string; entry_date: string }>(
    `SELECT id::text, entry_date::text FROM journal_entries
      WHERE entity_id = $1 AND source_type = 'iva_reclass' AND source_id = $2 AND status = 'posted'`,
    [f.entityId, billEntryId]
  );
  return rows;
}

const entryCount = async (): Promise<string> =>
  (await query<{ n: string }>(`SELECT count(*)::text AS n FROM journal_entries WHERE entity_id = $1`, [f.entityId])).rows[0].n;

const diot = (month: number) => construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: month });
const declared = (d: Diot, billId: string) => {
  const doc = d.renglones.flatMap((r) => r.documentos).find((x) => x.billId === billId);
  return doc && { ...doc.desglose.tasa16 };
};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-681 legacy PUE reclass');
  scope = entityScope(f.tenantId, f.entityId);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-681', 'Servicios Integrales SA', 'SIN060101AB1', 'rfc', 'MXN', $3, $4)`,
    [vendorId, f.entityId, f.userId, f.cuentas['6100']]
  );
  const legacy = async (date: string) => {
    const b = await seedBill(f, { vendorId, method: 'PUE', vatCode: '1130', date });
    return { id: b.id, entryId: b.entryId };
  };
  bills.unpaid = await legacy('2026-03-12');
  bills.partial = await legacy('2026-03-12');
  await pay(bills.partial.id, '580.00', '2026-03-20');
  bills.applied = await legacy('2026-03-12');
  await pay(bills.applied.id, '580.00', '2026-03-20');

  // Today's door: the CFDI posted by `bill inbox run`'s service parks the VAT in 1135 (MNE-001-492).
  const svc = new PreRegistrationService();
  const uuid = uuidv4().toUpperCase();
  const xml = FIXTURE.replace('D5A8C9E1-4B2F-4A6D-9E3C-1F2A3B4C5D6E', uuid)
    .replace('Folio="1001"', `Folio="${uuid.slice(0, 8)}"`).replaceAll('2026-08-15', '2026-03-12');
  const up = await svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
  const modern = (await svc.processToAccounting(up.preRegistration, f.userId)).bill as { id: string };
  const { rows } = await query<{ entry: string }>(`SELECT journal_entry_id::text AS entry FROM bills WHERE id = $1`, [modern.id]);
  bills.modern = { id: modern.id, entryId: rows[0].entry };

  bills.filed = await legacy('2026-05-12');
  await recordFiledReturn(scope, {
    obligation: 'iva_monthly', period: '2026-05', filedOn: '2026-06-17', acknowledgementNumber: 'ACK-681-MAY', recordedBy: f.userId,
  });
}, 300_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the dry run lists each bill and its amount before anything is written', () => {
  it('lists the unpaid legacy PUE with 160.0000 and the partly paid one with its unpaid share, 80.0000', async () => {
    const before = await entryCount();
    dryRun = await censusUnpaidLegacyPue(scope, '2026-03');
    const byEntry = new Map(dryRun.map((h) => [h.entry_id, h]));
    expect([...byEntry.keys()].sort()).toEqual([bills.unpaid.entryId, bills.partial.entryId, bills.applied.entryId].sort());
    expect(byEntry.get(bills.unpaid.entryId)).toMatchObject({ metodo_pago: 'PUE', importe: '160.0000', unpaid_vat: '160.0000' });
    expect(byEntry.get(bills.partial.entryId)).toMatchObject({ metodo_pago: 'PUE', importe: '160.0000', unpaid_vat: '80.0000' });
    expect(await entryCount(), 'the dry run writes nothing').toBe(before);
  });

  it('a PUE posted since MNE-001-492 parks its VAT in 1135 and is not listed', async () => {
    expect(await vatLines(bills.modern.entryId)).toEqual(['1135 160.00/0.00']);
    expect(dryRun.map((h) => h.entry_id)).not.toContain(bills.modern.entryId);
  });
});

describe('the write', () => {
  it('posts DR 1135 160.00 / CR 1130 160.00 dated in March, with one audit row, and only 80.00 of the partly paid', async () => {
    const r = await reclasificarIvaPpd(dryRun, f.userId);
    expect(r.fallos).toEqual([]);
    expect(r.reclasificados).toBe(3);

    const [unpaid] = await reclassesOf(bills.unpaid.entryId);
    expect(unpaid.entry_date).toBe('2026-03-12');
    expect(await vatLines(unpaid.id)).toEqual(['1130 0.00/160.00', '1135 160.00/0.00']);
    const audit = await query<{ entry: string; amount: string; reason: string }>(
      `SELECT new_values->>'iva_reclass_entry_id' AS entry, new_values->>'amount' AS amount, reason
         FROM audit_log WHERE entity_type = 'bills' AND entity_id = $1`, [bills.unpaid.id]
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ entry: unpaid.id, amount: '160.0000' });
    expect(audit.rows[0].reason).toMatch(/PUE.*unpaid/);

    const [partial] = await reclassesOf(bills.partial.entryId);
    expect(partial.entry_date).toBe('2026-03-12');
    expect(await vatLines(partial.id)).toEqual(['1130 0.00/80.00', '1135 80.00/0.00']);
  });

  it('a second run lists nothing and moves nothing', async () => {
    const before = await entryCount();
    const again = await censusUnpaidLegacyPue(scope, '2026-03');
    expect(again).toEqual([]);
    const r = await reclasificarIvaPpd(again, f.userId);
    expect(r.reclasificados).toBe(0);
    expect(await entryCount()).toBe(before);
    expect(await reclassesOf(bills.unpaid.entryId)).toHaveLength(1);
  });
});

describe('the later payment releases what the reclass parked, and the DIOT and the paper follow it', () => {
  let march: Diot, april: Diot;
  const released: Record<string, string[]> = {};

  beforeAll(async () => {
    released.unpaid = await vatLines((await pay(bills.unpaid.id, '1160.00', '2026-04-08')).journalEntry!.id);
    released.partial = await vatLines((await pay(bills.partial.id, '580.00', '2026-04-08')).journalEntry!.id);
    const onAccount = await recordVendorPayment(
      { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '580.00', paymentDate: '2026-04-05',
        paymentMethod: 'spei', applications: [], onAccount: true },
      f.userId
    );
    const applied = await applyVendorPayment(
      f.entityId, onAccount.paymentId, [{ documentId: bills.applied.id, amountApplied: '580.00' }], f.userId, { date: '2026-04-08' }
    );
    released.applied = await vatLines(applied.journalEntry!.id);
    [march, april] = [await diot(3), await diot(4)];
  }, 120_000);

  it('the payment of the unpaid bill releases 160.00', () => {
    expect(released.unpaid).toEqual(['1130 160.00/0.00', '1135 0.00/160.00']);
  });

  it('the last payment of the partly paid bill releases the 80.00 moved, and 1135 ends at 0.00 for it', () => {
    expect(released.partial).toEqual(['1130 80.00/0.00', '1135 0.00/80.00']);
  });

  it('so does its application from a payment on account (payment apply)', () => {
    expect(released.applied).toEqual(['1130 80.00/0.00', '1135 0.00/80.00']);
  });

  it('the DIOT moves the unpaid bill to April, and splits the partly paid one 80.00 and 80.00', () => {
    expect(declared(march, bills.unpaid.id)).toBeUndefined();
    expect(declared(april, bills.unpaid.id)).toEqual({ base: '1000.0000', iva: '160.0000' });
    expect(declared(march, bills.partial.id)).toEqual({ base: '500.0000', iva: '80.0000' });
    expect(declared(april, bills.partial.id)).toEqual({ base: '500.0000', iva: '80.0000' });
  });

  it('the VAT paper credits 160.00 in March and 320.00 in April, and ties to 1130 both months', async () => {
    const wpMarch = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 3 });
    const wpApril = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 4 });
    expect(wpMarch.ledger.iva_acreditable).toBe('160.0000');
    expect(wpApril.ledger.iva_acreditable).toBe('320.0000');
    expect(wpMarch.findings.map((h) => h.codigo)).not.toContain('IVA-WP-CREDITABLE-VS-LEDGER');
    expect(wpApril.findings.map((h) => h.codigo)).not.toContain('IVA-WP-CREDITABLE-VS-LEDGER');
  });
});

describe('a month whose VAT return is kept as filed', () => {
  it('is refused by key, and nothing is written', async () => {
    const before = await entryCount();
    const err = await censusUnpaidLegacyPue(scope, '2026-05').catch((e: AppError) => e);
    expect((err as AppError).messageKey?.key).toBe('iva_reclass.month_filed');
    expect((err as AppError).message).toMatch(/ACK-681-MAY/);
    expect(await entryCount()).toBe(before);
    expect(await reclassesOf(bills.filed.entryId)).toEqual([]);
  });

  it('a return recorded between the dry run and the write refuses the write by key', async () => {
    const june = await seedBill(f, { vendorId, method: 'PUE', vatCode: '1130', date: '2026-06-12' });
    const listed = await censusUnpaidLegacyPue(scope, '2026-06');
    expect(listed.map((h) => h.entry_id)).toEqual([june.entryId]);
    await recordFiledReturn(scope, {
      obligation: 'iva_monthly', period: '2026-06', filedOn: '2026-07-17', acknowledgementNumber: 'ACK-681-JUN', recordedBy: f.userId,
    });
    const r = await reclasificarIvaPpd(listed, f.userId);
    expect(r.reclasificados).toBe(0);
    expect(r.fallos.join(' ')).toMatch(/ACK-681-JUN/);
    expect(await reclassesOf(june.entryId)).toEqual([]);
  });
});
