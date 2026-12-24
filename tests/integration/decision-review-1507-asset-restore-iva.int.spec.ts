import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies, resolvePolicy, reopenPolicy } from '../../src/services/policy/policy-service.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { restoreDisposedAsset } from '../../src/services/assets/asset-restore.js';
import { runMonthlyDepreciation } from '../../src/services/assets/depreciation.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import { buildIvaWorkpaper, type IvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import type { KeyedText } from '../../src/utils/errors.js';

// ============================================================
// DECISION REVIEW #1507 · UNDOING AN ASSET SALE DOES NOT LOWER THE VAT OF
// THE MONTH OF THE UNDO WHILE ITS CFDI STAYS VALID (asset_sale_restore_iva)
//
// LIVA arts. 1o.-B and 11: the sale is made, and its VAT caused, when the
// price is collected. LIVA art. 7o.: only a restitution stated in a document
// that names the original CFDI takes it back. CFF art. 32: a declared month is
// amended, not offset in a later one. `asset restore` reverses the whole
// disposal entry and opens the CFDI for another disposal; the IVA paper took
// the VAT out in the month of the restore and counted it again with the
// next disposal.
//
// THE FIGURES, BY HAND.
//   Van A: CFDI of 2026-02-15, 100,000.00 + 16,000.00 PUE. Disposed with it
//   on 2026-02-15, restored on 2026-03-10, and disposed again with the same
//   CFDI on 2026-04-12.
//   Forklift B: CFDI of 2026-02-20, 50,000.00 + 8,000.00 PUE. Disposed with
//   it on 2026-02-20, restored on 2026-03-12, and its CFDI cancelled at the SAT.
//
//   2120 moves: February CR 24,000.00, March DR 24,000.00, April CR 16,000.00.
//
//                    keep_caused (default)   restore_month (before)   sale_month
//   February         24,000.00               24,000.00                0.00
//   March            −8,000.00 (B only)      −24,000.00               0.00
//   April            0.00                    16,000.00                16,000.00
//
// Under keep_caused, A's 16,000.00 is caused once, in February, and neither
// the restore nor the second disposal moves it; B's CFDI is cancelled, so its
// restore takes its 8,000.00 out in March, as the ledger does. Where a paper
// parts from the ledger, the tie-out names the asset and explains the gap.
// ============================================================

const KEY = 'asset_sale_restore_iva';
const OWN_RFC = 'XAXX010101000';
const svc = new PreRegistrationService();
let f: Fixture;
let ctx: AgentContext;
let email: string;
let vanA: { id: string; asset_number: string };
let forkB: { id: string; asset_number: string };
let cfdiA: string;
let cfdiB: string;

/** An income CFDI the entity issues, PUE at 16 %. */
function cfdiOfSale(uuid: string, date: string, price: string, vat: string, total: string): string {
  const tax = `<cfdi:Traslados><cfdi:Traslado Base="${price}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${vat}"/></cfdi:Traslados>`;
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" ' +
    `Serie="AF" Folio="${uuid.slice(0, 8)}" Fecha="${date}T10:00:00" FormaPago="03" MetodoPago="PUE" ` +
    `TipoDeComprobante="I" Moneda="MXN" SubTotal="${price}" Total="${total}" LugarExpedicion="06600">` +
    `<cfdi:Emisor Rfc="${OWN_RFC}" Nombre="Synthetic seller SA" RegimenFiscal="601"/>` +
    '<cfdi:Receptor Rfc="SIN060101AB1" Nombre="Synthetic buyer SA" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>' +
    '<cfdi:Conceptos><cfdi:Concepto ClaveProdServ="25101500" ClaveUnidad="H87" Unidad="Pieza" Descripcion="Activo usado sintetico" ' +
    `Cantidad="1" ValorUnitario="${price}" Importe="${price}" ObjetoImp="02"><cfdi:Impuestos>${tax}</cfdi:Impuestos></cfdi:Concepto></cfdi:Conceptos>` +
    `<cfdi:Impuestos TotalImpuestosTrasladados="${vat}">${tax}</cfdi:Impuestos>` +
    `<cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="${date}T10:05:00" ` +
    'RfcProvCertif="SAT970701NN3" SelloCFD="selloCFD" NoCertificadoSAT="30001000000500000001" SelloSAT="selloSAT"/></cfdi:Complemento>' +
    '</cfdi:Comprobante>';
}

