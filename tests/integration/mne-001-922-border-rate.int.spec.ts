import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { findLegalParameterAt } from '../../src/services/jurisdiction/legal-parameters.js';
import { declareBorderRegion } from '../../src/services/jurisdiction/border-region.js';
import { classifyXml } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import type { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-922 (#1465) · The 8 % of the border decrees against Postgres: the rows of
// migration 376, the entity's declared region read by the door, and the refusals.
//
// Hand figures: 10,000.00 × 0.08 = 800.00; total 10,800.00. The decree of DOF
// 31-12-2025 ends both regions on 2026-12-31, so the repeal row is 2027-01-01.
// The extension of the last test is SYNTHETIC: no 2027 extension is published.
// ============================================================

apartarCatalogos('legal_parameters');

const OWN = 'XAXX010101000';
const VENDOR = 'LIM040404LM8';
const CUSTOMER = 'SIN060101AB1';
const DOF_2025 = 'https://dof.gob.mx/nota_detalle.php?codigo=5777697&fecha=31/12/2025';
const svc = new PreRegistrationService();
let f: Fixture;

/** A CFDI at 8 %: 10,000.00 + 800.00, received from the vendor or issued to the customer. */
function xml(uuid: string, date: string, issued = false): string {
  const [issuer, receiver] = issued ? [OWN, CUSTOMER] : [VENDOR, OWN];
  const tax = '<cfdi:Traslados><cfdi:Traslado Base="10000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.080000" Importe="800.00"/></cfdi:Traslados>';
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" ' +
    `Serie="F" Folio="${uuid.slice(0, 8)}" Fecha="${date}T10:00:00" FormaPago="03" MetodoPago="PUE" TipoDeComprobante="I" ` +
    'Moneda="MXN" SubTotal="10000.00" Total="10800.00" LugarExpedicion="22000">' +
    `<cfdi:Emisor Rfc="${issuer}" Nombre="Synthetic issuer SA" RegimenFiscal="601"/>` +
    `<cfdi:Receptor Rfc="${receiver}" Nombre="Synthetic receiver SA" UsoCFDI="G03" DomicilioFiscalReceptor="22000" RegimenFiscalReceptor="601"/>` +
    '<cfdi:Conceptos><cfdi:Concepto ClaveProdServ="76111501" ClaveUnidad="E48" Unidad="Servicio" Descripcion="Servicio sintetico" ' +
    `Cantidad="1" ValorUnitario="10000.00" Importe="10000.00" ObjetoImp="02"><cfdi:Impuestos>${tax}</cfdi:Impuestos></cfdi:Concepto></cfdi:Conceptos>` +
    `<cfdi:Impuestos TotalImpuestosTrasladados="800.00">${tax}</cfdi:Impuestos>` +
    `<cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="${date}T10:05:00" ` +
    'RfcProvCertif="SAT970701NN3" SelloCFD="selloCFD" NoCertificadoSAT="30001000000500000001" SelloSAT="selloSAT"/></cfdi:Complemento>' +
    '</cfdi:Comprobante>';
}

/** Uploads a received CFDI, codes it to 6100 and runs it to the ledger. */
async function postReceived(date: string): Promise<{ id: string; run: Promise<unknown> }> {
  const up = await svc.processXMLUpload(f.entityId, xml(uuidv4().toUpperCase(), date), 'api', f.userId);
  const id = up.preRegistration.id as string;
  await query(`UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`, [id, f.entityId, f.cuentas['6100']]);
  const row = (await query<Record<string, unknown>>(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId])).rows[0];
  return { id, run: svc.processToAccounting(row, f.userId) };
}
const refusal = async (p: Promise<unknown>) => (await p.then(() => null, (e: unknown) => e)) as AppError;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-922 border rate');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-922', 'Limpieza Corporativa del Centro SA de CV', $3, 'rfc', 'MXN', $4)`,
    [uuidv4(), f.entityId, VENDOR, f.userId]
  );
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'C-922', 'Synthetic receiver SA', $3, 'rfc', 'MXN', $4)`,
    [uuidv4(), f.entityId, CUSTOMER, f.userId]
  );
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('migration 376 loads the two decrees, and the end the DOF gives them', () => {
  it('northern 0.0800 to 2026-12-31 and repealed from 2027-01-01; southern only from 2021-01-01', async () => {
    const at = async (key: string, day: string) => {
      const r = await findLegalParameterAt('MX', key, day);
      return r && `${r.effectiveFrom} ${r.value}`;
    };
    expect(await at('vat.border_rate.northern', '2026-12-31')).toBe('2019-01-01 0.0800');
    expect(await at('vat.border_rate.northern', '2027-01-01')).toBe('2027-01-01 null');
    expect((await findLegalParameterAt('MX', 'vat.border_rate.southern', '2027-06-30'))?.sourceUrl).toBe(DOF_2025);
    expect(await at('vat.border_rate.southern', '2020-12-31')).toBeNull();
    expect(await at('vat.border_rate.southern', '2021-01-01')).toBe('2021-01-01 0.0800');
  });
});

