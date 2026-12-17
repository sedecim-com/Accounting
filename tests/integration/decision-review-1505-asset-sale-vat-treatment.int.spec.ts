import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { restoreDisposedAsset } from '../../src/services/assets/asset-restore.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveDraft, type DraftPayload, type Reviewer } from '../../src/ai/draft-service.js';
import { buildIvaWorkpaper, type IvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import type { AgentContext } from '../../src/ai/context.js';
import type { AppError, KeyedText } from '../../src/utils/errors.js';
import { t } from '../../src/i18n/index.js';

/**
 * Decision review #1505 · AN ASSET SOLD WITH --proceeds ON MEXICAN BOOKS DECLARES ITS VAT TREATMENT.
 *
 * `asset dispose --proceeds` books no VAT. A company's sale of a used movable
 * is taxed: LIVA art. 9o. exempts «Bienes muebles usados, a excepción de los
 * enajenados por empresas» (fr. IV), and art. 1o. sets the rate at 16 %. Only
 * the land (fr. I) and a building used as a dwelling (fr. II) are exempt. So on
 * Mexican books --proceeds needs a declared treatment: exempt_land,
 * exempt_housing, or cfdi_to_follow, whose sale the IVA workpaper of its month
 * names, with its VAT pending, until its CFDI is linked to the disposal.
 *
 * THE FIGURES, BY HAND. A van of 300,000.00 at 10 months = 30,000.00 a month;
 * January to May posted = 150,000.00; book value 150,000.00. Sold on 2026-06-15
 * for 50,000.00 without VAT: 50,000.00 − 150,000.00 = −100,000.00 of loss.
 *   DR 1111 50,000.00 · DR 1290 150,000.00 · DR 6330 100,000.00 · CR 1230 300,000.00
 * Its VAT, still to be invoiced: 50,000.00 × 16 % = 8,000.00.
 */

const SOLD = 'Sold to a synthetic buyer';
const OWN_RFC = 'XAXX010101000';
const svc = new PreRegistrationService();
let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
type Asset = { id: string; asset_number: string };
let van: Asset;
let lot: Asset;
let spare: Asset;
let vanDraft: string;

async function register(name: string, category: string, cost: string, months: number): Promise<Asset> {
  const c = await query<{ id: string }>(`SELECT id FROM asset_categories WHERE entity_id = $1 AND name = $2`, [f.entityId, category]);
  return crearActivo(
    f.entityId,
    {
      asset_name: name, category_id: c.rows[0].id, acquisition_date: '2026-01-08', acquisition_cost: cost,
      useful_life_months: months, contabilizacion: 'ya_contabilizado',
    },
    f.userId
  );
}

const refusal = async (act: Promise<unknown>): Promise<KeyedText> => ((await act.catch((e: unknown) => e)) as AppError).messageKey as KeyedText;
const drafts = async (): Promise<number> =>
  (await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ai_drafts WHERE entity_id = $1 AND ai_model = 'mnemosine/asset-disposal'`, [f.entityId]
  )).rows[0].n;
const stored = async (draftId: string): Promise<DraftPayload & { sale?: Record<string, string> }> =>
  (await query<{ payload: DraftPayload & { sale?: Record<string, string> } }>(
    'SELECT payload FROM ai_drafts WHERE id = $1 AND entity_id = $2', [draftId, f.entityId]
  )).rows[0].payload;
const paper = (month: number, client?: import('pg').PoolClient): Promise<IvaWorkpaper> =>
  buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month, client });
const awaiting = (p: IvaWorkpaper) => p.findings.filter((h) => h.codigo === 'IVA-WP-ASSET-SALE-AWAITS-CFDI');

/** An issued CFDI of the van: 50,000.00 + 8,000.00 of VAT, PUE. */
function cfdiOfSale(uuid: string): string {
  const vat = '<cfdi:Traslados><cfdi:Traslado Base="50000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="8000.00"/></cfdi:Traslados>';
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" ' +
    `Serie="AF" Folio="${uuid.slice(0, 8)}" Fecha="2026-06-16T10:00:00" FormaPago="03" MetodoPago="PUE" ` +
    'TipoDeComprobante="I" Moneda="MXN" SubTotal="50000.00" Total="58000.00" LugarExpedicion="06600">' +
    `<cfdi:Emisor Rfc="${OWN_RFC}" Nombre="Synthetic seller SA" RegimenFiscal="601"/>` +
    '<cfdi:Receptor Rfc="SIN060101AB1" Nombre="Synthetic buyer SA" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>' +
    '<cfdi:Conceptos><cfdi:Concepto ClaveProdServ="25101500" ClaveUnidad="H87" Unidad="Pieza" Descripcion="Camioneta usada sintetica" ' +
    `Cantidad="1" ValorUnitario="50000.00" Importe="50000.00" ObjetoImp="02"><cfdi:Impuestos>${vat}</cfdi:Impuestos></cfdi:Concepto></cfdi:Conceptos>` +
    `<cfdi:Impuestos TotalImpuestosTrasladados="8000.00">${vat}</cfdi:Impuestos>` +
    `<cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="2026-06-16T10:05:00" ` +
    'RfcProvCertif="SAT970701NN3" SelloCFD="selloCFD" NoCertificadoSAT="30001000000500000001" SelloSAT="selloSAT"/></cfdi:Complemento>' +
    '</cfdi:Comprobante>';
}

beforeAll(async () => {
  f = await crearInquilino('Decision review 1505 asset sale VAT');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  ctx = { tenantId: f.tenantId, entityId: f.entityId, entityName: 'DR-1505', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: OWN_RFC };
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  reviewer = { userId: f.userId, email };
  van = await register('Synthetic van', 'Equipo de Transporte', '300000.00', 10);
  lot = await register('Synthetic lot', 'Edificios y Construcciones', '300000.00', 240);
  spare = await register('Synthetic spare van', 'Equipo de Transporte', '300000.00', 10);
  for (const m of [1, 2, 3, 4, 5]) await runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('asset dispose --proceeds on Mexican books asks for the VAT treatment', () => {
  it('ACCEPTANCE: with no treatment the sale is refused, naming LIVA art. 9o. fr. IV, and nothing is written', async () => {
    const before = await drafts();
    const said = await refusal(disposeAsset(f.entityId, van.asset_number, '2026-06-15', SOLD, f.userId, { proceeds: '50000.00', proceedsAccount: '1111' }));
    expect(said).toEqual({ key: 'error.VALIDATION_ERROR.asset.dispose_vat_treatment_required', params: { asset: van.asset_number } });
    expect(t(said.key as never, said.params, 'en')).toContain('LIVA art. 9o. fr. IV');
    expect(t(said.key as never, said.params, 'es')).toContain('LIVA art. 9o. fr. IV');
    expect(await drafts()).toBe(before);
  });

  it('a treatment that is not one, or one with nothing to apply to, is refused by key', async () => {
    expect(await refusal(disposeAsset(f.entityId, van.asset_number, '2026-06-15', SOLD, f.userId, {
      proceeds: '50000.00', proceedsAccount: '1111', vatTreatment: 'exempt',
    }))).toEqual({ key: 'error.VALIDATION_ERROR.asset.dispose_vat_treatment_invalid', params: { asset: van.asset_number, treatment: 'exempt' } });
    expect(await refusal(disposeAsset(f.entityId, van.asset_number, '2026-06-15', SOLD, f.userId, { vatTreatment: 'cfdi_to_follow' })))
      .toEqual({ key: 'error.VALIDATION_ERROR.asset.dispose_vat_treatment_unused', params: { asset: van.asset_number, treatment: 'cfdi_to_follow', reason: 'no_sale' } });
  });

  it('ACCEPTANCE: exempt_land leaves a draft with no VAT and records the treatment in its payload', async () => {
    const d = await disposeAsset(f.entityId, lot.asset_number, '2026-06-15', SOLD, f.userId, {
      proceeds: '50000.00', proceedsAccount: '1111', vatTreatment: 'exempt_land',
    });
    expect(d).toMatchObject({ proceeds: '50000.00', vat: '0.00', vat_account: null, cfdi: null, vat_treatment: 'exempt_land' });
    const payload = await stored(d.draft_id);
    expect(payload.sale).toEqual({ proceeds: '50000.00', account_code: '1111', vat_treatment: 'exempt_land' });
    expect(payload.lines.map((l) => l.account_code)).not.toContain('2120');
    expect(awaiting(await paper(6)).map((h) => h.documentNumber)).not.toContain(lot.asset_number);
  }, 120_000);

  it('ACCEPTANCE: cfdi_to_follow is named in the IVA workpaper of June, 50,000.00 with 8,000.00 of VAT pending, until its CFDI is linked', async () => {
    const d = await disposeAsset(f.entityId, van.asset_number, '2026-06-15', SOLD, f.userId, {
      proceeds: '50000.00', proceedsAccount: '1111', vatTreatment: 'cfdi_to_follow',
    });
    vanDraft = d.draft_id;
    expect(d).toMatchObject({ book_value: '150000.00', proceeds: '50000.00', vat: '0.00', gain_loss: '-100000.00', vat_treatment: 'cfdi_to_follow' });
    expect((await stored(d.draft_id)).sale).toEqual({ proceeds: '50000.00', account_code: '1111', vat_treatment: 'cfdi_to_follow' });

    const pending = awaiting(await paper(6));
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      severidad: 'bloqueante', documentId: van.id, documentNumber: van.asset_number,
      mensaje: {
        key: 'filing.workpaper.asset_sale.finding_awaiting_cfdi',
        params: { asset: van.asset_number, date: '2026-06-15', proceeds: '50000.00', vat: '8000.00', draft: d.draft_id, status: 'pending_review' },
      },
    });
    expect(textOf(pending[0].mensaje)).toContain('8000.00');

    await approveDraft(ctx, d.draft_id, reviewer);
    const approved = awaiting(await paper(6));
    expect(approved.map((h) => h.documentNumber)).toEqual([van.asset_number]);
    expect((approved[0].mensaje as KeyedText).params).toMatchObject({ proceeds: '50000.00', vat: '8000.00', status: 'approved' });
    expect(awaiting(await paper(7))).toEqual([]);
  }, 180_000);

  it('linked to its CFDI (the door of MNE-001-1061), the sale is no longer named', async () => {
    const uuid = uuidv4().toUpperCase();
    await svc.processXMLUpload(f.entityId, cfdiOfSale(uuid), 'manual_upload', f.userId);
    const linked = await withTransaction(async (client) => {
      const pre = await client.query<{ id: string }>(
        `SELECT p.id FROM pre_registrations p JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = p.entity_id
          WHERE p.entity_id = $1 AND lower(x.cfdi_uuid) = lower($2)`, [f.entityId, uuid]
      );
      const r = await client.query('UPDATE ai_drafts SET pre_registration_id = $1 WHERE id = $2 AND entity_id = $3', [pre.rows[0].id, vanDraft, f.entityId]);
      expect(r.rowCount).toBe(1);
      const p = await paper(6, client);
      throw Object.assign(new Error('rollback'), { found: awaiting(p).length });
    }).catch((e: { found?: number }) => e.found);
    expect(linked).toBe(0);
    expect(awaiting(await paper(6))).toHaveLength(1);
  }, 120_000);

  it('undone with asset restore, the sale is no longer named in June', async () => {
    await restoreDisposedAsset(f.entityId, van.asset_number, 'The buyer backed out', f.userId, { date: '2026-07-10' });
    expect(awaiting(await paper(6))).toEqual([]);
  }, 120_000);
});

describe('an entity that does not keep Mexican books is unaffected', () => {
  it('a US entity sells with --proceeds and no treatment, and a treatment there is refused as unused', async () => {
    const said = await withTransaction(async (client) => {
      await client.query(`UPDATE legal_entities SET incorporation_country = 'US', accounting_standard = 'us_gaap' WHERE id = $1`, [f.entityId]);
      const d = await disposeAsset(f.entityId, spare.asset_number, '2026-06-15', SOLD, f.userId, { proceeds: '50000.00', proceedsAccount: '1111', client });
      const unused = await refusal(disposeAsset(f.entityId, spare.asset_number, '2026-06-15', SOLD, f.userId, {
        proceeds: '50000.00', proceedsAccount: '1111', vatTreatment: 'exempt_land', client,
      }));
      throw Object.assign(new Error('rollback'), { said: { d, unused } });
    }).catch((e: { said?: { d: { vat: string; vat_treatment: string | null }; unused: KeyedText } }) => e.said);
    expect(said?.d).toMatchObject({ vat: '0.00', vat_treatment: null });
    // The treatment is judged before the open draft the first call left, so the refusal is the treatment's.
    expect(said?.unused).toEqual({
      key: 'error.VALIDATION_ERROR.asset.dispose_vat_treatment_unused', params: { asset: spare.asset_number, treatment: 'exempt_land', reason: 'not_mexican' },
    });
  }, 120_000);
});

function textOf(m: string | KeyedText): string {
  return typeof m === 'string' ? m : t(m.key as never, m.params as never, 'en');
}