async function asset(name: string, cost: string): Promise<{ id: string; asset_number: string }> {
  const transport = await query<{ id: string }>(
    `SELECT id FROM asset_categories WHERE entity_id = $1 AND name = 'Equipo de Transporte'`, [f.entityId]
  );
  return crearActivo(
    f.entityId,
    {
      asset_name: name, category_id: transport.rows[0].id, acquisition_date: '2026-01-05',
      acquisition_cost: cost, useful_life_months: 12, contabilizacion: 'ya_contabilizado',
    },
    f.userId
  );
}

/** `asset dispose --cfdi-uuid`, approved by a person. */
async function sell(a: { asset_number: string }, date: string, cfdi: string, vat: string): Promise<void> {
  const d = await disposeAsset(f.entityId, a.asset_number, date, 'Sold to a synthetic buyer', f.userId, { cfdi, proceedsAccount: '1111' });
  expect(d.vat).toBe(vat);
  await approveDraft(ctx, d.draft_id, { userId: f.userId, email });
}

const paper = (month: number): Promise<IvaWorkpaper> => buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month });
const lineOf = (p: IvaWorkpaper, a: { id: string }) => p.contributions.charged.filter((c) => c.documentId === a.id);
const codes = (p: IvaWorkpaper): string[] => p.findings.map((h) => h.codigo);
const keyOf = (p: IvaWorkpaper, code: string): string[] =>
  p.findings.filter((h) => h.codigo === code).map((h) => (h.mensaje as KeyedText).key);
const tieOut = (p: IvaWorkpaper): string | undefined =>
  p.findings.find((h) => h.codigo === 'IVA-WP-CHARGED-VS-LEDGER')?.mensaje as string | undefined;
/** The administrator answers the key; a second answer reopens it first, as `pending reopen` does. */
async function answer(value: string, reopen = false): Promise<void> {
  const scope = { tenantId: f.tenantId, entityId: f.entityId };
  if (reopen) await reopenPolicy(scope, KEY, 'it@example.test');
  await resolvePolicy(scope, KEY, value, 'it@example.test');
}

