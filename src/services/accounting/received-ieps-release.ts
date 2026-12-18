import Decimal from 'decimal.js';
import type pg from 'pg';
import { AccountingError } from '../../utils/errors.js';
import { atMinorUnit, convertirImporte } from '../fx/conversion.js';
import { sumTax } from '../xml-ingestion/cfdi-amounts.js';
import type { CFDIParsed } from '../xml-ingestion/cfdi-parser.js';
import type { AccountRole } from '../xml-ingestion/cfdi-taxonomy.js';
import { entityUsesCashBasisIva, ivaToReclassify, RELEASE_DECIMALS } from './iva-cash-basis.js';
import type { JeLine } from './ar-ap-posting.js';
import { RECEIVED_IEPS_PENDING_ROLE } from './ieps-roles.js';
import { queryReceivedIepsParkedByBill } from '../reporting/report-service.js';

// ============================================================
// A RECEIVED IEPS IS CREDITED WHEN IT IS PAID (MNE-001-495 · #694 part 2)
//
// LIEPS art. 4o., fr. V (quoted from its source in src/ai/docs/payables.md):
// the IEPS transferred to the taxpayer is creditable once it is effectively
// paid to whoever transferred it. No line by MetodoPago, so there is no method
// test here: what the bill parked decides, PUE or PPD. When the panel's IEPS
// treatment makes it creditable, the bill parks its IEPS in the pending role
// (part 3 seeds it, 1166); each payment moves its pro rata share to the
// creditable role (1165), in the payment's own entry, so a reversal mirrors
// it, and stores it on the application (`ieps_reclass_amount`, migration 409).
//
// THE BASE is the bill's whole IEPS: its CFDI's 003 transfers, never the
// header, which holds the VAT alone (MNE-001-488). The share is the
// difference of two cumulative targets (`ivaToReclassify`), so two halves
// release 40.00 and 40.00 and the last payment the exact remainder.
//
// THE CAP is what the bill's own entry and an entry sourced from it (part 4's
// correction) put on the pending role, read in two hops as `ivaStillParked`
// does, less what the live applications stored. A bill that parked nothing
// (any bill until part 3 seeds the role, an entity whose IEPS is cost, a CFDI
// with no IEPS) has a cap of zero, and its payments store 0 and post nothing.
//
// A short-paid bill's written-off share is never paid, so never creditable:
// it leaves the pending role with the write-off, as its VAT does.
// ============================================================

// The pending role lives in the leaf ieps-roles.ts, which the report layer reads too.
export { RECEIVED_IEPS_PENDING_ROLE } from './ieps-roles.js';
/** Where a paid received IEPS is creditable (1165). */
export const RECEIVED_IEPS_CREDITABLE_ROLE: AccountRole = 'ieps_acreditable';

const SCALE = 4;

/** One bill's IEPS on one event: what becomes creditable, and what leaves with a write-off. */
export interface IepsRelease {
  billId: string;
  billNumber: string;
  /** Moved to the creditable role, functional currency, 4 dp. */
  amount: string;
  /** The written-off balance's share, which leaves the pending role uncredited. */
  writtenOff: string;
}

/**
 * The IEPS the bill's posted, unreversed entry, and any posted, unreversed
 * entry sourced from it, put on the pending role, net. Zero when the entity
 * maps no pending role.
 */
export async function iepsParkedByBill(client: pg.PoolClient, entityId: string, billId: string): Promise<Decimal> {
  return new Decimal(await queryReceivedIepsParkedByBill(entityId, billId, client));
}

/** What the bill still has parked: `iepsParkedByBill` less the live applications' stored releases. */
export async function receivedIepsStillParked(client: pg.PoolClient, entityId: string, billId: string): Promise<Decimal> {
  const parked = await iepsParkedByBill(client, entityId, billId);
  if (parked.lessThanOrEqualTo(0)) return new Decimal(0);
  const { rows } = await client.query<{ ieps_stored: string }>(
    `SELECT COALESCE(SUM(pa.ieps_reclass_amount), 0)::text AS ieps_stored
       FROM payment_applications pa
       JOIN bills b ON b.id = pa.bill_id AND b.entity_id = $1
      WHERE pa.bill_id = $2 AND pa.unapplied_at IS NULL`,
    [entityId, billId]
  );
  return Decimal.max(parked.minus(rows[0]?.ieps_stored ?? '0'), 0);
}

