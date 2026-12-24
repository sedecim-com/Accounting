import Decimal from 'decimal.js';
import type pg from 'pg';
import { atMinorUnit } from '../fx/conversion.js';

// MNE-001-862 part 2e (#1066) · EVERY SHARE THIS FILE GIVES IS IN CENTS.
// The ledger posts what these functions return, and it holds cents: a share
// is rounded half up to the minor unit of the functional currency
// (`atMinorUnit`), and the part that takes the remainder takes it whole, so
// the parts still add up. Where the whole is a figure read back that may hold
// a fraction posted before, it is cut down: the fraction stays on its account
// for MNE-001-863 and no entry carries it further.

/**
 * MNE-001-458 (#623) · THE TREATMENT A CUSTOMER ADVANCE IS RECORDED WITH.
 *
 * An advance collected before the sale causes its IVA the day the money
 * arrives (LIVA art. 1-B; NIF D-1 in `nif-registro.md`). Its rate is a fact
 * the accountant states, never a default: 16 or 0 (LIVA arts. 1 and 2-A),
 * 8 (the border region), exempt, or not subject to IVA.
 */
export const ADVANCE_TREATMENTS = ['16', '8', '0', 'exempt', 'not-subject'] as const;
export type AdvanceTreatment = (typeof ADVANCE_TREATMENTS)[number];

export interface AdvanceSplit {
  treatment: AdvanceTreatment;
  /** `customer_payments.advance_factor_type`: a 0 % rate and an exemption carry no IVA and are declared apart. */
  factorType: 'tasa' | 'exento' | 'no_objeto';
  /** A percent with two decimals; null unless the factor type is 'tasa'. */
  taxRate: string | null;
  base: string;
  iva: string;
  /**
   * MNE-001-462 · The excess of a collection left on account whose treatment
   * nobody stated takes the one of the invoices it collects: their numbers,
   * and what was assumed when they carry several (`treatmentOfSale`).
   */
  from?: { invoices: string; assumed: 'highest' | 'exempt' | null };
}

export function isAdvanceTreatment(value: string): value is AdvanceTreatment {
  return (ADVANCE_TREATMENTS as readonly string[]).includes(value);
}

/**
 * The cash of an advance includes its IVA: the base is the cash over
 * 1 + rate, rounded half up to the cent, and the IVA is the difference, so
 * the two add up to the cash and the entry foots.
 */
