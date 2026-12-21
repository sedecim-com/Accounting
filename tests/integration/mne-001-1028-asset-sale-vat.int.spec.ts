import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { restoreDisposedAsset } from '../../src/services/assets/asset-restore.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveDraft, canonicalDraftHash, getDraft, type DraftPayload, type Reviewer } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import type { AppError } from '../../src/utils/errors.js';

/**
 * MNE-001-1028 (#1069), part 1 · THE SALE OF AN ASSET AND ITS CFDI, ONCE.
 *
 * `asset dispose --cfdi-uuid <uuid> --proceeds-account <code>` takes the price and
 * the VAT of the sale from the CFDI the entity issued for it (LIVA arts. 1o.,
 * 8o., 9o. fr. IV, 12: a company's used van is taxed at 16 % on the price).
 * The same draft charges what was received, VAT included, credits the VAT to
 * `iva_trasladado` (2120) and books the gain or the loss on the price. The
 * draft is linked to the CFDI's pre-registration, so `cfdi post` cannot book
 * the same sale on 4100 a second time: while the draft waits, and after.
 *
 * THE FIGURES, BY HAND. A van of 300,000.00 at 10 months = 30,000.00 a month;
 * January to May posted = 150,000.00; book value 150,000.00. Sold on
 * 2026-06-15 with a CFDI PUE: 180,000.00 + 16 % = 28,800.00 → 208,800.00.
 *
 *   DR 1111 208,800.00 · DR 1290 150,000.00
 *   CR 1230 300,000.00 · CR 2120 28,800.00 · CR 4330 30,000.00
 *   (358,800.00 = 358,800.00). 4100 stays at 0.00.
 *
 * Restored on 2026-07-10, 1111, 2120 and 4330 are back at 0.00 and the CFDI
 * is open again, to be linked to the next disposal.
 */

const SOLD = 'Sold to a synthetic buyer';
const OWN_RFC = 'XAXX010101000';
const BUYER_RFC = 'SIN060101AB1';
const RECEIVED = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf8');
const svc = new PreRegistrationService();
let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
type Asset = { id: string; asset_number: string };
let van: Asset;
let spare: Asset;
let sale: string;

interface Sale { method?: 'PUE' | 'PPD'; currency?: string; withheld?: string }

/** The CFDI the entity issues for a van: 180,000.00 + 28,800.00 of VAT, less what the buyer withholds. */
function cfdiOfSale(uuid: string, s: Sale = {}): string {
  const vat = '<cfdi:Traslados><cfdi:Traslado Base="180000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="28800.00"/></cfdi:Traslados>';
  const kept = s.withheld ? `<cfdi:Retenciones><cfdi:Retencion Base="180000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.106667" Importe="${s.withheld}"/></cfdi:Retenciones>` : '';
  const total = (208800 - Number(s.withheld ?? 0)).toFixed(2);
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" ' +
    `Serie="AF" Folio="${uuid.slice(0, 8)}" Fecha="2026-06-15T10:00:00" FormaPago="03" MetodoPago="${s.method ?? 'PUE'}" ` +
    `TipoDeComprobante="I" Moneda="${s.currency ?? 'MXN'}"${s.currency ? ' TipoCambio="17.000000"' : ''} SubTotal="180000.00" Total="${total}" LugarExpedicion="06600">` +
    `<cfdi:Emisor Rfc="${OWN_RFC}" Nombre="Synthetic seller SA" RegimenFiscal="601"/>` +
    `<cfdi:Receptor Rfc="${BUYER_RFC}" Nombre="Synthetic buyer SA" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>` +
    '<cfdi:Conceptos><cfdi:Concepto ClaveProdServ="25101500" ClaveUnidad="H87" Unidad="Pieza" Descripcion="Camioneta usada sintetica" ' +
    `Cantidad="1" ValorUnitario="180000.00" Importe="180000.00" ObjetoImp="02"><cfdi:Impuestos>${vat}${kept}</cfdi:Impuestos></cfdi:Concepto></cfdi:Conceptos>` +
    `<cfdi:Impuestos${s.withheld ? ` TotalImpuestosRetenidos="${s.withheld}"` : ''} TotalImpuestosTrasladados="28800.00">` +
    `${s.withheld ? `<cfdi:Retenciones><cfdi:Retencion Impuesto="002" Importe="${s.withheld}"/></cfdi:Retenciones>` : ''}${vat}</cfdi:Impuestos>` +
    `<cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="2026-06-15T10:05:00" ` +
    'RfcProvCertif="SAT970701NN3" SelloCFD="selloCFD" NoCertificadoSAT="30001000000500000001" SelloSAT="selloSAT"/></cfdi:Complemento>' +
    '</cfdi:Comprobante>';
}