beforeAll(async () => {
  f = await crearInquilino('Decision review 1507 asset restore IVA');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  enterTenant(f.tenantId);
  ctx = {
    tenantId: f.tenantId, entityId: f.entityId, entityName: 'Decision review 1507', currency: 'MXN', country: 'MX',
    accountingStandard: 'mx_nif', taxId: OWN_RFC,
  };
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  vanA = await asset('Synthetic van A, sold, restored and sold again', '120000.00');
  forkB = await asset('Synthetic forklift B, sold, restored and cancelled', '60000.00');
  await runMonthlyDepreciation(f.entityId, f.periodos[1], f.userId);

  cfdiA = uuidv4().toUpperCase();
  cfdiB = uuidv4().toUpperCase();
  await svc.processXMLUpload(f.entityId, cfdiOfSale(cfdiA, '2026-02-15', '100000.00', '16000.00', '116000.00'), 'manual_upload', f.userId);
  await svc.processXMLUpload(f.entityId, cfdiOfSale(cfdiB, '2026-02-20', '50000.00', '8000.00', '58000.00'), 'manual_upload', f.userId);
  // The upload starts the SAT status check without awaiting it. On a slow
  // runner it lands after the UPDATE below and writes B's status back over
  // the 'cancelled' this spec sets, so both checks finish first.
  for (let i = 0; i < 100; i++) {
    const pending = await query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM xml_documents WHERE entity_id = $1 AND cfdi_uuid = ANY($2) AND sat_validated_at IS NULL`,
      [f.entityId, [cfdiA, cfdiB]]
    );
    if (pending.rows[0].n === '0') break;
    await new Promise((r) => setTimeout(r, 100));
  }

  await sell(vanA, '2026-02-15', cfdiA, '16000.00');
  await sell(forkB, '2026-02-20', cfdiB, '8000.00');
  expect((await restoreDisposedAsset(f.entityId, vanA.asset_number, 'Booked on the wrong sale', f.userId, { date: '2026-03-10' })).cfdi).toBe(cfdiA);
  expect((await restoreDisposedAsset(f.entityId, forkB.asset_number, 'The buyer backed out', f.userId, { date: '2026-03-12' })).cfdi).toBe(cfdiB);
  await query(
    `UPDATE xml_documents SET sat_validation_status = 'cancelled' WHERE entity_id = $1 AND cfdi_uuid = $2`,
    [f.entityId, cfdiB]
  );
  await sell(vanA, '2026-04-12', cfdiA, '16000.00');
}, 300_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('asset_sale_restore_iva', () => {
  it('the ledger moves 2120 by every entry, under any answer', async () => {
    const [feb, mar, apr] = [await paper(2), await paper(3), await paper(4)];
    expect([feb.ledger.iva_trasladado, mar.ledger.iva_trasladado, apr.ledger.iva_trasladado])
      .toEqual(['-24000.0000', '24000.0000', '-16000.0000']);
  }, 120_000);

  it('keep_caused, the default: February keeps A\'s 16,000.00, and March and April carry none of it', async () => {
    const [feb, mar, apr] = [await paper(2), await paper(3), await paper(4)];
    expect(feb.figures.charged.tasa16).toEqual({ base: '150000.0000', iva: '24000.0000' });
    expect(lineOf(feb, vanA)).toHaveLength(1);
    expect(tieOut(feb)).toBeUndefined();

    // March: B's CFDI is cancelled, so its restore takes 8,000.00 out; A's stays caused.
    expect(mar.figures.charged.tasa16).toEqual({ base: '-50000.0000', iva: '-8000.0000' });
    expect(lineOf(mar, vanA)).toEqual([]);
    expect(lineOf(mar, forkB)).toMatchObject([{ documentKind: 'asset_sale', breakdown: { tasa16: { iva: '-8000.0000' } } }]);
    expect(keyOf(mar, 'IVA-WP-ASSET-RESTORE-VAT-KEPT')).toEqual(['filing.workpaper.asset_sale.finding_restore_kept']);
    expect(tieOut(mar)).toContain('explican 16000.0000');
    expect(tieOut(mar)).toContain(vanA.asset_number);

    // April: the second disposal of the same CFDI causes nothing again.
    expect(apr.figures.charged.tasa16.iva).toBe('0.0000');
    expect(lineOf(apr, vanA)).toEqual([]);
    expect(keyOf(apr, 'IVA-WP-ASSET-SALE-VAT-ALREADY-CAUSED')).toEqual(['filing.workpaper.asset_sale.finding_already_caused']);
    expect(tieOut(apr)).toContain('explican -16000.0000');
  }, 120_000);

  it('restore_month: the paper follows the ledger, as before the key', async () => {
    await answer('restore_month');
    const [feb, mar, apr] = [await paper(2), await paper(3), await paper(4)];
    expect(feb.figures.charged.tasa16).toEqual({ base: '150000.0000', iva: '24000.0000' });
    expect(mar.figures.charged.tasa16).toEqual({ base: '-150000.0000', iva: '-24000.0000' });
    expect(apr.figures.charged.tasa16).toEqual({ base: '100000.0000', iva: '16000.0000' });
    expect(lineOf(mar, vanA)).toMatchObject([{ breakdown: { tasa16: { iva: '-16000.0000' } } }]);
    for (const p of [feb, mar, apr]) {
      expect(tieOut(p)).toBeUndefined();
      // April counts the second disposal of February's CFDI, and names its date (MNE-001-1062).
      expect(codes(p).filter((c) => c.startsWith('IVA-WP-ASSET-'))).toEqual(p === apr ? ['IVA-WP-ASSET-SALE-CFDI-OTHER-MONTH'] : []);
    }
  }, 120_000);

  it('sale_month: a restored sale counts in no month, its month is named for a complementary return, and April counts the live one', async () => {
    await answer('sale_month', true);
    const [feb, mar, apr] = [await paper(2), await paper(3), await paper(4)];
    expect(feb.figures.charged.tasa16.iva).toBe('0.0000');
    expect(mar.figures.charged.tasa16.iva).toBe('0.0000');
    expect(apr.figures.charged.tasa16).toEqual({ base: '100000.0000', iva: '16000.0000' });
    expect(feb.findings.filter((h) => h.codigo === 'IVA-WP-ASSET-SALE-UNDONE').map((h) => h.documentNumber).sort())
      .toEqual([forkB.asset_number, vanA.asset_number].sort());
    expect(keyOf(feb, 'IVA-WP-ASSET-SALE-UNDONE')).toEqual([
      'filing.workpaper.asset_sale.finding_undone_sale_month', 'filing.workpaper.asset_sale.finding_undone_sale_month',
    ]);
    expect(keyOf(mar, 'IVA-WP-ASSET-SALE-UNDONE')).toEqual([
      'filing.workpaper.asset_sale.finding_undone_restore_month', 'filing.workpaper.asset_sale.finding_undone_restore_month',
    ]);
    expect(tieOut(feb)).toContain('explican -24000.0000');
    expect(tieOut(mar)).toContain('explican 24000.0000');
    expect(tieOut(apr)).toBeUndefined();
  }, 120_000);
});
