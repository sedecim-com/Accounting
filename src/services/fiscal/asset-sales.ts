import Decimal from 'decimal.js';
import type pg from 'pg';
import type { CFDIParsed } from '../xml-ingestion/cfdi-parser.js';
import { ASSET_DISPOSAL_PRODUCER, ASSET_SALE_VAT_SOURCE } from '../assets/asset-disposal-link.js';
import { getPolicy, type PolicyContext } from '../policy/policy-service.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { saleFromCfdi } from './sale-sources.js';
import { negated, type NoteGapCause } from './issued-credit-notes.js';
import { desglosarDocumento, desgloseCero, sumarDesgloses, type Desglose, type Hallazgo, type RangoDelMes } from '../sat/diot/index.js';
import type { DocumentContribution } from './iva-workpaper.js';
import type { TranslationKey } from '../../i18n/index.js';
import { LegalParameterUnavailableError, legalParameterAt, notInForce } from '../jurisdiction/legal-parameters.js';

// ============================================================
// MNE-001-1028 (#1069), part 2 · THE SALE OF A FIXED ASSET IN THE IVA WORKPAPER
//
// `asset dispose --cfdi-uuid` (part 1) books the sale of an asset in the
// disposal's own entry: it credits the VAT of the sale's CFDI to the
// charged-VAT role (2120) and closes that CFDI as the sale, so no invoice is
// born and the paper's invoices and collections never see it. Part 1 takes only a PUE
// CFDI on Mexican books, a price paid when the sale is made: a sale is made
// when its price is actually collected (LIVA art. 11), and it is collected
// when it is received (art. 1o.-B). So the charged side counts the
// sale in the month its entry credits 2120, as a PUE invoice counts in the
// month of its own entry, split by rate by its CFDI (`saleFromCfdi`). Its VAT
// is what that entry moved on the role, read from the ledger, never recomputed.
//
// `asset restore` reverses the whole entry, its VAT in 2120 included, and
// opens the CFDI again for another disposal. Which month the paper takes that
// VAT out of is the panel key `asset_sale_restore_iva` (decision review
// #1507, ADR-0006), read once for each charged side the paper builds:
//
//   · keep_caused (the default). The restore returns no money by itself, and
//     only a restitution stated in a document that names the original CFDI
//     takes its VAT back (LIVA art. 7o.). So a CFDI's VAT counts once, in the
//     month of its first disposal, and stays there while the CFDI is valid:
//     neither a restore nor a later disposal of the same CFDI moves it. A
//     credit note that restitutes it counts in its own month, by its own
//     entry, as every issued note does (issued-credit-notes.ts). A CFDI
//     cancelled at the SAT (`sat_validation_status`) follows the ledger: its
//     restore takes the VAT out in the restore's month.
//   · restore_month. The paper follows the ledger: the mirror takes the VAT
//     out in ITS month and a later disposal counts it again. A sale and its
//     restore in the same month count nothing. This is what the paper did
//     before the key.
//   · sale_month. A restored sale counts in no month, as if it had never been
//     booked: the month of the sale no longer counts it, and a return already
//     filed for that month needs a complementary one (CFF art. 32).
//
// The ledger is the same under every answer, so where the paper parts from it
// each month says why: a finding names the asset, and the tie-out of the
// charged side gets the amount as a cause (`causes`).
//
// The sale of a fixed asset is left out of the values that give the
// proportion of creditable VAT (art. 5o.-C fr. II), so the paper keeps these
// sales apart for `actsOf`. Text read 2026-12-01 at
// https://www.diputados.gob.mx/LeyesBiblio/pdf/LIVA.pdf (last reform
// published in the DOF on 12-11-2021).
//
// One statement per paper, driven by the month's entries of the entity
// (`idx_je_entity_status_date`), the primary keys of what they link, and the
// indexed links from each CFDI they touch to its other disposals
// (`idx_prereg_xml`, `idx_ai_drafts_pre_registration`).
//
// MNE-001-1061 · A SALE WHOSE CFDI CAME AFTER ITS APPROVAL. `asset sale
// apply` links the CFDI to the approved draft and books its VAT in an entry
// of its own (`asset_sale_vat`, sourced from the draft), dated the day of the
// disposal; `asset restore` reverses both on one day. So the sale is the same
// chain, on the same dates: what it moved on the role is what its two entries
// credited, and its header VAT is that, as its CFDI had no draft to carry it.
//
// DECISION REVIEW #1505 · A SALE WHOSE CFDI IS STILL TO COME. `asset dispose
// --proceeds --vat-treatment cfdi_to_follow` declares a taxed sale (LIVA art.
// 9o. fr. IV) whose entry carries no VAT. Until a CFDI is linked to its draft
// (`ai_drafts.pre_registration_id`, the link MNE-001-1061 gives an approved
// one), the paper of the sale's month names it with a blocking finding: its
// price and its VAT pending, at the rate of art. 1o. in force on the sale's
// day (`vat.standard_rate`), as a figure to compare, never booked. Pending or
// approved, not rejected and not reversed by `asset restore`.
//
// MNE-001-1062 · A SALE WHOSE CFDI IS DATED OUTSIDE THE RANGE. The VAT is
// caused when the price is collected (LIVA arts. 1o.-B and 11): neither the
// date of the entry nor the CFDI's own proves that day, and a CFDI linked
// afterwards (MNE-001-1061) may rightly be of a later month. So the paper
// keeps counting the sale in the month of its entry, exact against 2120, and
// names both dates for a person to check. `asset dispose` does not refuse the
// date: the month of the CFDI may be closed.
// ============================================================

