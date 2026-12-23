import Decimal from 'decimal.js';
import { query } from '../../database/connection.js';
import { AccountingError, textIn, type KeyedText } from '../../utils/errors.js';
import type { Language, MessageParams, TranslationKey } from '../../i18n/index.js';
import {
  queryAccountBalance,
  queryAccumulatedBalances,
  queryEntryMovementsOnAccount,
} from '../reporting/report-service.js';
import { NEVER_RECEIVABLE_STATUSES, amountDueAsOfSql, voidedAfterSql } from './customer-service.js';
import { zoneForEntity } from '../policy/today.js';
import { cashOnAccountSql } from '../payments/cash-on-account.js';
import { minorUnitDecimalsSql } from '../fx/conversion.js';
import {
  FX_REVALUATION_SOURCE,
  bookAmountDueSql,
  revaluationOnAccount,
  type ForeignOpen,
} from '../accounting/fx-revaluation.js';

// ============================================================
// LOS CONTROLES DE CxC (F03)
//
// Dos instrumentos de lectura pura:
//
// `arReconcile` — el auxiliar contra la cuenta de control. El auxiliar es
// la suma de saldos abiertos de factura MENOS las notas de crédito emitidas
// por aplicar (su asiento ya acreditó el control al emitir; el auxiliar
// baja al aplicar — entre uno y otro, la nota ES la diferencia legítima).
// Lo que quede después de eso tiene nombre y apellido: los asientos
// manuales que tocaron la cuenta de control se listan, porque son la causa
// número uno de un descuadre que nadie encuentra.
//
// `runArChecks` — la batería nombrada que `close --check` consumirá: cada
// diagnóstico es una sonda SQL con nivel (blocking/warning), conteo y
// muestra. Lee HOY: una batería de diagnóstico pregunta por el estado vivo.
//
// MNE-001-650 (#596): `arReconcile` takes a date and reads BOTH sides at the
// end of it. The control is the ledger cut at that day; the subledger is what
// each invoice owed that day (`amountDueAsOfSql`, the aging's definition,
// MNE-001-648) less the notes issued by then and not yet applied by then.
// Pairing a ledger cut with today's balances would invent a delta for every
// document settled after the cut; pairing today's ledger with a past period
// is what made the close of a month read today. Without a date it is today,
// as before (`balance_basis: 'current'`).
// ============================================================

/** Facturas cuyo saldo vive en el auxiliar. Espejo de OPEN_INVOICE_STATUSES. */
const ABIERTAS = ['pending', 'sent', 'viewed', 'partially_paid', 'overdue'] as const;

/**
 * `source_type` values the AR engine stamps on the entries it posts itself.
 * Exported for the spec that keeps document-entry-door.ts in step (MNE-001-952).
 */
export const ENGINE_SOURCE_TYPES = [
  'invoice', 'customer_payment', 'credit_note', 'receipt_application', 'receipt_unapplication',
  'receipt_reversal_iva',
] as const;

/** Also not manual: the closing revaluation (and its mirror) has its own line (MNE-001-112). */
const NOT_MANUAL_SOURCE_TYPES = [...ENGINE_SOURCE_TYPES, FX_REVALUATION_SOURCE] as const;

export interface ArReconcileResult {
  control_account: { code: string; name: string } | null;
  control_balance: string;
  open_invoices: string;
  unapplied_credit_notes: string;
  /** The closing revaluation live on the control (MNE-001-112): part of the subledger's book value. */
  fx_revaluation: string;
  /** Open invoices in a foreign currency, per currency, with their book value (already in open_invoices). */
  foreign_open: ForeignOpen[];
  /** Unapplied credit notes in a foreign currency, per currency, with their book value (already in unapplied_credit_notes). */
  foreign_unapplied: ForeignOpen[];
  subledger_net: string;
  delta: string;
  balanced: boolean;
  manual_entries: { entry_number: string; entry_date: Date; description: string | null; amount: string }[];
  /** The day both sides were read at (YYYY-MM-DD), or null: today, as maintained (MNE-001-650). */
  as_of: string | null;
  /** Which balances the subledger carries: those of `as_of`, or the maintained ones of today. */
  balance_basis: 'as_of_date' | 'current';
}

