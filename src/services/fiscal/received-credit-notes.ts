import Decimal from 'decimal.js';
import type pg from 'pg';
import { reclassRoles, vatNotCredited } from '../accounting/iva-cash-basis.js';
import { VENDOR_CREDIT_NOTE_SOURCE } from '../xml-ingestion/received-credit-note.js';
import {
  desglosarDocumento,
  desgloseCero,
  sumarDesgloses,
  vatLinesOfCfdi,
  type CfdiTaxSummary,
  type Desglose,
  type Hallazgo,
  type PoliticaBaseExenta,
  type RangoDelMes,
  type RenglonDeGasto,
} from '../sat/diot/index.js';
import { negated, type NoteGapCause } from './issued-credit-notes.js';
import type { DocumentContribution } from './iva-workpaper.js';

// ============================================================
// THE RECEIVED CREDIT NOTES OF THE IVA WORKPAPER'S CREDITABLE SIDE (MNE-001-760, #692)
//
// A received note takes its VAT out of 1135 up to what its bill still has
// parked, and the rest out of 1130, because that share was already credited
// (MNE-001-555; src/ai/docs/mexico-cfdi.md, LIVA arts. 5-III and 7). The
// creditable side takes off, in the month of the note's own entry
// (`source_type = 'vendor_credit_note'`), what that entry took out of the
// creditable role, read from the entry and never recomputed. What it took out
// of 1135 was never credited, so nothing of it is subtracted.
//
//   · Its split by rate is the note's own CFDI's (`pre_registrations.tax_breakdown`),
//     as a portion of the note: the share that left 1130 over its VAT. A note
//     with no stored summary is one line with no stated rate, which the
//     DIOT's split measures and names.
//   · A note whose entry is reversed counts in no month, as a cancelled issued
//     note (MNE-001-565) and a reversed bank fee (MNE-001-566): reversed in its
//     own month the two entries cancel in 1130; otherwise each month its entry
//     or its mirror moved 1130 names it in the tie-out, and its own month names
//     the amended return (CFF art. 32).
//   · The DIOT reads the same notes from here (MNE-001-791, `notes`), so it and
//     the paper take the same share off in the same month; its SAT file
//     declares them in the §3.2 returns fields (sat-batch.ts). The share out of
//     1135 is not declared: the DIOT declares what was paid, and the payments of
//     the lowered bill are already net of it.
//   · A note over several bills (MNE-001-898) has one entry per bill and one
//     CFDI: its lines are compared with the VAT of all its entries.
//   · A note on a bill whose VAT was not credited, or only in part, credits a
//     VAT account for less than its CFDI's VAT, or for none (MNE-001-1219).
//     Its lines are then read against the CFDI's own VAT. It lowers a balance
//     never paid, so the payments of its bill are already net of it. The part
//     it gave back of a bill already paid is not (MNE-001-898, part 2,
//     `gaveBack`): the DIOT names it.
// ============================================================

/** MNE-001-791 · One note on one bill, as the DIOT declares it. */
export interface ReceivedNote {
  uuid: string;
  /** The note and its bill, as the paper names them. */
  documentNumber: string;
  billId: string;
  vendorId: string;
  /** Negative: the share its entry took out of the creditable role, by rate. null for a reversed note and for one with no VAT. */
  breakdown: Desglose | null;
  /** The note's total, two decimals. */
  total: string;
  /** The mirror's day of a note that counts in no month; null for a standing one. */
  reversedOn: string | null;
  /** The note's own entry is dated in the range. */
  datedHere: boolean;
  /** MNE-001-1219 · The ledger did not credit its bill's VAT, or only a part of it, so a null `breakdown` is not a note with no VAT. */
  billNotCredited: boolean;
  /** MNE-001-898, part 2 · What it gave back of a bill already paid, two decimals: its entry's debit to the vendor's balance. */
  gaveBack: string;
}

export interface ReceivedCreditNotesOfRange {
  contributions: DocumentContribution[];
  breakdown: Desglose;
  findings: Hallazgo[];
  causes: NoteGapCause[];
  notes: ReceivedNote[];
}

