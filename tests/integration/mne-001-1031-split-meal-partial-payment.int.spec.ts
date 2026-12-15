import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { applyVendorPayment, recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';

// ============================================================
// MNE-001-1031 (#1075) · A PARTIAL PAYMENT OF A SPLIT RESTAURANT MEAL CREDITS
// ITS SHARE OF THE CREDITABLE IVA, NOT THE CREDITABLE IVA FIRST.
//
// LIVA art. 5o.: the IVA is creditable only in the proportion in which the
// expense is deductible (fr. I) and once effectively paid in the month (fr.
// III); a service's IVA is paid on the amount of each payment (art. 17).
//
// Measured on develop 953bb515 (MNE-001-908 merged): the meal of 2,000.00 +
// 320.00 parks 27.20 in 1135, and a payment of half releases the pro rata of
// the HEADER IVA (160.00) capped by what the bill parked, so the first half
// credits the whole 27.20.
//
// Hand figures (written before the code). Each payment releases the cumulative
// target 27.20 × applied ÷ 2,320.00, cut at the cent, less the one before it;
// the last takes the rest:
//   halves  1,160.00 + 1,160.00          → 13.60 + 13.60
//   thirds    800.00 + 800.00 + 720.00   → 9.38 (9.3793) + 9.38 (18.7586 → 18.76) + 8.44
//   on account 1,160.00 applied later, then 1,160.00 → 13.60 + 13.60
// Three meals paid: 1130 = 3 × 27.20 = 81.60 and 1135 = 0.00.
// DIOT, the non-creditable IVA is the month's pro rata of the header IVA less
// what the month credited: halves 160.0000 − 13.60 = 146.4000 each month;
// thirds September 320 × 1,600 ÷ 2,320 = 220.6897 − 18.76 = 201.9297, October
// 99.3103 − 8.44 = 90.8703; 201.9297 + 90.8703 = 292.80.
// The IVA paper: September 13.60 + 18.76 + 13.60 = 45.96; October 13.60 +
// 8.44 + 13.60 = 35.64; both tie to 1130.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const RFC = 'LIM040404LM8';

/** The golden received PUE as a meal of 2,000.00 + 320.00 paid by card, with a fresh UUID. */
const mealXml = () =>
  // Fixture description stays in Spanish: it is invoice data matched by the Spanish-language rules.
  GOLDEN.replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuidv4().toUpperCase()}"`)
    .replace('FormaPago="03"', 'FormaPago="04"')
    .replace('Descripcion="Servicio mensual de limpieza de oficinas - agosto 2026"', 'Descripcion="Consumo de alimentos en restaurante"')
    // Keyed 90101501 (Restaurantes): a meal only its description names is asked, not split (decision review #1507).
    .replace('ClaveProdServ="76111501"', 'ClaveProdServ="90101501"')
    .replace('SubTotal="3500.00" Total="4060.00"', 'SubTotal="2000.00" Total="2320.00"')
    .replace('ValorUnitario="3500.00" Importe="3500.00"', 'ValorUnitario="2000.00" Importe="2000.00"')
    .replace('TotalImpuestosTrasladados="560.00"', 'TotalImpuestosTrasladados="320.00"')
    .replace('Base="3500.00"', 'Base="2000.00"')
    .replace('Importe="560.00"', 'Importe="320.00"');

let f: Fixture;
let vendor: string;

/** Uploads the meal and runs it through `bill inbox run`'s service. */
async function post(): Promise<string> {
  const up = await service.processXMLUpload(f.entityId, mealXml(), 'api', f.userId);
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [up.preRegistration.id, f.entityId, f.cuentas['6100']]
  );
  const row = await query<Record<string, unknown>>(
    `SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [up.preRegistration.id, f.entityId]
  );
  return ((await service.processToAccounting(row.rows[0], f.userId)).bill as { id: string }).id;
}

/** The 1130/1135 lines of a payment's entry, as `code debit/credit`. */
async function vatLines(entryId: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 AND a.code IN ('1130', '1135') ORDER BY a.code`,
    [entryId]
  );
  return rows.map((r) => r.line);
}

async function pay(billId: string | null, amount: string, date: string): Promise<{ id: string; entry: string }> {
  const r = await recordVendorPayment(
    { entityId: f.entityId, counterpartyId: vendor, paymentAmount: amount, paymentDate: date, paymentMethod: 'credit_card',
      ...(billId ? { applications: [{ documentId: billId, amountApplied: amount }] } : { applications: [], onAccount: true }) },
    f.userId
  );
  return { id: r.paymentId, entry: r.journalEntry!.id };
}

const RELEASE = (v: string) => [`1130 ${v}/0.00`, `1135 0.00/${v}`];