export interface ArReconcileOptions {
  /** YYYY-MM-DD: read the control and the subledger at the end of this day (MNE-001-650). */
  asOf?: string;
}

/**
 * The open invoices at the end of `$2`, per currency, at book value: the
 * documents the dated aging lists (`queryAgedReceivableRows` with
 * `reconstruct`) by the same three expressions, so the two read one set.
 * A function, not a constant: the report layer imports this module's
 * neighbours, so its expressions are not there yet when this one loads.
 */
const datedOpenInvoicesSql = (): string => `
  SELECT i.currency_code AS currency,
         (i.currency_code IS NULL OR i.currency_code = le.functional_currency) AS functional,
         SUM(d.amount_due)::text AS foreign,
         SUM(${bookAmountDueSql('i', '$1', 'd.amount_due')})::text AS book
    FROM invoices i
    JOIN legal_entities le ON le.id = i.entity_id
    CROSS JOIN LATERAL (SELECT ${amountDueAsOfSql('$2', '$4')} AS amount_due OFFSET 0) d
   WHERE i.entity_id = $1 AND i.invoice_date <= $2::date
     AND (i.status <> ALL($3::text[]) OR (i.status = 'void' AND ${voidedAfterSql('$2')}))
     AND d.amount_due > 0
   GROUP BY 1, 2
   ORDER BY 1`;

/**
 * The credit notes unapplied at the end of `$2`: issued on or before it (the
 * note's entry carries its `credit_date`), less what had been applied by then.
 * An application undone by then no longer counts (`unapplied_on`, 414).
 * It keeps its start as an instant (`created_at`), cut to the day on the
 * entity's calendar (`$3`), the reading `amountDueAsOfSql` gives the invoice
 * it lowered: the note and its invoice move on the same day. A note voided
 * after `$2` still stood that day (MNE-001-1220), by the day of its entry's
 * mirror (`voidedAfterSql`), so a month already closed does not move.
 */
const datedUnappliedNotesSql = (): string => `
  SELECT cn.currency_code AS currency,
         (cn.currency_code = le.functional_currency) AS functional,
         SUM(n.unapplied)::text AS foreign,
         SUM(CASE WHEN cn.currency_code = le.functional_currency OR i.id IS NULL
                  THEN n.unapplied
                  ELSE ROUND(n.unapplied * i.exchange_rate,
                             ${minorUnitDecimalsSql('le.functional_currency')}) END)::text AS book
    FROM credit_notes cn
    JOIN legal_entities le ON le.id = cn.entity_id
    LEFT JOIN invoices i ON i.id = cn.invoice_id AND i.entity_id = cn.entity_id
    CROSS JOIN LATERAL (
      SELECT cn.total_amount - COALESCE((
        SELECT SUM(cna.amount_applied) FROM credit_note_applications cna
         WHERE cna.credit_note_id = cn.id AND (cna.created_at AT TIME ZONE $3::text)::date <= $2::date
           AND (cna.unapplied_on IS NULL OR cna.unapplied_on > $2::date)
      ), 0) AS unapplied OFFSET 0) n
   WHERE cn.entity_id = $1 AND cn.credit_date <= $2::date
     AND (cn.status IN ('issued', 'applied') OR (cn.status = 'void' AND ${voidedAfterSql('$2', 'cn')}))
     AND n.unapplied > 0
   GROUP BY 1, 2
   ORDER BY 1`;

