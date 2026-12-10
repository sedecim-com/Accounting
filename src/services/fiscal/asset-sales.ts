import Decimal from 'decimal.js';
import type pg from 'pg';
import type { CFDIParsed } from '../xml-ingestion/cfdi-parser.js';
import { ASSET_DISPOSAL_PRODUCER } from '../assets/asset-disposal-link.js';
import { saleFromCfdi } from './sale-sources.js';
import { negated } from './issued-credit-notes.js';
import { desglosarDocumento, desgloseCero, sumarDesgloses, type Desglose, type Hallazgo, type RangoDelMes } from '../sat/diot/index.js';
import type { DocumentContribution } from './iva-workpaper.js';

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
// `asset restore` reverses the whole entry: the mirror takes the VAT out in
// ITS month, as the ledger does, and the month already shown does not move. A
// sale and its restore in the same month count nothing.
//
// The sale of a fixed asset is left out of the values that give the
// proportion of creditable VAT (art. 5o.-C fr. II), so the paper keeps these
// sales apart for `actsOf`. Text read 2026-12-01 at
// https://www.diputados.gob.mx/LeyesBiblio/pdf/LIVA.pdf (last reform
// published in the DOF on 12-11-2021).
//
// One statement per paper, driven by the month's entries of the entity
// (`idx_je_entity_status_date`) and the primary keys of what they link.
// ============================================================

export interface AssetSalesOfRange {
  contributions: DocumentContribution[];
  breakdown: Desglose;
  notSubject: Decimal;
  findings: Hallazgo[];
}

interface SaleRow {
  asset_id: string;
  asset_number: string;
  cfdi_uuid: string;
  tax_breakdown: Partial<CFDIParsed['impuestos']> | null;
  subtotal: string;
  discount: string;
  total: string;
  vat: string | null;
  entry_id: string;
  entry_date: string;
  mirror_id: string | null;
  mirror_date: string | null;
  /** What the sale's own entry credited to the charged-VAT role, credit positive. */
  moved: string;
}

const q4 = (d: Decimal.Value): string => new Decimal(d).toFixed(4);
const inRange = (d: string | null, range: RangoDelMes): boolean => d !== null && d >= range.desde && d <= range.hasta;

/** The approved asset sales linked to their CFDI whose entry, or whose entry's mirror, is dated in the range. */
async function salesOfRange(client: pg.PoolClient, entityId: string, range: RangoDelMes): Promise<SaleRow[]> {
  const { rows } = await client.query<SaleRow>(
    `WITH hit AS (
       SELECT DISTINCT COALESCE(je.reverses_entry_id, je.id) AS id FROM journal_entries je
        WHERE je.entity_id = $1 AND je.status = 'posted' AND je.entry_date >= $2::date AND je.entry_date <= $3::date
     )
     SELECT fa.id::text AS asset_id, fa.asset_number, x.cfdi_uuid, p.tax_breakdown, x.subtotal::text,
            COALESCE(x.descuento, 0)::text AS discount, x.total::text, d.payload -> 'sale' ->> 'vat' AS vat,
            je.id::text AS entry_id, je.entry_date::text AS entry_date, m.id::text AS mirror_id, m.entry_date::text AS mirror_date,
            (SELECT COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0) FROM journal_entry_lines l
              WHERE l.journal_entry_id = je.id
                AND l.account_id IN (SELECT account_id FROM account_roles WHERE entity_id = $1 AND role = 'iva_trasladado'))::text AS moved
       FROM hit
       JOIN journal_entries je ON je.id = hit.id AND je.entity_id = $1 AND je.status = 'posted' AND je.source_type = 'ai_draft'
       JOIN ai_drafts d ON d.id = je.source_id AND d.entity_id = $1 AND d.ai_model = $4 AND d.journal_entry_id = je.id
       JOIN pre_registrations p ON p.id = d.pre_registration_id AND p.entity_id = $1
       JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = $1
       JOIN fixed_assets fa ON fa.entity_id = $1 AND d.payload ->> 'reference' = 'asset-dispose:' || fa.id::text
       LEFT JOIN journal_entries m ON m.id = je.reversed_by_entry_id AND m.entity_id = $1 AND m.status = 'posted'
      ORDER BY je.entry_date, je.entry_number COLLATE "C"`,
    [entityId, range.desde, range.hasta, ASSET_DISPOSAL_PRODUCER]
  );
  return rows;
}

export async function assetSalesOfRange(client: pg.PoolClient, entityId: string, range: RangoDelMes): Promise<AssetSalesOfRange> {
  const out: AssetSalesOfRange = { contributions: [], breakdown: desgloseCero(), notSubject: new Decimal(0), findings: [] };
  for (const s of await salesOfRange(client, entityId, range)) {
    const own = inRange(s.entry_date, range);
    const mirror = inRange(s.mirror_date, range);
    if (own === mirror) continue;
    const source = saleFromCfdi(s.tax_breakdown ?? {}, s.subtotal, s.discount);
    const documentNumber = `${s.asset_number} (CFDI ${s.cfdi_uuid})`;
    const r = desglosarDocumento({
      documentId: s.asset_id,
      documentNumber,
      renglones: source.lines,
      ivaCabecera: s.vat ?? '0',
      ivaPagado: q4(s.moved),
      porcion: { aplicadoPrevio: '0', aplicadoAhora: s.total, totalDocumento: s.total, tasaCambio: '1' },
      politicaBaseExenta: 'exigir_base',
      documentKind: 'invoice',
    });
    out.findings.push(...r.hallazgos);
    const split = own ? r.desglose : negated(r.desglose);
    const notSubject = own ? new Decimal(source.notSubject) : new Decimal(source.notSubject).negated();
    out.breakdown = sumarDesgloses(out.breakdown, split);
    out.notSubject = out.notSubject.plus(notSubject);
    out.contributions.push({
      documentId: s.asset_id,
      documentNumber,
      documentKind: 'asset_sale',
      entryIds: [own ? s.entry_id : (s.mirror_id as string)],
      breakdown: split,
      notSubject: q4(notSubject),
      withheld: { amount: q4(0), entryId: null },
    });
  }
  return out;
}