/**
 * The bill's whole IEPS, in its currency: the 003 transfers its CFDI states,
 * read from the oldest pre-registration that made the bill (as the REP
 * linkage reads it). Zero for a bill with no CFDI.
 */
async function billIeps(client: pg.PoolClient, entityId: string, billId: string): Promise<Decimal> {
  const { rows } = await client.query<{ tax_breakdown: Partial<CFDIParsed['impuestos']> | null }>(
    `SELECT p.tax_breakdown FROM pre_registrations p
      WHERE p.bill_id = $2 AND p.entity_id = $1
      ORDER BY p.created_at, p.id LIMIT 1`,
    [entityId, billId]
  );
  const transfers = rows[0]?.tax_breakdown?.traslados;
  return Array.isArray(transfers) ? sumTax(transfers, '003') : new Decimal(0);
}

/**
 * The IEPS one event releases on one bill: the base's cumulative target after
 * this event less before it, cut at the cent and never more than is still
 * parked; and, with `writeOff`, the written-off balance's share (half up to
 * the cent, as its VAT), capped by what is left. `hold` (a check not yet
 * cashed) releases nothing, while the written-off share still leaves.
 *
 * `rate` is a foreign bill's historical rate: each target is converted to the
 * functional currency at it, so the tranches add up to what the bill parked.
 */
export async function receivedIepsRelease(
  client: pg.PoolClient,
  entityId: string,
  doc: {
    billId: string; billNumber: string; totalAmount: string; priorApplied: string; appliedNow: string;
    writeOff?: string; rate?: string | null; hold?: boolean;
  }
): Promise<IepsRelease> {
  const none: IepsRelease = { billId: doc.billId, billNumber: doc.billNumber, amount: '0.0000', writtenOff: '0.0000' };
  const still = await receivedIepsStillParked(client, entityId, doc.billId);
  if (still.lessThanOrEqualTo(0) || !new Decimal(doc.totalAmount).greaterThan(0)) return none;
  const base = await billIeps(client, entityId, doc.billId);
  if (base.lessThanOrEqualTo(0)) return none;

  const toFunctional = (amount: Decimal.Value): Decimal =>
    new Decimal(doc.rate ? convertirImporte(new Decimal(amount).toFixed(SCALE), doc.rate) : amount);
  const target = (applied: Decimal): Decimal => toFunctional(ivaToReclassify({
    ivaTotal: base.toFixed(SCALE), documentTotal: doc.totalAmount, priorApplied: '0', appliedNow: applied.toFixed(SCALE),
  }, doc.rate ? SCALE : RELEASE_DECIMALS));
  const prior = new Decimal(doc.priorApplied);
  const share = target(prior.plus(doc.appliedNow)).minus(target(prior));
  const amount = doc.hold ? new Decimal(0) : atMinorUnit(Decimal.max(Decimal.min(share, still), 0), 'down');

  const writeOff = new Decimal(doc.writeOff ?? '0');
  const writtenOff = writeOff.greaterThan(0)
    ? Decimal.max(Decimal.min(atMinorUnit(toFunctional(writeOff.times(base).dividedBy(doc.totalAmount))), still.minus(amount)), 0)
    : new Decimal(0);
  return { ...none, amount: amount.toFixed(SCALE), writtenOff: writtenOff.toFixed(SCALE) };
}

/**
 * The IEPS a vendor payment's own entry releases, per bill its live
 * applications pay: what they apply over what every live application of the
 * bill had applied before them. Off cash-basis books the caller asks nothing.
 */