export async function arReconcile(entityId: string, opts: ArReconcileOptions = {}): Promise<ArReconcileResult> {
  const asOf = opts.asOf;
  const rol = await query<{ account_id: string; code: string; name: string }>(
    `SELECT ar.account_id, a.code, a.name
       FROM account_roles ar JOIN accounts a ON a.id = ar.account_id
      WHERE ar.entity_id = $1 AND ar.role = 'cxc' AND ar.qualifier IS NULL`,
    [entityId]
  );
  if (rol.rows.length === 0) {
    throw new AccountingError('MISSING_ROLE_ACCOUNT', { key: 'error.MISSING_ROLE_ACCOUNT.ar_control' });
  }
  const cuenta = rol.rows[0];

  // The control balance comes from the report layer (T14 · #101): the same
  // ledger sum the trial balance publishes, not a private copy of it. With a
  // date, cut at the end of it, every posted entry up to it counting.
  const controlBal =
    asOf === undefined
      ? await queryAccountBalance(entityId, cuenta.account_id)
      : new Decimal(
          (await queryAccumulatedBalances(
            entityId,
            { date: asOf, inclusive: true },
            { ignoreClosingPolicy: true, accountId: cuenta.account_id }
          ))[0]?.balance ?? '0'
        );
  const zone = asOf === undefined ? null : await zoneForEntity(entityId);

  // MNE-001-112: in the functional currency, per currency. A foreign invoice
  // weighs its book value, amount_due at the rate it was posted at.
  type PerCurrency = { currency: string | null; functional: boolean; foreign: string; book: string };
  const abiertas = asOf !== undefined
    ? await query<PerCurrency>(datedOpenInvoicesSql(), [entityId, asOf, [...NEVER_RECEIVABLE_STATUSES], zone])
    : await query<PerCurrency>(
    `SELECT i.currency_code AS currency,
            (i.currency_code IS NULL OR i.currency_code = le.functional_currency) AS functional,
            SUM(i.amount_due)::text AS foreign,
            SUM(${bookAmountDueSql('i', '$1')})::text AS book
       FROM invoices i
       JOIN legal_entities le ON le.id = i.entity_id
      WHERE i.entity_id = $1 AND i.status = ANY($2) AND i.amount_due > 0
      GROUP BY 1, 2
      ORDER BY 1`,
    [entityId, [...ABIERTAS]]
  );

  // MNE-001-112: the unapplied notes, per currency, at book value like the
  // invoices they will be applied to. A foreign note weighs its unapplied
  // balance at its invoice's rate: applying it lowers that invoice's book
  // value at that rate, so the note must hold the same figure until then. A
  // foreign note without an invoice has no rate to read and stays at face:
  // issuing one is still refused (FX_CREDIT_NOTE_NOT_WIRED; one on its invoice
  // posts at that rate since MNE-001-955 part 2), so only a note issued before
  // that refusal can be here, and it was posted at face.
  const notas = asOf !== undefined
    ? await query<PerCurrency & { currency: string }>(datedUnappliedNotesSql(), [entityId, asOf, zone])
    : await query<PerCurrency & { currency: string }>(
    `SELECT cn.currency_code AS currency,
            (cn.currency_code = le.functional_currency) AS functional,
            SUM(cn.total_amount - cn.amount_applied)::text AS foreign,
            SUM(CASE WHEN cn.currency_code = le.functional_currency OR i.id IS NULL
                     THEN cn.total_amount - cn.amount_applied
                     ELSE ROUND((cn.total_amount - cn.amount_applied) * i.exchange_rate,
                                ${minorUnitDecimalsSql('le.functional_currency')}) END)::text AS book
       FROM credit_notes cn
       JOIN legal_entities le ON le.id = cn.entity_id
       LEFT JOIN invoices i ON i.id = cn.invoice_id AND i.entity_id = cn.entity_id
      WHERE cn.entity_id = $1 AND cn.status = 'issued'
      GROUP BY 1, 2
      ORDER BY 1`,
    [entityId]
  );

  const revaluation = await revaluationOnAccount(entityId, cuenta.account_id, asOf);

  const auxiliar = abiertas.rows.reduce((sum, row) => sum.plus(row.book), new Decimal(0));
  const porAplicar = notas.rows.reduce((sum, row) => sum.plus(row.book), new Decimal(0));
  const neto = auxiliar.minus(porAplicar).plus(revaluation);
  const delta = controlBal.minus(neto);

  // Los asientos que tocaron el control SIN venir de un documento: la causa
  // clásica del descuadre. Los tipos de documento del propio motor quedan
  // fuera; todo lo demás —capturas manuales, ajustes, cierres— se lista.
  // NOTE: an engine reversal is born with a NULL `source_type` (the reversal
  // path does not carry the origin over), so without excluding reversals of
  // engine entries every clean void of an invoice or receipt was reported as
  // a manual entry on the control account — and, under LIMIT 50, could push
  // the real manual entries out of the list. `excludeSourceTypes` does both;
  // the reversal of a manual entry still lists, because its original was
  // manual too.
  const manuales = await queryEntryMovementsOnAccount(entityId, cuenta.account_id, {
    excludeSourceTypes: NOT_MANUAL_SOURCE_TYPES,
    ...(asOf !== undefined ? { asOf } : {}),
    order: 'newest',
    limit: 50,
  });

  return {
    control_account: { code: cuenta.code, name: cuenta.name },
    control_balance: controlBal.toFixed(2),
    open_invoices: auxiliar.toFixed(2),
    unapplied_credit_notes: porAplicar.toFixed(2),
    fx_revaluation: revaluation.toFixed(2),
    foreign_open: abiertas.rows
      .filter((row) => !row.functional)
      .map((row) => ({
        currency: row.currency ?? '',
        foreign: new Decimal(row.foreign).toFixed(2),
        book: new Decimal(row.book).toFixed(2),
      })),
    foreign_unapplied: notas.rows
      .filter((row) => !row.functional)
      .map((row) => ({
        currency: row.currency,
        foreign: new Decimal(row.foreign).toFixed(2),
        book: new Decimal(row.book).toFixed(2),
      })),
    subledger_net: neto.toFixed(2),
    delta: delta.toFixed(2),
    balanced: delta.abs().lessThan('0.01'),
    manual_entries: manuales.map((m) => ({
      entry_number: m.entry_number,
      entry_date: m.entry_date,
      description: m.description,
      amount: new Decimal(m.amount).toFixed(2),
    })),
    as_of: asOf ?? null,
    balance_basis: asOf === undefined ? 'current' : 'as_of_date',
  };
}

