import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { textIn } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-908 (#1075) · A RESTAURANT MEAL UNDER split_85 SPLITS THE EXPENSE
// AND ITS IVA (LISR art. 28 fr. XX, the row income_tax.restaurant_deductible_rate
// of the CFDI's date, 0.0850; LIVA art. 5o. fr. I).
//
// Measured before: the meal of 2,000.00 + 320.00 posted DR 6100 2,000.00 ·
// DR 1135 320.00 · CR 2110 2,320.00, and its payment credited 320.00.
//
// Hand figures: 2,000.00 × 0.085 = 170.00 deductible, 1,830.00 not; 320.00 ×
// 0.085 = 27.20 creditable, 292.80 not; 6900 = 1,830.00 + 292.80 = 2,122.80.
// The meal is dated 2026-08-10 and paid whole by card on 2026-09-05. A second
// one is paid in halves of 1,160.00 (2026-09-10, 2026-10-03): since MNE-001-1031
// each payment releases its pro rata of the parked 27.20, so each month credits
// 13.60 and names 160.00 − 13.60 = 146.40; 146.40 + 146.40 = 292.80.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const NOT_CREDITABLE = 'DIOT-IVA-NOT-CREDITABLE';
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

async function tenant(name: string): Promise<{ f: Fixture; vendor: string }> {
  const f = await crearInquilino(name);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  const vendor = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-rest', 'Limpieza Corporativa del Centro SA de CV', $3, 'rfc', 'MXN', $4)`,
    [vendor, f.entityId, RFC, f.userId]
  );
  return { f, vendor };
}

/** Uploads the meal and runs it through `bill inbox run`'s service. */
async function post(f: Fixture, xml = mealXml()): Promise<{ id: string; entry: string; number: string }> {
  const up = await service.processXMLUpload(f.entityId, xml, 'api', f.userId);
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [up.preRegistration.id, f.entityId, f.cuentas['6100']]
  );
  const row = await query<Record<string, unknown>>(
    `SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [up.preRegistration.id, f.entityId]
  );
  const bill = (await service.processToAccounting(row.rows[0], f.userId)).bill as { id: string };
  const b = await query<{ entry: string; number: string }>(
    `SELECT journal_entry_id::text AS entry, bill_number AS number FROM bills WHERE id = $1 AND entity_id = $2`, [bill.id, f.entityId]
  );
  return { id: bill.id, ...b.rows[0] };
}

async function linesOf(entryId: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 ORDER BY a.code`,
    [entryId]
  );
  return rows.map((r) => r.line);
}

let main: { f: Fixture; vendor: string };
let bill: { id: string; entry: string; number: string };
let halves: { id: string; entry: string; number: string };
let oct: Awaited<ReturnType<typeof construirDiot>>;
let payment: string;
let sep: { diot: Awaited<ReturnType<typeof construirDiot>>; paper: Awaited<ReturnType<typeof buildIvaWorkpaper>> };

