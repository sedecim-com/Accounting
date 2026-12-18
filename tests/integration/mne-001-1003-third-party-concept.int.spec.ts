import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createAccount } from '../../src/services/accounting/account-service.js';
import { setAccountRole } from '../../src/services/accounting/account-roles-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { answerHeldDecision } from '../../src/services/xml-ingestion/decision-answers.js';
import { getClassificationTrail } from '../../src/services/xml-ingestion/cfdi-query-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';

// ============================================================
// MNE-001-1003 (#1318) · A CFDI BILLED ON BEHALF OF A THIRD PARTY IS ASKED ABOUT.
//
// Measured before, on develop 83ee34ff: a received CFDI whose Concepto carries
// ACuentaTerceros (cfdv40.xsd:309), 2,000.00 + 320.00 = 2,320.00, posts at the
// first `bill inbox run` as the entity's own expense, DR 6100 · DR 1135 ·
// CR 2110, and `por_cuenta_terceros` is never asked: the decision applies when
// the facts name the Terceros complement, and the parser named none.
//
// Now the run holds it on that question, and nothing posts until a person
// answers. `gasto` posts the expense as before. `cxc_tercero` posts the whole
// CFDI as owed by the third party, its IVA with it (LIVA art. 5o. fr. I), on
// the account an administrator maps to the role `cxc_terceros`; until one is
// mapped it waits naming that role, and never lands on the customers' control
// account 1120, which must match the open invoices at the close.
// Synthetic data only: tests/golden/cfdi/ask-a-cuenta-terceros.xml.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/ask-a-cuenta-terceros.xml'), 'utf-8');

/** The golden CFDI with a UUID of its own. */
const fresh = (): string => GOLDEN.replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A031"', `UUID="${uuidv4().toUpperCase()}"`);

let f: Fixture;
const vendorId = uuidv4();

/** The lines of one entry, as `code debit/credit`. */
async function linesOf(entryId: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id AND a.entity_id = $2
      WHERE l.journal_entry_id = $1 ORDER BY a.code COLLATE "C"`,
    [entryId, f.entityId]
  );
  return rows.map((r) => r.line);
}

/** Uploads the CFDI of a vendor already in the catalog, ready, with 6100 as its default account. */
async function upload(xml: string): Promise<{ id: string; uuid: string }> {
  const up = await service.processXMLUpload(f.entityId, xml, 'api', f.userId);
  const id = up.preRegistration.id as string;
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId, f.cuentas['6100']]
  );
  return { id, uuid: /UUID="([^"]+)"/.exec(xml)![1] };
}

/** `bill inbox run <id>`, as its service. */
async function run(id: string): Promise<{ bill?: Record<string, unknown> }> {
  const row = await query<Record<string, unknown>>(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId]);
  return service.processToAccounting(row.rows[0], f.userId, { permitirProveedorNuevo: false });
}

/** The entry of the bill a pre-registration became, as `code debit/credit`; [] while it has none. */
async function entryOf(id: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM pre_registrations pr
       JOIN journal_entry_lines l ON l.journal_entry_id = pr.journal_entry_id
       JOIN accounts a ON a.id = l.account_id
      WHERE pr.id = $1 AND pr.entity_id = $2 ORDER BY a.code COLLATE "C"`,
    [id, f.entityId]
  );
  return rows.map((r) => r.line);
}

interface TrailDecision { id: string; answer?: string; context?: string }