interface NoteRow {
  note_id: string | null;
  uuid: string;
  bill_number: string | null;
  bill_id: string | null;
  vendor_id: string | null;
  entry_id: string;
  entry_number: string;
  entry_date: string;
  mirror_number: string | null;
  mirror_date: string | null;
  /** What the entry moved on the creditable role, debit positive: negative for a note. */
  moved: string;
  /** The note's VAT: what the entry credited to the creditable and the pending roles. */
  vat: string;
  /** The note's total: the entry's debits, to accounts payable and to the vendor's balance. */
  total: string;
  gave_back: string;
  /** MNE-001-1271 · An earlier entry of the note on this bill was undone, so the note has more entries than shares. */
  posted_again: boolean;
  tax_breakdown: CfdiTaxSummary;
}

const q4 = (d: Decimal.Value): string => new Decimal(d).toFixed(4);
const CENT = new Decimal('0.01');
const inRange = (d: string | null, range: RangoDelMes): boolean => d !== null && d >= range.desde && d <= range.hasta;
const net = (roles: string): string =>
  `(SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0) FROM journal_entry_lines l
     WHERE l.journal_entry_id = je.id
       AND l.account_id IN (SELECT account_id FROM account_roles WHERE entity_id = $1 AND role = ANY(${roles})))`;

/** Every note entry whose own date or whose mirror's is in the range: one statement, scoped by entity throughout. */
async function notesOfRange(client: pg.PoolClient, entityId: string, range: RangoDelMes): Promise<NoteRow[]> {
  const { from: pending, to: creditable } = reclassRoles('received');
  const { rows } = await client.query<NoteRow>(
    `SELECT x.id::text AS note_id, je.reference AS uuid, b.bill_number, b.id::text AS bill_id, b.vendor_id::text AS vendor_id,
            je.id::text AS entry_id, je.entry_number, je.entry_date::text AS entry_date,
            m.entry_number AS mirror_number, m.entry_date::text AS mirror_date,
            ${net('$5::text[]')}::text AS moved,
            (-${net('$6::text[]')})::text AS vat,
            (SELECT COALESCE(SUM(l.debit_amount), 0) FROM journal_entry_lines l WHERE l.journal_entry_id = je.id)::text AS total,
            ${net("ARRAY['anticipo_proveedores']")}::text AS gave_back,
            EXISTS (SELECT 1 FROM journal_entries u
                     WHERE u.entity_id = $1 AND u.source_type = $4 AND u.source_id = je.source_id AND u.status = 'posted'
                       AND lower(u.reference) = lower(je.reference) AND u.id <> je.id AND u.reversed_by_entry_id IS NOT NULL) AS posted_again,
            p.tax_breakdown
       FROM journal_entries je
       LEFT JOIN journal_entries m ON m.id = je.reversed_by_entry_id AND m.entity_id = $1 AND m.status = 'posted'
       LEFT JOIN bills b ON b.id = je.source_id AND b.entity_id = $1
       LEFT JOIN xml_documents x ON x.entity_id = $1 AND lower(x.cfdi_uuid) = lower(je.reference)
       LEFT JOIN LATERAL (
         SELECT pr.tax_breakdown FROM pre_registrations pr
          WHERE pr.entity_id = $1 AND pr.xml_document_id = x.id AND pr.document_type = 'credit_note'
          ORDER BY pr.created_at DESC LIMIT 1
       ) p ON true
      WHERE je.entity_id = $1 AND je.status = 'posted' AND je.source_type = $4
        AND ((je.entry_date >= $2::date AND je.entry_date <= $3::date)
          OR (m.entry_date >= $2::date AND m.entry_date <= $3::date))
      ORDER BY je.entry_date, je.entry_number COLLATE "C"`,
    [entityId, range.desde, range.hasta, VENDOR_CREDIT_NOTE_SOURCE, [creditable], [creditable, pending]]
  );
  return rows;
}

const nameOf = (n: NoteRow): string => `${n.bill_number ?? 'bill'} (received credit note ${n.uuid})`;

/** A reversed note, named in each month its entry or its mirror moved 1130 (amount: what the paper lacks against the ledger). */
function reversedCause(n: NoteRow, range: RangoDelMes): NoteGapCause | null {
  const ownHere = inRange(n.entry_date, range);
  const mirrorHere = inRange(n.mirror_date, range);
  const moved = new Decimal(n.moved);
  const amount = (mirrorHere ? moved : new Decimal(0)).minus(ownHere ? moved : 0);
  if (amount.abs().lessThan(CENT)) return null;
  const entries = [
    ...(ownHere ? [`its entry ${n.entry_number} of ${n.entry_date}`] : []),
    ...(mirrorHere ? [`the mirror ${n.mirror_number} of ${n.mirror_date}`] : []),
  ].join(' and ');
  return {
    amount,
    text:
      `${nameOf(n)}, reversed on ${n.mirror_date}, counts in no month: ${entries} moved creditable VAT` +
      (ownHere && !mirrorHere
        ? '; if this month\'s return was already filed with it subtracted, an amended return corrects it (CFF art. 32)'
        : ''),
  };
}

