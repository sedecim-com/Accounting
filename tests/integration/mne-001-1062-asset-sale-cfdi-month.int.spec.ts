import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { applySaleCfdi } from '../../src/services/assets/asset-sale-cfdi.js';
import { restoreDisposedAsset } from '../../src/services/assets/asset-restore.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import { buildIvaWorkpaper, type IvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';

/**
 * MNE-001-1062 (#1069) · THE IVA WORKPAPER NAMES AN ASSET SALE WHOSE CFDI IS
 * DATED IN ANOTHER MONTH THAN ITS DISPOSAL ENTRY.
 *
 * The paper counts the VAT of the sale in the month its entry credits 2120.
 * Nothing compared that month with the CFDI's Fecha, so a disposal dated in
 * another month moved the VAT in silence. The VAT is caused when the price is
 * collected (LIVA arts. 1o.-B and 11), which neither date proves, so the paper
 * keeps the figure and names the two dates for a person to check.
 *
 * THE FIGURES, BY HAND. Every asset costs 120,000.00 at 12 months; January to
 * March are posted. April's disposals, each sale at 16 % but the exempt one:
 *   early:  CFDI of 2026-03-31 23:30, 100,000.00 + 16,000.00, disposed on 2026-04-10 → named.
 *   same:   CFDI of 2026-04-30 23:30,  50,000.00 +  8,000.00, disposed on 2026-04-11 → not named.
 *   late:   sold on 2026-04-12 by --proceeds, 25,000.00; its CFDI of 2026-05-02,
 *           + 4,000.00, linked by `asset sale apply` → named.
 *   exempt: CFDI of 2026-03-20, 10,000.00 + 0.00, disposed on 2026-04-13 → no VAT to move, not named.
 *   April at 16 %: base 175,000.00, VAT 28,000.00, exact against 2120. March and May: 0.00.
 */

const CODE = 'IVA-WP-ASSET-SALE-CFDI-OTHER-MONTH';
const OWN_RFC = 'XAXX010101000';
const svc = new PreRegistrationService();
type Asset = { id: string; asset_number: string };
let f: Fixture;
let ctx: AgentContext;
let email: string;
const assets = {} as Record<'early' | 'same' | 'late' | 'exempt', Asset>;
const cfdis = {} as Record<keyof typeof assets, string>;

/** Uploads an income CFDI the entity issues, PUE: at 16 %, or exempt when `vat` is null. */
async function issue(issuedAt: string, price: string, vat: string | null, total: string): Promise<string> {
  const uuid = uuidv4().toUpperCase();
  const tax = '<cfdi:Traslados>' + (vat === null
    ? `<cfdi:Traslado Base="${price}" Impuesto="002" TipoFactor="Exento"/>`
    : `<cfdi:Traslado Base="${price}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${vat}"/>`) + '</cfdi:Traslados>';
  const xml = '<?xml version="1.0" encoding="UTF-8"?>' +
    '<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" ' +
    `Serie="AF" Folio="${uuid.slice(0, 8)}" Fecha="${issuedAt}" FormaPago="03" MetodoPago="PUE" ` +
    `TipoDeComprobante="I" Moneda="MXN" SubTotal="${price}" Total="${total}" LugarExpedicion="06600">` +
    `<cfdi:Emisor Rfc="${OWN_RFC}" Nombre="Synthetic seller SA" RegimenFiscal="601"/>` +
    '<cfdi:Receptor Rfc="SIN060101AB1" Nombre="Synthetic buyer SA" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>' +
    '<cfdi:Conceptos><cfdi:Concepto ClaveProdServ="25101500" ClaveUnidad="H87" Unidad="Pieza" Descripcion="Activo usado sintetico" ' +
    `Cantidad="1" ValorUnitario="${price}" Importe="${price}" ObjetoImp="02"><cfdi:Impuestos>${tax}</cfdi:Impuestos></cfdi:Concepto></cfdi:Conceptos>` +
    `<cfdi:Impuestos${vat === null ? '' : ` TotalImpuestosTrasladados="${vat}"`}>${tax}</cfdi:Impuestos>` +
    `<cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="${issuedAt}" ` +
    'RfcProvCertif="SAT970701NN3" SelloCFD="selloCFD" NoCertificadoSAT="30001000000500000001" SelloSAT="selloSAT"/></cfdi:Complemento>' +
    '</cfdi:Comprobante>';
  await svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
  return uuid;
}

