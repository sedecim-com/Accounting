import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { answerHeldDecision } from '../../src/services/xml-ingestion/decision-answers.js';
import { getClassificationTrail } from '../../src/services/xml-ingestion/cfdi-query-service.js';

// ============================================================
// MNE-001-1030 (#123) · THE CASH LIMIT OF LISR ART. 27 FR. III IS MEASURED IN PESOS,
// at the door that turns a received CFDI into a bill.
//
// Measured before, on develop 953bb515, with received_cfdi_exchange_rate = document_rate:
// a CFDI of USD 1,293.10 + 206.90 = 1,500.00 paid in cash (FormaPago 01) at 18.50 was
// posted by the inbox as a deductible expense with its IVA to be credited, because the
// question compared 1,500.00 with the 2,000.00 MXN of the row and did not ask. In pesos
// it is 1,500.00 × 18.50 = 27,750.00, above the limit: the expense is not deductible and
// its IVA is not creditable (LIVA art. 5o. fr. I) unless the person says the payment
// method is wrong.
//
// Hand figures: answered «no_deducible», 1,500.00 × 18.50 = 27,750.00 to 6900 against
// 2110. USD 86.21 + 13.79 = 100.00 × 20.00 = 2,000.00, not above: posted without asking,
// 86.21 × 20 = 1,724.20 and 13.79 × 20 = 275.80. Synthetic data only.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');

/** The golden received service, paid in cash, in USD at `rate`: `subtotal` + `vat` = `total`. */
function cashUsd(rate: string, subtotal: string, vat: string, total: string): string {
  return GOLDEN.replace('FormaPago="03"', 'FormaPago="01"')
    .replace('Moneda="MXN"', `Moneda="USD" TipoCambio="${rate}"`)
    .replace('SubTotal="3500.00" Total="4060.00"', `SubTotal="${subtotal}" Total="${total}"`)
    .replace('ValorUnitario="3500.00" Importe="3500.00"', `ValorUnitario="${subtotal}" Importe="${subtotal}"`)
    .replace('TotalImpuestosTrasladados="560.00"', `TotalImpuestosTrasladados="${vat}"`)
    .replace('Base="3500.00"', `Base="${subtotal}"`)
    .replace('Importe="560.00"', `Importe="${vat}"`)
    .replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuidv4().toUpperCase()}"`);
}
const usd1500 = () => cashUsd('18.50', '1293.10', '206.90', '1500.00');

let f: Fixture;

async function upload(xml: string): Promise<{ id: string; uuid: string }> {
  const up = await service.processXMLUpload(f.entityId, xml, 'api', f.userId);
  const id = up.preRegistration.id as string;
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId, f.cuentas['6100']]
  );
  return { id, uuid: /UUID="([^"]+)"/.exec(xml)![1] };
}

/** `bill inbox run <id>`, as its service: the row read fresh and run to accounting. */
async function run(id: string): Promise<{ bill?: Record<string, unknown> }> {
  const row = await query<Record<string, unknown>>(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId]);
  return service.processToAccounting(row.rows[0], f.userId, { permitirProveedorNuevo: false });
}

/** The entry of the bill a pre-registration became, as `code debit/credit · currency foreign @ rate`; [] while it has none. */
async function entryOf(id: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2)
              || ' · ' || COALESCE(l.currency_code || ' ' || COALESCE(l.foreign_debit, l.foreign_credit)::numeric(19,2)
              || ' @ ' || trim(trailing '.' from trim(trailing '0' from l.exchange_rate::text)), '-') AS line
       FROM pre_registrations pr
       JOIN journal_entry_lines l ON l.journal_entry_id = pr.journal_entry_id
       JOIN accounts a ON a.id = l.account_id
      WHERE pr.id = $1 AND pr.entity_id = $2 ORDER BY a.code COLLATE "C"`,
    [id, f.entityId]
  );
  return rows.map((r) => r.line);
}

const entries = async () =>
  (await query<{ n: string }>(`SELECT count(*)::text AS n FROM journal_entries WHERE entity_id = $1`, [f.entityId])).rows[0].n;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1030 cash limit in pesos');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  // MNE-001-1058: 1,293.10 × 18.50 = 23,922.35 pesos is above the default 20,000.00 capitalization
  // threshold, so the asset question would be asked too; this firm's line is 50,000.00.
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'umbral_capitalizacion_mxn', '50000', 'mne-1030@example.invalid', 'MNE-001-1058');
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1030', 'Limpieza Corporativa del Centro SA de CV', 'LIM040404LM8', 'rfc', 'MXN', $3)`,
    [uuidv4(), f.entityId, f.userId]
  );
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('USD 1,500.00 paid in cash, books in pesos', () => {
  it('with no rate chosen (hold, the default) it waits on the currency, naming received_cfdi_exchange_rate, and nothing is posted', async () => {
    const doc = await upload(usd1500());
    const before = await entries();
    await expect(run(doc.id)).rejects.toMatchObject({
      code: 'CFDI_REQUIERE_DECISION',
      messageKey: { key: 'error.CFDI_REQUIERE_DECISION.received_foreign_currency', params: { currency: 'USD', rate: '18.5', functional: 'MXN' } },
    });
    expect((await getClassificationTrail(f.entityId, doc.uuid)).decisions).toMatchObject([{ topic: 'received_cfdi_exchange_rate' }]);
    expect(await entries()).toBe(before);
  }, 120_000);

  it('at the document rate 18.50 it is 27,750.00 pesos: held on efectivo_no_deducible; answered «no_deducible», 27,750.00 to 6900', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'received_cfdi_exchange_rate', 'document_rate', 'mne-1030@example.invalid', 'MNE-001-1030');
    const doc = await upload(usd1500());
    const before = await entries();

    const held = (await run(doc.id).catch((e: unknown) => e)) as Error;
    expect(held).toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    expect(held.message).toContain('Requires a decision: efectivo_no_deducible');
    expect(await entries()).toBe(before);
    const question = ((await getClassificationTrail(f.entityId, doc.uuid)).decisions as Array<{ id: string; context: string }>)
      .find((d) => d.id === 'efectivo_no_deducible')!;
    expect(question.context).toContain('1,500.00 USD = 27,750.00 MXN at 18.5 (received_cfdi_exchange_rate = document_rate)');

    await answerHeldDecision(f.entityId, doc.id, { decision: 'efectivo_no_deducible', answer: 'no_deducible' }, f.userId);
    expect((await run(doc.id)).bill).toBeDefined();
    // The expense with its IVA in one debit, converted, each line keeping its USD; nothing on 1130 or 1135.
    expect(await entryOf(doc.id)).toEqual(['2110 0.00/27750.00 · USD 1500.00 @ 18.5', '6900 27750.00/0.00 · USD 1500.00 @ 18.5']);
  }, 120_000);

  it('USD 100.00 at 20.00 is 2,000.00 pesos, not above the limit: posted without asking, as before', async () => {
    const doc = await upload(cashUsd('20.00', '86.21', '13.79', '100.00'));
    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual([
      '1135 275.80/0.00 · USD 13.79 @ 20', '2110 0.00/2000.00 · USD 100.00 @ 20', '6100 1724.20/0.00 · USD 86.21 @ 20',
    ]);
  }, 120_000);
});