/** Uploaded and run once: held on `por_cuenta_terceros`, with nothing posted. */
async function held(): Promise<{ id: string; uuid: string }> {
  const doc = await upload(fresh());
  const refused = await run(doc.id).catch((e: Error) => e);
  expect(refused).toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
  expect((refused as Error).message).toContain('por_cuenta_terceros = cxc_tercero | gasto');
  expect(await entryOf(doc.id)).toEqual([]);
  return doc;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1003 third-party concept');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1003', 'Gestoria Integral del Centro SA de CV', 'GIC050505GI5', 'rfc', 'MXN', $3)`,
    [vendorId, f.entityId, f.userId]
  );
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('a received CFDI whose concept carries ACuentaTerceros', () => {
  it('is held on por_cuenta_terceros, which names the third party, and no bill or entry exists', async () => {
    const doc = await held();
    const trail = await getClassificationTrail(f.entityId, doc.uuid);
    const asked = (trail.decisions as TrailDecision[]).find((d) => d.id === 'por_cuenta_terceros');
    expect(asked?.answer).toBeUndefined();
    expect(asked?.context).toContain('On behalf of: COB070707CB7 Comercializadora del Bajio SA de CV');
    const bills = await query(`SELECT 1 FROM bills WHERE entity_id = $1 AND cfdi_uuid = $2`, [f.entityId, doc.uuid]);
    expect(bills.rowCount).toBe(0);
  }, 120_000);

  it('answered «gasto»: the entity\'s own expense, DR 6100 · DR 1135 · CR 2110, and the trail keeps the answer', async () => {
    const doc = await held();
    await answerHeldDecision(f.entityId, doc.id, { decision: 'por_cuenta_terceros', answer: 'gasto' }, f.userId);

    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual(['1135 320.00/0.00', '2110 0.00/2320.00', '6100 2000.00/0.00']);
    const trail = await getClassificationTrail(f.entityId, doc.uuid);
    expect(trail.status).toBe('posted');
    expect((trail.decisions as TrailDecision[]).find((d) => d.id === 'por_cuenta_terceros')).toMatchObject({ answer: 'gasto' });
  }, 120_000);

  it('answered «cxc_tercero» with no account on cxc_terceros: it waits naming the role, and nothing posts', async () => {
    const doc = await held();
    await answerHeldDecision(f.entityId, doc.id, { decision: 'por_cuenta_terceros', answer: 'cxc_tercero' }, f.userId);

    const waits = await run(doc.id).catch((e: Error) => e);
    expect(waits).toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    expect((waits as Error).message).toContain('Missing accounts for roles: cxc_terceros');
    expect(await entryOf(doc.id)).toEqual([]);
  }, 120_000);

  it('answered «cxc_tercero» with cxc_terceros mapped: the third party owes the whole CFDI, DR 1170 2,320.00 · CR 2110, nothing to 6100, 1135 or 1120', async () => {
    const doc = await held();
    await answerHeldDecision(f.entityId, doc.id, { decision: 'por_cuenta_terceros', answer: 'cxc_tercero' }, f.userId);
    const debtors = (await createAccount({
      code: '1170', name: 'Deudores diversos', account_type: 'asset',
      normal_balance: 'debit', entity_id: f.entityId, created_by: f.userId,
    })).id;
    await setAccountRole(f.entityId, f.tenantId, 'cxc_terceros', debtors, { userId: f.userId });

    const bill = (await run(doc.id)).bill as { id: string };
    expect(await entryOf(doc.id)).toEqual(['1170 2320.00/0.00', '2110 0.00/2320.00']);

    // Paid, it releases no IVA: none was parked in 1135, and none of it is the entity's to credit.
    const payment = await recordVendorPayment(
      { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '2320.00', paymentDate: '2026-08-20', paymentMethod: 'spei',
        applications: [{ documentId: bill.id, amountApplied: '2320.00' }] },
      f.userId
    );
    expect(await linesOf(payment.journalEntry!.id)).toEqual(['1111 0.00/2320.00', '2110 2320.00/0.00']);

    // The IVA paper and the DIOT follow the ledger: August declares the acts, credits none of the 320.00, and names it.
    const paper = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 8 });
    expect(paper.figures.creditable.tasa16).toEqual({ base: '2000.0000', iva: '0.0000' });
    const diot = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 8 });
    expect(diot.renglones.flatMap((r) => r.documentos).find((d) => d.billId === bill.id)).toMatchObject({
      ivaPagado: '0.0000', nonCreditableVat: '320.0000', desglose: { tasa16: { base: '2000.0000', iva: '0.0000' } },
    });
    expect(diot.hallazgos.filter((h) => h.documentId === bill.id).map((h) => h.codigo)).toEqual(['DIOT-IVA-NOT-CREDITABLE']);
    const trail = await getClassificationTrail(f.entityId, doc.uuid);
    expect(trail.status).toBe('posted');
    expect((trail.decisions as TrailDecision[]).find((d) => d.id === 'por_cuenta_terceros')).toMatchObject({ answer: 'cxc_tercero' });
  }, 120_000);
});
