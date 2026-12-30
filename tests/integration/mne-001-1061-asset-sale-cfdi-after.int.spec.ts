import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearGrupoDeCotejo } from '../../src/services/banking/match-service.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { restoreDisposedAsset } from '../../src/services/assets/asset-restore.js';
import { applySaleCfdi } from '../../src/services/assets/asset-sale-cfdi.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { approveDraft, type Reviewer } from '../../src/ai/draft-service.js';
import { buildIvaWorkpaper, type IvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import type { AgentContext } from '../../src/ai/context.js';
import type { AppError } from '../../src/utils/errors.js';

/**
 * MNE-001-1061 (#1069) · A SALE APPROVED WITH --proceeds BEFORE ITS CFDI CAME
 * TAKES IT AFTERWARDS, AND cfdi post DOES NOT BOOK IT TWICE.
 *
 * THE FIGURES, BY HAND. A van of 300,000.00 at 10 months = 30,000.00 a month;
 * January to May posted = 150,000.00; book value 150,000.00. Sold on 2026-06-15
 * for 50,000.00 with --vat-treatment cfdi_to_follow and approved:
 *   DR 1111 50,000.00 · DR 1290 150,000.00 · DR 6330 100,000.00 · CR 1230 300,000.00
 * Then its CFDI is issued: PUE, 50,000.00 + 16 % = 8,000.00 → 58,000.00.
 *
 * Before the door, `cfdi post` took that CFDI as a customer invoice: DR 1111
 * 58,000.00 · CR 4100 50,000.00 · CR 2120 8,000.00, so the sale reached the
 * books twice (the 50,000.00 in 1111 and in 4100 a second time). With
 * `asset sale apply` the CFDI is the sale's: DR 1111 8,000.00 · CR 2120
 * 8,000.00 on 2026-06-15, and 1111 holds 58,000.00, 2120 8,000.00, 4100 0.00 —
 * what `asset dispose --cfdi-uuid` would have left.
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
let sale: string;
let vatEntryId: string;

/** An issued PUE CFDI: `price` + 16 % of VAT, or exempt when `vat` is null. */
function cfdiOfSale(uuid: string, price = '50000.00', vat: string | null = '8000.00'): string {
  const tax = vat === null
    ? `<cfdi:Traslados><cfdi:Traslado Base="${price}" Impuesto="002" TipoFactor="Exento"/></cfdi:Traslados>`
    : `<cfdi:Traslados><cfdi:Traslado Base="${price}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${vat}"/></cfdi:Traslados>`;
  const total = (Number(price) + Number(vat ?? 0)).toFixed(2);
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" ' +
    `Serie="AF" Folio="${uuid.slice(0, 8)}" Fecha="2026-06-16T10:00:00" FormaPago="03" MetodoPago="PUE" ` +
    `TipoDeComprobante="I" Moneda="MXN" SubTotal="${price}" Total="${total}" LugarExpedicion="06600">` +
    `<cfdi:Emisor Rfc="${OWN_RFC}" Nombre="Synthetic seller SA" RegimenFiscal="601"/>` +
    '<cfdi:Receptor Rfc="SIN060101AB1" Nombre="Synthetic buyer SA" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>' +
    '<cfdi:Conceptos><cfdi:Concepto ClaveProdServ="25101500" ClaveUnidad="H87" Unidad="Pieza" Descripcion="Activo usado sintetico" ' +
    `Cantidad="1" ValorUnitario="${price}" Importe="${price}" ObjetoImp="02"><cfdi:Impuestos>${tax}</cfdi:Impuestos></cfdi:Concepto></cfdi:Conceptos>` +
    `<cfdi:Impuestos${vat === null ? '' : ` TotalImpuestosTrasladados="${vat}"`}>${tax}</cfdi:Impuestos>` +
    `<cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="2026-06-16T10:05:00" ` +
    'RfcProvCertif="SAT970701NN3" SelloCFD="selloCFD" NoCertificadoSAT="30001000000500000001" SelloSAT="selloSAT"/></cfdi:Complemento>' +
    '</cfdi:Comprobante>';
}

async function upload(xml: (uuid: string) => string): Promise<string> {
  const uuid = uuidv4().toUpperCase();
  await svc.processXMLUpload(f.entityId, xml(uuid), 'manual_upload', f.userId);
  return uuid;
}

async function register(name: string, category: string, months: number, acquired = '2026-01-08'): Promise<Asset> {
  const c = await query<{ id: string }>(`SELECT id FROM asset_categories WHERE entity_id = $1 AND name = $2`, [f.entityId, category]);
  return crearActivo(
    f.entityId,
    { asset_name: name, category_id: c.rows[0].id, acquisition_date: acquired, acquisition_cost: '300000.00', useful_life_months: months, contabilizacion: 'ya_contabilizado' },
    f.userId
  );
}

/** Disposes of an asset with --proceeds on 2026-06-15 and approves it. */
async function soldAndApproved(a: Asset, vatTreatment: string, proceedsAccount = '1111'): Promise<void> {
  const d = await disposeAsset(f.entityId, a.asset_number, '2026-06-15', SOLD, f.userId, { proceeds: '50000.00', proceedsAccount, vatTreatment });
  await approveDraft(ctx, d.draft_id, reviewer);
}

const apply = (a: Asset, uuid: string) => applySaleCfdi(f.entityId, a.asset_number, uuid, 'The invoice of the sale was issued', f.userId);
const refusal = async (act: Promise<unknown>) => ((await act.catch((e: unknown) => e)) as AppError).messageKey;
const postByHand = (uuid: string, dryRun = false) =>
  svc.postIssuedCfdiByHand({ entityId: f.entityId, cfdiUuid: uuid, userId: f.userId, revenueAccountId: f.cuentas['4100'], dryRun });
const paper = (month: number): Promise<IvaWorkpaper> => buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month });
const codes = (p: IvaWorkpaper): string[] => p.findings.map((h) => h.codigo);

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
  Object.fromEntries(await Promise.all(['1111', '2120', '4100', '6330'].map(async (c): Promise<[string, string]> => [c, await money(c)])));