describe('a received CFDI at 8 % at the door', () => {
  it('of 2026-03-10 posts its 10,800.00 with the 800.00 of VAT', async () => {
    const { id, run } = await postReceived('2026-03-10');
    await run;
    const lines = await query<{ debit: string }>(
      `SELECT l.debit_amount::text AS debit FROM pre_registrations p
         JOIN journal_entry_lines l ON l.journal_entry_id = p.journal_entry_id
        WHERE p.id = $1 AND p.entity_id = $2 AND l.debit_amount > 0 ORDER BY l.debit_amount`,
      [id, f.entityId]
    );
    expect(lines.rows.map((r) => Number(r.debit).toFixed(2))).toEqual(['800.00', '10000.00']);
  });

  it('of 2027-01-15 is refused by key, naming the end of the decree, and the inbox records why', async () => {
    const { id, run } = await postReceived('2027-01-15');
    const e = await refusal(run);
    expect(e.code).toBe('BORDER_RATE_NOT_IN_FORCE');
    expect(e.messageKey?.params).toMatchObject({ date: '2027-01-15', gap: 'ended', ended: '2026-12-31', source: DOF_2025 });
    const after = await query<{ error_message: string; journal_entry_id: string | null }>(
      `SELECT error_message, journal_entry_id FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId]
    );
    expect(after.rows[0].error_message).toContain('2026-12-31');
    expect(after.rows[0].journal_entry_id).toBeNull();
  });
});

describe('an issued CFDI at 8 % is a sale of the entity in its declared region', () => {
  it('refused by key while no region is declared; posted once the northern region is declared from 2026-01-01', async () => {
    const uuid = uuidv4().toUpperCase();
    await svc.processXMLUpload(f.entityId, xml(uuid, '2026-03-10', true), 'manual_upload', f.userId);
    const post = () => svc.postIssuedCfdiByHand({ entityId: f.entityId, cfdiUuid: uuid, userId: f.userId, revenueAccountId: f.cuentas['4100'] });
    expect((await refusal(post())).messageKey).toEqual({
      key: 'error.BORDER_REGION_NOT_DECLARED', params: { date: '2026-03-10', declared: 'undeclared', from: '' },
    });

    const declared = await declareBorderRegion(
      f.entityId, f.tenantId, { region: 'northern', from: '2026-01-01', evidence: 'Aviso sintetico SYN-0001' },
      { userId: f.userId, tenantId: f.tenantId, reason: 'MNE-001-922 test' }
    );
    expect(declared).toEqual({ border_region: 'northern', border_region_from: '2026-01-01', border_region_evidence: 'Aviso sintetico SYN-0001' });
    const audit = await query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_log WHERE legal_entity_id = $1 AND entity_type = 'legal_entities'
          AND new_values->>'border_region' = 'northern'`, [f.entityId]
    );
    expect(audit.rows[0].n).toBe(1);

    const posted = await post();
    expect(posted.invoice).toBeTruthy();
  });

  it('a northern or southern declaration needs its evidence, and the schema refuses a region without its date', async () => {
    const e = await refusal(declareBorderRegion(f.entityId, f.tenantId, { region: 'southern', from: '2026-01-01' }, { userId: f.userId, tenantId: f.tenantId }));
    expect(e.messageKey).toEqual({ key: 'error.VALIDATION_ERROR.border_region.evidence', params: { region: 'southern' } });
    await expect(
      query(`UPDATE legal_entities SET border_region = 'southern', border_region_from = NULL WHERE id = $1 AND tenant_id = $2`, [f.entityId, f.tenantId])
    ).rejects.toThrow(/legal_entities_border_region_declared_check/);
  });
});

describe('an extension loaded from the DOF', () => {
  it('lets the received CFDI of 2027-01-15 be classified (synthetic extension to 2027-12-31)', async () => {
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'MX' AND key = 'vat.border_rate.northern' AND effective_from = '2027-01-01' AND value IS NULL`);
    await query(
      `INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
       VALUES ('MX', 'vat.border_rate.northern', '2028-01-01', NULL, 'rate', 'https://example.invalid/mne-001-922-synthetic', 'MNE-001-922 test: a synthetic extension, not law.')`
    );
    const c = await classifyXml(xml(uuidv4().toUpperCase(), '2027-01-15'), {
      entityId: f.entityId, entityRfc: OWN, satStatus: 'vigente', vendorExists: true, periodOpen: true,
    });
    expect(c.facts.ivaTrasladado8).toBe(800);
  });
});