/** Uploads a CFDI of the entity under a fresh UUID and returns the UUID. */
async function upload(xml: (uuid: string) => string): Promise<string> {
  const uuid = uuidv4().toUpperCase();
  await svc.processXMLUpload(f.entityId, xml(uuid), 'manual_upload', f.userId);
  return uuid;
}

async function register(name: string): Promise<Asset> {
  const transport = await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Transporte'`,
    [f.entityId]
  );
  return crearActivo(
    f.entityId,
    { asset_name: name, category_id: transport.rows[0].id, acquisition_date: '2026-01-08', acquisition_cost: '300000.00', useful_life_months: 10, contabilizacion: 'ya_contabilizado' },
    f.userId
  );
}

const sell = (a: Asset, cfdi: string, more: { proceeds?: string } = {}) =>
  disposeAsset(f.entityId, a.asset_number, '2026-06-15', SOLD, f.userId, { cfdi, proceedsAccount: '1111', ...more });
const refusal = async (act: Promise<unknown>) => ((await act.catch((e: unknown) => e)) as AppError).messageKey;
const postByHand = (uuid: string) => svc.postIssuedCfdiByHand({ entityId: f.entityId, cfdiUuid: uuid, userId: f.userId, revenueAccountId: f.cuentas['4100'] });

/** The lines of a pending disposal draft, as `code debit/credit`, by code; and the CFDI it is linked to. */
async function draftOf(draftId: string): Promise<{ lines: string[]; preRegistration: string | null }> {
  const row = (await query<{ payload: DraftPayload; pre_registration_id: string | null }>(
    `SELECT payload, pre_registration_id FROM ai_drafts WHERE id = $1 AND entity_id = $2 AND ai_model = 'mnemosine/asset-disposal'`,
    [draftId, f.entityId]
  )).rows[0];
  return {
    lines: row.payload.lines.map((l) => `${l.account_code} ${(l.debit ?? 0).toFixed(2)}/${(l.credit ?? 0).toFixed(2)}`).sort(),
    preRegistration: row.pre_registration_id,
  };
}
/** The pre-registration of a CFDI and its document's processing status. */
const preRegistrationOf = async (uuid: string) =>
  (await query<{ id: string; status: string; result_type: string | null; result_id: string | null; journal: boolean; processing: string }>(
    `SELECT p.id, p.status, p.result_type, p.result_id::text, p.journal_entry_id IS NOT NULL AS journal, x.processing_status AS processing
       FROM pre_registrations p JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = p.entity_id
      WHERE p.entity_id = $1 AND lower(x.cfdi_uuid) = lower($2)`,
    [f.entityId, uuid]
  )).rows[0];
/** The ledger balance of an account, debit less credit, over posted entries. */
const money = async (code: string): Promise<string> =>
  Number((await query<{ b: string }>(
    `SELECT COALESCE(SUM(l.debit_amount), 0) - COALESCE(SUM(l.credit_amount), 0) AS b
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status = 'posted'
       JOIN accounts a ON a.id = l.account_id AND a.entity_id = je.entity_id
      WHERE je.entity_id = $1 AND a.code = $2`,
    [f.entityId, code]
  )).rows[0].b).toFixed(2);
const ledger = async (): Promise<Record<string, string>> =>
  Object.fromEntries(await Promise.all(['1111', '2120', '4100', '4330'].map(async (c): Promise<[string, string]> => [c, await money(c)])));
