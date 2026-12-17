import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { answerHeldDecision } from '../../src/services/xml-ingestion/decision-answers.js';
import { getClassificationTrail } from '../../src/services/xml-ingestion/cfdi-query-service.js';

// ============================================================
// Decision review of 15 Dec 2026, #1511 item 3 · LP GAS AND NATURAL GAS FOR
// VEHICLES PAID IN CASH ARE ASKED, AS THE OTHER FUELS ARE.
//
// LISR art. 27 fr. III, second paragraph (src/ai/docs/payables.md, read in its
// source): fuel for land, sea and air vehicles is paid by transfer, nominative
// cheque, card or monedero «aun cuando la contraprestación de dichas
// adquisiciones no excedan de $2,000.00»; LIVA art. 5o. fr. I: the IVA of an
// expense that is not deductible is not creditable.
//
// Measured before, on develop 9d4f3e98: the question `combustible_efectivo`
// looked only at the class 1510 of c_ClaveProdServ, so a CFDI 15111510 (LP gas)
// of 1,500.00 + IVA 240.00 paid in cash (FormaPago 01), under the general
// 2,000.00 limit, posted 1,500.00 to the expense and 240.00 to creditable IVA
// with no question. 15111511 and 15111512 (natural gas) did the same.
//
// Synthetic data: the golden received PUE of the cleaning vendor, rekeyed.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');

/** The golden received CFDI as `productKey`, `subtotal` + `vat`, paid with `paymentForm`, with a fresh UUID. */
function cfdi(productKey: string, subtotal: string, vat: string, total: string, paymentForm = '01'): string {
  return GOLDEN.replace('FormaPago="03"', `FormaPago="${paymentForm}"`)
    .replace('ClaveProdServ="76111501"', `ClaveProdServ="${productKey}"`)
    .replace('Descripcion="Servicio mensual de limpieza de oficinas - agosto 2026"', 'Descripcion="Gas para unidades de reparto"')
    .replace('SubTotal="3500.00" Total="4060.00"', `SubTotal="${subtotal}" Total="${total}"`)
    .replace('ValorUnitario="3500.00" Importe="3500.00"', `ValorUnitario="${subtotal}" Importe="${subtotal}"`)
    .replace('TotalImpuestosTrasladados="560.00"', `TotalImpuestosTrasladados="${vat}"`)
    .replace('Base="3500.00"', `Base="${subtotal}"`)
    .replace('Importe="560.00"', `Importe="${vat}"`)
    .replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuidv4().toUpperCase()}"`);
}
/** The issue's figure: 1,500.00 + 240.00 = 1,740.00, under the general cash limit. */
const small = (productKey: string, paymentForm = '01') => cfdi(productKey, '1500.00', '240.00', '1740.00', paymentForm);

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

async function run(id: string): Promise<{ bill?: Record<string, unknown> }> {
  const row = await query<Record<string, unknown>>(
    `SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId]
  );
  return service.processToAccounting(row.rows[0], f.userId, { permitirProveedorNuevo: false });
}

/** The entry of the bill a pre-registration became, as `code debit/credit`; [] while it has none. */
async function entryOf(id: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM pre_registrations pr
       JOIN journal_entry_lines l ON l.journal_entry_id = pr.journal_entry_id
       JOIN accounts a ON a.id = l.account_id
      WHERE pr.id = $1 AND pr.entity_id = $2 ORDER BY a.code`,
    [id, f.entityId]
  );
  return rows.map((r) => r.line);
}