/** Decision review #1507 · The answers of `asset_sale_restore_iva`. */
export type AssetSaleRestoreIva = 'keep_caused' | 'restore_month' | 'sale_month';

/** Decision review #1507 · The panel key that decides the month a restored asset sale leaves the IVA paper. */
export const ASSET_SALE_RESTORE_IVA_KEY = 'asset_sale_restore_iva';

/**
 * The reader of `asset_sale_restore_iva`. The IVA workpaper calls it once for
 * each charged side it builds and hands the answer to `assetSalesOfRange`;
 * nothing reads it per sale. Any value but the other two reads as the
 * default, `keep_caused`.
 */
export async function readAssetSaleRestoreIva(
  ctx: PolicyContext,
  client: pg.PoolClient
): Promise<{ key: string; value: AssetSaleRestoreIva; defined: boolean }> {
  const p = await getPolicy(ctx, ASSET_SALE_RESTORE_IVA_KEY, client);
  const value: AssetSaleRestoreIva = p.value === 'restore_month' || p.value === 'sale_month' ? p.value : 'keep_caused';
  return { key: p.key, value, defined: p.defined };
}

/** The `legal_parameters` key of the rate of LIVA art. 1o., read on the day of the sale. */
export const VAT_STANDARD_RATE_KEY = 'vat.standard_rate';

export interface AssetSalesOfRange {
  contributions: DocumentContribution[];
  breakdown: Desglose;
  notSubject: Decimal;
  findings: Hallazgo[];
  /** What the paper counts apart from the ledger's 2120 in the range, one per disposal, credit positive. */
  causes: NoteGapCause[];
}

interface SaleRow {
  asset_id: string;
  asset_number: string;
  /** The CFDI's row: every disposal of one CFDI is one chain. */
  cfdi_id: string;
  cfdi_uuid: string;
  /** The CFDI's own date and time, stored as an instant: `toCalendarDate` gives back the day it states. */
  cfdi_fecha: Date;
  /** Cancelled at the SAT, as the last validation read it. */
  cancelled: boolean;
  tax_breakdown: Partial<CFDIParsed['impuestos']> | null;
  subtotal: string;
  discount: string;
  total: string;
  vat: string | null;
  entry_id: string;
  entry_number: string;
  entry_date: string;
  mirror_id: string | null;
  mirror_number: string | null;
  mirror_date: string | null;
  /** MNE-001-1061 · The entry that booked its VAT after the approval, and its mirror; null without one. */
  vat_entry_id: string | null;
  vat_mirror_id: string | null;
  /** What the sale's own entry, and its VAT entry, credited to the charged-VAT role, credit positive. */
  moved: string;
}

const q4 = (d: Decimal.Value): string => new Decimal(d).toFixed(4);
const q2 = (d: Decimal.Value): string => new Decimal(d).toFixed(2);
const inRange = (d: string | null, range: RangoDelMes): boolean => d !== null && d >= range.desde && d <= range.hasta;