const drafts = async () =>
  (await query<{ n: number }>(`SELECT count(*)::int AS n FROM ai_drafts WHERE entity_id = $1`, [f.entityId])).rows[0].n;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1028 asset sale VAT');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  ctx = { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1028', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: OWN_RFC };
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  reviewer = { userId: f.userId, email };
  van = await register('Synthetic van sold with its CFDI');
  spare = await register('Synthetic spare van');
  for (const m of [1, 2, 3, 4, 5]) await runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);
  sale = await upload((uuid) => cfdiOfSale(uuid));
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('asset dispose --cfdi-uuid: the sale, its VAT and its CFDI, once', () => {
  it('the case: the draft charges 208,800.00 to 1111, credits 28,800.00 to 2120 and 30,000.00 to 4330, linked to the CFDI', async () => {
    const d = await sell(van, sale);
    expect(d).toMatchObject({
      cost: '300000.00', accumulated: '150000.00', book_value: '150000.00', proceeds: '180000.00', vat: '28800.00',
      vat_account: '2120', proceeds_account: '1111', cfdi: sale, gain_loss: '30000.00',
    });
    const draft = await draftOf(d.draft_id);
    expect(draft.lines).toEqual(['1111 208800.00/0.00', '1230 0.00/300000.00', '1290 150000.00/0.00', '2120 0.00/28800.00', '4330 0.00/30000.00']);
    expect(draft.preRegistration).toBe((await preRegistrationOf(sale)).id);

    // While it waits, `cfdi post` cannot book the same sale, and no other disposal can take its CFDI.
    expect(await refusal(postByHand(sale))).toEqual({ key: 'error.ISSUED_CFDI_DRAFT_IN_REVIEW', params: { uuid: sale } });
    expect(await refusal(sell(spare, sale))).toEqual({
      key: 'error.VALIDATION_ERROR.asset.dispose_cfdi_not_open',
      params: { asset: spare.asset_number, cfdi: sale, status: 'draft', draft: d.draft_id },
    });
  }, 120_000);

  it('approved: 4100 stays at 0.00, 2120 holds the 28,800.00, the CFDI closes as the sale, and cfdi post refuses it', async () => {
    const pending = (await query<{ id: string }>(
      `SELECT id FROM ai_drafts WHERE entity_id = $1 AND status = 'pending_review' AND ai_model = 'mnemosine/asset-disposal'`, [f.entityId]
    )).rows[0].id;
    await approveDraft(ctx, pending, reviewer);
    expect(await ledger()).toEqual({ 1111: '208800.00', 2120: '-28800.00', 4100: '0.00', 4330: '-30000.00' });
    expect((await query(
      `SELECT disposal_amount::text, disposal_method, gain_loss_amount::text FROM fixed_assets WHERE id = $1 AND entity_id = $2`, [van.id, f.entityId]
    )).rows[0]).toEqual({ disposal_amount: '180000.0000', disposal_method: 'sale', gain_loss_amount: '30000.0000' });
    expect(await preRegistrationOf(sale)).toMatchObject({ status: 'completed', result_type: 'asset_disposal', result_id: van.id, journal: true, processing: 'completed' });
    expect((await query(`SELECT 1 FROM invoices WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2)`, [f.entityId, sale])).rowCount).toBe(0);

    // MNE-001-1061: the refusal names the asset whose sale the CFDI is.
    expect(await refusal(postByHand(sale))).toEqual({ key: 'error.ISSUED_CFDI_NOT_OPEN.asset_disposal', params: { uuid: sale, asset: van.asset_number } });
    expect(await refusal(sell(spare, sale))).toEqual({
      key: 'error.VALIDATION_ERROR.asset.dispose_cfdi_not_open',
      params: { asset: spare.asset_number, cfdi: sale, status: 'completed', draft: 'none' },
    });
    expect(await ledger()).toEqual({ 1111: '208800.00', 2120: '-28800.00', 4100: '0.00', 4330: '-30000.00' });
  }, 120_000);

  it('asset restore takes the VAT back with the sale and reopens the CFDI, which the next disposal can take', async () => {
    const r = await restoreDisposedAsset(f.entityId, van.asset_number, 'The buyer backed out', f.userId, { date: '2026-07-10' });
    expect(r).toMatchObject({ status: 'active', proceeds: '180000.00', cfdi: sale });
    expect(await ledger()).toEqual({ 1111: '0.00', 2120: '0.00', 4100: '0.00', 4330: '0.00' });
    expect(await preRegistrationOf(sale)).toMatchObject({ status: 'draft', result_type: null, result_id: null, journal: false, processing: 'pending' });
    // The approved draft still names it: `cfdi post` keeps refusing a CFDI that is a sale of an asset.
    expect(await refusal(postByHand(sale))).toEqual({ key: 'error.ISSUED_CFDI_DRAFT_IN_REVIEW', params: { uuid: sale } });

    await runMonthlyDepreciation(f.entityId, f.periodos[6], f.userId);
    const again = await disposeAsset(f.entityId, van.asset_number, '2026-07-10', SOLD, f.userId, { cfdi: sale, proceedsAccount: '1111' });
    expect(again).toMatchObject({ accumulated: '180000.00', proceeds: '180000.00', vat: '28800.00', gain_loss: '60000.00' });
    expect((await draftOf(again.draft_id)).lines).toEqual(['1111 208800.00/0.00', '1230 0.00/300000.00', '1290 180000.00/0.00', '2120 0.00/28800.00', '4330 0.00/60000.00']);
  }, 180_000);
});