const preRegistrationOf = async (uuid: string) =>
  (await query<{ id: string; status: string; result_type: string | null; result_id: string | null }>(
    `SELECT p.id, p.status, p.result_type, p.result_id::text
       FROM pre_registrations p JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = p.entity_id
      WHERE p.entity_id = $1 AND lower(x.cfdi_uuid) = lower($2)`,
    [f.entityId, uuid]
  )).rows[0];
const entries = async () => (await query<{ n: number }>(`SELECT count(*)::int AS n FROM journal_entries WHERE entity_id = $1`, [f.entityId])).rows[0].n;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1061 asset sale CFDI after');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  ctx = { tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-1061', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: OWN_RFC };
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  reviewer = { userId: f.userId, email };
  van = await register('Synthetic van', 'Equipo de Transporte', 10);
  lot = await register('Synthetic lot', 'Edificios y Construcciones', 240);
  for (const m of [1, 2, 3, 4, 5]) await runMonthlyDepreciation(f.entityId, f.periodos[m], f.userId);
  // The buyer is a customer, so nothing but the link stops `cfdi post` from taking the CFDI as an invoice.
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, payment_terms, currency_code, created_by)
     VALUES ($1, $2, 'C-1061', 'Synthetic buyer SA', 'SIN060101AB1', 'rfc', 'Net 30', 'MXN', $3)`,
    [uuidv4(), f.entityId, f.userId]
  );
  await soldAndApproved(van, 'cfdi_to_follow');
  sale = await upload((uuid) => cfdiOfSale(uuid));
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('asset sale apply: the CFDI of an approved sale is linked to it, and its VAT is booked once', () => {
  it('ACCEPTANCE: the CFDI posts DR 1111 8,000.00 · CR 2120 8,000.00 on the day of the sale; 4100 stays at 0.00', async () => {
    expect(await ledger()).toEqual({ 1111: '50000.00', 2120: '0.00', 4100: '0.00', 6330: '100000.00' });
    // The reproduction: unlinked, cfdi post would credit 4100 with the 50,000.00 the disposal already booked.
    const twice = await postByHand(sale, true);
    expect(twice.lines.filter((l) => l.accountCode === '4100').map((l) => l.credit)).toEqual(['50000.0000']);
    const r = await apply(van, sale);
    expect(r).toMatchObject({
      asset_number: van.asset_number, cfdi: sale, date: '2026-06-15', proceeds: '50000.00', proceeds_account: '1111',
      vat: '8000.00', vat_account: '2120',
    });
    vatEntryId = r.vat_entry_id!;
    const lines = (await query<{ code: string; debit: string | null; credit: string | null; entry_date: string; source_type: string }>(
      `SELECT a.code, l.debit_amount::text AS debit, l.credit_amount::text AS credit, je.entry_date::text, je.source_type
         FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
        WHERE je.id = $1 AND je.entity_id = $2 AND je.status = 'posted' ORDER BY a.code`,
      [vatEntryId, f.entityId]
    )).rows;
    expect(lines).toEqual([
      { code: '1111', debit: '8000.0000', credit: null, entry_date: '2026-06-15', source_type: 'asset_sale_vat' },
      { code: '2120', debit: null, credit: '8000.0000', entry_date: '2026-06-15', source_type: 'asset_sale_vat' },
    ]);
    expect(await ledger()).toEqual({ 1111: '58000.00', 2120: '-8000.00', 4100: '0.00', 6330: '100000.00' });
    const pre = await preRegistrationOf(sale);
    expect(pre).toMatchObject({ status: 'completed', result_type: 'asset_disposal', result_id: van.id });
    expect((await query(
      `SELECT 1 FROM ai_drafts WHERE entity_id = $1 AND pre_registration_id = $2 AND status = 'approved' AND ai_model = 'mnemosine/asset-disposal'`,
      [f.entityId, pre.id]
    )).rowCount).toBe(1);
  }, 120_000);

  it('ACCEPTANCE: cfdi post refuses the CFDI, naming the asset, and the sale stays once in the books', async () => {
    expect(await refusal(postByHand(sale))).toEqual({ key: 'error.ISSUED_CFDI_NOT_OPEN.asset_disposal', params: { uuid: sale, asset: van.asset_number } });
    expect((await query(`SELECT 1 FROM invoices WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2)`, [f.entityId, sale])).rowCount).toBe(0);
    expect(await ledger()).toEqual({ 1111: '58000.00', 2120: '-8000.00', 4100: '0.00', 6330: '100000.00' });
    const before = await entries();
    expect(await refusal(apply(van, sale))).toEqual({
      key: 'error.VALIDATION_ERROR.asset.sale_apply_linked', params: { asset: van.asset_number, cfdi: sale },
    });
    expect(await entries()).toBe(before);
  }, 120_000);

  it('the IVA workpaper of June no longer waits: 50,000.00 at 16 % with 8,000.00 of VAT, tied to 2120', async () => {
    const p = await paper(6);
    expect(codes(p)).not.toContain('IVA-WP-ASSET-SALE-AWAITS-CFDI');
    expect(codes(p)).not.toContain('IVA-WP-CHARGED-VS-LEDGER');
    expect(p.ledger.iva_trasladado).toBe('-8000.0000');
    expect(p.figures.charged.tasa16).toEqual({ base: '50000.0000', iva: '8000.0000' });
    const line = p.contributions.charged.find((c) => c.documentId === van.id);
    expect(line).toMatchObject({ documentKind: 'asset_sale', documentNumber: `${van.asset_number} (CFDI ${sale})` });
    expect(line?.entryIds).toHaveLength(2);
    expect(line?.entryIds).toContain(vatEntryId);
  }, 120_000);

  it('the VAT entry is not reversed alone while the asset stays disposed', async () => {
    const number = (await query<{ entry_number: string }>(`SELECT entry_number FROM journal_entries WHERE id = $1 AND entity_id = $2`, [vatEntryId, f.entityId])).rows[0].entry_number;
    expect(await refusal(reverseJournalEntry(vatEntryId, f.userId, { reason: 'Wrong VAT' }))).toEqual({
      key: 'error.ASSET_DISPOSAL_NOT_REVERSIBLE.sale_vat', params: { entry: number, asset: van.asset_number },
    });
    expect(await ledger()).toEqual({ 1111: '58000.00', 2120: '-8000.00', 4100: '0.00', 6330: '100000.00' });
  }, 120_000);

  it('asset restore reverses the VAT with the sale and opens the CFDI again', async () => {
    const r = await restoreDisposedAsset(f.entityId, van.asset_number, 'The buyer backed out', f.userId, { date: '2026-07-10' });
    expect(r).toMatchObject({ status: 'active', proceeds: '50000.00', cfdi: sale });
    expect(await ledger()).toEqual({ 1111: '0.00', 2120: '0.00', 4100: '0.00', 6330: '0.00' });
    expect((await query(`SELECT reversed_by_entry_id FROM journal_entries WHERE id = $1 AND entity_id = $2 AND reversed_by_entry_id IS NOT NULL`, [vatEntryId, f.entityId])).rowCount).toBe(1);
    expect(await preRegistrationOf(sale)).toMatchObject({ status: 'draft', result_type: null, result_id: null });
  }, 180_000);
});

describe('the refusals of asset sale apply, by key, writing nothing', () => {
  it('an asset with no approved sale, a CFDI of another price, and one that contradicts the declared treatment', async () => {
    const before = await entries();
    const other = await upload((uuid) => cfdiOfSale(uuid, '45000.00', '7200.00'));
    expect(await refusal(apply(van, other))).toEqual({
      key: 'error.VALIDATION_ERROR.asset.sale_apply_not_sold', params: { asset: van.asset_number, status: 'active' },
    });
    await soldAndApproved(lot, 'exempt_land');
    expect(await refusal(apply(lot, other))).toEqual({
      key: 'error.VALIDATION_ERROR.asset.sale_apply_price_differs',
      params: { asset: lot.asset_number, cfdi: other, price: '45000.00', proceeds: '50000.00' },
    });
    const taxed = await upload((uuid) => cfdiOfSale(uuid));
    expect(await refusal(apply(lot, taxed))).toEqual({
      key: 'error.VALIDATION_ERROR.asset.sale_apply_treatment_differs',
      params: { asset: lot.asset_number, cfdi: taxed, treatment: 'exempt_land', vat: '8000.00' },
    });
    expect(await preRegistrationOf(taxed)).toMatchObject({ status: 'draft', result_id: null });
    expect(await entries()).toBe(before + 1);
  }, 180_000);

  it('an exempt sale takes its exempt CFDI with no entry, and cfdi post refuses it as well', async () => {
    const before = await entries();
    const exempt = await upload((uuid) => cfdiOfSale(uuid, '50000.00', null));
    const r = await apply(lot, exempt);
    expect(r).toMatchObject({ vat: '0.00', vat_account: null, vat_entry: null });
    expect(await entries()).toBe(before);
    expect(await refusal(postByHand(exempt))).toEqual({ key: 'error.ISSUED_CFDI_NOT_OPEN.asset_disposal', params: { uuid: exempt, asset: lot.asset_number } });
  }, 120_000);
});

// MNE-001-1047 · RCFF art. 33 A-IV: one deposit of 58,000.00 pays the 50,000.00 of the sale and the 8,000.00 of its VAT.
describe('a sale whose one deposit pays its price and the VAT of its later CFDI', () => {
  it('asset restore is refused naming both entries and the part of the deposit each has; keepMatch leaves 58,000.00 to give back', async () => {
    const [bank, gl, tx] = [uuidv4(), uuidv4(), uuidv4()];
    await query(
      `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
       VALUES ($1,'1111-61','Operativa 1061','asset','current_assets',$2,'debit',$3)`,
      [gl, f.entityId, f.userId]
    );
    await query(
      `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
       VALUES ($1,$2,'Operativa 1061','Banco de prueba',$3,'MXN','checking')`,
      [bank, f.entityId, gl]
    );
    await query(
      `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched)
       VALUES ($1,$2,'2026-06-16',58000,'credit','Deposit',false)`,
      [tx, bank]
    );
    const truck = await register('Synthetic truck', 'Equipo de Transporte', 10, '2026-06-01');
    await soldAndApproved(truck, 'cfdi_to_follow', '1111-61');
    await apply(truck, await upload((uuid) => cfdiOfSale(uuid)));
    const lines = (await query<{ id: string; entry: string; entry_id: string; amount: string }>(
      `SELECT l.id, je.entry_number AS entry, je.id AS entry_id, l.debit_amount::numeric(19,2)::text AS amount
         FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id
        WHERE je.entity_id = $1 AND l.account_id = $2 ORDER BY l.debit_amount DESC`,
      [f.entityId, gl]
    )).rows;
    expect(lines.map((l) => l.amount)).toEqual(['50000.00', '8000.00']);
    const g = await crearGrupoDeCotejo(
      entityScope(f.tenantId, f.entityId), { cuentaId: bank, banco: [tx], libros: lines.map(({ id }) => ({ id })) }, { userId: f.userId }
    );
    const matchOf = new Map(g.cotejos.map((c) => [c.entidadId, c.matchId]));

    const before = await entries();
    const undo = (keepMatch?: boolean) =>
      restoreDisposedAsset(f.entityId, truck.asset_number, 'The buyer backed out', f.userId, { date: '2026-07-10', keepMatch });
    const refused = (await undo().catch((e: unknown) => e)) as AppError;
    expect(refused.messageKey?.key).toBe('error.ENTRY_LINE_RECONCILED.restore');
    // One deposit, two matches: each entry says its part of that ONE movement, and one command undoes both.
    for (const l of lines) {
      expect(refused.message).toContain(
        `${l.entry}, in Operativa 1061, ${l.amount} MXN of the movement 2026-06-16 58000.00 MXN, in one group with another book item (match ${matchOf.get(l.id)})`
      );
    }
    expect(refused.message.match(/2026-06-16 58000\.00 MXN/g)).toHaveLength(2);
    expect(refused.message.match(/match unapply/g)).toHaveLength(1);
    expect(await entries()).toBe(before);

    await undo(true);
    const { rows } = await query(
      `SELECT SUM(l.credit_amount)::numeric(19,2)::text AS back, bool_or(l.is_reconciled) AS sealed
         FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id
        WHERE je.entity_id = $1 AND l.account_id = $2 AND je.is_reversal`,
      [f.entityId, gl]
    );
    expect(rows).toEqual([{ back: '58000.00', sealed: false }]);
    // Each entry's audit row keeps its own part, and the group they share.
    for (const l of lines) {
      const kept = await query<{ kept: unknown }>(
        `SELECT new_values->'matches_kept' AS kept FROM audit_log WHERE legal_entity_id = $1 AND entity_id = $2 AND new_values ? 'matches_kept'`,
        [f.entityId, l.entry_id]
      );
      const group = { id: g.groupId, matches: expect.arrayContaining([...matchOf.values()]), movements: [tx] };
      expect(kept.rows).toEqual([{
        kept: [{ entry: l.entry, bank_account: 'Operativa 1061', amount: l.amount, matched_amount: l.amount, matches: [matchOf.get(l.id)], group }],
      }]);
    }
  }, 180_000);
});
