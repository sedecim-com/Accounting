import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { LEGAL_PARAMETERS_SEED } from '../../src/services/jurisdiction/legal-parameters-seed.js';
import { classifyXml } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { PREVIEWS, previewFor } from '../../src/services/policy/policy-preview.js';
import { previewText } from '../../src/i18n/panel-text.js';
import { setLanguage, resetLanguage } from '../../src/i18n/index.js';

// ============================================================
// MNE-001-326 (#123) · LISR art. 27 fr. III and art. 28 fr. XX are read from
// legal_parameters on the date of the CFDI, against Postgres.
//
// The rows of 2014-01-01 are the seed's own (LEGAL_PARAMETERS_SEED, the law
// with its source). The rows of 2030-01-01 are SYNTHETIC — no such reform
// exists — and make a change of vigency to read on both sides of. The table is
// global, so `apartarCatalogos` puts it back as it was found.
//
// Hand figures: 5,800.00 > 2,000.00 and 5,800.00 ≤ 6,000.00 (synthetic).
// Meal 2,000.00 at 0.085 = 170.00 (1,830.00 not); at 0.04 = 80.00 (1,920.00 not).
// Preview: 2,000.00 × 0.085 + 1,000.00 × 0.04 = 170.00 + 40.00 = 210.00; 3,000.00 − 210.00 = 2,790.00.
// ============================================================

apartarCatalogos('legal_parameters');

const CASH = 'income_tax.cash_payment_deduction_limit';
const RATE = 'income_tax.restaurant_deductible_rate';
const SYNTHETIC = 'https://example.invalid/mne-001-326-synthetic';
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');

/** The golden received service, on `day`, in cash and scaled to 5,000.00 + 800.00. */
const cashXml = (day: string) =>
  GOLDEN.replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuidv4().toUpperCase()}"`)
    .replace('Fecha="2026-08-10T09:00:00"', `Fecha="${day}T09:00:00"`)
    .replace('FormaPago="03"', 'FormaPago="01"')
    .replace('SubTotal="3500.00" Total="4060.00"', 'SubTotal="5000.00" Total="5800.00"')
    .replace('ValorUnitario="3500.00" Importe="3500.00"', 'ValorUnitario="5000.00" Importe="5000.00"')
    .replace('TotalImpuestosTrasladados="560.00"', 'TotalImpuestosTrasladados="800.00"')
    .replace('Base="3500.00"', 'Base="5000.00"')
    .replace('Importe="560.00"', 'Importe="800.00"');
/** The same service as a restaurant meal of 2,000.00 + 320.00, paid by card. */
const mealXml = (day: string) =>
  GOLDEN.replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuidv4().toUpperCase()}"`)
    .replace('Fecha="2026-08-10T09:00:00"', `Fecha="${day}T09:00:00"`)
    .replace('SubTotal="3500.00" Total="4060.00"', 'SubTotal="2000.00" Total="2320.00"')
    .replace('ValorUnitario="3500.00" Importe="3500.00"', 'ValorUnitario="2000.00" Importe="2000.00"')
    .replace('TotalImpuestosTrasladados="560.00"', 'TotalImpuestosTrasladados="320.00"')
    .replace('Base="3500.00"', 'Base="2000.00"')
    .replace('Importe="560.00"', 'Importe="320.00"')
    // Invoice data matched by the Spanish-language rules: it stays in Spanish.
    .replace(/Descripcion="[^"]*"/, 'Descripcion="Consumo de alimentos en restaurante"')
    // Keyed 90101501 (Restaurantes): a meal only its description names is asked, not split (decision review #1507).
    .replace('ClaveProdServ="76111501"', 'ClaveProdServ="90101501"');

let f: Fixture;
const classify = (xml: string) =>
  classifyXml(xml, { entityId: f.entityId, entityRfc: 'XAXX010101000', satStatus: 'vigente', vendorExists: true, periodOpen: true });

/** Leaves exactly the seed's rows of the two keys, plus the synthetic ones asked for. */
async function lawRows(synthetic: Array<{ key: string; from: string; value: string; unit: string }> = []): Promise<void> {
  await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'MX' AND key = ANY($1::varchar[])`, [[CASH, RATE]]);
  const rows = [
    ...LEGAL_PARAMETERS_SEED.filter((p) => p.key === CASH || p.key === RATE)
      .map((p) => ({ key: p.key, from: p.effectiveFrom, value: p.value, unit: p.unit, url: p.sourceUrl, note: p.sourceNote })),
    ...synthetic.map((s) => ({ ...s, url: SYNTHETIC, note: 'MNE-001-326 test: a synthetic reform, not law.' })),
  ];
  for (const r of rows) {
    await query(
      `INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
       VALUES ('MX', $1, $2, $3, $4, $5, $6)`,
      [r.key, r.from, r.value, r.unit, r.url, r.note]
    );
  }
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-326 LISR figures by CFDI date');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-326', 'Limpieza Corporativa del Centro SA de CV', 'LIM040404LM8', 'rfc', 'MXN', $3)`,
    [uuidv4(), f.entityId, f.userId]
  );
}, 120_000);