export async function receivedIepsReleasesOfPayment(
  client: pg.PoolClient,
  entityId: string,
  paymentId: string,
  hold: boolean
): Promise<IepsRelease[]> {
  const { rows } = await client.query<{
    bill_id: string; bill_number: string; total_amount: string; rate: string | null; applied_now: string; applied_total: string;
  }>(
    `SELECT pa.bill_id::text, b.bill_number, b.total_amount::text,
            CASE WHEN b.currency_code IS NULL OR b.currency_code = le.functional_currency THEN NULL
                 ELSE b.exchange_rate::text END AS rate,
            SUM(pa.amount_applied)::text AS applied_now,
            (SELECT COALESCE(SUM(pa2.amount_applied), 0) FROM payment_applications pa2
              WHERE pa2.bill_id = pa.bill_id AND pa2.unapplied_at IS NULL)::text AS applied_total
       FROM payment_applications pa
       JOIN bills b ON b.id = pa.bill_id AND b.entity_id = $2
       JOIN legal_entities le ON le.id = b.entity_id
      WHERE pa.payment_id = $1 AND pa.unapplied_at IS NULL
      GROUP BY pa.bill_id, b.bill_number, b.total_amount, b.currency_code, b.exchange_rate, le.functional_currency
      ORDER BY b.bill_number`,
    [paymentId, entityId]
  );
  const out: IepsRelease[] = [];
  for (const r of rows) {
    const now = new Decimal(r.applied_now);
    out.push(await receivedIepsRelease(client, entityId, {
      billId: r.bill_id, billNumber: r.bill_number, totalAmount: r.total_amount, rate: r.rate, hold,
      priorApplied: Decimal.max(new Decimal(r.applied_total).minus(now), 0).toFixed(SCALE), appliedNow: now.toFixed(SCALE),
    }));
  }
  return out;
}

async function iepsAccounts(client: pg.PoolClient, entityId: string, roles: string[]): Promise<Map<string, string>> {
  const { rows } = await client.query<{ role: string; account_id: string }>(
    `SELECT role, account_id FROM account_roles WHERE entity_id = $1 AND role = ANY($2::text[]) AND qualifier IS NULL`,
    [entityId, roles]
  );
  const map = new Map(rows.map((r) => [r.role, r.account_id]));
  for (const role of roles) {
    if (!map.has(role)) {
      throw new AccountingError('MISSING_ROLE_ACCOUNT', { key: 'error.MISSING_ROLE_ACCOUNT.received_ieps', params: { role } });
    }
  }
  return map;
}

/**
 * The lines of each bill's release: DR creditable (1165) · CR pending, a
 * balanced pair (both assets, the pending one emptied by a credit), and the
 * written-off share as a lone CR on the pending role, which the caller takes
 * off its write-off line. None when nothing moves.
 */
export async function iepsReleaseLines(
  client: pg.PoolClient,
  entityId: string,
  releases: readonly IepsRelease[],
  event: string
): Promise<JeLine[]> {
  const live = releases.filter((r) => new Decimal(r.amount).greaterThan(0) || new Decimal(r.writtenOff).greaterThan(0));
  if (live.length === 0) return [];
  const credits = live.some((r) => new Decimal(r.amount).greaterThan(0));
  const accounts = await iepsAccounts(client, entityId,
    credits ? [RECEIVED_IEPS_PENDING_ROLE, RECEIVED_IEPS_CREDITABLE_ROLE] : [RECEIVED_IEPS_PENDING_ROLE]);
  const pending = accounts.get(RECEIVED_IEPS_PENDING_ROLE) as string;
  return live.flatMap((r): JeLine[] => [
    ...(new Decimal(r.amount).greaterThan(0)
      ? [
          {
            account_id: accounts.get(RECEIVED_IEPS_CREDITABLE_ROLE) as string, debit_amount: r.amount, credit_amount: null,
            description: `IEPS now in ${RECEIVED_IEPS_CREDITABLE_ROLE} (paid, LIEPS art. 4 fr. V) - Bill ${r.billNumber}`,
          },
          {
            account_id: pending, debit_amount: null, credit_amount: r.amount,
            description: `IEPS released from ${RECEIVED_IEPS_PENDING_ROLE} on ${event} - Bill ${r.billNumber}`,
          },
        ]
      : []),
    ...(new Decimal(r.writtenOff).greaterThan(0)
      ? [{
          account_id: pending, debit_amount: null, credit_amount: r.writtenOff,
          description: `IEPS on the written-off balance leaves ${RECEIVED_IEPS_PENDING_ROLE} without becoming creditable - Bill ${r.billNumber}`,
        }]
      : []),
  ]);
}

