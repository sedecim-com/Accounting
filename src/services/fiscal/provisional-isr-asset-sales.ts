import Decimal from 'decimal.js';
import type pg from 'pg';
import { ASSET_DISPOSAL_PRODUCER } from '../assets/asset-disposal-link.js';
import { predicadoSinCierre } from '../reporting/criterio-cierre.js';
import type { Hallazgo } from '../sat/diot/index.js';
import type { KeyedText } from '../../utils/errors.js';
import type { AssetSaleTaxSchedule } from './asset-sale-tax-schedule.js';

// ============================================================
// DECISION REVIEW #1505 · THE PROVISIONAL ISR LEAVES OUT THE BOOK GAIN ON AN
// ASSET SALE
//
// `asset dispose --proceeds` (MNE-001-879) books what a sale received above
// the book value on ASSET_SALE_GAIN_ROLE below (4330, a revenue account). That
// is a BOOK gain: proceeds less cost less the book's depreciation. The law
// accumulates another figure. Text read 2026-12-16 at
// https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf (last reform
// published in the DOF on 13-11-2026; the agent manual quotes it):
//
//   art. 18 fr. IV: the gain on the sale of fixed assets is accumulable;
//   art. 14: the nominal income of the provisional payment is the
//     accumulable income, less the annual inflation adjustment;
//   art. 31: when the asset is sold, the part not yet deducted is deducted
//     in that year, and the next paragraph updates it by the factor of the
//     period.
//
// So the provisional paper takes the role's accounts OUT of the nominal
// income and puts the FISCAL gain of each sale in: the price less the original
// investment still to be deducted, updated by INPC, from the per-sale schedule
// of MNE-001-1045 (asset-sale-tax-schedule.ts). A sale whose schedule cannot
// be computed stops the paper with a blocking finding that names it and the
// reason, instead of declaring the book gain. A fiscal LOSS is a deduction of
// the annual return (art. 31), never a reduction of the nominal income: the
// paper adds gains only.
//
// A sale is the posted entry of an approved disposal draft that carries a
// sale, dated in the range, unless `asset restore` reversed it by a mirror
// dated in the range too. A movement of those accounts by any other entry is
// left out of the nominal income as well and named: no asset says what it
// sold, so neither figure can be told.
// ============================================================

/** The role `asset dispose` credits the book gain of a sale to. */
export const ASSET_SALE_GAIN_ROLE = 'utilidad_venta_activo';
/** The role it charges a book loss to: read only to state the sale's book result. */
export const ASSET_SALE_LOSS_ROLE = 'perdida_baja_activo';

export interface AssetSaleInRange {
  assetId: string;
  assetNumber: string;
  assetName: string;
  entryNumber: string;
  date: string;
  /** The price without VAT, as the draft stored it. */
  proceeds: string;
  /** What the entry booked on the gain and loss roles, a gain positive. */
  bookResult: string;
}

interface SaleRow {
  asset_id: string;
  asset_number: string;
  asset_name: string;
  entry_number: string;
  entry_date: string;
  proceeds: string;
  book_result: string;
}

/** The asset sales of the range, as their posted entries say. */
export async function assetSalesInRange(
  client: pg.PoolClient,
  entityId: string,
  resultAccountIds: string[],
  from: string,
  through: string
): Promise<AssetSaleInRange[]> {
  const { rows } = await client.query<SaleRow>(
    `SELECT fa.id::text AS asset_id, fa.asset_number, fa.asset_name, je.entry_number, je.entry_date::text AS entry_date,
            d.payload -> 'sale' ->> 'proceeds' AS proceeds,
            (SELECT COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0) FROM journal_entry_lines l
              WHERE l.journal_entry_id = je.id AND l.account_id = ANY($5::uuid[]))::text AS book_result
       FROM journal_entries je
       JOIN ai_drafts d ON d.id = je.source_id AND d.entity_id = $1 AND d.ai_model = $4 AND d.journal_entry_id = je.id
       JOIN fixed_assets fa ON fa.entity_id = $1 AND d.payload ->> 'reference' = 'asset-dispose:' || fa.id::text
       LEFT JOIN journal_entries m ON m.id = je.reversed_by_entry_id AND m.entity_id = $1 AND m.status = 'posted'
      WHERE je.entity_id = $1 AND je.status = 'posted' AND je.source_type = 'ai_draft'
        AND je.entry_date >= $2::date AND je.entry_date <= $3::date
        AND d.payload -> 'sale' IS NOT NULL
        AND (m.id IS NULL OR m.entry_date > $3::date)
      ORDER BY je.entry_date, je.entry_number COLLATE "C"`,
    [entityId, from, through, ASSET_DISPOSAL_PRODUCER, resultAccountIds]
  );
  return rows.map((r) => ({
    assetId: r.asset_id, assetNumber: r.asset_number, assetName: r.asset_name, entryNumber: r.entry_number,
    date: r.entry_date, proceeds: new Decimal(r.proceeds).toFixed(2), bookResult: new Decimal(r.book_result).toFixed(2),
  }));
}