export function splitAdvance(cash: string, treatment: AdvanceTreatment): AdvanceSplit {
  const amount = new Decimal(cash);
  if (treatment === 'exempt' || treatment === 'not-subject') {
    const factorType = treatment === 'exempt' ? 'exento' : 'no_objeto';
    return { treatment, factorType, taxRate: null, base: amount.toFixed(2), iva: '0.00' };
  }
  const rate = new Decimal(treatment);
  const base = amount.div(rate.div(100).plus(1)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return { treatment, factorType: 'tasa', taxRate: rate.toFixed(2), base: base.toFixed(2), iva: amount.minus(base).toFixed(2) };
}

/** MNE-001-421 · The spellings a typed invoice line already uses for the two treatments with no rate. */
const TYPED_AS: Record<string, AdvanceTreatment> = { exento: 'exempt', 'no-objeto': 'not-subject' };
/** Everything `--tax-rate` reads, for the message that refuses anything else. */
export const ADVANCE_TREATMENTS_AS_TYPED = [...ADVANCE_TREATMENTS, ...Object.keys(TYPED_AS)].join(', ');

/** `--tax-rate` as the accountant types it; null for anything outside the list, which the caller refuses. */
export function readAdvanceTreatment(typed: string): AdvanceTreatment | null {
  const value = typed.trim().toLowerCase();
  const treatment = TYPED_AS[value] ?? value;
  return isAdvanceTreatment(treatment) ? treatment : null;
}

/** The treatment a stored receipt was recorded with, read back from its two columns; null when it carries none. */
export function storedAdvanceTreatment(factorType: string | null, taxRate: string | null): AdvanceTreatment | null {
  if (factorType === null) return null;
  if (factorType === 'exento') return 'exempt';
  if (factorType === 'no_objeto') return 'not-subject';
  return new Decimal(taxRate ?? '0').toString() as AdvanceTreatment;
}

/**
 * MNE-001-422 · What one allocation takes from a receipt's advance.
 *
 * The cash on account that carries no advance IVA goes first (`plain`), and
 * the advance after it: no norm orders how cash on account is consumed, and
 * this order means that undoing an application and making it again never
 * moves the advance's IVA (a systems rule, ADR-0006 Decision 2). The IVA the
 * advance's cash carries is a cumulative target, the advance's IVA times the
 * share of it consumed, minus what was already cancelled: the telescope of
 * `ivaToReclassify`, with the receipt as the document, so the last part
 * cancels exactly the rest. Amounts at the minor unit (MNE-001-862).
 */
export interface AdvanceTake {
  /** The advance, base plus IVA, as the receipt stored it. */
  total: string;
  iva: string;
  /** The advance's cash already taken, and its IVA already cancelled, by live allocations (and earlier ones of the same event). */
  consumed: string;
  cancelled: string;
  /** Cash on account that is no advance, not yet taken. */
  plain: string;
  /** The cash this allocation applies. */
  applied: string;
}

export function takeFromAdvance(t: AdvanceTake): { plain: string; base: string; iva: string } {
  const total = new Decimal(t.total);
  const consumed = new Decimal(t.consumed);
  const applied = new Decimal(t.applied);
  const plain = Decimal.min(applied, Decimal.max(new Decimal(t.plain), 0));
  const fromAdvance = Decimal.min(applied.minus(plain), Decimal.max(total.minus(consumed), 0));
  if (fromAdvance.lessThanOrEqualTo(0)) return { plain: applied.toFixed(4), base: '0.0000', iva: '0.0000' };
  const after = consumed.plus(fromAdvance);
  const target = after.greaterThanOrEqualTo(total)
    ? new Decimal(t.iva)
    : atMinorUnit(new Decimal(t.iva).times(after).dividedBy(total));
  const iva = atMinorUnit(Decimal.min(Decimal.max(target.minus(t.cancelled), 0), fromAdvance), 'down');
  return { plain: applied.minus(fromAdvance).toFixed(4), base: fromAdvance.minus(iva).toFixed(4), iva: iva.toFixed(4) };
}

/**
 * MNE-001-590 (#792) · The IEPS that one allocation takes from the cash on
 * account, caused when it was collected (`iepsKeptOnAccount`): the pool's own
 * ratio, `left` × `fromAdvance` / `cashLeft`, at the minor unit, half up. It is
 * read on what is left, so the take that empties the pool gets the exact
 * remainder and the parts never drift.
 */
export function iepsTakeOf(t: { left: string; cashLeft: string; fromAdvance: string }): string {
  const left = Decimal.max(new Decimal(t.left), 0);
  const from = new Decimal(t.fromAdvance);
  if (!from.greaterThan(0) || !left.greaterThan(0)) return '0.0000';
  if (from.greaterThanOrEqualTo(t.cashLeft)) return atMinorUnit(left, 'down').toFixed(4);
  return atMinorUnit(left.times(from).dividedBy(t.cashLeft)).toFixed(4);
}

/**
 * MNE-001-608 (#792) · What a held cheque's cashing causes of the IEPS its cash
 * back on account carries (`held`, per invoice), once the cash its live rows
 * took from that pool before the cashing is out (`defer_to_cashing`, 573):
 * those rows took no IEPS, and the cashing releases their own invoices' IEPS
 * from 2181, so the cash they took carries none. The take is the pool's own
 * ratio (`iepsTakeOf` over all `consumed` of `cash`), the same as cashing first
 * and applying after, and what is left is split by `capKept`.
 */
export function heldIepsLeft(held: readonly string[], pool: { cash: string; consumed: string }): string[] {
  const total = held.reduce((s, h) => s.plus(h), new Decimal(0));
  const take = iepsTakeOf({ left: total.toFixed(4), cashLeft: pool.cash, fromAdvance: pool.consumed });
  return capKept(held, total.minus(take).toFixed(4));
}

/**
 * MNE-001-462 · What the cash an unapply puts back on account carries, on a
 * receipt recorded with a treatment.
 *
 * Under the owner's «no re-park» (#623, 17 Nov 2026; LIVA art. 1-B) the cash
 * on account of such a receipt is a taxed advance: its IVA was caused when it
 * was collected, by the invoice it paid or by the advance it was, and an
 * unapply moves no money. So the part of an allocation that took no advance
 * (`plain`, the record-time cash of a collection with an excess) goes back as
 * an advance at the receipt's own treatment, as part 6 returns an advance at
 * its declared rate (#623, comment 7005284036), split row by row as the
 * advance itself was (`splitAdvance`). Unapply posts it, and the advance a
 * later application consumes, and the IVA paper, read it with this same
 * function, so the three agree to the cent.
 */
export function backAsAdvance(plain: readonly string[], treatment: AdvanceTreatment): { cash: string; base: string; iva: string } {
  let cash = new Decimal(0);
  let iva = new Decimal(0);
  for (const p of plain) {
    if (!new Decimal(p).greaterThan(0)) continue;
    cash = cash.plus(p);
    iva = iva.plus(splitAdvance(new Decimal(p).toFixed(2), treatment).iva);
  }
  return { cash: cash.toFixed(4), base: cash.minus(iva).toFixed(4), iva: iva.toFixed(4) };
}

/**
 * MNE-001-572 · The cash a receipt's unapplies put back on account that took
 * no advance, as `backAsAdvance` splits it at the receipt's treatment. One
 * reader for the three that must agree to the cent: what is left of the
 * advance (`advanceLeft`), and the IVA a cheque's cashing causes for the cash
 * an unapply put back while the cheque was held (`pendingRelease`). Every
 * closed allocation of a held cheque was closed while it was held, because a
 * cheque is cashed once. Entity-scoped in the SQL.
 */
export async function advanceBackOnAccount(
  client: pg.PoolClient,
  entityId: string,
  receiptId: string,
  treatment: AdvanceTreatment
): Promise<{ cash: string; base: string; iva: string }> {
  const r = await client.query<{ plain: string }>(
    `SELECT (pa.amount_applied - pa.advance_base_amount - pa.advance_iva_amount)::text AS plain
       FROM payment_allocations pa
       JOIN customer_payments cp ON cp.id = pa.payment_id AND cp.entity_id = $2
      WHERE pa.payment_id = $1 AND pa.unapplied_at IS NOT NULL`,
    [receiptId, entityId]
  );
  return backAsAdvance(r.rows.map((x) => x.plain), treatment);
}

/**
 * MNE-001-574 (#792) · The cash a receipt with no treatment has back on
 * account carrying IVA its collection caused: the plain cash of the closed
 * allocations whose unapply kept that IVA, and the IVA each stored
 * (`unapply_kept_iva_amount`, migration 338), never a recomputation. A later
 * application takes from it as from an advance (`takeFromAdvance`), so the
 * IVA is cancelled against the share it releases instead of caused again
 * (LIVA art. 1-B). Entity-scoped in the SQL.
 *
 * MNE-001-591 (#792, decision (A), follow-up 1) · Where a credit note capped
 * what a row kept, only part of its plain cash carries that IVA
 * (`keptCashOf`): the rest is what the note credited the customer, owed back
 * and carrying none, and falls into the caller's plain cash. `own` names the
 * invoices whose rows were capped: cash applied again to one of them is that
 * invoice's own collected consideration, so it takes the pool first.
 */
export interface KeptPool {
  cash: string;
  iva: string;
  /**
   * MNE-001-591 · The invoices whose rows a credit note capped (`kept` below `keptIvaOf`), and, MNE-001-593,
   * those a later note restituted from this cash (`keptRestitutions`).
   */
  own: ReadonlySet<string>;
}

/**
 * MNE-001-593 (#814, decision (A)) · Every tag a credit note's restitution
 * from kept cash leaves on its 2150 line (`postCreditNoteEntry`).
 * `kept_restitution: { payment_id, invoice_id }`.
 */
export const KEPT_RESTITUTION_TAG = 'kept_restitution';

/**
 * MNE-001-607 (#792, decision (A), risk 2 of #891) · The tag a credit note
 * leaves on its 2125 line for the IVA it restituted from a held cheque's cash
 * kept on account (`postCreditNoteEntry`): none of it was in 2120 yet, so the
 * note takes it from 2125 alone, and the cashing causes the marker less it.
 * `held_restitution: { payment_id, invoice_id }`.
 */
export const HELD_RESTITUTION_TAG = 'held_restitution';

export interface KeptRestitution {
  invoiceId: string;
  noteNumber: string;
  /** The IVA the note restituted from this receipt's kept cash, as posted. */
  iva: string;
  /** The invoice's total and IVA, whose ratio gives the cash that IVA covered (`restitutedCash`). */
  total: string;
  tax: string;
  /**
   * MNE-001-607 · Taken from a held cheque's cash (`held_restitution`): the note took it from 2125 alone, so
   * a reversal of the receipt has no 2150 / 2120 pair to take out for it.
   */
  held: boolean;
}

/**
 * MNE-001-593 · What credit notes restituted from one receipt's cash kept on
 * account, one row per note and invoice: the tagged 2150 lines of posted,
 * unreversed note entries. A reversed note stops counting by itself.
 * Entity-scoped in the SQL.
 *
 * MNE-001-607 · and the tagged 2125 lines of a note issued while the cheque
 * was held (`held_restitution`), read as their debit: the cash they cover is
 * owed back too, so the pool, the cashing and a later note read them alike.
 */
export async function keptRestitutions(client: pg.PoolClient, entityId: string, receiptId: string): Promise<KeptRestitution[]> {
  const r = await client.query<{ invoice_id: string; note_number: string; iva: string; total: string; tax: string; held: boolean }>(
    `SELECT i.id::text AS invoice_id, cn.credit_note_number AS note_number,
            SUM(CASE WHEN t.held THEN COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)
                     ELSE COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0) END)::text AS iva,
            i.total_amount::text AS total, i.tax_amount::text AS tax, t.held
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id AND je.entity_id = $1 AND je.source_type = 'credit_note'
                              AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL AND je.is_reversal = false
       JOIN credit_notes cn ON cn.id = je.source_id AND cn.entity_id = $1
      CROSS JOIN LATERAL (SELECT l.tags ? '${HELD_RESTITUTION_TAG}' AS held,
                                 COALESCE(l.tags -> '${KEPT_RESTITUTION_TAG}', l.tags -> '${HELD_RESTITUTION_TAG}') AS tag) t
       JOIN invoices i ON i.id::text = t.tag ->> 'invoice_id' AND i.entity_id = $1
      WHERE t.tag ->> 'payment_id' = $2::text
      GROUP BY i.id, cn.credit_note_number, i.total_amount, i.tax_amount, t.held
      ORDER BY cn.credit_note_number`,
    [entityId, receiptId]
  );
  return r.rows.map((x) => ({ invoiceId: x.invoice_id, noteNumber: x.note_number, iva: x.iva, total: x.total, tax: x.tax, held: x.held }));
}

/**
 * MNE-001-593 · The cash a restitution of `iva` from kept cash covers: the
 * price it lowered with its IVA, `iva` × total / tax of the invoice, at the
 * minor unit, half up. That cash is now owed back to the customer and carries
 * no IVA. An invoice with no IVA covers none.
 */
export function restitutedCash(iva: string, total: string, tax: string): string {
  if (!new Decimal(tax).greaterThan(0)) return '0.0000';
  return atMinorUnit(new Decimal(iva).times(total).dividedBy(tax)).toFixed(4);
}

/**
 * MNE-001-593 (#814, decision (A)) · H: the IVA of an invoice's price whose
 * cash the firm still holds on account, kept caused, receipt by receipt. For
 * each live receipt with closed rows on the invoice that kept IVA, the
 * smaller of what those rows kept less what notes already restituted from it
 * for this invoice, and what its pool still holds (`keptOnAccount`, net of
 * every restitution) less the IVA its live rows took from it. A note on the
 * invoice restitutes up to H from 2120 (LIVA art. 7), as a note on a
 * collected invoice does. Entity-scoped in the SQL.
 *
 * MNE-001-586 · A cheque the bank has not cashed holds none: its rows' marker
 * is IVA the cashing will cause (LIVA art. 1-B, second paragraph), not yet in
 * 2120, so there is nothing there to restitute.
 *
 * MNE-001-607 · With `held`, only those cheques, read the same way: what a
 * note may still restitute from their marker, which it takes from 2125 and
 * the cashing then does not cause (decision (A)).
 */
export async function issuedVatKeptOnAccount(
  client: pg.PoolClient,
  entityId: string,
  invoiceId: string,
  opts: { held?: boolean } = {}
): Promise<{ paymentId: string; paymentNumber: string; iva: string }[]> {
  // MNE-001-607 · `held` reads the other side: what held cheques' rows marked for their cashing, by the same rule.
  const marked = await client.query<{ payment_id: string; payment_number: string; marked: string }>(
    `SELECT cp.id::text AS payment_id, cp.payment_number, SUM(pa.unapply_kept_iva_amount)::text AS marked
       FROM payment_allocations pa
       JOIN customer_payments cp ON cp.id = pa.payment_id AND cp.entity_id = $1 AND cp.status = 'completed'
      WHERE pa.invoice_id = $2 AND pa.unapplied_at IS NOT NULL AND pa.unapply_kept_iva_amount > 0
        AND (cp.payment_method = 'check' AND cp.check_cashed_tx_id IS NULL) = $3::boolean
      GROUP BY cp.id, cp.payment_number
      ORDER BY cp.payment_number`,
    [entityId, invoiceId, opts.held === true]
  );
  const out: { paymentId: string; paymentNumber: string; iva: string }[] = [];
  for (const row of marked.rows) {
    const restituted = (await keptRestitutions(client, entityId, row.payment_id))
      .filter((x) => x.invoiceId === invoiceId)
      .reduce((sum, x) => sum.plus(x.iva), new Decimal(0));
    const pool = await keptOnAccount(client, entityId, row.payment_id);
    const took = (await client.query<{ took: string }>(
      `SELECT COALESCE(SUM(pa.advance_iva_amount), 0)::text AS took
         FROM payment_allocations pa
         JOIN customer_payments cp ON cp.id = pa.payment_id AND cp.entity_id = $2
        WHERE pa.payment_id = $1 AND pa.unapplied_at IS NULL`,
      [row.payment_id, entityId]
    )).rows[0]?.took ?? '0';
    const holds = Decimal.min(new Decimal(row.marked).minus(restituted), new Decimal(pool.iva).minus(took));
    if (holds.greaterThan(0)) out.push({ paymentId: row.payment_id, paymentNumber: row.payment_number, iva: holds.toFixed(4) });
  }
  return out;
}

export async function keptOnAccount(
  client: pg.PoolClient,
  entityId: string,
  receiptId: string
): Promise<KeptPool> {
  const r = await client.query<{ invoice_id: string; amount: string; plain: string; released: string | null; kept: string }>(
    `SELECT pa.invoice_id::text, pa.amount_applied::text AS amount,
            (pa.amount_applied - pa.advance_base_amount - pa.advance_iva_amount)::text AS plain,
            pa.iva_reclass_amount::text AS released, pa.unapply_kept_iva_amount::text AS kept
       FROM payment_allocations pa
       JOIN customer_payments cp ON cp.id = pa.payment_id AND cp.entity_id = $2
      WHERE pa.payment_id = $1 AND pa.unapplied_at IS NOT NULL AND pa.unapply_kept_iva_amount IS NOT NULL`,
    [receiptId, entityId]
  );
  let cash = new Decimal(0);
  let iva = new Decimal(0);
  const own = new Set<string>();
  for (const row of r.rows) {
    const carrying = keptCashOf(row);
    cash = cash.plus(carrying);
    iva = iva.plus(row.kept);
    if (new Decimal(row.kept).lessThan(keptIvaOf(row))) own.add(row.invoice_id);
  }
  // MNE-001-593: what a credit note restituted from this cash leaves it, its covered cash now owed back
  // and carrying none; the invoice's cash applied again takes the rest first, as a capped row's does.
  for (const x of r.rows.length > 0 ? await keptRestitutions(client, entityId, receiptId) : []) {
    iva = iva.minus(x.iva);
    cash = cash.minus(restitutedCash(x.iva, x.total, x.tax));
    own.add(x.invoiceId);
  }
  return { cash: Decimal.max(cash, 0).toFixed(4), iva: Decimal.max(iva, 0).toFixed(4), own };
}

/**
 * MNE-001-591 (#792, decision (A), follow-up 1) · The cash that carries a
 * row's kept IVA. A row that kept its full share (`keptIvaOf`) carries it on
 * all its plain cash, so a row no note capped is unchanged; one a note capped
 * carries it on plain × kept / full, at the minor unit, half up: the cash of
 * the balance owed again (LIVA arts. 1-B and 7). A row that kept nothing
 * carries nothing. Reads only stored facts.
 */
export function keptCashOf(row: { amount: string; plain: string; released: string | null; kept: string | null }): string {
  if (row.kept === null || !new Decimal(row.kept).greaterThan(0)) return '0.0000';
  const full = new Decimal(keptIvaOf(row));
  if (new Decimal(row.kept).greaterThanOrEqualTo(full)) return new Decimal(row.plain).toFixed(4);
  return atMinorUnit(new Decimal(row.plain).times(row.kept).dividedBy(full)).toFixed(4);
}

/**
 * MNE-001-574 · The IVA one allocation's unapply keeps caused: the share of
 * its stored release that its plain cash carried, g × plain / amount at the
 * minor unit, half up, so a row that took no advance keeps g whole. A row with
 * no stored release (written before 049) keeps nothing and is estimated and
 * re-parked as before.
 */
export function keptIvaOf(row: { amount: string; plain: string; released: string | null }): string {
  if (row.released === null) return '0.0000';
  const released = new Decimal(row.released);
  const plain = new Decimal(row.plain);
  if (!released.greaterThan(0) || !plain.greaterThan(0)) return '0.0000';
  if (plain.greaterThanOrEqualTo(row.amount)) return released.toFixed(4);
  return atMinorUnit(released.times(plain).dividedBy(row.amount)).toFixed(4);
}

/**
 * MNE-001-604 (#792) · The IEPS an unapply gives back to the cash on account
 * beyond the invoice's share: per row read back by `iepsTakenByRows`, its
 * take e, less the part of its release r that the cash from the pool settled
 * (r less `keptIvaOf`'s plain share, which stays kept as before), so the cash
 * goes back with what it carried, as the advance IVA does (MNE-001-461).
 * Signed. A row with no reading (written before) gives 0.
 */
export function iepsBackOf(
  rows: readonly { amount: string; plain: string; read?: { released: string; taken: string } }[]
): string {
  return rows.reduce((sum, r) => {
    if (!r.read) return sum;
    const fromPool = new Decimal(r.read.released).minus(keptIvaOf({ amount: r.amount, plain: r.plain, released: r.read.released }));
    return sum.plus(r.read.taken).minus(fromPool);
  }, new Decimal(0)).toFixed(4);
}

/**
 * MNE-001-574 with MNE-001-581 (#792, decision (A)) · The rows' kept IVA,
 * capped at `cap`: after a credit note the cash keeps caused only what goes
 * back to 2125 for the balance owed again (LIVA art. 7: the note's
 * restitution stands). Each row keeps its share of the cap, at the minor unit,
 * the last row that keeps any taking the remainder, so the rows add up to it.
 * Under the cap the rows are returned as they are.
 */
export function capKept(kept: readonly string[], cap: string): string[] {
  const sum = kept.reduce((s, k) => s.plus(k), new Decimal(0));
  const limit = Decimal.max(new Decimal(cap), 0);
  if (sum.lessThanOrEqualTo(limit)) return [...kept];
  return shareBy(kept, limit);
}

/**
 * `amount` split across rows by their `weights`, at the minor unit, half up,
 * the last row with any weight taking the remainder, so the shares add up to
 * it. A row with no weight gets 0, and so do all when no row has any.
 */
export function shareBy(weights: readonly string[], amount: Decimal): string[] {
  const sum = weights.reduce((s, w) => s.plus(Decimal.max(new Decimal(w), 0)), new Decimal(0));
  const last = weights.reduce((at, w, i) => (new Decimal(w).greaterThan(0) ? i : at), -1);
  let given = new Decimal(0);
  return weights.map((w, i) => {
    if (!new Decimal(w).greaterThan(0) || !sum.greaterThan(0)) return new Decimal(0).toFixed(4);
    const share = i === last
      ? amount.minus(given)
      : atMinorUnit(new Decimal(w).times(amount).dividedBy(sum));
    given = given.plus(share);
    return share.toFixed(4);
  });
}

/**
 * MNE-001-592 (#814, decision (A) on #792) · After a credit note, what an
 * unapply's cash carries back. Of the IVA the rows `released`, `noteKept`
 * stays in 2120 (`keptAfterNotes`) and `back` goes back to 2125. Of the
 * advance IVA they would restore (`advanceIva`: their c plus their
 * `backAsAdvance` IVA), what the note restituted is not caused again: no
 * more than `noteKept`, because the note reduced the consideration and
 * restituted its IVA (LIVA art. 7) and no money is received again (art. 1-B).
 * `kept` is what the cash still carries back on account. The cap is the
 * note's, not `back`: when the advance's rate is above the invoice's, c − g
 * stays caused, as MNE-001-461 keeps it.
 */
export function restitutedOf(
  advanceIva: Decimal.Value,
  released: Decimal.Value,
  noteKept: Decimal.Value
): { restituted: string; kept: string; back: string } {
  const advance = Decimal.max(new Decimal(advanceIva), 0);
  const note = Decimal.max(new Decimal(noteKept), 0);
  const restituted = Decimal.min(advance, note);
  return {
    restituted: restituted.toFixed(4),
    kept: advance.minus(restituted).toFixed(4),
    back: Decimal.max(new Decimal(released).minus(note), 0).toFixed(4),
  };
}

/**
 * MNE-001-592 · Each closing row's share of `restituted`, by the advance IVA
 * it carried back (`weights`: its c plus its `backAsAdvance` IVA), which the
 * row stores (`unapply_restituted_iva_amount`, migration 342).
 */
export function restitutedByRow(weights: readonly string[], restituted: string): string[] {
  return shareBy(weights, Decimal.max(new Decimal(restituted), 0));
}

/**
 * MNE-001-585 (#792, part 2/3) · The day an allocation's IVA release was
 * posted: the day it was applied (`applied_on`, or the receipt's date for a
 * row written before migration 332), or, for a cheque whose IVA waited for
 * the bank (MNE-001-556), the cashing day when it is later. Dates are
 * YYYY-MM-DD.
 */
export function releaseDayOf(
  appliedOn: string | null,
  receipt: { paymentDate: string; paymentMethod: string; checkCashedOn: string | null }
): string {
  const day = appliedOn ?? receipt.paymentDate;
  const cashed = receipt.paymentMethod === 'check' ? receipt.checkCashedOn : null;
  return cashed !== null && cashed > day ? cashed : day;
}

/**
 * MNE-001-586 (#792, part 3/3) · What each row of a held cheque's unapply
 * keeps for the cashing: `share` is the IVA the cashing would have released
 * for these rows (the invoice's telescope, less what they stored), and only
 * the plain cash carries it, so the rows keep share × plain / amount at the
 * minor unit, half up, split by each row's plain cash, the last such row taking
 * the exact remainder. A row that took cash from the pool gives that back on
 * its own (`deferredAdvanceIva` stops subtracting it at the cashing).
 */
export function heldKeptByRow(share: Decimal.Value, rows: readonly { amount: string; plain: string }[]): string[] {
  const zero = rows.map(() => '0.0000');
  const amount = rows.reduce((s, r) => s.plus(r.amount), new Decimal(0));
  const plains = rows.map((r) => Decimal.max(new Decimal(r.plain), 0));
  const plain = plains.reduce((s, p) => s.plus(p), new Decimal(0));
  if (!new Decimal(share).greaterThan(0) || !amount.greaterThan(0) || !plain.greaterThan(0)) return zero;
  const target = plain.greaterThanOrEqualTo(amount)
    ? new Decimal(share)
    : atMinorUnit(new Decimal(share).times(plain).dividedBy(amount));
  const last = plains.map((p) => p.greaterThan(0)).lastIndexOf(true);
  let given = new Decimal(0);
  return plains.map((p, i) => {
    if (!p.greaterThan(0)) return '0.0000';
    const mine = i === last ? target.minus(given) : atMinorUnit(target.times(p).dividedBy(plain));
    given = given.plus(mine);
    return mine.toFixed(4);
  });
}

/**
 * MNE-001-585 · Under `plain_receipt_unapply_iva = repark_same_month`, which
 * rows still keep their IVA caused: a row whose release (`releasedOn`, by
 * `releaseDayOf`) is in the calendar month of the unapply re-parks and keeps
 * 0, as the correction of an error before that month is declared; one of an
 * earlier month keeps it, because re-parking there would lower a month that
 * may already be declared (CFF art. 32), and `laterMonth` says so. Each row
 * is decided on its own.
 */
export function reparkSameMonth(
  kept: readonly string[],
  releasedOn: readonly string[],
  unapplyDate: string
): { kept: string[]; laterMonth: boolean } {
  const month = unapplyDate.slice(0, 7);
  let laterMonth = false;
  const out = kept.map((k, i) => {
    if (!new Decimal(k).greaterThan(0)) return k;
    if (releasedOn[i].slice(0, 7) === month) return new Decimal(0).toFixed(4);
    laterMonth = true;
    return k;
  });
  return { kept: out, laterMonth };
}

/**
 * MNE-001-572 · Whether applying a held cheque's advance would cancel IVA
 * nobody has caused (LIVA art. 1-B, second paragraph): the cash takes IVA
 * from the advance (c > 0) while the cheque is not cashed, and the invoice's
 * own IVA for that cash does not offset it in the invoice's month. A PPD
 * invoice parks its IVA and a held cheque releases none of it; a PUE invoice
 * at another treatment, or one with several, carries other IVA than the
 * advance's. A PUE invoice at the receipt's single treatment is applied: its
 * entry cancels in its own month the IVA its issuance caused, and the
 * cashing causes the advance's on the bank's day (the owner's PUE ruling of
 * 19 Nov 2026 on #789).
 */
export function cancelsUncausedIva(a: {
  held: boolean;
  /** The advance's IVA this cash takes (c). */
  iva: string;
  ppd: boolean;
  /** The invoice's treatment (`treatmentOfSales`); null when it has none to read. */
  sale: { treatment: AdvanceTreatment; assumed: string | null } | null;
  receipt: AdvanceTreatment | null;
}): boolean {
  if (!a.held || !new Decimal(a.iva).greaterThan(0)) return false;
  if (a.ppd) return true;
  return a.sale === null || a.sale.assumed !== null || a.sale.treatment !== a.receipt;
}

/** How that note starts. `invoice line set` finds by it the receipts whose treatment nobody stated (MNE-001-1380). */
export const EXCESS_FROM_SALE = ' · excess on account is an advance';

/** MNE-001-462 · The note an entry carries when the excess took its treatment from the invoices it collects. */
export function advanceSourceNote(split: Pick<AdvanceSplit, 'treatment' | 'from'>): string {
  if (!split.from) return '';
  const rate = split.treatment === 'exempt' ? ', exempt' : split.treatment === 'not-subject' ? ', not subject to IVA' : ` at ${split.treatment} %`;
  const why = split.from.assumed === 'highest'
    ? ' (several rates: the highest assumed)'
    : split.from.assumed === 'exempt'
      ? ' (several treatments, none with IVA: exempt assumed)'
      : '';
  return `${EXCESS_FROM_SALE}${rate}, from ${split.from.invoices}${why}`;
}