export type ArCheckLevel = 'clean' | 'warning' | 'blocking';

export interface ArCheckResult {
  name: string;
  level: ArCheckLevel;
  count: number;
  /** The English of `detailKey`; the edge renders the check in the reader's language with `arCheckIn` (MNE-001-732). */
  detail: string;
  detailKey: TranslationKey;
  detailParams?: MessageParams;
  /** Up to five of what it found: figures and folios as they are, or a key when the line has words. */
  sample: (string | KeyedText)[];
}

/** The check as a reader of `language` sees it: its texts, and no key. */
export function arCheckIn(
  r: ArCheckResult,
  language: Language
): Pick<ArCheckResult, 'name' | 'level' | 'count' | 'detail'> & { sample: string[] } {
  return {
    name: r.name,
    level: r.level,
    count: r.count,
    detail: textIn({ key: r.detailKey, params: r.detailParams }, language),
    sample: r.sample.map((line) => textIn(line, language)),
  };
}

/** What a probe answers; its name and level are the probe's own. */
type ProbeFinding = Pick<ArCheckResult, 'count' | 'detailKey' | 'detailParams' | 'sample'>;

interface Sonda {
  name: string;
  /** El nivel cuando encuentra algo; 'clean' cuando no. */
  severity: 'blocking' | 'warning';
  /** What it looks for, for whoever reads this file: no surface prints it. */
  descripcion: string;
  correr: (entityId: string) => Promise<ProbeFinding>;
}