beforeAll(async () => {
  main = await tenant('MNE-001-908 restaurant split, panel unanswered');
  bill = await post(main.f);
  payment = (await recordVendorPayment(
    { entityId: main.f.entityId, counterpartyId: main.vendor, paymentAmount: '2320.00', paymentDate: '2026-09-05',
      paymentMethod: 'credit_card', applications: [{ documentId: bill.id, amountApplied: '2320.00' }] },
    main.f.userId
  )).journalEntry!.id;
  halves = await post(main.f);
  for (const date of ['2026-09-10', '2026-10-03']) {
    await recordVendorPayment(
      { entityId: main.f.entityId, counterpartyId: main.vendor, paymentAmount: '1160.00', paymentDate: date,
        paymentMethod: 'credit_card', applications: [{ documentId: halves.id, amountApplied: '1160.00' }] },
      main.f.userId
    );
  }
  oct = await construirDiot({ tenantId: main.f.tenantId, entityId: main.f.entityId, anio: 2026, mes: 10 });
  sep = {
    diot: await construirDiot({ tenantId: main.f.tenantId, entityId: main.f.entityId, anio: 2026, mes: 9 }),
    paper: await buildIvaWorkpaper({ tenantId: main.f.tenantId, entityId: main.f.entityId, year: 2026, month: 9 }),
  };
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

const SPLIT = ['1135 27.20/0.00', '2110 0.00/2320.00', '6100 170.00/0.00', '6900 2122.80/0.00'];

describe('the entry splits the meal', () => {
  it('with the panel unanswered (its default split_85): DR 6100 170.00 · DR 1135 27.20 · DR 6900 2,122.80 · CR 2110 2,320.00', async () => {
    expect(await linesOf(bill.entry)).toEqual(SPLIT);
    const header = await query<{ tax: string }>(
      `SELECT tax_amount::numeric(19,2)::text AS tax FROM bills WHERE id = $1 AND entity_id = $2`, [bill.id, main.f.entityId]
    );
    expect(header.rows[0].tax).toBe('320.00');
  });

  it('with the panel answered split_85, the same entry', async () => {
    const other = await tenant('MNE-001-908 restaurant split, panel answered');
    await resolvePolicy({ tenantId: other.f.tenantId, entityId: other.f.entityId }, 'politica_restaurantes', 'split_85', other.f.userId);
    expect(await linesOf((await post(other.f)).entry)).toEqual(SPLIT);
  }, 120_000);
});

describe('the payment credits the deductible share of the IVA, and only that', () => {
  it('the payment releases 27.20 from 1135 to 1130', async () => {
    expect((await linesOf(payment)).filter((l) => /^113[05] /.test(l))).toEqual(['1130 27.20/0.00', '1135 0.00/27.20']);
  });

  it('the IVA paper of September credits 27.20 for the meal and 13.60 for the half, ties to 1130 and names the 292.80 as not creditable', () => {
    expect(sep.paper.figures.creditable.tasa16.iva).toBe('40.8000');
    expect(sep.paper.ledger.iva_acreditable).toBe('40.8000');
    const codes = sep.paper.findings.filter((h) => h.documentId === bill.id).map((h) => h.codigo);
    expect(codes).toEqual([NOT_CREDITABLE]);
    expect(sep.paper.findings.map((h) => h.codigo)).not.toContain('IVA-WP-CREDITABLE-VS-LEDGER');
    expect(sep.paper.findings.map((h) => h.codigo)).not.toContain('DIOT-TOPE-APARCADO');
  });

  it('the DIOT carries 27.2000 creditable and 292.8000 not, with the notice in English and Spanish', () => {
    const doc = sep.diot.renglones.flatMap((r) => r.documentos).find((d) => d.billId === bill.id)!;
    expect(doc).toMatchObject({ ivaPagado: '27.2000', nonCreditableVat: '292.8000' });
    const notice = sep.diot.hallazgos.find((h) => h.documentId === bill.id && h.codigo === NOT_CREDITABLE)!;
    expect(notice.severidad).toBe('aviso');
    expect(textIn(notice.mensaje, 'en')).toContain(`Bill ${bill.number}: 292.8000 of IVA paid this month is not creditable`);
    expect(textIn(notice.mensaje, 'en')).toContain('27.2000');
    expect(textIn(notice.mensaje, 'es')).toContain(`Gasto ${bill.number}: 292.8000 de IVA`);
  });
});

describe('paid in halves, the months add up to the meal', () => {
  it('each month credits 13.60 and names 146.40 (MNE-001-1031)', () => {
    const docOf = (m: typeof oct) => m.renglones.flatMap((r) => r.documentos).find((d) => d.billId === halves.id)!;
    expect(docOf(sep.diot)).toMatchObject({ ivaPagado: '13.6000', nonCreditableVat: '146.4000' });
    expect(docOf(oct)).toMatchObject({ ivaPagado: '13.6000', nonCreditableVat: '146.4000' });
    expect(oct.hallazgos.filter((h) => h.documentId === halves.id).map((h) => h.codigo)).toEqual([NOT_CREDITABLE]);
  });
});

// MNE-001-1435 · The same meal invoiced on credit (PPD, FormaPago 99) and paid on 2026-09-05: the same four lines, and
// the payment credits 27.20. Before, it posted 2,000.00 deductible and its payment credited the whole 320.00.
describe('MNE-001-1435 · the meal invoiced on credit', () => {
  it('splits like the PUE one, and its payment credits only the deductible share', async () => {
    const { f, vendor } = await tenant('MNE-001-1435 restaurant meal on credit');
    const meal = await post(f, mealXml().replace('FormaPago="04" MetodoPago="PUE"', 'FormaPago="99" MetodoPago="PPD"'));
    expect(await linesOf(meal.entry)).toEqual(SPLIT);
    const paid = await recordVendorPayment(
      { entityId: f.entityId, counterpartyId: vendor, paymentAmount: '2320.00', paymentDate: '2026-09-05',
        paymentMethod: 'credit_card', applications: [{ documentId: meal.id, amountApplied: '2320.00' }] },
      f.userId
    );
    expect((await linesOf(paid.journalEntry!.id)).filter((l) => /^113[05] /.test(l))).toEqual(['1130 27.20/0.00', '1135 0.00/27.20']);
    const diot = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 9 });
    expect(diot.renglones.flatMap((r) => r.documentos).find((d) => d.billId === meal.id))
      .toMatchObject({ ivaPagado: '27.2000', nonCreditableVat: '292.8000' });
  }, 120_000);
});