describe('the refusals of --cfdi-uuid, by key, writing nothing', () => {
  it('the CFDI and --proceeds together; a CFDI the entity received', async () => {
    const before = await drafts();
    const other = await upload((uuid) => cfdiOfSale(uuid));
    expect(await refusal(sell(spare, other, { proceeds: '180000.00' }))).toEqual({
      key: 'error.VALIDATION_ERROR.asset.dispose_cfdi_with_proceeds', params: { asset: spare.asset_number, cfdi: other },
    });
    const received = await upload((uuid) => RECEIVED.replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid).replace('Folio="2001"', `Folio="${uuid.slice(0, 8)}"`));
    expect(await refusal(sell(spare, received))).toEqual({
      key: 'error.VALIDATION_ERROR.asset.dispose_cfdi_not_issued', params: { asset: spare.asset_number, cfdi: received },
    });
    expect(await drafts()).toBe(before);
  }, 120_000);

  it('a PPD sale, a CFDI in another currency, and one with taxes other than its VAT', async () => {
    const before = await drafts();
    const cases: Array<[Sale, string, string]> = [
      [{ method: 'PPD' }, 'ppd', 'PPD'],
      [{ currency: 'USD' }, 'currency', 'USD'],
      [{ withheld: '19200.00' }, 'taxes', '189600.00'],
    ];
    for (const [s, reason, detail] of cases) {
      const uuid = await upload((u) => cfdiOfSale(u, s));
      expect(await refusal(sell(spare, uuid)), reason).toEqual({
        key: 'error.VALIDATION_ERROR.asset.dispose_cfdi_unsupported', params: { asset: spare.asset_number, cfdi: uuid, reason, detail },
      });
    }
    expect(await drafts()).toBe(before);
  }, 120_000);

  it('an approval whose correction moves the VAT of the CFDI is refused, and the CFDI stays open', async () => {
    const uuid = await upload((u) => cfdiOfSale(u));
    // June was posted for every asset in use by the test of the restore: the sale is dated in July.
    const d = await disposeAsset(f.entityId, spare.asset_number, '2026-07-10', SOLD, f.userId, { cfdi: uuid, proceedsAccount: '1111' });
    const draft = (await getDraft(ctx, d.draft_id))!;
    const moved = { ...draft.payload, lines: draft.payload.lines.map((l) => (l.account_code === '2120' ? { ...l, account_code: '2125' } : l)) };
    const basedOnHash = canonicalDraftHash(draft.payload, draft.origin);
    expect(await refusal(approveDraft(ctx, d.draft_id, reviewer, 'Moved', undefined, { payload: moved, basedOnHash }))).toEqual({
      key: 'error.VALIDATION_ERROR.asset.dispose_vat_changed', params: { asset: spare.asset_number, vat: '28800.00', account: '2120' },
    });
    expect(await preRegistrationOf(uuid)).toMatchObject({ status: 'draft', result_id: null });
  }, 120_000);
});
