import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { reverseAloneAsBefore952 } from './helpers/legacy-entry.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { censusReceivedFxAtFaceValue } from '../../src/services/ap/received-fx-face-value-census.js';

// ============================================================
// MNE-001-1015 (#1073) · THE RECEIVED CFDI IN ANOTHER CURRENCY POSTED AT FACE
// VALUE BEFORE MNE-001-894, NAMED AND NEVER TOUCHED.
//
// Reproduced on fd87bdd5, the parent of 894's part 1 (018c36f): the inbox's
// `processToAccounting` posted a received CFDI in USD at 18.50, 1,000.00 +
// 160.00 of IVA, PPD, as DR 6100 1,000.0000 / DR 1135 160.0000 / CR 2110
// 1,160.0000, with none of the four FX columns, and a bill in USD at 18.50 of
// 1,160.0000, `posted`, whose entry is `posted` with `source_type` `bill`. Such
// a door no longer exists, so `postedAtFaceValue` writes what it wrote: the
// CFDI is uploaded as today, and its bill, entry and link are those rows.
//
// Hand figures (the plan): A, 10 Aug, 1,160.00 posted, 21,460.00 at 18.50, a
// correction moves 20,300.00. B, 10 Sep, 0.50 + 0.08 at 18.45: 9.23 + 1.48
// against 10.70, moves 10.13, a cent left. C, 20 Aug, 232.00 with no TipoCambio:
// named, no figure at a rate. Synthetic data only.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const VENDOR = { name: 'Limpieza Corporativa del Centro SA de CV', rfc: 'LIM040404LM8' };

/** The golden received service as a PPD of `subtotal` + 16 % of IVA, in `currency` at `rate` (none: no TipoCambio), dated `day`. */
function cfdi(day: string, subtotal: string, vat: string, total: string, currency: 'USD' | 'MXN', rate?: string): { xml: string; uuid: string } {
  const uuid = uuidv4().toUpperCase();
  const xml = GOLDEN.replace('FormaPago="03" MetodoPago="PUE"', 'FormaPago="99" MetodoPago="PPD"')
    .replace('Fecha="2026-08-10T09:00:00"', `Fecha="${day}T09:00:00"`)
    .replace('Moneda="MXN"', rate ? `Moneda="${currency}" TipoCambio="${rate}"` : `Moneda="${currency}"`)
    .replace('SubTotal="3500.00" Total="4060.00"', `SubTotal="${subtotal}" Total="${total}"`)
    .replace('ValorUnitario="3500.00" Importe="3500.00"', `ValorUnitario="${subtotal}" Importe="${subtotal}"`)
    .replace('TotalImpuestosTrasladados="560.00"', `TotalImpuestosTrasladados="${vat}"`)
    .replace('Base="3500.00"', `Base="${subtotal}"`)
    .replace('Importe="560.00"', `Importe="${vat}"`)
    .replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuid}"`);
  return { xml, uuid };
}

async function addVendor(x: Fixture): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1015', $3, $4, 'rfc', 'MXN', $5)`,
    [id, x.entityId, VENDOR.name, VENDOR.rfc, x.userId]
  );
  return id;
}

/** Uploads a CFDI as the inbox does today, ready, with 6100 as its default account. */
async function upload(x: Fixture, xml: string): Promise<string> {
  const up = await service.processXMLUpload(x.entityId, xml, 'api', x.userId);
  const id = up.preRegistration.id as string;
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [id, x.entityId, x.cuentas['6100']]
  );
  return id;
}

/**
 * What `processToAccounting` wrote on fd87bdd5 for a received CFDI in another currency: the bill in the CFDI's
 * currency and rate (as the pre-registration stored them), its entry with the CFDI's own figures and no FX
 * column, `posted`, and the pre-registration completed with both.
 */