beforeAll(async () => {
  f = await crearInquilino('Decision review 1511 LP gas in cash');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1511', 'Limpieza Corporativa del Centro SA de CV', 'LIM040404LM8', 'rfc', 'MXN', $3)`,
    [uuidv4(), f.entityId, f.userId]
  );
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('LP gas paid in cash under the general limit', () => {
  it('15111510, 1,500.00 + 240.00, FormaPago 01: held on combustible_efectivo; answered non-deductible, 1,740.00 to 6900', async () => {
    const doc = await upload(small('15111510'));
    const held = await run(doc.id).catch((e: Error) => e);
    expect(held).toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    expect((held as Error).message).toContain('Requires a decision: combustible_efectivo');
    expect((held as Error).message).toContain('combustible_efectivo = no_deducible | gasto | not_vehicle_fuel');
    // Under the general 2,000.00 limit: only the fuel question, not the cash one.
    expect((held as Error).message).not.toContain('efectivo_no_deducible =');
    expect(await entryOf(doc.id)).toEqual([]);

    await answerHeldDecision(f.entityId, doc.id, { decision: 'combustible_efectivo', answer: 'no_deducible' }, f.userId);
    expect((await run(doc.id)).bill).toBeDefined();
    // 1,500.00 + 240.00 in one debit to the non-deductible expense; nothing on 1135 (LIVA art. 5o. fr. I).
    expect(await entryOf(doc.id)).toEqual(['2110 0.00/1740.00', '6900 1740.00/0.00']);
  }, 120_000);

  it('15111511 and 15111512 (natural gas) are held on the same question', async () => {
    for (const key of ['15111511', '15111512']) {
      const doc = await upload(small(key));
      const held = await run(doc.id).catch((e: Error) => e);
      expect(held, key).toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
      expect((held as Error).message, key).toContain('Requires a decision: combustible_efectivo');
      expect(await entryOf(doc.id), key).toEqual([]);
    }
  }, 120_000);

  it('answered «not fuel for vehicles», the general limit applies: under it, 1,500.00 deductible and 240.00 parked', async () => {
    const doc = await upload(small('15111512'));
    await expect(run(doc.id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    await answerHeldDecision(f.entityId, doc.id, { decision: 'combustible_efectivo', answer: 'not_vehicle_fuel' }, f.userId);

    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual(['1135 240.00/0.00', '2110 0.00/1740.00', '6100 1500.00/0.00']);
    const trail = await getClassificationTrail(f.entityId, doc.uuid);
    type Option = { value: string; label: string; labelKey?: string };
    const kept = (trail.decisions as Array<{ id: string; answer?: string; options?: Option[] }>)
      .find((d) => d.id === 'combustible_efectivo');
    expect(kept).toMatchObject({ answer: 'not_vehicle_fuel' });
    // The trail keeps the English label and its catalog key, for the edge to render in the reader's language.
    expect(kept?.options?.find((o) => o.value === 'not_vehicle_fuel')).toEqual({
      value: 'not_vehicle_fuel',
      label: 'Not fuel for vehicles: the general cash limit applies',
      labelKey: 'inbox.decision.combustible_efectivo.not_vehicle_fuel',
    });
  }, 120_000);

  it('the same LP gas paid by transfer (FormaPago 03) asks nothing and posts as before', async () => {
    const doc = await upload(small('15111510', '03'));
    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual(['1135 240.00/0.00', '2110 0.00/1740.00', '6100 1500.00/0.00']);
  }, 120_000);
});

describe('LP gas paid in cash above the general limit', () => {
  it('answered «not fuel for vehicles» and cash «non-deductible», the two agree: 5,800.00 to 6900', async () => {
    const doc = await upload(cfdi('15111510', '5000.00', '800.00', '5800.00'));
    const held = await run(doc.id).catch((e: Error) => e);
    expect((held as Error).message).toContain(
      'efectivo_no_deducible = no_deducible | gasto; combustible_efectivo = no_deducible | gasto | not_vehicle_fuel'
    );
    await answerHeldDecision(f.entityId, doc.id, { decision: 'combustible_efectivo', answer: 'not_vehicle_fuel' }, f.userId);
    await answerHeldDecision(f.entityId, doc.id, { decision: 'efectivo_no_deducible', answer: 'no_deducible' }, f.userId);

    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual(['2110 0.00/5800.00', '6900 5800.00/0.00']);
  }, 120_000);
});