async function sell(a: Asset, date: string, sale: Parameters<typeof disposeAsset>[5]): Promise<void> {
  const d = await disposeAsset(f.entityId, a.asset_number, date, 'Sold to a synthetic buyer', f.userId, { proceedsAccount: '1111', ...sale });
  await approveDraft(ctx, d.draft_id, { userId: f.userId, email });
}

const paper = (month: number): Promise<IvaWorkpaper> => buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month });
const codes = (p: IvaWorkpaper): string[] => p.findings.map((h) => h.codigo);
const named = (p: IvaWorkpaper) => p.findings.filter((h) => h.codigo === CODE);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1062 asset sale CFDI month');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  ctx = { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1062', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: OWN_RFC };
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  const transport = await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Transporte'`, [f.entityId]
  );
  for (const name of ['early', 'same', 'late', 'exempt'] as const) {
    assets[name] = await crearActivo(
      f.entityId,
      {
        asset_name: `Synthetic van, ${name}`, category_id: transport.rows[0].id, acquisition_date: '2026-01-05',
        acquisition_cost: '120000.00', useful_life_months: 12, contabilizacion: 'ya_contabilizado',
      },
      f.userId
    );
  }
  for (const m of [1, 2, 3]) await runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);

  cfdis.early = await issue('2026-03-31T23:30:00', '100000.00', '16000.00', '116000.00');
  cfdis.same = await issue('2026-04-30T23:30:00', '50000.00', '8000.00', '58000.00');
  cfdis.late = await issue('2026-05-02T10:00:00', '25000.00', '4000.00', '29000.00');
  cfdis.exempt = await issue('2026-03-20T10:00:00', '10000.00', null, '10000.00');
  await sell(assets.early, '2026-04-10', { cfdi: cfdis.early });
  await sell(assets.same, '2026-04-11', { cfdi: cfdis.same });
  await sell(assets.late, '2026-04-12', { proceeds: '25000.00', vatTreatment: 'cfdi_to_follow' });
  await applySaleCfdi(f.entityId, assets.late.asset_number, cfdis.late, 'The invoice of the sale was issued', f.userId);
  await sell(assets.exempt, '2026-04-13', { cfdi: cfdis.exempt });
}, 300_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('an asset sale whose CFDI is dated in another month than its disposal entry', () => {
  it('April counts the VAT as before, and names the two sales whose CFDI is of March and of May', async () => {
    const april = await paper(4);
    expect(april.figures.charged.tasa16).toEqual({ base: '175000.0000', iva: '28000.0000' });
    expect(april.ledger.iva_trasladado).toBe('-28000.0000');
    expect(codes(april)).not.toContain('IVA-WP-CHARGED-VS-LEDGER');

    const key = 'filing.workpaper.asset_sale.finding_cfdi_other_month';
    expect(named(april)).toMatchObject([
      {
        severidad: 'aviso', documentId: assets.early.id, documentNumber: assets.early.asset_number,
        mensaje: { key, params: { asset: assets.early.asset_number, cfdi: cfdis.early, cfdi_date: '2026-03-31', sale_date: '2026-04-10', vat: '16000.00' } },
      },
      {
        severidad: 'aviso', documentId: assets.late.id, documentNumber: assets.late.asset_number,
        mensaje: { key, params: { asset: assets.late.asset_number, cfdi: cfdis.late, cfdi_date: '2026-05-02', sale_date: '2026-04-12', vat: '4000.00' } },
      },
    ]);
  }, 120_000);

  it('the month of the CFDI alone counts nothing and names nothing', async () => {
    for (const p of [await paper(3), await paper(5)]) {
      expect(p.figures.charged.tasa16.iva).toBe('0.0000');
      expect(named(p)).toEqual([]);
    }
  }, 120_000);

  it('restored in May: April still counts and names it, and May names only the restore', async () => {
    await restoreDisposedAsset(f.entityId, assets.early.asset_number, 'Booked on the wrong day', f.userId, { date: '2026-05-10' });
    expect(named(await paper(4)).map((h) => h.documentId)).toEqual([assets.early.id, assets.late.id]);
    const may = await paper(5);
    expect(named(may)).toEqual([]);
    expect(codes(may)).toContain('IVA-WP-ASSET-RESTORE-VAT-KEPT');
  }, 120_000);
});