/**
 * The entries of the range, closing ones aside as the nominal income sets
 * them aside, that move a gain-role account and are neither a disposal's
 * entry nor the mirror of one.
 */
export async function untracedGainEntries(
  client: pg.PoolClient,
  entityId: string,
  gainAccountIds: string[],
  from: string,
  through: string
): Promise<Array<{ entryNumber: string; date: string }>> {
  if (gainAccountIds.length === 0) return [];
  const { rows } = await client.query<{ entry_number: string; entry_date: string }>(
    `SELECT je.entry_number, je.entry_date::text AS entry_date
       FROM journal_entries je
      WHERE je.entity_id = $1 AND je.status = 'posted' AND je.entry_date >= $2::date AND je.entry_date <= $3::date
        ${predicadoSinCierre()}
        AND EXISTS (SELECT 1 FROM journal_entry_lines l WHERE l.journal_entry_id = je.id AND l.account_id = ANY($4::uuid[]))
        AND NOT EXISTS (SELECT 1 FROM ai_drafts d
                         WHERE d.entity_id = $1 AND d.ai_model = $5
                           AND d.journal_entry_id IN (je.id, je.reverses_entry_id))
      ORDER BY je.entry_date, je.entry_number COLLATE "C"`,
    [entityId, from, through, gainAccountIds, ASSET_DISPOSAL_PRODUCER]
  );
  return rows.map((r) => ({ entryNumber: r.entry_number, date: r.entry_date }));
}

/**
 * The blocking findings: one per sale whose tax schedule (MNE-001-1045) could
 * not be computed, with its reason, and one for the movements no sale explains.
 */
export function assetSaleFindings(
  sales: AssetSaleInRange[],
  schedules: AssetSaleTaxSchedule[],
  untraced: Array<{ entryNumber: string; date: string }>,
  gainAccountCodes: string[]
): Hallazgo[] {
  const blocked = new Map(schedules.filter((x) => x.reason !== null).map((x) => [x.entryNumber, x.reason as KeyedText]));
  const findings: Hallazgo[] = sales.filter((s) => blocked.has(s.entryNumber)).map((s) => ({
    codigo: 'ISR-WP-ASSET-SALE-FISCAL-GAIN',
    severidad: 'bloqueante',
    documentId: s.assetId,
    documentNumber: s.assetNumber,
    mensaje: {
      key: 'filing.workpaper.isr.finding_asset_sale_fiscal_gain',
      params: {
        asset: s.assetNumber, name: s.assetName, date: s.date, proceeds: s.proceeds,
        book_result: s.bookResult, entry: s.entryNumber,
      },
      lists: { reason: { join: '', items: [blocked.get(s.entryNumber) as KeyedText] } },
    },
  }));
  if (untraced.length > 0) {
    findings.push({
      codigo: 'ISR-WP-ASSET-GAIN-UNTRACED',
      severidad: 'bloqueante',
      mensaje: {
        key: 'filing.workpaper.isr.finding_asset_gain_untraced',
        params: {
          accounts: gainAccountCodes.join(', '),
          entries: untraced.map((e) => `${e.entryNumber} (${e.date})`).join(', '),
        },
      },
    });
  }
  return findings;
}