/**
 * Every approved asset sale linked to a CFDI one of whose disposals has its
 * entry, or its entry's mirror, dated in the range: the whole chain of that
 * CFDI, since keep_caused counts it in the month of its first disposal.
 */
async function salesOfRange(client: pg.PoolClient, entityId: string, range: RangoDelMes): Promise<SaleRow[]> {
  const { rows } = await client.query<SaleRow>(
    `WITH hit AS (
       SELECT DISTINCT COALESCE(je.reverses_entry_id, je.id) AS id FROM journal_entries je
        WHERE je.entity_id = $1 AND je.status = 'posted' AND je.entry_date >= $2::date AND je.entry_date <= $3::date
     ), touched AS (
       SELECT DISTINCT p.xml_document_id AS id
         FROM hit
         JOIN journal_entries je ON je.id = hit.id AND je.entity_id = $1 AND je.status = 'posted' AND je.source_type = 'ai_draft'
         JOIN ai_drafts d ON d.id = je.source_id AND d.entity_id = $1 AND d.ai_model = $4 AND d.journal_entry_id = je.id
         JOIN pre_registrations p ON p.id = d.pre_registration_id AND p.entity_id = $1
     )
     SELECT fa.id::text AS asset_id, fa.asset_number, x.id::text AS cfdi_id, x.cfdi_uuid, x.cfdi_fecha,
            (x.sat_validation_status IS NOT DISTINCT FROM 'cancelled') AS cancelled, p.tax_breakdown, x.subtotal::text,
            COALESCE(x.descuento, 0)::text AS discount, x.total::text, d.payload -> 'sale' ->> 'vat' AS vat,
            je.id::text AS entry_id, je.entry_number, je.entry_date::text AS entry_date,
            m.id::text AS mirror_id, m.entry_number AS mirror_number, m.entry_date::text AS mirror_date,
            v.id::text AS vat_entry_id, v.reversed_by_entry_id::text AS vat_mirror_id,
            (SELECT COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0) FROM journal_entry_lines l
              WHERE l.journal_entry_id IN (je.id, v.id)
                AND l.account_id IN (SELECT account_id FROM account_roles WHERE entity_id = $1 AND role = 'iva_trasladado'))::text AS moved
       FROM touched
       JOIN xml_documents x ON x.id = touched.id AND x.entity_id = $1
       JOIN pre_registrations p ON p.xml_document_id = x.id AND p.entity_id = $1
       JOIN ai_drafts d ON d.pre_registration_id = p.id AND d.entity_id = $1 AND d.ai_model = $4
       JOIN journal_entries je ON je.id = d.journal_entry_id AND je.entity_id = $1 AND je.status = 'posted'
        AND je.source_type = 'ai_draft' AND je.source_id = d.id
       JOIN fixed_assets fa ON fa.entity_id = $1 AND d.payload ->> 'reference' = 'asset-dispose:' || fa.id::text
       LEFT JOIN journal_entries m ON m.id = je.reversed_by_entry_id AND m.entity_id = $1 AND m.status = 'posted'
       LEFT JOIN journal_entries v ON v.entity_id = $1 AND v.source_type = $5 AND v.source_id = d.id AND v.status = 'posted'
      ORDER BY je.entry_date, je.entry_number COLLATE "C"`,
    [entityId, range.desde, range.hasta, ASSET_DISPOSAL_PRODUCER, ASSET_SALE_VAT_SOURCE]
  );
  return rows;
}

/** +1 when a disposal adds its VAT to the range, −1 when it takes it out, 0 when it moves nothing there. */
type Sign = -1 | 0 | 1;

/** What the ledger did with one disposal in the range: its entry credits 2120, its mirror debits it. */
function ledgerSign(s: SaleRow, range: RangoDelMes): Sign {
  return ((inRange(s.entry_date, range) ? 1 : 0) - (inRange(s.mirror_date, range) ? 1 : 0)) as Sign;
}

/** What the paper counts of one disposal in the range, under the answer. `first`: the chain's first disposal. */
function paperSign(s: SaleRow, first: boolean, range: RangoDelMes, answer: AssetSaleRestoreIva): Sign {
  if (answer === 'restore_month' || (answer === 'keep_caused' && s.cancelled)) return ledgerSign(s, range);
  if (answer === 'keep_caused') return first && inRange(s.entry_date, range) ? 1 : 0;
  return s.mirror_id === null && inRange(s.entry_date, range) ? 1 : 0;
}