afterAll(async () => {
  resetLanguage();
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the classifier reads the row in force on the CFDI date', () => {
  it('cash: asked under the seed row, not asked from the synthetic reform of 2030-01-01', async () => {
    await lawRows([{ key: CASH, from: '2030-01-01', value: '6000.0000', unit: 'MXN' }]);
    const before = await classify(cashXml('2029-12-31'));
    const asked = before.decisions.find((d) => d.id === 'efectivo_no_deducible')!;
    expect(asked.context).toContain('2,000.00 MXN');
    expect(asked.context).toContain(`${CASH}, in force since 2014-01-01: https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf`);
    const after = await classify(cashXml('2030-01-01'));
    expect(after.decisions.map((d) => d.id)).not.toContain('efectivo_no_deducible');
  });

  it('meal: the shares of the rate of each date', async () => {
    await lawRows([{ key: RATE, from: '2030-01-01', value: '0.0400', unit: 'rate' }]);
    const shares = async (day: string) =>
      (await classify(mealXml(day))).decisions.find((d) => d.id === 'consumo_restaurante')!.context;
    expect(await shares('2029-12-31')).toContain('Deductible (8.5%): 170.00 MXN · Non-deductible: 1,830.00 MXN');
    expect(await shares('2030-01-01')).toContain('Deductible (4%): 80.00 MXN · Non-deductible: 1,920.00 MXN');
  });

  it('mutant · each row deleted: the CFDI that needs it is refused by key, the other is not', async () => {
    await lawRows();
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'MX' AND key = $1`, [CASH]);
    await expect(classify(cashXml('2026-08-10'))).rejects.toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE',
      messageKey: { key: 'error.LEGAL_PARAMETER_NOT_IN_FORCE', params: { key: CASH, date: '2026-08-10', gap: 'never_loaded' } },
    });
    expect((await classify(mealXml('2026-08-10'))).verdict).toBe('ready');

    await lawRows();
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'MX' AND key = $1`, [RATE]);
    await expect(classify(mealXml('2026-08-10'))).rejects.toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE', messageKey: { params: { key: RATE } },
    });
    expect((await classify(cashXml('2026-08-10'))).verdict).toBe('needs_input');
  });

  it('at the door: the inbox run refuses the cash CFDI by key and records why', async () => {
    await lawRows();
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'MX' AND key = $1`, [CASH]);
    const service = new PreRegistrationService();
    const up = await service.processXMLUpload(f.entityId, cashXml('2026-08-10'), 'api', f.userId);
    const id = up.preRegistration.id as string;
    await query(
      `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
      [id, f.entityId, f.cuentas['6100']]
    );
    const row = (await query<Record<string, unknown>>(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId])).rows[0];
    await expect(service.processToAccounting(row, f.userId)).rejects.toMatchObject({ code: 'LEGAL_PARAMETER_NOT_IN_FORCE' });
    const after = await query<{ error_message: string }>(`SELECT error_message FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId]);
    expect(after.rows[0].error_message).toContain(CASH);
    expect(after.rows[0].error_message).toContain('npm run migrate');
  });
});

describe('the panel preview of politica_restaurantes reads the rate of each CFDI date', () => {
  const ctx = () => ({ entityId: f.entityId, tenantId: f.tenantId, currency: 'MXN', text: previewText() });
  const meal = async (day: string, subtotal: string) =>
    query(
      `INSERT INTO xml_documents (id, entity_id, document_type, cfdi_uuid, cfdi_version, cfdi_fecha, emisor_rfc,
         emisor_nombre, receptor_rfc, subtotal, total, moneda, forma_pago, metodo_pago, xml_content, xml_hash,
         import_source, processing_status)
       VALUES ($1, $2, 'cfdi_ingreso', $3, '4.0', $4, 'RES010101AB1', 'Restaurante La Prueba', 'XAXX010101000',
         $5, $5, 'MXN', '04', 'PUE', '<x/>', $3, 'manual_upload', 'completed')`,
      [uuidv4(), f.entityId, uuidv4().toUpperCase(), day, subtotal]
    );

  it('two dates, two rates: 210.00 deductible of 3,000.00', async () => {
    await lawRows([{ key: RATE, from: '2030-01-01', value: '0.0400', unit: 'rate' }]);
    await meal('2026-08-10', '2000.00');
    await meal('2030-02-01', '1000.00');
    setLanguage('en');
    const lines = (await previewFor('politica_restaurantes', ctx())).map((l) => l.replace(/ /g, ' '));
    expect(lines).toEqual([
      '2 restaurant invoices for MXN 3,000:',
      '  · deductible (4%–8.5%): MXN 210',
      '  · non-deductible: MXN 2,790',
    ]);
  });

  it('a CFDI dated before any rate: the preview refuses by key, and the wizard shows nothing rather than a guess', async () => {
    await meal('2013-06-01', '500.00');
    await expect(PREVIEWS.politica_restaurantes(ctx())).rejects.toMatchObject({
      code: 'LEGAL_PARAMETER_NOT_IN_FORCE', messageKey: { params: { key: RATE, date: '2013-06-01' } },
    });
    expect(await previewFor('politica_restaurantes', ctx())).toEqual([]);
  });
});
