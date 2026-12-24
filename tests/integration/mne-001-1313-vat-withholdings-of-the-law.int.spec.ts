import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { answerHeldDecision } from '../../src/services/xml-ingestion/decision-answers.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';

// ============================================================
// MNE-001-1313 · #1524 — THE OTHER WITHHOLDINGS OF LIVA 1-A II, THROUGH THE
// INBOX AND AGAINST POSTGRES.
//
// A crane rented by an individual and a load of steel scrap arrive with no VAT
// withheld. Neither posts: the crane follows `withholding_mismatch`, and the
// scrap waits for a person to say what it is for, whatever the panel says.
// The rates come from the migrated `legal_parameters`. All data is synthetic.
// ============================================================

const FREIGHT = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'fletes-pm.xml'), 'utf8');
const ENTITY_RFC = 'EMP010101AB1';
const INDIVIDUAL = 'MOPL800101HB3';

/** The freight fixture turned into another purchase of 10,000.00 + 1,600.00, with the VAT withheld given. */
function purchase(key: string, vatWithheld: string | null, issuer?: { rfc: string; regime: string }): string {
  let xml = FREIGHT.replace(/ClaveProdServ="78101802"/, `ClaveProdServ="${key}"`);
  if (issuer) {
    xml = xml.replace('Rfc="TCA010101AB2"', `Rfc="${issuer.rfc}"`).replace('RegimenFiscal="601"', `RegimenFiscal="${issuer.regime}"`);
  }
  if (vatWithheld !== null) {
    return xml.replace(/Importe="400\.00"/g, `Importe="${vatWithheld}"`)
      .replace('TotalImpuestosRetenidos="400.00"', `TotalImpuestosRetenidos="${vatWithheld}"`)
      .replace('Total="11200.00"', `Total="${(11600 - Number(vatWithheld)).toFixed(2)}"`);
  }
  return xml.replace(/<cfdi:Retenciones>[\s\S]*?<\/cfdi:Retenciones>/g, '')
    .replace(' TotalImpuestosRetenidos="400.00"', '')
    .replace('Total="11200.00"', 'Total="11600.00"');
}
const CRANE = purchase('72154503', null, { rfc: INDIVIDUAL, regime: '612' });
const SCRAP = purchase('11191602', null);

let f: Fixture;
const svc = new PreRegistrationService();

async function upload(xml: string) {
  const uuid = uuidv4().toUpperCase();
  const up = await svc.processXMLUpload(f.entityId, xml.replace(/UUID="[^"]+"/, `UUID="${uuid}"`), 'manual_upload', f.userId);
  return { uuid, id: up.preRegistration.id as string };
}
const pre = async (id: string) =>
  (await query(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId])).rows[0] as Parameters<typeof svc.processToAccounting>[0];
const run = async (id: string) => svc.processToAccounting(await pre(id), f.userId);
const refusal = (id: string) => run(id).then(() => null, (e: unknown) => e as { code?: string; message: string });

async function withheldOf(entryId: string): Promise<string[]> {
  const { rows } = await query<{ credit: string }>(
    `SELECT jl.credit_amount::numeric(18,2)::text AS credit
       FROM journal_entry_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.id = $1 AND je.entity_id = $2 AND a.code IN ('2141', '2142') ORDER BY a.code`,
    [entryId, f.entityId]
  );
  return rows.map((r) => r.credit);
}
const entryOf = (r: Awaited<ReturnType<typeof run>>) => (r.bill as { journal_entry_id: string }).journal_entry_id;
const decisionsOf = async (uuid: string) =>
  (await query<{ decisions: Array<{ id: string; answer?: string }> }>(
    `SELECT decisions FROM cfdi_classifications WHERE entity_id = $1 AND cfdi_uuid = $2`, [f.entityId, uuid]
  )).rows[0].decisions;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1313 withholdings');
  await query(`UPDATE legal_entities SET tax_id = $2 WHERE id = $1`, [f.entityId, ENTITY_RFC]);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  for (const [n, name, rfc] of [['V-CHA', 'Chatarra Sintetica SA de CV', 'TCA010101AB2'], ['V-GRU', 'Lucia Morales Pena', INDIVIDUAL]]) {
    await query(
      `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code,
         created_by, default_expense_account_id)
       VALUES ($1, $2, $3, $4, $5, 'rfc', 'MXN', $6, (SELECT id FROM accounts WHERE entity_id = $2 AND code = '6100'))`,
      [uuidv4(), f.entityId, n, name, rfc, f.userId]
    );
  }
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('MNE-001-1313: the VAT withholdings the inbox did not know', () => {
  it("an individual's crane with nothing withheld is held with 1,066.67, and the substitute that declares it posts", async () => {
    const bare = await upload(CRANE);
    const held = await refusal(bare.id);
    expect(held?.code).toBe('CFDI_REQUIERE_DECISION');
    expect(held?.message).toMatch(/on a movable lease CFDI: ISR 0\.00 and VAT 1066\.67, but the CFDI declares ISR 0\.00 and VAT 0\.00/);
    expect((await decisionsOf(bare.uuid)).map((d) => d.id)).toEqual(['withholding_mismatch']);

    const right = await upload(purchase('72154503', '1066.67', { rfc: INDIVIDUAL, regime: '612' }));
    expect(await withheldOf(entryOf(await run(right.id)))).toEqual(['1066.67']);
  }, 120_000);

  it('scrap with nothing withheld waits for what it is for, even with the panel answered; for another use it posts with none', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'withholding_mismatch', 'request_substitute_cfdi', f.userId);
    const doc = await upload(SCRAP);
    const held = await refusal(doc.id);
    expect(held?.message).toMatch(/VAT 1600\.00/);
    expect(held?.message).toContain('scrap_use = industry_or_trade | other_use');
    expect((await decisionsOf(doc.uuid)).map((d) => d.id)).toEqual(['scrap_use']);

    await answerHeldDecision(f.entityId, doc.id, { decision: 'scrap_use', answer: 'other_use' }, f.userId);
    expect(await withheldOf(entryOf(await run(doc.id)))).toEqual([]);
  }, 120_000);

  it("for its industry or trade, the firm's answer decides: a substitute is asked for, and it posts with the 1,600.00 whole", async () => {
    const doc = await upload(SCRAP);
    await refusal(doc.id);
    await answerHeldDecision(f.entityId, doc.id, { decision: 'scrap_use', answer: 'industry_or_trade' }, f.userId);
    expect((await refusal(doc.id))?.message).toMatch(/withholding_mismatch=request_substitute_cfdi: ask the vendor for a substitute CFDI/);

    const right = await upload(purchase('11191602', '1600.00'));
    expect(await withheldOf(entryOf(await run(right.id)))).toEqual(['1600.00']);
  }, 120_000);
});