/** The finding of a disposal the paper counts apart from the ledger in the range. */
function apartFinding(s: SaleRow, first: SaleRow, ledger: Sign, answer: AssetSaleRestoreIva): Hallazgo {
  const params = {
    asset: s.asset_number, cfdi: s.cfdi_uuid, vat: q2(s.moved), sale_date: s.entry_date, sale_entry: s.entry_number,
    restore_date: s.mirror_date ?? '', restore_entry: s.mirror_number ?? '', key: ASSET_SALE_RESTORE_IVA_KEY,
    caused_in: first.entry_date.slice(0, 7),
  };
  const finding = (code: string, key: TranslationKey): Hallazgo => ({
    codigo: code, severidad: 'aviso', politica: ASSET_SALE_RESTORE_IVA_KEY, documentId: s.asset_id, documentNumber: s.asset_number,
    mensaje: { key, params },
  });
  if (answer === 'keep_caused') {
    return ledger > 0 && s !== first
      ? finding('IVA-WP-ASSET-SALE-VAT-ALREADY-CAUSED', 'filing.workpaper.asset_sale.finding_already_caused')
      : finding('IVA-WP-ASSET-RESTORE-VAT-KEPT', 'filing.workpaper.asset_sale.finding_restore_kept');
  }
  return ledger > 0
    ? finding('IVA-WP-ASSET-SALE-UNDONE', 'filing.workpaper.asset_sale.finding_undone_sale_month')
    : finding('IVA-WP-ASSET-SALE-UNDONE', 'filing.workpaper.asset_sale.finding_undone_restore_month');
}

/** MNE-001-1062 · The finding of a sale the range counts whose CFDI is dated outside it; null when there is no VAT to move. */
function otherMonthFinding(s: SaleRow, range: RangoDelMes): Hallazgo | null {
  const cfdiDate = toCalendarDate(s.cfdi_fecha);
  if (inRange(cfdiDate, range) || new Decimal(s.moved).isZero()) return null;
  return {
    codigo: 'IVA-WP-ASSET-SALE-CFDI-OTHER-MONTH', severidad: 'aviso', documentId: s.asset_id, documentNumber: s.asset_number,
    mensaje: {
      key: 'filing.workpaper.asset_sale.finding_cfdi_other_month',
      params: {
        asset: s.asset_number, cfdi: s.cfdi_uuid, cfdi_date: cfdiDate, vat: q2(s.moved),
        sale_date: s.entry_date, sale_entry: s.entry_number, counted_in: s.entry_date.slice(0, 7),
      },
    },
  };
}

export async function assetSalesOfRange(
  client: pg.PoolClient,
  entityId: string,
  range: RangoDelMes,
  answer: AssetSaleRestoreIva
): Promise<AssetSalesOfRange> {
  const out: AssetSalesOfRange = { contributions: [], breakdown: desgloseCero(), notSubject: new Decimal(0), findings: [], causes: [] };
  const rows = await salesOfRange(client, entityId, range);
  // Ordered by entry date: the first row of a CFDI is its first disposal.
  const firstOf = new Map<string, SaleRow>();
  for (const s of rows) if (!firstOf.has(s.cfdi_id)) firstOf.set(s.cfdi_id, s);
  for (const s of rows) {
    const first = firstOf.get(s.cfdi_id) as SaleRow;
    const ledger = ledgerSign(s, range);
    const sign = paperSign(s, s === first, range, answer);
    if (sign !== ledger) {
      out.findings.push(apartFinding(s, first, ledger, answer));
      out.causes.push({
        amount: new Decimal(s.moved).times(sign - ledger),
        text: `asset ${s.asset_number} (CFDI ${s.cfdi_uuid}), counted under ${ASSET_SALE_RESTORE_IVA_KEY} = ${answer} apart from its ` +
          `${ledger > 0 ? `entry ${s.entry_number}` : ledger < 0 ? `restore ${s.mirror_number ?? ''}` : `entry and restore`}`,
      });
    }
    if (sign === 0) continue;
    const otherMonth = sign > 0 ? otherMonthFinding(s, range) : null;
    if (otherMonth) out.findings.push(otherMonth);
    const source = saleFromCfdi(s.tax_breakdown ?? {}, s.subtotal, s.discount);
    const documentNumber = `${s.asset_number} (CFDI ${s.cfdi_uuid})`;
    const r = desglosarDocumento({
      documentId: s.asset_id,
      documentNumber,
      renglones: source.lines,
      ivaCabecera: s.vat ?? q4(s.moved),
      ivaPagado: q4(s.moved),
      porcion: { aplicadoPrevio: '0', aplicadoAhora: s.total, totalDocumento: s.total, tasaCambio: '1' },
      politicaBaseExenta: 'exigir_base',
      documentKind: 'invoice',
    });
    out.findings.push(...r.hallazgos);
    const split = sign > 0 ? r.desglose : negated(r.desglose);
    const notSubject = sign > 0 ? new Decimal(source.notSubject) : new Decimal(source.notSubject).negated();
    out.breakdown = sumarDesgloses(out.breakdown, split);
    out.notSubject = out.notSubject.plus(notSubject);
    out.contributions.push({
      documentId: s.asset_id,
      documentNumber,
      documentKind: 'asset_sale',
      entryIds: (sign > 0 ? [s.entry_id, s.vat_entry_id] : [s.mirror_id, s.vat_mirror_id]).filter((e): e is string => e !== null),
      breakdown: split,
      notSubject: q4(notSubject),
      withheld: { amount: q4(0), entryId: null },
    });
  }
  return out;
}