let halves: string;
let thirds: string;
let later: string;
const entries: Record<string, string> = {};
type Diot = Awaited<ReturnType<typeof construirDiot>>;
type Paper = Awaited<ReturnType<typeof buildIvaWorkpaper>>;
const diot: Record<number, Diot> = {};
const paper: Record<number, Paper> = {};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1031 split meal paid in parts');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  vendor = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-rest', 'Limpieza Corporativa del Centro SA de CV', $3, 'rfc', 'MXN', $4)`,
    [vendor, f.entityId, RFC, f.userId]
  );
  halves = await post();
  thirds = await post();
  later = await post();
  entries.half1 = (await pay(halves, '1160.00', '2026-09-10')).entry;
  entries.third1 = (await pay(thirds, '800.00', '2026-09-12')).entry;
  const onAccount = await pay(null, '1160.00', '2026-09-15');
  entries.applied = (await applyVendorPayment(
    f.entityId, onAccount.id, [{ documentId: later, amountApplied: '1160.00' }], f.userId, { date: '2026-09-25' }
  )).journalEntry!.id;
  entries.third2 = (await pay(thirds, '800.00', '2026-09-20')).entry;
  entries.half2 = (await pay(halves, '1160.00', '2026-10-03')).entry;
  entries.third3 = (await pay(thirds, '720.00', '2026-10-05')).entry;
  entries.later2 = (await pay(later, '1160.00', '2026-10-07')).entry;
  for (const month of [9, 10]) {
    diot[month] = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: month });
    paper[month] = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month });
  }
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('each payment releases its share of the parked 27.20, at the cent, and the last the rest', () => {
  it('halves: 13.60 and 13.60', async () => {
    expect(await vatLines(entries.half1)).toEqual(RELEASE('13.60'));
    expect(await vatLines(entries.half2)).toEqual(RELEASE('13.60'));
  });

  it('thirds of 800.00, 800.00 and 720.00: 9.38, 9.38 and 8.44', async () => {
    expect(await vatLines(entries.third1)).toEqual(RELEASE('9.38'));
    expect(await vatLines(entries.third2)).toEqual(RELEASE('9.38'));
    expect(await vatLines(entries.third3)).toEqual(RELEASE('8.44'));
  });

  it('cash on account applied later (`payment apply`) releases the same share: 13.60, then 13.60', async () => {
    expect(await vatLines(entries.applied)).toEqual(RELEASE('13.60'));
    expect(await vatLines(entries.later2)).toEqual(RELEASE('13.60'));
  });

  it('three meals paid: 1130 holds 81.60 and 1135 nothing; the non-creditable IVA never reached 1130', async () => {
    const { rows } = await query<{ code: string; balance: string }>(
      `SELECT a.code, SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::numeric(19,2)::text AS balance
         FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
        WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code IN ('1130', '1135')
        GROUP BY a.code ORDER BY a.code`,
      [f.entityId]
    );
    expect(rows).toEqual([{ code: '1130', balance: '81.60' }, { code: '1135', balance: '0.00' }]);
  });
});

describe('the DIOT and the IVA paper follow the ledger, month by month', () => {
  const docOf = (month: number, billId: string) =>
    diot[month].renglones.flatMap((r) => r.documentos).find((d) => d.billId === billId)!;

  it('halves: 13.6000 credited and 146.4000 named in September and again in October', () => {
    expect(docOf(9, halves)).toMatchObject({ ivaPagado: '13.6000', nonCreditableVat: '146.4000' });
    expect(docOf(10, halves)).toMatchObject({ ivaPagado: '13.6000', nonCreditableVat: '146.4000' });
  });

  it('thirds: September 18.7600 and 201.9297, October 8.4400 and 90.8703, which add up to 27.20 and 292.80', () => {
    expect(docOf(9, thirds)).toMatchObject({ ivaPagado: '18.7600', nonCreditableVat: '201.9297' });
    expect(docOf(10, thirds)).toMatchObject({ ivaPagado: '8.4400', nonCreditableVat: '90.8703' });
  });

  it('the IVA paper credits 45.96 in September and 35.64 in October, each tied to 1130', () => {
    expect(paper[9].figures.creditable.tasa16.iva).toBe('45.9600');
    expect(paper[9].ledger.iva_acreditable).toBe('45.9600');
    expect(paper[10].figures.creditable.tasa16.iva).toBe('35.6400');
    expect(paper[10].ledger.iva_acreditable).toBe('35.6400');
    for (const month of [9, 10]) {
      expect(paper[month].findings.map((h) => h.codigo)).not.toContain('IVA-WP-CREDITABLE-VS-LEDGER');
    }
  });
});
