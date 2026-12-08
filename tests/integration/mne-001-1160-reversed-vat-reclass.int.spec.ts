import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase, withTransaction } from '../../src/database/connection.js';
import { entityScope, type EntityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedBill } from './helpers/seeded-bill.js';
import { drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { ivaStillParked } from '../../src/services/accounting/iva-cash-basis.js';
import { censusUnpaidLegacyPue, reclasificarIvaPpd } from '../../src/services/accounting/iva-ppd-reclass.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';

// ============================================================
// MNE-001-1160 (#854) · A REVERSED VAT RECLASS NO LONGER COUNTS AS PARKED
// VAT, AS A RECLASS DONE, OR AS VAT THE RECLASS KEPT CREDITABLE
//
// Every bill is a legacy received PUE of 1,160.00 (1,000.00 + 160.00) dated
// 2026-03-12 whose entry debited its VAT to 1130 (`seedBill`, as the doors did
// before MNE-001-492), reclassed by `reclass:iva-ppd --pue` (MNE-001-681).
//
//   reversed · reclass DR 1135 160.00 / CR 1130 160.00 reversed on 03-25; paid in full 04-08
//   standing · the same reclass, never reversed; paid in full 04-08
//   redone   · 580.00 paid 03-20; reclass of 80.00 reversed on 03-25 and applied again; 580.00 paid 04-08
// ============================================================

type Diot = Awaited<ReturnType<typeof construirDiot>>;

let f: Fixture;
let scope: EntityScope;
let vendorId: string;
const bills: Record<'reversed' | 'standing' | 'redone', { id: string; entryId: string }> = {} as never;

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

/** The entity's posted debit minus credit on one account, in cents. */
async function balance(code: string): Promise<string> {
  const { rows } = await query<{ b: string }>(
    `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS b
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id
       JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [f.entityId, code]
  );
  return rows[0].b;
}

/** The standing (not reversed) reclass entries of a bill's entry. */
async function standingReclasses(billEntryId: string): Promise<string[]> {
  const { rows } = await query<{ id: string }>(
    `SELECT id::text FROM journal_entries
      WHERE entity_id = $1 AND source_type = 'iva_reclass' AND source_id = $2
        AND status = 'posted' AND reversed_by_entry_id IS NULL`,
    [f.entityId, billEntryId]
  );
  return rows.map((r) => r.id);
}

const parked = (billId: string) =>
  withTransaction((client) => ivaStillParked(client, 'received', f.entityId, billId));
const listed = async () =>
  new Map((await censusUnpaidLegacyPue(scope, '2026-03')).map((h) => [h.entry_id, h.unpaid_vat]));
const diot = (month: number) => construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: month });
const declared = (d: Diot, billId: string) => {
  const doc = d.renglones.flatMap((r) => r.documentos).find((x) => x.billId === billId);
  return doc && { ...doc.desglose.tasa16 };
};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1160 reversed VAT reclass');
  scope = entityScope(f.tenantId, f.entityId);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-1160', 'Servicios Integrales SA', 'SIN060101AB1', 'rfc', 'MXN', $3, $4)`,
    [vendorId, f.entityId, f.userId, f.cuentas['6100']]
  );
  for (const name of ['reversed', 'standing', 'redone'] as const) {
    const b = await seedBill(f, { vendorId, method: 'PUE', vatCode: '1130', date: '2026-03-12' });
    bills[name] = { id: b.id, entryId: b.entryId };
  }
  await pay(bills.redone.id, '580.00', '2026-03-20');

  // The reclass of all three, as MNE-001-681's run writes it, then `entry reverse` on two of them.
  const first = await reclasificarIvaPpd(await censusUnpaidLegacyPue(scope, '2026-03'), f.userId);
  expect(first.fallos).toEqual([]);
  expect(first.reclasificados).toBe(3);
  for (const name of ['reversed', 'redone'] as const) {
    const [reclass] = await standingReclasses(bills[name].entryId);
    await reverseJournalEntry(reclass, f.userId, { reason: 'Reclass undone', reversalDate: '2026-03-25' });
  }
}, 300_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('after the reversal', () => {
  it('the reversed reclass no longer counts as parked; the standing one still does', async () => {
    expect(await parked(bills.reversed.id)).toBe('0.0000');
    expect(await parked(bills.standing.id)).toBe('160.0000');
  });

  it('the census lists again each bill whose reclass was reversed, with its unpaid share, and not the standing one', async () => {
    const census = await listed();
    expect(census.get(bills.reversed.entryId)).toBe('160.0000');
    expect(census.get(bills.redone.entryId)).toBe('80.0000');
    expect(census.has(bills.standing.entryId)).toBe(false);
  });

  it('a bill reclassed again has one standing reclass, and the next run does not list it', async () => {
    const again = (await censusUnpaidLegacyPue(scope, '2026-03')).filter((h) => h.entry_id === bills.redone.entryId);
    const r = await reclasificarIvaPpd(again, f.userId);
    expect(r.fallos).toEqual([]);
    expect(r.reclasificados).toBe(1);
    const [redo] = await standingReclasses(bills.redone.entryId);
    expect(await vatLines(redo)).toEqual(['1130 0.00/80.00', '1135 80.00/0.00']);
    expect([...(await listed()).keys()]).toEqual([bills.reversed.entryId]);
  });
});

describe('the payments of 8 April', () => {
  let march: Diot, april: Diot;
  const released: Record<string, string[]> = {};

  beforeAll(async () => {
    released.reversed = await vatLines((await pay(bills.reversed.id, '1160.00', '2026-04-08')).journalEntry!.id);
    released.standing = await vatLines((await pay(bills.standing.id, '1160.00', '2026-04-08')).journalEntry!.id);
    released.redone = await vatLines((await pay(bills.redone.id, '580.00', '2026-04-08')).journalEntry!.id);
    [march, april] = [await diot(3), await diot(4)];
  }, 120_000);

  it('the bill whose reclass was reversed releases nothing from 1135', () => {
    expect(released.reversed).toEqual([]);
  });

  it('without the reversal the payment releases 160.00, as before', () => {
    expect(released.standing).toEqual(['1130 160.00/0.00', '1135 0.00/160.00']);
  });

  it('the bill reclassed again releases the 80.00 its standing reclass parked', () => {
    expect(released.redone).toEqual(['1130 80.00/0.00', '1135 0.00/80.00']);
  });

  it('1135 ends at 0.00, never negative, and 1130 holds each bill VAT once: 480.00', async () => {
    expect(await balance('1135')).toBe('0.00');
    expect(await balance('1130')).toBe('480.00');
  });

  it('the census lists nothing once the bills are paid', async () => {
    expect(await listed()).toEqual(new Map());
  });

  it('the DIOT declares the reversed bill in its own month, where the ledger credited it', () => {
    expect(declared(march, bills.reversed.id)).toEqual({ base: '1000.0000', iva: '160.0000' });
    expect(declared(april, bills.reversed.id)).toBeUndefined();
    expect(declared(april, bills.standing.id)).toEqual({ base: '1000.0000', iva: '160.0000' });
    expect(declared(march, bills.redone.id)).toEqual({ base: '500.0000', iva: '80.0000' });
    expect(declared(april, bills.redone.id)).toEqual({ base: '500.0000', iva: '80.0000' });
  });

  it('the VAT paper credits 240.00 in March and 240.00 in April, and ties to 1130 both months', async () => {
    const wpMarch = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 3 });
    const wpApril = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 4 });
    expect(wpMarch.ledger.iva_acreditable).toBe('240.0000');
    expect(wpApril.ledger.iva_acreditable).toBe('240.0000');
    expect(wpMarch.findings.map((h) => h.codigo)).not.toContain('IVA-WP-CREDITABLE-VS-LEDGER');
    expect(wpApril.findings.map((h) => h.codigo)).not.toContain('IVA-WP-CREDITABLE-VS-LEDGER');
  });
});