export async function receivedCreditNotesOfRange(
  client: pg.PoolClient,
  entityId: string,
  range: RangoDelMes,
  exemptBase: PoliticaBaseExenta
): Promise<ReceivedCreditNotesOfRange> {
  const out: ReceivedCreditNotesOfRange = { contributions: [], breakdown: desgloseCero(), findings: [], causes: [], notes: [] };
  const rows = await notesOfRange(client, entityId, range);
  const { whole, part } = await vatNotCredited(client, entityId, [...new Set(rows.flatMap((n) => n.bill_id ?? []))]);
  const billNotCredited = (n: NoteRow): boolean => n.bill_id !== null && (whole.has(n.bill_id) || part.has(n.bill_id));
  const record = (n: NoteRow, breakdown: Desglose | null): void => {
    if (n.bill_id === null || n.vendor_id === null) return;
    out.notes.push({
      uuid: n.uuid, documentNumber: nameOf(n), billId: n.bill_id, vendorId: n.vendor_id, breakdown, total: new Decimal(n.total).toFixed(2),
      reversedOn: n.mirror_date, datedHere: inRange(n.entry_date, range), billNotCredited: billNotCredited(n),
      gaveBack: new Decimal(n.gave_back).toFixed(2),
    });
  };
  for (const n of rows) {
    if (n.mirror_number !== null) {
      const cause = reversedCause(n, range);
      if (cause) {
        out.causes.push(cause);
        record(n, null);
      }
      continue;
    }
    const credited = new Decimal(n.moved).negated();
    if (!inRange(n.entry_date, range)) continue;
    // A note with no VAT moved neither account: its entry does not say whether its bill was declared.
    if (new Decimal(n.vat).lessThan(CENT)) record(n, null);
    if (credited.lessThan(CENT)) continue;
    const vat = new Decimal(n.vat);
    const fromCfdi = vatLinesOfCfdi(n.tax_breakdown);
    const subtotal = new Decimal(n.total).minus(vat);
    const lines: RenglonDeGasto[] = fromCfdi.length > 0
      ? fromCfdi
      : [{ tipoFactor: 'tasa', tasa: null, valorActos: q4(subtotal), importe: q4(subtotal), iva: q4(vat) }];
    // NOTE: the CFDI's lines are the whole note's; the entry is one bill's share of it (MNE-001-898).
    const shares = fromCfdi.length > 0 ? rows.filter((s) => s.uuid.toLowerCase() === n.uuid.toLowerCase()) : [n];
    const sum = (pick: (s: NoteRow) => string): Decimal => shares.reduce((acc, s) => acc.plus(pick(s)), new Decimal(0));
    const cfdiVat = fromCfdi.length > 0 && shares.some((s) => billNotCredited(s) || s.posted_again) ? fromCfdi.reduce((acc, l) => acc.plus(l.iva), new Decimal(0)) : null;
    const [noteVat, noteTotal] = [cfdiVat ?? sum((s) => s.vat), sum((s) => s.total)];
    const r = desglosarDocumento({
      documentId: n.note_id ?? n.entry_id,
      documentNumber: nameOf(n),
      renglones: lines,
      ivaCabecera: q4(noteVat),
      ivaPagado: q4(credited),
      porcion: { aplicadoPrevio: '0', aplicadoAhora: q4(noteTotal.times(credited).dividedBy(noteVat)), totalDocumento: q4(noteTotal) },
      politicaBaseExenta: exemptBase,
    });
    out.findings.push(...r.hallazgos);
    const split = negated(r.desglose);
    out.breakdown = sumarDesgloses(out.breakdown, split);
    record(n, split);
    out.contributions.push({
      documentId: n.note_id ?? n.entry_id,
      documentNumber: nameOf(n),
      documentKind: 'credit_note',
      entryIds: [n.entry_id],
      breakdown: split,
      notSubject: q4(0),
      withheld: { amount: q4(0), entryId: null },
    });
  }
  return out;
}