interface AwaitingRow {
  asset_id: string;
  asset_number: string;
  draft_id: string;
  status: string;
  sale_date: string;
  proceeds: string;
}

/**
 * Decision review #1505 · `IVA-WP-ASSET-SALE-AWAITS-CFDI`: each sale of the range
 * declared `cfdi_to_follow` whose draft no CFDI is linked to yet. Blocking: its
 * VAT was owed in the month (art. 1o.-B) and the ledger does not carry it.
 */
export async function salesAwaitingCfdi(client: pg.PoolClient, entityId: string, range: RangoDelMes): Promise<Hallazgo[]> {
  const { rows } = await client.query<AwaitingRow>(
    `SELECT fa.id::text AS asset_id, fa.asset_number, d.id::text AS draft_id, d.status,
            COALESCE(je.entry_date::text, d.payload ->> 'entry_date') AS sale_date, d.payload -> 'sale' ->> 'proceeds' AS proceeds
       FROM ai_drafts d
       JOIN fixed_assets fa ON fa.entity_id = $1 AND d.payload ->> 'reference' = 'asset-dispose:' || fa.id::text
       LEFT JOIN journal_entries je ON je.id = d.journal_entry_id AND je.entity_id = $1
      WHERE d.entity_id = $1 AND d.ai_model = $4 AND d.pre_registration_id IS NULL
        AND d.payload -> 'sale' ->> 'vat_treatment' = 'cfdi_to_follow'
        AND (d.status = 'pending_review'
             OR (d.status = 'approved' AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL))
        AND COALESCE(je.entry_date, (d.payload ->> 'entry_date')::date) BETWEEN $2::date AND $3::date
      ORDER BY sale_date, fa.asset_number COLLATE "C"`,
    [entityId, range.desde, range.hasta, ASSET_DISPOSAL_PRODUCER]
  );
  const findings: Hallazgo[] = [];
  for (const r of rows) {
    let rate: Decimal;
    try {
      rate = new Decimal((await legalParameterAt('MX', VAT_STANDARD_RATE_KEY, r.sale_date, client)).value);
    } catch (e) {
      if (e instanceof LegalParameterUnavailableError) throw notInForce(e);
      throw e;
    }
    const proceeds = new Decimal(r.proceeds);
    findings.push({
      codigo: 'IVA-WP-ASSET-SALE-AWAITS-CFDI',
      severidad: 'bloqueante',
      documentId: r.asset_id,
      documentNumber: r.asset_number,
      mensaje: {
        key: 'filing.workpaper.asset_sale.finding_awaiting_cfdi',
        params: {
          asset: r.asset_number, date: r.sale_date, proceeds: proceeds.toFixed(2),
          vat: proceeds.times(rate).toFixed(2), rate: rate.times(100).toString(), draft: r.draft_id, status: r.status,
        },
      },
    });
  }
  return findings;
}