async function postedAtFaceValue(x: Fixture, vendorId: string, xml: string, day: string): Promise<{ billId: string; entryId: string; billNumber: string }> {
  const preRegId = await upload(x, xml);
  const billId = uuidv4();
  const billNumber = `BILL-OLD-${billId.slice(0, 8)}`;
  const pr = (await query<{ subtotal: string; tax: string; total: string }>(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
       amount_due, amount_paid, currency_code, exchange_rate, bill_date, due_date, status, created_by, cfdi_uuid)
     SELECT $1, pr.entity_id, $3, $4, pr.external_reference, pr.subtotal, pr.tax_amount, pr.total_amount,
            pr.total_amount, 0, pr.currency_code, pr.exchange_rate, pr.document_date, COALESCE(pr.due_date, pr.document_date),
            'posted', $5, xd.cfdi_uuid
       FROM pre_registrations pr JOIN xml_documents xd ON xd.id = pr.xml_document_id AND xd.entity_id = pr.entity_id
      WHERE pr.id = $2 AND pr.entity_id = $6
     RETURNING subtotal::text AS subtotal, tax_amount::text AS tax, total_amount::text AS total`,
    [billId, preRegId, billNumber, vendorId, x.userId, x.entityId]
  )).rows[0];
  const entry = await createJournalEntry(
    x.entityId, day, JournalEntryType.AUTO_INVOICE, `Bill ${billNumber}`,
    [
      { account_id: x.cuentas['6100'], debit_amount: pr.subtotal, credit_amount: null, description: 'Expense' },
      { account_id: x.cuentas['1135'], debit_amount: pr.tax, credit_amount: null, description: 'IVA pending' },
      { account_id: x.cuentas['2110'], debit_amount: null, credit_amount: pr.total, description: 'Vendors' },
    ],
    x.userId,
    { sourceType: 'bill', sourceId: billId, autoPost: true }
  );
  await query(`UPDATE bills SET journal_entry_id = $1 WHERE id = $2 AND entity_id = $3 AND journal_entry_id IS NULL`, [entry.id, billId, x.entityId]);
  await query(
    `UPDATE pre_registrations SET status = 'completed', result_type = 'bill', result_id = $1, bill_id = $1, journal_entry_id = $2
      WHERE id = $3 AND entity_id = $4 AND bill_id IS NULL`,
    [billId, entry.id, preRegId, x.entityId]
  );
  return { billId, entryId: entry.id, billNumber };
}

/** Everything the census could have written: documents, ledger, inbox and balances. */
const written = async (x: Fixture) => (await query<Record<string, string>>(
  `SELECT (SELECT count(*) FROM bills WHERE entity_id = $1)::text AS bills,
          (SELECT count(*) FROM journal_entries WHERE entity_id = $1)::text AS entries,
          (SELECT count(*) FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id WHERE je.entity_id = $1)::text AS entry_lines,
          (SELECT string_agg(status || ':' || COALESCE(bill_id::text, '-'), ',' ORDER BY id) FROM pre_registrations WHERE entity_id = $1) AS inbox,
          (SELECT COALESCE(sum(ab.debit_total), 0) FROM account_balances ab JOIN accounts a ON a.id = ab.account_id WHERE a.entity_id = $1)::text AS debits,
          (SELECT max(updated_at)::text FROM bills WHERE entity_id = $1) AS touched`,
  [x.entityId])).rows[0];

let f: Fixture;
let g: Fixture;
const old: Record<'A' | 'B' | 'C' | 'reversed', { billId: string; entryId: string; billNumber: string }> = {} as never;
let converted: string;
let domestic: string;
let other: { billNumber: string };

beforeAll(async () => {
  // Another tenant first, with its own face-value bill: named in its own census only.
  g = await crearInquilino('MNE-001-1015 another firm', { runningYearOpen: true });
  await seedPolicies({ tenantId: g.tenantId, entityId: g.entityId });
  other = await postedAtFaceValue(g, await addVendor(g), cfdi('2026-08-12', '50.00', '8.00', '58.00', 'USD', '18.60').xml, '2026-08-12');

  f = await crearInquilino('MNE-001-1015 face-value census', { runningYearOpen: true });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  const vendor = await addVendor(f);
  old.A = await postedAtFaceValue(f, vendor, cfdi('2026-08-10', '1000.00', '160.00', '1160.00', 'USD', '18.50').xml, '2026-08-10');
  old.B = await postedAtFaceValue(f, vendor, cfdi('2026-09-10', '0.50', '0.08', '0.58', 'USD', '18.45').xml, '2026-09-10');
  old.C = await postedAtFaceValue(f, vendor, cfdi('2026-08-20', '200.00', '32.00', '232.00', 'USD').xml, '2026-08-20');
  // A face-value bill whose entry a person already reversed (by `entry reverse`, before MNE-001-952 refused it): the ledger holds nothing of it.
  old.reversed = await postedAtFaceValue(f, vendor, cfdi('2026-08-15', '300.00', '48.00', '348.00', 'USD', '18.50').xml, '2026-08-15');
  await reverseAloneAsBefore952(old.reversed.entryId, f.userId, { reason: 'MNE-001-1015 control' });

  // The same CFDI posted today: converted at the CFDI's rate, with its FX columns (MNE-001-894 part 2).
  const email = (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId])).rows[0].email;
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'received_cfdi_exchange_rate', 'document_rate', email, 'MNE-001-1015');
  const today = await upload(f, cfdi('2026-08-10', '1000.00', '160.00', '1160.00', 'USD', '18.50').xml);
  const mxnDoc = await upload(f, cfdi('2026-08-10', '1000.00', '160.00', '1160.00', 'MXN').xml);
  for (const id of [today, mxnDoc]) {
    const row = (await query<Record<string, unknown>>(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId])).rows[0];
    await service.processToAccounting(row, f.userId);
  }
  const billOf = async (id: string) => (await query<{ bill_number: string }>(
    `SELECT b.bill_number FROM bills b JOIN pre_registrations pr ON pr.bill_id = b.id WHERE pr.id = $1 AND pr.entity_id = $2`,
    [id, f.entityId])).rows[0].bill_number;
  converted = await billOf(today);
  domestic = await billOf(mxnDoc);
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('MNE-001-1015 · the received CFDIs in USD posted at face value before MNE-001-894', () => {
  it('reproduced: A sits in the ledger as 1,000.00 / 160.00 / 1,160.00 with no FX column, and the converted control does not', async () => {
    const lines = async (billNumber: string) => (await query<{ line: string }>(
      `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2)
              || ' ' || COALESCE(l.currency_code, '-') AS line
         FROM bills b JOIN journal_entry_lines l ON l.journal_entry_id = b.journal_entry_id JOIN accounts a ON a.id = l.account_id
        WHERE b.entity_id = $1 AND b.bill_number = $2 ORDER BY a.code COLLATE "C"`,
      [f.entityId, billNumber])).rows.map((r) => r.line);
    expect(await lines(old.A.billNumber)).toEqual(['1135 160.00/0.00 -', '2110 0.00/1160.00 -', '6100 1000.00/0.00 -']);
    expect(await lines(converted)).toEqual(['1135 2960.00/0.00 USD', '2110 0.00/21460.00 USD', '6100 18500.00/0.00 USD']);
  });

  it('the census names A, C and B, in one statement that only reads, with the hand figures', async () => {
    const before = await written(f);
    const sql: string[] = [];
    const census = await withTransaction((client) =>
      censusReceivedFxAtFaceValue({ tenantId: f.tenantId, entityId: f.entityId }, new Proxy(client, {
        get: (target, property, receiver): unknown =>
          property === 'query'
            ? (...args: unknown[]) => {
                sql.push(String(args[0]));
                return (target.query as (...a: unknown[]) => unknown)(...args);
              }
            : Reflect.get(target, property, receiver),
      }))
    );
    expect(sql).toHaveLength(1);
    expect(sql[0]).toMatch(/^\s*(WITH|SELECT)\b/);
    expect(sql[0]).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/);
    expect(await written(f)).toEqual(before);

    expect(census.entityId).toBe(f.entityId);
    expect(census.functionalCurrency).toBe('MXN');
    expect(census.findings.map((x) => x.billNumber)).toEqual([old.A.billNumber, old.C.billNumber, old.B.billNumber]);
    const [a, c, b] = census.findings;
    expect(a).toMatchObject({
      vendor: VENDOR.name, billStatus: 'posted', amountPaid: '0.0000', month: '2026-08', entryDate: '2026-08-10',
      currency: 'USD', rate: '18.5', posted: '1160.0000', atRate: '21460.0000', moves: '20300.0000', cent: '0.0000',
    });
    expect(a.lines.map((l) => [l.accountCode, l.side, l.posted, l.atRate])).toEqual([
      ['6100', 'debit', '1000.0000', '18500.0000'],
      ['1135', 'debit', '160.0000', '2960.0000'],
      ['2110', 'credit', '1160.0000', '21460.0000'],
    ]);
    expect(b).toMatchObject({ month: '2026-09', rate: '18.45', posted: '0.5800', atRate: '10.7100', moves: '10.1300', cent: '0.0100' });
    expect(c).toMatchObject({ month: '2026-08', rate: null, posted: '232.0000', atRate: null, moves: null, cent: null });
    expect(census.byMonth).toEqual([
      { month: '2026-08', bills: 2, posted: '1392.0000', moves: '20300.0000', withoutRate: 1 },
      { month: '2026-09', bills: 1, posted: '0.5800', moves: '10.1300', withoutRate: 0 },
    ]);
  });

  it('it does not name the bill converted today, the bill in pesos, nor the one whose entry was reversed', async () => {
    const named = (await censusReceivedFxAtFaceValue({ tenantId: f.tenantId, entityId: f.entityId })).findings.map((x) => x.billNumber);
    expect(named).not.toContain(converted);
    expect(named).not.toContain(domestic);
    expect(named).not.toContain(old.reversed.billNumber);
    expect(named).toHaveLength(3);
  });

  it("another firm's bill is named in its own census, and its entity reads empty from this tenant", async () => {
    expect((await censusReceivedFxAtFaceValue({ tenantId: f.tenantId, entityId: g.entityId })).findings).toEqual([]);
    enterTenant(g.tenantId);
    try {
      const own = await censusReceivedFxAtFaceValue({ tenantId: g.tenantId, entityId: g.entityId });
      // 50.00 × 18.60 = 930.00, 8.00 × 18.60 = 148.80, 58.00 × 18.60 = 1,078.80: 1,020.80 more than the 58.00 posted.
      expect(own.findings.map((x) => [x.billNumber, x.posted, x.atRate, x.moves])).toEqual([[other.billNumber, '58.0000', '1078.8000', '1020.8000']]);
    } finally {
      enterTenant(f.tenantId);
    }
  });

  it('the script prints the census per entity and writes nothing; it has no flag that writes', async () => {
    const before = await written(f);
    const run = (...extra: string[]) => execFileSync(
      path.resolve(__dirname, '../../node_modules/.bin/tsx'),
      [path.resolve(__dirname, '../../scripts/received-fx-face-value-census.ts'), '--tenant', f.tenantId, '--entity', f.entityId, ...extra],
      { env: process.env, encoding: 'utf-8' }
    );
    const out = run();
    expect(out).toContain(`${old.A.billNumber}`);
    expect(out).toMatch(/USD at 18\.5 .*posted 1160\.0000 {2}at the rate 21460\.0000 MXN {2}a correction moves 20300\.0000/);
    expect(out).toMatch(/USD at NO RATE/);
    expect(out).toMatch(/2026-08 +2 bill\(s\) +posted +1392\.0000 +moves +20300\.0000 MXN {2}· 1 with no rate/);
    expect(out).toContain('Census only: nothing was written');
    const json = JSON.parse(run('--json')) as Array<{ findings: unknown[] }>;
    expect(json[0].findings).toHaveLength(3);
    expect(await written(f)).toEqual(before);
  }, 60_000);
});
