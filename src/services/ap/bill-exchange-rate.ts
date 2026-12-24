import Decimal from 'decimal.js';
import type { PoolClient } from 'pg';
import { ValidationError } from '../../utils/errors.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { functionalCurrencyOf, resolverTipoCambio } from '../accounting/moneda-origen.js';
import { tenantDe } from '../audit/audit-log.js';
import { requireRate } from '../fx/rate-service.js';
import { RECEIVED_CFDI_RATE_KEY, receivedFxOf } from '../xml-ingestion/pre-registration-service.js';

// ============================================================
// MNE-001-1323 (#1528) · THE EXCHANGE RATE OF A VENDOR BILL IN ANOTHER CURRENCY.
//
// `bill create` stored the 1.0 the column defaults to, and approval refuses
// that figure, so such a bill could never reach the ledger. The rate has three
// origins, and none is chosen silently:
//   - written: the figure a person gives (`--exchange-rate`, `exchange_rate`);
//     CFF art. 20 takes the rate the currency was bought at and, only with no
//     purchase, the official one, so a figure a person writes has to be possible;
//   - published: the rate of the bill's own date, read by the resolver the
//     customer invoice uses, from the source the firm chose in the panel;
//   - the CFDI's: a bill that comes from a CFDI follows
//     `received_cfdi_exchange_rate`, with the inbox's own reader, and takes no
//     written rate: that key is the firm's answer for it.
// ============================================================

/** The rate of a bill and where it comes from, for the person, the API and the audit trail. */
export interface BillRate {
  rate: string;
  /** `written`, the published source (`dof`...), or the answer of `received_cfdi_exchange_rate`. */
  origin: string;
  /** The day of a published rate; null when it is not one. */
  date: string | null;
}

interface RatedBill {
  id?: string;
  entity_id: string;
  currency_code: string;
  bill_date: Date | string;
  cfdi_uuid?: string | null;
}

/** 1 is what the column defaults to, not a rate: approval refuses it, and so does whoever writes it. */
export const lacksRate = (rate: string | null | undefined): boolean => {
  const stored = new Decimal(rate || 0);
  return !stored.greaterThan(0) || stored.equals(1);
};

/** `18.5 dof 2026-07-15`: what the audit trail keeps as the origin. */
export const originText = (r: BillRate): string => (r.date ? `${r.origin} ${r.date}` : r.origin);

/** The pre-registration of the CFDI a bill comes from, or null for one captured by hand. */
async function preRegistrationOf(client: PoolClient, bill: RatedBill): Promise<Record<string, unknown> | null> {
  if (!bill.cfdi_uuid) return null;
  const { rows } = await client.query<Record<string, unknown>>(
    `SELECT p.* FROM pre_registrations p JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = p.entity_id
      WHERE p.entity_id = $1 AND lower(x.cfdi_uuid) = lower($2) ORDER BY p.created_at LIMIT 1`,
    [bill.entity_id, bill.cfdi_uuid]
  );
  return rows[0] ?? null;
}

/**
 * The rate a bill is stored with: null in the books' currency, where a written
 * one is refused. With none written nor published it throws the resolver's
 * FX_RATE_MISSING, which names `fx rate set` and `fx rate download`.
 */
export async function billExchangeRate(
  client: PoolClient,
  bill: RatedBill,
  written?: string | number | null
): Promise<BillRate | null> {
  const functional = await functionalCurrencyOf(client, bill.entity_id);
  const stated = written === undefined || written === null || written === '' ? null : String(written);
  if (bill.currency_code === functional) {
    if (stated !== null) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.bill_rate.books_currency', params: { currency: functional } }, 'exchange_rate');
    }
    return null;
  }

  const preReg = await preRegistrationOf(client, bill);
  if (stated !== null) {
    if (preReg) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.bill_rate.from_cfdi', params: { policy: RECEIVED_CFDI_RATE_KEY } }, 'exchange_rate');
    }
    const rate = requireRate(stated).toString();
    if (lacksRate(rate)) {
      throw new ValidationError(
        { key: 'error.VALIDATION_ERROR.bill_rate.one', params: { currency: bill.currency_code, functional } }, 'exchange_rate'
      );
    }
    return { rate, origin: 'written', date: null };
  }

  const fx = preReg ? await receivedFxOf(client, preReg) : null;
  if (fx) return { rate: fx.rate, origin: fx.basis, date: null };
  const published = await resolverTipoCambio(
    client,
    { tenantId: await tenantDe(client, bill.entity_id), entityId: bill.entity_id },
    { de: bill.currency_code, a: functional, fecha: toCalendarDate(bill.bill_date) }
  );
  return { rate: new Decimal(published.tasa).toString(), origin: published.fuente, date: published.fecha };
}