const cuenta = async (
  sql: string,
  params: unknown[],
  formato: (r: Record<string, unknown>) => string | KeyedText
): Promise<Pick<ProbeFinding, 'count' | 'sample'>> => {
  const r = await query<Record<string, unknown> & { total: number }>(sql, params);
  return { count: r.rows[0]?.total ?? 0, sample: r.rows.slice(0, 5).map(formato) };
};

const SONDAS: Sonda[] = [
  {
    name: 'subledger-delta',
    severity: 'blocking',
    descripcion: 'subledger (open invoices − unapplied credit notes) vs the control account',
    correr: async (entityId): Promise<ProbeFinding> => {
      const r = await arReconcile(entityId);
      return r.balanced
        ? { count: 0, detailKey: 'ar.check.subledger_delta.none', detailParams: { balance: r.control_balance }, sample: [] }
        : {
            count: 1,
            detailKey: 'ar.check.subledger_delta.found',
            detailParams: { control: r.control_balance, net: r.subledger_net, delta: r.delta, manual: r.manual_entries.length },
            sample: r.manual_entries.slice(0, 5).map((m) => `${m.entry_number} ${m.amount}`),
          };
    },
  },
  {
    name: 'negative-balance',
    severity: 'blocking',
    descripcion: 'invoices with a negative amount due or paid',
    correr: async (entityId) => {
      const { count, sample } = await cuenta(
        `SELECT invoice_number, amount_due::text, COUNT(*) OVER()::int AS total
           FROM invoices WHERE entity_id = $1 AND (amount_due < 0 OR amount_paid < 0)
          ORDER BY invoice_number LIMIT 5`,
        [entityId],
        (r) => ({ key: 'ar.check.sample.owes', params: { invoice: String(r.invoice_number), amount: String(r.amount_due) } })
      );
      return { count, detailKey: count ? 'ar.check.negative_balance.found' : 'ar.check.none', sample };
    },
  },
  {
    name: 'over-application',
    severity: 'blocking',
    descripcion: 'live applications (receipts + credit notes) above the total of the invoice',
    correr: async (entityId) => {
      const { count, sample } = await cuenta(
        `SELECT i.invoice_number, i.total_amount::text,
                (COALESCE(pa.s,0) + COALESCE(cna.s,0))::text AS aplicado,
                COUNT(*) OVER()::int AS total
           FROM invoices i
           LEFT JOIN LATERAL (SELECT SUM(amount_applied + withholding_isr_amount + withholding_iva_amount) AS s
                                FROM payment_allocations
                               WHERE invoice_id = i.id AND unapplied_at IS NULL) pa ON true
           LEFT JOIN LATERAL (SELECT SUM(amount_applied) AS s FROM credit_note_applications
                               WHERE invoice_id = i.id AND unapplied_on IS NULL) cna ON true
          WHERE i.entity_id = $1
            AND COALESCE(pa.s,0) + COALESCE(cna.s,0) > i.total_amount + 0.005
          ORDER BY i.invoice_number LIMIT 5`,
        [entityId],
        (r) => ({
          key: 'ar.check.sample.over_applied',
          params: { invoice: String(r.invoice_number), applied: String(r.aplicado), total: String(r.total_amount) },
        })
      );
      return { count, detailKey: count ? 'ar.check.over_application.found' : 'ar.check.none', sample };
    },
  },
  {
    // MNE-001-589 (#809): it also names the rows a reversal close that missed
    // them left before MNE-001-584, with the amount the reversal reopened by.
    // It only reads; the detail names the person's command that closes a reversed
    // receipt's row, `receipt allocation close` (MNE-001-605).
    name: 'orphan-application',
    severity: 'blocking',
    descripcion: 'live allocations of voided or reversed receipts',
    correr: async (entityId) => {
      const { count, sample } = await cuenta(
        `SELECT cp.payment_number, i.invoice_number, cp.status,
                (pa.amount_applied + pa.withholding_isr_amount + pa.withholding_iva_amount)::numeric(19,2)::text AS amount,
                COUNT(*) OVER()::int AS total
           FROM payment_allocations pa
           JOIN customer_payments cp ON cp.id = pa.payment_id AND cp.entity_id = $1
           JOIN invoices i ON i.id = pa.invoice_id AND i.entity_id = $1
          WHERE pa.unapplied_at IS NULL AND cp.status IN ('void', 'reversed', 'failed')
          ORDER BY cp.payment_number, i.invoice_number LIMIT 5`,
        [entityId],
        (r) =>
          `${String(r.payment_number)} (${String(r.status)}) → ${String(r.invoice_number)} ${String(r.amount)}`
      );
      return { count, detailKey: count ? 'ar.check.orphan_application.found' : 'ar.check.orphan_application.none', sample };
    },
  },
  {
    // MNE-001-530 (#664): since MNE-001-516 apply refuses another customer's
    // invoice; this names the rows written before. A warning: it cannot tell
    // an error from a transfer the two customers agreed (#695).
    name: 'cross-party-application',
    severity: 'warning',
    descripcion: 'live allocations whose invoice belongs to another customer than their receipt',
    correr: async (entityId) => {
      const { count, sample } = await cuenta(
        `SELECT cp.payment_number, pc.customer_number AS receipt_customer,
                i.invoice_number, ic.customer_number AS invoice_customer,
                COUNT(*) OVER()::int AS total
           FROM payment_allocations pa
           JOIN customer_payments cp ON cp.id = pa.payment_id AND cp.entity_id = $1
           JOIN invoices i ON i.id = pa.invoice_id AND i.entity_id = $1
           JOIN customers pc ON pc.id = cp.customer_id AND pc.entity_id = $1
           JOIN customers ic ON ic.id = i.customer_id AND ic.entity_id = $1
          WHERE pa.unapplied_at IS NULL AND i.customer_id <> cp.customer_id
          ORDER BY cp.payment_number, i.invoice_number LIMIT 5`,
        [entityId],
        (r) =>
          `${String(r.payment_number)} (${String(r.receipt_customer)}) → ` +
          `${String(r.invoice_number)} (${String(r.invoice_customer)})`
      );
      return {
        count,
        detailKey: count ? 'ar.check.cross_party_application.found' : 'ar.check.cross_party_application.none',
        sample,
      };
    },
  },
  {
    name: 'duplicate-invoice',
    severity: 'warning',
    descripcion: 'same customer, same amount and same date, more than once',
    correr: async (entityId) => {
      // NOTE: the count is the window total over the duplicate groups, not the
      // length of the LIMIT 5 sample: forty double captures used to be
      // reported as five on the `--json` branch the agent reads.
      const { count, sample } = await cuenta(
        `SELECT total_amount::text,
                STRING_AGG(invoice_number, ', ' ORDER BY invoice_number) AS folios,
                COUNT(*) OVER()::int AS total
           FROM invoices
          WHERE entity_id = $1 AND status NOT IN ('void', 'cancelled')
          GROUP BY customer_id, invoice_date, total_amount
         HAVING COUNT(*) > 1
          ORDER BY invoice_date DESC LIMIT 5`,
        [entityId],
        (r) => `${String(r.folios)} (${String(r.total_amount)})`
      );
      return {
        count,
        detailKey: count ? 'ar.check.duplicate_invoice.found' : 'ar.check.none',
        sample,
      };
    },
  },
  {
    name: 'stale-unapplied-cash',
    severity: 'warning',
    descripcion: 'receipts with cash on account unapplied for more than 30 days',
    correr: async (entityId) => {
      const { count, sample } = await cuenta(
        `SELECT cp.payment_number, ${cashOnAccountSql('cp')}::text AS remanente,
                COUNT(*) OVER()::int AS total
           FROM customer_payments cp
          WHERE cp.entity_id = $1 AND cp.status = 'completed'
            AND ${cashOnAccountSql('cp')} > 0.005
            AND cp.payment_date < NOW() - INTERVAL '30 days'
          ORDER BY cp.payment_date LIMIT 5`,
        [entityId],
        (r) => ({ key: 'ar.check.sample.on_account', params: { receipt: String(r.payment_number), amount: String(r.remanente) } })
      );
      return {
        count,
        detailKey: count ? 'ar.check.stale_unapplied_cash.found' : 'ar.check.stale_unapplied_cash.none',
        sample,
      };
    },
  },
  {
    name: 'missing-uuid',
    severity: 'warning',
    descripcion: 'issued invoices without a fiscal UUID (Anexo 24)',
    correr: async (entityId) => {
      const { count, sample } = await cuenta(
        `SELECT invoice_number, COUNT(*) OVER()::int AS total
           FROM invoices
          WHERE entity_id = $1 AND status NOT IN ('draft', 'void', 'cancelled')
            AND cfdi_uuid IS NULL
          ORDER BY invoice_number LIMIT 5`,
        [entityId],
        (r) => String(r.invoice_number)
      );
      return {
        count,
        detailKey: count ? 'ar.check.missing_uuid.found' : 'ar.check.none',
        sample,
      };
    },
  },
  {
    name: 'cancelled-cfdi-open',
    severity: 'blocking',
    descripcion: 'CFDI cancelled before the SAT with an open balance in the subledger',
    correr: async (entityId) => {
      const { count, sample } = await cuenta(
        `SELECT invoice_number, amount_due::text, COUNT(*) OVER()::int AS total
           FROM invoices
          WHERE entity_id = $1 AND cfdi_status = 'cancelled' AND amount_due > 0
          ORDER BY invoice_number LIMIT 5`,
        [entityId],
        (r) => ({ key: 'ar.check.sample.owes', params: { invoice: String(r.invoice_number), amount: String(r.amount_due) } })
      );
      return {
        count,
        detailKey: count ? 'ar.check.cancelled_cfdi_open.found' : 'ar.check.none',
        sample,
      };
    },
  },
  {
    name: 'stamped-without-entry',
    severity: 'blocking',
    descripcion: 'stamped CFDI without an entry in the ledger',
    correr: async (entityId) => {
      const { count, sample } = await cuenta(
        `SELECT invoice_number, COUNT(*) OVER()::int AS total
           FROM invoices
          WHERE entity_id = $1 AND cfdi_status = 'stamped' AND journal_entry_id IS NULL
          ORDER BY invoice_number LIMIT 5`,
        [entityId],
        (r) => String(r.invoice_number)
      );
      return {
        count,
        detailKey: count ? 'ar.check.stamped_without_entry.found' : 'ar.check.none',
        sample,
      };
    },
  },
];

