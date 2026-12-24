import { query } from '../../database/connection.js';
import { CFDIParser } from './cfdi-parser.js';
import { extractPagosCompletos, type PagoREP } from './cfdi-facts.js';
import { bare, identifiersOf, paymentDateOf, statesAnAccount, type OwnAccountIdentifiers } from './rep-linkage.js';
import { CANCELLED_AT_SAT, LIVE_BILLS } from './voided-bill-cfdi.js';

// ============================================================
// PAYMENTS LINKED TO A RECEIVED REP THAT WOULD WAIT TODAY (MNE-001-1329, #1529)
//
// The linkage now asks a received REP for its FechaPago, an account of the
// entity and one live bill. What it linked before asking stays as it is: its
// entry is posted and its VAT may be filed. This census reads and names it,
// for `ap check`; whether to reverse a payment is the accountant's call.
//
// The account is asked only of a payment the REP itself created (its memo is
// the linkage's own): one recorded by hand names the account a person chose,
// and it is the way out the linkage offers.
// ============================================================

/** A payment `rep-linked-in-doubt` names, once per reason. */
export interface LinkedRepInDoubt {
  payment_number: string;
  vendor: string;
  /** YYYY-MM-DD. */
  paid_on: string;
  /** In the payment's own currency, two decimals. */
  amount: string;
  currency: string;
  rep_uuid: string;
  why: 'no_date' | 'account' | 'annulled_bill' | 'two_bills';
  /** The last four digits of the account, or the numbers of the bills; empty for a date. */
  what: string;
}

interface LinkedRow extends Omit<LinkedRepInDoubt, 'why' | 'what'> {
  id: string;
  node: number;
  created_by_rep: boolean;
  xml_content: string | null;
  annulled: string | null;
  repeated: string | null;
}

/** The forms that move an account of a bank: check, transfer and debit card. */
const BANK_FORMS = ['02', '03', '28'];
/** The REPs are read a page at a time: each row carries its XML. */
const PAGE = 200;

/** The payment node a payment was linked to, or null when its XML is missing or does not parse. */
function nodeOf(row: LinkedRow): PagoREP | null {
  if (!row.xml_content) return null;
  try {
    return extractPagosCompletos(new CFDIParser().parse(row.xml_content))[row.node] ?? null;
  } catch {
    return null;
  }
}

export async function linkedRepsInDoubt(entityId: string): Promise<LinkedRepInDoubt[]> {
  // Active or not: an account closed since then was still of the entity.
  const ours = (await query<OwnAccountIdentifiers>(
    `SELECT clabe_encrypted, account_number_encrypted, iban FROM bank_accounts WHERE entity_id = $1`, [entityId]
  )).rows.flatMap(identifiersOf);

  const found: LinkedRepInDoubt[] = [];
  let after: string | null = null;
  for (;;) {
    const page: LinkedRow[] = (await query<LinkedRow>(
      `SELECT vp.id, vp.payment_number, v.company_name AS vendor, vp.payment_date::text AS paid_on,
              vp.payment_amount::numeric(19,2)::text AS amount, vp.currency_code AS currency,
              lower(vp.cfdi_uuid) AS rep_uuid, vp.cfdi_pago_indice AS node,
              lower(vp.memo) IS NOT DISTINCT FROM lower('REP ' || vp.cfdi_uuid) AS created_by_rep,
              doc.xml_content, applied.annulled, applied.repeated
         FROM vendor_payments vp
         JOIN vendors v ON v.id = vp.vendor_id AND v.entity_id = vp.entity_id
         LEFT JOIN xml_documents doc ON doc.entity_id = vp.entity_id AND lower(doc.cfdi_uuid) = lower(vp.cfdi_uuid)
         LEFT JOIN LATERAL (
           SELECT string_agg(DISTINCT b.bill_number::text COLLATE "C", ', ' ORDER BY b.bill_number::text COLLATE "C")
                    FILTER (WHERE b.status IN ('void', 'cancelled') OR ${CANCELLED_AT_SAT}) AS annulled,
                  string_agg(DISTINCT ${LIVE_BILLS} COLLATE "C", ', ')
                    FILTER (WHERE (SELECT count(*) FROM bills l
                                    WHERE l.entity_id = x.entity_id AND lower(l.cfdi_uuid) = lower(x.cfdi_uuid)
                                      AND l.status NOT IN ('void', 'cancelled')) > 1) AS repeated
             FROM payment_applications pa
             JOIN bills b ON b.id = pa.bill_id AND b.entity_id = vp.entity_id
             CROSS JOIN LATERAL (
               SELECT b.entity_id, b.cfdi_uuid,
                      (SELECT d.sat_validation_status FROM xml_documents d
                        WHERE d.entity_id = b.entity_id AND lower(d.cfdi_uuid) = lower(b.cfdi_uuid)) AS sat_validation_status
             ) x
            WHERE pa.payment_id = vp.id AND pa.unapplied_at IS NULL
         ) applied ON true
        WHERE vp.entity_id = $1 AND vp.cfdi_uuid IS NOT NULL AND vp.cfdi_pago_indice IS NOT NULL
          AND vp.status = 'completed' AND ($2::uuid IS NULL OR vp.id > $2)
        ORDER BY vp.id LIMIT ${PAGE}`,
      [entityId, after]
    )).rows;
    for (const row of page) {
      const { payment_number, vendor, paid_on, amount, currency, rep_uuid } = row;
      const name = (why: LinkedRepInDoubt['why'], what = '') =>
        found.push({ payment_number, vendor, paid_on, amount, currency, rep_uuid, why, what });
      const node = nodeOf(row);
      if (node && paymentDateOf(node) === null) name('no_date');
      const stated = bare(node?.payerAccount);
      const form = node?.formaDePagoP ?? '';
      if (row.created_by_rep && stated !== '' && BANK_FORMS.includes(form) && statesAnAccount(form, stated) && !ours.includes(stated)) {
        name('account', stated.slice(-4));
      }
      if (row.annulled) name('annulled_bill', row.annulled);
      if (row.repeated) name('two_bills', row.repeated);
    }
    if (page.length < PAGE) break;
    after = page[page.length - 1].id;
  }
  return found.sort((a, b) => (a.payment_number < b.payment_number ? -1 : a.payment_number > b.payment_number ? 1 : 0));
}