/** An unapply's mirror of the stored release: DR pending · CR creditable (1165). None at zero. */
export async function iepsReparkLines(
  client: pg.PoolClient,
  entityId: string,
  amount: Decimal.Value,
  tail: string
): Promise<JeLine[]> {
  const ieps = new Decimal(amount);
  if (!ieps.greaterThan(0)) return [];
  const accounts = await iepsAccounts(client, entityId, [RECEIVED_IEPS_PENDING_ROLE, RECEIVED_IEPS_CREDITABLE_ROLE]);
  return [
    { account_id: accounts.get(RECEIVED_IEPS_PENDING_ROLE) as string, debit_amount: ieps.toFixed(SCALE), credit_amount: null,
      description: `IEPS back in ${RECEIVED_IEPS_PENDING_ROLE} - Bill ${tail}` },
    { account_id: accounts.get(RECEIVED_IEPS_CREDITABLE_ROLE) as string, debit_amount: null, credit_amount: ieps.toFixed(SCALE),
      description: `IEPS re-parked out of ${RECEIVED_IEPS_CREDITABLE_ROLE} - Bill ${tail}` },
  ];
}

/**
 * Stores what an application released, 0 included. Invariant 3: only a live
 * row of this entity's payment that has not stored it yet, and a miss is loud.
 */
export async function storeIepsReleased(
  client: pg.PoolClient,
  entityId: string,
  row: { paymentId: string; paymentNumber: string; applicationId: string; billNumber: string; amount: string }
): Promise<void> {
  const stored = await client.query(
    `UPDATE payment_applications SET ieps_reclass_amount = $1
      WHERE id = $2 AND unapplied_at IS NULL AND ieps_reclass_amount IS NULL
        AND payment_id = (SELECT id FROM vendor_payments WHERE id = $3 AND entity_id = $4)`,
    [row.amount, row.applicationId, row.paymentId, entityId]
  );
  if (stored.rowCount !== 1) {
    throw new AccountingError('PAYMENT_ALLOCATION_NOT_FOUND', {
      key: 'error.PAYMENT_ALLOCATION_NOT_FOUND.ieps_release', params: { payment: row.paymentNumber, bill: row.billNumber },
    });
  }
}

/**
 * A vendor payment's IEPS, for its own entry: the release lines of the bills
 * its live applications pay (none off cash-basis books, and none for a check
 * not yet cashed), with each row born with the payment storing its bill's
 * release on the first row of that bill and 0 on any other.
 */
export async function vendorPaymentIeps(
  client: pg.PoolClient,
  payment: { id: string; entity_id: string; payment_number: string; holdsIvaUntilCashed?: boolean }
): Promise<JeLine[]> {
  const releases = await entityUsesCashBasisIva(client, payment.entity_id)
    ? await receivedIepsReleasesOfPayment(client, payment.entity_id, payment.id, payment.holdsIvaUntilCashed === true)
    : [];
  const lines = await iepsReleaseLines(client, payment.entity_id, releases, 'payment');
  const byBill = new Map(releases.map((r) => [r.billId, r]));
  const { rows } = await client.query<{ id: string; bill_id: string }>(
    `SELECT pa.id::text, pa.bill_id::text FROM payment_applications pa
       JOIN vendor_payments vp ON vp.id = pa.payment_id AND vp.entity_id = $2
      WHERE pa.payment_id = $1 AND pa.unapplied_at IS NULL AND pa.ieps_reclass_amount IS NULL
      ORDER BY pa.created_at, pa.id`,
    [payment.id, payment.entity_id]
  );
  for (const row of rows) {
    const release = byBill.get(row.bill_id);
    byBill.delete(row.bill_id);
    await storeIepsReleased(client, payment.entity_id, {
      paymentId: payment.id, paymentNumber: payment.payment_number, applicationId: row.id,
      billNumber: release?.billNumber ?? row.bill_id, amount: release?.amount ?? '0.0000',
    });
  }
  return lines;
}