export const AR_CHECK_NAMES = SONDAS.map((s) => s.name);

export interface ArChecksResult {
  results: ArCheckResult[];
  blocking: number;
  warnings: number;
}

export async function runArChecks(
  entityId: string,
  opts: { checks?: string[] } = {}
): Promise<ArChecksResult> {
  const pedidos = opts.checks?.length ? opts.checks : AR_CHECK_NAMES;
  const desconocidos = pedidos.filter((p) => !AR_CHECK_NAMES.includes(p));
  if (desconocidos.length > 0) {
    throw new AccountingError('UNKNOWN_CHECK', {
      key: 'ar.check.unknown',
      params: { unknown: desconocidos.join(', '), known: AR_CHECK_NAMES.join(', ') },
    });
  }

  const results: ArCheckResult[] = [];
  for (const sonda of SONDAS) {
    if (!pedidos.includes(sonda.name)) continue;
    const r = await sonda.correr(entityId);
    results.push({
      name: sonda.name,
      level: r.count > 0 ? sonda.severity : 'clean',
      count: r.count,
      detail: textIn({ key: r.detailKey, params: r.detailParams }, 'en'),
      detailKey: r.detailKey,
      ...(r.detailParams ? { detailParams: r.detailParams } : {}),
      sample: r.sample,
    });
  }
  return {
    results,
    blocking: results.filter((r) => r.level === 'blocking').length,
    warnings: results.filter((r) => r.level === 'warning').length,
  };
}
